import { describe, it, expect, vi } from 'vitest';
import {
  captureViewState,
  applyViewState,
  viewStateMatches,
  normalizeChartBoardConfig,
} from '../viewState.js';

describe('viewState chartBoard (chart-only workspace + dual-lens) round-trip', () => {
  it('captures, applies, and matches chartBoard with dual-lens widget config', () => {
    const board = {
      enabled: true,
      layout: 'grid-2',
      title: 'EPUD Bottom-Up Load Board',
      widgets: [
        {
          id: 'w-full',
          title: 'Full 20-Month History',
          colSpan: 2,
          height: 480,
          extName: 'nlr-flf',
          chartName: 'epud_bottomup_enduse_disagg',
          entityId: 'full_scada_history_2024_2025',
          chartSpec: { name: 'epud_bottomup_enduse_disagg', chart_type: 'line' },
          lens: {
            enabled: true,
            start: '2025-01-18T00:00:00Z',
            end: '2025-01-26T00:00:00Z',
          },
        },
      ],
    };

    const snap = captureViewState({ chartBoard: board });
    expect(snap.chartBoard).not.toBeNull();
    expect(snap.chartBoard.enabled).toBe(true);
    expect(snap.chartBoard.layout).toBe('grid-2');
    expect(snap.chartBoard.widgets).toHaveLength(1);
    expect(snap.chartBoard.widgets[0].lens).toEqual({
      enabled: true,
      start: '2025-01-18T00:00:00Z',
      end: '2025-01-26T00:00:00Z',
    });

    const applyChartBoardState = vi.fn();
    applyViewState(snap, { applyChartBoardState });
    expect(applyChartBoardState).toHaveBeenCalledTimes(1);
    expect(applyChartBoardState.mock.calls[0][0].enabled).toBe(true);
    expect(applyChartBoardState.mock.calls[0][0].widgets[0].colSpan).toBe(2);

    const snap2 = captureViewState({ chartBoard: board });
    expect(viewStateMatches(snap, snap2)).toBe(true);

    const snapMovedLens = captureViewState({
      chartBoard: {
        ...board,
        widgets: [
          {
            ...board.widgets[0],
            lens: { enabled: true, start: '2025-07-11T00:00:00Z', end: '2025-07-19T00:00:00Z' },
          },
        ],
      },
    });
    expect(viewStateMatches(snap, snapMovedLens)).toBe(false);
  });

  it('resets chartBoard to disabled when applying a map-only perspective', () => {
    const mapSnap = captureViewState({});
    expect(mapSnap.chartBoard).toBeNull();
    const applyChartBoardState = vi.fn();
    applyViewState(mapSnap, { applyChartBoardState });
    expect(applyChartBoardState).toHaveBeenCalledWith(normalizeChartBoardConfig(null));
  });

  it('preserves declarative entity_selector and detects entityId changes in chartBoard viewState', () => {
    const boardA = {
      enabled: true,
      layout: 'stack',
      title: 'Per-Feeder Explorer',
      widgets: [
        {
          id: 'w-fdr',
          title: 'Per-Feeder Disaggregation',
          colSpan: 2,
          height: 560,
          extName: 'nlr-flf',
          chartName: 'epud_per_feeder_enduse_disagg',
          entityId: 'Dexter Fdr BKR-414',
          entityName: 'Dexter Fdr BKR-414 — Residential (6.1% WAPE)',
          chartSpec: {
            name: 'epud_per_feeder_enduse_disagg',
            chart_type: 'line',
            chart_options: { entity_selector: { label: 'Feeder' } },
          },
          lens: { enabled: true, start: '2025-07-10T00:00:00Z', end: '2025-07-20T00:00:00Z' },
        },
      ],
    };
    const snapA = captureViewState({ chartBoard: boardA });
    expect(snapA.chartBoard.widgets[0].entityId).toBe('Dexter Fdr BKR-414');
    expect(snapA.chartBoard.widgets[0].chartSpec.chart_options.entity_selector).toEqual({ label: 'Feeder' });

    const snapB = captureViewState({
      chartBoard: {
        ...boardA,
        widgets: [{ ...boardA.widgets[0], entityId: 'WeyCo Fdr REC-954' }],
      },
    });
    expect(viewStateMatches(snapA, snapB)).toBe(false);
  });

  it('preserves chapter-level shared controls, controlValues, and per-widget multi-dropdown params', () => {
    const board = {
      enabled: true,
      layout: 'grid-2',
      title: 'Multi-Control Comparison',
      controls: [
        { param: 'horizon', label: 'Horizon', default: 'all', options: [{ value: 'all', label: 'All' }, { value: '2025', label: '2025' }] },
      ],
      controlValues: { horizon: '2025' },
      widgets: [
        {
          id: 'w-1',
          title: 'Feeder A',
          colSpan: 1,
          height: 460,
          extName: 'nlr-flf',
          chartName: 'epud_per_feeder_enduse_disagg',
          entityId: 'Marcola Fdr BKR-404',
          params: { feeder_type: 'Residential' },
          subscribeParams: ['horizon'],
          chartSpec: { name: 'epud_per_feeder_enduse_disagg', chart_type: 'line' },
        },
      ],
    };
    const snap = captureViewState({ chartBoard: board });
    expect(snap.chartBoard.controls).toHaveLength(1);
    expect(snap.chartBoard.controlValues).toEqual({ horizon: '2025' });
    expect(snap.chartBoard.widgets[0].params).toEqual({ feeder_type: 'Residential' });
    expect(snap.chartBoard.widgets[0].subscribeParams).toEqual(['horizon']);

    const snapChanged = captureViewState({
      chartBoard: { ...board, controlValues: { horizon: '2024' } },
    });
    expect(viewStateMatches(snap, snapChanged)).toBe(false);
  });

  it('preserves SQL-backed chartBoard widgets without an extension name', () => {
    const board = {
      enabled: true,
      layout: 'stack',
      title: 'CATS 2019 Dispatch Board',
      widgets: [
        {
          id: 'cats-sql',
          title: 'CATS Demand',
          sql: 'SELECT timestamp, demand_gw FROM cats_load ORDER BY timestamp',
          chartSpec: { name: 'cats_load', chart_type: 'line' },
          lens: { enabled: true, start: '2019-04-14T00:00:00Z', end: '2019-04-17T00:00:00Z' },
        },
      ],
    };
    const norm = normalizeChartBoardConfig(board);
    expect(norm.widgets).toHaveLength(1);
    expect(norm.widgets[0].extName).toBe('');
    expect(norm.widgets[0].sql).toContain('SELECT timestamp');
    expect(norm.widgets[0].lens.enabled).toBe(true);
  });
});
