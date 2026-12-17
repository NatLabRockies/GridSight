import { describe, expect, it } from 'vitest';
import { mergeChartOptions } from '../chartTheme.js';

describe('mergeChartOptions', () => {
  it('inherits extension series_colors and series_styles when widget omits them', () => {
    const extOpts = {
      time_axis: 'timestamp',
      series_colors: {
        'Commercial Heating (MW)': '#c2410c',
        'Commercial Cooling (MW)': '#a855f7',
      },
      series_styles: {
        'SCADA Net Load (MW)': { width: 2.5 },
      },
    };
    const widgetOpts = {
      value_label: 'System Load',
    };

    const merged = mergeChartOptions(extOpts, widgetOpts);
    expect(merged.time_axis).toBe('timestamp');
    expect(merged.value_label).toBe('System Load');
    expect(merged.series_colors).toEqual(extOpts.series_colors);
    expect(merged.series_styles).toEqual(extOpts.series_styles);
  });

  it('merges per-chart series_colors without clobbering sibling theme colors', () => {
    const extOpts = {
      series_colors: {
        'Commercial Heating (MW)': '#c2410c',
        'Commercial Cooling (MW)': '#a855f7',
      },
    };
    const widgetOpts = {
      series_colors: {
        'Commercial Heating (MW)': '#ea580c',
        'Extra Series': '#10b981',
      },
    };

    const merged = mergeChartOptions(extOpts, widgetOpts);
    expect(merged.series_colors).toEqual({
      'Commercial Heating (MW)': '#ea580c',
      'Commercial Cooling (MW)': '#a855f7',
      'Extra Series': '#10b981',
    });
  });

  it('handles null/undefined inputs safely', () => {
    expect(mergeChartOptions(null, undefined)).toEqual({});
    expect(mergeChartOptions(undefined, { value_unit: 'MW' })).toEqual({ value_unit: 'MW' });
  });
});
