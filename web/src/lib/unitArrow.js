/**
 * unitArrow.js — Browser integration for UnitArrow (`unitarrow.quantity.v1`).
 *
 * 1. Zero-dependency extraction of UnitArrow field metadata from `apache-arrow`
 *    JS tables (`ARROW:extension:name` + `ARROW:extension:metadata`).
 * 2. Lazy singleton loader for `unitarrow_wasm.wasm` + `/api/units/registry.toml`
 *    for exact client-side unit conversion (no server round-trips).
 */

export const EXTENSION_NAME = 'unitarrow.quantity.v1';
export const ARROW_EXT_NAME_KEY = 'ARROW:extension:name';
export const ARROW_EXT_META_KEY = 'ARROW:extension:metadata';

/**
 * Extract parsed UnitArrow metadata from an `apache-arrow` Field, or null if untagged.
 * @param {object} field
 * @returns {{ unit: string, grammar?: number, quantity?: string, base?: object, temporal?: object } | null}
 */
export function readFieldUnitMetadata(field) {
  const md = field?.metadata;
  if (!md || typeof md.get !== 'function') return null;
  let raw = null;
  if (md.get(ARROW_EXT_NAME_KEY) === EXTENSION_NAME) {
    raw = md.get(ARROW_EXT_META_KEY);
  } else if (md.has(EXTENSION_NAME)) {
    raw = md.get(EXTENSION_NAME);
  }
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.unit === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract parsed UnitArrow metadata for a named column of an `apache-arrow` Table or Schema.
 */
export function readColumnUnitMetadata(tableOrSchema, columnName) {
  const fields = tableOrSchema?.schema?.fields ?? tableOrSchema?.fields;
  if (!Array.isArray(fields)) return null;
  const field = fields.find((f) => f.name === columnName);
  return readFieldUnitMetadata(field);
}

/**
 * Format a canonical UnitArrow unit string for human-readable chart axes & badges.
 */
const DISPLAY_OVERRIDES = {
  degree_Celsius: '°C',
  degC: '°C',
  fahrenheit: '°F',
  degF: '°F',
  delta_degC: 'Δ°C',
  pu: 'p.u.',
  'W*m^-2': 'W/m²',
  'm*s^-1': 'm/s',
  'km*h^-1': 'km/h',
  'mi*h^-1': 'mph',
  'MW*h^-1': 'MW/h',
  'kW*h^-1': 'kW/h',
  US_household_power: 'Households',
  kUS_household_power: 'k Households',
  MUS_household_power: 'M Households',
  US_household_yr: 'Households·yr',
  kUS_household_yr: 'k Households·yr',
};

const UNIT_TOOLTIPS = {
  US_household_power: 'US Households (1.2 kW EIA average continuous draw)',
  kUS_household_power: 'Thousands of US Households (1.2 kW EIA average draw)',
  MUS_household_power: 'Millions of US Households (1.2 kW EIA average draw)',
  US_household_yr: 'US Households of Annual Energy (10.5 MWh/yr EIA average)',
  kUS_household_yr: 'Thousands of US Households of Annual Energy (10.5 MWh/yr)',
};

export function formatUnitDisplay(unit) {
  if (!unit || typeof unit !== 'string') return '';
  return DISPLAY_OVERRIDES[unit] ?? unit;
}

export function formatUnitTooltip(unit) {
  if (!unit || typeof unit !== 'string') return '';
  return UNIT_TOOLTIPS[unit] ?? `Display in ${formatUnitDisplay(unit)}`;
}

/**
 * Primary engineering display-unit groups (shown directly as chips).
 */
const PRIMARY_UNIT_GROUPS = [
  ['MW', 'GW', 'TW'],
  ['kW', 'MW', 'W'],
  ['MWh', 'GWh', 'TWh'],
  ['kWh', 'MWh', 'Wh'],
  ['kVA', 'MVA'],
  ['kV', 'V'],
  ['degree_Celsius', 'fahrenheit', 'K'],
  ['m*s^-1', 'km*h^-1', 'mi*h^-1'],
];

/**
 * Niche / human-scale equivalent units (tucked under a secondary "More" menu).
 */
const NICHE_UNIT_MAP = {
  MW: ['kUS_household_power'],
  GW: ['kUS_household_power'],
  TW: ['kUS_household_power'],
  kW: ['US_household_power'],
  W: ['US_household_power'],
  MWh: ['kUS_household_yr'],
  GWh: ['kUS_household_yr'],
  TWh: ['kUS_household_yr'],
  kWh: ['US_household_yr'],
  Wh: ['US_household_yr'],
};

/**
 * Recommended default display unit for a chart's source unit:
 * - Bulk PCM (`MW`) defaults to `GW`
 * - Distribution (`kW`) defaults to `kW`
 */
export function defaultDisplayUnit(sourceUnit) {
  if (!sourceUnit) return null;
  if (sourceUnit === 'MW') return 'GW';
  if (sourceUnit === 'kW') return 'kW';
  return sourceUnit;
}

export function primaryDisplayUnits(canonicalUnit) {
  if (!canonicalUnit) return [];
  const exact = PRIMARY_UNIT_GROUPS.find((g) => g[0] === canonicalUnit);
  if (exact) return [...exact];
  const group = PRIMARY_UNIT_GROUPS.find((g) => g.includes(canonicalUnit));
  return group ? [...group] : [];
}

export function nicheDisplayUnits(canonicalUnit) {
  if (!canonicalUnit) return [];
  return [...(NICHE_UNIT_MAP[canonicalUnit] || [])];
}

export function compatibleDisplayUnits(canonicalUnit) {
  if (!canonicalUnit) return [];
  const primary = primaryDisplayUnits(canonicalUnit);
  const niche = nicheDisplayUnits(canonicalUnit);
  return [...primary, ...niche.filter((u) => !primary.includes(u))];
}

// ---------------------------------------------------------------------------
// Lazy singleton WASM runtime
// ---------------------------------------------------------------------------

let _runtimePromise = null;

/**
 * Load `unitarrow_wasm.wasm` and the backend's composed registry once per page.
 * Returns `{ canonicalize, convert, convertArray, suggest, registryInfo }`.
 */
export function getUnitArrowRuntime() {
  if (_runtimePromise) return _runtimePromise;
  _runtimePromise = (async () => {
    const [mod, toml] = await Promise.all([
      WebAssembly.instantiateStreaming(fetch('/api/units/wasm'), {}).catch(async () => {
        const res = await fetch('/api/units/wasm');
        if (!res.ok) throw new Error(`Failed to fetch /api/units/wasm (${res.status})`);
        return WebAssembly.instantiate(await res.arrayBuffer(), {});
      }),
      fetch('/api/units/registry.toml').then((r) => {
        if (!r.ok) throw new Error(`Failed to fetch /api/units/registry.toml (${r.status})`);
        return r.text();
      }),
    ]);

    const wasm = mod.instance.exports;
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    function mem() {
      return new Uint8Array(wasm.memory.buffer);
    }

    function call(fn, str) {
      const bytes = enc.encode(str);
      const ptr = wasm.ua_alloc(bytes.length);
      mem().set(bytes, ptr);
      try {
        const packed = fn(ptr, bytes.length);
        const rPtr = Number(packed >> 32n);
        const rLen = Number(packed & 0xffffffffn);
        const text = dec.decode(mem().subarray(rPtr, rPtr + rLen));
        wasm.ua_free(rPtr, rLen);
        return JSON.parse(text);
      } finally {
        wasm.ua_free(ptr, bytes.length);
      }
    }

    const loaded = call(wasm.ua_load_registry, toml);
    if (!loaded.ok) {
      throw new Error(`UnitArrow registry load failed (${loaded.code}): ${loaded.message}`);
    }

    function convert(fromUnit, toUnit) {
      return call(wasm.ua_convert, `${fromUnit}\n${toUnit}`);
    }

    function convertArray(values, fromUnit, toUnit) {
      if (!fromUnit || !toUnit || fromUnit === toUnit) {
        return { ok: true, values: Array.from(values), factor: 1, offset: 0, formula: 'y = x' };
      }
      const r = convert(fromUnit, toUnit);
      if (!r.ok) return r;
      const piPow = r.pi ? Math.pow(Math.PI, r.pi) : 1;
      const factor = (Number(BigInt(r.num)) / Number(BigInt(r.den))) * piPow;
      const offset = Number(BigInt(r.offNum)) / Number(BigInt(r.offDen));
      const out = values.map((v) => (v == null || !Number.isFinite(v) ? v : v * factor + offset));
      return { ok: true, values: out, factor, offset, formula: r.formula };
    }

    return {
      registryInfo: loaded,
      canonicalize: (s) => call(wasm.ua_canonicalize, s),
      convert,
      convertArray,
      suggest: (s) => call(wasm.ua_suggest, s),
    };
  })().catch((err) => {
    _runtimePromise = null;
    throw err;
  });
  return _runtimePromise;
}
