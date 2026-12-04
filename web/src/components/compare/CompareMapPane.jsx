import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, CircularProgress, Paper, Typography } from "@mui/material";
import { useTheme } from "@mui/material/styles";
import MapView, { useControl } from "react-map-gl/maplibre";
import { MapboxOverlay as DeckOverlay } from "@deck.gl/mapbox";
import { GeoJsonLayer, PathLayer, ScatterplotLayer } from "@deck.gl/layers";
import {
  deltaFeatureColor,
  deltaFeatureStroke,
  deltaGeneratorRadius,
  deltaLineWidth,
  rawFeatureColor,
  rawGeneratorRadius,
  rawLineWidth,
} from "../../lib/compareStyling.js";
import { applyFeatureVisibility } from "../../lib/basemaps.js";
import { useApplyDeckLayers } from "../../lib/useApplyDeckLayers.js";

const EMPTY_ARR = [];
const NO_DEPTH = { depthTest: false };
const STATIC_GEN_CACHE = new WeakMap();
const STATIC_TX_CACHE = new WeakMap();

/**
 * Extract reference-stable generator point items once per base FeatureCollection
 * (matching GeneratorLayer.js). Largest plants sort first so smaller plants
 * remain visible and pickable on top, and deck.gl keeps the same GPU vertex
 * buffers across animation ticks so GPU transitions interpolate smoothly.
 */
function getStaticGenerators(genFc) {
  if (!genFc?.features?.length) return EMPTY_ARR;
  const cached = STATIC_GEN_CACHE.get(genFc);
  if (cached) return cached;
  const items = [];
  for (let i = 0; i < genFc.features.length; i++) {
    const f = genFc.features[i];
    const coords = f?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2 || typeof coords[0] !== "number") continue;
    const props = f.properties || {};
    items.push({
      position: [coords[0], coords[1]],
      entityId: props.entity_id ?? String(i),
      cap: Number(props.capacity_mw || 0),
      props,
    });
  }
  items.sort((a, b) => b.cap - a.cap);
  STATIC_GEN_CACHE.set(genFc, items);
  return items;
}

/**
 * Extract reference-stable transmission path items once per base FeatureCollection
 * (expanding LineString and MultiLineString once, never re-tessellating per hour).
 */
function getStaticTransmission(txFc) {
  if (!txFc?.features?.length) return EMPTY_ARR;
  const cached = STATIC_TX_CACHE.get(txFc);
  if (cached) return cached;
  const items = [];
  for (let i = 0; i < txFc.features.length; i++) {
    const f = txFc.features[i];
    const g = f?.geometry;
    if (!g?.coordinates) continue;
    const props = f.properties || {};
    const entityId = props.entity_id ?? String(i);
    if (g.type === "LineString" && g.coordinates.length >= 2) {
      items.push({ path: g.coordinates, entityId, props });
    } else if (g.type === "MultiLineString") {
      for (let j = 0; j < g.coordinates.length; j++) {
        const seg = g.coordinates[j];
        if (Array.isArray(seg) && seg.length >= 2) {
          items.push({ path: seg, entityId, props });
        }
      }
    }
  }
  STATIC_TX_CACHE.set(txFc, items);
  return items;
}

function makeScratch() {
  return {
    entity_id: null,
    lifecycle: "common",
    display_group: null,
    voltage_class: null,
    capacity_mw: 0,
    rating_mw: 0,
    unit: "",
    val_a: 0,
    val_b: 0,
    delta: 0,
    pct_delta: null,
    norm_delta: 0,
  };
}

/**
 * Zero-allocation live property lookup for deck.gl attribute accessors.
 * When `valuesMap` is null (initial geometry response), reads directly from
 * `baseProps`. When `valuesMap` is present (lightweight tick update), overlays
 * `[val_a, val_b, delta, pct_delta, norm_delta]` into a monomorphic scratch object.
 */
function readLiveProps(scratch, baseProps, valuesMap, unit) {
  if (!valuesMap) return baseProps;
  const tup = valuesMap[baseProps.entity_id];
  scratch.entity_id = baseProps.entity_id;
  scratch.lifecycle = baseProps.lifecycle;
  scratch.display_group = baseProps.display_group;
  scratch.voltage_class = baseProps.voltage_class;
  scratch.capacity_mw = baseProps.capacity_mw;
  scratch.rating_mw = baseProps.rating_mw;
  scratch.unit = unit || baseProps.unit || "";
  if (tup) {
    scratch.val_a = tup[0];
    scratch.val_b = tup[1];
    scratch.delta = tup[2];
    scratch.pct_delta = tup[3];
    scratch.norm_delta = tup[4];
  } else {
    scratch.val_a = 0;
    scratch.val_b = 0;
    scratch.delta = 0;
    scratch.pct_delta = null;
    scratch.norm_delta = 0;
  }
  return scratch;
}

function snapshotLiveProps(baseProps, valuesMap, unit) {
  if (!baseProps) return null;
  if (!valuesMap) return baseProps;
  const tup = valuesMap[baseProps.entity_id];
  const val_a = tup ? tup[0] : 0;
  const val_b = tup ? tup[1] : 0;
  const delta = tup ? tup[2] : 0;
  return {
    ...baseProps,
    val_a,
    val_b,
    delta,
    abs_delta: Math.abs(delta),
    pct_delta: tup ? tup[3] : null,
    norm_delta: tup ? tup[4] : 0,
    unit: unit || baseProps.unit || "",
  };
}

function CompareDeckOverlay(props) {
  const overlay = useControl(() => new DeckOverlay({ interleaved: false, ...props }));
  overlay.setProps(props);
  useApplyDeckLayers(overlay, props.layers);
  return null;
}

export default function CompareMapPane({
  paneId,
  mapStyle,
  camera,
  onCameraChange,
  onCameraEnd,
  nativePipeline = null,
  nativeVersion = 0,
  isAnimating = false,
  genFc,
  genValues = null,
  genVersion = 0,
  genMetric = "generation",
  genUnit = null,
  txFc,
  txValues = null,
  txVersion = 0,
  txMetric = "loading_pct",
  txUnit = null,
  transitionDuration = 0,
  genRadiusMult = null,
  txWidthMult = null,
  layerStyles = null,
  hiddenBasemapFeatures = null,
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

  const hiddenFeaturesSig = Array.isArray(hiddenBasemapFeatures)
    ? hiddenBasemapFeatures.join(",")
    : "";

  const applyBasemapVisibility = () => {
    const map = mapRef.current?.getMap?.();
    if (!map) return;
    applyFeatureVisibility(map, new Set(hiddenBasemapFeatures || []));
  };

  useEffect(() => {
    const map = mapRef.current?.getMap?.();
    if (!map) return;
    applyBasemapVisibility();
    const onStyleData = () => applyBasemapVisibility();
    map.on?.("styledata", onStyleData);
    return () => {
      map.off?.("styledata", onStyleData);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hiddenFeaturesSig, mapStyle]);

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

  const staticTxData = useMemo(() => getStaticTransmission(txFc), [txFc]);
  const staticGenData = useMemo(() => getStaticGenerators(genFc), [genFc]);

  // Keep latest valuesMaps/units in refs so onClick/onHover closures stay fresh
  // without forcing unnecessary layer identity churn.
  const txValuesRef = useRef(txValues);
  txValuesRef.current = txValues;
  const txUnitRef = useRef(txUnit);
  txUnitRef.current = txUnit;
  const genValuesRef = useRef(genValues);
  genValuesRef.current = genValues;
  const genUnitRef = useRef(genUnit);
  genUnitRef.current = genUnit;

  const layers = useMemo(() => {
    const out = [];
    const dur = transitionDuration > 0 ? transitionDuration : 0;
    const rMult = Number.isFinite(Number(genRadiusMult)) && Number(genRadiusMult) > 0 ? Number(genRadiusMult) : 1;
    const wMult = Number.isFinite(Number(txWidthMult)) && Number(txWidthMult) > 0 ? Number(txWidthMult) : 1;

    if (nativePipeline && nativePipeline.ready) {
      const nativeLayers = nativePipeline.buildDeckLayers({
        tileId: paneId,
        showGenerators,
        showTransmission,
        genMetric,
        genRadiusMult: rMult,
        txWidthMult: wMult,
        layerStyles,
        transitionDuration: dur,
        isAnimating,
        useWorkerPrecompute: true,
        useGpuTimeseries: false,
        onHover: (info) => {
          if (info?.object) {
            const lk = info.layerKind || "generators";
            const baseProps = info.object.properties || info.object.feature?.properties || {};
            setHoverInfo({
              x: info.x,
              y: info.y,
              layerKind: lk,
              baseProps,
              fromNative: true,
            });
          } else {
            const lk = info?.layerKind || "generators";
            setHoverInfo((prev) => (prev?.layerKind === lk ? null : prev));
          }
        },
        onClick: (info) => {
          if (info?.object && onEntityClick) {
            const lk = info.layerKind || "generators";
            const baseProps = info.object.properties || info.object.feature?.properties || {};
            const snap = nativePipeline.getEntityLiveSnapshot(lk, baseProps) || baseProps;
            onEntityClick({
              entity_id: snap.entity_id || baseProps.entity_id || baseProps.name,
              layerKind: lk,
              properties: snap,
            });
          }
        },
      });
      out.push(...nativeLayers);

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
    }

    const txScratch = makeScratch();
    const genScratch = makeScratch();

    if (showTransmission && staticTxData.length) {
      out.push(
        new PathLayer({
          id: `compare-tx-${paneId}`,
          data: staticTxData,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 200],
          widthUnits: "pixels",
          widthScale: wMult,
          widthMinPixels: 1,
          widthMaxPixels: Math.max(8, Math.round(8 * wMult)),
          capRounded: true,
          jointRounded: true,
          parameters: NO_DEPTH,
          getPath: (d) => d.path,
          getColor: (d) => {
            const p = readLiveProps(txScratch, d.props, txValues, txUnit);
            return isRaw
              ? rawFeatureColor(p, {
                  layerKind: "transmission",
                  valueField: rawField,
                  metric: txMetric,
                })
              : deltaFeatureColor(p, {
                  flavor: deltaFlavor,
                  layerKind: "transmission",
                  alphaFloor,
                });
          },
          getWidth: (d) => {
            const p = readLiveProps(txScratch, d.props, txValues, txUnit);
            return isRaw
              ? rawLineWidth(p, { valueField: rawField, metric: txMetric })
              : deltaLineWidth(p, { flavor: deltaFlavor });
          },
          updateTriggers: {
            getColor: [txVersion, renderMode, deltaFlavor, alphaFloor, txMetric],
            getWidth: [txVersion, renderMode, deltaFlavor, txMetric],
          },
          transitions:
            dur > 0
              ? {
                  getColor: { duration: dur, type: "interpolation" },
                  getWidth: { duration: dur, type: "interpolation" },
                }
              : undefined,
          onHover: (info) => {
            if (info?.object) {
              setHoverInfo({
                x: info.x,
                y: info.y,
                layerKind: "transmission",
                baseProps: info.object.props || {},
              });
            } else {
              setHoverInfo((prev) => (prev?.layerKind === "transmission" ? null : prev));
            }
          },
          onClick: (info) => {
            if (info?.object && onEntityClick) {
              const liveProps = snapshotLiveProps(
                info.object.props || {},
                txValuesRef.current,
                txUnitRef.current,
              );
              onEntityClick({
                entity_id: liveProps?.entity_id,
                layerKind: "transmission",
                properties: liveProps || {},
              });
            }
          },
        }),
      );
    }

    if (showGenerators && staticGenData.length) {
      out.push(
        new ScatterplotLayer({
          id: `compare-gen-${paneId}`,
          data: staticGenData,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 220],
          stroked: true,
          filled: true,
          radiusUnits: "pixels",
          radiusScale: rMult,
          lineWidthUnits: "pixels",
          parameters: NO_DEPTH,
          getPosition: (d) => d.position,
          getLineWidth: (d) => {
            const lc = d.props?.lifecycle;
            if (lc === "added" || lc === "retired") return 2;
            if (isRaw) {
              const p = readLiveProps(genScratch, d.props, genValues, genUnit);
              return rawGeneratorRadius(p, { valueField: rawField }) <= 0 ? 0 : 1;
            }
            return 1.5;
          },
          getFillColor: (d) => {
            const p = readLiveProps(genScratch, d.props, genValues, genUnit);
            return isRaw
              ? rawFeatureColor(p, {
                  layerKind: "generators",
                  valueField: rawField,
                  metric: genMetric,
                })
              : deltaFeatureColor(p, {
                  flavor: deltaFlavor,
                  layerKind: "generators",
                  alphaFloor,
                });
          },
          getLineColor: (d) => {
            const p = readLiveProps(genScratch, d.props, genValues, genUnit);
            if (isRaw) {
              return rawGeneratorRadius(p, { valueField: rawField }) <= 0
                ? [15, 23, 42, 0]
                : [15, 23, 42, 160];
            }
            return deltaFeatureStroke(p, { flavor: deltaFlavor });
          },
          getRadius: (d) => {
            const p = readLiveProps(genScratch, d.props, genValues, genUnit);
            return isRaw
              ? rawGeneratorRadius(p, { valueField: rawField })
              : deltaGeneratorRadius(p, { flavor: deltaFlavor });
          },
          updateTriggers: {
            getFillColor: [genVersion, renderMode, deltaFlavor, alphaFloor, genMetric],
            getLineColor: [genVersion, renderMode, deltaFlavor],
            getRadius: [genVersion, renderMode, deltaFlavor],
            getLineWidth: [genVersion, renderMode],
          },
          transitions:
            dur > 0
              ? {
                  getRadius: { duration: dur, type: "interpolation" },
                  getFillColor: { duration: dur, type: "interpolation" },
                  getLineColor: { duration: dur, type: "interpolation" },
                  getLineWidth: { duration: dur, type: "interpolation" },
                }
              : undefined,
          onHover: (info) => {
            if (info?.object) {
              setHoverInfo({
                x: info.x,
                y: info.y,
                layerKind: "generators",
                baseProps: info.object.props || {},
              });
            } else {
              setHoverInfo((prev) => (prev?.layerKind === "generators" ? null : prev));
            }
          },
          onClick: (info) => {
            if (info?.object && onEntityClick) {
              const liveProps = snapshotLiveProps(
                info.object.props || {},
                genValuesRef.current,
                genUnitRef.current,
              );
              onEntityClick({
                entity_id: liveProps?.entity_id,
                layerKind: "generators",
                properties: liveProps || {},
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
    nativePipeline,
    nativeVersion,
    isAnimating,
    showTransmission,
    showGenerators,
    staticTxData,
    staticGenData,
    txValues,
    txVersion,
    txMetric,
    txUnit,
    genValues,
    genVersion,
    genMetric,
    genUnit,
    transitionDuration,
    genRadiusMult,
    txWidthMult,
    layerStyles,
    isRaw,
    rawField,
    deltaFlavor,
    alphaFloor,
    renderMode,
    onEntityClick,
    insetExtentsFc,
  ]);

  const hp = useMemo(() => {
    if (!hoverInfo?.baseProps) return null;
    if (hoverInfo.fromNative && nativePipeline) {
      return nativePipeline.getEntityLiveSnapshot(hoverInfo.layerKind, hoverInfo.baseProps);
    }
    return hoverInfo.layerKind === "transmission"
      ? snapshotLiveProps(hoverInfo.baseProps, txValues, txUnit)
      : snapshotLiveProps(hoverInfo.baseProps, genValues, genUnit);
  }, [hoverInfo, nativePipeline, nativeVersion, txValues, txUnit, genValues, genUnit]);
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
          onLoad={() => {
            applyBasemapVisibility();
            reportBounds();
          }}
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
            {hp._nativePipeline ? (
              hoverInfo.layerKind === "transmission" ? (
                <>
                  {hp.flow_mw != null && (
                    <div>
                      Flow: <strong>{Number(hp.flow_mw).toFixed(2)} MW</strong>
                    </div>
                  )}
                  {hp.loading_pct != null && (
                    <div>
                      Loading: <strong>{Number(hp.loading_pct).toFixed(1)}%</strong>
                    </div>
                  )}
                  {(hp.rating_mw != null || hp.capacity != null) && (
                    <div>
                      Rating: {Number(hp.rating_mw ?? hp.capacity).toFixed(1)} MW
                    </div>
                  )}
                </>
              ) : (
                <>
                  {hp.generation_mw != null && (
                    <div>
                      Generation: <strong>{Number(hp.generation_mw).toFixed(2)} MW</strong>
                    </div>
                  )}
                  {hp.availability_mw != null && (
                    <div>
                      Availability: <strong>{Number(hp.availability_mw).toFixed(2)} MW</strong>
                    </div>
                  )}
                  {(hp.capacity_mw != null || hp.nameplate_mw != null) && (
                    <div>
                      Capacity: {Number(hp.capacity_mw ?? hp.nameplate_mw).toFixed(1)} MW
                    </div>
                  )}
                </>
              )
            ) : renderMode === "raw_a" ? (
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
