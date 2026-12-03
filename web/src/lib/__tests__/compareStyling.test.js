import { describe, it, expect } from "vitest";
import {
  deltaFeatureColor,
  deltaFeatureStroke,
  deltaGeneratorRadius,
  deltaLineWidth,
  divergingRgba,
  gridDimensionsForCount,
  rawFeatureColor,
  rawGeneratorRadius,
  rawLineWidth,
  computeGeoBounds,
  encodeCompareSlotParam,
  decodeCompareSlotParam,
  serializeCompareConfig,
} from "../compareStyling.js";

describe("compareStyling 4-flavor delta engine", () => {
  it("dims unchanged entities and brightens strongly changed entities in alpha_emphasis mode", () => {
    const unchanged = deltaFeatureColor(
      { display_group: "PV", delta: 0.1, norm_delta: 0.0, lifecycle: "common" },
      { flavor: "alpha_emphasis", layerKind: "generators", alphaFloor: 24 },
    );
    const largeChange = deltaFeatureColor(
      { display_group: "PV", delta: 85.0, norm_delta: 1.0, lifecycle: "common" },
      { flavor: "alpha_emphasis", layerKind: "generators", alphaFloor: 24 },
    );
    // Preserves PV yellow RGB [255, 201, 3]
    expect(unchanged.slice(0, 3)).toEqual([255, 201, 3]);
    expect(largeChange.slice(0, 3)).toEqual([255, 201, 3]);
    // Unchanged is heavily dimmed while large change is full alpha
    expect(unchanged[3]).toBe(24);
    expect(largeChange[3]).toBe(255);
  });

  it("styles added and retired assets distinctly under union topology", () => {
    const added = deltaFeatureColor({ lifecycle: "added", delta: 50, norm_delta: 1 }, { flavor: "diverging" });
    const retired = deltaFeatureColor({ lifecycle: "retired", delta: -40, norm_delta: 1 }, { flavor: "diverging" });
    expect(added).toEqual([0, 225, 175, 245]);
    expect(retired).toEqual([235, 95, 115, 155]);
    expect(deltaFeatureStroke({ lifecycle: "added" })[1]).toBeGreaterThan(200);
  });

  it("maps negative deltas to blue and positive deltas to red-orange in diverging mode", () => {
    const neg = divergingRgba(-1.0);
    const pos = divergingRgba(1.0);
    expect(neg[2]).toBeGreaterThan(neg[0]); // blue > red
    expect(pos[0]).toBeGreaterThan(pos[2]); // red > blue
  });

  it("computes clean grid layouts and radius/width scaling", () => {
    expect(gridDimensionsForCount(2)).toEqual({ cols: 2, rows: 1 });
    expect(gridDimensionsForCount(4)).toEqual({ cols: 2, rows: 2 });
    expect(gridDimensionsForCount(5)).toEqual({ cols: 3, rows: 2 });
    expect(deltaGeneratorRadius({ capacity_mw: 100, norm_delta: 1 })).toBeGreaterThan(
      deltaGeneratorRadius({ capacity_mw: 100, norm_delta: 0 }),
    );
    expect(deltaLineWidth({ norm_delta: 1 })).toBeGreaterThan(deltaLineWidth({ norm_delta: 0 }));
  });

  it("serializes comparison config cleanly for Story persistence", () => {
    const out = serializeCompareConfig({
      layoutMode: "grid",
      deltaFlavor: "alpha_emphasis",
      slots: [{ slot_id: "s1", project: "CATS-TEST", scenario: "weather-2019-opflow", label: "2019", window_preset: "peak_load_week" }],
    });
    expect(out.version).toBe(1);
    expect(out.layoutMode).toBe("grid");
    expect(out.slots[0].window_preset).toBe("peak_load_week");
  });

  it("hides added assets in Baseline A raw view and retired assets in Target B raw view", () => {
    expect(rawFeatureColor({ lifecycle: "added", val_a: 0, val_b: 50 }, { valueField: "val_a" })[3]).toBe(0);
    expect(rawFeatureColor({ lifecycle: "retired", val_a: 50, val_b: 0 }, { valueField: "val_b" })[3]).toBe(0);
    expect(rawGeneratorRadius({ lifecycle: "added" }, { valueField: "val_a" })).toBe(0);
    expect(rawLineWidth({ lifecycle: "retired" }, { valueField: "val_b" })).toBe(0);
    const active = rawFeatureColor({ lifecycle: "common", display_group: "PV", val_b: 100 }, { valueField: "val_b", maxRef: 100 });
    expect(active.slice(0, 3)).toEqual([255, 201, 3]);
    expect(active[3]).toBe(255);
  });

  it("round-trips ?compareSlot URL parameters and computes GeoJSON bounds", () => {
    const payload = {
      slot: { slot_id: "slot-2", project: "CATS-TEST", scenario: "weather-2019-opflow", label: "Peak Load (Sun–Sat)", window_preset: "peak_load_week" },
      mode: "delta",
    };
    const encoded = encodeCompareSlotParam(payload);
    expect(decodeCompareSlotParam(encoded)).toEqual(payload);
    expect(decodeCompareSlotParam("not-valid!!!")).toBeNull();

    const bounds = computeGeoBounds(
      { features: [{ geometry: { type: "Point", coordinates: [-122.4, 37.8] } }] },
      { features: [{ geometry: { type: "LineString", coordinates: [[-118.2, 34.0], [-120.0, 36.0]] } }] },
    );
    expect(bounds).toEqual([[-122.4, 34.0], [-118.2, 37.8]]);
  });
});
