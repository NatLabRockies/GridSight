import { describe, it, expect } from 'vitest';
import { preserveTraceVisibility } from '../PlotlyChart.jsx';

describe('preserveTraceVisibility', () => {
  it('preserves legendonly visibility across data updates when panning', () => {
    const prevData = [
      { name: 'SCADA Net Load (MW)', x: [1, 2], y: [10, 12], visible: true },
      { name: 'Assigned AMI sum (MW)', x: [1, 2], y: [9.8, 11.9], visible: 'legendonly' },
      { name: 'Heating (MW)', x: [1, 2], y: [4, 5] },
    ];
    const nextTraces = [
      { name: 'SCADA Net Load (MW)', x: [3, 4], y: [14, 15] },
      { name: 'Assigned AMI sum (MW)', x: [3, 4], y: [13.7, 14.8] },
      { name: 'Heating (MW)', x: [3, 4], y: [6, 7] },
    ];

    const merged = preserveTraceVisibility(nextTraces, prevData);

    expect(merged[0].visible).toBe(true);
    expect(merged[1].visible).toBe('legendonly');
    expect(merged[2].visible).toBeUndefined();
    // Does not mutate input trace objects
    expect(nextTraces[1].visible).toBeUndefined();
  });

  it('does not override an explicit visible flag on a new trace', () => {
    const prevData = [{ name: 'Series A', visible: 'legendonly' }];
    const nextTraces = [{ name: 'Series A', visible: true }];

    const merged = preserveTraceVisibility(nextTraces, prevData);
    expect(merged[0].visible).toBe(true);
  });

  it('returns traces unchanged when prevData is empty or missing', () => {
    const nextTraces = [{ name: 'Series A' }];
    expect(preserveTraceVisibility(nextTraces, null)).toBe(nextTraces);
    expect(preserveTraceVisibility(nextTraces, [])).toBe(nextTraces);
  });
});
