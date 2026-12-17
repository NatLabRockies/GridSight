import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WEATHER_STATE,
  WEATHER_PRESETS,
  WEATHER_VARIABLES,
  buildIemNexradWmsUrl,
  buildNexradRadarLayer,
  buildWeatherChoroplethLayer,
  buildWeatherWindLayer,
  quantizeNexradTimestamp,
  sampleWeatherColor,
} from '../weatherLayers.js';

describe('weatherLayers', () => {
  it('defaults all weather layers to OFF so standard scenarios stay uncluttered', () => {
    expect(DEFAULT_WEATHER_STATE.panelOpen).toBe(false);
    expect(DEFAULT_WEATHER_STATE.radarEnabled).toBe(false);
    expect(DEFAULT_WEATHER_STATE.choroplethEnabled).toBe(false);
    expect(DEFAULT_WEATHER_STATE.windStreamlinesEnabled).toBe(false);
  });

  it('includes cloud_cover_pct and ghi_w_m2 as first-class choropleth variables', () => {
    const ids = WEATHER_VARIABLES.map((v) => v.id);
    expect(ids).toContain('cloud_cover_pct');
    expect(ids).toContain('ghi_w_m2');
    expect(ids).toContain('cum_snowfall_cm');
    expect(ids).toContain('cum_freezing_rain_mm');
    expect(ids).toContain('temp_c');
    expect(ids).toContain('wind_gusts_10m_ms');
    expect(ids).toContain('load_kw_per_km2');
    expect(WEATHER_PRESETS.map((p) => p.id)).toEqual([
      'tx_uri_2021',
      'pnw_ice_2024',
      'pnw_heat_2021',
      'ca_cats_feb2019_ar',
    ]);
  });

  it('quantizes timestamps to 5-minute UTC steps and builds IEM NEXRAD WMS URLs', () => {
    expect(quantizeNexradTimestamp('2021-02-15 12:03:20')).toBe('2021-02-15T12:05:00Z');
    expect(quantizeNexradTimestamp('2024-01-14T15:01:00Z')).toBe('2024-01-14T15:00:00Z');
    const url = buildIemNexradWmsUrl(10, 20, 6, '2021-02-15T12:03:00Z');
    expect(url).toContain('mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0q-t.cgi');
    expect(url).toContain('TIME=2021-02-15T12%3A05%3A00Z');
    expect(url).toContain('SRS=EPSG:3857');
  });

  it('returns null layers when disabled and Deck.gl layers when enabled', () => {
    expect(buildNexradRadarLayer({ enabled: false })).toBeNull();
    expect(buildWeatherChoroplethLayer({ enabled: false, features: [] })).toBeNull();
    expect(buildWeatherWindLayer({ enabled: false, windVectors: [] })).toBeNull();

    const radar = buildNexradRadarLayer({
      enabled: true,
      timestampUtc: '2021-02-15T12:00:00Z',
      opacity: 0.7,
    });
    expect(radar?.id).toContain('weather-nexrad-radar');

    const choro = buildWeatherChoroplethLayer({
      enabled: true,
      variable: 'cloud_cover_pct',
      opacity: 0.6,
      features: [
        {
          type: 'Feature',
          id: 'c1',
          geometry: { type: 'Polygon', coordinates: [[[-123, 44], [-122, 44], [-122, 45], [-123, 45], [-123, 44]]] },
          properties: { cloud_cover_pct: 80, temp_c: -0.5 },
        },
      ],
    });
    expect(choro?.id).toBe('weather-choropleth-cloud_cover_pct');

    const wind = buildWeatherWindLayer({
      enabled: true,
      phase: 0.25,
      windVectors: [{ lon: -98.5, lat: 31.2, u10_ms: 6.0, v10_ms: -12.0 }],
    });
    expect(wind?.id).toBe('weather-wind-streamlines');
  });

  it('samples transparent-to-opaque cloud shadow colors', () => {
    const clear = sampleWeatherColor('cloud_cover_pct', 0, 1.0);
    const overcast = sampleWeatherColor('cloud_cover_pct', 100, 1.0);
    expect(clear[3]).toBe(0);
    expect(overcast[3]).toBeGreaterThan(180);
  });
});
