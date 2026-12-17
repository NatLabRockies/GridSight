/**
 * weatherLayers.js
 *
 * Pure helpers and Deck.gl layer builders for GridSight's generic Weather &
 * Extreme-Event Storm visualization overlays:
 *   1. IEM Historical NEXRAD Storm Radar (`TileLayer` + `BitmapLayer`)
 *   2. Mesh / County Choropleth (`GeoJsonLayer` with meteorological color ramps,
 *      translucent cloud-cover shadow overlay, solar GHI, load density, and
 *      0 °C / 32 °F freezing-front highlight)
 *   3. Animated Wind Streamlines (`PathLayer` driven by u10_ms / v10_ms)
 *
 * All weather layers default to OFF so standard bulk-system scenarios stay
 * uncluttered until the user or a Story chapter explicitly enables them.
 */

import { GeoJsonLayer, PathLayer, BitmapLayer } from '@deck.gl/layers';
import { TileLayer } from '@deck.gl/geo-layers';

export const DEFAULT_WEATHER_STATE = {
  panelOpen: false,
  activePreset: null,
  weatherRegion: '',
  weatherVariable: 'cum_snowfall_cm',
  radarEnabled: false,
  radarOpacity: 0.65,
  choroplethEnabled: false,
  choroplethOpacity: 0.55,
  choroplethExtruded: false,
  windStreamlinesEnabled: false,
  cumulativeWindowStart: '',
  meshResolution: 6,
  overrideTimestampUtc: '',
  syncWithMainClock: true,
  stepMinutes: 5,
  playbackSpeed: 1,
  anchorMode: 'floating',
};

export const WEATHER_PRESETS = [
  {
    id: 'tx_uri_2021',
    name: '2021 Texas Winter Storm Uri',
    shortName: 'TX Winter Storm Uri',
    region: 'tx_uri_2021',
    startDate: '2021-02-12',
    endDate: '2021-02-20',
    defaultTimestampUtc: '2021-02-15T12:00:00Z',
    center: { latitude: 31.4, longitude: -98.8, zoom: 5.5 },
    defaultVariable: 'cum_snowfall_cm',
    radarEnabled: true,
    choroplethEnabled: true,
    windStreamlinesEnabled: true,
    meshResolution: 5,
  },
  {
    id: 'pnw_ice_2024',
    name: '2024 PNW / Lane County Ice Storm',
    shortName: 'PNW Ice Storm 2024',
    region: 'pnw_ice_2024',
    startDate: '2024-01-12',
    endDate: '2024-01-19',
    defaultTimestampUtc: '2024-01-14T15:00:00Z',
    center: { latitude: 44.12, longitude: -123.08, zoom: 8.4 },
    defaultVariable: 'cum_freezing_rain_mm',
    radarEnabled: true,
    choroplethEnabled: true,
    windStreamlinesEnabled: true,
    meshResolution: 6,
  },
  {
    id: 'pnw_heat_2021',
    name: '2021 Pacific NW Heat Dome',
    shortName: 'PNW Heat Dome 2021',
    region: 'pnw_heat_2021',
    startDate: '2021-06-25',
    endDate: '2021-07-02',
    defaultTimestampUtc: '2021-06-28T22:00:00Z',
    center: { latitude: 45.2, longitude: -121.8, zoom: 6.2 },
    defaultVariable: 'temp_c',
    radarEnabled: false,
    choroplethEnabled: true,
    windStreamlinesEnabled: false,
    meshResolution: 5,
  },
  {
    id: 'ca_cats_feb2019_ar',
    name: '2019 CA Atmospheric River (CATS)',
    shortName: 'CA Atmospheric River 2019',
    region: 'ca_cats_feb2019_ar',
    startDate: '2019-02-13',
    endDate: '2019-02-15',
    defaultTimestampUtc: '2019-02-14T10:00:00Z',
    center: { latitude: 36.8, longitude: -119.4, zoom: 5.6 },
    defaultVariable: 'precip_mm',
    radarEnabled: true,
    choroplethEnabled: false,
    windStreamlinesEnabled: true,
    meshResolution: 5,
  },
];

export const WEATHER_VARIABLES = [
  {
    id: 'cum_snowfall_cm',
    label: 'Cumulative Snowfall',
    unit: 'cm',
    domain: [0, 25],
    stops: [
      [0.0, [180, 220, 255, 0]],
      [0.15, [158, 212, 255, 160]],
      [0.5, [106, 81, 205, 210]],
      [0.85, [197, 27, 138, 235]],
      [1.0, [255, 235, 255, 250]],
    ],
    legendGradient: 'linear-gradient(90deg, rgba(158,212,255,0.2), #6a51cd, #c51b8a, #ffebff)',
  },
  {
    id: 'cum_freezing_rain_mm',
    label: 'Cumulative Ice / Freezing Rain',
    unit: 'mm',
    domain: [0, 30],
    stops: [
      [0.0, [0, 229, 255, 0]],
      [0.2, [0, 229, 255, 165]],
      [0.55, [41, 121, 255, 215]],
      [0.85, [255, 45, 155, 240]],
      [1.0, [255, 180, 230, 255]],
    ],
    legendGradient: 'linear-gradient(90deg, rgba(0,229,255,0.2), #00e5ff, #2979ff, #ff2d9b)',
  },
  {
    id: 'temp_c',
    label: 'Temperature (0 °C / 32 °F Front)',
    unit: '°C',
    domain: [-20, 45],
    stops: [
      [0.0, [29, 53, 158, 235]],
      [0.28, [69, 147, 230, 215]],
      [0.308, [224, 247, 255, 225]], // ~0 °C freezing front
      [0.55, [253, 216, 118, 205]],
      [0.8, [244, 109, 67, 225]],
      [1.0, [165, 0, 38, 245]],
    ],
    legendGradient: 'linear-gradient(90deg, #1d359e, #4593e6, #e0f7ff 31%, #fdd876, #f46d43, #a50026)',
    highlightFreezingFront: true,
  },
  {
    id: 'wind_gusts_10m_ms',
    label: 'Wind Gusts (10m)',
    unit: 'm/s',
    domain: [0, 30],
    stops: [
      [0.0, [20, 120, 130, 40]],
      [0.35, [38, 166, 154, 175]],
      [0.65, [255, 193, 7, 215]],
      [1.0, [211, 47, 47, 245]],
    ],
    legendGradient: 'linear-gradient(90deg, rgba(20,120,130,0.25), #26a69a, #ffc107, #d32f2f)',
  },
  {
    id: 'cloud_cover_pct',
    label: 'Cloud Cover (Shadow Overlay)',
    unit: '%',
    domain: [0, 100],
    stops: [
      [0.0, [220, 230, 242, 0]],
      [0.25, [195, 210, 228, 70]],
      [0.6, [150, 170, 195, 145]],
      [1.0, [95, 115, 140, 210]],
    ],
    legendGradient: 'linear-gradient(90deg, rgba(220,230,242,0.05), rgba(150,170,195,0.6), rgba(95,115,140,0.88))',
  },
  {
    id: 'ghi_w_m2',
    label: 'Solar Irradiance (GHI)',
    unit: 'W/m²',
    domain: [0, 1000],
    stops: [
      [0.0, [30, 41, 59, 60]],
      [0.3, [180, 83, 9, 170]],
      [0.7, [245, 158, 11, 215]],
      [1.0, [254, 240, 138, 245]],
    ],
    legendGradient: 'linear-gradient(90deg, rgba(30,41,59,0.35), #b45309, #f59e0b, #fef08a)',
  },
  {
    id: 'load_kw_per_km2',
    label: 'Distribution Load Density',
    unit: 'kW/km²',
    domain: [0, 400],
    stops: [
      [0.0, [68, 1, 84, 50]],
      [0.25, [59, 82, 139, 180]],
      [0.55, [33, 145, 140, 210]],
      [0.8, [94, 201, 98, 230]],
      [1.0, [253, 231, 37, 245]],
    ],
    legendGradient: 'linear-gradient(90deg, #440154, #3b528b, #21918c, #5ec962, #fde725)',
  },
];

export function getWeatherVariableMeta(variableId) {
  return WEATHER_VARIABLES.find((v) => v.id === variableId) || WEATHER_VARIABLES[0];
}

export function normalizeWeatherConfig(raw) {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_WEATHER_STATE };
  return {
    panelOpen: !!raw.panelOpen,
    activePreset: raw.activePreset ?? null,
    weatherRegion: typeof raw.weatherRegion === 'string' ? raw.weatherRegion : '',
    weatherVariable: WEATHER_VARIABLES.some((v) => v.id === raw.weatherVariable)
      ? raw.weatherVariable
      : DEFAULT_WEATHER_STATE.weatherVariable,
    radarEnabled: !!raw.radarEnabled,
    radarOpacity: Number.isFinite(Number(raw.radarOpacity))
      ? Math.max(0, Math.min(1, Number(raw.radarOpacity)))
      : DEFAULT_WEATHER_STATE.radarOpacity,
    choroplethEnabled: !!raw.choroplethEnabled,
    choroplethOpacity: Number.isFinite(Number(raw.choroplethOpacity))
      ? Math.max(0, Math.min(1, Number(raw.choroplethOpacity)))
      : DEFAULT_WEATHER_STATE.choroplethOpacity,
    choroplethExtruded: !!raw.choroplethExtruded,
    windStreamlinesEnabled: !!raw.windStreamlinesEnabled,
    cumulativeWindowStart: typeof raw.cumulativeWindowStart === 'string' ? raw.cumulativeWindowStart : '',
    meshResolution: Number.isFinite(Number(raw.meshResolution))
      ? Math.max(4, Math.min(9, Math.round(Number(raw.meshResolution))))
      : DEFAULT_WEATHER_STATE.meshResolution,
    overrideTimestampUtc: typeof raw.overrideTimestampUtc === 'string' ? raw.overrideTimestampUtc : '',
    syncWithMainClock: raw.syncWithMainClock !== undefined ? !!raw.syncWithMainClock : DEFAULT_WEATHER_STATE.syncWithMainClock,
    stepMinutes: [5, 15, 60].includes(Number(raw.stepMinutes)) ? Number(raw.stepMinutes) : DEFAULT_WEATHER_STATE.stepMinutes,
    playbackSpeed: [1, 2, 4].includes(Number(raw.playbackSpeed)) ? Number(raw.playbackSpeed) : DEFAULT_WEATHER_STATE.playbackSpeed,
    anchorMode: ['floating', 'tray', 'bottom', 'side-left', 'side-right'].includes(raw.anchorMode)
      ? raw.anchorMode
      : DEFAULT_WEATHER_STATE.anchorMode,
  };
}

/**
 * Build a uniform UTC ISO timestamp array between ``startIso`` and ``endIso``
 * at ``stepMinutes`` cadence (e.g. 5, 15, or 60) for GridSight's unified main clock.
 */
export function buildStormTimestamps(startIso, endIso, stepMinutes = 60, maxPoints = 4000) {
  const toMs = (s) => {
    if (!s) return NaN;
    let norm = String(s).trim();
    if (norm.includes(' ') && !norm.includes('T')) norm = norm.replace(' ', 'T');
    if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(norm)) norm += 'Z';
    return Date.parse(norm);
  };
  const startMs = toMs(startIso);
  const endMs = toMs(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return [];
  const stepMs = Math.max(1, Number(stepMinutes || 60)) * 60 * 1000;
  const out = [];
  for (let ms = startMs; ms <= endMs && out.length < maxPoints; ms += stepMs) {
    out.push(new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'));
  }
  return out;
}

/**
 * Advance an ISO-8601 UTC timestamp by ``deltaMinutes`` (e.g. 5, 15, 60),
 * wrapping smoothly within ``[minIso, maxIso]`` when bounds are provided.
 */
export function advanceTimestampUtc(tsInput, deltaMinutes, minIso = '', maxIso = '') {
  const toDate = (s) => {
    if (!s) return null;
    let norm = String(s).trim();
    if (norm.includes(' ') && !norm.includes('T')) norm = norm.replace(' ', 'T');
    if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(norm)) norm += 'Z';
    const d = new Date(norm);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const cur = toDate(tsInput) || toDate(minIso);
  if (!cur) return '';
  let nextMs = cur.getTime() + Number(deltaMinutes || 5) * 60 * 1000;
  const minD = toDate(minIso);
  const maxD = toDate(maxIso);
  if (minD && maxD && maxD.getTime() > minD.getTime()) {
    if (nextMs > maxD.getTime()) nextMs = minD.getTime();
    if (nextMs < minD.getTime()) nextMs = maxD.getTime();
  }
  return new Date(nextMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function serializeWeatherConfig(state) {
  const n = normalizeWeatherConfig(state);
  const anyActive = n.panelOpen || n.radarEnabled || n.choroplethEnabled || n.windStreamlinesEnabled || !!n.weatherRegion;
  if (!anyActive) return null;
  return n;
}

/**
 * Quantize any ISO-8601 or GridSight clock timestamp string to the nearest
 * 5-minute UTC step formatted for IEM Historical NEXRAD WMS (`YYYY-MM-DDTHH:MM:00Z`).
 */
export function quantizeNexradTimestamp(tsInput) {
  if (!tsInput) return null;
  let s = String(tsInput).trim();
  if (!s) return null;
  if (s.includes(' ') && !s.includes('T')) s = s.replace(' ', 'T');
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) s += 'Z';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  const stepMs = 5 * 60 * 1000;
  const snapped = new Date(Math.round(d.getTime() / stepMs) * stepMs);
  return snapped.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Convert Web Mercator tile (x, y, z) to EPSG:3857 bounding box [minX, minY, maxX, maxY]. */
export function tileToMercatorBbox(x, y, z) {
  const earthHalf = 20037508.342789244;
  const n = Math.pow(2, z);
  const tileSize = (2 * earthHalf) / n;
  const minX = -earthHalf + x * tileSize;
  const maxX = minX + tileSize;
  const maxY = earthHalf - y * tileSize;
  const minY = maxY - tileSize;
  return [minX, minY, maxX, maxY];
}

/** Build a locally-cached GridSight proxy URL for a single regional NEXRAD PNG frame. */
export function buildCachedNexradFrameUrl(bbox, timestampUtc, width = 768, height = 512) {
  const snapped = quantizeNexradTimestamp(timestampUtc) || '2021-02-15T12:00:00Z';
  const bboxStr = bbox.map((v) => Number(v).toFixed(1)).join(',');
  return `/api/extensions/weather/asset/radar_frame?bbox=${encodeURIComponent(bboxStr)}&time=${encodeURIComponent(snapped)}&width=${width}&height=${height}`;
}

/**
 * Stable EPSG:4326 bounding box & resolution for fast cached radar frames.
 * Uses full CONUS (`1200x640`) when zoomed out (`zoom < 6.2`) or panned outside
 * a regional preset, and switches to crisp regional detail (`768x512`) when zoomed in.
 */
export function getNexradRegionBbox(regionOrPreset, viewState = null) {
  const conus = [-126.0, 23.0, -66.0, 50.0];
  const zoom = Number(viewState?.zoom);
  const lon = Number(viewState?.longitude);
  const lat = Number(viewState?.latitude);
  const zoomedOut = Number.isFinite(zoom) && zoom < 6.2;

  const key = String(regionOrPreset || '').toLowerCase();
  let regional = null;
  if (key.includes('tx_uri') || key.includes('texas') || key.includes('ercot')) {
    regional = [-106.0, 25.0, -92.0, 38.0];
  } else if (key.includes('pnw') || key.includes('keug') || key.includes('lane') || key.includes('oregon')) {
    regional = [-126.0, 41.5, -119.5, 47.5];
  }

  if (!regional || zoomedOut) return conus;
  if (
    Number.isFinite(lon) && Number.isFinite(lat)
    && (lon < regional[0] + 1 || lon > regional[2] - 1 || lat < regional[1] + 1 || lat > regional[3] - 1)
  ) {
    return conus;
  }
  return regional;
}

export function getNexradFrameSize(bbox) {
  const spanLon = Math.abs((bbox?.[2] ?? 0) - (bbox?.[0] ?? 0));
  return spanLon > 25 ? { width: 1200, height: 640 } : { width: 768, height: 512 };
}

// In-memory LRU cache of decoded GPU-ready ImageBitmaps (0 ms frame swap during playback)
const NEXRAD_MAX_CACHE = 160;
const _nexradBitmapCache = new Map();
const _nexradInflight = new Map();

export function getCachedNexradBitmap(bbox, timestampUtc) {
  const snapped = quantizeNexradTimestamp(timestampUtc);
  if (!snapped) return null;
  const key = `${bbox.map((v) => Number(v).toFixed(1)).join(',')}|${snapped}`;
  const hit = _nexradBitmapCache.get(key);
  if (hit) {
    // Refresh LRU order
    _nexradBitmapCache.delete(key);
    _nexradBitmapCache.set(key, hit);
    return hit;
  }
  return null;
}

export function loadNexradFrameBitmap(bbox, timestampUtc, width = 768, height = 512) {
  const snapped = quantizeNexradTimestamp(timestampUtc);
  if (!snapped) return Promise.resolve(null);
  const key = `${bbox.map((v) => Number(v).toFixed(1)).join(',')}|${snapped}`;
  const existing = getCachedNexradBitmap(bbox, snapped);
  if (existing) return Promise.resolve(existing);
  if (_nexradInflight.has(key)) return _nexradInflight.get(key);

  const url = buildCachedNexradFrameUrl(bbox, snapped, width, height);
  const promise = fetch(url)
    .then((r) => (r.ok ? r.blob() : null))
    .then((blob) => (blob && typeof createImageBitmap === 'function' ? createImageBitmap(blob) : null))
    .then((bmp) => {
      if (bmp) {
        _nexradBitmapCache.set(key, bmp);
        while (_nexradBitmapCache.size > NEXRAD_MAX_CACHE) {
          const oldestKey = _nexradBitmapCache.keys().next().value;
          const oldBmp = _nexradBitmapCache.get(oldestKey);
          _nexradBitmapCache.delete(oldestKey);
          try { oldBmp?.close?.(); } catch { /* ignore */ }
        }
      }
      return bmp;
    })
    .catch(() => null)
    .finally(() => {
      _nexradInflight.delete(key);
    });

  _nexradInflight.set(key, promise);
  return promise;
}

/**
 * Fast single-image NEXRAD radar layer (replaces 16-25 tiles/frame with 1 cached
 * regional BitmapLayer for 60 FPS zero-flicker playback).
 */
export function buildFastNexradBitmapLayer({ enabled, image, bounds, opacity = 0.65 }) {
  if (!enabled || !image || !Array.isArray(bounds) || bounds.length !== 4) return null;
  return new BitmapLayer({
    id: 'weather-nexrad-radar-fast',
    image,
    bounds,
    opacity: Math.max(0, Math.min(1, Number(opacity) || 0.65)),
    pickable: false,
  });
}

/** Build a locally-cached GridSight proxy URL for an IEM Historical NEXRAD tile. */
export function buildCachedNexradTileUrl(x, y, z, timestampUtc) {
  const snapped = quantizeNexradTimestamp(timestampUtc) || '2021-02-15T12:00:00Z';
  return `/api/extensions/weather/asset/radar_tile?z=${z}&x=${x}&y=${y}&time=${encodeURIComponent(snapped)}`;
}

/** Build an IEM Historical NEXRAD WMS tile URL for a quantized 5-minute UTC timestamp. */
export function buildIemNexradWmsUrl(x, y, z, timestampUtc) {
  const snapped = quantizeNexradTimestamp(timestampUtc) || '2021-02-15T12:00:00Z';
  const [minX, minY, maxX, maxY] = tileToMercatorBbox(x, y, z);
  const bbox = `${minX.toFixed(2)},${minY.toFixed(2)},${maxX.toFixed(2)},${maxY.toFixed(2)}`;
  return (
    'https://mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0q-t.cgi'
    + '?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap'
    + '&LAYERS=nexrad-n0q-wmst&STYLES=&FORMAT=image/png&TRANSPARENT=true'
    + '&SRS=EPSG:3857&WIDTH=256&HEIGHT=256'
    + `&TIME=${encodeURIComponent(snapped)}`
    + `&BBOX=${bbox}`
  );
}

/** Interpolate an RGBA color from a meteorological variable's color stops. */
export function sampleWeatherColor(variableId, value, opacityScale = 1.0) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return [0, 0, 0, 0];
  }
  const meta = getWeatherVariableMeta(variableId);
  const [minV, maxV] = meta.domain;
  const t = Math.max(0, Math.min(1, (Number(value) - minV) / (maxV - minV || 1)));
  const stops = meta.stops;
  let lo = stops[0];
  let hi = stops[stops.length - 1];
  for (let i = 0; i < stops.length - 1; i += 1) {
    if (t >= stops[i][0] && t <= stops[i + 1][0]) {
      lo = stops[i];
      hi = stops[i + 1];
      break;
    }
  }
  const span = hi[0] - lo[0] || 1;
  const f = Math.max(0, Math.min(1, (t - lo[0]) / span));
  return [
    Math.round(lo[1][0] + (hi[1][0] - lo[1][0]) * f),
    Math.round(lo[1][1] + (hi[1][1] - lo[1][1]) * f),
    Math.round(lo[1][2] + (hi[1][2] - lo[1][2]) * f),
    Math.round((lo[1][3] + (hi[1][3] - lo[1][3]) * f) * Math.max(0, Math.min(1, opacityScale))),
  ];
}

/**
 * Layer 1: Historical / Live IEM NEXRAD Storm Radar (`TileLayer` + `BitmapLayer`).
 * Positioned beneath GridSight transmission/distribution vector layers.
 */
export function buildNexradRadarLayer({ enabled, timestampUtc, opacity = 0.65 }) {
  if (!enabled) return null;
  const snapped = quantizeNexradTimestamp(timestampUtc) || '2021-02-15T12:00:00Z';
  return new TileLayer({
    id: 'weather-nexrad-radar',
    data: snapped,
    minZoom: 3,
    maxZoom: 10,
    tileSize: 256,
    maxRequests: 6,
    debounceTime: 120,
    refinementStrategy: 'best-available',
    updateTriggers: { getTileData: [snapped] },
    opacity: Math.max(0, Math.min(1, Number(opacity) || 0.65)),
    getTileData: ({ index, signal }) => {
      const { x, y, z } = index;
      const localUrl = buildCachedNexradTileUrl(x, y, z, snapped);
      const fallbackUrl = buildIemNexradWmsUrl(x, y, z, snapped);
      return fetch(localUrl, { signal })
        .then((r) => (r.ok ? r.blob() : fetch(fallbackUrl, { signal }).then((r2) => (r2.ok ? r2.blob() : null))))
        .catch(() => (signal?.aborted ? null : fetch(fallbackUrl, { signal }).then((r2) => (r2.ok ? r2.blob() : null)).catch(() => null)))
        .then((blob) => (blob && typeof createImageBitmap === 'function' ? createImageBitmap(blob) : null))
        .catch(() => null);
    },
    renderSubLayers: (props) => {
      const { boundingBox } = props.tile;
      if (!props.data) return null;
      return new BitmapLayer(props, {
        data: null,
        image: props.data,
        bounds: [boundingBox[0][0], boundingBox[0][1], boundingBox[1][0], boundingBox[1][1]],
      });
    },
  });
}

/**
 * Layer 2: Weather Mesh / County Choropleth (`GeoJsonLayer`).
 * Highlights the 0 °C / 32 °F freezing front when `variable === 'temp_c'`.
 */
export function buildWeatherChoroplethLayer({
  enabled,
  features,
  variable = 'cum_snowfall_cm',
  opacity = 0.55,
  extruded = false,
}) {
  if (!enabled || !Array.isArray(features) || features.length === 0) return null;
  const meta = getWeatherVariableMeta(variable);
  const [minV, maxV] = meta.domain;
  const span = Math.max(1e-6, maxV - minV);

  return new GeoJsonLayer({
    id: `weather-choropleth-${variable}`,
    data: { type: 'FeatureCollection', features },
    pickable: true,
    stroked: true,
    filled: true,
    extruded: !!extruded,
    wireframe: false,
    lineWidthMinPixels: meta.highlightFreezingFront ? 1.5 : 0.75,
    getFillColor: (f) => {
      const val = f?.properties?.[variable];
      return sampleWeatherColor(variable, val, opacity);
    },
    getLineColor: (f) => {
      if (meta.highlightFreezingFront) {
        const temp = Number(f?.properties?.temp_c);
        // Crisp 0 °C / 32 °F freezing-front contour highlight
        if (Number.isFinite(temp) && Math.abs(temp) <= 1.75) {
          return [0, 245, 255, 245];
        }
      }
      return [255, 255, 255, 45];
    },
    getLineWidth: (f) => {
      if (meta.highlightFreezingFront) {
        const temp = Number(f?.properties?.temp_c);
        if (Number.isFinite(temp) && Math.abs(temp) <= 1.75) return 3;
      }
      return 1;
    },
    getElevation: (f) => {
      if (!extruded) return 0;
      const val = Number(f?.properties?.[variable]);
      if (!Number.isFinite(val)) return 0;
      return Math.max(0, ((val - minV) / span) * 28000);
    },
    updateTriggers: {
      getFillColor: [variable, opacity],
      getLineColor: [variable],
      getLineWidth: [variable],
      getElevation: [variable, extruded],
    },
  });
}

/**
 * Layer 3: Animated Wind Streamlines (`PathLayer`) driven by u10_ms / v10_ms.
 * `phase` in [0, 1) smoothly advects each streamline segment along the wind vector.
 */
export function buildWeatherWindLayer({ enabled, windVectors, phase = 0, opacity = 0.85 }) {
  if (!enabled || !Array.isArray(windVectors) || windVectors.length === 0) return null;

  const paths = [];
  for (let i = 0; i < windVectors.length; i += 1) {
    const w = windVectors[i];
    const u = Number(w.u10_ms);
    const v = Number(w.v10_ms);
    const lon = Number(w.lon);
    const lat = Number(w.lat);
    if (!Number.isFinite(u) || !Number.isFinite(v) || !Number.isFinite(lon) || !Number.isFinite(lat)) {
      continue;
    }
    const speed = Math.hypot(u, v);
    if (speed < 0.3) continue;

    // Stagger per-vector phase so streamlines flow continuously rather than jumping in unison
    const p = (phase + ((i * 0.173) % 1)) % 1;
    const scaleDeg = 0.028; // visual length per m/s
    const dx = u * scaleDeg;
    const dy = v * scaleDeg;

    const x0 = lon + (p - 0.5) * dx;
    const y0 = lat + (p - 0.5) * dy;
    const x1 = x0 + dx * 0.55;
    const y1 = y0 + dy * 0.55;
    const fade = Math.sin(p * Math.PI);

    paths.push({
      path: [[x0, y0], [x1, y1]],
      speed,
      alpha: Math.round(255 * fade * opacity),
    });
  }

  return new PathLayer({
    id: 'weather-wind-streamlines',
    data: paths,
    pickable: false,
    widthUnits: 'pixels',
    widthMinPixels: 1.5,
    capRounded: true,
    getPath: (d) => d.path,
    getWidth: (d) => Math.min(4.0, 1.4 + d.speed * 0.1),
    getColor: (d) => {
      if (d.speed >= 15) return [255, 110, 110, d.alpha];
      if (d.speed >= 9) return [255, 213, 79, d.alpha];
      return [128, 222, 234, d.alpha];
    },
    updateTriggers: {
      getPath: [phase],
      getColor: [phase, opacity],
    },
  });
}
