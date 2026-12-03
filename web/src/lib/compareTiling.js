/**
 * Binary Space Partitioning (BSP) Tiling Tree for N-Way Compare Map Panes.
 *
 * Behaves like a native OS tiling window manager (i3 / Hyprland / tmux / VS Code):
 *   - Node = { type: "leaf", slotId: string }
 *          | { type: "split", direction: "row" | "col", ratio: number, first: Node, second: Node }
 *   - Dragging a shared divider resizes both sides simultaneously with zero gaps.
 *   - Removing/popping out a pane automatically expands its sibling to fill 100%
 *     of the freed space.
 *   - Dragging a pane's handle onto another pane swaps them (center drop) or
 *     re-splits that target pane along left / right / top / bottom.
 */

const MIN_RATIO = 0.14;
const MAX_RATIO = 0.86;

function clampRatio(r) {
  const n = Number(r);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(MIN_RATIO, Math.min(MAX_RATIO, Math.round(n * 1000) / 1000));
}

function splitEvenList(ids, direction) {
  if (ids.length === 0) return null;
  if (ids.length === 1) return { type: "leaf", slotId: ids[0] };
  const mid = Math.ceil(ids.length / 2);
  return {
    type: "split",
    direction,
    ratio: Math.round((mid / ids.length) * 1000) / 1000,
    first: splitEvenList(ids.slice(0, mid), direction),
    second: splitEvenList(ids.slice(mid), direction),
  };
}

/**
 * Build a balanced or Hero BSP tiling tree for `slotIds`.
 *   - "hero_left": first pane 66% left, remaining panes stacked evenly on the right
 *   - "hero_top" : first pane 60% top, remaining panes tiled side-by-side on bottom
 *   - "even"     : balanced 1x2, 2x2, or 2x3 tiling tree
 */
export function buildTileTreePreset(slotIds, preset = "even") {
  const ids = (slotIds || []).filter(Boolean);
  if (ids.length === 0) return null;
  if (ids.length === 1) return { type: "leaf", slotId: ids[0] };

  if (preset === "hero_left") {
    return {
      type: "split",
      direction: "row",
      ratio: 0.65,
      first: { type: "leaf", slotId: ids[0] },
      second: splitEvenList(ids.slice(1), "col"),
    };
  }

  if (preset === "hero_top") {
    return {
      type: "split",
      direction: "col",
      ratio: 0.6,
      first: { type: "leaf", slotId: ids[0] },
      second: splitEvenList(ids.slice(1), "row"),
    };
  }

  // Default: "even"
  if (ids.length === 2) {
    return {
      type: "split",
      direction: "row",
      ratio: 0.5,
      first: { type: "leaf", slotId: ids[0] },
      second: { type: "leaf", slotId: ids[1] },
    };
  }
  const topCount = Math.ceil(ids.length / 2);
  return {
    type: "split",
    direction: "col",
    ratio: 0.5,
    first: splitEvenList(ids.slice(0, topCount), "row"),
    second: splitEvenList(ids.slice(topCount), "row"),
  };
}

export function collectLeafIds(node, out = []) {
  if (!node) return out;
  if (node.type === "leaf") {
    if (node.slotId) out.push(node.slotId);
    return out;
  }
  collectLeafIds(node.first, out);
  collectLeafIds(node.second, out);
  return out;
}

/**
 * Update the split ratio at `path` (array of 'first' | 'second' steps).
 */
export function updateSplitRatio(node, path, nextRatio) {
  if (!node || node.type !== "split") return node;
  if (!path || path.length === 0) {
    return { ...node, ratio: clampRatio(nextRatio) };
  }
  const [head, ...rest] = path;
  if (head === "first") {
    return { ...node, first: updateSplitRatio(node.first, rest, nextRatio) };
  }
  if (head === "second") {
    return { ...node, second: updateSplitRatio(node.second, rest, nextRatio) };
  }
  return node;
}

/**
 * Remove a leaf from the tree, collapsing its parent split so the sibling
 * expands seamlessly to fill 100% of the freed space.
 */
export function removeLeaf(node, slotId) {
  if (!node) return null;
  if (node.type === "leaf") {
    return node.slotId === slotId ? null : node;
  }
  const first = removeLeaf(node.first, slotId);
  const second = removeLeaf(node.second, slotId);
  if (!first) return second;
  if (!second) return first;
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

/**
 * Split a specific leaf in place by inserting `newId` to its right ('row') or
 * below it ('col').
 */
export function splitLeaf(node, targetId, newId, direction = "row") {
  if (!node) return { type: "leaf", slotId: newId };
  if (node.type === "leaf") {
    if (node.slotId !== targetId) return node;
    return {
      type: "split",
      direction: direction === "col" ? "col" : "row",
      ratio: 0.5,
      first: node,
      second: { type: "leaf", slotId: newId },
    };
  }
  return {
    ...node,
    first: splitLeaf(node.first, targetId, newId, direction),
    second: splitLeaf(node.second, targetId, newId, direction),
  };
}

/**
 * Append a new leaf by splitting the rightmost/bottommost leaf cleanly.
 */
export function appendLeaf(node, slotId) {
  if (!node) return { type: "leaf", slotId };
  if (node.type === "leaf") {
    return {
      type: "split",
      direction: "row",
      ratio: 0.5,
      first: node,
      second: { type: "leaf", slotId },
    };
  }
  return { ...node, second: appendLeaf(node.second, slotId) };
}

/**
 * Swap two leaves in place while preserving every split ratio in the tree.
 */
export function swapLeaves(node, slotIdA, slotIdB) {
  if (!node || !slotIdA || !slotIdB || slotIdA === slotIdB) return node;
  if (node.type === "leaf") {
    if (node.slotId === slotIdA) return { type: "leaf", slotId: slotIdB };
    if (node.slotId === slotIdB) return { type: "leaf", slotId: slotIdA };
    return node;
  }
  return {
    ...node,
    first: swapLeaves(node.first, slotIdA, slotIdB),
    second: swapLeaves(node.second, slotIdA, slotIdB),
  };
}

function splitTargetLeaf(node, targetSlotId, newSlotId, zone) {
  if (!node) return node;
  if (node.type === "leaf") {
    if (node.slotId !== targetSlotId) return node;
    const direction = zone === "left" || zone === "right" ? "row" : "col";
    const insertFirst = zone === "left" || zone === "top";
    const incoming = { type: "leaf", slotId: newSlotId };
    return {
      type: "split",
      direction,
      ratio: 0.5,
      first: insertFirst ? incoming : node,
      second: insertFirst ? node : incoming,
    };
  }
  return {
    ...node,
    first: splitTargetLeaf(node.first, targetSlotId, newSlotId, zone),
    second: splitTargetLeaf(node.second, targetSlotId, newSlotId, zone),
  };
}

/**
 * Move `sourceSlotId` onto `targetSlotId` in drop `zone`:
 *   - "center"                      : swaps the two panes in place
 *   - "left"|"right"|"top"|"bottom" : removes source (collapsing its old split)
 *                                     and splits the target pane on that edge
 */
export function moveLeafToZone(tree, sourceSlotId, targetSlotId, zone = "center") {
  if (!tree || !sourceSlotId || !targetSlotId || sourceSlotId === targetSlotId) return tree;
  if (zone === "center") {
    return swapLeaves(tree, sourceSlotId, targetSlotId);
  }
  const pruned = removeLeaf(tree, sourceSlotId);
  return splitTargetLeaf(pruned, targetSlotId, sourceSlotId, zone);
}

/**
 * Reconcile an existing tiling tree with the current `visibleSlotIds`:
 *   - Keeps user split ratios & topology for surviving panes
 *   - Collapses removed/popped-out panes so their siblings expand seamlessly
 *   - Appends newly added/returned panes cleanly
 */
export function reconcileTileTree(tree, visibleSlotIds, preset = "even") {
  const ids = (visibleSlotIds || []).filter(Boolean);
  if (ids.length === 0) return null;
  if (!tree) return buildTileTreePreset(ids, preset);

  const visibleSet = new Set(ids);
  let next = tree;
  const existingIds = collectLeafIds(next);

  for (const eid of existingIds) {
    if (!visibleSet.has(eid)) {
      next = removeLeaf(next, eid);
    }
  }
  if (!next) return buildTileTreePreset(ids, preset);

  const remainingSet = new Set(collectLeafIds(next));
  for (const id of ids) {
    if (!remainingSet.has(id)) {
      next = appendLeaf(next, id);
      remainingSet.add(id);
    }
  }
  return next;
}
