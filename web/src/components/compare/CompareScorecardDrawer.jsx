import React, { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import DownloadIcon from "@mui/icons-material/Download";
import RefreshIcon from "@mui/icons-material/Refresh";
import StarIcon from "@mui/icons-material/Star";
import { saveAs } from "file-saver";
import { apiFetch } from "../../lib/apiFetch.js";

function formatNumber(val, unit) {
  if (val == null || Number.isNaN(Number(val))) return "—";
  const num = Number(val);
  if (unit === "line-hrs") return Math.round(num).toLocaleString();
  if (unit === "%") return `${num.toFixed(1)}%`;
  if (Math.abs(num) >= 1000) return num.toLocaleString(undefined, { maximumFractionDigits: 1 });
  return num.toFixed(2);
}

function formatDeltaLabel(entry, unit) {
  if (!entry || entry.delta == null) return null;
  const d = Number(entry.delta);
  if (!Number.isFinite(d)) return null;
  const sign = d > 0 ? "+" : "";
  const mag =
    unit === "line-hrs"
      ? Math.round(d).toLocaleString()
      : Math.abs(d) >= 100
        ? d.toFixed(1)
        : d.toFixed(2);
  const pctStr = entry.pct != null && Number.isFinite(Number(entry.pct))
    ? ` (${Number(entry.pct) > 0 ? "+" : ""}${Number(entry.pct).toFixed(1)}%)`
    : "";
  return `${sign}${mag}${pctStr}`;
}

function deltaTone(metricKey, deltaVal) {
  if (deltaVal == null || Math.abs(deltaVal) < 1e-6) return "default";
  // Curtailment, overloading, and unserved energy rising is adverse (warning/error)
  const higherIsWorse =
    metricKey.includes("curtailment") ||
    metricKey.includes("overload") ||
    metricKey.includes("unserved") ||
    metricKey.includes("loading");
  if (higherIsWorse) return deltaVal > 0 ? "error" : "success";
  return deltaVal > 0 ? "info" : "warning";
}

function shortDateRange(startTs, endTs) {
  if (!startTs && !endTs) return "Static";
  const s = startTs ? String(startTs).slice(0, 10) : "";
  const e = endTs ? String(endTs).slice(0, 10) : "";
  return s && e ? `${s} → ${e}` : s || e;
}

export default function CompareScorecardDrawer({
  open,
  onClose,
  slots,
  baselineSlotId,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState(null);

  const slotsSignature = JSON.stringify({ slots, baselineSlotId });

  const loadScorecard = useCallback(async () => {
    const valid = (slots || []).filter((s) => s.project && s.scenario);
    if (!valid.length) {
      setData(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const resp = await apiFetch("/api/compare/scorecard", {
        method: "POST",
        name: "compareScorecard",
        body: {
          slots: valid,
          baseline_slot_id: baselineSlotId || valid[0].slot_id,
          format: "json",
        },
      });
      setData(resp);
    } catch (err) {
      setError(err?.message || "Failed to compute scorecard");
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slotsSignature]);

  useEffect(() => {
    if (open) loadScorecard();
  }, [open, loadScorecard]);

  const handleExportCsv = async () => {
    const valid = (slots || []).filter((s) => s.project && s.scenario);
    if (!valid.length) return;
    setExporting(true);
    try {
      const csvText = await apiFetch("/api/compare/scorecard", {
        method: "POST",
        name: "compareScorecardCsv",
        responseType: "text",
        body: {
          slots: valid,
          baseline_slot_id: baselineSlotId || valid[0].slot_id,
          format: "csv",
        },
      });
      saveAs(
        new Blob([csvText], { type: "text/csv;charset=utf-8" }),
        "gridsight_comparison_scorecard.csv",
      );
    } catch (err) {
      setError(err?.message || "CSV export failed");
    } finally {
      setExporting(false);
    }
  };

  if (!open) return null;

  const resultSlots = data?.slots || [];
  const metrics = data?.metrics || [];
  const activeBaseId = data?.baseline_slot_id || baselineSlotId;

  return (
    <Paper
      elevation={8}
      sx={{
        position: "absolute",
        top: 12,
        right: 12,
        bottom: 12,
        width: { xs: "calc(100% - 24px)", md: Math.min(920, 320 + resultSlots.length * 190) },
        maxWidth: "calc(100% - 24px)",
        zIndex: 40,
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
          px: 2,
          py: 1.25,
          borderBottom: "1px solid",
          borderColor: "divider",
          gap: 1,
        }}
      >
        <Box>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            N-Way Bulk PCM KPI Scorecard
          </Typography>
          <Typography variant="caption" color="text.secondary">
            Lossless load-sign &amp; negative-generation storage accounting across {resultSlots.length || slots?.length || 0} slices
          </Typography>
        </Box>
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.75 }}>
          <Button
            size="small"
            variant="outlined"
            startIcon={<DownloadIcon fontSize="small" />}
            disabled={exporting || loading || !resultSlots.length}
            onClick={handleExportCsv}
          >
            {exporting ? "Exporting…" : "CSV"}
          </Button>
          <Tooltip title="Recompute scorecard">
            <span>
              <IconButton size="small" onClick={loadScorecard} disabled={loading}>
                <RefreshIcon fontSize="small" />
              </IconButton>
            </span>
          </Tooltip>
          <IconButton size="small" onClick={onClose} aria-label="Close scorecard">
            <CloseIcon fontSize="small" />
          </IconButton>
        </Box>
      </Box>

      {error && (
        <Alert severity="error" sx={{ mx: 2, mt: 1.5 }}>
          {error}
        </Alert>
      )}

      <Box sx={{ flex: 1, overflow: "auto", p: 1.5 }}>
        {loading && !data ? (
          <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center", py: 6, gap: 1.5 }}>
            <CircularProgress size={20} />
            <Typography variant="body2" color="text.secondary">
              Computing KPIs in DuckDB…
            </Typography>
          </Box>
        ) : (
          <TableContainer>
            <Table size="small" stickyHeader>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ fontWeight: 700, minWidth: 185 }}>Metric</TableCell>
                  {resultSlots.map((sr) => {
                    const isBase = sr.slot_id === activeBaseId;
                    return (
                      <TableCell key={sr.slot_id} align="right" sx={{ minWidth: 165 }}>
                        <Box sx={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 0.25 }}>
                          <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
                            {isBase && <StarIcon sx={{ fontSize: 14, color: "warning.main" }} />}
                            <Typography variant="caption" sx={{ fontWeight: 700 }}>
                              {sr.label}
                            </Typography>
                          </Box>
                          <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
                            <Chip
                              size="small"
                              label={sr.stage}
                              variant="outlined"
                              sx={{ height: 16, fontSize: "0.62rem" }}
                            />
                            <Typography variant="caption" color="text.secondary" sx={{ fontSize: "0.65rem" }}>
                              {shortDateRange(sr.start_ts, sr.end_ts)}
                            </Typography>
                          </Box>
                        </Box>
                      </TableCell>
                    );
                  })}
                </TableRow>
              </TableHead>
              <TableBody>
                {metrics.map((m) => (
                  <TableRow key={m.key} hover>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontWeight: 500, fontSize: "0.8rem" }}>
                        {m.label}
                      </Typography>
                      <Typography variant="caption" color="text.secondary" sx={{ fontSize: "0.68rem" }}>
                        {m.unit}
                      </Typography>
                    </TableCell>
                    {resultSlots.map((sr) => {
                      const isBase = sr.slot_id === activeBaseId;
                      const val = sr.kpis?.[m.key];
                      const deltaInfo = sr.delta_vs_baseline?.[m.key];
                      const deltaText = !isBase ? formatDeltaLabel(deltaInfo, m.unit) : null;
                      return (
                        <TableCell key={sr.slot_id} align="right">
                          <Typography variant="body2" sx={{ fontVariantNumeric: "tabular-nums", fontSize: "0.82rem" }}>
                            {formatNumber(val, m.unit)}
                          </Typography>
                          {deltaText && (
                            <Chip
                              size="small"
                              label={deltaText}
                              color={deltaTone(m.key, deltaInfo?.delta)}
                              variant="outlined"
                              sx={{
                                mt: 0.25,
                                height: 18,
                                fontSize: "0.66rem",
                                fontVariantNumeric: "tabular-nums",
                                "& .MuiChip-label": { px: 0.6 },
                              }}
                            />
                          )}
                        </TableCell>
                      );
                    })}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Box>

      {resultSlots.length > 0 && (
        <Box
          sx={{
            px: 2,
            py: 0.75,
            borderTop: "1px solid",
            borderColor: "divider",
            display: "flex",
            flexWrap: "wrap",
            gap: 1.5,
            bgcolor: "action.hover",
          }}
        >
          {resultSlots.map((sr) => (
            <Typography key={sr.slot_id} variant="caption" color="text.secondary">
              <strong>{sr.label}:</strong> {sr.kpis?.hours ?? 0}h ·{" "}
              {sr.kpis?.generator_count ?? "—"} gens · {sr.kpis?.branch_count ?? "—"} branches
            </Typography>
          ))}
        </Box>
      )}
    </Paper>
  );
}
