import { describe, it, expect } from "vitest";
import { scenarioScopedLayers } from "../../lib/extensionDomains.js";

const SAMPLE_LAYERS = [
  { id: 1, project: "cats-california", scenario: "cats-base-system", source_extension: "r2x-ssc", display_name: "Transmission Network" },
  { id: 2, project: "cats-california", scenario: "cats-base-system", source_extension: "r2x-ssc", display_name: "Generators (System Nameplate)" },
  { id: 3, project: "cats-california", scenario: "cats-2019-ssc-prep", source_extension: "r2x-ssc", display_name: "Transmission Network" },
  { id: 4, project: "cats-california", scenario: "cats-2019-ssc-prep", source_extension: "r2x-ssc", display_name: "Generators (r2x-ssc Availability)" },
  { id: 5, project: "cats-california", scenario: "cats-2019-opflow-solved", source_extension: "r2x-ssc", display_name: "Transmission Network" },
  { id: 6, project: "cats-california", scenario: "cats-2019-opflow-solved", source_extension: "r2x-ssc", display_name: "Generators (OpFlow Dispatch & Curtailment)" },
  { id: 7, project: "smartds-demo", scenario: "smartds-2018", source_extension: "nlr-flf", display_name: "Primary Feeders" },
  { id: 8, project: "eclipse-2024", scenario: "totality", source_extension: "eclipse", display_name: "Eclipse Shadow" },
];

describe("scenarioScopedLayers", () => {
  it("never stacks multiple scenarios when scenario is empty for active project", () => {
    const out = scenarioScopedLayers(
      SAMPLE_LAYERS,
      { project: "cats-california", scenario: "" },
      "r2x-ssc",
      new Set(["eclipse"]),
    );
    expect(out.map((l) => l.id)).toEqual([1, 2, 8]);
  });

  it("returns only the selected scenario plus overlay extensions", () => {
    const out = scenarioScopedLayers(
      SAMPLE_LAYERS,
      { project: "cats-california", scenario: "cats-2019-opflow-solved" },
      "r2x-ssc",
      new Set(["eclipse"]),
    );
    expect(out.map((l) => l.id)).toEqual([5, 6, 8]);
  });

  it("does not leak CATS scenarios when viewing SMART-DS", () => {
    const out = scenarioScopedLayers(
      SAMPLE_LAYERS,
      { project: "smartds-demo", scenario: "smartds-2018" },
      "nlr-flf",
      new Set(["eclipse"]),
    );
    expect(out.map((l) => l.id)).toEqual([7, 8]);
  });

  it("picks at most one scenario per extension when no project is selected", () => {
    const out = scenarioScopedLayers(
      SAMPLE_LAYERS,
      { project: "", scenario: "" },
      undefined,
      new Set(["eclipse"]),
    );
    expect(out.map((l) => l.id)).toEqual([1, 2, 7, 8]);
  });
});
