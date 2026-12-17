import { describe, it, expect } from 'vitest';
import { pickPlayheadMs, clickedMsToGlobalIndex } from '../clock.js';
import { createGenericLayer } from '../layer_generators.js';

describe('clock UTC timezone support', () => {
  const timestamps = [
    ...Array(24).fill('2018-06-19'),
    ...Array(24).fill('2018-06-20'),
  ];

  it('computes UTC epoch-ms when clockState.timezone is UTC', () => {
    const ms = pickPlayheadMs({ index: 20, timestamps, timezone: 'UTC' });
    expect(ms).toBe(Date.UTC(2018, 5, 19, 20, 0, 0));

    const msDay2 = pickPlayheadMs({ index: 27, timestamps, timezone: 'UTC' });
    expect(msDay2).toBe(Date.UTC(2018, 5, 20, 3, 0, 0));
  });

  it('round-trips clickedMsToGlobalIndex in UTC without local timezone drift', () => {
    const targetMs = Date.UTC(2018, 5, 19, 20, 0, 0);
    const idx = clickedMsToGlobalIndex(targetMs, { timestamps, timezone: 'UTC' });
    expect(idx).toBe(20);

    const targetMs2 = Date.UTC(2018, 5, 20, 5, 0, 0);
    const idx2 = clickedMsToGlobalIndex(targetMs2, { timestamps, timezone: 'UTC' });
    expect(idx2).toBe(29);
  });

  it('preserves local wall-clock behavior when timezone is omitted', () => {
    const ms = pickPlayheadMs({ index: 14, timestamps });
    expect(ms).toBe(new Date(2018, 5, 19, 14, 0, 0).getTime());
  });
});

describe('ScatterplotLayer timeseries color & radius accessors', () => {
  it('uses index accessor functions instead of invalid binary prop objects', () => {
    const geoData = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { transformer_id: 't1' },
          geometry: { type: 'Point', coordinates: [-79.8, 36.1] },
        },
        {
          type: 'Feature',
          properties: { transformer_id: 't2' },
          geometry: { type: 'Point', coordinates: [-79.9, 36.2] },
        },
      ],
    };

    const layerConfig = {
      id: 99,
      name: 'transformers-hourly',
      deck_layer_type: 'ScatterplotLayer',
      geometry: { join_key: 'transformer_id' },
      layer_datasets: [
        {
          role: 'primary',
          geom_join_key: 'transformer_id',
          data_join_key: 'transformer_id',
          dataset: { id: 1, timestamp_col: 'timestamp' },
        },
      ],
      style_mappings: [
        {
          id: 1,
          visual_property: 'getFillColor',
          column: 'loading',
          colormap: 'plasma',
          scale_type: 'linear',
          domain_min: 0,
          domain_max: 1.2,
        },
        {
          id: 2,
          visual_property: 'getRadius',
          column: 'loading',
          scale_type: 'linear',
          domain_min: 0,
          domain_max: 1.2,
        },
      ],
    };

    const timeseriesBuffer = {
      currentValues: new Map([
        ['t1', 0.2],
        ['t2', 1.1],
      ]),
      version: 3,
    };

    const layer = createGenericLayer(
      layerConfig,
      geoData,
      null,
      { radiusUnits: 'pixels' },
      timeseriesBuffer,
      3,
    );

    expect(layer).not.toBeNull();
    expect(typeof layer.props.getFillColor).toBe('function');
    expect(typeof layer.props.getRadius).toBe('function');

    const c0 = layer.props.getFillColor(geoData.features[0], { index: 0 });
    const c1 = layer.props.getFillColor(geoData.features[1], { index: 1 });
    expect(Array.isArray(c0)).toBe(true);
    expect(c0.length).toBe(4);
    expect(c0[3]).toBeGreaterThan(0);
    // Low vs high loading should map to distinct non-black colors on plasma scale
    expect(c0).not.toEqual([0, 0, 0, 0]);
    expect(c1).not.toEqual(c0);

    expect(layer.props.getRadius(geoData.features[0], { index: 0 })).toBeCloseTo(0.2);
    expect(layer.props.getRadius(geoData.features[1], { index: 1 })).toBeCloseTo(1.1);
  });
});
