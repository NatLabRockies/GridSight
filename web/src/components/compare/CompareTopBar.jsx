import React, { useEffect, useRef, useState } from "react";
import {
  Box,
  Button,
  Chip,
  Divider,
  FormControl,
  IconButton,
  ListSubheader,
  Menu,
  MenuItem,
  Paper,
  Select,
  Slider,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from "@mui/material";
import { apiFetch } from "../../lib/apiFetch.js";
import AddIcon from "@mui/icons-material/Add";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ChevronLeftIcon from "@mui/icons-material/ChevronLeft";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import CloseIcon from "@mui/icons-material/Close";
import CompareIcon from "@mui/icons-material/Compare";
import FitScreenIcon from "@mui/icons-material/FitScreen";
import GridViewIcon from "@mui/icons-material/GridView";
import LayersIcon from "@mui/icons-material/Layers";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import PauseIcon from "@mui/icons-material/Pause";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import ScheduleIcon from "@mui/icons-material/Schedule";
import StarIcon from "@mui/icons-material/Star";
import StarBorderIcon from "@mui/icons-material/StarBorder";
import TableChartIcon from "@mui/icons-material/TableChart";
import {
  ALIGNMENT_MODES,
  DELTA_FLAVORS,
  GEN_DELTA_METRICS,
  GRID_LAYOUT_PRESETS,
  TX_DELTA_METRICS,
  WINDOW_PRESETS,
} from "../../lib/compareStyling.js";

const SLOT_ACCENTS = ["#38bdf8", "#fb923c", "#a78bfa", "#34d399", "#f472b6", "#facc15"];

export default function CompareTopBar({
  onExit,
  catalogScenarios,
  stressWindowsMap,
  slots,
  baselineSlotId,
  targetSlotId,
  onSelectBaseline,
  onSelectTarget,
  onUpdateSlot,
  onAddSlot,
  onRemoveSlot,
  layoutMode,
  onLayoutModeChange,
  gridPreset = "even",
  onGridPresetChange,
  onAddTile,
  onAddTileFromPerspective,
  tileCount = 0,
  alignment,
  onAlignmentChange,
  aggMode,
  onAggModeChange,
  stepIndex,
  totalSteps,
  alignedLabel,
  playing,
  onStepIndexChange,
  onTogglePlaying,
  deltaFlavor,
  onDeltaFlavorChange,
  alphaFloor,
  onAlphaFloorChange,
  showGenerators,
  onToggleGenerators,
  genMetric,
  onGenMetricChange,
  showTransmission,
  onToggleTransmission,
  txMetric,
  onTxMetricChange,
  genRadiusMult = 1,
  onGenRadiusMultChange,
  txWidthMult = 1,
  onTxWidthMultChange,
  scorecardOpen,
  onToggleScorecard,
  onFitBounds,
  poppedOutSlots = null,
  onRecallPopout,
}) {
  const showTargetSelector = (layoutMode === "delta" || layoutMode === "swipe") && slots.length > 2;

  // Smooth local scrubber value so dragging never starves/aborts backend fetches.
  const [draftStep, setDraftStep] = useState(stepIndex);
  const draggingRef = useRef(false);
  const debounceTimerRef = useRef(null);
  const maxStep = Math.max(0, (totalSteps || 0) - 1);

  const [addTileAnchor, setAddTileAnchor] = useState(null);
  const [savedPerspectives, setSavedPerspectives] = useState([]);

  const handleOpenAddTileMenu = (e) => {
    if (!onAddTileFromPerspective) {
      onAddTile?.();
      return;
    }
    setAddTileAnchor(e.currentTarget);
    apiFetch("/api/perspectives", { name: "listPerspectivesForAddTile" })
      .then((res) => {
        const list = Array.isArray(res) ? res : res?.perspectives || [];
        const single = list.filter((p) => {
          const vs = p?.view_state || {};
          return !vs.compare?.active && vs.scenario?.project && vs.scenario?.scenario;
        });
        setSavedPerspectives(single);
      })
      .catch(() => setSavedPerspectives([]));
  };

  useEffect(() => {
    if (!draggingRef.current) setDraftStep(stepIndex);
  }, [stepIndex]);

  useEffect(() => () => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
  }, []);

  const commitStep = (val) => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const clamped = Math.max(0, Math.min(maxStep, Math.round(Number(val) || 0)));
    setDraftStep(clamped);
    onStepIndexChange(clamped);
  };

  const handleSliderChange = (_, rawVal) => {
    draggingRef.current = true;
    const next = Math.max(0, Math.min(maxStep, Math.round(Number(rawVal) || 0)));
    setDraftStep(next);
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      onStepIndexChange(next);
    }, 150);
  };

  const handleSliderCommit = (_, rawVal) => {
    draggingRef.current = false;
    commitStep(rawVal);
  };

  return (
    <Paper
      square
      elevation={3}
      sx={{
        borderBottom: "1px solid",
        borderColor: "divider",
        px: 1.5,
        py: 1,
        display: "flex",
        flexDirection: "column",
        gap: 1,
        zIndex: 30,
      }}
    >
      {/* Row 1: Mode, Alignment, Visual Flavor, Layer Metrics, Actions */}
      <Box sx={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 1 }}>
        {onExit && (
          <Tooltip title="Return to single-scenario map">
            <Button
              size="small"
              variant="outlined"
              color="inherit"
              startIcon={<ArrowBackIcon fontSize="small" />}
              onClick={onExit}
              sx={{ textTransform: "none", py: 0.35 }}
            >
              Exit Compare
            </Button>
          </Tooltip>
        )}

        <ToggleButtonGroup
          size="small"
          exclusive
          value={layoutMode}
          onChange={(_, v) => v && onLayoutModeChange(v)}
          sx={{ "& .MuiToggleButton-root": { py: 0.35, px: 1, fontSize: "0.73rem", textTransform: "none", gap: 0.5 } }}
        >
          <ToggleButton value="delta">
            <LayersIcon sx={{ fontSize: 15 }} />
            Delta (B − A)
          </ToggleButton>
          <ToggleButton value="swipe">
            <CompareIcon sx={{ fontSize: 15 }} />
            Curtain (A | B)
          </ToggleButton>
          <ToggleButton value="grid">
            <GridViewIcon sx={{ fontSize: 15 }} />
            N-Way Grid
          </ToggleButton>
        </ToggleButtonGroup>

        {layoutMode === "grid" && onGridPresetChange && (
          <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
            <ToggleButtonGroup
              size="small"
              exclusive
              value={gridPreset}
              onChange={(_, v) => v && onGridPresetChange(v)}
              sx={{ "& .MuiToggleButton-root": { py: 0.35, px: 0.8, fontSize: "0.7rem", textTransform: "none" } }}
            >
              {GRID_LAYOUT_PRESETS.map((p) => (
                <ToggleButton key={p.id} value={p.id}>
                  {p.label}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
            {onAddTile && tileCount < 9 && (
              <>
                <Tooltip title="Add a tile from a saved Perspective or clone a scenario slice">
                  <Button
                    size="small"
                    variant="outlined"
                    startIcon={<AddIcon sx={{ fontSize: 14 }} />}
                    onClick={handleOpenAddTileMenu}
                    sx={{ textTransform: "none", py: 0.3, px: 0.85, fontSize: "0.72rem" }}
                  >
                    Tile
                  </Button>
                </Tooltip>
                <Menu
                  anchorEl={addTileAnchor}
                  open={Boolean(addTileAnchor)}
                  onClose={() => setAddTileAnchor(null)}
                  slotProps={{ paper: { sx: { minWidth: 250, maxHeight: 380 } } }}
                >
                  <MenuItem
                    onClick={() => {
                      setAddTileAnchor(null);
                      onAddTile?.();
                    }}
                    sx={{ fontSize: "0.8rem", fontWeight: 600 }}
                  >
                    + New Tile from Active Slice
                  </MenuItem>
                  <Divider />
                  <ListSubheader sx={{ fontSize: "0.7rem", lineHeight: "26px" }}>
                    Add from Saved Perspective
                  </ListSubheader>
                  {savedPerspectives.length === 0 ? (
                    <MenuItem disabled sx={{ fontSize: "0.75rem" }}>
                      No single-scenario perspectives saved yet
                    </MenuItem>
                  ) : (
                    savedPerspectives.map((p) => {
                      const scen = p.view_state?.scenario;
                      return (
                        <MenuItem
                          key={p.id}
                          onClick={() => {
                            setAddTileAnchor(null);
                            onAddTileFromPerspective?.(p);
                          }}
                          sx={{ display: "flex", flexDirection: "column", alignItems: "flex-start", py: 0.6 }}
                        >
                          <Typography variant="caption" sx={{ fontWeight: 600 }}>
                            {p.name}
                          </Typography>
                          {scen && (
                            <Typography variant="caption" sx={{ fontSize: "0.66rem", color: "text.secondary" }}>
                              {scen.project} / {scen.scenario}
                            </Typography>
                          )}
                        </MenuItem>
                      );
                    })
                  )}
                </Menu>
              </>
            )}
          </Box>
        )}

        <FormControl size="small" sx={{ minWidth: 140 }}>
          <Select
            value={alignment}
            onChange={(e) => onAlignmentChange(e.target.value)}
            sx={{ fontSize: "0.75rem", "& .MuiSelect-select": { py: 0.5 } }}
          >
            {ALIGNMENT_MODES.map((m) => (
              <MenuItem key={m.id} value={m.id} sx={{ fontSize: "0.78rem" }}>
                {m.label}
              </MenuItem>
            ))}
          </Select>
        </FormControl>

        {alignment === "summary" ? (
          <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
            <ToggleButtonGroup
              size="small"
              exclusive
              value={aggMode}
              onChange={(_, v) => v && onAggModeChange(v)}
              sx={{ "& .MuiToggleButton-root": { py: 0.35, px: 0.85, fontSize: "0.72rem", textTransform: "none" } }}
            >
              <ToggleButton value="mean">Mean</ToggleButton>
              <ToggleButton value="peak">Peak</ToggleButton>
              <ToggleButton value="sum">Sum</ToggleButton>
            </ToggleButtonGroup>
            <Tooltip title="Switch to hourly Sun–Sat timeline scrubbing">
              <Button
                size="small"
                variant="outlined"
                startIcon={<ScheduleIcon sx={{ fontSize: 14 }} />}
                onClick={() => onAlignmentChange("sun_sat_window")}
                sx={{ textTransform: "none", py: 0.3, px: 0.85, fontSize: "0.72rem" }}
              >
                Timeline
              </Button>
            </Tooltip>
          </Box>
        ) : (
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 0.5,
              px: 0.85,
              py: 0.2,
              borderRadius: 1,
              border: "1px solid",
              borderColor: "divider",
              minWidth: 270,
            }}
          >
            <Tooltip title={playing ? "Pause" : "Play hourly scrub"}>
              <span>
                <IconButton size="small" onClick={onTogglePlaying} disabled={maxStep <= 0} sx={{ p: 0.3 }}>
                  {playing ? <PauseIcon fontSize="small" /> : <PlayArrowIcon fontSize="small" />}
                </IconButton>
              </span>
            </Tooltip>
            <IconButton
              size="small"
              onClick={() => commitStep(draftStep - 1)}
              disabled={maxStep <= 0 || draftStep <= 0}
              sx={{ p: 0.25 }}
              aria-label="Previous hour"
            >
              <ChevronLeftIcon fontSize="small" />
            </IconButton>
            <Slider
              size="small"
              min={0}
              max={Math.max(1, maxStep)}
              value={Math.min(draftStep, Math.max(1, maxStep))}
              onChange={handleSliderChange}
              onChangeCommitted={handleSliderCommit}
              disabled={maxStep <= 0}
              sx={{ width: 120, mx: 0.5 }}
            />
            <IconButton
              size="small"
              onClick={() => commitStep(draftStep + 1)}
              disabled={maxStep <= 0 || draftStep >= maxStep}
              sx={{ p: 0.25 }}
              aria-label="Next hour"
            >
              <ChevronRightIcon fontSize="small" />
            </IconButton>
            <Typography variant="caption" sx={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", ml: 0.25 }}>
              {draggingRef.current
                ? `Hour +${draftStep}h / ${totalSteps}`
                : alignedLabel || `Step ${draftStep + 1}/${Math.max(1, totalSteps)}`}
            </Typography>
          </Box>
        )}

        <FormControl size="small" sx={{ minWidth: 145 }}>
          <Select
            value={deltaFlavor}
            onChange={(e) => onDeltaFlavorChange(e.target.value)}
            sx={{ fontSize: "0.75rem", "& .MuiSelect-select": { py: 0.5 } }}
          >
            {DELTA_FLAVORS.map((f) => (
              <MenuItem key={f.id} value={f.id} sx={{ fontSize: "0.78rem" }}>
                {f.label}
              </MenuItem>
            ))}
          </Select>
        </FormControl>

        {deltaFlavor === "alpha_emphasis" && (
          <Tooltip title="Minimum opacity for unchanged assets (0 = hidden, 120 = visible ghost)">
            <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, minWidth: 118 }}>
              <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: "nowrap" }}>
                Dim {alphaFloor}
              </Typography>
              <Slider
                size="small"
                min={0}
                max={120}
                value={alphaFloor}
                onChange={(_, v) => onAlphaFloorChange(Number(v))}
                sx={{ width: 68 }}
              />
            </Box>
          </Tooltip>
        )}

        {/* Per-layer toggles & metrics */}
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
          <Chip
            size="small"
            label="Gen"
            color={showGenerators ? "primary" : "default"}
            variant={showGenerators ? "filled" : "outlined"}
            onClick={onToggleGenerators}
            sx={{ height: 24, fontSize: "0.7rem" }}
          />
          {showGenerators && (
            <FormControl size="small" sx={{ minWidth: 130 }}>
              <Select
                value={genMetric}
                onChange={(e) => onGenMetricChange(e.target.value)}
                sx={{ fontSize: "0.73rem", "& .MuiSelect-select": { py: 0.45 } }}
              >
                {GEN_DELTA_METRICS.map((m) => (
                  <MenuItem key={m.id} value={m.id} sx={{ fontSize: "0.76rem" }}>
                    {m.label}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          )}
          {showGenerators && onGenRadiusMultChange && (
            <Tooltip title="Generator radius scale (all tiles; per-tile overrides in ⚙ Configure Tile)">
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, minWidth: 104 }}>
                <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: "nowrap", fontSize: "0.68rem" }}>
                  ⌀ {Number(genRadiusMult).toFixed(1)}×
                </Typography>
                <Slider
                  size="small"
                  min={0.25}
                  max={6}
                  step={0.05}
                  value={Number(genRadiusMult) || 1}
                  onChange={(_, v) => onGenRadiusMultChange(Number(v))}
                  onDoubleClick={() => onGenRadiusMultChange(1)}
                  sx={{ width: 60 }}
                  aria-label="Generator radius scale"
                />
              </Box>
            </Tooltip>
          )}

          <Chip
            size="small"
            label="Tx"
            color={showTransmission ? "primary" : "default"}
            variant={showTransmission ? "filled" : "outlined"}
            onClick={onToggleTransmission}
            sx={{ height: 24, fontSize: "0.7rem", ml: 0.5 }}
          />
          {showTransmission && (
            <FormControl size="small" sx={{ minWidth: 128 }}>
              <Select
                value={txMetric}
                onChange={(e) => onTxMetricChange(e.target.value)}
                sx={{ fontSize: "0.73rem", "& .MuiSelect-select": { py: 0.45 } }}
              >
                {TX_DELTA_METRICS.map((m) => (
                  <MenuItem key={m.id} value={m.id} sx={{ fontSize: "0.76rem" }}>
                    {m.label}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          )}
          {showTransmission && onTxWidthMultChange && (
            <Tooltip title="Transmission line width scale (all tiles; per-tile overrides in ⚙ Configure Tile)">
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, minWidth: 104 }}>
                <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: "nowrap", fontSize: "0.68rem" }}>
                  ═ {Number(txWidthMult).toFixed(1)}×
                </Typography>
                <Slider
                  size="small"
                  min={0.25}
                  max={6}
                  step={0.05}
                  value={Number(txWidthMult) || 1}
                  onChange={(_, v) => onTxWidthMultChange(Number(v))}
                  onDoubleClick={() => onTxWidthMultChange(1)}
                  sx={{ width: 60 }}
                  aria-label="Transmission width scale"
                />
              </Box>
            </Tooltip>
          )}
        </Box>

        <Box sx={{ ml: "auto", display: "flex", alignItems: "center", gap: 0.75 }}>
          <Tooltip title="Fit map to data extent">
            <IconButton size="small" onClick={onFitBounds}>
              <FitScreenIcon fontSize="small" />
            </IconButton>
          </Tooltip>
          <Button
            size="small"
            variant={scorecardOpen ? "contained" : "outlined"}
            startIcon={<TableChartIcon fontSize="small" />}
            onClick={onToggleScorecard}
            sx={{ textTransform: "none", py: 0.35 }}
          >
            Scorecard
          </Button>
        </Box>
      </Box>

      {/* Row 2: N-Way ScenarioSlice Slot Manager */}
      <Box sx={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 0.75 }}>
        {slots.map((slot, idx) => {
          const isBase = slot.slot_id === baselineSlotId;
          const isTarget = slot.slot_id === targetSlotId;
          const accent = SLOT_ACCENTS[idx % SLOT_ACCENTS.length];
          const winKey = `${slot.project}::${slot.scenario}`;
          const detectedWins = stressWindowsMap[winKey]?.windows || {};
          const scenVal = slot.project && slot.scenario ? `${slot.project}::${slot.scenario}` : "";

          return (
            <Box
              key={slot.slot_id}
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 0.5,
                px: 0.75,
                py: 0.35,
                borderRadius: 1,
                border: "1px solid",
                borderColor: isBase ? "warning.main" : isTarget && showTargetSelector ? "info.main" : "divider",
                bgcolor: isBase ? "rgba(250, 204, 21, 0.08)" : "action.hover",
              }}
            >
              <Box sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: accent, flexShrink: 0 }} />
              <Tooltip title={isBase ? "Baseline (A)" : "Set as Baseline (A)"}>
                <IconButton
                  size="small"
                  onClick={() => onSelectBaseline(slot.slot_id)}
                  sx={{ p: 0.2 }}
                >
                  {isBase ? (
                    <StarIcon sx={{ fontSize: 15, color: "warning.main" }} />
                  ) : (
                    <StarBorderIcon sx={{ fontSize: 15, color: "text.secondary" }} />
                  )}
                </IconButton>
              </Tooltip>

              {showTargetSelector && !isBase && (
                <Chip
                  size="small"
                  label="B"
                  color={isTarget ? "info" : "default"}
                  variant={isTarget ? "filled" : "outlined"}
                  onClick={() => onSelectTarget(slot.slot_id)}
                  sx={{ height: 18, fontSize: "0.65rem", "& .MuiChip-label": { px: 0.6 } }}
                />
              )}

              <FormControl size="small" sx={{ minWidth: 165 }}>
                <Select
                  value={scenVal}
                  displayEmpty
                  onChange={(e) => {
                    const [project, scenario] = String(e.target.value).split("::");
                    const matched = catalogScenarios.find(
                      (c) => c.project === project && c.scenario === scenario,
                    );
                    onUpdateSlot(slot.slot_id, {
                      project,
                      scenario,
                      label: matched?.scenario_display_name || scenario,
                    });
                  }}
                  sx={{ fontSize: "0.73rem", "& .MuiSelect-select": { py: 0.3, px: 0.75 } }}
                >
                  <MenuItem value="" disabled sx={{ fontSize: "0.75rem" }}>
                    Select scenario…
                  </MenuItem>
                  {catalogScenarios.map((c) => {
                    const k = `${c.project}::${c.scenario}`;
                    return (
                      <MenuItem key={k} value={k} sx={{ fontSize: "0.75rem" }}>
                        {c.project} / {c.scenario} ({c.stage})
                      </MenuItem>
                    );
                  })}
                </Select>
              </FormControl>

              <FormControl size="small" sx={{ minWidth: 150 }}>
                <Select
                  value={slot.window_preset || "full"}
                  onChange={(e) => {
                    const preset = e.target.value;
                    const suffix =
                      preset === "full"
                        ? ""
                        : ` (${preset.replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase())})`;
                    onUpdateSlot(slot.slot_id, {
                      window_preset: preset,
                      start_ts: null,
                      end_ts: null,
                      label: `${slot.scenario}${suffix}`,
                    });
                  }}
                  sx={{ fontSize: "0.72rem", "& .MuiSelect-select": { py: 0.3, px: 0.75 } }}
                >
                  {WINDOW_PRESETS.map((p) => {
                    const hit = detectedWins[p.id];
                    const dateHint = hit?.start_ts ? ` · ${String(hit.start_ts).slice(5, 10)}` : "";
                    return (
                      <MenuItem key={p.id} value={p.id} sx={{ fontSize: "0.74rem" }}>
                        {p.label}
                        {dateHint}
                      </MenuItem>
                    );
                  })}
                </Select>
              </FormControl>

              {poppedOutSlots?.has(slot.slot_id) && (
                <Tooltip title="Popped out to another browser window — click to return pane here">
                  <Chip
                    size="small"
                    icon={<OpenInNewIcon sx={{ fontSize: 12 }} />}
                    label="External"
                    color="primary"
                    variant="outlined"
                    onClick={() => onRecallPopout?.(slot.slot_id)}
                    sx={{ height: 20, fontSize: "0.66rem", "& .MuiChip-label": { px: 0.6 } }}
                  />
                </Tooltip>
              )}

              {slots.length > 2 && (
                <IconButton
                  size="small"
                  onClick={() => onRemoveSlot(slot.slot_id)}
                  sx={{ p: 0.2 }}
                  aria-label="Remove slot"
                >
                  <CloseIcon sx={{ fontSize: 14 }} />
                </IconButton>
              )}
            </Box>
          );
        })}

        {slots.length < 6 && (
          <Button
            size="small"
            variant="outlined"
            startIcon={<AddIcon fontSize="small" />}
            onClick={onAddSlot}
            sx={{ textTransform: "none", py: 0.35, fontSize: "0.74rem" }}
          >
            Add Slice ({slots.length}/6)
          </Button>
        )}
      </Box>
    </Paper>
  );
}
