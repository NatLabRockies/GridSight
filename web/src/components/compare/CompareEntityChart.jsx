import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Box,
  Chip,
  CircularProgress,
  FormControlLabel,
  IconButton,
  Paper,
  Switch,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { useTheme } from "@mui/material/styles";
import CloseIcon from "@mui/icons-material/Close";
import { apiFetch } from "../../lib/apiFetch.js";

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

function buildPlotlySpec(payload, { showResiduals, isDark }) {
  const series = payload?.series || [];
  const residuals = payload?.residuals || [];
  const alignedAxis = payload?.aligned_axis || [];
  const hasResiduals = showResiduals && residuals.length > 0;

  const traces = [];

  // Detect quantile fan groups (P10 / P50 / P90) keyed by approach or scenario prefix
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
      // Lower bound (P10) drawn first, then P90 fills down to P10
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

  // Standard N-slot overlay traces: Baseline solid, Slots 2..N dashed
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
        width: s.is_baseline ? 2.5 : 1.9,
        dash,
      },
      hovertemplate: `%{x}<br>${s.label}: %{y:.2f} MW<extra></extra>`,
      xaxis: "x",
      yaxis: "y",
    });
  });

  // Optional B - A residual subplot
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

  // Detect Historical -> Forecast seam across series_kind metadata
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
        bgcolor: isDark ? "rgba(15,23,42,0.8)" : "rgba(255,255,255,0.85)",
        borderpad: 3,
      });
    }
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
      line: { color: isDark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.28)", width: 1, dash: "dot" },
    });
  }

  const textColor = isDark ? "#e2e8f0" : "#1e293b";
  const gridColor = isDark ? "rgba(148,163,184,0.16)" : "rgba(15,23,42,0.1)";

  const layout = {
    paper_bgcolor: "transparent",
    plot_bgcolor: "transparent",
    font: { color: textColor, size: 11 },
    margin: { l: 54, r: 16, t: 10, b: 42 },
    hovermode: "x unified",
    legend: {
      orientation: "h",
      y: 1.16,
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

export default function CompareEntityChart({
  entity,
  slots,
  baselineSlotId,
  alignment,
  onClose,
}) {
  const theme = useTheme();
  const isDark = theme.palette.mode === "dark";
  const plotRef = useRef(null);
  const [Plotly, setPlotly] = useState(null);

  const defaultTable = entity?.layerKind === "transmission" ? "line_flow" : "generation";
  const [tableName, setTableName] = useState(defaultTable);
  const [showResiduals, setShowResiduals] = useState(true);
  const [seriesData, setSeriesData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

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

  const spec = useMemo(
    () => (seriesData ? buildPlotlySpec(seriesData, { showResiduals, isDark }) : null),
    [seriesData, showResiduals, isDark],
  );

  useEffect(() => {
    const el = plotRef.current;
    if (!Plotly || !el || !spec) return;
    Plotly.react(el, spec.traces, spec.layout, {
      responsive: true,
      displayModeBar: false,
    });
    return () => {
      if (el && Plotly?.purge) {
        try {
          Plotly.purge(el);
        } catch {
          /* ignore */
        }
      }
    };
  }, [Plotly, spec]);

  if (!entity) return null;

  const props = entity.properties || {};
  const lifecycle = props.lifecycle || "common";
  const unit = props.unit || "MW";

  return (
    <Paper
      elevation={8}
      sx={{
        position: "absolute",
        left: 12,
        right: 12,
        bottom: 12,
        height: 310,
        maxWidth: 960,
        zIndex: 35,
        display: "flex",
        flexDirection: "column",
        bgcolor: "background.paper",
        border: "1px solid",
        borderColor: "divider",
        borderRadius: 1.5,
        overflow: "hidden",
      }}
    >
      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 1,
          px: 1.5,
          py: 0.75,
          borderBottom: "1px solid",
          borderColor: "divider",
        }}
      >
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, minWidth: 0, flexWrap: "wrap" }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }} noWrap>
            {props.name || entity.entity_id}
          </Typography>
          {props.display_group && (
            <Chip size="small" label={props.display_group} variant="outlined" sx={{ height: 20, fontSize: "0.7rem" }} />
          )}
          {props.voltage_class && (
            <Chip size="small" label={props.voltage_class} variant="outlined" sx={{ height: 20, fontSize: "0.7rem" }} />
          )}
          {lifecycle !== "common" && (
            <Chip
              size="small"
              label={lifecycle === "added" ? "Added in B" : "Retired (A only)"}
              color={lifecycle === "added" ? "success" : "error"}
              sx={{ height: 20, fontSize: "0.7rem" }}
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
              sx={{ "& .MuiToggleButton-root": { py: 0.2, px: 1, fontSize: "0.7rem", textTransform: "none" } }}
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
          <IconButton size="small" onClick={onClose} aria-label="Close entity chart">
            <CloseIcon fontSize="small" />
          </IconButton>
        </Box>
      </Box>

      <Box sx={{ flex: 1, position: "relative", minHeight: 0, px: 1, pb: 0.5 }}>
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
              bgcolor: "rgba(0,0,0,0.18)",
            }}
          >
            <CircularProgress size={18} />
            <Typography variant="caption">Querying aligned timeseries…</Typography>
          </Box>
        )}
        <Box ref={plotRef} sx={{ width: "100%", height: "100%" }} />
      </Box>
    </Paper>
  );
}
