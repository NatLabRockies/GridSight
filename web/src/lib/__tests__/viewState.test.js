import { describe, expect, it, vi } from 'vitest';
import { applyViewState, captureViewState, viewStateMatches, withoutTransientStyle } from '../viewState.js';

describe('withoutTransientStyle', () => {
  it('removes the legend hover and keeps everything else', () => {
    const out = withoutTransientStyle({
      2: { hoverCategory: 'Biopower', filterEnabled: false, radiusScale: 0.02 },
      6: { hoverCategory: null, opacity: 0.5 },
    });
    expect(out).toEqual({
      2: { filterEnabled: false, radiusScale: 0.02 },
      6: { opacity: 0.5 },
    });
  });

  it('does not change its input', () => {
    const input = { 2: { hoverCategory: 'PV' } };
    withoutTransientStyle(input);
    expect(input[2].hoverCategory).toBe('PV');
  });

  it('accepts an empty or missing map', () => {
    expect(withoutTransientStyle(undefined)).toEqual({});
    expect(withoutTransientStyle({})).toEqual({});
  });
});

describe('captureViewState', () => {
  it('does not save a legend hover', () => {
    const blob = captureViewState({
      genericLayerLocalStyle: { 2: { hoverCategory: 'Biopower', radiusScale: 0.02 } },
      genericLayerVisibility: { 2: true },
    });
    expect(blob.layers.localStyle[2]).toEqual({ radiusScale: 0.02 });
  });

  it('captures and restores cross-scenario compare config for Story chapters', () => {
    const blob = captureViewState({
      compare: {
        active: true,
        config: {
          layoutMode: 'swipe',
          deltaFlavor: 'alpha_emphasis',
          slots: [
            { slot_id: 's1', project: 'CATS-TEST', scenario: 'weather-2012-prep', label: '2012', window_preset: 'full' },
            { slot_id: 's2', project: 'CATS-TEST', scenario: 'weather-2019-opflow', label: '2019', window_preset: 'peak_load_week' },
          ],
        },
      },
    });
    expect(blob.compare?.active).toBe(true);
    expect(blob.compare?.config?.layoutMode).toBe('swipe');
    expect(blob.compare?.config?.slots).toHaveLength(2);

    const applyCompareState = vi.fn();
    applyViewState(blob, { applyCompareState });
    expect(applyCompareState).toHaveBeenCalledWith({
      active: true,
      config: blob.compare.config,
    });
  });

  it('captures and restores compare-entity ChartFrames', () => {
    const compareFrame = {
      kind: 'compare-entity',
      anchorMode: 'side-right',
      compare: {
        entity: { entity_id: 'cats-solar-57378-AVSR', layerKind: 'generators', properties: { name: 'AVSR' } },
        slots: [{ slot_id: 's1', project: 'CATS-TEST', scenario: 'weather-2019-opflow' }],
        baselineSlotId: 's1',
        alignment: 'sun_sat_window',
      },
    };
    const blob = captureViewState({ openScenarioCharts: [compareFrame] });
    expect(blob.chartFrames).toHaveLength(1);
    expect(blob.chartFrames[0].kind).toBe('compare-entity');
    expect(blob.chartFrames[0].anchorMode).toBe('side-right');

    const setOpenScenarioCharts = vi.fn();
    applyViewState(blob, { setOpenScenarioCharts });
    const restored = setOpenScenarioCharts.mock.calls[0][0];
    expect(restored[0].kind).toBe('compare-entity');
    expect(restored[0].compare.entity.entity_id).toBe('cats-solar-57378-AVSR');
  });

  it('keeps weather overlays null when all layers are OFF by default', () => {
    const blob = captureViewState({
      weather: {
        panelOpen: false,
        radarEnabled: false,
        choroplethEnabled: false,
        windStreamlinesEnabled: false,
        weatherRegion: '',
      },
    });
    expect(blob.weather).toBeNull();
  });

  it('captures, restores, and compares weather/storm layer state for Story chapters', () => {
    const weather = {
      panelOpen: true,
      activePreset: 'tx_uri_2021',
      weatherRegion: 'tx_uri_2021',
      weatherVariable: 'cloud_cover_pct',
      radarEnabled: true,
      radarOpacity: 0.7,
      choroplethEnabled: true,
      choroplethOpacity: 0.55,
      choroplethExtruded: false,
      windStreamlinesEnabled: true,
      cumulativeWindowStart: '2021-02-12',
      meshResolution: 5,
      overrideTimestampUtc: '2021-02-15T12:00:00Z',
      syncWithMainClock: true,
      stepMinutes: 5,
      playbackSpeed: 1,
      anchorMode: 'floating',
    };
    const blob = captureViewState({ weather });
    expect(blob.weather).toEqual(weather);

    const applyWeatherState = vi.fn();
    applyViewState(blob, { applyWeatherState });
    expect(applyWeatherState).toHaveBeenCalledWith(weather);

    const changed = captureViewState({
      weather: { ...weather, weatherVariable: 'ghi_w_m2' },
    });
    expect(viewStateMatches(blob, blob)).toBe(true);
    expect(viewStateMatches(blob, changed)).toBe(false);
  });
});
