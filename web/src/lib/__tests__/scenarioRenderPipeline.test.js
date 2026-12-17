import { describe, expect, it, vi } from "vitest";

vi.mock("../loaders.js", () => ({
  fetchScenarioLayers: vi.fn(async () => []),
  fetchGeometryData: vi.fn(async () => ({ type: "FeatureCollection", features: [] })),
  fetchDatasetPartitions: vi.fn(async () => ({ dates: [], entity_columns: [], row_counts: {} })),
  streamDatasetPartition: vi.fn(async () => new Uint8Array()),
}));

import {
  buildPipelineInstanceKey,
  resolveBufferRowIndex,
  ScenarioRenderPipeline,
} from "../scenarioRenderPipeline.js";

function makeMockBuffer() {
  return {
    dates: ["2019-07-07", "2019-07-08", "2019-07-09"],
    dateOffsets: {
      "2019-07-07": 0,
      "2019-07-08": 24,
      "2019-07-09": 48,
    },
    rowCounts: {
      "2019-07-07": 24,
      "2019-07-08": 24,
      "2019-07-09": 24,
    },
    totalRows: 72,
    resolutionSeconds: 3600,
    currentValues: new Map([
      ["gen_pv_1", 125.5],
      ["branch_1", -240.0],
    ]),
    getDataAtIndex: vi.fn(() => true),
    getTimestampAtIndex: vi.fn((idx) => `2019-07-07T${String(idx % 24).padStart(2, "0")}:00:00`),
    ensurePartitionLoaded: vi.fn(async () => true),
  };
}

describe("scenarioRenderPipeline", () => {
  it("resolves exact ISO timestamp into global TimeseriesBuffer row index", () => {
    const buf = makeMockBuffer();
    expect(resolveBufferRowIndex(buf, 0, { targetIsoTs: "2019-07-08T14:00:00" })).toBe(38);
    expect(resolveBufferRowIndex(buf, 0, { targetIsoTs: "2019-07-09 05:00:00Z" })).toBe(53);
  });

  it("falls back to MM-DD calendar match for cross-year alignment", () => {
    const buf = makeMockBuffer();
    // 2012 weather year aligned against 2019 buffer
    expect(resolveBufferRowIndex(buf, 0, { targetIsoTs: "2012-07-08T10:00:00" })).toBe(34);
  });

  it("offsets stepIndex from windowStartTs and clamps within totalRows", () => {
    const buf = makeMockBuffer();
    expect(resolveBufferRowIndex(buf, 6, { windowStartTs: "2019-07-08T00:00:00" })).toBe(30);
    expect(resolveBufferRowIndex(buf, 999, { windowStartTs: "2019-07-08T00:00:00" })).toBe(71);
    expect(resolveBufferRowIndex(buf, 12)).toBe(12);
    expect(resolveBufferRowIndex(null, 5)).toBe(0);
  });

  it("shares instance keys for identical scenario+window and separates different windows", () => {
    const k1 = buildPipelineInstanceKey({
      project: "CATS-TEST",
      scenario: "weather-2019-opflow",
      window_preset: "peak_load_week",
    });
    const k2 = buildPipelineInstanceKey({
      project: "CATS-TEST",
      scenario: "weather-2019-opflow",
      window_preset: "peak_load_week",
    });
    const k3 = buildPipelineInstanceKey({
      project: "CATS-TEST",
      scenario: "weather-2019-opflow",
      window_preset: "min_net_load_week",
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it("seeks buffers, exposes live entity snapshots, and disposes cleanly", () => {
    const onChange = vi.fn();
    const pipe = new ScenarioRenderPipeline({
      instanceKey: "cmp::CATS-TEST::weather-2019-opflow::full::::",
      project: "CATS-TEST",
      scenario: "weather-2019-opflow",
      onChange,
    });
    const genBuf = makeMockBuffer();
    const availBuf = makeMockBuffer();
    availBuf.currentValues = new Map([["gen_pv_1", 150.0]]);
    const txBuf = makeMockBuffer();

    pipe.layerConfigs = [
      { id: 1, deck_layer_type: "GeneratorLayer" },
      { id: 2, deck_layer_type: "TransmissionLayer" },
    ];
    pipe.buffersByLayer.set(1, new Map([["primary", genBuf], ["availability", availBuf]]));
    pipe.buffersByLayer.set(2, new Map([["primary", txBuf]]));
    pipe.allBuffers = [genBuf, availBuf, txBuf];

    const ready = pipe.seekToStep(14, { windowStartTs: "2019-07-07T00:00:00" });
    expect(ready).toBe(true);
    expect(genBuf.getDataAtIndex).toHaveBeenCalledWith(14);
    expect(pipe.currentTimestampLabel).toBe("2019-07-07T14:00:00");

    const genSnap = pipe.getEntityLiveSnapshot("generators", {
      entity_id: "gen_pv_1",
      capacity_mw: 200,
    });
    expect(genSnap.generation_mw).toBe(125.5);
    expect(genSnap.availability_mw).toBe(150.0);
    expect(genSnap._nativePipeline).toBe(true);

    const txSnap = pipe.getEntityLiveSnapshot("transmission", {
      entity_id: "branch_1",
      rating_mw: 300,
    });
    expect(txSnap.flow_mw).toBe(-240.0);
    expect(txSnap.loading_pct).toBeCloseTo(80.0, 4);
    expect(txSnap.unit).toBe("%");

    pipe.dispose();
    expect(pipe.disposed).toBe(true);
    expect(pipe.allBuffers.length).toBe(0);
  });
});
