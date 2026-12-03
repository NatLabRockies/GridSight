import React from "react";
import {
  Box,
  Button,
  Divider,
  FormControl,
  InputLabel,
  MenuItem,
  Popover,
  Select,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import SplitscreenIcon from "@mui/icons-material/Splitscreen";
import ViewColumnIcon from "@mui/icons-material/ViewColumn";
import { BASEMAPS } from "../../lib/basemaps.js";
import {
  DELTA_FLAVORS,
  GEN_DELTA_METRICS,
  TX_DELTA_METRICS,
} from "../../lib/compareStyling.js";

function triToStr(val) {
  if (val === true) return "on";
  if (val === false) return "off";
  return "inherit";
}

function strToTri(str) {
  if (str === "on") return true;
  if (str === "off") return false;
  return null;
}

export default function CompareTileConfigPopover({
  anchorEl,
  onClose,
  tile,
  slots,
  sharedCamera,
  canRemove,
  onUpdateTile,
  onSplitTile,
  onRemoveTile,
}) {
  if (!tile) return null;

  const cam = tile.camera || sharedCamera || { longitude: -119.5, latitude: 37.2, zoom: 5.4 };

  const patchCamera = (field, raw) => {
    const num = Number(raw);
    if (!Number.isFinite(num)) return;
    onUpdateTile(tile.tile_id, {
      cameraLink: "independent",
      camera: { ...cam, [field]: num },
    });
  };

  return (
    <Popover
      open={Boolean(anchorEl)}
      anchorEl={anchorEl}
      onClose={onClose}
      anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
      transformOrigin={{ vertical: "top", horizontal: "left" }}
      slotProps={{
        paper: {
          sx: {
            width: 315,
            p: 1.5,
            borderRadius: 1.5,
            border: "1px solid",
            borderColor: "divider",
          },
        },
      }}
    >
      <Stack spacing={1.25}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
          Configure Tile
        </Typography>

        <TextField
          size="small"
          label="Tile title"
          placeholder="Auto (from scenario)"
          value={tile.title || ""}
          onChange={(e) => onUpdateTile(tile.tile_id, { title: e.target.value })}
          fullWidth
        />

        <FormControl size="small" fullWidth>
          <InputLabel>Scenario slice</InputLabel>
          <Select
            label="Scenario slice"
            value={tile.slot_id || ""}
            onChange={(e) => onUpdateTile(tile.tile_id, { slot_id: e.target.value })}
          >
            {(slots || []).map((s) => (
              <MenuItem key={s.slot_id} value={s.slot_id} sx={{ fontSize: "0.8rem" }}>
                {s.label || s.scenario}
              </MenuItem>
            ))}
          </Select>
        </FormControl>

        <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }}>
          <Typography variant="caption" color="text.secondary">
            Display
          </Typography>
          <ToggleButtonGroup
            size="small"
            exclusive
            value={tile.renderMode || "auto"}
            onChange={(_, v) => v && onUpdateTile(tile.tile_id, { renderMode: v })}
            sx={{ "& .MuiToggleButton-root": { py: 0.25, px: 0.9, fontSize: "0.7rem", textTransform: "none" } }}
          >
            <ToggleButton value="auto">Auto</ToggleButton>
            <ToggleButton value="raw">Raw</ToggleButton>
            <ToggleButton value="delta">Δ vs Base</ToggleButton>
          </ToggleButtonGroup>
        </Box>

        <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }}>
          <Typography variant="caption" color="text.secondary">
            Camera
          </Typography>
          <ToggleButtonGroup
            size="small"
            exclusive
            value={tile.cameraLink || "linked"}
            onChange={(_, v) => {
              if (!v) return;
              onUpdateTile(tile.tile_id, {
                cameraLink: v,
                ...(v === "independent" && !tile.camera ? { camera: { ...cam } } : {}),
              });
            }}
            sx={{ "& .MuiToggleButton-root": { py: 0.25, px: 0.9, fontSize: "0.7rem", textTransform: "none" } }}
          >
            <ToggleButton value="linked">Linked</ToggleButton>
            <ToggleButton value="independent">Independent</ToggleButton>
          </ToggleButtonGroup>
        </Box>

        {tile.cameraLink === "independent" && (
          <Stack direction="row" spacing={0.75}>
            <TextField
              size="small"
              label="Lat"
              type="number"
              inputProps={{ step: 0.1 }}
              value={Number(cam.latitude).toFixed(3)}
              onChange={(e) => patchCamera("latitude", e.target.value)}
            />
            <TextField
              size="small"
              label="Lon"
              type="number"
              inputProps={{ step: 0.1 }}
              value={Number(cam.longitude).toFixed(3)}
              onChange={(e) => patchCamera("longitude", e.target.value)}
            />
            <TextField
              size="small"
              label="Zoom"
              type="number"
              inputProps={{ step: 0.3, min: 1, max: 18 }}
              value={Number(cam.zoom).toFixed(1)}
              onChange={(e) => patchCamera("zoom", e.target.value)}
            />
          </Stack>
        )}

        <Divider />

        <FormControl size="small" fullWidth>
          <InputLabel>Basemap</InputLabel>
          <Select
            label="Basemap"
            value={tile.baseLayer || ""}
            onChange={(e) => onUpdateTile(tile.tile_id, { baseLayer: e.target.value || null })}
          >
            <MenuItem value="" sx={{ fontSize: "0.8rem" }}>
              Inherit workspace basemap
            </MenuItem>
            {BASEMAPS.map((b) => (
              <MenuItem key={b.id} value={b.id} sx={{ fontSize: "0.8rem" }}>
                {b.label}
              </MenuItem>
            ))}
          </Select>
        </FormControl>

        <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <Typography variant="caption" color="text.secondary">
            Generators
          </Typography>
          <ToggleButtonGroup
            size="small"
            exclusive
            value={triToStr(tile.showGenerators)}
            onChange={(_, v) => v && onUpdateTile(tile.tile_id, { showGenerators: strToTri(v) })}
            sx={{ "& .MuiToggleButton-root": { py: 0.2, px: 0.85, fontSize: "0.68rem", textTransform: "none" } }}
          >
            <ToggleButton value="inherit">Inherit</ToggleButton>
            <ToggleButton value="on">On</ToggleButton>
            <ToggleButton value="off">Off</ToggleButton>
          </ToggleButtonGroup>
        </Box>

        <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <Typography variant="caption" color="text.secondary">
            Transmission
          </Typography>
          <ToggleButtonGroup
            size="small"
            exclusive
            value={triToStr(tile.showTransmission)}
            onChange={(_, v) => v && onUpdateTile(tile.tile_id, { showTransmission: strToTri(v) })}
            sx={{ "& .MuiToggleButton-root": { py: 0.2, px: 0.85, fontSize: "0.68rem", textTransform: "none" } }}
          >
            <ToggleButton value="inherit">Inherit</ToggleButton>
            <ToggleButton value="on">On</ToggleButton>
            <ToggleButton value="off">Off</ToggleButton>
          </ToggleButtonGroup>
        </Box>

        <Stack direction="row" spacing={0.75}>
          <FormControl size="small" fullWidth>
            <InputLabel>Gen metric</InputLabel>
            <Select
              label="Gen metric"
              value={tile.genMetric || ""}
              onChange={(e) => onUpdateTile(tile.tile_id, { genMetric: e.target.value || null })}
            >
              <MenuItem value="" sx={{ fontSize: "0.78rem" }}>
                Inherit
              </MenuItem>
              {GEN_DELTA_METRICS.map((m) => (
                <MenuItem key={m.id} value={m.id} sx={{ fontSize: "0.78rem" }}>
                  {m.label}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <FormControl size="small" fullWidth>
            <InputLabel>Tx metric</InputLabel>
            <Select
              label="Tx metric"
              value={tile.txMetric || ""}
              onChange={(e) => onUpdateTile(tile.tile_id, { txMetric: e.target.value || null })}
            >
              <MenuItem value="" sx={{ fontSize: "0.78rem" }}>
                Inherit
              </MenuItem>
              {TX_DELTA_METRICS.map((m) => (
                <MenuItem key={m.id} value={m.id} sx={{ fontSize: "0.78rem" }}>
                  {m.label}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        </Stack>

        <FormControl size="small" fullWidth>
          <InputLabel>Delta flavor</InputLabel>
          <Select
            label="Delta flavor"
            value={tile.deltaFlavor || ""}
            onChange={(e) => onUpdateTile(tile.tile_id, { deltaFlavor: e.target.value || null })}
          >
            <MenuItem value="" sx={{ fontSize: "0.78rem" }}>
              Inherit workspace flavor
            </MenuItem>
            {DELTA_FLAVORS.map((f) => (
              <MenuItem key={f.id} value={f.id} sx={{ fontSize: "0.78rem" }}>
                {f.label}
              </MenuItem>
            ))}
          </Select>
        </FormControl>

        <Divider />

        <Stack direction="row" spacing={0.75}>
          <Button
            size="small"
            variant="outlined"
            startIcon={<ViewColumnIcon fontSize="small" />}
            onClick={() => {
              onSplitTile?.(tile.tile_id, "row");
              onClose();
            }}
            sx={{ flex: 1, textTransform: "none", fontSize: "0.72rem" }}
          >
            Split Right
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<SplitscreenIcon fontSize="small" />}
            onClick={() => {
              onSplitTile?.(tile.tile_id, "col");
              onClose();
            }}
            sx={{ flex: 1, textTransform: "none", fontSize: "0.72rem" }}
          >
            Split Below
          </Button>
        </Stack>

        {canRemove && (
          <Button
            size="small"
            color="error"
            variant="text"
            startIcon={<DeleteOutlineIcon fontSize="small" />}
            onClick={() => {
              onRemoveTile?.(tile.tile_id);
              onClose();
            }}
            sx={{ textTransform: "none", fontSize: "0.74rem" }}
          >
            Remove Tile
          </Button>
        )}
      </Stack>
    </Popover>
  );
}
