import { describe, expect, it } from "vitest";
import {
  getLayerDescriptor,
  layerTypeForKind,
  listRegisteredLayerTypes,
  registerLayerType,
} from "../layerRegistry.js";

describe("layerRegistry", () => {
  it("registers built-in GeneratorLayer and TransmissionLayer descriptors", () => {
    const types = listRegisteredLayerTypes();
    expect(types).toContain("GeneratorLayer");
    expect(types).toContain("TransmissionLayer");
    expect(layerTypeForKind("generators")).toBe("GeneratorLayer");
    expect(layerTypeForKind("transmission")).toBe("TransmissionLayer");
    expect(getLayerDescriptor("TransmissionLayer").drawRank).toBeLessThan(
      getLayerDescriptor("GeneratorLayer").drawRank,
    );
  });

  it("adapts GeneratorLayer and TransmissionLayer tile styles cleanly", () => {
    const genDesc = getLayerDescriptor("GeneratorLayer");
    const adaptedGen = genDesc.adaptTileStyle(
      { radiusScale: 0.055, radiusMaxPixels: 100 },
      { genMetric: "curtailment", genRadiusMult: 2 },
    );
    expect(adaptedGen.curtailmentVisible).toBe(true);
    expect(adaptedGen.radiusScale).toBeCloseTo(0.11, 5);
    expect(adaptedGen.radiusMaxPixels).toBe(200);

    const txDesc = getLayerDescriptor("TransmissionLayer");
    const adaptedTx = txDesc.adaptTileStyle(
      { lineWidthScale: 0.012, lineWidthMinPixels: 1, lineWidthMaxPixels: 10 },
      { txWidthMult: 3 },
    );
    expect(adaptedTx.lineWidthScale).toBeGreaterThan(1.0);
    expect(adaptedTx.lineWidthMaxPixels).toBe(30);
  });

  it("falls back to generic descriptor for unknown layer types and supports custom registration", () => {
    const fallback = getLayerDescriptor("CustomPolygonLayer");
    expect(fallback.layerKind).toBe("generic");
    expect(fallback.isVisible({})).toBe(true);

    registerLayerType("StorageLayer", {
      layerKind: "storage",
      drawRank: 3,
    });
    expect(getLayerDescriptor("StorageLayer").drawRank).toBe(3);
    expect(layerTypeForKind("storage")).toBe("StorageLayer");
  });
});
