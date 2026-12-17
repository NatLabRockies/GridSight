import { useEffect, useMemo, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import FormControl from '@mui/material/FormControl';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import DashboardIcon from '@mui/icons-material/Dashboard';
import MapIcon from '@mui/icons-material/Map';
import ViewAgendaIcon from '@mui/icons-material/ViewAgenda';
import GridViewIcon from '@mui/icons-material/GridView';
import SearchIcon from '@mui/icons-material/Search';

import { fetchChartOptions } from '../../lib/loaders.js';
import DualLensTimeSeriesChart from './DualLensTimeSeriesChart.jsx';

function _normOpts(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map((o) => (
    typeof o === 'object' && o !== null
      ? { value: String(o.value), label: String(o.label ?? o.value) }
      : { value: String(o), label: String(o) }
  ));
}

/**
 * Native domain-agnostic multi-dropdown bar for any chart widget declaring
 * `chartSpec.chart_options.selectors` (or legacy `entity_selector`).
 * Supports cascading dependent dropdowns automatically via `/options`.
 */
function WidgetSelectors({ widget, boardParams, project, scenario, onChangeParams }) {
  const opts = widget?.chartSpec?.chart_options || {};
  const hasSelectors = (Array.isArray(opts.selectors) && opts.selectors.length > 0) || !!opts.entity_selector;
  const extName = widget?.extName;
  const chartName = widget?.chartName || widget?.chartSpec?.name;

  const mergedParams = useMemo(() => ({
    ...(boardParams || {}),
    ...(widget?.params || {}),
    ...(widget?.entityId ? { entity_id: widget.entityId } : {}),
  }), [boardParams, widget?.params, widget?.entityId]);

  const paramsSig = useMemo(
    () => Object.keys(mergedParams).sort().map((k) => `${k}=${mergedParams[k]}`).join('&'),
    [mergedParams],
  );

  const [selectors, setSelectors] = useState([]);

  useEffect(() => {
    if (!hasSelectors || !extName || !chartName) {
      setSelectors([]);
      return;
    }
    let cancelled = false;
    fetchChartOptions(extName, chartName, { project, scenario, params: mergedParams })
      .then((res) => {
        if (cancelled || !res || res.error) return;
        const list = Array.isArray(res.selectors) && res.selectors.length > 0
          ? res.selectors
          : (Array.isArray(res.options) && res.options.length > 0
            ? [{ param: 'entity_id', label: res.label || 'Selection', options: res.options }]
            : []);
        setSelectors(list);

        // Auto-snap any param whose current value was filtered out by an upstream cascading selector
        const autoUpdates = {};
        let autoEntity = null;
        for (const s of list) {
          if (!Array.isArray(s.options) || s.options.length === 0) continue;
          const cur = s.param === 'entity_id' ? (widget?.entityId || mergedParams.entity_id || '') : (mergedParams[s.param] || '');
          if (cur && !s.options.some((o) => o.value === cur)) {
            const first = s.options[0];
            autoUpdates[s.param] = first.value;
            if (s.param === 'entity_id') autoEntity = first;
          }
        }
        if (Object.keys(autoUpdates).length > 0) {
          onChangeParams?.(autoUpdates, autoEntity);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [hasSelectors, extName, chartName, project, scenario, paramsSig]);

  if (!hasSelectors || selectors.length === 0) return null;

  return (
    <Stack direction="row" alignItems="center" spacing={1} flexWrap="wrap" useFlexGap>
      {selectors.map((sel) => {
        const sOpts = _normOpts(sel.options);
        if (sOpts.length === 0) return null;
        const curVal = sel.param === 'entity_id'
          ? (widget?.entityId || mergedParams.entity_id || sel.default || sOpts[0].value)
          : (mergedParams[sel.param] ?? sel.default ?? sOpts[0].value);
        const safeVal = sOpts.some((o) => o.value === curVal) ? curVal : sOpts[0].value;
        return (
          <Stack key={sel.param} direction="row" alignItems="center" spacing={0.5}>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600, fontSize: '0.72rem' }}>
              {sel.label}:
            </Typography>
            <FormControl size="small" sx={{ minWidth: 130, maxWidth: 320 }}>
              <Select
                value={safeVal}
                aria-label={sel.label}
                data-testid={`widget-selector-${widget.id}-${sel.param}`}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  const match = sOpts.find((o) => o.value === nextVal);
                  onChangeParams?.(
                    { [sel.param]: nextVal },
                    sel.param === 'entity_id' ? { value: nextVal, label: match?.label || nextVal } : null,
                  );
                }}
                sx={{
                  height: 28,
                  fontSize: '0.75rem',
                  fontWeight: 600,
                  '& .MuiSelect-select': { py: 0.25, px: 1.1 },
                }}
              >
                {sOpts.map((opt) => (
                  <MenuItem key={opt.value} value={opt.value} sx={{ fontSize: '0.78rem' }}>
                    {opt.label}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Stack>
        );
      })}
    </Stack>
  );
}

/**
 * Chapter/Board-level shared dropdown controls that drive multiple widgets
 * (including widgets from different extensions/datasets) in lockstep.
 */
function BoardSharedControls({ controls, controlValues, project, scenario, onChangeControl }) {
  const [resolvedMap, setResolvedMap] = useState({});
  const valuesSig = useMemo(
    () => Object.keys(controlValues || {}).sort().map((k) => `${k}=${controlValues[k]}`).join('&'),
    [controlValues],
  );

  useEffect(() => {
    if (!Array.isArray(controls) || controls.length === 0) return;
    let cancelled = false;
    for (const c of controls) {
      if (Array.isArray(c.options) && c.options.length > 0) continue;
      if (!c.extName || !c.chartName) continue;
      fetchChartOptions(c.extName, c.chartName, { project, scenario, params: controlValues })
        .then((res) => {
          if (cancelled || !res || res.error) return;
          const sel = (res.selectors || []).find((s) => s.param === c.param);
          const list = sel ? sel.options : res.options;
          if (Array.isArray(list)) {
            setResolvedMap((prev) => ({ ...prev, [c.param]: list }));
          }
        })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, [controls, project, scenario, valuesSig]);

  if (!Array.isArray(controls) || controls.length === 0) return null;

  return (
    <Paper
      elevation={0}
      square
      sx={{
        px: 2.5,
        py: 0.85,
        borderBottom: '1px solid',
        borderColor: 'divider',
        bgcolor: 'action.hover',
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 2,
        flexShrink: 0,
      }}
    >
      {controls.map((c) => {
        const sOpts = _normOpts(Array.isArray(c.options) && c.options.length > 0 ? c.options : resolvedMap[c.param]);
        if (sOpts.length === 0) return null;
        const curVal = controlValues?.[c.param] ?? c.default ?? sOpts[0].value;
        const safeVal = sOpts.some((o) => o.value === curVal) ? curVal : sOpts[0].value;
        return (
          <Stack key={c.param} direction="row" alignItems="center" spacing={0.75}>
            <Typography variant="caption" sx={{ fontWeight: 700, fontSize: '0.74rem', color: 'text.secondary' }}>
              {c.label}:
            </Typography>
            <FormControl size="small" sx={{ minWidth: 145, maxWidth: 320 }}>
              <Select
                value={safeVal}
                aria-label={c.label}
                data-testid={`board-control-${c.param}`}
                onChange={(e) => onChangeControl?.(c.param, e.target.value)}
                sx={{
                  height: 28,
                  fontSize: '0.76rem',
                  fontWeight: 600,
                  bgcolor: 'background.paper',
                  '& .MuiSelect-select': { py: 0.25, px: 1.2 },
                }}
              >
                {sOpts.map((opt) => (
                  <MenuItem key={opt.value} value={opt.value} sx={{ fontSize: '0.78rem' }}>
                    {opt.label}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Stack>
        );
      })}
    </Paper>
  );
}

/**
 * ChartBoardWorkspace — Pure Chart-Only (no-GIS) Dashboard & Story Widget Canvas.
 *
 * Sits at zIndex 1300 (strictly below StoryPlaybackPanel / ChartDock at 1400)
 * so Prev/Next and keyboard story playback remain usable across every chapter.
 */
export default function ChartBoardWorkspace({
  chartBoard,
  onChangeChartBoard,
  project = '',
  scenario = '',
  sidebarOffsetPx = 0,
}) {
  if (!chartBoard?.enabled) return null;

  const layout = chartBoard.layout === 'grid-2' ? 'grid-2' : 'stack';
  const widgets = chartBoard.widgets || [];

  const handleLayoutChange = (_, next) => {
    if (!next || !onChangeChartBoard) return;
    onChangeChartBoard({ ...chartBoard, layout: next });
  };

  const handleToggleLens = (widgetId) => {
    if (!onChangeChartBoard) return;
    onChangeChartBoard({
      ...chartBoard,
      widgets: widgets.map((w) => (
        w.id === widgetId
          ? { ...w, lens: { ...(w.lens || {}), enabled: !w.lens?.enabled } }
          : w
      )),
    });
  };

  const handleLensChange = (widgetId, nextLens) => {
    if (!onChangeChartBoard) return;
    onChangeChartBoard({
      ...chartBoard,
      widgets: widgets.map((w) => (
        w.id === widgetId
          ? { ...w, lens: { enabled: true, start: nextLens.start, end: nextLens.end } }
          : w
      )),
    });
  };

  const handleEntityChange = (widgetId, nextEntityId, nextEntityLabel) => {
    if (!onChangeChartBoard) return;
    onChangeChartBoard({
      ...chartBoard,
      widgets: widgets.map((w) => (
        w.id === widgetId
          ? { ...w, entityId: nextEntityId, entityName: nextEntityLabel || nextEntityId }
          : w
      )),
    });
  };

  const handleWidgetParamsChange = (widgetId, paramUpdates, entityUpdate) => {
    if (!onChangeChartBoard) return;
    onChangeChartBoard({
      ...chartBoard,
      widgets: widgets.map((w) => {
        if (w.id !== widgetId) return w;
        const nextParams = { ...(w.params || {}), ...(paramUpdates || {}) };
        return {
          ...w,
          params: nextParams,
          ...(entityUpdate ? { entityId: entityUpdate.value, entityName: entityUpdate.label } : {}),
        };
      }),
    });
  };

  const handleBoardControlChange = (param, value) => {
    if (!onChangeChartBoard) return;
    onChangeChartBoard({
      ...chartBoard,
      controlValues: { ...(chartBoard.controlValues || {}), [param]: String(value) },
    });
  };

  return (
    <Box
      data-testid="chart-board-workspace"
      sx={{
        position: 'fixed',
        top: 0,
        right: 0,
        bottom: 0,
        left: `${sidebarOffsetPx}px`,
        zIndex: 1300,
        bgcolor: 'background.default',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      {/* Top Workspace Header */}
      <Paper
        elevation={0}
        square
        sx={{
          px: 2.5,
          py: 1.25,
          borderBottom: '1px solid',
          borderColor: 'divider',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 2,
          flexShrink: 0,
        }}
      >
        <Stack direction="row" alignItems="center" spacing={1.25}>
          <DashboardIcon color="primary" fontSize="small" />
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
            {chartBoard.title || 'Chart Workspace (No-GIS Mode)'}
          </Typography>
          <Chip
            size="small"
            label={`${widgets.length} widget${widgets.length === 1 ? '' : 's'}`}
            variant="outlined"
            sx={{ height: 22, fontSize: '0.72rem' }}
          />
        </Stack>

        <Stack direction="row" alignItems="center" spacing={1.5}>
          <ToggleButtonGroup
            size="small"
            exclusive
            value={layout}
            onChange={handleLayoutChange}
            aria-label="Chart board layout"
          >
            <ToggleButton value="stack" aria-label="Stacked layout">
              <ViewAgendaIcon sx={{ fontSize: 16, mr: 0.5 }} />
              Stack
            </ToggleButton>
            <ToggleButton value="grid-2" aria-label="2-column grid layout">
              <GridViewIcon sx={{ fontSize: 16, mr: 0.5 }} />
              2-Column
            </ToggleButton>
          </ToggleButtonGroup>

          <Button
            size="small"
            variant="outlined"
            startIcon={<MapIcon />}
            onClick={() => onChangeChartBoard?.({ ...chartBoard, enabled: false })}
          >
            Map View
          </Button>
        </Stack>
      </Paper>

      {/* Optional Chapter-Level Shared Controls (drives multiple widgets / sources in lockstep) */}
      <BoardSharedControls
        controls={chartBoard.controls}
        controlValues={chartBoard.controlValues}
        project={project}
        scenario={scenario}
        onChangeControl={handleBoardControlChange}
      />

      {/* Scrollable Widget Canvas (extra bottom padding so StoryPlaybackPanel never covers last widget) */}
      <Box
        sx={{
          flex: 1,
          overflowY: 'auto',
          p: 2.5,
          pb: 14,
          display: 'grid',
          gridTemplateColumns: layout === 'grid-2' ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)',
          gap: 2.5,
          alignContent: 'start',
        }}
      >
        {widgets.length === 0 ? (
          <Paper variant="outlined" sx={{ p: 4, textAlign: 'center', gridColumn: '1 / -1' }}>
            <Typography variant="body1" color="text.secondary">
              No chart widgets configured on this board yet. Select a Story chapter or open charts from an extension.
            </Typography>
          </Paper>
        ) : (
          widgets.map((w) => (
            <Paper
              key={w.id}
              elevation={1}
              sx={{
                p: 2,
                borderRadius: 2,
                border: '1px solid',
                borderColor: 'divider',
                gridColumn: layout === 'grid-2' && w.colSpan === 2 ? '1 / -1' : 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: 1,
              }}
            >
              <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
                <Box>
                  <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                    {w.title}
                  </Typography>
                  {w.subtitle && (
                    <Typography variant="caption" color="text.secondary">
                      {w.subtitle}
                    </Typography>
                  )}
                </Box>
                <Stack direction="row" alignItems="center" spacing={1} flexWrap="wrap" useFlexGap sx={{ flexShrink: 0 }}>
                  <WidgetSelectors
                    widget={w}
                    boardParams={chartBoard.controlValues}
                    project={project}
                    scenario={scenario}
                    onChangeParams={(updates, entityUpd) => handleWidgetParamsChange(w.id, updates, entityUpd)}
                  />
                  <Chip
                    size="small"
                    icon={<SearchIcon sx={{ fontSize: '14px !important' }} />}
                    label={w.lens?.enabled ? 'Magnifying Glass ON' : 'Magnifying Glass'}
                    color={w.lens?.enabled ? 'primary' : 'default'}
                    variant={w.lens?.enabled ? 'filled' : 'outlined'}
                    onClick={() => handleToggleLens(w.id)}
                    sx={{ height: 24, fontSize: '0.72rem', cursor: 'pointer' }}
                  />
                </Stack>
              </Stack>

              <DualLensTimeSeriesChart
                widget={w}
                project={project}
                scenario={scenario}
                boardParams={chartBoard.controlValues}
                onLensChange={(nextLens) => handleLensChange(w.id, nextLens)}
              />
            </Paper>
          ))
        )}
      </Box>
    </Box>
  );
}
