import { useEffect, useMemo, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import SearchIcon from '@mui/icons-material/Search';
import { useTheme } from '@mui/material/styles';

import { executeChartSQL, fetchChartData, fetchExtensionCharts } from '../../lib/loaders.js';
import { mergeChartOptions } from '../../lib/chartTheme.js';
import PlotlyChart from '../interaction/PlotlyChart.jsx';

const DAY_MS = 86_400_000;
const PRESETS = [
  { label: '3d', days: 3 },
  { label: '7d', days: 7 },
  { label: '14d', days: 14 },
  { label: '30d', days: 30 },
  { label: '90d', days: 90 },
  { label: 'Full', days: null },
];

function fmtShortDate(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return d.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  });
}

function fmtMonthTick(ms, totalSpanMs = 0) {
  const d = new Date(ms);
  if (totalSpanMs > 0 && totalSpanMs < 45 * DAY_MS) {
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  }
  return d.toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });
}

/**
 * DualLensTimeSeriesChart — interactive Detail + Overview ("Magnifying Glass")
 * time-series widget for GridSight's Chart-Only Workspace.
 *
 * When `lens.enabled` is true and the fetched series spans a long horizon,
 * renders:
 *   1. Top detail PlotlyChart showing full-resolution data inside [start, end]
 *   2. Bottom overview strip with a draggable, resizable magnifying-glass brush
 *      over the entire horizon (auto-downsampled for crisp 60fps rendering).
 */
export default function DualLensTimeSeriesChart({
  widget,
  project = '',
  scenario = '',
  boardParams = null,
  onLensChange,
}) {
  const theme = useTheme();
  const isDark = theme.palette.mode === 'dark';

  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  const extName = widget?.extName;
  const chartName = widget?.chartName || widget?.chartSpec?.name;
  const [liveSpec, setLiveSpec] = useState(null);

  // Resolve the live extension ChartSpec (which includes extension-level
  // chart_theme defaults such as series_colors and series_styles) so Story
  // widgets automatically inherit theme changes without hard-coding colors.
  useEffect(() => {
    if (!extName || !chartName) {
      setLiveSpec(null);
      return undefined;
    }
    let cancelled = false;
    fetchExtensionCharts(extName)
      .then((specs) => {
        if (cancelled) return;
        const found = (specs || []).find((s) => s.name === chartName) || null;
        setLiveSpec(found);
      })
      .catch(() => { /* keep widget chartSpec fallback */ });
    return () => { cancelled = true; };
  }, [extName, chartName]);

  const spec = useMemo(() => {
    const base = liveSpec || { name: chartName, chart_type: 'line', chart_options: {} };
    const over = widget?.chartSpec || {};
    return {
      ...base,
      ...over,
      name: chartName || over.name || base.name,
      chart_type: over.chart_type || base.chart_type || 'line',
      chart_options: mergeChartOptions(base.chart_options, over.chart_options),
    };
  }, [liveSpec, widget?.chartSpec, chartName]);

  const tsCol = spec?.chart_options?.time_axis || 'timestamp';
  const lensEnabled = !!widget?.lens?.enabled;

  // Merge board-level shared controls (filtered by subscribeParams if declared) + widget-specific params
  const effectiveParams = useMemo(() => {
    const merged = {};
    if (boardParams && typeof boardParams === 'object') {
      const subs = Array.isArray(widget?.subscribeParams) ? new Set(widget.subscribeParams) : null;
      for (const [k, v] of Object.entries(boardParams)) {
        if (v !== undefined && v !== null && (!subs || subs.has(k))) {
          merged[k] = String(v);
        }
      }
    }
    if (widget?.params && typeof widget.params === 'object') {
      for (const [k, v] of Object.entries(widget.params)) {
        if (v !== undefined && v !== null) merged[k] = String(v);
      }
    }
    return merged;
  }, [boardParams, widget?.params, widget?.subscribeParams]);

  const entityId = widget?.entityId || effectiveParams.entity_id || '';
  const paramsSig = useMemo(
    () => Object.keys(effectiveParams).sort().map((k) => `${k}=${effectiveParams[k]}`).join('&'),
    [effectiveParams],
  );

  const widgetSql = widget?.sql || '';

  // Fetch full timeseries rows for this widget
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const req = (!extName && widgetSql)
      ? executeChartSQL(widgetSql)
      : fetchChartData(extName, chartName, { entityId, project, scenario, params: effectiveParams });
    req
      .then((res) => {
        if (cancelled) return;
        if (res?.error) {
          setError(res.error);
          setRows([]);
        } else {
          setRows(Array.isArray(res) ? res : []);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(String(err?.message || err));
        setRows([]);
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [extName, chartName, widgetSql, entityId, project, scenario, paramsSig]);

  // Parse timestamps once and compute domain bounds
  const { parsed, minMs, maxMs } = useMemo(() => {
    if (!rows?.length) return { parsed: [], minMs: 0, maxMs: 0 };
    const list = [];
    let lo = Infinity;
    let hi = -Infinity;
    for (const r of rows) {
      const t = Date.parse(r[tsCol]);
      if (!Number.isFinite(t)) continue;
      if (t < lo) lo = t;
      if (t > hi) hi = t;
      list.push({ ms: t, row: r });
    }
    list.sort((a, b) => a.ms - b.ms);
    return { parsed: list, minMs: lo, maxMs: hi };
  }, [rows, tsCol]);

  // Active magnifying-glass [startMs, endMs]
  const [windowMs, setWindowMs] = useState([0, 0]);
  useEffect(() => {
    if (!parsed.length || !Number.isFinite(minMs) || !Number.isFinite(maxMs)) return;
    if (!lensEnabled) {
      setWindowMs([minMs, maxMs]);
      return;
    }
    const reqStart = widget?.lens?.start ? Date.parse(widget.lens.start) : NaN;
    const reqEnd = widget?.lens?.end ? Date.parse(widget.lens.end) : NaN;
    if (Number.isFinite(reqStart) && Number.isFinite(reqEnd) && reqEnd > reqStart) {
      setWindowMs([Math.max(minMs, reqStart), Math.min(maxMs, reqEnd)]);
    } else {
      // Default 14-day magnifying glass centered on the first peak
      const span = Math.min(14 * DAY_MS, Math.max(DAY_MS, maxMs - minMs));
      setWindowMs([minMs, Math.min(maxMs, minMs + span)]);
    }
  }, [parsed.length, minMs, maxMs, lensEnabled, widget?.lens?.start, widget?.lens?.end]);

  // Filter rows inside the magnifying glass for the top detail Plotly chart
  const detailRows = useMemo(() => {
    if (!parsed.length) return [];
    if (!lensEnabled || windowMs[1] <= windowMs[0]) return rows || [];
    const [s, e] = windowMs;
    return parsed.filter((p) => p.ms >= s && p.ms <= e).map((p) => p.row);
  }, [parsed, rows, lensEnabled, windowMs]);

  // Downsample full horizon to ~300 buckets for crisp overview SVG sparkline
  const overview = useMemo(() => {
    if (!lensEnabled || parsed.length < 48 || maxMs <= minMs) return null;
    const sampleRow = parsed[0].row;
    const cols = Object.keys(sampleRow).filter((c) => c !== tsCol);
    // Prefer SCADA Net Load as primary overview line, else first numeric column
    const primaryCol = cols.find((c) => /scada/i.test(c)) || cols[0];
    const amiCol = cols.find((c) => /ami/i.test(c) && c !== primaryCol) || null;

    const nBuckets = Math.min(320, parsed.length);
    const step = (maxMs - minMs) / nBuckets;
    const pts = [];
    let yMin = Infinity;
    let yMax = -Infinity;

    for (let b = 0; b < nBuckets; b += 1) {
      const bStart = minMs + b * step;
      const bEnd = bStart + step;
      pts.push({ t: bStart + step / 2, pSum: 0, pMax: -Infinity, pN: 0, aSum: 0, aN: 0 });
    }
    for (const { ms, row } of parsed) {
      const idx = Math.min(nBuckets - 1, Math.max(0, Math.floor((ms - minMs) / step)));
      const pv = Number(row[primaryCol]);
      if (Number.isFinite(pv)) {
        pts[idx].pSum += pv;
        pts[idx].pMax = Math.max(pts[idx].pMax, pv);
        pts[idx].pN += 1;
      }
      if (amiCol) {
        const av = Number(row[amiCol]);
        if (Number.isFinite(av)) {
          pts[idx].aSum += av;
          pts[idx].aN += 1;
        }
      }
    }
    const clean = pts.map((b) => {
      const pVal = b.pN > 0 ? b.pSum / b.pN : null;
      const pPeak = b.pN > 0 ? b.pMax : null;
      const aVal = b.aN > 0 ? b.aSum / b.aN : null;
      if (pVal != null) { yMin = Math.min(yMin, pVal); yMax = Math.max(yMax, pPeak ?? pVal); }
      return { t: b.t, pVal, pPeak, aVal };
    });
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax) || yMax <= yMin) {
      yMin = 0; yMax = 100;
    }
    // Monthly ticks along x-axis
    const ticks = [];
    const tickCount = 7;
    for (let i = 0; i <= tickCount; i += 1) {
      ticks.push(minMs + (i / tickCount) * (maxMs - minMs));
    }
    return { clean, yMin, yMax, primaryCol, amiCol, ticks };
  }, [lensEnabled, parsed, minMs, maxMs, tsCol]);

  // Interactive drag state for the magnifying-glass brush
  const svgRef = useRef(null);
  const dragRef = useRef(null);

  const commitLens = (nextRange) => {
    setWindowMs(nextRange);
    if (onLensChange) {
      onLensChange({
        start: new Date(nextRange[0]).toISOString(),
        end: new Date(nextRange[1]).toISOString(),
      });
    }
  };

  useEffect(() => {
    const onMove = (ev) => {
      const d = dragRef.current;
      if (!d || !svgRef.current) return;
      const rect = svgRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const dxFrac = (ev.clientX - d.startX) / rect.width;
      const dt = dxFrac * (maxMs - minMs);
      const minSpan = Math.min(DAY_MS, maxMs - minMs);
      let [s, e] = d.orig;
      if (d.mode === 'move') {
        const span = e - s;
        s = Math.max(minMs, Math.min(maxMs - span, s + dt));
        e = s + span;
      } else if (d.mode === 'left') {
        s = Math.max(minMs, Math.min(e - minSpan, s + dt));
      } else if (d.mode === 'right') {
        e = Math.min(maxMs, Math.max(s + minSpan, e + dt));
      }
      setWindowMs([s, e]);
    };
    const onUp = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      setWindowMs((curr) => {
        if (onLensChange && curr[1] > curr[0]) {
          onLensChange({
            start: new Date(curr[0]).toISOString(),
            end: new Date(curr[1]).toISOString(),
          });
        }
        return curr;
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [minMs, maxMs, onLensChange]);

  const applyPreset = (days) => {
    if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) return;
    if (days == null) {
      commitLens([minMs, maxMs]);
      return;
    }
    const center = (windowMs[0] + windowMs[1]) / 2;
    const half = (days * DAY_MS) / 2;
    let s = Math.max(minMs, center - half);
    let e = Math.min(maxMs, s + days * DAY_MS);
    if (e - s < days * DAY_MS) s = Math.max(minMs, e - days * DAY_MS);
    commitLens([s, e]);
  };

  const handleOverviewClick = (ev) => {
    if (dragRef.current || !svgRef.current || maxMs <= minMs) return;
    const rect = svgRef.current.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const clickMs = minMs + frac * (maxMs - minMs);
    const span = Math.max(DAY_MS, windowMs[1] - windowMs[0]);
    let s = Math.max(minMs, clickMs - span / 2);
    let e = Math.min(maxMs, s + span);
    if (e - s < span) s = Math.max(minMs, e - span);
    commitLens([s, e]);
  };

  if (loading) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: widget?.height || 400 }}>
        <CircularProgress size={28} />
      </Box>
    );
  }
  if (error) {
    return (
      <Box sx={{ p: 2 }}>
        <Typography color="error" variant="body2">Error loading chart: {error}</Typography>
      </Box>
    );
  }
  if (!rows?.length) {
    return (
      <Box sx={{ p: 2 }}>
        <Typography color="text.secondary" variant="body2">No data available for this widget.</Typography>
      </Box>
    );
  }

  const spanDays = Math.max(0.1, (windowMs[1] - windowMs[0]) / DAY_MS);
  const detailHeight = lensEnabled && overview ? Math.max(280, (widget?.height || 480) - 132) : (widget?.height || 400);

  // Compute SVG brush coordinates (0..1000 viewBox)
  const totalSpan = Math.max(1, maxMs - minMs);
  const xLeft = ((windowMs[0] - minMs) / totalSpan) * 1000;
  const xRight = ((windowMs[1] - minMs) / totalSpan) * 1000;
  const brushW = Math.max(10, xRight - xLeft);

  const buildPath = (pts, getter, yMin, yMax) => {
    const parts = [];
    let penDown = false;
    for (const pt of pts) {
      const v = getter(pt);
      if (v == null) { penDown = false; continue; }
      const x = ((pt.t - minMs) / totalSpan) * 1000;
      const y = 74 - ((v - yMin) / Math.max(1e-6, yMax - yMin)) * 64;
      parts.push(`${penDown ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`);
      penDown = true;
    }
    return parts.join(' ');
  };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      {/* Lens controls bar when dual-lens magnifying glass is enabled */}
      {lensEnabled && overview && (
        <Stack
          direction="row"
          alignItems="center"
          justifyContent="space-between"
          flexWrap="wrap"
          spacing={1}
          sx={{
            px: 1.25,
            py: 0.6,
            borderRadius: 1,
            bgcolor: isDark ? 'rgba(2,132,199,0.12)' : 'rgba(2,132,199,0.06)',
            border: '1px solid',
            borderColor: isDark ? 'rgba(56,189,248,0.28)' : 'rgba(2,132,199,0.20)',
          }}
        >
          <Stack direction="row" alignItems="center" spacing={0.75}>
            <SearchIcon sx={{ fontSize: 16, color: 'primary.main' }} />
            <Typography variant="caption" sx={{ fontWeight: 700, color: 'text.primary' }}>
              Magnifying Glass: {fmtShortDate(windowMs[0])} – {fmtShortDate(windowMs[1])}
            </Typography>
            <Chip
              size="small"
              label={`${spanDays.toFixed(spanDays >= 10 ? 0 : 1)}d · ${detailRows.length.toLocaleString()} pts`}
              sx={{ height: 20, fontSize: '0.68rem', fontWeight: 600 }}
            />
          </Stack>
          <Stack direction="row" spacing={0.5} alignItems="center">
            <Typography variant="caption" color="text.secondary" sx={{ mr: 0.5, fontSize: '0.7rem' }}>
              Lens width:
            </Typography>
            {PRESETS.map((p) => {
              const active = p.days == null
                ? spanDays > (totalSpan / DAY_MS) * 0.96
                : Math.abs(spanDays - p.days) < 0.6;
              return (
                <Chip
                  key={p.label}
                  size="small"
                  label={p.label}
                  color={active ? 'primary' : 'default'}
                  variant={active ? 'filled' : 'outlined'}
                  onClick={() => applyPreset(p.days)}
                  sx={{ height: 20, fontSize: '0.68rem', cursor: 'pointer' }}
                />
              );
            })}
          </Stack>
        </Stack>
      )}

      {/* Top Detail Chart (full hourly stacked area + SCADA/AMI overlays for active lens) */}
      <Box sx={{ position: 'relative', width: '100%', height: detailHeight, minHeight: 260 }}>
        <PlotlyChart
          data={detailRows}
          chartSpec={spec}
          fillParent
        />
      </Box>

      {/* Bottom Long-Horizon Overview Strip + Draggable / Resizable Magnifying Glass */}
      {lensEnabled && overview && (
        <Box
          sx={{
            pt: 0.5,
            borderTop: '1px solid',
            borderColor: 'divider',
            userSelect: 'none',
          }}
        >
          <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ px: 0.5, mb: 0.25 }}>
            <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.7rem', fontWeight: 600 }}>
              Full Horizon Overview ({fmtShortDate(minMs)} – {fmtShortDate(maxMs)}) — drag shaded lens or edges to inspect any window
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.68rem' }}>
              Peak: {overview.yMax.toFixed(1)} {spec?.chart_options?.y_unit || (String(spec?.chart_options?.y_label || '').match(/\(([^)]+)\)/)?.[1]) || 'MW'}
            </Typography>
          </Stack>
          <Box sx={{ position: 'relative', width: '100%', height: 92 }}>
            <svg
              ref={svgRef}
              viewBox="0 0 1000 92"
              preserveAspectRatio="none"
              onClick={handleOverviewClick}
              style={{
                width: '100%',
                height: '100%',
                display: 'block',
                cursor: 'crosshair',
                borderRadius: 6,
                background: isDark ? 'rgba(15,23,42,0.55)' : '#f8fafc',
                border: `1px solid ${isDark ? '#334155' : '#cbd5e1'}`,
              }}
            >
              {/* Peak envelope (subtle) */}
              <path
                d={buildPath(overview.clean, (b) => b.pPeak, overview.yMin, overview.yMax)}
                fill="none"
                stroke={isDark ? 'rgba(148,163,184,0.35)' : 'rgba(100,116,139,0.30)'}
                strokeWidth="1.2"
              />
              {/* Mean SCADA line across full 20-month horizon */}
              <path
                d={buildPath(overview.clean, (b) => b.pVal, overview.yMin, overview.yMax)}
                fill="none"
                stroke={isDark ? '#e2e8f0' : '#0f172a'}
                strokeWidth="1.6"
              />
              {/* Pure measured AMI segments (emerald) where telemetry exists */}
              {overview.amiCol && (
                <path
                  d={buildPath(overview.clean, (b) => b.aVal, overview.yMin, overview.yMax)}
                  fill="none"
                  stroke="#059669"
                  strokeWidth="2.4"
                />
              )}
              {/* Dimmed regions outside magnifying glass */}
              <rect x={0} y={0} width={Math.max(0, xLeft)} height={78} fill={isDark ? 'rgba(0,0,0,0.45)' : 'rgba(15,23,42,0.12)'} />
              <rect x={xRight} y={0} width={Math.max(0, 1000 - xRight)} height={78} fill={isDark ? 'rgba(0,0,0,0.45)' : 'rgba(15,23,42,0.12)'} />

              {/* Magnifying-glass selection window (draggable center) */}
              <rect
                x={xLeft}
                y={1}
                width={brushW}
                height={76}
                fill="rgba(2,132,199,0.18)"
                stroke="#0284c7"
                strokeWidth="2"
                style={{ cursor: 'grab' }}
                onPointerDown={(ev) => {
                  ev.stopPropagation();
                  dragRef.current = { mode: 'move', startX: ev.clientX, orig: [...windowMs] };
                }}
              />
              {/* Left resize handle */}
              <rect
                x={Math.max(0, xLeft - 5)}
                y={10}
                width={10}
                height={58}
                rx={3}
                fill="#0284c7"
                style={{ cursor: 'ew-resize' }}
                onPointerDown={(ev) => {
                  ev.stopPropagation();
                  dragRef.current = { mode: 'left', startX: ev.clientX, orig: [...windowMs] };
                }}
              />
              {/* Right resize handle */}
              <rect
                x={Math.min(990, xRight - 5)}
                y={10}
                width={10}
                height={58}
                rx={3}
                fill="#0284c7"
                style={{ cursor: 'ew-resize' }}
                onPointerDown={(ev) => {
                  ev.stopPropagation();
                  dragRef.current = { mode: 'right', startX: ev.clientX, orig: [...windowMs] };
                }}
              />
              {/* Month axis ticks */}
              {overview.ticks.map((tm, i) => {
                const tx = ((tm - minMs) / totalSpan) * 1000;
                const anchor = i === 0 ? 'start' : i === overview.ticks.length - 1 ? 'end' : 'middle';
                return (
                  <text
                    key={i}
                    x={tx}
                    y={89}
                    textAnchor={anchor}
                    fontSize="10"
                    fill={isDark ? '#94a3b8' : '#475569'}
                  >
                    {fmtMonthTick(tm, totalSpan)}
                  </text>
                );
              })}
            </svg>
          </Box>
        </Box>
      )}
    </Box>
  );
}
