import React, { useCallback, useRef, useState } from "react";
import { Box, Typography } from "@mui/material";
import { moveLeafToZone, updateSplitRatio } from "../../lib/compareTiling.js";

const DROP_MIME = "application/x-gridsight-compare-slot";

function detectDropZone(rect, clientX, clientY) {
  const rx = (clientX - rect.left) / Math.max(rect.width, 1);
  const ry = (clientY - rect.top) / Math.max(rect.height, 1);
  const edge = 0.24;
  if (rx < edge) return "left";
  if (rx > 1 - edge) return "right";
  if (ry < edge) return "top";
  if (ry > 1 - edge) return "bottom";
  return "center";
}

function zoneOverlaySx(zone) {
  switch (zone) {
    case "left":
      return { top: 4, bottom: 4, left: 4, width: "calc(50% - 6px)" };
    case "right":
      return { top: 4, bottom: 4, right: 4, width: "calc(50% - 6px)" };
    case "top":
      return { top: 4, left: 4, right: 4, height: "calc(50% - 6px)" };
    case "bottom":
      return { bottom: 4, left: 4, right: 4, height: "calc(50% - 6px)" };
    default:
      return { inset: 8 };
  }
}

function TileNode({
  node,
  path,
  onResizeSplit,
  onResizingChange,
  isResizing,
  renderPane,
  draggingSlotId,
  onDragStartSlot,
  onDragEndSlot,
  onDropSlot,
}) {
  const splitBoxRef = useRef(null);
  const leafBoxRef = useRef(null);
  const [draggingSash, setDraggingSash] = useState(false);
  const [dropZone, setDropZone] = useState(null);

  const handleSashPointerDown = useCallback(
    (e) => {
      if (node.type !== "split") return;
      e.preventDefault();
      e.stopPropagation();
      const box = splitBoxRef.current;
      if (!box) return;
      setDraggingSash(true);
      onResizingChange(true);
      const isRow = node.direction === "row";

      const onMove = (ev) => {
        const rect = box.getBoundingClientRect();
        const ratio = isRow
          ? (ev.clientX - rect.left) / Math.max(rect.width, 1)
          : (ev.clientY - rect.top) / Math.max(rect.height, 1);
        onResizeSplit(path, ratio);
      };
      const onUp = () => {
        setDraggingSash(false);
        onResizingChange(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [node, path, onResizeSplit, onResizingChange],
  );

  if (!node) return null;

  if (node.type === "leaf") {
    const slotId = node.slotId;
    const isDropTarget = Boolean(draggingSlotId && draggingSlotId !== slotId);

    return (
      <Box
        ref={leafBoxRef}
        onDragOver={(e) => {
          if (!isDropTarget) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          const rect = leafBoxRef.current?.getBoundingClientRect();
          if (rect) setDropZone(detectDropZone(rect, e.clientX, e.clientY));
        }}
        onDragLeave={(e) => {
          if (!leafBoxRef.current?.contains(e.relatedTarget)) {
            setDropZone(null);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          const sourceId = e.dataTransfer.getData(DROP_MIME) || draggingSlotId;
          const zone = dropZone || "center";
          setDropZone(null);
          if (sourceId && sourceId !== slotId) {
            onDropSlot(sourceId, slotId, zone);
          }
        }}
        sx={{
          position: "relative",
          width: "100%",
          height: "100%",
          minWidth: 0,
          minHeight: 0,
          overflow: "hidden",
        }}
      >
        {renderPane(slotId, {
          isResizing,
          dragHandleProps: {
            draggable: true,
            onDragStart: (e) => {
              e.dataTransfer.setData(DROP_MIME, slotId);
              e.dataTransfer.effectAllowed = "move";
              onDragStartSlot(slotId);
            },
            onDragEnd: () => {
              setDropZone(null);
              onDragEndSlot();
            },
          },
        })}

        {isDropTarget && dropZone && (
          <Box
            sx={{
              position: "absolute",
              zIndex: 30,
              pointerEvents: "none",
              borderRadius: 1,
              border: "2px dashed",
              borderColor: "primary.main",
              bgcolor: "rgba(56, 189, 248, 0.2)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              transition: "all 0.08s ease",
              ...zoneOverlaySx(dropZone),
            }}
          >
            <Typography
              variant="caption"
              sx={{
                px: 1,
                py: 0.3,
                borderRadius: 0.75,
                bgcolor: "primary.main",
                color: "primary.contrastText",
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: 0.5,
              }}
            >
              {dropZone === "center" ? "Swap" : `Split ${dropZone}`}
            </Typography>
          </Box>
        )}
      </Box>
    );
  }

  const isRow = node.direction === "row";
  const ratio = Number.isFinite(node.ratio) ? node.ratio : 0.5;

  return (
    <Box
      ref={splitBoxRef}
      sx={{
        display: "flex",
        flexDirection: isRow ? "row" : "column",
        width: "100%",
        height: "100%",
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
      }}
    >
      <Box
        sx={{
          flex: `${ratio} 1 0%`,
          minWidth: 0,
          minHeight: 0,
          position: "relative",
          overflow: "hidden",
        }}
      >
        <TileNode
          node={node.first}
          path={[...path, "first"]}
          onResizeSplit={onResizeSplit}
          onResizingChange={onResizingChange}
          isResizing={isResizing}
          renderPane={renderPane}
          draggingSlotId={draggingSlotId}
          onDragStartSlot={onDragStartSlot}
          onDragEndSlot={onDragEndSlot}
          onDropSlot={onDropSlot}
        />
      </Box>

      {/* Shared native-tiling sash: dragging shrinks one side & expands neighbors in lockstep */}
      <Box
        onPointerDown={handleSashPointerDown}
        onDoubleClick={() => onResizeSplit(path, 0.5)}
        title="Drag to resize split (double-click to reset 50/50)"
        sx={{
          flexShrink: 0,
          width: isRow ? 6 : "100%",
          height: isRow ? "100%" : 6,
          cursor: isRow ? "ew-resize" : "ns-resize",
          touchAction: "none",
          position: "relative",
          bgcolor: draggingSash ? "primary.main" : "divider",
          transition: draggingSash ? "none" : "background-color 0.15s ease",
          zIndex: 15,
          "&:hover": {
            bgcolor: "primary.main",
          },
        }}
      />

      <Box
        sx={{
          flex: `${1 - ratio} 1 0%`,
          minWidth: 0,
          minHeight: 0,
          position: "relative",
          overflow: "hidden",
        }}
      >
        <TileNode
          node={node.second}
          path={[...path, "second"]}
          onResizeSplit={onResizeSplit}
          onResizingChange={onResizingChange}
          isResizing={isResizing}
          renderPane={renderPane}
          draggingSlotId={draggingSlotId}
          onDragStartSlot={onDragStartSlot}
          onDragEndSlot={onDragEndSlot}
          onDropSlot={onDropSlot}
        />
      </Box>
    </Box>
  );
}

/**
 * Native OS-style BSP tiling container for CompareWorkspace's N-Way Grid.
 *
 * Dragging any shared vertical or horizontal divider resizes both sides
 * simultaneously with zero empty gaps, and dragging a pane's header grip onto
 * another pane swaps or re-splits dynamically.
 */
export default function CompareResizableGrid({
  tree,
  onTreeChange,
  renderPane,
}) {
  const [draggingSlotId, setDraggingSlotId] = useState(null);
  const [isResizing, setIsResizing] = useState(false);

  const handleResizeSplit = useCallback(
    (path, nextRatio) => {
      onTreeChange?.((prev) => updateSplitRatio(prev, path, nextRatio));
    },
    [onTreeChange],
  );

  const handleDropSlot = useCallback(
    (sourceSlotId, targetSlotId, zone) => {
      setDraggingSlotId(null);
      onTreeChange?.((prev) => moveLeafToZone(prev, sourceSlotId, targetSlotId, zone));
    },
    [onTreeChange],
  );

  return (
    <Box
      sx={{
        width: "100%",
        height: "100%",
        overflow: "hidden",
        bgcolor: "background.default",
        userSelect: isResizing ? "none" : undefined,
      }}
    >
      <TileNode
        node={tree}
        path={[]}
        onResizeSplit={handleResizeSplit}
        onResizingChange={setIsResizing}
        isResizing={isResizing}
        renderPane={renderPane}
        draggingSlotId={draggingSlotId}
        onDragStartSlot={setDraggingSlotId}
        onDragEndSlot={() => setDraggingSlotId(null)}
        onDropSlot={handleDropSlot}
      />
    </Box>
  );
}
