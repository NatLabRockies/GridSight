import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Box,
  Chip,
  IconButton,
  Paper,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from "@mui/material";
import { useTheme } from "@mui/material/styles";
import DragIndicatorIcon from "@mui/icons-material/DragIndicator";
import LinkIcon from "@mui/icons-material/Link";
import LinkOffIcon from "@mui/icons-material/LinkOff";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import StarIcon from "@mui/icons-material/Star";
import SyncIcon from "@mui/icons-material/Sync";
import TuneIcon from "@mui/icons-material/Tune";
import { apiFetch } from "../../lib/apiFetch.js";
import { basemapById, DEFAULT_BASEMAP_ID } from "../../lib/basemaps.js";
import bus, { openSyncedTab } from "../../lib/stateBus.js";
import {
  buildInsetExtentGeoJson,
  computeGeoBounds,
  DELTA_FLAVORS,
  encodeCompareSlotParam,
  normalizeTileConfig,
  serializeCompareConfig,
} from "../../lib/compareStyling.js";
import {
  buildTileTreePreset,
  reconcileTileTree,
  splitLeaf,
} from "../../lib/compareTiling.js";
import {
  buildPipelineInstanceKey,
  useScenarioPipelines,
} from "../../lib/scenarioRenderPipeline.js";
import ChartFrame from "../charts/ChartFrame.jsx";
import CompareTopBar from "./CompareTopBar.jsx";
import CompareMapPane from "./CompareMapPane.jsx";
import CompareResizableGrid from "./CompareResizableGrid.jsx";
import CompareTileConfigPopover from "./CompareTileConfigPopover.jsx";
import CompareScorecardDrawer from "./CompareScorecardDrawer.jsx";
import CompareEntityChart from "./CompareEntityChart.jsx";

const STEP_INTERVAL_MS = 320;

function resolveSlotWindowBounds(slot, stressWindowsMap) {
  if (!slot) return { startTs: null, endTs: null };
  if (slot.start_ts || slot.end_ts) {
    return { startTs: slot.start_ts || null, endTs: slot.end_ts || null };
  }
  const key = `${slot.project}::${slot.scenario}`;
  const preset = slot.window_preset || "full";
  const win = stressWindowsMap?.[key]?.windows?.[preset] || stressWindowsMap?.[key]?.windows?.full;
  return {
    startTs: win?.start_ts || null,
    endTs: win?.end_ts || null,
  };
}

function makeDefaultSlots(scenarios) {
  const temporal = scenarios.filter((s) => s.stage !== "system");
  const pool = temporal.length >= 2 ? temporal : scenarios;
  if (pool.length >= 2) {
    return [
      {
        slot_id: "slot-1",
        project: pool[0].project,
        scenario: pool[0].scenario,
        label: pool[0].scenario_display_name || pool[0].scenario,
        window_preset: "full",
        start_ts: null,
        end_ts: null,
      },
      {
        slot_id: "slot-2",
        project: pool[1].project,
        scenario: pool[1].scenario,
        label: pool[1].scenario_display_name || pool[1].scenario,
        window_preset: "full",
        start_ts: null,
        end_ts: null,
      },
    ];
  }
  if (pool.length === 1) {
    const s = pool[0];
    return [
      {
        slot_id: "slot-1",
        project: s.project,
        scenario: s.scenario,
        label: `${s.scenario} (Peak Load Week)`,
        window_preset: "peak_load_week",
        start_ts: null,
        end_ts: null,
      },
      {
        slot_id: "slot-2",
        project: s.project,
        scenario: s.scenario,
        label: `${s.scenario} (Min Net Load Week)`,
        window_preset: "min_net_load_week",
        start_ts: null,
        end_ts: null,
      },
    ];
  }
  return [];
}

function panelSurfaceSx(theme) {
  const panel = theme.custom?.panel || {};
  return {
    bgcolor: panel.bgcolor || "background.paper",
    color: panel.color || "text.primary",
    border: panel.border || "1px solid",
    borderColor: panel.border ? undefined : "divider",
    backdropFilter: panel.backdropFilter || "blur(10px)",
  };
}

function CompareLegendCard({ summary, deltaFlavor }) {
  const theme = useTheme();
  const flavorMeta = DELTA_FLAVORS.find((f) => f.id === deltaFlavor);
  return (
    <Paper
      elevation={4}
      sx={{
        position: "absolute",
        left: 12,
        bottom: 12,
        zIndex: 20,
        px: 1.25,
        py: 0.9,
        maxWidth: 295,
        borderRadius: 1,
        pointerEvents: "none",
        ...panelSurfaceSx(theme),
      }}
    >
      <Typography variant="caption" sx={{ fontWeight: 700, display: "block" }}>
        {flavorMeta?.label || deltaFlavor}
      </Typography>
      {deltaFlavor === "alpha_emphasis" ? (
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", fontSize: "0.68rem" }}>
          Native tech/voltage hue · Bright = large |Δ| · Red ring (+), Blue ring (−)
        </Typography>
      ) : (
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, mt: 0.4 }}>
          <Typography variant="caption" sx={{ fontSize: "0.66rem", color: "info.main" }}>
            Decrease (−)
          </Typography>
          <Box
            sx={{
              flex: 1,
              height: 6,
              borderRadius: 3,
              background: "linear-gradient(90deg, #1976eb 0%, #828a96 50%, #ef3a2a 100%)",
            }}
          />
          <Typography variant="caption" sx={{ fontSize: "0.66rem", color: "error.main" }}>
            Increase (+)
          </Typography>
        </Box>
      )}
      <Box sx={{ display: "flex", alignItems: "center", gap: 1, mt: 0.6, flexWrap: "wrap" }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.4 }}>
          <Box sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: "#00e1af" }} />
          <Typography variant="caption" sx={{ fontSize: "0.66rem" }}>
            Added ({summary?.count_added ?? 0})
          </Typography>
        </Box>
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.4 }}>
          <Box sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: "#eb5f73" }} />
          <Typography variant="caption" sx={{ fontSize: "0.66rem" }}>
            Retired ({summary?.count_retired ?? 0})
          </Typography>
        </Box>
        {summary && (
          <Typography variant="caption" sx={{ fontSize: "0.66rem", color: "text.secondary" }}>
            Common: {summary.count_common ?? 0} · P95 |Δ|: {Number(summary.p95_abs_delta ?? 0).toFixed(1)}{" "}
            {summary.unit || ""}
          </Typography>
        )}
      </Box>
    </Paper>
  );
}

export default function CompareWorkspace({
  baseLayer = DEFAULT_BASEMAP_ID,
  initialViewState,
  initialConfig = null,
  popoutSpec = null,
  onConfigChange,
  onExit,
  onOpenEntityChart,
  onStartTileStyling = null,  // ({ tileId, tile, slot, camera, baseLayer }) => void
  externalStepRequest = null, // { index: number, seq: number } from docked/tray chart click
  onStepReport,               // (stepIndex: number) => void so docked/tray charts show playhead
  clockState = null,
  updateClockState = null,
}) {
  const theme = useTheme();
  const isPopout = Boolean(popoutSpec?.slot);
  const mapStyle = useMemo(() => basemapById(baseLayer).style, [baseLayer]);
  const surfaceSx = useMemo(() => panelSurfaceSx(theme), [theme]);

  const [catalogScenarios, setCatalogScenarios] = useState([]);
  const [catalogError, setCatalogError] = useState(null);
  const [stressWindowsMap, setStressWindowsMap] = useState({});

  const [slots, setSlots] = useState(() => {
    if (isPopout) {
      const list = [];
      if (popoutSpec.baseline) list.push(popoutSpec.baseline);
      if (
        popoutSpec.slot &&
        (!popoutSpec.baseline || popoutSpec.slot.slot_id !== popoutSpec.baseline.slot_id)
      ) {
        list.push(popoutSpec.slot);
      }
      return list;
    }
    return initialConfig?.slots?.length ? initialConfig.slots : [];
  });

  const [baselineSlotId, setBaselineSlotId] = useState(
    () =>
      (isPopout ? popoutSpec.baseline?.slot_id || popoutSpec.slot?.slot_id : initialConfig?.baselineSlotId) ||
      "slot-1",
  );
  const [targetSlotId, setTargetSlotId] = useState(
    () => (isPopout ? popoutSpec.slot?.slot_id : initialConfig?.targetSlotId) || "slot-2",
  );

  const [layoutMode, setLayoutMode] = useState(() => initialConfig?.layoutMode || "delta");
  const [alignment, setAlignment] = useState(
    () => (isPopout ? popoutSpec.alignment : initialConfig?.alignment) || "summary",
  );
  const [aggMode, setAggMode] = useState(
    () => (isPopout ? popoutSpec.aggMode : initialConfig?.aggMode) || "mean",
  );
  const [stepIndex, setStepIndex] = useState(
    () => (isPopout ? popoutSpec.stepIndex : initialConfig?.stepIndex) || 0,
  );
  const [playing, setPlaying] = useState(false);

  const [deltaFlavor, setDeltaFlavor] = useState(
    () => (isPopout ? popoutSpec.deltaFlavor : initialConfig?.deltaFlavor) || "alpha_emphasis",
  );
  const [alphaFloor, setAlphaFloor] = useState(
    () => (isPopout ? popoutSpec.alphaFloor : initialConfig?.alphaFloor) ?? 28,
  );
  const [showGenerators, setShowGenerators] = useState(
    () => (isPopout ? popoutSpec.showGenerators : initialConfig?.showGenerators) !== false,
  );
  const [showTransmission, setShowTransmission] = useState(
    () => (isPopout ? popoutSpec.showTransmission : initialConfig?.showTransmission) !== false,
  );
  const [genMetric, setGenMetric] = useState(
    () => (isPopout ? popoutSpec.genMetric : initialConfig?.genMetric) || "generation",
  );
  const [txMetric, setTxMetric] = useState(
    () => (isPopout ? popoutSpec.txMetric : initialConfig?.txMetric) || "loading_pct",
  );
  const [genRadiusMult, setGenRadiusMult] = useState(
    () => Number((isPopout ? popoutSpec.genRadiusMult : initialConfig?.genRadiusMult) ?? 1) || 1,
  );
  const [txWidthMult, setTxWidthMult] = useState(
    () => Number((isPopout ? popoutSpec.txWidthMult : initialConfig?.txWidthMult) ?? 1) || 1,
  );
  const popoutLayerStyles = isPopout ? popoutSpec?.layerStyles || null : null;
  const [paneModes, setPaneModes] = useState(() => initialConfig?.paneModes || {});
  const [gridPreset, setGridPreset] = useState(() => initialConfig?.gridPreset || "even");
  const [tileTree, setTileTree] = useState(() => initialConfig?.tileTree || null);
  const [tiles, setTiles] = useState(() =>
    Array.isArray(initialConfig?.tiles) && initialConfig.tiles.length > 0
      ? initialConfig.tiles.map((t, i) => normalizeTileConfig(t, t?.slot_id, i))
      : [],
  );
  const [tileConfigAnchor, setTileConfigAnchor] = useState(null); // { tileId, el }
  const [tileBounds, setTileBounds] = useState({}); // { tileId -> { w, s, e, n } }
  const [popoutRenderMode, setPopoutRenderMode] = useState(() => popoutSpec?.mode || "delta");
  const [swipeRightMode, setSwipeRightMode] = useState(() => initialConfig?.swipeRightMode || "raw_b");
  const [dividerPct, setDividerPct] = useState(() => initialConfig?.dividerPct ?? 50);

  const [scorecardOpen, setScorecardOpen] = useState(() => Boolean(initialConfig?.scorecardOpen));
  const [selectedEntity, setSelectedEntity] = useState(() => initialConfig?.selectedEntity || null);
  const [popoutEntityAnchor, setPopoutEntityAnchor] = useState("floating");
  // Per-layer results keyed by `${slotId}::${layerKind}::${metric}`: { fc, loading, error }
  const [layerResults, setLayerResults] = useState({});
  const baseGeoRef = useRef(new Map());        // geoKey -> base FeatureCollection (geometry loaded once)
  const frameCacheRef = useRef(new Map());     // frameKey -> valuesResp (0ms replay on loop/scrub)
  const [fitBoundsCmd, setFitBoundsCmd] = useState(null);
  const didAutoFitRef = useRef(false);
  const lastTotalStepsRef = useRef(0);
  const lastAlignedLabelRef = useRef(null);

  // Track slots popped out into separate browser windows: Map<slotId, { tabId, poppedAt }>
  const [poppedOutSlots, setPoppedOutSlots] = useState(() => new Map());

  // Shared synchronized camera across all panes + StateBus
  const [camera, setCamera] = useState(() => ({
    longitude: popoutSpec?.camera?.longitude ?? initialViewState?.longitude ?? -119.5,
    latitude: popoutSpec?.camera?.latitude ?? initialViewState?.latitude ?? 37.2,
    zoom: popoutSpec?.camera?.zoom ?? initialViewState?.zoom ?? 5.4,
    bearing: popoutSpec?.camera?.bearing ?? initialViewState?.bearing ?? 0,
    pitch: popoutSpec?.camera?.pitch ?? initialViewState?.pitch ?? 0,
  }));
  const remoteCamGuardRef = useRef(false);
  const remoteStepGuardRef = useRef(false);
  const swipeBoxRef = useRef(null);
  const initialEntityDispatchedRef = useRef(false);

  // Load bulk catalog scenarios on mount
  useEffect(() => {
    if (isPopout) return;
    let cancelled = false;
    apiFetch("/api/bulk/scenarios", { name: "listBulkScenarios" })
      .then((res) => {
        if (cancelled) return;
        const list = res?.scenarios || [];
        setCatalogScenarios(list);
        setSlots((prev) => {
          if (prev.length >= 1) return prev;
          const defaults = makeDefaultSlots(list);
          if (defaults.length >= 2) {
            setBaselineSlotId(defaults[0].slot_id);
            setTargetSlotId(defaults[1].slot_id);
          }
          return defaults;
        });
      })
      .catch((err) => {
        if (!cancelled) setCatalogError(err?.message || "Failed to load bulk catalog scenarios");
      });
    return () => {
      cancelled = true;
    };
  }, [isPopout]);

  // Fetch stress windows for each unique (project, scenario) in slots
  const uniqueScenarioPairs = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const s of slots) {
      if (!s.project || !s.scenario) continue;
      const k = `${s.project}::${s.scenario}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ key: k, project: s.project, scenario: s.scenario });
      }
    }
    return out;
  }, [slots]);

  useEffect(() => {
    let cancelled = false;
    for (const pair of uniqueScenarioPairs) {
      if (stressWindowsMap[pair.key]) continue;
      apiFetch(
        `/api/compare/windows/${encodeURIComponent(pair.project)}/${encodeURIComponent(pair.scenario)}`,
        { name: "detectStressWindows" },
      )
        .then((res) => {
          if (!cancelled) {
            setStressWindowsMap((prev) => ({ ...prev, [pair.key]: res }));
          }
        })
        .catch(() => {
          /* non-fatal */
        });
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uniqueScenarioPairs]);

  // Resolve active baseline & target slices
  const baselineSlot = useMemo(
    () => slots.find((s) => s.slot_id === baselineSlotId) || slots[0] || null,
    [slots, baselineSlotId],
  );
  const targetSlot = useMemo(() => {
    const explicit = slots.find((s) => s.slot_id === targetSlotId && s.slot_id !== baselineSlot?.slot_id);
    if (explicit) return explicit;
    return slots.find((s) => s.slot_id !== baselineSlot?.slot_id) || baselineSlot;
  }, [slots, targetSlotId, baselineSlot]);

  // Open entity chart inside GridSight's shared ChartFrame (tray / side dock / float / pop-out window)
  const handleEntityClick = useCallback(
    (entity) => {
      if (!entity?.entity_id) return;
      setSelectedEntity(entity);
      if (!isPopout && onOpenEntityChart) {
        onOpenEntityChart({
          entity,
          slots,
          baselineSlotId: baselineSlot?.slot_id || slots[0]?.slot_id || null,
          alignment,
        });
      }
    },
    [isPopout, onOpenEntityChart, slots, baselineSlot?.slot_id, alignment],
  );

  // If a Story chapter specifies `selectedEntity`, open it automatically via ChartFrame
  useEffect(() => {
    if (isPopout || !onOpenEntityChart || initialEntityDispatchedRef.current) return;
    if (initialConfig?.selectedEntity?.entity_id && slots.length > 0) {
      initialEntityDispatchedRef.current = true;
      onOpenEntityChart({
        entity: initialConfig.selectedEntity,
        slots,
        baselineSlotId: baselineSlot?.slot_id || slots[0]?.slot_id || null,
        alignment,
      });
    }
  }, [isPopout, onOpenEntityChart, initialConfig, slots, baselineSlot?.slot_id, alignment]);

  // Track popped-out map tabs via StateBus discovery so externalized panes leave the grid
  // immediately and automatically return when their popped-out window is closed.
  useEffect(() => {
    if (isPopout) return;
    const syncFromDiscovery = () => {
      const sid = bus.getSessionId();
      const now = Date.now();
      const liveBySlot = new Map();
      if (sid) {
        for (const t of bus.discovery.getTabs()) {
          if (t.sessionId !== sid || !t.url) continue;
          try {
            const u = new URL(t.url);
            const slotId = u.searchParams.get("compareSlotId");
            if (slotId) liveBySlot.set(slotId, t.tabId);
          } catch {
            /* ignore malformed url */
          }
        }
      }
      setPoppedOutSlots((prev) => {
        const next = new Map();
        for (const [slotId, tabId] of liveBySlot.entries()) {
          next.set(slotId, { tabId, poppedAt: prev.get(slotId)?.poppedAt || now });
        }
        // Keep freshly popped-out slots during a 7s grace window while the new tab boots
        for (const [slotId, info] of prev.entries()) {
          if (!next.has(slotId) && !info.tabId && now - info.poppedAt < 7000) {
            next.set(slotId, info);
          }
        }
        if (next.size === prev.size && [...next.keys()].every((k) => prev.get(k)?.tabId === next.get(k)?.tabId)) {
          return prev;
        }
        return next;
      });
    };
    syncFromDiscovery();
    const unsubDisc = bus.discovery.onChange(syncFromDiscovery);
    const unsubSync = bus.onSyncChange(syncFromDiscovery);
    return () => {
      unsubDisc();
      unsubSync();
    };
  }, [isPopout]);

  // Report serialized config upward for Story chapter persistence
  useEffect(() => {
    if (isPopout || !onConfigChange) return;
    onConfigChange(
      serializeCompareConfig({
        layoutMode,
        alignment,
        aggMode,
        stepIndex,
        deltaFlavor,
        alphaFloor,
        genMetric,
        txMetric,
        showGenerators,
        showTransmission,
        genRadiusMult,
        txWidthMult,
        baselineSlotId: baselineSlot?.slot_id || null,
        targetSlotId: targetSlot?.slot_id || null,
        paneModes,
        gridPreset,
        tileTree,
        tiles: tiles.length > 0 ? tiles : null,
        dividerPct,
        swipeRightMode,
        scorecardOpen,
        selectedEntity,
        slots,
      }),
    );
  }, [
    isPopout,
    onConfigChange,
    layoutMode,
    alignment,
    aggMode,
    stepIndex,
    deltaFlavor,
    alphaFloor,
    genMetric,
    txMetric,
    showGenerators,
    showTransmission,
    genRadiusMult,
    txWidthMult,
    baselineSlot?.slot_id,
    targetSlot?.slot_id,
    paneModes,
    gridPreset,
    tileTree,
    tiles,
    dividerPct,
    swipeRightMode,
    scorecardOpen,
    selectedEntity,
    slots,
  ]);

  // Effective tiles: either explicit user/LLM-configured `tiles` or default 1-per-slot tiles
  const effectiveTiles = useMemo(() => {
    if (tiles.length > 0) return tiles;
    return slots.map((s, idx) =>
      normalizeTileConfig(
        {
          tile_id: s.slot_id,
          slot_id: s.slot_id,
          renderMode:
            paneModes[s.slot_id] === "raw_b"
              ? "raw"
              : paneModes[s.slot_id] === "delta"
                ? "delta"
                : "auto",
          cameraLink: "linked",
        },
        s.slot_id,
        idx,
      ),
    );
  }, [tiles, slots, paneModes]);

  // Visible tiles in N-way grid exclude tiles currently popped out to external browser windows
  const visibleGridTiles = useMemo(() => {
    const remaining = effectiveTiles.filter((t) => !poppedOutSlots.has(t.tile_id));
    return remaining.length > 0 ? remaining : effectiveTiles;
  }, [effectiveTiles, poppedOutSlots]);

  const visibleGridIdsKey = visibleGridTiles.map((t) => t.tile_id).join("|");
  const effectiveTileTree = useMemo(
    () =>
      reconcileTileTree(
        tileTree,
        visibleGridTiles.map((t) => t.tile_id),
        gridPreset,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tileTree, visibleGridIdsKey, gridPreset],
  );

  const handleTileTreeChange = useCallback(
    (updater) => {
      const visibleIds = visibleGridTiles.map((t) => t.tile_id);
      setTileTree((prev) => {
        const base = reconcileTileTree(prev, visibleIds, gridPreset);
        return typeof updater === "function" ? updater(base) : updater;
      });
    },
    [visibleGridTiles, gridPreset],
  );

  const handleGridPresetChange = useCallback(
    (nextPreset) => {
      setGridPreset(nextPreset);
      setTileTree(
        buildTileTreePreset(
          visibleGridTiles.map((t) => t.tile_id),
          nextPreset,
        ),
      );
    },
    [visibleGridTiles],
  );

  const ensureExplicitTiles = useCallback(
    (updater) => {
      setTiles((prev) => {
        const base = prev.length > 0 ? prev : effectiveTiles;
        return updater(base);
      });
    },
    [effectiveTiles],
  );

  const handleUpdateTile = useCallback(
    (tileId, patch) => {
      ensureExplicitTiles((prev) =>
        prev.map((t) => (t.tile_id === tileId ? { ...t, ...patch } : t)),
      );
    },
    [ensureExplicitTiles],
  );

  const handleAddTile = useCallback(() => {
    const refSlot = targetSlot || baselineSlot || slots[0];
    if (!refSlot) return;
    const newId = `tile-${Date.now().toString(36)}`;
    const newTile = normalizeTileConfig({
      tile_id: newId,
      title: `Inset ${effectiveTiles.length + 1}`,
      slot_id: refSlot.slot_id,
      renderMode: "raw",
      cameraLink: "independent",
      camera: {
        ...camera,
        zoom: Math.min(12, (camera.zoom || 5.4) + 2.2),
      },
    });
    ensureExplicitTiles((prev) => [...prev, newTile]);
  }, [targetSlot, baselineSlot, slots, effectiveTiles.length, camera, ensureExplicitTiles]);

  const handleAddTileFromPerspective = useCallback(
    (persp) => {
      const vs = persp?.view_state || {};
      const proj = vs.scenario?.project;
      const scen = vs.scenario?.scenario;
      let targetSlotIdForTile = (targetSlot || baselineSlot || slots[0])?.slot_id || "slot-1";
      if (proj && scen) {
        const existing = slots.find((s) => s.project === proj && s.scenario === scen);
        if (existing) {
          targetSlotIdForTile = existing.slot_id;
        } else {
          const newSlotId = `slot-${Date.now().toString(36)}`;
          targetSlotIdForTile = newSlotId;
          setSlots((prev) => [
            ...prev,
            {
              slot_id: newSlotId,
              project: proj,
              scenario: scen,
              label: scen,
              window_preset: "full",
              start_ts: null,
              end_ts: null,
            },
          ]);
        }
      }
      const pCam = vs.view || vs.camera || null;
      const newTileId = `tile-${Date.now().toString(36)}`;
      const newTile = normalizeTileConfig({
        tile_id: newTileId,
        title: persp?.name || scen || `Tile ${effectiveTiles.length + 1}`,
        slot_id: targetSlotIdForTile,
        renderMode: "raw",
        cameraLink: pCam && Number.isFinite(pCam.longitude) ? "independent" : "linked",
        camera: pCam && Number.isFinite(pCam.longitude) ? pCam : null,
        baseLayer: vs.basemap || null,
        hiddenBasemapFeatures: Array.isArray(vs.hiddenBasemapFeatures)
          ? vs.hiddenBasemapFeatures
          : null,
        layerStyles:
          vs.layers?.localStyle && Object.keys(vs.layers.localStyle).length > 0
            ? vs.layers.localStyle
            : null,
        sourcePerspectiveId: persp?.id ?? null,
      });
      ensureExplicitTiles((prev) => [...prev, newTile]);
    },
    [targetSlot, baselineSlot, slots, effectiveTiles.length, ensureExplicitTiles],
  );

  // Live MCP routing: allow single-scenario MCP tools (set_basemap, pan_map,
  // set_layer_options, set_layer_visibility) to patch a specific tile in-place
  // via `tile_id` without unmounting or interrupting playback.
  useEffect(() => {
    if (isPopout) return;
    return bus.subscribe("mcp", (payload) => {
      if (payload?.type !== "patch-compare-tile" || !payload.tileId) return;
      const targetId = String(payload.tileId);
      ensureExplicitTiles((prev) =>
        prev.map((t) => {
          if (t.tile_id !== targetId) return t;
          let next = { ...t, ...(payload.patch || {}) };
          if (payload.layerStylePatch && typeof payload.layerStylePatch === "object") {
            const lk = String(payload.layerKey || "GeneratorLayer");
            const curStyles = { ...(t.layerStyles || {}) };
            curStyles[lk] = { ...(curStyles[lk] || {}), ...payload.layerStylePatch };
            next.layerStyles = curStyles;
          }
          return normalizeTileConfig(next, next.slot_id);
        }),
      );
    });
  }, [isPopout, ensureExplicitTiles]);

  const handleSplitTile = useCallback(
    (targetTileId, direction = "row") => {
      const src = effectiveTiles.find((t) => t.tile_id === targetTileId) || effectiveTiles[0];
      if (!src) return;
      const newId = `tile-${Date.now().toString(36)}`;
      const srcCam = src.camera || camera;
      const newTile = normalizeTileConfig({
        ...src,
        tile_id: newId,
        title: src.title ? `${src.title} (Zoom)` : `Inset ${effectiveTiles.length + 1}`,
        cameraLink: "independent",
        camera: {
          ...srcCam,
          zoom: Math.min(13, (srcCam.zoom || 5.4) + 2.0),
        },
      });
      ensureExplicitTiles((prev) => [...prev, newTile]);
      handleTileTreeChange((tree) => splitLeaf(tree, targetTileId, newId, direction));
    },
    [effectiveTiles, camera, ensureExplicitTiles, handleTileTreeChange],
  );

  const handleRemoveTile = useCallback(
    (tileId) => {
      ensureExplicitTiles((prev) => (prev.length <= 1 ? prev : prev.filter((t) => t.tile_id !== tileId)));
    },
    [ensureExplicitTiles],
  );

  const handleBoundsChange = useCallback((tileId, bounds) => {
    setTileBounds((prev) => {
      const old = prev[tileId];
      if (
        old &&
        Math.abs(old.w - bounds.w) < 1e-4 &&
        Math.abs(old.s - bounds.s) < 1e-4 &&
        Math.abs(old.e - bounds.e) < 1e-4 &&
        Math.abs(old.n - bounds.n) < 1e-4
      ) {
        return prev;
      }
      return { ...prev, [tileId]: bounds };
    });
  }, []);

  const layerKeyFor = (slotId, layerKind, metric) => `${slotId}::${layerKind}::${metric}`;

  const useNativeForRaw = alignment !== "summary";
  const effectiveAgg = alignment === "summary" ? aggMode : "timestamp";
  const effectiveStep = alignment === "summary" ? 0 : stepIndex;

  // Build unique ScenarioRenderPipeline specs for every slot that has (or can
  // immediately switch to) a Raw view. Spawning these once keeps the native
  // Arrow IPC TimeseriesBuffer + Web Worker precompute + WebGL2 stylesTex
  // warm across all tiles sharing the same scenario-window slice.
  const nativePipelineSpecs = useMemo(() => {
    const byKey = new Map();
    const addSlot = (slot, slotRole) => {
      if (!slot?.project || !slot?.scenario) return;
      const instanceKey = buildPipelineInstanceKey(slot);
      if (!instanceKey || byKey.has(instanceKey)) return;
      const { startTs, endTs } = resolveSlotWindowBounds(slot, stressWindowsMap);
      byKey.set(instanceKey, {
        instanceKey,
        project: slot.project,
        scenario: slot.scenario,
        windowStartTs: startTs,
        windowEndTs: endTs,
        slotRole,
      });
    };

    if (isPopout) {
      addSlot(popoutSpec?.slot, "target");
    } else if (layoutMode === "grid") {
      for (const tile of visibleGridTiles) {
        const s = slots.find((sl) => sl.slot_id === tile.slot_id) || baselineSlot;
        const isBase = s?.slot_id === baselineSlot?.slot_id;
        const isRawTile =
          tile.renderMode === "raw" || (tile.renderMode !== "delta" && isBase);
        if (isRawTile) addSlot(s, isBase ? "baseline" : "target");
      }
    } else if (layoutMode === "swipe") {
      addSlot(baselineSlot, "baseline");
      if (swipeRightMode !== "delta") addSlot(targetSlot, "target");
    }

    return Array.from(byKey.values());
  }, [
    isPopout,
    popoutSpec,
    layoutMode,
    visibleGridTiles,
    slots,
    baselineSlot,
    targetSlot,
    swipeRightMode,
    stressWindowsMap,
  ]);

  const { pipelines: nativePipelines, pipelineVersion } = useScenarioPipelines(nativePipelineSpecs);

  const getNativePipelineForSlot = useCallback(
    (slot) => {
      if (!useNativeForRaw || !slot) return null;
      const key = buildPipelineInstanceKey(slot);
      return key ? nativePipelines.get(key) || null : null;
    },
    [useNativeForRaw, nativePipelines],
  );

  // Deduplicated per-layer delta requests across panes that actually need
  // `/api/compare/delta` (Delta panes, plus Period Summary panes). Pure Raw
  // tiles in temporal mode animate directly off ScenarioRenderPipeline with
  // zero `/api/compare/delta` requests per frame!
  const activeLayerReqs = useMemo(() => {
    if (!baselineSlot?.project || !baselineSlot?.scenario) return [];
    const seen = new Set();
    const out = [];
    const addReq = (target, layerKind, metric) => {
      if (!target?.project || !target?.scenario) return;
      const key = layerKeyFor(target.slot_id, layerKind, metric);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ key, baseline: baselineSlot, target, layerKind, metric });
    };

    if (isPopout) {
      if (useNativeForRaw && popoutRenderMode !== "delta") return out;
      const t = popoutSpec.slot;
      if (showGenerators) addReq(t, "generators", genMetric);
      if (showTransmission) addReq(t, "transmission", txMetric);
      return out;
    }

    if (layoutMode === "grid") {
      for (const tile of visibleGridTiles) {
        const s = slots.find((sl) => sl.slot_id === tile.slot_id) || baselineSlot;
        const isBase = s?.slot_id === baselineSlot?.slot_id;
        const resolvedMode =
          tile.renderMode === "raw"
            ? isBase
              ? "raw_a"
              : "raw_b"
            : tile.renderMode === "delta"
              ? "delta"
              : isBase
                ? "raw_a"
                : "delta";
        // Raw tiles in temporal mode are rendered directly by ScenarioRenderPipeline
        if (useNativeForRaw && resolvedMode !== "delta") continue;
        const gM = tile.genMetric || genMetric;
        const tM = tile.txMetric || txMetric;
        const wG = tile.showGenerators === null ? showGenerators : tile.showGenerators;
        const wT = tile.showTransmission === null ? showTransmission : tile.showTransmission;
        if (wG) addReq(s, "generators", gM);
        if (wT) addReq(s, "transmission", tM);
      }
      return out;
    }

    if (layoutMode === "swipe" && useNativeForRaw && swipeRightMode !== "delta") {
      return out;
    }

    if (showGenerators) addReq(targetSlot, "generators", genMetric);
    if (showTransmission) addReq(targetSlot, "transmission", txMetric);
    return out;
  }, [
    isPopout,
    popoutSpec,
    popoutRenderMode,
    useNativeForRaw,
    layoutMode,
    swipeRightMode,
    visibleGridTiles,
    slots,
    baselineSlot,
    targetSlot,
    genMetric,
    txMetric,
    showGenerators,
    showTransmission,
  ]);

  const prefetchInflightRef = useRef(new Set());
  const fetchSignature = JSON.stringify({
    activeLayerReqs,
    alignment,
    effectiveAgg,
    effectiveStep,
  });

  // Fetch Delta / Period-Summary data keeping `baseFc` reference-stable so
  // CompareMapPane's WeakMap geometry cache & deck.gl GPU transitions never
  // re-tessellate GeoJSON across animation ticks.
  useEffect(() => {
    if (!activeLayerReqs.length) return;
    const controller = new AbortController();

    for (const req of activeLayerReqs) {
      const geoKey = `${req.baseline.project}:${req.baseline.scenario}::${req.target.project}:${req.target.scenario}::${req.layerKind}`;
      const baseFc = baseGeoRef.current.get(geoKey) || null;
      const frameKey = `${req.baseline.slot_id}:${req.baseline.window_preset}::${req.target.slot_id}:${req.target.window_preset}::${req.layerKind}::${req.metric}::${alignment}::${effectiveAgg}::${effectiveStep}`;

      // Fast path: 0ms replay from client frame cache when looping or scrubbing back
      const cachedValues = baseFc ? frameCacheRef.current.get(frameKey) : null;
      if (cachedValues) {
        setLayerResults((prev) => ({
          ...prev,
          [req.key]: {
            baseFc,
            valuesMap: cachedValues.values || null,
            summary: cachedValues.summary || baseFc.summary || null,
            version: (prev[req.key]?.version || 0) + 1,
            loading: false,
            error: null,
          },
        }));
        continue;
      }

      setLayerResults((prev) => ({
        ...prev,
        [req.key]: { ...(prev[req.key] || {}), loading: true, error: null },
      }));

      const includeGeometry = !baseFc;
      apiFetch("/api/compare/delta", {
        method: "POST",
        name: req.layerKind === "transmission" ? "compareDeltaTx" : "compareDeltaGen",
        signal: controller.signal,
        body: {
          baseline: req.baseline,
          target: req.target,
          layer_kind: req.layerKind,
          metric: req.metric,
          alignment,
          agg_mode: effectiveAgg,
          step_index: effectiveStep,
          include_geometry: includeGeometry,
        },
      })
        .then((resp) => {
          if (controller.signal.aborted) return;
          if (resp?.values_only && baseFc) {
            if (frameCacheRef.current.size >= 240) {
              const firstKey = frameCacheRef.current.keys().next().value;
              frameCacheRef.current.delete(firstKey);
            }
            frameCacheRef.current.set(frameKey, resp);
            setLayerResults((prev) => ({
              ...prev,
              [req.key]: {
                baseFc,
                valuesMap: resp.values || null,
                summary: resp.summary || baseFc.summary || null,
                version: (prev[req.key]?.version || 0) + 1,
                loading: false,
                error: null,
              },
            }));
          } else {
            baseGeoRef.current.set(geoKey, resp);
            setLayerResults((prev) => ({
              ...prev,
              [req.key]: {
                baseFc: resp,
                valuesMap: null,
                summary: resp?.summary || null,
                version: (prev[req.key]?.version || 0) + 1,
                loading: false,
                error: null,
              },
            }));

            if (!didAutoFitRef.current && resp?.features?.length) {
              const b = computeGeoBounds(resp);
              if (b) {
                didAutoFitRef.current = true;
                setFitBoundsCmd({ bounds: b, seq: Date.now() });
              }
            }
          }
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setLayerResults((prev) => ({
            ...prev,
            [req.key]: {
              ...(prev[req.key] || {}),
              loading: false,
              error: err?.message || "Delta fetch failed",
            },
          }));
        });
    }

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchSignature]);

  // Helper to read combined layer data for Delta / Summary panes
  const getPaneData = (slotId, gMetric, tMetric, wantGen, wantTx) => {
    const gEntry = wantGen ? layerResults[layerKeyFor(slotId, "generators", gMetric)] : null;
    const tEntry = wantTx ? layerResults[layerKeyFor(slotId, "transmission", tMetric)] : null;
    const genFc = gEntry?.baseFc || null;
    const txFc = tEntry?.baseFc || null;
    const isLoading = Boolean((wantGen && gEntry?.loading) || (wantTx && tEntry?.loading));
    const hasData = Boolean(genFc || txFc);
    return {
      genFc,
      genValues: gEntry?.valuesMap || null,
      genVersion: gEntry?.version || 0,
      genSummary: gEntry?.summary || genFc?.summary || null,
      txFc,
      txValues: tEntry?.valuesMap || null,
      txVersion: tEntry?.version || 0,
      txSummary: tEntry?.summary || txFc?.summary || null,
      // Only show spinner when pane has no rendered frame yet; keeps animation crisp
      loading: isLoading && !hasData,
      fetching: isLoading,
    };
  };

  const primarySlotForSummary = isPopout ? popoutSpec?.slot : targetSlot || baselineSlot;
  const primaryResult = primarySlotForSummary
    ? getPaneData(primarySlotForSummary.slot_id, genMetric, txMetric, showGenerators, showTransmission)
    : null;
  const primarySummary =
    primaryResult?.genSummary ||
    primaryResult?.txSummary ||
    Object.values(layerResults).find((r) => r?.summary)?.summary ||
    null;

  // Pick a temporal native pipeline (if any) to supply totalSteps/label/bounds
  // when all visible tiles are Raw (zero `/api/compare/delta` calls running).
  const firstTemporalPipeline = useMemo(() => {
    let fallback = null;
    for (const pipe of nativePipelines.values()) {
      if (pipe.hasTimeseries && pipe.totalSteps > 0) return pipe;
      if (!fallback && pipe.ready) fallback = pipe;
    }
    return fallback;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativePipelines, pipelineVersion]);

  // Auto-fit bounds from native pipeline if no delta geometry arrived first
  useEffect(() => {
    if (didAutoFitRef.current) return;
    for (const pipe of nativePipelines.values()) {
      if (pipe.bounds) {
        didAutoFitRef.current = true;
        setFitBoundsCmd({ bounds: pipe.bounds, seq: Date.now() });
        break;
      }
    }
  }, [nativePipelines, pipelineVersion]);

  const anyLayerLoading = activeLayerReqs.some((r) => layerResults[r.key]?.loading);
  const resolvedDeltaSteps = primarySummary?.total_steps || 0;
  const resolvedPipelineSteps = firstTemporalPipeline?.totalSteps || 0;
  if (resolvedDeltaSteps > 0) {
    lastTotalStepsRef.current = resolvedDeltaSteps;
  } else if (resolvedPipelineSteps > 0) {
    lastTotalStepsRef.current = resolvedPipelineSteps;
  }
  if (primarySummary?.aligned_label) {
    lastAlignedLabelRef.current = primarySummary.aligned_label;
  } else if (firstTemporalPipeline?.currentTimestampLabel) {
    lastAlignedLabelRef.current = String(firstTemporalPipeline.currentTimestampLabel).slice(0, 16);
  }
  const totalSteps =
    alignment === "summary"
      ? 0
      : resolvedDeltaSteps || resolvedPipelineSteps || lastTotalStepsRef.current || 168;
  const alignedLabel =
    primarySummary?.aligned_label ||
    (firstTemporalPipeline?.currentTimestampLabel
      ? String(firstTemporalPipeline.currentTimestampLabel).slice(0, 16)
      : null) ||
    lastAlignedLabelRef.current ||
    null;

  // Drive all active native ScenarioRenderPipelines in lockstep with stepIndex
  // (0ms local Arrow IPC buffer read -> Web Worker -> WebGL2 stylesTex uniform).
  useEffect(() => {
    if (!useNativeForRaw) return;
    for (const spec of nativePipelineSpecs) {
      const pipe = nativePipelines.get(spec.instanceKey);
      if (!pipe) continue;
      const targetIsoTs =
        spec.slotRole === "baseline"
          ? primarySummary?.ts_a || null
          : spec.slotRole === "target"
            ? primarySummary?.ts_b || null
            : null;
      pipe.seekToStep(effectiveStep, {
        targetIsoTs,
        windowStartTs: spec.windowStartTs,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    useNativeForRaw,
    effectiveStep,
    nativePipelineSpecs,
    nativePipelines,
    primarySummary?.ts_a,
    primarySummary?.ts_b,
  ]);

  // Look-ahead prefetch next 2 frames for any active Delta panes during playback
  // so frame transitions hit 0ms cache and stay locked to STEP_INTERVAL_MS.
  useEffect(() => {
    if (!playing || alignment === "summary" || totalSteps <= 1 || !activeLayerReqs.length || anyLayerLoading) {
      return;
    }
    for (const offset of [1, 2]) {
      const nextStep = (effectiveStep + offset) % totalSteps;
      for (const req of activeLayerReqs) {
        const geoKey = `${req.baseline.project}:${req.baseline.scenario}::${req.target.project}:${req.target.scenario}::${req.layerKind}`;
        if (!baseGeoRef.current.has(geoKey)) continue;
        const frameKey = `${req.baseline.slot_id}:${req.baseline.window_preset}::${req.target.slot_id}:${req.target.window_preset}::${req.layerKind}::${req.metric}::${alignment}::${effectiveAgg}::${nextStep}`;
        if (frameCacheRef.current.has(frameKey) || prefetchInflightRef.current.has(frameKey)) {
          continue;
        }
        prefetchInflightRef.current.add(frameKey);
        apiFetch("/api/compare/delta", {
          method: "POST",
          name: "compareDeltaPrefetch",
          body: {
            baseline: req.baseline,
            target: req.target,
            layer_kind: req.layerKind,
            metric: req.metric,
            alignment,
            agg_mode: effectiveAgg,
            step_index: nextStep,
            include_geometry: false,
          },
        })
          .then((resp) => {
            if (resp?.values_only) {
              if (frameCacheRef.current.size >= 240) {
                const firstKey = frameCacheRef.current.keys().next().value;
                frameCacheRef.current.delete(firstKey);
              }
              frameCacheRef.current.set(frameKey, resp);
            }
          })
          .catch(() => {
            /* best-effort prefetch */
          })
          .finally(() => {
            prefetchInflightRef.current.delete(frameKey);
          });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, alignment, totalSteps, effectiveStep, anyLayerLoading, fetchSignature]);

  // Report current step upward so docked/tray CompareEntityChart shows live playhead
  useEffect(() => {
    onStepReport?.(alignment === "summary" ? null : stepIndex);
  }, [alignment, stepIndex, onStepReport]);

  // Respond to clicks on a docked/tray CompareEntityChart to scrub timeline immediately
  useEffect(() => {
    if (!externalStepRequest || !Number.isFinite(externalStepRequest.index)) return;
    if (alignment === "summary") setAlignment("sun_sat_window");
    setPlaying(false);
    setStepIndex(externalStepRequest.index);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalStepRequest?.seq]);

  // Follow main App clockState.index if user scrubs the Animation/Timeline panel
  const prevAppClockIdxRef = useRef(clockState?.index);
  useEffect(() => {
    if (isPopout || !clockState || !Number.isFinite(clockState.index)) return;
    if (prevAppClockIdxRef.current === clockState.index) return;
    prevAppClockIdxRef.current = clockState.index;
    if (alignment !== "summary") {
      setStepIndex(clockState.index);
    }
  }, [isPopout, clockState?.index, alignment]);

  // Steady frame-chained playback: when pure native ScenarioRenderPipelines are
  // driving all tiles, `anyLayerLoading` is false and frames tick cleanly every
  // STEP_INTERVAL_MS matching GPU shader cross-step easing (`transitionDuration`).
  useEffect(() => {
    if (!playing || alignment === "summary" || totalSteps <= 1 || anyLayerLoading) return;
    const timer = setTimeout(() => {
      setStepIndex((prev) => (prev + 1) % totalSteps);
    }, STEP_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [playing, alignment, totalSteps, anyLayerLoading, stepIndex]);

  const animTransitionMs = playing && alignment !== "summary" ? STEP_INTERVAL_MS : 0;
  const isAnimatingNow = playing && alignment !== "summary";

  // Cross-tab StateBus sync for viewport (pop-out monitors)
  useEffect(() => {
    return bus.subscribe("viewport", (payload) => {
      if (!payload || !Number.isFinite(payload.latitude) || !Number.isFinite(payload.longitude)) return;
      remoteCamGuardRef.current = true;
      setCamera((prev) => ({
        ...prev,
        longitude: payload.longitude,
        latitude: payload.latitude,
        zoom: payload.zoom ?? prev.zoom,
        bearing: payload.bearing ?? 0,
        pitch: payload.pitch ?? 0,
      }));
      setTimeout(() => {
        remoteCamGuardRef.current = false;
      }, 60);
    });
  }, []);

  // Cross-tab StateBus sync for relative clock step (supports both compareStepIndex and useClockEngine startIndex)
  useEffect(() => {
    return bus.subscribe("clock", (payload) => {
      const idx = payload?.compareStepIndex ?? payload?.startIndex ?? payload?.index;
      if (!Number.isFinite(idx)) return;
      remoteStepGuardRef.current = true;
      if (alignment === "summary" && payload?.compareStepIndex != null) {
        setAlignment("sun_sat_window");
      }
      setStepIndex(idx);
      setTimeout(() => {
        remoteStepGuardRef.current = false;
      }, 60);
    });
  }, [alignment]);

  useEffect(() => {
    if (remoteStepGuardRef.current || alignment === "summary") return;
    bus.publish("clock", { compareStepIndex: stepIndex, startIndex: stepIndex, index: stepIndex });
    if (updateClockState && clockState && clockState.index !== stepIndex) {
      prevAppClockIdxRef.current = stepIndex;
      updateClockState((prev) => (prev.index === stepIndex ? prev : { ...prev, index: stepIndex }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stepIndex, alignment]);

  const handleCameraChange = useCallback((nextView) => {
    if (!nextView) return;
    setCamera({
      longitude: nextView.longitude,
      latitude: nextView.latitude,
      zoom: nextView.zoom,
      bearing: nextView.bearing ?? 0,
      pitch: nextView.pitch ?? 0,
    });
  }, []);

  const handleCameraEnd = useCallback((nextView) => {
    if (!nextView || remoteCamGuardRef.current) return;
    bus.publish("viewport", {
      longitude: nextView.longitude,
      latitude: nextView.latitude,
      zoom: nextView.zoom,
      bearing: nextView.bearing ?? 0,
      pitch: nextView.pitch ?? 0,
    });
  }, []);

  const handleFitBounds = useCallback(() => {
    let b = computeGeoBounds(primaryResult?.genFc, primaryResult?.txFc);
    if (!b) {
      for (const pipe of nativePipelines.values()) {
        if (pipe.bounds) {
          b = pipe.bounds;
          break;
        }
      }
    }
    if (b) setFitBoundsCmd({ bounds: b, seq: Date.now() });
  }, [primaryResult, nativePipelines]);

  // Slot CRUD handlers
  const handleUpdateSlot = useCallback((slotId, patch) => {
    setSlots((prev) => prev.map((s) => (s.slot_id === slotId ? { ...s, ...patch } : s)));
  }, []);

  const handleAddSlot = useCallback(() => {
    setSlots((prev) => {
      if (prev.length >= 6) return prev;
      const nextNum = prev.length + 1;
      const ref = catalogScenarios[nextNum - 1] || prev[prev.length - 1] || catalogScenarios[0];
      if (!ref) return prev;
      return [
        ...prev,
        {
          slot_id: `slot-${Date.now().toString(36)}`,
          project: ref.project,
          scenario: ref.scenario,
          label: ref.scenario_display_name || ref.scenario,
          window_preset: "full",
          start_ts: null,
          end_ts: null,
        },
      ];
    });
  }, [catalogScenarios]);

  const handleRemoveSlot = useCallback(
    (slotId) => {
      setSlots((prev) => {
        if (prev.length <= 2) return prev;
        const next = prev.filter((s) => s.slot_id !== slotId);
        if (baselineSlotId === slotId && next[0]) setBaselineSlotId(next[0].slot_id);
        if (targetSlotId === slotId && next[1]) setTargetSlotId(next[1].slot_id);
        return next;
      });
    },
    [baselineSlotId, targetSlotId],
  );

  // Curtain divider drag pointer handlers
  const startSwipeDrag = (e) => {
    e.preventDefault();
    const box = swipeBoxRef.current;
    if (!box) return;
    const onMove = (ev) => {
      const rect = box.getBoundingClientRect();
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      setDividerPct(Math.max(5, Math.min(95, pct)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // Pop-Out single tile to a separate monitor tab and immediately move it out of the local grid
  const handlePopOutPane = (tile, slot, mode) => {
    const effGenM = tile.genMetric || genMetric;
    const effTxM = tile.txMetric || txMetric;
    const effShowG = tile.showGenerators === null ? showGenerators : tile.showGenerators;
    const effShowT = tile.showTransmission === null ? showTransmission : tile.showTransmission;
    const effFlavor = tile.deltaFlavor || deltaFlavor;
    const encoded = encodeCompareSlotParam({
      tileId: tile.tile_id,
      title: tile.title || slot.label,
      slot,
      baseline: baselineSlot,
      mode,
      alignment,
      aggMode,
      stepIndex,
      deltaFlavor: effFlavor,
      alphaFloor,
      genMetric: effGenM,
      txMetric: effTxM,
      showGenerators: effShowG,
      showTransmission: effShowT,
      genRadiusMult: tile.genRadiusMult ?? genRadiusMult,
      txWidthMult: tile.txWidthMult ?? txWidthMult,
      layerStyles: tile.layerStyles || null,
      hiddenBasemapFeatures: tile.hiddenBasemapFeatures || null,
      baseLayer: tile.baseLayer || baseLayer,
      camera: tile.cameraLink === "independent" && tile.camera ? tile.camera : camera,
    });
    setPoppedOutSlots((prev) => {
      const next = new Map(prev);
      next.set(tile.tile_id, { tabId: null, poppedAt: Date.now() });
      return next;
    });
    openSyncedTab({
      sync: {
        viewport: tile.cameraLink !== "independent",
        clock: true,
        scenario: false,
        layers: false,
      },
      extraParams: { compareSlot: encoded, compareSlotId: tile.tile_id },
    });
  };

  const handleRecallPopout = useCallback((slotId) => {
    setPoppedOutSlots((prev) => {
      const info = prev.get(slotId);
      if (info?.tabId) {
        try {
          bus.discovery.flashTab(info.tabId);
        } catch {
          /* ignore */
        }
      }
      const next = new Map(prev);
      next.delete(slotId);
      return next;
    });
  }, []);

  // Dedicated Pop-Out Synced Pane View (?compareSlot=...)
  if (isPopout) {
    const pairRes = primaryResult || {};
    const popNativePipe =
      popoutRenderMode !== "delta" ? getNativePipelineForSlot(popoutSpec.slot) : null;
    const popStyle = popoutSpec.baseLayer ? basemapById(popoutSpec.baseLayer).style : mapStyle;
    return (
      <Box sx={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column", bgcolor: "background.default" }}>
        <Paper
          square
          elevation={2}
          sx={{
            px: 1.5,
            py: 0.75,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 1,
            borderBottom: "1px solid",
            borderColor: "divider",
          }}
        >
          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            <SyncIcon fontSize="small" color="primary" />
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
              {popoutSpec.title || popoutSpec.slot.label || popoutSpec.slot.scenario}
            </Typography>
            <Chip size="small" label={popoutSpec.slot.window_preset || "full"} variant="outlined" />
            {alignedLabel && <Chip size="small" label={alignedLabel} color="info" variant="outlined" />}
          </Box>
          <ToggleButtonGroup
            size="small"
            exclusive
            value={popoutRenderMode}
            onChange={(_, v) => v && setPopoutRenderMode(v)}
            sx={{ "& .MuiToggleButton-root": { py: 0.25, px: 1, fontSize: "0.72rem", textTransform: "none" } }}
          >
            <ToggleButton value="raw_b">Raw</ToggleButton>
            <ToggleButton value="delta">Δ vs Baseline</ToggleButton>
          </ToggleButtonGroup>
        </Paper>
        <Box sx={{ flex: 1, position: "relative" }}>
          <CompareMapPane
            paneId="popout"
            mapStyle={popStyle}
            camera={camera}
            onCameraChange={handleCameraChange}
            onCameraEnd={handleCameraEnd}
            nativePipeline={popNativePipe}
            nativeVersion={popNativePipe ? pipelineVersion + popNativePipe.tsVersion : 0}
            isAnimating={isAnimatingNow}
            transitionDuration={animTransitionMs}
            genRadiusMult={genRadiusMult}
            txWidthMult={txWidthMult}
            layerStyles={popoutLayerStyles}
            hiddenBasemapFeatures={popoutSpec?.hiddenBasemapFeatures || null}
            genFc={pairRes.genFc}
            genValues={pairRes.genValues}
            genVersion={pairRes.genVersion}
            genMetric={genMetric}
            genUnit={pairRes.genSummary?.unit}
            txFc={pairRes.txFc}
            txValues={pairRes.txValues}
            txVersion={pairRes.txVersion}
            txMetric={txMetric}
            txUnit={pairRes.txSummary?.unit}
            renderMode={popoutRenderMode}
            deltaFlavor={deltaFlavor}
            alphaFloor={alphaFloor}
            showGenerators={showGenerators}
            showTransmission={showTransmission}
            loading={popNativePipe ? popNativePipe.loading && !popNativePipe.ready : pairRes.loading}
            fitBoundsCmd={fitBoundsCmd}
            onEntityClick={setSelectedEntity}
          />
          {popoutRenderMode === "delta" && (
            <CompareLegendCard
              summary={pairRes.genSummary || pairRes.txSummary}
              deltaFlavor={deltaFlavor}
            />
          )}
          {selectedEntity && (
            <ChartFrame
              frameKey={`popout-compare-${selectedEntity.entity_id}`}
              title={selectedEntity.properties?.name || selectedEntity.entity_id}
              anchorMode={popoutEntityAnchor}
              onAnchorModeChange={setPopoutEntityAnchor}
              onClose={() => setSelectedEntity(null)}
              onTransfer={(targetTabId, mode) => {
                bus.publish(
                  "charts",
                  {
                    type: "chart:open-frame",
                    kind: "compare-entity",
                    anchorMode: "tray",
                    compare: {
                      entity: selectedEntity,
                      slots,
                      baselineSlotId: baselineSlot?.slot_id || null,
                      alignment,
                    },
                  },
                  "transfer",
                  { targetTabId },
                );
                if (mode === "move") setSelectedEntity(null);
              }}
              initialFloatPosition={{ x: 40, y: 80 }}
              initialFloatSize={{ w: 680, h: 360 }}
            >
              <CompareEntityChart
                entity={selectedEntity}
                slots={slots}
                baselineSlotId={baselineSlot?.slot_id}
                alignment={alignment}
                stepIndex={alignment === "summary" ? null : stepIndex}
                onScrubStep={(idx) => {
                  if (alignment === "summary") setAlignment("sun_sat_window");
                  setStepIndex(idx);
                }}
              />
            </ChartFrame>
          )}
        </Box>
      </Box>
    );
  }

  return (
    <Box
      sx={{
        position: "fixed",
        inset: 0,
        // Sit below ChartTray (1300) and ChartFrame/ChartDock (1400) so StoryPlaybackPanel
        // and docked/tray/floating CompareEntityChart frames render cleanly on top.
        zIndex: 1250,
        display: "flex",
        flexDirection: "column",
        bgcolor: "background.default",
      }}
    >
      <CompareTopBar
        onExit={onExit}
        catalogScenarios={catalogScenarios}
        stressWindowsMap={stressWindowsMap}
        slots={slots}
        baselineSlotId={baselineSlot?.slot_id}
        targetSlotId={targetSlot?.slot_id}
        onSelectBaseline={setBaselineSlotId}
        onSelectTarget={setTargetSlotId}
        onUpdateSlot={handleUpdateSlot}
        onAddSlot={handleAddSlot}
        onRemoveSlot={handleRemoveSlot}
        layoutMode={layoutMode}
        onLayoutModeChange={setLayoutMode}
        gridPreset={gridPreset}
        onGridPresetChange={handleGridPresetChange}
        onAddTile={handleAddTile}
        onAddTileFromPerspective={handleAddTileFromPerspective}
        tileCount={effectiveTiles.length}
        alignment={alignment}
        onAlignmentChange={(next) => {
          setAlignment(next);
          setPlaying(false);
          setStepIndex(0);
        }}
        aggMode={aggMode}
        onAggModeChange={setAggMode}
        stepIndex={stepIndex}
        totalSteps={totalSteps}
        alignedLabel={alignedLabel}
        playing={playing}
        onStepIndexChange={setStepIndex}
        onTogglePlaying={() => setPlaying((p) => !p)}
        deltaFlavor={deltaFlavor}
        onDeltaFlavorChange={setDeltaFlavor}
        alphaFloor={alphaFloor}
        onAlphaFloorChange={setAlphaFloor}
        showGenerators={showGenerators}
        onToggleGenerators={() => setShowGenerators((v) => !v)}
        genMetric={genMetric}
        onGenMetricChange={setGenMetric}
        showTransmission={showTransmission}
        onToggleTransmission={() => setShowTransmission((v) => !v)}
        txMetric={txMetric}
        onTxMetricChange={setTxMetric}
        genRadiusMult={genRadiusMult}
        onGenRadiusMultChange={setGenRadiusMult}
        txWidthMult={txWidthMult}
        onTxWidthMultChange={setTxWidthMult}
        scorecardOpen={scorecardOpen}
        onToggleScorecard={() => setScorecardOpen((v) => !v)}
        onFitBounds={handleFitBounds}
        poppedOutSlots={poppedOutSlots}
        onRecallPopout={handleRecallPopout}
      />

      {catalogError && (
        <Alert severity="error" sx={{ borderRadius: 0 }}>
          {catalogError}
        </Alert>
      )}

      <Box sx={{ flex: 1, position: "relative", minHeight: 0, overflow: "hidden" }}>
        {/* MODE 1: Single Delta (B - A) */}
        {layoutMode === "delta" && (
          <Box sx={{ width: "100%", height: "100%", position: "relative" }}>
            <CompareMapPane
              paneId="single-delta"
              mapStyle={mapStyle}
              camera={camera}
              onCameraChange={handleCameraChange}
              onCameraEnd={handleCameraEnd}
              isAnimating={isAnimatingNow}
              transitionDuration={animTransitionMs}
              genRadiusMult={genRadiusMult}
              txWidthMult={txWidthMult}
              genFc={primaryResult?.genFc}
              genValues={primaryResult?.genValues}
              genVersion={primaryResult?.genVersion}
              genMetric={genMetric}
              genUnit={primaryResult?.genSummary?.unit}
              txFc={primaryResult?.txFc}
              txValues={primaryResult?.txValues}
              txVersion={primaryResult?.txVersion}
              txMetric={txMetric}
              txUnit={primaryResult?.txSummary?.unit}
              renderMode="delta"
              deltaFlavor={deltaFlavor}
              alphaFloor={alphaFloor}
              showGenerators={showGenerators}
              showTransmission={showTransmission}
              loading={primaryResult?.loading}
              fitBoundsCmd={fitBoundsCmd}
              onEntityClick={handleEntityClick}
              headerSlot={
                baselineSlot && targetSlot ? (
                  <Paper
                    elevation={3}
                    sx={{
                      px: 1.25,
                      py: 0.5,
                      display: "flex",
                      alignItems: "center",
                      gap: 1,
                      ...surfaceSx,
                    }}
                  >
                    <Typography variant="caption" sx={{ fontWeight: 700 }}>
                      Δ = {targetSlot.label} − {baselineSlot.label}
                    </Typography>
                    {primarySummary?.ts_a && primarySummary?.ts_b && (
                      <Typography variant="caption" sx={{ color: "text.secondary", fontSize: "0.68rem" }}>
                        A: {String(primarySummary.ts_a).slice(0, 16)} · B: {String(primarySummary.ts_b).slice(0, 16)}
                      </Typography>
                    )}
                  </Paper>
                ) : null
              }
            />
            <CompareLegendCard summary={primarySummary} deltaFlavor={deltaFlavor} />
          </Box>
        )}

        {/* MODE 2: Curtain Swipe (A | B) */}
        {layoutMode === "swipe" && (() => {
          const swipePipeA = getNativePipelineForSlot(baselineSlot);
          const swipePipeB =
            swipeRightMode !== "delta" ? getNativePipelineForSlot(targetSlot) : null;
          return (
          <Box ref={swipeBoxRef} sx={{ width: "100%", height: "100%", position: "relative" }}>
            <Box
              sx={{
                position: "absolute",
                inset: 0,
                clipPath: `inset(0 ${100 - dividerPct}% 0 0)`,
              }}
            >
              <CompareMapPane
                paneId="swipe-a"
                mapStyle={mapStyle}
                camera={camera}
                onCameraChange={handleCameraChange}
                onCameraEnd={handleCameraEnd}
                nativePipeline={swipePipeA}
                nativeVersion={swipePipeA ? pipelineVersion + swipePipeA.tsVersion : 0}
                isAnimating={isAnimatingNow}
                transitionDuration={animTransitionMs}
                genRadiusMult={genRadiusMult}
                txWidthMult={txWidthMult}
                genFc={primaryResult?.genFc}
                genValues={primaryResult?.genValues}
                genVersion={primaryResult?.genVersion}
                genMetric={genMetric}
                genUnit={primaryResult?.genSummary?.unit}
                txFc={primaryResult?.txFc}
                txValues={primaryResult?.txValues}
                txVersion={primaryResult?.txVersion}
                txMetric={txMetric}
                txUnit={primaryResult?.txSummary?.unit}
                renderMode="raw_a"
                deltaFlavor={deltaFlavor}
                alphaFloor={alphaFloor}
                showGenerators={showGenerators}
                showTransmission={showTransmission}
                loading={swipePipeA ? swipePipeA.loading && !swipePipeA.ready : primaryResult?.loading}
                fitBoundsCmd={fitBoundsCmd}
                onEntityClick={handleEntityClick}
              />
            </Box>

            <Box
              sx={{
                position: "absolute",
                inset: 0,
                clipPath: `inset(0 0 0 ${dividerPct}%)`,
              }}
            >
              <CompareMapPane
                paneId="swipe-b"
                mapStyle={mapStyle}
                camera={camera}
                onCameraChange={handleCameraChange}
                onCameraEnd={handleCameraEnd}
                nativePipeline={swipePipeB}
                nativeVersion={swipePipeB ? pipelineVersion + swipePipeB.tsVersion : 0}
                isAnimating={isAnimatingNow}
                transitionDuration={animTransitionMs}
                genRadiusMult={genRadiusMult}
                txWidthMult={txWidthMult}
                genFc={primaryResult?.genFc}
                genValues={primaryResult?.genValues}
                genVersion={primaryResult?.genVersion}
                genMetric={genMetric}
                genUnit={primaryResult?.genSummary?.unit}
                txFc={primaryResult?.txFc}
                txValues={primaryResult?.txValues}
                txVersion={primaryResult?.txVersion}
                txMetric={txMetric}
                txUnit={primaryResult?.txSummary?.unit}
                renderMode={swipeRightMode}
                deltaFlavor={deltaFlavor}
                alphaFloor={alphaFloor}
                showGenerators={showGenerators}
                showTransmission={showTransmission}
                loading={swipePipeB ? swipePipeB.loading && !swipePipeB.ready : primaryResult?.loading}
                onEntityClick={handleEntityClick}
              />
            </Box>

            <Paper
              elevation={4}
              sx={{
                position: "absolute",
                top: 10,
                left: 12,
                zIndex: 18,
                px: 1.25,
                py: 0.45,
                ...surfaceSx,
              }}
            >
              <Typography variant="caption" sx={{ fontWeight: 700 }}>
                A (Baseline): {baselineSlot?.label}
              </Typography>
            </Paper>

            <Paper
              elevation={4}
              sx={{
                position: "absolute",
                top: 10,
                right: 12,
                zIndex: 18,
                px: 1,
                py: 0.35,
                display: "flex",
                alignItems: "center",
                gap: 0.75,
                ...surfaceSx,
              }}
            >
              <Typography variant="caption" sx={{ fontWeight: 700 }}>
                B: {targetSlot?.label}
              </Typography>
              <ToggleButtonGroup
                size="small"
                exclusive
                value={swipeRightMode}
                onChange={(_, v) => v && setSwipeRightMode(v)}
                sx={{
                  "& .MuiToggleButton-root": {
                    py: 0.1,
                    px: 0.7,
                    fontSize: "0.66rem",
                    "&.Mui-selected": { bgcolor: "primary.main", color: "primary.contrastText" },
                  },
                }}
              >
                <ToggleButton value="raw_b">Raw</ToggleButton>
                <ToggleButton value="delta">Δ</ToggleButton>
              </ToggleButtonGroup>
            </Paper>

            <Box
              onPointerDown={startSwipeDrag}
              sx={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: `${dividerPct}%`,
                transform: "translateX(-50%)",
                width: 18,
                zIndex: 22,
                cursor: "ew-resize",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                touchAction: "none",
              }}
            >
              <Box
                sx={{
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  width: 2,
                  bgcolor: "text.primary",
                  boxShadow: "0 0 8px rgba(0,0,0,0.45)",
                }}
              />
              <Box
                sx={{
                  width: 26,
                  height: 44,
                  borderRadius: 1.5,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  boxShadow: 4,
                  ...surfaceSx,
                }}
              >
                <DragIndicatorIcon sx={{ fontSize: 16 }} />
              </Box>
            </Box>
          </Box>
          );
        })()}

        {/* MODE 3: N-Way Synchronized Native-Tiling Multi-Pane Grid */}
        {layoutMode === "grid" && (
          <CompareResizableGrid
            tree={effectiveTileTree}
            onTreeChange={handleTileTreeChange}
            renderPane={(tileId, { dragHandleProps, isResizing }) => {
              const tile = visibleGridTiles.find((t) => t.tile_id === tileId);
              if (!tile) return null;
              const slot = slots.find((s) => s.slot_id === tile.slot_id) || baselineSlot;
              if (!slot) return null;
              const isBase = slot.slot_id === baselineSlot?.slot_id;
              const effGenM = tile.genMetric || genMetric;
              const effTxM = tile.txMetric || txMetric;
              const effShowG = tile.showGenerators === null ? showGenerators : tile.showGenerators;
              const effShowT = tile.showTransmission === null ? showTransmission : tile.showTransmission;
              const effFlavor = tile.deltaFlavor || deltaFlavor;
              const effStyle = tile.baseLayer ? basemapById(tile.baseLayer).style : mapStyle;

              const pairRes = getPaneData(slot.slot_id, effGenM, effTxM, effShowG, effShowT);

              const resolvedMode =
                tile.renderMode === "raw"
                  ? isBase
                    ? "raw_a"
                    : "raw_b"
                  : tile.renderMode === "delta"
                    ? "delta"
                    : isBase
                      ? "raw_a"
                      : "delta";

              const tileNativePipe =
                resolvedMode !== "delta" ? getNativePipelineForSlot(slot) : null;

              const isIndependent = tile.cameraLink === "independent";
              const tileCam = isIndependent && tile.camera ? tile.camera : camera;
              const tileZoom = Number(tileCam?.zoom || 5);

              // Show live inset extent rectangles on overview tiles for any independent tile zoomed deeper
              const deeperInsets = visibleGridTiles
                .filter((other) => {
                  if (other.tile_id === tile.tile_id || other.cameraLink !== "independent") return false;
                  const oZoom = Number(other.camera?.zoom || 0);
                  return oZoom > tileZoom + 0.7 && tileBounds[other.tile_id];
                })
                .map((other) => ({
                  tile_id: other.tile_id,
                  title: other.title || other.tile_id,
                  bounds: tileBounds[other.tile_id],
                }));
              const insetExtentsFc =
                deeperInsets.length > 0 ? buildInsetExtentGeoJson(deeperInsets) : null;

              const displayTitle = tile.title || slot.label || slot.scenario;

              return (
                <CompareMapPane
                  paneId={tile.tile_id}
                  mapStyle={effStyle}
                  camera={tileCam}
                  onCameraChange={(nextView) => {
                    if (isIndependent) {
                      handleUpdateTile(tile.tile_id, {
                        camera: {
                          longitude: nextView.longitude,
                          latitude: nextView.latitude,
                          zoom: nextView.zoom,
                          bearing: nextView.bearing ?? 0,
                          pitch: nextView.pitch ?? 0,
                        },
                      });
                    } else {
                      handleCameraChange(nextView);
                    }
                  }}
                  onCameraEnd={(nextView) => {
                    if (!isIndependent) handleCameraEnd(nextView);
                  }}
                  nativePipeline={tileNativePipe}
                  nativeVersion={tileNativePipe ? pipelineVersion + tileNativePipe.tsVersion : 0}
                  isAnimating={isAnimatingNow}
                  transitionDuration={animTransitionMs}
                  genRadiusMult={tile.genRadiusMult ?? genRadiusMult}
                  txWidthMult={tile.txWidthMult ?? txWidthMult}
                  layerStyles={tile.layerStyles || null}
                  hiddenBasemapFeatures={tile.hiddenBasemapFeatures || null}
                  genFc={pairRes.genFc}
                  genValues={pairRes.genValues}
                  genVersion={pairRes.genVersion}
                  genMetric={effGenM}
                  genUnit={pairRes.genSummary?.unit}
                  txFc={pairRes.txFc}
                  txValues={pairRes.txValues}
                  txVersion={pairRes.txVersion}
                  txMetric={effTxM}
                  txUnit={pairRes.txSummary?.unit}
                  renderMode={resolvedMode}
                  deltaFlavor={effFlavor}
                  alphaFloor={alphaFloor}
                  showGenerators={effShowG}
                  showTransmission={effShowT}
                  loading={tileNativePipe ? tileNativePipe.loading && !tileNativePipe.ready : pairRes.loading}
                  fitBoundsCmd={!isIndependent && isBase ? fitBoundsCmd : null}
                  onEntityClick={handleEntityClick}
                  resizing={isResizing}
                  insetExtentsFc={insetExtentsFc}
                  onBoundsChange={handleBoundsChange}
                  headerSlot={
                    <Paper
                      elevation={3}
                      sx={{
                        px: 0.75,
                        py: 0.3,
                        display: "flex",
                        alignItems: "center",
                        gap: 0.55,
                        ...surfaceSx,
                      }}
                    >
                      <Tooltip title="Drag onto another pane to swap (center) or split (edge)">
                        <Box
                          {...dragHandleProps}
                          sx={{
                            display: "flex",
                            alignItems: "center",
                            cursor: "grab",
                            color: "text.secondary",
                            "&:active": { cursor: "grabbing" },
                          }}
                        >
                          <DragIndicatorIcon sx={{ fontSize: 15 }} />
                        </Box>
                      </Tooltip>
                      {isBase && !tile.title && <StarIcon sx={{ fontSize: 14, color: "warning.main" }} />}
                      <Typography variant="caption" sx={{ fontWeight: 700, maxWidth: 185 }} noWrap>
                        {displayTitle}
                      </Typography>

                      <Tooltip
                        title={
                          isIndependent
                            ? "Independent camera (zoom/pan freely) — click to link"
                            : "Linked camera — click to unlock for city zoom inset"
                        }
                      >
                        <IconButton
                          size="small"
                          onClick={() =>
                            handleUpdateTile(tile.tile_id, {
                              cameraLink: isIndependent ? "linked" : "independent",
                              ...(!isIndependent && !tile.camera ? { camera: { ...camera } } : {}),
                            })
                          }
                          sx={{
                            p: 0.25,
                            color: isIndependent ? "info.main" : "text.secondary",
                          }}
                        >
                          {isIndependent ? (
                            <LinkOffIcon sx={{ fontSize: 14 }} />
                          ) : (
                            <LinkIcon sx={{ fontSize: 14 }} />
                          )}
                        </IconButton>
                      </Tooltip>

                      {!isBase && (
                        <ToggleButtonGroup
                          size="small"
                          exclusive
                          value={resolvedMode === "delta" ? "delta" : "raw"}
                          onChange={(_, v) => {
                            if (v) handleUpdateTile(tile.tile_id, { renderMode: v });
                          }}
                          sx={{
                            "& .MuiToggleButton-root": {
                              py: 0.05,
                              px: 0.6,
                              fontSize: "0.62rem",
                              "&.Mui-selected": { bgcolor: "primary.main", color: "primary.contrastText" },
                            },
                          }}
                        >
                          <ToggleButton value="raw">Raw</ToggleButton>
                          <ToggleButton value="delta">Δ</ToggleButton>
                        </ToggleButtonGroup>
                      )}

                      <Tooltip title="Configure tile (scenario, zoom, basemap, layers, split)">
                        <IconButton
                          size="small"
                          onClick={(e) => setTileConfigAnchor({ tileId: tile.tile_id, el: e.currentTarget })}
                          sx={{ p: 0.25, color: "text.secondary", "&:hover": { color: "primary.main" } }}
                        >
                          <TuneIcon sx={{ fontSize: 14 }} />
                        </IconButton>
                      </Tooltip>

                      <Tooltip title="Move tile to a synced browser window">
                        <IconButton
                          size="small"
                          onClick={() => handlePopOutPane(tile, slot, resolvedMode)}
                          sx={{ p: 0.25, color: "text.secondary", "&:hover": { color: "primary.main" } }}
                        >
                          <OpenInNewIcon sx={{ fontSize: 14 }} />
                        </IconButton>
                      </Tooltip>
                    </Paper>
                  }
                />
              );
            }}
          />
        )}

        {/* Per-Tile Configuration Popover */}
        <CompareTileConfigPopover
          anchorEl={tileConfigAnchor?.el || null}
          onClose={() => setTileConfigAnchor(null)}
          tile={effectiveTiles.find((t) => t.tile_id === tileConfigAnchor?.tileId) || null}
          slots={slots}
          sharedCamera={camera}
          workspaceGenRadiusMult={genRadiusMult}
          workspaceTxWidthMult={txWidthMult}
          canRemove={effectiveTiles.length > 1}
          onUpdateTile={handleUpdateTile}
          onSplitTile={handleSplitTile}
          onRemoveTile={handleRemoveTile}
          onStyleTileInEditor={
            onStartTileStyling
              ? (tileObj, slotObj) => {
                  onStartTileStyling({
                    tileId: tileObj.tile_id,
                    tile: tileObj,
                    slot: slotObj,
                    camera: tileObj.cameraLink === "independent" && tileObj.camera ? tileObj.camera : camera,
                    baseLayer: tileObj.baseLayer || baseLayer,
                  });
                }
              : null
          }
          onImportPerspective={(tileId, persp) => {
            const vs = persp?.view_state || {};
            const proj = vs.scenario?.project;
            const scen = vs.scenario?.scenario;
            let targetSlotIdForTile = null;
            if (proj && scen) {
              const existing = slots.find((s) => s.project === proj && s.scenario === scen);
              if (existing) {
                targetSlotIdForTile = existing.slot_id;
              } else {
                const newId = `slot-${Date.now().toString(36)}`;
                targetSlotIdForTile = newId;
                setSlots((prev) => [
                  ...prev,
                  {
                    slot_id: newId,
                    project: proj,
                    scenario: scen,
                    label: scen,
                    window_preset: "full",
                    start_ts: null,
                    end_ts: null,
                  },
                ]);
              }
            }
            const pCam = vs.view || vs.camera || null;
            const patch = {
              title: persp?.name || "",
              renderMode: "raw",
              baseLayer: vs.basemap || null,
              hiddenBasemapFeatures: Array.isArray(vs.hiddenBasemapFeatures)
                ? vs.hiddenBasemapFeatures
                : null,
              layerStyles:
                vs.layers?.localStyle && Object.keys(vs.layers.localStyle).length > 0
                  ? vs.layers.localStyle
                  : null,
              sourcePerspectiveId: persp?.id ?? null,
              ...(targetSlotIdForTile ? { slot_id: targetSlotIdForTile } : {}),
              ...(pCam && Number.isFinite(pCam.longitude)
                ? { cameraLink: "independent", camera: pCam }
                : {}),
            };
            handleUpdateTile(tileId, patch);
          }}
        />

        {/* Scorecard Drawer Overlay */}
        <CompareScorecardDrawer
          open={scorecardOpen}
          onClose={() => setScorecardOpen(false)}
          slots={slots}
          baselineSlotId={baselineSlot?.slot_id}
        />
      </Box>
    </Box>
  );
}
