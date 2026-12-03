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
import DragIndicatorIcon from "@mui/icons-material/DragIndicator";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import StarIcon from "@mui/icons-material/Star";
import SyncIcon from "@mui/icons-material/Sync";
import { apiFetch } from "../../lib/apiFetch.js";
import { basemapById, DEFAULT_BASEMAP_ID } from "../../lib/basemaps.js";
import bus, { openSyncedTab } from "../../lib/stateBus.js";
import {
  computeGeoBounds,
  DELTA_FLAVORS,
  encodeCompareSlotParam,
  gridDimensionsForCount,
  serializeCompareConfig,
} from "../../lib/compareStyling.js";
import CompareTopBar from "./CompareTopBar.jsx";
import CompareMapPane from "./CompareMapPane.jsx";
import CompareScorecardDrawer from "./CompareScorecardDrawer.jsx";
import CompareEntityChart from "./CompareEntityChart.jsx";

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

function CompareLegendCard({ summary, deltaFlavor }) {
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
        maxWidth: 290,
        bgcolor: "rgba(15, 23, 42, 0.88)",
        color: "#f8fafc",
        border: "1px solid rgba(148,163,184,0.28)",
        borderRadius: 1,
        pointerEvents: "none",
      }}
    >
      <Typography variant="caption" sx={{ fontWeight: 700, display: "block" }}>
        {flavorMeta?.label || deltaFlavor}
      </Typography>
      {deltaFlavor === "alpha_emphasis" ? (
        <Typography variant="caption" sx={{ color: "#cbd5e1", display: "block", fontSize: "0.68rem" }}>
          Native tech/voltage hue · Bright = large |Δ| · Red ring (+), Blue ring (−)
        </Typography>
      ) : (
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, mt: 0.4 }}>
          <Typography variant="caption" sx={{ fontSize: "0.66rem", color: "#60a5fa" }}>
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
          <Typography variant="caption" sx={{ fontSize: "0.66rem", color: "#f87171" }}>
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
          <Typography variant="caption" sx={{ fontSize: "0.66rem", color: "#94a3b8" }}>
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
}) {
  const isPopout = Boolean(popoutSpec?.slot);
  const mapStyle = useMemo(() => basemapById(baseLayer).style, [baseLayer]);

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
  const [paneModes, setPaneModes] = useState(() => initialConfig?.paneModes || {});
  const [popoutRenderMode, setPopoutRenderMode] = useState(() => popoutSpec?.mode || "delta");
  const [swipeRightMode, setSwipeRightMode] = useState(() => initialConfig?.swipeRightMode || "raw_b"); // "raw_b" | "delta"
  const [dividerPct, setDividerPct] = useState(() => initialConfig?.dividerPct ?? 50);

  const [scorecardOpen, setScorecardOpen] = useState(() => Boolean(initialConfig?.scorecardOpen));
  const [selectedEntity, setSelectedEntity] = useState(() => initialConfig?.selectedEntity || null);
  const [deltaResults, setDeltaResults] = useState({}); // pairKey -> { genFc, txFc, loading, error }
  const [fitBoundsCmd, setFitBoundsCmd] = useState(null);
  const didAutoFitRef = useRef(false);

  // Shared synchronized camera across all panes + StateBus
  const [camera, setCamera] = useState(() => ({
    longitude: initialViewState?.longitude ?? -119.5,
    latitude: initialViewState?.latitude ?? 37.2,
    zoom: initialViewState?.zoom ?? 5.4,
    bearing: initialViewState?.bearing ?? 0,
    pitch: initialViewState?.pitch ?? 0,
  }));
  const remoteCamGuardRef = useRef(false);
  const remoteStepGuardRef = useRef(false);
  const swipeBoxRef = useRef(null);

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
          if (prev.length >= 2) return prev;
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
        baselineSlotId: baselineSlot?.slot_id || null,
        targetSlotId: targetSlot?.slot_id || null,
        paneModes,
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
    baselineSlot?.slot_id,
    targetSlot?.slot_id,
    paneModes,
    dividerPct,
    swipeRightMode,
    scorecardOpen,
    selectedEntity,
    slots,
  ]);

  // Determine which (baseline, target) pairs need spatial delta data fetched
  const activePairs = useMemo(() => {
    if (!baselineSlot?.project || !baselineSlot?.scenario) return [];
    if (isPopout) {
      const t = popoutSpec.slot;
      return t ? [{ key: t.slot_id, baseline: baselineSlot, target: t }] : [];
    }
    if (layoutMode === "grid") {
      const targets = slots.filter((s) => s.slot_id !== baselineSlot.slot_id && s.project && s.scenario);
      if (targets.length === 0) {
        return [{ key: baselineSlot.slot_id, baseline: baselineSlot, target: baselineSlot }];
      }
      return targets.map((t) => ({ key: t.slot_id, baseline: baselineSlot, target: t }));
    }
    if (!targetSlot?.project || !targetSlot?.scenario) return [];
    return [{ key: targetSlot.slot_id, baseline: baselineSlot, target: targetSlot }];
  }, [isPopout, popoutSpec, layoutMode, slots, baselineSlot, targetSlot]);

  const effectiveAgg = alignment === "summary" ? aggMode : "timestamp";
  const fetchSignature = JSON.stringify({
    activePairs,
    alignment,
    effectiveAgg,
    stepIndex: alignment === "summary" ? 0 : stepIndex,
    showGenerators,
    showTransmission,
    genMetric,
    txMetric,
  });

  useEffect(() => {
    if (!activePairs.length) return;
    const controller = new AbortController();

    for (const pair of activePairs) {
      setDeltaResults((prev) => ({
        ...prev,
        [pair.key]: { ...(prev[pair.key] || {}), loading: true, error: null },
      }));

      const reqs = [];
      if (showGenerators) {
        reqs.push(
          apiFetch("/api/compare/delta", {
            method: "POST",
            name: "compareDeltaGen",
            signal: controller.signal,
            body: {
              baseline: pair.baseline,
              target: pair.target,
              layer_kind: "generators",
              metric: genMetric,
              alignment,
              agg_mode: effectiveAgg,
              step_index: alignment === "summary" ? 0 : stepIndex,
            },
          }).then((fc) => ({ kind: "gen", fc })),
        );
      }
      if (showTransmission) {
        reqs.push(
          apiFetch("/api/compare/delta", {
            method: "POST",
            name: "compareDeltaTx",
            signal: controller.signal,
            body: {
              baseline: pair.baseline,
              target: pair.target,
              layer_kind: "transmission",
              metric: txMetric,
              alignment,
              agg_mode: effectiveAgg,
              step_index: alignment === "summary" ? 0 : stepIndex,
            },
          }).then((fc) => ({ kind: "tx", fc })),
        );
      }

      Promise.all(reqs)
        .then((results) => {
          if (controller.signal.aborted) return;
          const genFc = results.find((r) => r.kind === "gen")?.fc || null;
          const txFc = results.find((r) => r.kind === "tx")?.fc || null;
          setDeltaResults((prev) => ({
            ...prev,
            [pair.key]: { genFc, txFc, loading: false, error: null },
          }));

          // Auto-fit once on initial data load
          if (!didAutoFitRef.current) {
            const b = computeGeoBounds(genFc, txFc);
            if (b) {
              didAutoFitRef.current = true;
              setFitBoundsCmd({ bounds: b, seq: Date.now() });
            }
          }
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setDeltaResults((prev) => ({
            ...prev,
            [pair.key]: { ...(prev[pair.key] || {}), loading: false, error: err?.message || "Delta fetch failed" },
          }));
        });
    }

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchSignature]);

  // Derive step count & aligned label from primary delta summary
  const primaryPairKey = activePairs[0]?.key;
  const primaryResult = primaryPairKey ? deltaResults[primaryPairKey] : null;
  const primarySummary = primaryResult?.genFc?.summary || primaryResult?.txFc?.summary || null;
  const totalSteps = primarySummary?.total_steps || 0;
  const alignedLabel = primarySummary?.aligned_label || null;

  // Relative-hour playback ticker
  useEffect(() => {
    if (!playing || alignment === "summary" || totalSteps <= 1) return;
    const timer = setInterval(() => {
      setStepIndex((prev) => (prev + 1) % totalSteps);
    }, 850);
    return () => clearInterval(timer);
  }, [playing, alignment, totalSteps]);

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

  // Cross-tab StateBus sync for relative clock step
  useEffect(() => {
    return bus.subscribe("clock", (payload) => {
      const idx = payload?.compareStepIndex ?? payload?.index;
      if (!Number.isFinite(idx)) return;
      remoteStepGuardRef.current = true;
      setStepIndex(idx);
      setTimeout(() => {
        remoteStepGuardRef.current = false;
      }, 60);
    });
  }, []);

  useEffect(() => {
    if (remoteStepGuardRef.current || alignment === "summary") return;
    bus.publish("clock", { compareStepIndex: stepIndex, index: stepIndex });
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
    const b = computeGeoBounds(primaryResult?.genFc, primaryResult?.txFc);
    if (b) setFitBoundsCmd({ bounds: b, seq: Date.now() });
  }, [primaryResult]);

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

  // Pop-Out single pane to a separate monitor tab
  const handlePopOutPane = (slot, mode) => {
    const encoded = encodeCompareSlotParam({
      slot,
      baseline: baselineSlot,
      mode,
      alignment,
      aggMode,
      stepIndex,
      deltaFlavor,
      alphaFloor,
      genMetric,
      txMetric,
      showGenerators,
      showTransmission,
    });
    openSyncedTab({
      sync: { viewport: true, clock: true, scenario: false, layers: false },
      extraParams: { compareSlot: encoded },
    });
  };

  // Dedicated Pop-Out Synced Pane View (?compareSlot=...)
  if (isPopout) {
    const pairRes = deltaResults[popoutSpec.slot.slot_id] || {};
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
              {popoutSpec.slot.label || popoutSpec.slot.scenario}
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
            mapStyle={mapStyle}
            camera={camera}
            onCameraChange={handleCameraChange}
            onCameraEnd={handleCameraEnd}
            genFc={pairRes.genFc}
            txFc={pairRes.txFc}
            renderMode={popoutRenderMode}
            deltaFlavor={deltaFlavor}
            alphaFloor={alphaFloor}
            showGenerators={showGenerators}
            showTransmission={showTransmission}
            loading={pairRes.loading}
            fitBoundsCmd={fitBoundsCmd}
            onEntityClick={setSelectedEntity}
          />
          {popoutRenderMode === "delta" && (
            <CompareLegendCard
              summary={pairRes.genFc?.summary || pairRes.txFc?.summary}
              deltaFlavor={deltaFlavor}
            />
          )}
          <CompareEntityChart
            entity={selectedEntity}
            slots={slots}
            baselineSlotId={baselineSlot?.slot_id}
            alignment={alignment}
            onClose={() => setSelectedEntity(null)}
          />
        </Box>
      </Box>
    );
  }

  const gridDims = gridDimensionsForCount(slots.length);

  return (
    <Box
      sx={{
        position: "fixed",
        inset: 0,
        zIndex: 1300,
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
        scorecardOpen={scorecardOpen}
        onToggleScorecard={() => setScorecardOpen((v) => !v)}
        onFitBounds={handleFitBounds}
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
              genFc={primaryResult?.genFc}
              txFc={primaryResult?.txFc}
              renderMode="delta"
              deltaFlavor={deltaFlavor}
              alphaFloor={alphaFloor}
              showGenerators={showGenerators}
              showTransmission={showTransmission}
              loading={primaryResult?.loading}
              fitBoundsCmd={fitBoundsCmd}
              onEntityClick={setSelectedEntity}
              headerSlot={
                baselineSlot && targetSlot ? (
                  <Paper
                    elevation={3}
                    sx={{
                      px: 1.25,
                      py: 0.5,
                      bgcolor: "rgba(15, 23, 42, 0.85)",
                      color: "#f8fafc",
                      display: "flex",
                      alignItems: "center",
                      gap: 1,
                    }}
                  >
                    <Typography variant="caption" sx={{ fontWeight: 700 }}>
                      Δ = {targetSlot.label} − {baselineSlot.label}
                    </Typography>
                    {primarySummary?.ts_a && primarySummary?.ts_b && (
                      <Typography variant="caption" sx={{ color: "#94a3b8", fontSize: "0.68rem" }}>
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
        {layoutMode === "swipe" && (
          <Box ref={swipeBoxRef} sx={{ width: "100%", height: "100%", position: "relative" }}>
            {/* Left Layer: Baseline A (Raw A) */}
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
                genFc={primaryResult?.genFc}
                txFc={primaryResult?.txFc}
                renderMode="raw_a"
                deltaFlavor={deltaFlavor}
                alphaFloor={alphaFloor}
                showGenerators={showGenerators}
                showTransmission={showTransmission}
                loading={primaryResult?.loading}
                fitBoundsCmd={fitBoundsCmd}
                onEntityClick={setSelectedEntity}
              />
            </Box>

            {/* Right Layer: Target B (Raw B or Δ) */}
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
                genFc={primaryResult?.genFc}
                txFc={primaryResult?.txFc}
                renderMode={swipeRightMode}
                deltaFlavor={deltaFlavor}
                alphaFloor={alphaFloor}
                showGenerators={showGenerators}
                showTransmission={showTransmission}
                onEntityClick={setSelectedEntity}
              />
            </Box>

            {/* Corner A / B Labels */}
            <Paper
              elevation={4}
              sx={{
                position: "absolute",
                top: 10,
                left: 12,
                zIndex: 18,
                px: 1.25,
                py: 0.45,
                bgcolor: "rgba(15, 23, 42, 0.88)",
                color: "#f8fafc",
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
                bgcolor: "rgba(15, 23, 42, 0.88)",
                color: "#f8fafc",
                display: "flex",
                alignItems: "center",
                gap: 0.75,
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
                    color: "#cbd5e1",
                    borderColor: "rgba(148,163,184,0.35)",
                    "&.Mui-selected": { bgcolor: "primary.main", color: "#fff" },
                  },
                }}
              >
                <ToggleButton value="raw_b">Raw</ToggleButton>
                <ToggleButton value="delta">Δ</ToggleButton>
              </ToggleButtonGroup>
            </Paper>

            {/* Draggable Curtain Divider */}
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
                  bgcolor: "#f8fafc",
                  boxShadow: "0 0 8px rgba(0,0,0,0.65)",
                }}
              />
              <Box
                sx={{
                  width: 26,
                  height: 44,
                  borderRadius: 1.5,
                  bgcolor: "rgba(15, 23, 42, 0.92)",
                  border: "1.5px solid #f8fafc",
                  color: "#f8fafc",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  boxShadow: 4,
                }}
              >
                <DragIndicatorIcon sx={{ fontSize: 16 }} />
              </Box>
            </Box>
          </Box>
        )}

        {/* MODE 3: N-Way Synchronized Multi-Pane Grid */}
        {layoutMode === "grid" && (
          <Box
            sx={{
              width: "100%",
              height: "100%",
              display: "grid",
              gridTemplateColumns: `repeat(${gridDims.cols}, 1fr)`,
              gridTemplateRows: `repeat(${gridDims.rows}, 1fr)`,
              gap: "2px",
              bgcolor: "divider",
            }}
          >
            {slots.map((slot) => {
              const isBase = slot.slot_id === baselineSlot?.slot_id;
              const pairRes = isBase
                ? primaryResult || deltaResults[slot.slot_id] || {}
                : deltaResults[slot.slot_id] || {};
              const mode = isBase ? "raw_a" : paneModes[slot.slot_id] || "delta";

              return (
                <Box key={slot.slot_id} sx={{ position: "relative", minWidth: 0, minHeight: 0 }}>
                  <CompareMapPane
                    paneId={slot.slot_id}
                    mapStyle={mapStyle}
                    camera={camera}
                    onCameraChange={handleCameraChange}
                    onCameraEnd={handleCameraEnd}
                    genFc={pairRes.genFc}
                    txFc={pairRes.txFc}
                    renderMode={mode}
                    deltaFlavor={deltaFlavor}
                    alphaFloor={alphaFloor}
                    showGenerators={showGenerators}
                    showTransmission={showTransmission}
                    loading={pairRes.loading}
                    fitBoundsCmd={isBase ? fitBoundsCmd : null}
                    onEntityClick={setSelectedEntity}
                    headerSlot={
                      <Paper
                        elevation={3}
                        sx={{
                          px: 1,
                          py: 0.35,
                          bgcolor: "rgba(15, 23, 42, 0.88)",
                          color: "#f8fafc",
                          display: "flex",
                          alignItems: "center",
                          gap: 0.75,
                        }}
                      >
                        {isBase && <StarIcon sx={{ fontSize: 14, color: "#facc15" }} />}
                        <Typography variant="caption" sx={{ fontWeight: 700, maxWidth: 200 }} noWrap>
                          {slot.label}
                        </Typography>
                        {!isBase ? (
                          <ToggleButtonGroup
                            size="small"
                            exclusive
                            value={mode}
                            onChange={(_, v) => {
                              if (v) setPaneModes((prev) => ({ ...prev, [slot.slot_id]: v }));
                            }}
                            sx={{
                              "& .MuiToggleButton-root": {
                                py: 0.05,
                                px: 0.65,
                                fontSize: "0.64rem",
                                color: "#cbd5e1",
                                borderColor: "rgba(148,163,184,0.35)",
                                "&.Mui-selected": { bgcolor: "primary.main", color: "#fff" },
                              },
                            }}
                          >
                            <ToggleButton value="raw_b">Raw</ToggleButton>
                            <ToggleButton value="delta">Δ</ToggleButton>
                          </ToggleButtonGroup>
                        ) : (
                          <Chip
                            size="small"
                            label="Baseline (Raw)"
                            sx={{
                              height: 18,
                              fontSize: "0.62rem",
                              bgcolor: "rgba(250, 204, 21, 0.2)",
                              color: "#fde047",
                            }}
                          />
                        )}
                        <Tooltip title="Pop out synced tab to another monitor">
                          <IconButton
                            size="small"
                            onClick={() => handlePopOutPane(slot, mode)}
                            sx={{ p: 0.25, color: "#cbd5e1", "&:hover": { color: "#fff" } }}
                          >
                            <OpenInNewIcon sx={{ fontSize: 14 }} />
                          </IconButton>
                        </Tooltip>
                      </Paper>
                    }
                  />
                </Box>
              );
            })}
          </Box>
        )}

        {/* Scorecard Drawer Overlay */}
        <CompareScorecardDrawer
          open={scorecardOpen}
          onClose={() => setScorecardOpen(false)}
          slots={slots}
          baselineSlotId={baselineSlot?.slot_id}
        />

        {/* Clicked Asset N-Scenario Overlay Chart */}
        <CompareEntityChart
          entity={selectedEntity}
          slots={slots}
          baselineSlotId={baselineSlot?.slot_id}
          alignment={alignment}
          onClose={() => setSelectedEntity(null)}
        />
      </Box>
    </Box>
  );
}
