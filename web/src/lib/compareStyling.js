/**
 * Cross-Scenario Delta Visual Flavors & Styling Helpers.
 *
 * Pure functions (no React / browser globals) so they can be unit-tested
 * directly under Vitest and reused across Single Delta, Curtain Swipe,
 * N-Way Multi-Pane Grid, and Pop-Out Synced Tabs.
 */

export const DELTA_FLAVORS = [
  {
    id: "alpha_emphasis",
    label: "Alpha Dimming",
    description:
      "Keeps native technology/voltage colors while fading unchanged assets and brightening large differences.",
  },
  {
    id: "diverging",
    label: "Diverging (Blue/Red)",
    description:
      "Classic diverging ramp centered at zero: cool blue = decrease, neutral = unchanged, orange/red = increase.",
  },
  {
    id: "normalized_pct",
    label: "Normalized %",
    description:
      "Normalizes small and large assets onto a symmetric -100%..+100% diverging scale.",
  },
  {
    id: "signed_mw",
    label: "Signed Δ MW",
    description:
      "High-contrast signed MW difference with radius/width scaled directly by |Δ|.",
  },
];

export const ALIGNMENT_MODES = [
  { id: "summary", label: "Summary (Period)" },
  { id: "sun_sat_window", label: "Sun–Sat Window" },
  { id: "day_of_year", label: "Calendar (MM-DD)" },
  { id: "exact", label: "Exact Timestamp" },
];

export const WINDOW_PRESETS = [
  { id: "full", label: "Full Scenario" },
  { id: "peak_load_week", label: "Peak Load Week (Sun–Sat)" },
  { id: "min_net_load_week", label: "Min Net Load Week (Sun–Sat)" },
  { id: "peak_curtailment_week", label: "Peak Curtailment Week (Sun–Sat)" },
  { id: "peak_congestion_week", label: "Peak Congestion Week (Sun–Sat)" },
];

export const GEN_DELTA_METRICS = [
  { id: "generation", label: "Δ Generation (MW)" },
  { id: "availability", label: "Δ Availability (MW)" },
  { id: "curtailment", label: "Δ Curtailment (MW)" },
  { id: "capacity_factor", label: "Δ Capacity Factor (%)" },
];

export const TX_DELTA_METRICS = [
  { id: "loading_pct", label: "Δ Loading (%)" },
  { id: "signed_flow_mw", label: "Signed Δ Flow (MW)" },
  { id: "abs_flow_mw", label: "Δ |Flow| (MW)" },
];

// GAT standard technology colors (RGB) for Alpha-Emphasis Dimming preservation
const TECH_RGB = {
  PV: [255, 201, 3],
  UPV: [255, 201, 3],
  dPV: [255, 171, 2],
  CSP: [252, 118, 26],
  "Onshore Wind": [0, 182, 239],
  "Land-based Wind": [0, 182, 239],
  "Offshore Wind": [16, 107, 167],
  Wind: [0, 182, 239],
  Hydro: [24, 127, 148],
  "Pumped Hydro": [204, 0, 121],
  Battery: [255, 74, 136],
  BESS: [255, 74, 136],
  "Gas-CC": [82, 33, 107],
  "Gas-CT": [194, 161, 219],
  "Oil-Gas-Steam": [61, 51, 118],
  Coal: [70, 76, 85],
  Nuclear: [130, 0, 0],
  Geothermal: [169, 98, 53],
  Biopower: [91, 152, 68],
  "Net Imports": [39, 98, 196],
  Other: [160, 168, 184],
};

const VOLTAGE_RGB = {
  "500+ kV": [229, 57, 53],
  "345-500 kV": [251, 140, 0],
  "230-345 kV": [253, 216, 53],
  "115-230 kV": [67, 160, 71],
  "<115 kV": [30, 136, 229],
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a, b, t) {
  return Math.round(a + (b - a) * clamp(t, 0, 1));
}

/**
 * Diverging blue <- grey -> red-orange color ramp for signed t in [-1, 1].
 */
export function divergingRgba(signedT, alpha = 235) {
  const t = clamp(Number(signedT) || 0, -1, 1);
  if (Math.abs(t) < 0.03) {
    return [130, 138, 150, Math.min(alpha, 95)];
  }
  if (t > 0) {
    // Neutral light warm -> vivid orange -> crimson red
    const r = lerp(240, 239, t);
    const g = lerp(195, 58, t);
    const b = lerp(155, 42, t);
    return [r, g, b, alpha];
  }
  const u = -t;
  // Neutral cool -> sky blue -> deep cobalt blue
  const r = lerp(165, 25, u);
  const g = lerp(205, 118, u);
  const b = lerp(240, 235, u);
  return [r, g, b, alpha];
}

/**
 * Compute fill/stroke RGBA for a delta feature across all 4 flavors and
 * Union-Topology lifecycle states (common | added | retired).
 */
export function deltaFeatureColor(props, { flavor = "alpha_emphasis", layerKind = "generators", alphaFloor = 28 } = {}) {
  const lifecycle = props?.lifecycle || "common";
  const delta = Number(props?.delta || 0);
  const norm = clamp(Number(props?.norm_delta || 0), 0, 1);
  const sign = delta >= 0 ? 1 : -1;

  // Union topology explicit lifecycle markers
  if (lifecycle === "added") {
    return [0, 225, 175, 245]; // vivid emerald-cyan = New asset in B
  }
  if (lifecycle === "retired") {
    return [235, 95, 115, 155]; // faded coral-red = Retired asset (only in A)
  }

  if (flavor === "alpha_emphasis") {
    const baseRgb =
      layerKind === "transmission"
        ? VOLTAGE_RGB[props?.voltage_class] || [140, 165, 195]
        : TECH_RGB[props?.display_group] || [160, 168, 184];
    // Non-linear ramp so tiny noise stays dimmed while real changes pop sharply
    const emphasized = Math.pow(norm, 0.7);
    const alpha = Math.round(clamp(alphaFloor + emphasized * (255 - alphaFloor), alphaFloor, 255));
    return [baseRgb[0], baseRgb[1], baseRgb[2], alpha];
  }

  if (flavor === "normalized_pct") {
    const pct = props?.pct_delta != null ? Number(props.pct_delta) : delta;
    const signedT = clamp(pct / 100.0, -1, 1);
    const alpha = Math.round(75 + Math.abs(signedT) * 180);
    return divergingRgba(signedT, alpha);
  }

  if (flavor === "signed_mw") {
    const signedT = sign * Math.pow(norm, 0.65);
    const alpha = Math.round(65 + norm * 190);
    return divergingRgba(signedT, alpha);
  }

  // Default: diverging
  const signedT = sign * norm;
  const alpha = Math.round(80 + norm * 175);
  return divergingRgba(signedT, alpha);
}

/**
 * Outline ring color for generators (shows sign direction even in Alpha-Emphasis
 * mode where fill preserves native technology color, and highlights Added/Retired).
 */
export function deltaFeatureStroke(props, { flavor = "alpha_emphasis" } = {}) {
  const lifecycle = props?.lifecycle || "common";
  const delta = Number(props?.delta || 0);
  const norm = clamp(Number(props?.norm_delta || 0), 0, 1);
  if (lifecycle === "added") return [180, 255, 235, 255];
  if (lifecycle === "retired") return [255, 120, 130, 220];
  if (flavor === "alpha_emphasis") {
    if (norm < 0.08) return [0, 0, 0, 0];
    return delta >= 0 ? [255, 92, 64, Math.round(140 + norm * 115)] : [40, 155, 255, Math.round(140 + norm * 115)];
  }
  return [20, 24, 30, Math.round(90 + norm * 120)];
}

/**
 * Pixel radius for a generator delta point.
 */
export function deltaGeneratorRadius(props, { flavor = "alpha_emphasis" } = {}) {
  const lifecycle = props?.lifecycle || "common";
  const norm = clamp(Number(props?.norm_delta || 0), 0, 1);
  const cap = Number(props?.capacity_mw || 0);
  if (lifecycle === "added" || lifecycle === "retired") {
    return clamp(4 + Math.sqrt(Math.max(cap, 10)) * 0.35, 4, 15);
  }
  if (flavor === "alpha_emphasis") {
    // Keep physical capacity scale, subtly boost strongly changed generators
    const capR = clamp(2.5 + Math.sqrt(Math.max(cap, 1)) * 0.28, 2.5, 14);
    return capR * (0.75 + norm * 0.55);
  }
  return clamp(2.5 + norm * 13.5, 2.5, 16);
}

/**
 * Pixel width for a transmission line delta segment.
 */
export function deltaLineWidth(props, { flavor = "alpha_emphasis" } = {}) {
  const lifecycle = props?.lifecycle || "common";
  const norm = clamp(Number(props?.norm_delta || 0), 0, 1);
  if (lifecycle === "added") return 4.5;
  if (lifecycle === "retired") return 2.5;
  if (flavor === "alpha_emphasis") {
    return clamp(0.8 + norm * 5.2, 0.8, 6.5);
  }
  return clamp(1.0 + norm * 5.5, 1.0, 6.5);
}

/**
 * CSS grid columns/rows for N-way synchronized multi-pane view (1..6 panes).
 */
export function gridDimensionsForCount(count) {
  const n = Math.max(1, Math.min(6, Number(count) || 1));
  if (n === 1) return { cols: 1, rows: 1 };
  if (n === 2) return { cols: 2, rows: 1 };
  if (n <= 4) return { cols: 2, rows: 2 };
  return { cols: 3, rows: 2 };
}

/**
 * Raw (single-scenario) fill/stroke RGBA for a feature in Curtain Swipe A/B
 * or Multi-Pane "Raw" mode. Keeps native technology / voltage colors and
 * scales alpha smoothly with value magnitude.
 */
export function rawFeatureColor(
  props,
  { layerKind = "generators", valueField = "val_b", maxRef = 100 } = {},
) {
  const lifecycle = props?.lifecycle || "common";
  // If viewing Baseline A, an "added" (B-only) asset does not exist in A.
  if (valueField === "val_a" && lifecycle === "added") return [0, 0, 0, 0];
  // If viewing Target B, a "retired" (A-only) asset does not exist in B.
  if (valueField === "val_b" && lifecycle === "retired") return [0, 0, 0, 0];

  const val = Number(props?.[valueField] ?? 0);
  const absVal = Math.abs(val);
  const ref = Math.max(Number(maxRef) || 1, 1e-3);
  const t = clamp(absVal / ref, 0, 1);

  if (layerKind === "transmission") {
    const baseRgb = VOLTAGE_RGB[props?.voltage_class] || [140, 165, 195];
    const alpha = Math.round(clamp(70 + Math.pow(t, 0.7) * 185, 70, 255));
    return [baseRgb[0], baseRgb[1], baseRgb[2], alpha];
  }

  const baseRgb = TECH_RGB[props?.display_group] || [160, 168, 184];
  const alpha = Math.round(clamp(85 + Math.pow(t, 0.6) * 170, 85, 255));
  return [baseRgb[0], baseRgb[1], baseRgb[2], alpha];
}

/**
 * Pixel radius for a generator in Raw mode.
 */
export function rawGeneratorRadius(props, { valueField = "val_b" } = {}) {
  const lifecycle = props?.lifecycle || "common";
  if (valueField === "val_a" && lifecycle === "added") return 0;
  if (valueField === "val_b" && lifecycle === "retired") return 0;
  const val = Math.abs(Number(props?.[valueField] ?? 0));
  const cap = Number(props?.capacity_mw || 0);
  const basis = Math.max(val, cap * 0.25, 1);
  return clamp(2.5 + Math.sqrt(basis) * 0.3, 2.5, 14);
}

/**
 * Pixel width for a transmission line in Raw mode.
 */
export function rawLineWidth(props, { valueField = "val_b", maxRef = 100 } = {}) {
  const lifecycle = props?.lifecycle || "common";
  if (valueField === "val_a" && lifecycle === "added") return 0;
  if (valueField === "val_b" && lifecycle === "retired") return 0;
  const val = Math.abs(Number(props?.[valueField] ?? 0));
  const t = clamp(val / Math.max(Number(maxRef) || 1, 1e-3), 0, 1);
  return clamp(1.0 + t * 4.5, 1.0, 5.8);
}

/**
 * Compute bounding box [[minLon, minLat], [maxLon, maxLat]] across one or more
 * GeoJSON FeatureCollections. Returns null if no valid coordinates exist.
 */
export function computeGeoBounds(...collections) {
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;

  const visitCoord = (pt) => {
    if (!Array.isArray(pt) || pt.length < 2) return;
    const lon = Number(pt[0]);
    const lat = Number(pt[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  };

  for (const fc of collections) {
    for (const f of fc?.features || []) {
      const g = f?.geometry;
      if (!g) continue;
      if (g.type === "Point") {
        visitCoord(g.coordinates);
      } else if (g.type === "LineString") {
        for (const c of g.coordinates || []) visitCoord(c);
      } else if (g.type === "MultiLineString") {
        for (const line of g.coordinates || []) {
          for (const c of line || []) visitCoord(c);
        }
      }
    }
  }
  if (!Number.isFinite(minLon) || !Number.isFinite(minLat)) return null;
  return [
    [minLon, minLat],
    [maxLon, maxLat],
  ];
}

/**
 * Encode a pop-out pane configuration into a compact URL-safe string for
 * `?compareSlot=...` tabs.
 */
export function encodeCompareSlotParam(payload) {
  const json = JSON.stringify(payload);
  // UTF-8 safe base64url (works in both Node/Vitest and browsers)
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Decode a `?compareSlot=...` URL parameter back into a plain object, or null.
 */
export function decodeCompareSlotParam(encoded) {
  if (!encoded || typeof encoded !== "string") return null;
  try {
    const b64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const bin = atob(b64 + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Serialize/deserialize comparison config cleanly for Story chapters & Pop-Out URLs.
 */
export function serializeCompareConfig(cfg) {
  return {
    version: 1,
    layoutMode: cfg.layoutMode || "delta",
    alignment: cfg.alignment || "summary",
    aggMode: cfg.aggMode || "mean",
    stepIndex: Number.isFinite(cfg.stepIndex) ? cfg.stepIndex : 0,
    deltaFlavor: cfg.deltaFlavor || "alpha_emphasis",
    alphaFloor: cfg.alphaFloor ?? 28,
    genMetric: cfg.genMetric || "generation",
    txMetric: cfg.txMetric || "loading_pct",
    showGenerators: cfg.showGenerators !== false,
    showTransmission: cfg.showTransmission !== false,
    baselineSlotId: cfg.baselineSlotId || null,
    targetSlotId: cfg.targetSlotId || null,
    paneModes: cfg.paneModes ? { ...cfg.paneModes } : {},
    dividerPct: Number.isFinite(cfg.dividerPct) ? cfg.dividerPct : 50,
    swipeRightMode: cfg.swipeRightMode || "raw_b",
    scorecardOpen: Boolean(cfg.scorecardOpen),
    selectedEntity: cfg.selectedEntity
      ? {
          entity_id: cfg.selectedEntity.entity_id,
          layerKind: cfg.selectedEntity.layerKind || "generators",
          properties: cfg.selectedEntity.properties || {},
        }
      : null,
    slots: (cfg.slots || []).map((s) => ({
      slot_id: s.slot_id,
      project: s.project,
      scenario: s.scenario,
      label: s.label,
      window_preset: s.window_preset || "full",
      start_ts: s.start_ts || null,
      end_ts: s.end_ts || null,
    })),
  };
}
