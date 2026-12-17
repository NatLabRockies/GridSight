import { describe, it, expect } from "vitest";
import {
  deltaFeatureColor,
  deltaFeatureStroke,
  deltaGeneratorRadius,
  deltaLineWidth,
  divergingRgba,
  rawFeatureColor,
  rawGeneratorRadius,
  rawLineWidth,
  computeGeoBounds,
  encodeCompareSlotParam,
  decodeCompareSlotParam,
  normalizeTileConfig,
  perspectiveToTilePatch,
  tileToPerspectiveViewState,
  buildInsetExtentGeoJson,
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

  it("computes radius and line width delta scaling", () => {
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

  it("hides added/retired assets and nighttime zero-output solar cleanly in raw view", () => {
    expect(rawFeatureColor({ lifecycle: "added", val_a: 0, val_b: 50 }, { valueField: "val_a" })[3]).toBe(0);
    expect(rawFeatureColor({ lifecycle: "retired", val_a: 50, val_b: 0 }, { valueField: "val_b" })[3]).toBe(0);
    expect(rawGeneratorRadius({ lifecycle: "added" }, { valueField: "val_a" })).toBe(0);
    expect(rawLineWidth({ lifecycle: "retired" }, { valueField: "val_b" })).toBe(0);
    // Nighttime solar (val = 0 MW) must be fully transparent with 0 radius (no dim dot)
    const nightSolar = rawFeatureColor({ lifecycle: "common", display_group: "PV", val_b: 0, capacity_mw: 200 }, { valueField: "val_b" });
    expect(nightSolar[3]).toBe(0);
    expect(rawGeneratorRadius({ lifecycle: "common", display_group: "PV", val_b: 0, capacity_mw: 200 }, { valueField: "val_b" })).toBe(0);
    // Daytime active solar renders crisp PV yellow at steady opacity
    const daySolar = rawFeatureColor({ lifecycle: "common", display_group: "PV", val_b: 100 }, { valueField: "val_b" });
    expect(daySolar.slice(0, 3)).toEqual([255, 201, 3]);
    expect(daySolar[3]).toBe(230);
    expect(rawGeneratorRadius({ lifecycle: "common", display_group: "PV", val_b: 100 }, { valueField: "val_b" })).toBeGreaterThan(4);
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

  it("round-trips canonical Perspective view_state <-> Compare tile config", () => {
    const tile = normalizeTileConfig({
      tile_id: "la",
      title: "Los Angeles",
      slot_id: "s1",
      renderMode: "raw",
      cameraLink: "independent",
      camera: { longitude: -118.24, latitude: 34.05, zoom: 8.8 },
      baseLayer: "dark-matter",
      hiddenBasemapFeatures: ["streets", "highways"],
      layerStyles: { GeneratorLayer: { radiusScale: 0.14 } },
    });
    const slot = { slot_id: "s1", project: "CATS-TEST", scenario: "weather-2019-opflow" };
    const vs = tileToPerspectiveViewState(tile, slot);
    expect(vs.scenario).toEqual({ project: "CATS-TEST", scenario: "weather-2019-opflow" });
    expect(vs.view.zoom).toBe(8.8);
    expect(vs.hiddenBasemapFeatures).toEqual(["highways", "streets"]);
    expect(vs.layers.localStyle.GeneratorLayer.radiusScale).toBe(0.14);

    const patch = perspectiveToTilePatch({ id: 14, name: "Los Angeles", view_state: vs }, { slotId: "s1" });
    expect(patch.title).toBe("Los Angeles");
    expect(patch.sourcePerspectiveId).toBe(14);
    expect(patch.cameraLink).toBe("independent");
    expect(patch.camera.longitude).toBe(-118.24);
    expect(patch.hiddenBasemapFeatures).toEqual(["highways", "streets"]);
    expect(patch.layerStyles.GeneratorLayer.radiusScale).toBe(0.14);
  });

  it("normalizes per-tile configs and builds inset extent GeoJSON polygons", () => {
    const tile = normalizeTileConfig({
      tile_id: "tile-la",
      title: "Los Angeles",
      slot_id: "slot-solved",
      renderMode: "raw",
      cameraLink: "independent",
      camera: { longitude: -118.24, latitude: 34.05, zoom: 8.8 },
      baseLayer: "satellite",
      showGenerators: false,
      txMetric: "loading_pct",
      genRadiusMult: 2.5,
      txWidthMult: 3.0,
      layerStyles: { GeneratorLayer: { radiusScale: 0.12, opacity: 0.9 } },
      hiddenBasemapFeatures: ["streets", "highways"],
      sourcePerspectiveId: 42,
    });
    expect(tile.cameraLink).toBe("independent");
    expect(tile.camera.zoom).toBe(8.8);
    expect(tile.baseLayer).toBe("satellite");
    expect(tile.showGenerators).toBe(false);
    expect(tile.genRadiusMult).toBe(2.5);
    expect(tile.txWidthMult).toBe(3.0);
    expect(tile.layerStyles.GeneratorLayer.radiusScale).toBe(0.12);
    expect(tile.hiddenBasemapFeatures).toEqual(["highways", "streets"]);
    expect(tile.sourcePerspectiveId).toBe(42);

    const fc = buildInsetExtentGeoJson([
      { tile_id: "tile-la", title: "Los Angeles", bounds: { w: -118.6, s: 33.7, e: -117.8, n: 34.3 } },
    ]);
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0].geometry.type).toBe("Polygon");
    expect(fc.features[0].properties.title).toBe("Los Angeles");
  });
});
