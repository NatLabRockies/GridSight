import { describe, expect, it } from "vitest";
import {
  buildTileTreePreset,
  collectLeafIds,
  moveLeafToZone,
  reconcileTileTree,
  removeLeaf,
  splitLeaf,
  updateSplitRatio,
} from "../compareTiling.js";

describe("compareTiling BSP tiling manager", () => {
  it("builds Hero Left with 1 big left pane and 2 stacked right panes", () => {
    const tree = buildTileTreePreset(["s1", "s2", "s3"], "hero_left");
    expect(tree.type).toBe("split");
    expect(tree.direction).toBe("row");
    expect(tree.ratio).toBe(0.65);
    expect(tree.first).toEqual({ type: "leaf", slotId: "s1" });
    expect(tree.second.type).toBe("split");
    expect(tree.second.direction).toBe("col");
    expect(collectLeafIds(tree)).toEqual(["s1", "s2", "s3"]);
  });

  it("squeezing the root split adjusts ratio cleanly and clamps bounds", () => {
    const tree = buildTileTreePreset(["s1", "s2", "s3"], "hero_left");
    const squeezed = updateSplitRatio(tree, [], 0.35);
    expect(squeezed.ratio).toBe(0.35);
    // Right subtree ratio preserved
    expect(squeezed.second.ratio).toBe(0.5);

    const clampedLow = updateSplitRatio(tree, [], 0.01);
    expect(clampedLow.ratio).toBe(0.14);
    const clampedHigh = updateSplitRatio(tree, [], 0.99);
    expect(clampedHigh.ratio).toBe(0.86);
  });

  it("collapses parent split when a pane is popped out so sibling expands to fill", () => {
    const tree = buildTileTreePreset(["s1", "s2", "s3"], "hero_left");
    const afterPopout = removeLeaf(tree, "s2");
    expect(afterPopout).toEqual({
      type: "split",
      direction: "row",
      ratio: 0.65,
      first: { type: "leaf", slotId: "s1" },
      second: { type: "leaf", slotId: "s3" },
    });
  });

  it("swaps panes on center drop and re-splits target on edge drop", () => {
    const tree = buildTileTreePreset(["s1", "s2", "s3"], "hero_left");
    const swapped = moveLeafToZone(tree, "s3", "s1", "center");
    expect(swapped.first).toEqual({ type: "leaf", slotId: "s3" });
    expect(collectLeafIds(swapped)).toEqual(["s3", "s2", "s1"]);

    const resplit = moveLeafToZone(tree, "s3", "s1", "bottom");
    expect(resplit.first.type).toBe("split");
    expect(resplit.first.direction).toBe("col");
    expect(resplit.first.first).toEqual({ type: "leaf", slotId: "s1" });
    expect(resplit.first.second).toEqual({ type: "leaf", slotId: "s3" });
    expect(resplit.second).toEqual({ type: "leaf", slotId: "s2" });
  });

  it("reconciles custom tree ratios across pop-outs and additions", () => {
    const custom = updateSplitRatio(
      buildTileTreePreset(["s1", "s2", "s3"], "hero_left"),
      [],
      0.42,
    );
    // Popping out s3 keeps root ratio 0.42 and expands s2 to full right side
    const popped = reconcileTileTree(custom, ["s1", "s2"], "hero_left");
    expect(popped.ratio).toBe(0.42);
    expect(popped.second).toEqual({ type: "leaf", slotId: "s2" });

    // Adding s4 appends cleanly without losing 0.42 root ratio
    const added = reconcileTileTree(popped, ["s1", "s2", "s4"], "hero_left");
    expect(added.ratio).toBe(0.42);
    expect(collectLeafIds(added)).toEqual(["s1", "s2", "s4"]);
  });

  it("splits a target leaf in place horizontally or vertically", () => {
    const base = { type: "leaf", slotId: "t1" };
    const right = splitLeaf(base, "t1", "t2", "row");
    expect(right).toMatchObject({
      type: "split",
      direction: "row",
      first: { type: "leaf", slotId: "t1" },
      second: { type: "leaf", slotId: "t2" },
    });
    const nested = splitLeaf(right, "t2", "t3", "col");
    expect(collectLeafIds(nested)).toEqual(["t1", "t2", "t3"]);
    expect(nested.second.direction).toBe("col");
  });
});
