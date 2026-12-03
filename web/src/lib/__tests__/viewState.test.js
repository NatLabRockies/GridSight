import { describe, expect, it, vi } from 'vitest';
import { applyViewState, captureViewState, withoutTransientStyle } from '../viewState.js';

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
});
