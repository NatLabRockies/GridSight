import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, CircularProgress, Paper, Typography } from "@mui/material";
import { useTheme } from "@mui/material/styles";
import MapView, { useControl } from "react-map-gl/maplibre";
import { MapboxOverlay as DeckOverlay } from "@deck.gl/mapbox";
import { GeoJsonLayer } from "@deck.gl/layers";
import {
  deltaFeatureColor,
  deltaFeatureStroke,
  deltaGeneratorRadius,
  deltaLineWidth,
  rawFeatureColor,
  rawGeneratorRadius,
  rawLineWidth,
} from "../../lib/compareStyling.js";
import { useApplyDeckLayers } from "../../lib/useApplyDeckLayers.js";

function CompareDeckOverlay(props) {
  const overlay = useControl(() => new DeckOverlay({ interleaved: false, ...props }));
  overlay.setProps(props);
  useApplyDeckLayers(overlay, props.layers);
  return null;
}

function estimateMaxRef(fc, valueField) {
  let maxVal = 0;
  for (const f of fc?.features || []) {
    const v = Math.abs(Number(f?.properties?.[valueField] ?? 0));
    if (v > maxVal) maxVal = v;
  }
  return maxVal > 0 ? maxVal : 100;
}

export default function CompareMapPane({
  paneId,
  mapStyle,
  camera,
  onCameraChange,
  onCameraEnd,
  genFc,
  txFc,
  renderMode = "delta", // "delta" | "raw_a" | "raw_b"
  deltaFlavor = "alpha_emphasis",
  alphaFloor = 28,
  showGenerators = true,
  showTransmission = true,
  onEntityClick,
  headerSlot,
  loading = false,
  fitBoundsCmd = null, // { bounds: [[w, s], [e, n]], seq: number }
  interactive = true,
  resizing = false,
  insetExtentsFc = null, // optional GeoJSON FeatureCollection of zoomed-in inset bboxes
  onBoundsChange = null, // (paneId, { w, s, e, n }) => void
}) {
  const theme = useTheme();
  const panel = theme.custom?.panel || {};
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const resizingRef = useRef(resizing);
  resizingRef.current = resizing;
  const [hoverInfo, setHoverInfo] = useState(null);

  useEffect(() => {
    if (!fitBoundsCmd?.bounds) return;
    const map = mapRef.current?.getMap?.();
    if (!map) return;
    try {
      map.fitBounds(fitBoundsCmd.bounds, { padding: 48, duration: 500, maxZoom: 11 });
    } catch {
      /* map not yet ready */
    }
  }, [fitBoundsCmd?.seq]);

  // Keep MapLibre & deck.gl crisp on container resize, EXCEPT during active
  // sash drag (resizing=true) where frequent WebGL backbuffer reallocations
  // cause visible flicker. Resize once cleanly when the drag finishes.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let rafId = null;
    const ro = new ResizeObserver(() => {
      if (resizingRef.current) return;
      if (rafId != null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        try {
          mapRef.current?.getMap?.()?.resize();
        } catch {
          /* ignore */
        }
      });
    });
    ro.observe(el);
    return () => {
      if (rafId != null) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  const reportBounds = () => {
    if (!onBoundsChange) return;
    const b = mapRef.current?.getMap?.()?.getBounds?.();
    if (b) {
      onBoundsChange(paneId, {
        w: b.getWest(),
        s: b.getSouth(),
        e: b.getEast(),
        n: b.getNorth(),
      });
    }
  };

  const prevResizingRef = useRef(false);
  useEffect(() => {
    if (prevResizingRef.current && !resizing) {
      const rafId = requestAnimationFrame(() => {
        try {
          mapRef.current?.getMap?.()?.resize();
          reportBounds();
        } catch {
          /* ignore */
        }
      });
      prevResizingRef.current = false;
      return () => cancelAnimationFrame(rafId);
    }
    prevResizingRef.current = resizing;
    if (resizing) setHoverInfo(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resizing]);

  const isRaw = renderMode === "raw_a" || renderMode === "raw_b";
  const rawField = renderMode === "raw_a" ? "val_a" : "val_b";

  const genMaxRef = useMemo(
    () => (isRaw ? estimateMaxRef(genFc, rawField) : 100),
    [genFc, isRaw, rawField],
  );
  const txMaxRef = useMemo(
    () => (isRaw ? estimateMaxRef(txFc, rawField) : 100),
    [txFc, isRaw, rawField],
  );

  const layers = useMemo(() => {
    const out = [];

    if (showTransmission && txFc?.features?.length) {
      out.push(
        new GeoJsonLayer({
          id: `compare-tx-${paneId}`,
          data: txFc,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 200],
          stroked: true,
          filled: false,
          lineWidthUnits: "pixels",
          lineWidthMinPixels: 1,
          lineWidthMaxPixels: 8,
          getLineColor: (f) =>
            isRaw
              ? rawFeatureColor(f.properties, {
                  layerKind: "transmission",
                  valueField: rawField,
                  maxRef: txMaxRef,
                })
              : deltaFeatureColor(f.properties, {
                  flavor: deltaFlavor,
                  layerKind: "transmission",
                  alphaFloor,
                }),
          getLineWidth: (f) =>
            isRaw
              ? rawLineWidth(f.properties, { valueField: rawField, maxRef: txMaxRef })
              : deltaLineWidth(f.properties, { flavor: deltaFlavor }),
          updateTriggers: {
            getLineColor: [renderMode, deltaFlavor, alphaFloor, txMaxRef],
            getLineWidth: [renderMode, deltaFlavor, txMaxRef],
          },
          onHover: (info) => {
            if (info?.object) {
              setHoverInfo({
                x: info.x,
                y: info.y,
                layerKind: "transmission",
                props: info.object.properties || {},
              });
            } else {
              setHoverInfo((prev) => (prev?.layerKind === "transmission" ? null : prev));
            }
          },
          onClick: (info) => {
            if (info?.object && onEntityClick) {
              onEntityClick({
                entity_id: info.object.properties?.entity_id,
                layerKind: "transmission",
                properties: info.object.properties || {},
              });
            }
          },
        }),
      );
    }

    if (showGenerators && genFc?.features?.length) {
      out.push(
        new GeoJsonLayer({
          id: `compare-gen-${paneId}`,
          data: genFc,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 220],
          pointType: "circle",
          stroked: true,
          filled: true,
          pointRadiusUnits: "pixels",
          lineWidthUnits: "pixels",
          getLineWidth: (f) => {
            const lc = f.properties?.lifecycle;
            if (lc === "added" || lc === "retired") return 2;
            return isRaw ? 1 : 1.5;
          },
          getFillColor: (f) =>
            isRaw
              ? rawFeatureColor(f.properties, {
                  layerKind: "generators",
                  valueField: rawField,
                  maxRef: genMaxRef,
                })
              : deltaFeatureColor(f.properties, {
                  flavor: deltaFlavor,
                  layerKind: "generators",
                  alphaFloor,
                }),
          getLineColor: (f) =>
            isRaw
              ? [15, 23, 42, 160]
              : deltaFeatureStroke(f.properties, { flavor: deltaFlavor }),
          getPointRadius: (f) =>
            isRaw
              ? rawGeneratorRadius(f.properties, { valueField: rawField })
              : deltaGeneratorRadius(f.properties, { flavor: deltaFlavor }),
          updateTriggers: {
            getFillColor: [renderMode, deltaFlavor, alphaFloor, genMaxRef],
            getLineColor: [renderMode, deltaFlavor],
            getPointRadius: [renderMode, deltaFlavor],
          },
          onHover: (info) => {
            if (info?.object) {
              setHoverInfo({
                x: info.x,
                y: info.y,
                layerKind: "generators",
                props: info.object.properties || {},
              });
            } else {
              setHoverInfo((prev) => (prev?.layerKind === "generators" ? null : prev));
            }
          },
          onClick: (info) => {
            if (info?.object && onEntityClick) {
              onEntityClick({
                entity_id: info.object.properties?.entity_id,
                layerKind: "generators",
                properties: info.object.properties || {},
              });
            }
          },
        }),
      );
    }

    if (insetExtentsFc?.features?.length) {
      out.push(
        new GeoJsonLayer({
          id: `compare-insets-${paneId}`,
          data: insetExtentsFc,
          pickable: false,
          stroked: true,
          filled: true,
          lineWidthUnits: "pixels",
          getLineWidth: 2,
          getLineColor: [56, 189, 248, 220],
          getFillColor: [56, 189, 248, 28],
        }),
      );
    }

    return out;
  }, [
    paneId,
    showTransmission,
    showGenerators,
    txFc,
    genFc,
    isRaw,
    rawField,
    txMaxRef,
    genMaxRef,
    deltaFlavor,
    alphaFloor,
    renderMode,
    onEntityClick,
    insetExtentsFc,
  ]);

  const hp = hoverInfo?.props;
  const containerW = containerRef.current?.clientWidth || 720;
  const containerH = containerRef.current?.clientHeight || 480;
  const tooltipLeft = hoverInfo
    ? Math.max(8, Math.min(hoverInfo.x + 14, containerW - 268))
    : 8;
  const tooltipTop = hoverInfo
    ? Math.max(8, Math.min(hoverInfo.y + 14, containerH - 128))
    : 8;

  return (
    <Box
      ref={containerRef}
      sx={{
        position: "relative",
        width: "100%",
        height: "100%",
        overflow: "hidden",
        bgcolor: "background.default",
      }}
    >
      <Box
        sx={{
          width: "100%",
          height: "100%",
          visibility: resizing ? "hidden" : "visible",
          pointerEvents: resizing ? "none" : "auto",
        }}
      >
        <MapView
          ref={mapRef}
          longitude={camera.longitude}
          latitude={camera.latitude}
          zoom={camera.zoom}
          bearing={camera.bearing ?? 0}
          pitch={camera.pitch ?? 0}
          interactive={interactive && !resizing}
          mapStyle={mapStyle}
          style={{ width: "100%", height: "100%" }}
          onLoad={reportBounds}
          onMove={(evt) => onCameraChange?.(evt.viewState, paneId)}
          onMoveEnd={(evt) => {
            reportBounds();
            onCameraEnd?.(evt.viewState, paneId);
          }}
        >
          <CompareDeckOverlay layers={resizing ? [] : layers} />
        </MapView>
      </Box>

      {resizing && (
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            zIndex: 8,
            pointerEvents: "none",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            bgcolor: "background.default",
          }}
        >
          <Typography
            variant="caption"
            sx={{
              px: 1.25,
              py: 0.4,
              borderRadius: 1,
              color: "text.secondary",
              border: "1px dashed",
              borderColor: "divider",
              bgcolor: panel.bgcolor || "background.paper",
            }}
          >
            Resizing pane…
          </Typography>
        </Box>
      )}

      {headerSlot && (
        <Box
          sx={{
            position: "absolute",
            top: 8,
            left: 8,
            right: 8,
            zIndex: 10,
            pointerEvents: "none",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
          }}
        >
          <Box sx={{ pointerEvents: "auto" }}>{headerSlot}</Box>
        </Box>
      )}

      {loading && (
        <Box
          sx={{
            position: "absolute",
            top: 10,
            right: 10,
            zIndex: 12,
            display: "flex",
            alignItems: "center",
            gap: 0.75,
            px: 1.25,
            py: 0.5,
            borderRadius: 1,
            bgcolor: panel.bgcolor || "background.paper",
            color: panel.color || "text.primary",
            border: panel.border || "1px solid",
            borderColor: panel.border ? undefined : "divider",
            backdropFilter: panel.backdropFilter || "blur(10px)",
          }}
        >
          <CircularProgress size={13} color="inherit" />
          <Typography variant="caption">Querying…</Typography>
        </Box>
      )}

      {hoverInfo && hp && (
        <Paper
          elevation={6}
          sx={{
            position: "absolute",
            left: tooltipLeft,
            top: tooltipTop,
            zIndex: 25,
            pointerEvents: "none",
            px: 1.25,
            py: 0.75,
            maxWidth: 260,
            bgcolor: panel.bgcolor || "background.paper",
            color: panel.color || "text.primary",
            border: panel.border || "1px solid",
            borderColor: panel.border ? undefined : "divider",
            backdropFilter: panel.backdropFilter || "blur(10px)",
            borderRadius: 1,
          }}
        >
          <Typography variant="caption" sx={{ fontWeight: 700, display: "block", color: "inherit" }}>
            {hp.name || hp.entity_id}
          </Typography>
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block", fontSize: "0.68rem" }}>
            {hp.display_group || hp.voltage_class || hoverInfo.layerKind}
            {hp.lifecycle && hp.lifecycle !== "common" ? ` · ${hp.lifecycle.toUpperCase()}` : ""}
          </Typography>
          <Box sx={{ mt: 0.5, fontSize: "0.72rem", fontVariantNumeric: "tabular-nums" }}>
            {renderMode === "raw_a" ? (
              <div>
                Value (A): <strong>{Number(hp.val_a ?? 0).toFixed(2)} {hp.unit || ""}</strong>
              </div>
            ) : renderMode === "raw_b" ? (
              <div>
                Value (B): <strong>{Number(hp.val_b ?? 0).toFixed(2)} {hp.unit || ""}</strong>
              </div>
            ) : (
              <>
                <div>A (Baseline): {Number(hp.val_a ?? 0).toFixed(2)} {hp.unit || ""}</div>
                <div>B (Target): {Number(hp.val_b ?? 0).toFixed(2)} {hp.unit || ""}</div>
                <div>
                  Δ (B − A):{" "}
                  <strong>
                    {Number(hp.delta ?? 0) >= 0 ? "+" : ""}
                    {Number(hp.delta ?? 0).toFixed(2)} {hp.unit || ""}
                    {hp.pct_delta != null ? ` (${Number(hp.pct_delta) >= 0 ? "+" : ""}${Number(hp.pct_delta).toFixed(1)}%)` : ""}
                  </strong>
                </div>
              </>
            )}
          </Box>
          <Typography variant="caption" sx={{ color: "text.secondary", opacity: 0.8, fontSize: "0.65rem", display: "block", mt: 0.25 }}>
            Click asset for N-scenario chart
          </Typography>
        </Paper>
      )}
    </Box>
  );
}
