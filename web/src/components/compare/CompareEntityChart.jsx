import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Box,
  Chip,
  CircularProgress,
  FormControlLabel,
  Switch,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { useTheme } from "@mui/material/styles";
import { apiFetch } from "../../lib/apiFetch.js";
import bus from "../../lib/stateBus.js";

const TRACE_COLORS = [
  "#38bdf8",
  "#fb923c",
  "#a78bfa",
  "#34d399",
  "#f472b6",
  "#facc15",
];

const NON_BASELINE_DASHES = ["dash", "dot", "dashdot", "longdash", "longdashdot"];

function normalizeQuantile(raw) {
  const q = String(raw || "").trim().toLowerCase();
  if (q === "p10" || q === "q10" || q === "0.1" || q === "10") return "p10";
  if (q === "p50" || q === "q50" || q === "0.5" || q === "50" || q === "median") return "p50";
  if (q === "p90" || q === "q90" || q === "0.9" || q === "90") return "p90";
  return null;
}

function isHistoricalKind(kind) {
  const k = String(kind || "").toLowerCase();
  return k === "historical" || k === "actual" || k === "observed";
}

function isForecastKind(kind) {
  const k = String(kind || "").toLowerCase();
  return k === "forecast" || k === "projection";
}

function buildPlotlySpec(payload, { showResiduals, isDark, playheadLabel, theme }) {
  const series = payload?.series || [];
  const residuals = payload?.residuals || [];
  const alignedAxis = payload?.aligned_axis || [];
  const hasResiduals = showResiduals && residuals.length > 0;

  const traces = [];

  // Detect quantile fan groups (P10 / P50 / P90) keyed by approach or project
  const quantileBuckets = new Map();
  const quantileSlotIds = new Set();
  for (const s of series) {
    const q = normalizeQuantile(s.quantile);
    if (!q) continue;
    const groupKey = s.approach || s.project || "ensemble";
    if (!quantileBuckets.has(groupKey)) quantileBuckets.set(groupKey, {});
    quantileBuckets.get(groupKey)[q] = s;
  }

  for (const [groupKey, bucket] of quantileBuckets.entries()) {
    if (bucket.p10 && bucket.p90) {
      quantileSlotIds.add(bucket.p10.slot_id);
      quantileSlotIds.add(bucket.p90.slot_id);
      traces.push({
        type: "scatter",
        mode: "lines",
        name: `${groupKey} P10`,
        x: bucket.p10.aligned_labels,
        y: bucket.p10.values,
        line: { width: 1, color: "rgba(56, 189, 248, 0.45)", dash: "dot" },
        hovertemplate: "%{x}<br>P10: %{y:.2f} MW<extra></extra>",
        xaxis: "x",
        yaxis: "y",
      });
      traces.push({
        type: "scatter",
        mode: "lines",
        name: `${groupKey} P10–P90 Band`,
        x: bucket.p90.aligned_labels,
        y: bucket.p90.values,
        fill: "tonexty",
        fillcolor: "rgba(56, 189, 248, 0.18)",
        line: { width: 1, color: "rgba(56, 189, 248, 0.45)", dash: "dot" },
        hovertemplate: "%{x}<br>P90: %{y:.2f} MW<extra></extra>",
        xaxis: "x",
        yaxis: "y",
      });
      if (bucket.p50) {
        quantileSlotIds.add(bucket.p50.slot_id);
        traces.push({
          type: "scatter",
          mode: "lines",
          name: `${bucket.p50.label} (P50)`,
          x: bucket.p50.aligned_labels,
          y: bucket.p50.values,
          line: { width: 2.5, color: "#38bdf8", dash: "solid" },
          hovertemplate: "%{x}<br>P50: %{y:.2f} MW<extra></extra>",
          xaxis: "x",
          yaxis: "y",
        });
      }
    }
  }

  let nonBaseIdx = 0;
  series.forEach((s, idx) => {
    if (quantileSlotIds.has(s.slot_id)) return;
    const color = TRACE_COLORS[idx % TRACE_COLORS.length];
    const dash = s.is_baseline
      ? "solid"
      : NON_BASELINE_DASHES[nonBaseIdx++ % NON_BASELINE_DASHES.length];
    traces.push({
      type: "scatter",
      mode: "lines",
      name: s.is_baseline ? `★ ${s.label}` : s.label,
      x: s.aligned_labels,
      y: s.values,
      line: {
        color,
        width: s.is_baseline ? 2.4 : 1.9,
        dash,
      },
      hovertemplate: `%{x}<br>${s.label}: %{y:.2f} MW<extra></extra>`,
      xaxis: "x",
      yaxis: "y",
    });
  });

  if (hasResiduals) {
    residuals.forEach((res, idx) => {
      const color = TRACE_COLORS[(idx + 1) % TRACE_COLORS.length];
      traces.push({
        type: "scatter",
        mode: "lines",
        name: res.label,
        x: res.aligned_labels,
        y: res.values,
        fill: "tozeroy",
        fillcolor: "rgba(251, 146, 60, 0.16)",
        line: { color, width: 1.75 },
        hovertemplate: `%{x}<br>${res.label}: %{y:+.2f} MW<extra></extra>`,
        xaxis: "x",
        yaxis: "y2",
      });
    });
  }

  const shapes = [];
  const annotations = [];
  const histEndIndices = [];
  const fcstStartIndices = [];
  const axisPos = new Map(alignedAxis.map((lbl, i) => [lbl, i]));

  for (const s of series) {
    if (!s.aligned_labels?.length) continue;
    if (isHistoricalKind(s.series_kind)) {
      const last = s.aligned_labels[s.aligned_labels.length - 1];
      if (axisPos.has(last)) histEndIndices.push(axisPos.get(last));
    } else if (isForecastKind(s.series_kind)) {
      const first = s.aligned_labels[0];
      if (axisPos.has(first)) fcstStartIndices.push(axisPos.get(first));
    }
  }

  if (histEndIndices.length > 0 && fcstStartIndices.length > 0) {
    const seamIdx = Math.min(...fcstStartIndices);
    const seamLabel = alignedAxis[seamIdx];
    if (seamLabel != null) {
      shapes.push({
        type: "line",
        xref: "x",
        yref: "paper",
        x0: seamLabel,
        x1: seamLabel,
        y0: 0,
        y1: 1,
        line: { color: "#f59e0b", width: 1.5, dash: "dot" },
      });
      annotations.push({
        xref: "x",
        yref: "paper",
        x: seamLabel,
        y: 1.0,
        xanchor: "left",
        yanchor: "top",
        text: "Historical → Forecast",
        showarrow: false,
        font: { size: 10, color: "#f59e0b" },
        bgcolor: theme?.custom?.panel?.bgcolor || (isDark ? "rgba(24,24,32,0.9)" : "rgba(255,255,255,0.9)"),
        borderpad: 3,
      });
    }
  }

  // Active timeline playhead marker
  if (playheadLabel && axisPos.has(playheadLabel)) {
    shapes.push({
      type: "line",
      xref: "x",
      yref: "paper",
      x0: playheadLabel,
      x1: playheadLabel,
      y0: 0,
      y1: 1,
      line: {
        color: theme?.custom?.chart?.annotationColor || "rgba(255, 82, 82, 0.85)",
        width: 1.75,
      },
    });
  }

  if (hasResiduals) {
    shapes.push({
      type: "line",
      xref: "paper",
      yref: "y2",
      x0: 0,
      x1: 1,
      y0: 0,
      y1: 0,
      line: {
        color: isDark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.28)",
        width: 1,
        dash: "dot",
      },
    });
  }

  const textColor = theme?.palette?.text?.primary || (isDark ? "#e2e8f0" : "#1e293b");
  const gridColor =
    theme?.custom?.chart?.gridColor ||
    (isDark ? "rgba(148,163,184,0.16)" : "rgba(15,23,42,0.1)");

  const layout = {
    paper_bgcolor: "transparent",
    plot_bgcolor: "transparent",
    font: { color: textColor, size: 11 },
    margin: { l: 52, r: 14, t: 10, b: 38 },
    hovermode: "x unified",
    legend: {
      orientation: "h",
      y: 1.14,
      x: 0,
      font: { size: 10 },
    },
    xaxis: {
      gridcolor: gridColor,
      tickfont: { size: 10 },
      nticks: 8,
    },
    yaxis: {
      title: { text: "MW", font: { size: 11 } },
      domain: hasResiduals ? [0.36, 1.0] : [0.0, 1.0],
      gridcolor: gridColor,
      zerolinecolor: gridColor,
    },
    ...(hasResiduals
      ? {
          yaxis2: {
            title: { text: "Δ MW", font: { size: 10 } },
            domain: [0.0, 0.27],
            gridcolor: gridColor,
            zeroline: false,
          },
        }
      : {}),
    shapes,
    annotations,
  };

  return { traces, layout };
}

/**
 * Multi-scenario entity timeseries + B - A residual chart designed to live
 * inside GridSight's shared ChartFrame (supporting Float, Pin to Tray,
 * Side Left, Side Right, Bottom, and Send to Another Window).
 *
 * Clicking any point on the plot scrubs the Compare Workspace timeline (both
 * locally via `onScrubStep` and across synced tabs via StateBus 'clock').
 */
export default function CompareEntityChart({
  entity,
  slots,
  baselineSlotId,
  alignment = "sun_sat_window",
  stepIndex = null,
  onScrubStep,
}) {
  const theme = useTheme();
  const isDark = theme.palette.mode === "dark";
  const plotRef = useRef(null);
  const onScrubRef = useRef(onScrubStep);
  onScrubRef.current = onScrubStep;
  const [Plotly, setPlotly] = useState(null);

  const defaultTable = entity?.layerKind === "transmission" ? "line_flow" : "generation";
  const [tableName, setTableName] = useState(defaultTable);
  const [showResiduals, setShowResiduals] = useState(true);
  const [seriesData, setSeriesData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [liveStep, setLiveStep] = useState(stepIndex);

  useEffect(() => {
    setLiveStep(stepIndex);
  }, [stepIndex]);

  // Follow timeline scrubs broadcast over StateBus (e.g. when popped out in ChartTrayApp)
  useEffect(() => {
    return bus.subscribe("clock", (payload) => {
      const idx = payload?.compareStepIndex ?? payload?.startIndex ?? payload?.index;
      if (Number.isFinite(idx)) setLiveStep(idx);
    });
  }, []);

  useEffect(() => {
    setTableName(entity?.layerKind === "transmission" ? "line_flow" : "generation");
  }, [entity?.entity_id, entity?.layerKind]);

  useEffect(() => {
    let active = true;
    import("plotly.js-basic-dist-min")
      .then((mod) => {
        if (active) setPlotly(() => mod.default || mod);
      })
      .catch((err) => console.warn("[CompareEntityChart] Plotly load error:", err));
    return () => {
      active = false;
    };
  }, []);

  const effAlignment = alignment === "summary" ? "sun_sat_window" : alignment;
  const reqKey = JSON.stringify({
    entityId: entity?.entity_id,
    tableName,
    effAlignment,
    baselineSlotId,
    slots,
  });

  useEffect(() => {
    const valid = (slots || []).filter((s) => s.project && s.scenario);
    if (!entity?.entity_id || !valid.length) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiFetch("/api/compare/entity-series", {
      method: "POST",
      name: "compareEntitySeries",
      body: {
        slots: valid,
        entity_id: entity.entity_id,
        table_name: tableName,
        alignment: effAlignment,
        baseline_slot_id: baselineSlotId || valid[0].slot_id,
      },
    })
      .then((res) => {
        if (!cancelled) setSeriesData(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err?.message || "Failed to load entity series");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reqKey]);

  const alignedAxis = seriesData?.aligned_axis || [];
  const playheadLabel =
    Number.isFinite(liveStep) && liveStep >= 0 && liveStep < alignedAxis.length
      ? alignedAxis[liveStep]
      : null;

  const spec = useMemo(
    () =>
      seriesData
        ? buildPlotlySpec(seriesData, { showResiduals, isDark, playheadLabel, theme })
        : null,
    [seriesData, showResiduals, isDark, playheadLabel, theme],
  );

  // Render Plotly + attach click-to-scrub handler
  useEffect(() => {
    const el = plotRef.current;
    if (!Plotly || !el || !spec) return;
    Plotly.react(el, spec.traces, spec.layout, {
      responsive: true,
      displayModeBar: false,
    });

    const handleClick = (evt) => {
      const pt = evt?.points?.[0];
      if (!pt) return;
      const axis = seriesData?.aligned_axis || [];
      let idx = axis.indexOf(pt.x);
      if (idx < 0 && Number.isInteger(pt.pointIndex)) idx = pt.pointIndex;
      if (idx >= 0) {
        setLiveStep(idx);
        onScrubRef.current?.(idx);
        bus.publish("clock", { compareStepIndex: idx, startIndex: idx, index: idx });
      }
    };
    el.on?.("plotly_click", handleClick);

    const ro = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          try {
            Plotly.Plots.resize(el);
          } catch {
            /* ignore */
          }
        })
      : null;
    ro?.observe(el);

    return () => {
      ro?.disconnect();
      try {
        el.removeAllListeners?.("plotly_click");
      } catch {
        /* ignore */
      }
    };
  }, [Plotly, spec, seriesData]);

  useEffect(() => {
    const el = plotRef.current;
    return () => {
      if (el && Plotly?.purge) {
        try {
          Plotly.purge(el);
        } catch {
          /* ignore */
        }
      }
    };
  }, [Plotly]);

  if (!entity) return null;

  const props = entity.properties || {};
  const lifecycle = props.lifecycle || "common";
  const unit = props.unit || "MW";

  return (
    <Box
      sx={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        minHeight: 220,
        overflow: "hidden",
      }}
    >
      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 0.75,
          px: 1.25,
          py: 0.6,
          borderBottom: "1px solid",
          borderColor: "divider",
        }}
      >
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.6, minWidth: 0, flexWrap: "wrap" }}>
          {props.display_group && (
            <Chip size="small" label={props.display_group} variant="outlined" sx={{ height: 20, fontSize: "0.68rem" }} />
          )}
          {props.voltage_class && (
            <Chip size="small" label={props.voltage_class} variant="outlined" sx={{ height: 20, fontSize: "0.68rem" }} />
          )}
          {lifecycle !== "common" && (
            <Chip
              size="small"
              label={lifecycle === "added" ? "Added in B" : "Retired (A only)"}
              color={lifecycle === "added" ? "success" : "error"}
              sx={{ height: 20, fontSize: "0.68rem" }}
            />
          )}
          {props.delta != null && (
            <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: "tabular-nums" }}>
              A: {Number(props.val_a ?? 0).toFixed(1)} · B: {Number(props.val_b ?? 0).toFixed(1)} · Δ:{" "}
              <strong>
                {Number(props.delta) >= 0 ? "+" : ""}
                {Number(props.delta).toFixed(1)} {unit}
              </strong>
            </Typography>
          )}
        </Box>

        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          {entity.layerKind === "generators" && (
            <ToggleButtonGroup
              size="small"
              exclusive
              value={tableName}
              onChange={(_, v) => v && setTableName(v)}
              sx={{ "& .MuiToggleButton-root": { py: 0.15, px: 0.85, fontSize: "0.68rem", textTransform: "none" } }}
            >
              <ToggleButton value="generation">Generation</ToggleButton>
              <ToggleButton value="availability">Availability</ToggleButton>
            </ToggleButtonGroup>
          )}
          <FormControlLabel
            control={
              <Switch
                size="small"
                checked={showResiduals}
                onChange={(e) => setShowResiduals(e.target.checked)}
              />
            }
            label={<Typography variant="caption">B − A Residual</Typography>}
            sx={{ m: 0 }}
          />
        </Box>
      </Box>

      <Box sx={{ flex: 1, position: "relative", minHeight: 0, px: 0.75, pb: 0.5, cursor: "crosshair" }}>
        {error && (
          <Alert severity="error" sx={{ m: 1 }}>
            {error}
          </Alert>
        )}
        {loading && (
          <Box
            sx={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 1,
              zIndex: 2,
              bgcolor: isDark ? "rgba(0,0,0,0.22)" : "rgba(255,255,255,0.5)",
            }}
          >
            <CircularProgress size={18} />
            <Typography variant="caption">Querying aligned timeseries…</Typography>
          </Box>
        )}
        <Box ref={plotRef} sx={{ width: "100%", height: "100%" }} />
      </Box>
    </Box>
  );
}
