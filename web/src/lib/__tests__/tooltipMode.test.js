import { describe, it, expect } from "vitest";
import {
  nextTooltipMode,
  allowsHoverTooltip,
  allowsClickTooltip,
  normalizeTooltipMode,
  resolveLayerTooltipMode,
} from "../tooltipMode.js";

describe("tooltipMode", () => {
  it("cycles cleanly through hover+click -> click-only -> off -> hover+click", () => {
    expect(nextTooltipMode("hover+click")).toBe("click-only");
    expect(nextTooltipMode("click-only")).toBe("off");
    expect(nextTooltipMode("off")).toBe("hover+click");
  });

  it("gates hover and click interactions accurately for each mode", () => {
    expect(allowsHoverTooltip("hover+click")).toBe(true);
    expect(allowsClickTooltip("hover+click")).toBe(true);

    expect(allowsHoverTooltip("click-only")).toBe(false);
    expect(allowsClickTooltip("click-only")).toBe(true);

    expect(allowsHoverTooltip("off")).toBe(false);
    expect(allowsClickTooltip("off")).toBe(false);
  });

  it("falls back to hover+click on invalid values", () => {
    expect(normalizeTooltipMode("bogus")).toBe("hover+click");
    expect(normalizeTooltipMode(null)).toBe("hover+click");
  });

  it("resolves per-layer tooltipMode with explicit override or hoverContent default", () => {
    expect(resolveLayerTooltipMode({ interaction: { hoverContent: ["infocard"] } })).toBe("hover+click");
    expect(resolveLayerTooltipMode({ interaction: { hoverContent: [] } })).toBe("click-only");
    expect(resolveLayerTooltipMode({ tooltipMode: "off", interaction: { hoverContent: ["infocard"] } })).toBe("off");
    expect(resolveLayerTooltipMode({ tooltipMode: "click-only", interaction: { hoverContent: ["infocard"] } })).toBe("click-only");
  });
});
