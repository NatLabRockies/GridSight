import React, { useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Slider from '@mui/material/Slider';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import AirIcon from '@mui/icons-material/Air';
import RadarIcon from '@mui/icons-material/TrackChanges';
import LayersIcon from '@mui/icons-material/Layers';
import ScheduleIcon from '@mui/icons-material/Schedule';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import StorageIcon from '@mui/icons-material/Storage';
import ChartFrame from '../charts/ChartFrame.jsx';
import { openSyncedTab } from '../../lib/stateBus.js';
import {
  WEATHER_PRESETS,
  WEATHER_VARIABLES,
  getWeatherVariableMeta,
  quantizeNexradTimestamp,
} from '../../lib/weatherLayers.js';

/**
 * WeatherControlsPanel
 *
 * Interactive Weather & Extreme-Event Storm layer controls hosted inside
 * GridSight's native ChartFrame (draggable, resizable, collapsible, anchorable,
 * pop-out to separate window). Playback & scrubbing are driven by GridSight's
 * ONE unified Timeline / Animation controller so weather layers stay in lockstep
 * with PCM / distribution simulations.
 */
export default function WeatherControlsPanel({
  weatherState,
  onChangeWeatherState,
  onSelectPreset,
  onChangeStepMinutes,
  onOpenTimeline,
  availableCaches = [],
  nexradCachedTiles = 0,
  effectiveTimestampUtc = '',
  timelineModeLabel = 'Unified Timeline',
  loading = false,
  onClose,
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [cacheOpen, setCacheOpen] = useState(false);

  if (!weatherState?.panelOpen) return null;

  const varMeta = getWeatherVariableMeta(weatherState.weatherVariable);
  const snappedRadarTs = quantizeNexradTimestamp(effectiveTimestampUtc);
  const stepMinutes = Number(weatherState.stepMinutes || 60);
  const anchorMode = weatherState.anchorMode || 'floating';

  const update = (patch) => {
    onChangeWeatherState((prev) => ({ ...prev, ...patch }));
  };

  const headerExtras = (
    <Stack direction="row" alignItems="center" spacing={0.25}>
      <Tooltip title="Open unified Timeline / Animation controller">
        <IconButton
          size="small"
          onClick={onOpenTimeline}
          aria-label="Open Timeline controller"
        >
          <ScheduleIcon fontSize="small" />
        </IconButton>
      </Tooltip>
      <Tooltip title={collapsed ? 'Expand controls' : 'Collapse controls'}>
        <IconButton
          size="small"
          onClick={() => setCollapsed((c) => !c)}
          aria-label={collapsed ? 'Expand weather controls' : 'Collapse weather controls'}
        >
          {collapsed ? <ExpandMoreIcon fontSize="small" /> : <ExpandLessIcon fontSize="small" />}
        </IconButton>
      </Tooltip>
      <Tooltip title="Pop out to synced window">
        <IconButton
          size="small"
          onClick={() => openSyncedTab({ role: 'tray', label: 'Weather & Storm' })}
          aria-label="Pop out weather controls to separate window"
        >
          <OpenInNewIcon fontSize="small" />
        </IconButton>
      </Tooltip>
    </Stack>
  );

  return (
    <ChartFrame
      frameKey="weather-controls"
      title="Weather & Storm"
      anchorMode={anchorMode}
      onAnchorChange={(nextMode) => update({ anchorMode: nextMode })}
      onClose={onClose}
      headerExtras={headerExtras}
      initialFloatPosition={{ x: Math.max(24, (typeof window !== 'undefined' ? window.innerWidth : 1280) - 390), y: 72 }}
      initialFloatSize={{ w: 365, h: collapsed ? 56 : 580 }}
    >
      <Collapse in={!collapsed} unmountOnExit={false}>
        <Box sx={{ p: 1.75, overflowY: 'auto', height: '100%' }}>
          {/* Unified Timeline Status & Resolution Link */}
          <Box
            sx={{
              p: 1.15,
              mb: 1.25,
              borderRadius: 1.5,
              bgcolor: 'action.hover',
              border: '1px solid',
              borderColor: 'divider',
            }}
          >
            <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 0.5 }}>
              <Typography variant="caption" fontWeight={600} color="text.secondary">
                {timelineModeLabel}
              </Typography>
              <Button
                size="small"
                variant="outlined"
                startIcon={<ScheduleIcon sx={{ fontSize: 14 }} />}
                onClick={onOpenTimeline}
                sx={{ py: 0.15, px: 1, fontSize: '0.7rem', textTransform: 'none', minHeight: 24 }}
              >
                Timeline
              </Button>
            </Stack>
            <Stack direction="row" alignItems="center" justifyContent="space-between">
              <Typography variant="caption" sx={{ fontFamily: 'monospace', fontSize: '0.72rem' }}>
                {effectiveTimestampUtc || 'Select a preset or scenario'}
              </Typography>
              <Stack direction="row" spacing={0.4}>
                {[5, 15, 60].map((mins) => (
                  <Chip
                    key={mins}
                    size="small"
                    label={mins === 60 ? '1h' : `${mins}m`}
                    color={stepMinutes === mins ? 'primary' : 'default'}
                    variant={stepMinutes === mins ? 'filled' : 'outlined'}
                    onClick={() => onChangeStepMinutes?.(mins)}
                    sx={{ height: 20, fontSize: '0.68rem' }}
                  />
                ))}
              </Stack>
            </Stack>
          </Box>

          {/* One-click Historical Event Presets */}
          <Typography variant="overline" color="text.secondary" sx={{ display: 'block', lineHeight: 1.4 }}>
            Historical Event Presets
          </Typography>
          <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap sx={{ mb: 1.25, mt: 0.5 }}>
            {WEATHER_PRESETS.map((preset) => {
              const active = weatherState.activePreset === preset.id;
              return (
                <Chip
                  key={preset.id}
                  size="small"
                  label={preset.shortName}
                  color={active ? 'primary' : 'default'}
                  variant={active ? 'filled' : 'outlined'}
                  onClick={() => onSelectPreset(preset)}
                  disabled={loading}
                />
              );
            })}
          </Stack>

          <Divider sx={{ my: 1 }} />

          {/* Layer 1: IEM Historical NEXRAD Radar (Locally Cached) */}
          <Stack direction="row" alignItems="center" justifyContent="space-between">
            <Stack direction="row" alignItems="center" spacing={0.75}>
              <RadarIcon fontSize="small" color={weatherState.radarEnabled ? 'primary' : 'disabled'} />
              <Typography variant="body2" fontWeight={600}>
                NEXRAD Storm Radar
              </Typography>
            </Stack>
            <Switch
              size="small"
              checked={!!weatherState.radarEnabled}
              onChange={(e) => update({ radarEnabled: e.target.checked })}
            />
          </Stack>
          {weatherState.radarEnabled && (
            <Box sx={{ pl: 1, pr: 0.5, pt: 0.5, pb: 0.75 }}>
              <Stack direction="row" justifyContent="space-between" alignItems="center">
                <Typography variant="caption" color="text.secondary">
                  Radar Opacity
                </Typography>
                <Typography variant="caption" sx={{ fontFamily: 'monospace' }}>
                  {Math.round((weatherState.radarOpacity ?? 0.65) * 100)}%
                </Typography>
              </Stack>
              <Slider
                size="small"
                min={0.1}
                max={1.0}
                step={0.05}
                value={weatherState.radarOpacity ?? 0.65}
                onChange={(_, v) => update({ radarOpacity: Number(v) })}
              />
              <Stack direction="row" justifyContent="space-between" alignItems="center">
                <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace', fontSize: '0.68rem' }}>
                  5m UTC: {snappedRadarTs || '—'}
                </Typography>
                <Typography variant="caption" color="success.main" sx={{ fontSize: '0.68rem' }}>
                  Disk cache: {nexradCachedTiles} tiles
                </Typography>
              </Stack>
            </Box>
          )}

          <Divider sx={{ my: 1 }} />

          {/* Layer 2: Mesh / County Choropleth */}
          <Stack direction="row" alignItems="center" justifyContent="space-between">
            <Stack direction="row" alignItems="center" spacing={0.75}>
              <LayersIcon fontSize="small" color={weatherState.choroplethEnabled ? 'primary' : 'disabled'} />
              <Typography variant="body2" fontWeight={600}>
                Mesh / County Choropleth
              </Typography>
            </Stack>
            <Switch
              size="small"
              checked={!!weatherState.choroplethEnabled}
              onChange={(e) => update({ choroplethEnabled: e.target.checked })}
            />
          </Stack>

          {weatherState.choroplethEnabled && (
            <Stack spacing={1} sx={{ mt: 1, pl: 0.5 }}>
              <FormControl size="small" fullWidth>
                <InputLabel>Variable</InputLabel>
                <Select
                  label="Variable"
                  value={weatherState.weatherVariable || 'cum_snowfall_cm'}
                  onChange={(e) => update({ weatherVariable: e.target.value })}
                  MenuProps={{ sx: { zIndex: 1600 } }}
                >
                  {WEATHER_VARIABLES.map((v) => (
                    <MenuItem key={v.id} value={v.id}>
                      {v.label} ({v.unit})
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>

              <Box>
                <Box
                  sx={{
                    height: 10,
                    borderRadius: 1,
                    background: varMeta.legendGradient,
                    border: '1px solid',
                    borderColor: 'divider',
                  }}
                />
                <Stack direction="row" justifyContent="space-between" sx={{ mt: 0.25 }}>
                  <Typography variant="caption" color="text.secondary">
                    {varMeta.domain[0]} {varMeta.unit}
                  </Typography>
                  {varMeta.highlightFreezingFront && (
                    <Typography variant="caption" sx={{ color: '#00e5ff', fontWeight: 600 }}>
                      0 °C / 32 °F Front
                    </Typography>
                  )}
                  <Typography variant="caption" color="text.secondary">
                    {varMeta.domain[1]} {varMeta.unit}
                  </Typography>
                </Stack>
              </Box>

              <Box>
                <Stack direction="row" justifyContent="space-between">
                  <Typography variant="caption" color="text.secondary">
                    Choropleth Opacity
                  </Typography>
                  <Typography variant="caption" sx={{ fontFamily: 'monospace' }}>
                    {Math.round((weatherState.choroplethOpacity ?? 0.55) * 100)}%
                  </Typography>
                </Stack>
                <Slider
                  size="small"
                  min={0.1}
                  max={0.95}
                  step={0.05}
                  value={weatherState.choroplethOpacity ?? 0.55}
                  onChange={(_, v) => update({ choroplethOpacity: Number(v) })}
                />
              </Box>

              <FormControlLabel
                control={
                  <Switch
                    size="small"
                    checked={!!weatherState.choroplethExtruded}
                    onChange={(e) => update({ choroplethExtruded: e.target.checked })}
                  />
                }
                label={<Typography variant="caption">3D Extrusion</Typography>}
              />
            </Stack>
          )}

          <Divider sx={{ my: 1 }} />

          {/* Layer 3: Animated Wind Streamlines */}
          <Stack direction="row" alignItems="center" justifyContent="space-between">
            <Stack direction="row" alignItems="center" spacing={0.75}>
              <AirIcon fontSize="small" color={weatherState.windStreamlinesEnabled ? 'primary' : 'disabled'} />
              <Typography variant="body2" fontWeight={600}>
                Animated Wind Streamlines
              </Typography>
            </Stack>
            <Switch
              size="small"
              checked={!!weatherState.windStreamlinesEnabled}
              onChange={(e) => update({ windStreamlinesEnabled: e.target.checked })}
            />
          </Stack>

          <Divider sx={{ my: 1.25 }} />

          {/* Region & Mesh Controls */}
          <Stack spacing={1}>
            <FormControl size="small" fullWidth>
              <InputLabel>Weather Region</InputLabel>
              <Select
                label="Weather Region"
                value={weatherState.weatherRegion || ''}
                onChange={(e) => update({ weatherRegion: e.target.value })}
                MenuProps={{ sx: { zIndex: 1600 } }}
              >
                <MenuItem value="">
                  <em>None</em>
                </MenuItem>
                {WEATHER_PRESETS.map((p) => (
                  <MenuItem key={p.region} value={p.region}>
                    {p.name}
                  </MenuItem>
                ))}
                {availableCaches
                  .filter((c) => !WEATHER_PRESETS.some((p) => p.region === c.region))
                  .map((c) => (
                    <MenuItem key={c.region} value={c.region}>
                      {c.region} ({c.location_count} locs)
                    </MenuItem>
                  ))}
              </Select>
            </FormControl>

            <Stack direction="row" spacing={1}>
              <FormControl size="small" sx={{ flex: 1 }}>
                <InputLabel>Mesh Res</InputLabel>
                <Select
                  label="Mesh Res"
                  value={weatherState.meshResolution ?? 6}
                  onChange={(e) => update({ meshResolution: Number(e.target.value) })}
                  MenuProps={{ sx: { zIndex: 1600 } }}
                >
                  {[4, 5, 6, 7, 8].map((r) => (
                    <MenuItem key={r} value={r}>
                      H3 / Grid Res {r}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
              <TextField
                size="small"
                label="Window Start"
                placeholder="YYYY-MM-DD"
                value={weatherState.cumulativeWindowStart || ''}
                onChange={(e) => update({ cumulativeWindowStart: e.target.value })}
                sx={{ flex: 1.2 }}
              />
            </Stack>

            {/* Compact Collapsible Local Cache Summary */}
            <Box sx={{ pt: 0.5 }}>
              <Stack
                direction="row"
                alignItems="center"
                justifyContent="space-between"
                onClick={() => setCacheOpen((v) => !v)}
                sx={{ cursor: 'pointer', userSelect: 'none' }}
              >
                <Stack direction="row" alignItems="center" spacing={0.5}>
                  <StorageIcon sx={{ fontSize: 14, color: 'text.secondary' }} />
                  <Typography variant="caption" color="text.secondary" fontWeight={600}>
                    Local Cache ({availableCaches.length} regions · {nexradCachedTiles} radar tiles)
                  </Typography>
                </Stack>
                {cacheOpen ? <ExpandLessIcon fontSize="small" /> : <ExpandMoreIcon fontSize="small" />}
              </Stack>
              <Collapse in={cacheOpen}>
                <Stack spacing={0.5} sx={{ mt: 0.75, pl: 0.5 }}>
                  {availableCaches.length === 0 ? (
                    <Typography variant="caption" color="text.secondary">
                      No cached regions yet. Click a preset above to load.
                    </Typography>
                  ) : (
                    availableCaches.map((c) => (
                      <Typography key={c.region} variant="caption" sx={{ fontFamily: 'monospace', fontSize: '0.68rem' }}>
                        {c.region} · {c.location_count} locs · {(c.start_utc || '').slice(0, 10)} → {(c.end_utc || '').slice(0, 10)}
                      </Typography>
                    ))
                  )}
                </Stack>
              </Collapse>
            </Box>
          </Stack>
        </Box>
      </Collapse>
    </ChartFrame>
  );
}
