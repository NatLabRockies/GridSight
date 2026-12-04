import React, { useEffect, useState } from "react";
import {
  Box,
  Button,
  Chip,
  Divider,
  FormControl,
  InputLabel,
  MenuItem,
  Popover,
  Select,
  Slider,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import BookmarkAddIcon from "@mui/icons-material/BookmarkAdd";
import BrushIcon from "@mui/icons-material/Brush";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import SplitscreenIcon from "@mui/icons-material/Splitscreen";
import ViewColumnIcon from "@mui/icons-material/ViewColumn";
import { apiFetch } from "../../lib/apiFetch.js";
import { BASEMAPS, FEATURE_CATEGORIES } from "../../lib/basemaps.js";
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
  workspaceGenRadiusMult = 1,
  workspaceTxWidthMult = 1,
  canRemove,
  onUpdateTile,
  onSplitTile,
  onRemoveTile,
  onStyleTileInEditor,
  onImportPerspective,
}) {
  const [perspectives, setPerspectives] = useState([]);
  const [savingPersp, setSavingPersp] = useState(false);
  const [savedPerspLabel, setSavedPerspLabel] = useState(null);

  const open = Boolean(anchorEl);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSavedPerspLabel(null);
    apiFetch("/api/perspectives", { name: "listPerspectivesForTile" })
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res) ? res : res?.perspectives || [];
        // Keep single-scenario perspectives (exclude multi-tile compare chapters)
        const single = list.filter((p) => {
          const vs = p?.view_state || {};
          return !vs.compare?.active && vs.scenario?.project && vs.scenario?.scenario;
        });
        setPerspectives(single);
      })
      .catch(() => {
        if (!cancelled) setPerspectives([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!tile) return null;

  const cam = tile.camera || sharedCamera || { longitude: -119.5, latitude: 37.2, zoom: 5.4 };
  const tileSlot = (slots || []).find((s) => s.slot_id === tile.slot_id) || (slots || [])[0] || null;
  const effGenMult = tile.genRadiusMult ?? workspaceGenRadiusMult ?? 1;
  const effTxMult = tile.txWidthMult ?? workspaceTxWidthMult ?? 1;
  const hasCustomStyles = Boolean(tile.layerStyles && Object.keys(tile.layerStyles).length > 0);

  const handleSaveAsPerspective = async () => {
    if (!tileSlot?.project || !tileSlot?.scenario || savingPersp) return;
    setSavingPersp(true);
    try {
      const name = (tile.title || `${tileSlot.label || tileSlot.scenario} Tile`).trim();
      const viewState = {
        version: 1,
        scenario: { project: tileSlot.project, scenario: tileSlot.scenario },
        basemap: tile.baseLayer || null,
        hiddenBasemapFeatures: tile.hiddenBasemapFeatures || [],
        view: {
          longitude: Number(cam.longitude),
          latitude: Number(cam.latitude),
          zoom: Number(cam.zoom),
          bearing: Number(cam.bearing || 0),
          pitch: Number(cam.pitch || 0),
        },
        layers: {
          localStyle: tile.layerStyles || {},
          visibility: {},
        },
      };
      const created = await apiFetch("/api/perspectives", {
        method: "POST",
        name: "saveTileAsPerspective",
        body: {
          name,
          description: `Saved from Compare tile (${tileSlot.project} / ${tileSlot.scenario})`,
          view_state: viewState,
        },
      });
      if (created?.id) {
        onUpdateTile(tile.tile_id, { sourcePerspectiveId: created.id });
        setPerspectives((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
      }
      setSavedPerspLabel("Saved!");
    } catch {
      setSavedPerspLabel("Save failed");
    } finally {
      setSavingPersp(false);
    }
  };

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
            width: 330,
            maxHeight: "82vh",
            overflowY: "auto",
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

        {tile.baseLayer !== "satellite" && (
          <Box>
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 0.4 }}>
              Basemap features (click to hide/show)
            </Typography>
            <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5 }}>
              {FEATURE_CATEGORIES.map((cat) => {
                const hiddenList = Array.isArray(tile.hiddenBasemapFeatures)
                  ? tile.hiddenBasemapFeatures
                  : [];
                const isHidden = hiddenList.includes(cat.id);
                return (
                  <Chip
                    key={cat.id}
                    size="small"
                    label={cat.label}
                    color={isHidden ? "default" : "primary"}
                    variant={isHidden ? "outlined" : "filled"}
                    onClick={() => {
                      const next = isHidden
                        ? hiddenList.filter((id) => id !== cat.id)
                        : [...hiddenList, cat.id];
                      onUpdateTile(tile.tile_id, { hiddenBasemapFeatures: next });
                    }}
                    sx={{
                      height: 21,
                      fontSize: "0.66rem",
                      textDecoration: isHidden ? "line-through" : "none",
                      opacity: isHidden ? 0.6 : 1,
                    }}
                  />
                );
              })}
            </Box>
          </Box>
        )}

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

        {/* Per-tile Size Scaling & Single-Scenario Style Editor */}
        <Box>
          <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <Typography variant="caption" color="text.secondary">
              Generator radius ({Number(effGenMult).toFixed(2)}×{tile.genRadiusMult == null ? " inherited" : ""})
            </Typography>
            {tile.genRadiusMult != null && (
              <Button
                size="small"
                onClick={() => onUpdateTile(tile.tile_id, { genRadiusMult: null })}
                sx={{ minWidth: 0, p: 0, fontSize: "0.66rem", textTransform: "none" }}
              >
                Reset
              </Button>
            )}
          </Box>
          <Slider
            size="small"
            min={0.25}
            max={6}
            step={0.05}
            value={Number(effGenMult) || 1}
            onChange={(_, v) => onUpdateTile(tile.tile_id, { genRadiusMult: Number(v) })}
            sx={{ py: 0.5 }}
          />

          <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", mt: 0.25 }}>
            <Typography variant="caption" color="text.secondary">
              Line width ({Number(effTxMult).toFixed(2)}×{tile.txWidthMult == null ? " inherited" : ""})
            </Typography>
            {tile.txWidthMult != null && (
              <Button
                size="small"
                onClick={() => onUpdateTile(tile.tile_id, { txWidthMult: null })}
                sx={{ minWidth: 0, p: 0, fontSize: "0.66rem", textTransform: "none" }}
              >
                Reset
              </Button>
            )}
          </Box>
          <Slider
            size="small"
            min={0.25}
            max={6}
            step={0.05}
            value={Number(effTxMult) || 1}
            onChange={(_, v) => onUpdateTile(tile.tile_id, { txWidthMult: Number(v) })}
            sx={{ py: 0.5 }}
          />
        </Box>

        {onStyleTileInEditor && tileSlot && (
          <Stack spacing={0.65}>
            <Button
              size="small"
              variant="contained"
              startIcon={<BrushIcon fontSize="small" />}
              onClick={() => {
                onStyleTileInEditor(tile, tileSlot);
                onClose();
              }}
              sx={{ textTransform: "none", fontSize: "0.75rem" }}
            >
              Style Scenario in Map Editor
            </Button>
            {hasCustomStyles && (
              <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <Chip
                  size="small"
                  label="Custom layer style applied"
                  color="info"
                  variant="outlined"
                  sx={{ height: 20, fontSize: "0.66rem" }}
                />
                <Button
                  size="small"
                  color="warning"
                  onClick={() => onUpdateTile(tile.tile_id, { layerStyles: null })}
                  sx={{ minWidth: 0, py: 0, px: 0.5, fontSize: "0.66rem", textTransform: "none" }}
                >
                  Clear style
                </Button>
              </Box>
            )}
          </Stack>
        )}

        <Stack direction="row" spacing={0.75} alignItems="center">
          {perspectives.length > 0 && onImportPerspective && (
            <FormControl size="small" sx={{ flex: 1 }}>
              <InputLabel>Load Perspective</InputLabel>
              <Select
                label="Load Perspective"
                value={tile.sourcePerspectiveId || ""}
                onChange={(e) => {
                  const pid = Number(e.target.value);
                  const found = perspectives.find((p) => p.id === pid);
                  if (found) {
                    onImportPerspective(tile.tile_id, found);
                    onClose();
                  }
                }}
              >
                <MenuItem value="" sx={{ fontSize: "0.76rem" }}>
                  Choose saved view…
                </MenuItem>
                {perspectives.map((p) => (
                  <MenuItem key={p.id} value={p.id} sx={{ fontSize: "0.76rem" }}>
                    {p.name}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          )}
          <Button
            size="small"
            variant="outlined"
            startIcon={<BookmarkAddIcon fontSize="small" />}
            disabled={savingPersp || !tileSlot}
            onClick={handleSaveAsPerspective}
            sx={{
              textTransform: "none",
              fontSize: "0.7rem",
              whiteSpace: "nowrap",
              flex: perspectives.length > 0 ? undefined : 1,
            }}
          >
            {savedPerspLabel || "Save Perspective"}
          </Button>
        </Stack>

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
