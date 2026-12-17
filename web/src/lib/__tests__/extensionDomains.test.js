import { describe, it, expect } from "vitest";
import { groupExtensionsByDomain, resolveExtensionDomainKey } from "../extensionDomains.js";

describe("extensionDomains", () => {
  it("groups Bulk, Distribution, Overlays, and Reference extensions in canonical order", () => {
    const exts = [
      { name: "seds", display_name: "SEDS", scope: "project" },
      { name: "nlr-flf", display_name: "Load Forecast", contributes_to_domain: "distribution" },
      { name: "gat", display_name: "Grid", contributes_to_domain: "bulk" },
      { name: "r2x-ssc", display_name: "r2x-ssc", contributes_to_domain: "bulk" },
      { name: "eclipse", display_name: "2024 Eclipse", scope: "overlay" },
    ];
    const groups = groupExtensionsByDomain(exts);
    expect(groups.map((g) => g.key)).toEqual(["bulk", "distribution", "overlay", "other"]);
    expect(groups.map((g) => g.label)).toEqual([
      "Bulk Power Systems",
      "Distribution Systems",
      "Contextual Overlays",
      "Reference & Other",
    ]);
    expect(groups[0].extensions.map((e) => e.name)).toEqual(["gat", "r2x-ssc"]);
    expect(groups[1].extensions.map((e) => e.name)).toEqual(["nlr-flf"]);
  });

  it("prioritizes overlay scope over domain", () => {
    expect(resolveExtensionDomainKey({ scope: "overlay", domain: "bulk" })).toBe("overlay");
  });
});
