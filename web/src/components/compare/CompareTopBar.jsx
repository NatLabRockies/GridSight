import React from "react";
import {
  Box,
  Button,
  Chip,
  FormControl,
  IconButton,
  MenuItem,
  Paper,
  Select,
  Slider,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import CloseIcon from "@mui/icons-material/Close";
import CompareIcon from "@mui/icons-material/Compare";
import FitScreenIcon from "@mui/icons-material/FitScreen";
import GridViewIcon from "@mui/icons-material/GridView";
import LayersIcon from "@mui/icons-material/Layers";
import PauseIcon from "@mui/icons-material/Pause";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import StarIcon from "@mui/icons-material/Star";
import StarBorderIcon from "@mui/icons-material/StarBorder";
import TableChartIcon from "@mui/icons-material/TableChart";
import {
  ALIGNMENT_MODES,
  DELTA_FLAVORS,
  GEN_DELTA_METRICS,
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
  scorecardOpen,
  onToggleScorecard,
  onFitBounds,
}) {
  const showTargetSelector = (layoutMode === "delta" || layoutMode === "swipe") && slots.length > 2;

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
        ) : (
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 1,
              px: 1,
              py: 0.25,
              borderRadius: 1,
              border: "1px solid",
              borderColor: "divider",
              minWidth: 230,
            }}
          >
            <IconButton size="small" onClick={onTogglePlaying} disabled={totalSteps <= 1} sx={{ p: 0.35 }}>
              {playing ? <PauseIcon fontSize="small" /> : <PlayArrowIcon fontSize="small" />}
            </IconButton>
            <Slider
              size="small"
              min={0}
              max={Math.max(0, totalSteps - 1)}
              value={Math.min(stepIndex, Math.max(0, totalSteps - 1))}
              onChange={(_, v) => onStepIndexChange(Number(v))}
              disabled={totalSteps <= 1}
              sx={{ width: 110 }}
            />
            <Typography variant="caption" sx={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
              {alignedLabel || `Step ${stepIndex + 1}/${Math.max(1, totalSteps)}`}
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
