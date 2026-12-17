import React, { useState } from "react";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import ArrowDropDownIcon from "@mui/icons-material/ArrowDropDown";
import Typography from "@mui/material/Typography";
import GenericLayerStyler from "./GenericLayerStyler.jsx";
import AddLayerDialog from "./AddLayerDialog.jsx";
import { useConfirm } from "../../lib/dialogs.jsx";
import VisibilityIcon from "@mui/icons-material/Visibility";
import VisibilityOffIcon from "@mui/icons-material/VisibilityOff";
import AdsClickIcon from "@mui/icons-material/AdsClick";
import ChatBubbleOutlineIcon from "@mui/icons-material/ChatBubbleOutline";
import SpeakerNotesOffIcon from "@mui/icons-material/SpeakerNotesOff";
import {
  TOOLTIP_MODE_META,
  nextTooltipMode,
  resolveLayerTooltipMode,
} from "../../lib/tooltipMode.js";
import LockIcon from "@mui/icons-material/Lock";
import LockOpenIcon from "@mui/icons-material/LockOpen";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import AddIcon from "@mui/icons-material/Add";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import Divider from "@mui/material/Divider";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Slider from "@mui/material/Slider";
import Switch from "@mui/material/Switch";
import FormControlLabel from "@mui/material/FormControlLabel";
import Tooltip from "@mui/material/Tooltip";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import { deleteLayer } from "../../lib/loaders.js";

export default function LayerFactory({
  // Generic layer props
  scenarioProp,
  genericLayers,
  genericLayerVisibility,
  onGenericLayerVisibilityChange,
  onGenericLayerAdded,
  genericLayerLocalStyle,
  onGenericLayerLocalStyleChange,
  onGenericLayerStyleMappingChange,
  onGenericLayerDeleted,
  genericLayerGeo,
  genericLayerData,
  onAskAI,
  onPopoutLegend,
  onQuickStyleOpen,
  anchoredLayers,
  onAnchorToggle,
  // When true, drop the sidebar chrome (surrounding Paper, primary-color
  // "Layers" banner). The caller already provides its own title bar —
  // e.g. a ChartFrame in a panel host — so a second header looks noisy.
  embedded = false,
}) {
  const [addLayerOpen, setAddLayerOpen] = useState(false);
  const [deletingLayerId, setDeletingLayerId] = useState(null);
  const confirm = useConfirm();

  const Wrapper = embedded ? Box : Paper;
  const wrapperProps = embedded
    ? { sx: { width: '100%', height: '100%', overflowX: 'hidden', overflowY: 'auto' } }
    : { elevation: 1,
        sx: { minWidth: 280, maxWidth: 620, maxHeight: 800, overflowX: 'hidden', overflowY: 'auto', borderRadius: 2 } };

  return (
    <Wrapper {...wrapperProps}>
      {!embedded && (
        <>
          <Stack direction="row" alignItems="center" bgcolor="primary.main" sx={{ px: 1, py: 0.25 }}>
            <Typography
              variant="subtitle1"
              fontWeight={600}
              color="primary.contrastText"
              sx={{ flex: 1, textAlign: "center" }}
            >
              Layers
            </Typography>
            {onQuickStyleOpen && (
              <Tooltip title="Open quick layer styling panel">
                <IconButton size="small" sx={{ color: "primary.contrastText" }} onClick={onQuickStyleOpen}>
                  <OpenInNewIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            )}
          </Stack>
          <Divider />
        </>
      )}

      {/* ── Generic DB-backed layers ────────────────────────────────────
          Layers tagged with `default_style.group_key` collapse into one
          row with that key as the leader (first layer in the group's
          insertion order). Subsequent members are skipped at the loop
          level — they're surfaced via per-member sub-toggle chips
          (T / R / …) inside the leader's row. */}
      {(genericLayers ?? []).map((layer, _idx, allLayers) => {
        const groupKey = layer.default_style?.group_key;
        let groupMembersList = null;
        if (groupKey) {
          groupMembersList = allLayers.filter(l => l.default_style?.group_key === groupKey);
          if (groupMembersList[0].id !== layer.id) return null;
        }
        const visible = genericLayerVisibility?.[layer.id] !== false;
        return (
          <Box key={`generic-${layer.id}`} sx={{ mb: 0.5 }}>
            <Accordion sx={{ width: "100%", overflow: "hidden" }}>
              <AccordionSummary expandIcon={<ArrowDropDownIcon />}>
                <Stack direction="row" alignItems="center" sx={{ flex: 1, minWidth: 0, mr: 1 }}>
                  <Typography variant="body2" fontWeight={500} noWrap sx={{ flex: 1, minWidth: 0 }}>
                    {(groupMembersList && layer.default_style?.group_display_name) || layer.display_name || layer.name}
                  </Typography>
                  {/* Info affordance — surfaces the dataset/geometry description
                      (authored by the user or AI in the Data Catalog) on hover.
                      Only rendered when a description actually exists so rows
                      without context stay clean. */}
                  {(() => {
                    const geoDesc = layer.geometry?.description;
                    const dsDescs = (layer.layer_datasets ?? [])
                      .map(ld => ld.dataset)
                      .filter(ds => ds?.description)
                      .map(ds => ({ name: ds.display_name || ds.name, desc: ds.description }));
                    const layerDesc = layer.description;
                    if (!geoDesc && !layerDesc && dsDescs.length === 0) return null;
                    const tip = (
                      <Box sx={{ maxWidth: 320 }}>
                        {layerDesc && (
                          <Typography variant="caption" sx={{ display: "block", mb: geoDesc || dsDescs.length ? 0.75 : 0 }}>
                            {layerDesc}
                          </Typography>
                        )}
                        {geoDesc && (
                          <Box sx={{ mb: dsDescs.length ? 0.75 : 0 }}>
                            <Typography variant="caption" fontWeight={700} sx={{ display: "block" }}>
                              {layer.geometry?.display_name || layer.geometry?.name || "Geometry"}
                            </Typography>
                            <Typography variant="caption" sx={{ display: "block", color: "grey.300" }}>{geoDesc}</Typography>
                          </Box>
                        )}
                        {dsDescs.map((d, i) => (
                          <Box key={i} sx={{ mb: i < dsDescs.length - 1 ? 0.75 : 0 }}>
                            <Typography variant="caption" fontWeight={700} sx={{ display: "block" }}>{d.name}</Typography>
                            <Typography variant="caption" sx={{ display: "block", color: "grey.300" }}>{d.desc}</Typography>
                          </Box>
                        ))}
                      </Box>
                    );
                    return (
                      <Tooltip title={tip} arrow>
                        <InfoOutlinedIcon
                          fontSize="small"
                          onClick={(e) => e.stopPropagation()}
                          sx={{ ml: 0.5, opacity: 0.5, cursor: "help", "&:hover": { opacity: 0.9 } }}
                        />
                      </Tooltip>
                    );
                  })()}
                  {/* Group-wide controls: anchor / visibility / delete fan
                      out across every member when this row represents a
                      collapsed group. Otherwise they're per-layer (legacy). */}
                  <Tooltip title={anchoredLayers?.has(layer.id) ? "Unlock layer (allow AI changes)" : "Lock layer (prevent AI changes)"}>
                    <IconButton
                      size="small"
                      onClick={(e) => {
                        e.stopPropagation();
                        const targets = groupMembersList ?? [layer];
                        for (const m of targets) onAnchorToggle?.(m.id);
                      }}
                      sx={{ opacity: anchoredLayers?.has(layer.id) ? 0.9 : 0.3, ml: 0.5 }}
                    >
                      {anchoredLayers?.has(layer.id) ? <LockIcon fontSize="small" color="warning" /> : <LockOpenIcon fontSize="small" />}
                    </IconButton>
                  </Tooltip>
                  {/* Per-member visibility chips (T / R / …) when grouped. */}
                  {groupMembersList && groupMembersList.map((m) => {
                    const memberVis = genericLayerVisibility?.[m.id] !== false;
                    const role = m.default_style?.group_role || m.display_name || m.name;
                    const lbl = m.default_style?.group_role_label || role[0]?.toUpperCase() || "?";
                    return (
                      <Tooltip key={m.id} title={`${role}: ${memberVis ? "shown" : "hidden"}`}>
                        <Chip
                          label={lbl}
                          size="small"
                          color={memberVis ? "primary" : "default"}
                          variant={memberVis ? "filled" : "outlined"}
                          onClick={(e) => {
                            e.stopPropagation();
                            onGenericLayerVisibilityChange?.(m.id, !memberVis);
                          }}
                          sx={{ ml: 0.5, height: 22, '& .MuiChip-label': { px: 1, fontSize: 11 } }}
                        />
                      </Tooltip>
                    );
                  })}
                  {/* Stage-gated sub-toggles for GeneratorLayer:
                      - Static System (no timeseries): only C (Capacity)
                      - Prep (Availability only): A (Availability) + C (Capacity)
                      - Solved PCM (Dispatch + Availability): G (Dispatch) + A (Availability outer) + X (Curtailment) */}
                  {layer.deck_layer_type === 'GeneratorLayer' && (() => {
                    const cur = genericLayerLocalStyle?.[layer.id] ?? {};
                    const hasPrimaryTs = Boolean(layer.dataset_id || layer.dataset_ref || (layer.datasets && layer.datasets.length > 0));
                    const genApplicable = cur.generationApplicable ?? hasPrimaryTs;
                    const capApplicable = cur.capacityApplicable ?? true;
                    const genOn  = cur.generationVisible  ?? genApplicable;
                    const capOn  = cur.capacityVisible    ?? true;
                    const curtOn = cur.curtailmentVisible ?? false;
                    const curtApplicable = cur.curtailmentApplicable === true;
                    const genLabel = cur.generationChipLabel || "G";
                    const genTitle = cur.generationChipTitle || "Generation";
                    const capLabel = cur.capacityChipLabel || "C";
                    const capTitle = cur.capacityChipTitle || "Capacity";
                    const failedApplicable = cur.failedFilterApplicable === true;
                    const failedCount = cur.failedCount ?? 0;
                    const failedFilterOn =
                      cur.filterProperty === "ssc_status" &&
                      Array.isArray(cur.filterCategories) &&
                      cur.filterCategories.includes("failed");
                    return (
                      <>
                        {genApplicable && (
                          <Tooltip title={`${genTitle}: ${genOn ? "shown" : "hidden"}`}>
                            <Chip
                              label={genLabel}
                              size="small"
                              color={genOn ? "primary" : "default"}
                              variant={genOn ? "filled" : "outlined"}
                              onClick={(e) => {
                                e.stopPropagation();
                                onGenericLayerLocalStyleChange?.(layer.id, { ...cur, generationVisible: !genOn });
                              }}
                              sx={{ ml: 0.5, height: 22, '& .MuiChip-label': { px: 1, fontSize: 11 } }}
                            />
                          </Tooltip>
                        )}
                        {capApplicable && (
                          <Tooltip title={`${capTitle}: ${capOn ? "shown" : "hidden"}`}>
                            <Chip
                              label={capLabel}
                              size="small"
                              color={capOn ? "secondary" : "default"}
                              variant={capOn ? "filled" : "outlined"}
                              onClick={(e) => {
                                e.stopPropagation();
                                onGenericLayerLocalStyleChange?.(layer.id, { ...cur, capacityVisible: !capOn });
                              }}
                              sx={{ ml: 0.5, height: 22, '& .MuiChip-label': { px: 1, fontSize: 11 } }}
                            />
                          </Tooltip>
                        )}
                        {curtApplicable && (
                          <Tooltip title={`Curtailment (availability − dispatch as a grey band): ${curtOn ? "shown" : "hidden"}`}>
                            <Chip
                              label="X"
                              size="small"
                              color="default"
                              variant={curtOn ? "filled" : "outlined"}
                              onClick={(e) => {
                                e.stopPropagation();
                                onGenericLayerLocalStyleChange?.(layer.id, { ...cur, curtailmentVisible: !curtOn });
                              }}
                              sx={{
                                ml: 0.5, height: 22,
                                '& .MuiChip-label': { px: 1, fontSize: 11 },
                                ...(curtOn && { bgcolor: 'grey.500', color: 'common.white' }),
                              }}
                            />
                          </Tooltip>
                        )}
                        {failedApplicable && (
                          <Tooltip title={failedFilterOn ? "Showing only failed r2x-ssc sites (click to show all generators)" : `Filter to ${failedCount} failed r2x-ssc site(s)`}>
                            <Chip
                              label={failedCount > 0 ? `Failed (${failedCount})` : "Failed"}
                              size="small"
                              color="error"
                              variant={failedFilterOn ? "filled" : "outlined"}
                              onClick={(e) => {
                                e.stopPropagation();
                                onGenericLayerLocalStyleChange?.(layer.id, {
                                  ...cur,
                                  filterProperty: failedFilterOn ? null : "ssc_status",
                                  filterCategories: failedFilterOn ? [] : ["failed"],
                                });
                              }}
                              sx={{ ml: 0.5, height: 22, '& .MuiChip-label': { px: 0.75, fontSize: 10.5 } }}
                            />
                          </Tooltip>
                        )}
                      </>
                    );
                  })()}
                  {/* Stage-gated Flow / Voltage-Class / Capacity chips for TransmissionLayer:
                      - Static System & Prep (no flow dataset): kV (Voltage Class) + C (Thermal Capacity)
                      - Solved PCM (has flow dataset): F (Solved Flow & Loading) + kV + C */}
                  {layer.deck_layer_type === 'TransmissionLayer' && (() => {
                    const cur = genericLayerLocalStyle?.[layer.id] ?? {};
                    const hasFlowTs = Boolean(layer.dataset_id || layer.dataset_ref || (layer.datasets && layer.datasets.length > 0));
                    const flowApplicable = cur.flowApplicable ?? hasFlowTs;
                    const mode = cur.displayMode || (flowApplicable ? 'flow' : 'capacity');
                    const colorProp = cur.colorProperty ?? null;
                    const isFlow = flowApplicable && mode === 'flow';
                    const isKv = mode === 'capacity' && Boolean(colorProp);
                    const isCap = mode === 'capacity' && !colorProp;
                    const kvProp = cur.voltageColorProperty || 'voltage_class';
                    return (
                      <>
                        {flowApplicable && (
                          <Tooltip title="Solved Line Flow & Loading %">
                            <Chip
                              label="F"
                              size="small"
                              color={isFlow ? "primary" : "default"}
                              variant={isFlow ? "filled" : "outlined"}
                              onClick={(e) => {
                                e.stopPropagation();
                                onGenericLayerLocalStyleChange?.(layer.id, { ...cur, displayMode: 'flow' });
                              }}
                              sx={{ ml: 0.5, height: 22, '& .MuiChip-label': { px: 0.9, fontSize: 11 } }}
                            />
                          </Tooltip>
                        )}
                        <Tooltip title="Color by Voltage Category (kV)">
                          <Chip
                            label="kV"
                            size="small"
                            color={isKv ? "secondary" : "default"}
                            variant={isKv ? "filled" : "outlined"}
                            onClick={(e) => {
                              e.stopPropagation();
                              onGenericLayerLocalStyleChange?.(layer.id, {
                                ...cur,
                                displayMode: 'capacity',
                                colorProperty: kvProp,
                              });
                            }}
                            sx={{ ml: 0.5, height: 22, '& .MuiChip-label': { px: 0.75, fontSize: 10.5 } }}
                          />
                        </Tooltip>
                        <Tooltip title="Thermal Capacity (MVA rating)">
                          <Chip
                            label="C"
                            size="small"
                            color={isCap ? "info" : "default"}
                            variant={isCap ? "filled" : "outlined"}
                            onClick={(e) => {
                              e.stopPropagation();
                              onGenericLayerLocalStyleChange?.(layer.id, {
                                ...cur,
                                displayMode: 'capacity',
                                colorProperty: null,
                              });
                            }}
                            sx={{ ml: 0.5, height: 22, '& .MuiChip-label': { px: 0.9, fontSize: 11 } }}
                          />
                        </Tooltip>
                      </>
                    );
                  })()}
                  {/* Per-layer 3-state Tooltip Mode toggle: Hover+Click -> Click Only -> Off */}
                  {(() => {
                    const cur = genericLayerLocalStyle?.[layer.id] ?? {};
                    const tipMode = resolveLayerTooltipMode(cur);
                    const meta = TOOLTIP_MODE_META[tipMode];
                    const tipIcon =
                      tipMode === "hover+click"
                        ? <ChatBubbleOutlineIcon fontSize="small" />
                        : tipMode === "click-only"
                          ? <AdsClickIcon fontSize="small" />
                          : <SpeakerNotesOffIcon fontSize="small" />;
                    return (
                      <Tooltip title={`Tooltips: ${meta.label} (${meta.nextHint})`}>
                        <IconButton
                          size="small"
                          color={tipMode === "click-only" ? "info" : tipMode === "hover+click" ? "primary" : "default"}
                          onClick={(e) => {
                            e.stopPropagation();
                            const nextMode = nextTooltipMode(tipMode);
                            const targets = groupMembersList ?? [layer];
                            for (const m of targets) {
                              const mCur = genericLayerLocalStyle?.[m.id] ?? {};
                              onGenericLayerLocalStyleChange?.(m.id, { ...mCur, tooltipMode: nextMode });
                            }
                          }}
                          sx={{ opacity: tipMode === "off" ? 0.35 : 0.85, ml: 0.5 }}
                        >
                          {tipIcon}
                        </IconButton>
                      </Tooltip>
                    );
                  })()}
                  <IconButton
                    size="small"
                    onClick={(e) => {
                      e.stopPropagation();
                      // Group eye toggles every member to the *opposite of
                      // the leader's* state. Per-member chips above stay
                      // available for finer control.
                      const targets = groupMembersList ?? [layer];
                      const next = !visible;
                      for (const m of targets) onGenericLayerVisibilityChange?.(m.id, next);
                    }}
                    sx={{ opacity: visible ? 0.8 : 0.4, ml: 0.5 }}
                  >
                    {visible ? <VisibilityIcon fontSize="small" /> : <VisibilityOffIcon fontSize="small" />}
                  </IconButton>
                  <Tooltip title={groupMembersList ? "Delete grouped layers (keeps underlying data)" : "Delete layer (keeps underlying data)"}>
                    <IconButton
                      size="small"
                      color="error"
                      disabled={deletingLayerId === layer.id}
                      onClick={async (e) => {
                        e.stopPropagation();
                        const targets = groupMembersList ?? [layer];
                        const promptName = groupMembersList
                          ? (layer.default_style?.group_display_name || "this group")
                          : `"${layer.name}"`;
                        const ok = await confirm({
                          title: `Delete ${promptName}?`,
                          message: 'The geometry and dataset files will not be deleted.',
                          confirmText: 'Delete',
                          destructive: true,
                        });
                        if (!ok) return;
                        setDeletingLayerId(layer.id);
                        try {
                          for (const m of targets) {
                            // Run sequentially so a partial failure leaves
                            // the FE state coherent (each onGenericLayerDeleted
                            // updates the layer list, which the next iter
                            // observes).
                            // eslint-disable-next-line no-await-in-loop
                            await deleteLayer(m.id);
                            onGenericLayerDeleted?.(m.id);
                          }
                        } catch (e2) {
                          console.error("[Layers] deleteLayer error:", e2);
                        } finally {
                          setDeletingLayerId(null);
                        }
                      }}
                    >
                      <DeleteOutlineIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                </Stack>
              </AccordionSummary>
              <AccordionDetails sx={{ px: 1 }}>
                {/* Layer info chips */}
                <Stack direction="row" spacing={0.5} sx={{ mb: 1, flexWrap: "wrap", gap: 0.5 }}>
                  <Chip label={layer.deck_layer_type} size="small" color="primary" variant="outlined" />
                  {layer.layer_datasets?.map(ld => (
                    <Chip
                      key={ld.id}
                      label={ld.dataset?.name ?? "dataset"}
                      size="small"
                      variant="outlined"
                    />
                  ))}
                </Stack>
                {/* ── Tech-category filter ───────────────────────────────
                    Union of display-group categories across group members
                    (or just this layer when not grouped). The chips are
                    multi-select; on toggle we write filterProperty +
                    filterCategories into localStyle, which broadcasts
                    across the group via App.jsx's group-aware setter. */}
                {(() => {
                  const sourceLayers = groupMembersList ?? [layer];
                  const cats = new Map(); // category → hex color (last write wins)
                  for (const m of sourceLayers) {
                    const cc = m.default_style?.geoMappings?.getFillColor?.categoryColors;
                    if (cc && typeof cc === 'object') {
                      for (const [k, v] of Object.entries(cc)) cats.set(k, v);
                    }
                  }
                  if (cats.size === 0) return null;
                  const cur = genericLayerLocalStyle?.[layer.id] ?? {};
                  const property = cur.filterProperty ?? 'display_group';
                  // Three states for the filter, decided by (filterEnabled,
                  // filterCategories):
                  //   filter off                       → all categories shown
                  //   filter on, categories=[]         → none shown (None chip)
                  //   filter on, categories=[a, b, …]  → only those shown
                  const filterOn = cur.filterEnabled === true;
                  const explicit = Array.isArray(cur.filterCategories) ? cur.filterCategories : null;
                  const allOn = !filterOn;
                  const noneOn = filterOn && explicit && explicit.length === 0;
                  const isOn = (cat) => allOn || (explicit?.includes(cat) ?? false);

                  const setAll = () => onGenericLayerLocalStyleChange?.(layer.id, {
                    ...cur, filterEnabled: false, filterCategories: null,
                  });
                  const setNone = () => onGenericLayerLocalStyleChange?.(layer.id, {
                    ...cur, filterEnabled: true, filterProperty: property, filterCategories: [],
                  });
                  const toggleCat = (cat) => {
                    let nextActive;
                    if (allOn) {
                      // First click from "All" mode — keep everything except
                      // the just-clicked category visible.
                      nextActive = Array.from(cats.keys()).filter(c => c !== cat);
                    } else if (explicit?.includes(cat)) {
                      nextActive = explicit.filter(c => c !== cat);
                    } else {
                      nextActive = [...(explicit ?? []), cat];
                    }
                    onGenericLayerLocalStyleChange?.(layer.id, {
                      ...cur,
                      filterEnabled: true,
                      filterProperty: property,
                      filterCategories: nextActive,
                    });
                  };
                  return (
                    <Box sx={{ mb: 1 }}>
                      <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 0.5 }}>
                        <Typography variant="caption" sx={{ minWidth: 50 }}>Tech</Typography>
                        <Tooltip title="Show all categories (filter off)">
                          <Chip
                            label="All"
                            size="small"
                            color={allOn ? "primary" : "default"}
                            variant={allOn ? "filled" : "outlined"}
                            onClick={setAll}
                            sx={{ height: 22, '& .MuiChip-label': { px: 1, fontSize: 11 } }}
                          />
                        </Tooltip>
                        <Tooltip title="Hide all categories">
                          <Chip
                            label="None"
                            size="small"
                            color={noneOn ? "primary" : "default"}
                            variant={noneOn ? "filled" : "outlined"}
                            onClick={setNone}
                            sx={{ height: 22, '& .MuiChip-label': { px: 1, fontSize: 11 } }}
                          />
                        </Tooltip>
                      </Stack>
                      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                        {Array.from(cats.entries()).map(([cat, color]) => (
                          <Chip
                            key={cat}
                            label={cat}
                            size="small"
                            variant={isOn(cat) ? "filled" : "outlined"}
                            onClick={() => toggleCat(cat)}
                            sx={{
                              height: 22,
                              '& .MuiChip-label': { px: 1, fontSize: 11 },
                              ...(isOn(cat) && { bgcolor: color, color: '#fff' }),
                            }}
                          />
                        ))}
                      </Box>
                    </Box>
                  );
                })()}
                {/* TransmissionLayer color/threshold controls.
                    - Color mode: piecewise grey/orange/red OR a continuous colormap.
                    - Threshold slider: in piecewise mode, sets the orange and red
                      colour boundaries; in colormap mode, only the lower thumb
                      (orangeThreshold) matters — it's the loading at which sub-
                      threshold alpha saturates.
                    - Unstressed alpha: ceiling on the alpha ramp for sub-threshold
                      lines (lower = fainter low-loading lines, high-loading lines pop). */}
                {layer.deck_layer_type === 'TransmissionLayer' && (() => {
                  const cur = genericLayerLocalStyle?.[layer.id] ?? {};
                  const displayMode = cur.displayMode ?? 'flow';
                  const showDirection = cur.showDirection ?? true;
                  const showServiceDrops = cur.showServiceDrops ?? true;
                  const phaseFilter = cur.phaseFilter ?? 'all';
                  const orange = cur.orangeThreshold ?? 0.85;
                  const red = cur.redThreshold ?? 0.95;
                  const colorMode = cur.colorMode ?? 'piecewise';
                  const voltageColormap = cur.voltageColormap ?? 'coolwarm';
                  const voltageDomain = Array.isArray(cur.voltageDomain) ? cur.voltageDomain : [0.92, 1.06];
                  const greyAlphaMax = cur.greyAlphaMax ?? 1.0;
                  const isPiecewise = colorMode === 'piecewise';
                  const sampleProps = genericLayerGeo?.[layer.id]?.features?.[0]?.properties;
                  const hasVoltageData =
                    (layer.layer_datasets || []).some((ld) => ld.role === 'v_from' || ld.role === 'v_to') ||
                    Boolean(sampleProps?.v_from_pu != null);
                  const hasServiceDrops = Boolean(sampleProps?.line_class);
                  const hasPhaseData = Boolean(sampleProps?.phases);
                  const marks = [
                    { value: 0.75, label: '75' },
                    { value: 0.80, label: '80' },
                    { value: 0.85, label: '85' },
                    { value: 0.90, label: '90' },
                    { value: 0.95, label: '95' },
                  ];
                  return (
                    <Stack spacing={1} sx={{ mb: 1.5, px: 1 }}>
                      {/* Display mode selector (Loading / Voltage drop / Capacity) */}
                      <Stack direction="row" alignItems="center" spacing={1}>
                        <Typography variant="caption" sx={{ minWidth: 90 }}>Mode</Typography>
                        <Select
                          size="small"
                          value={displayMode}
                          onChange={(e) =>
                            onGenericLayerLocalStyleChange?.(layer.id, { ...cur, displayMode: e.target.value })
                          }
                          sx={{ flex: 1, fontSize: 12, '& .MuiSelect-select': { py: 0.5 } }}
                        >
                          <MenuItem value="flow">Loading (% rating)</MenuItem>
                          {hasVoltageData && <MenuItem value="voltage">Voltage drop (segment gradient)</MenuItem>}
                          <MenuItem value="capacity">Capacity (static)</MenuItem>
                        </Select>
                      </Stack>

                      {/* Toggleable flow directionality (reveals rooftop solar backfeed) */}
                      {displayMode !== 'capacity' && (
                        <FormControlLabel
                          control={
                            <Switch
                              size="small"
                              checked={showDirection}
                              onChange={(e) =>
                                onGenericLayerLocalStyleChange?.(layer.id, {
                                  ...cur,
                                  showDirection: e.target.checked,
                                })
                              }
                            />
                          }
                          label={
                            <Typography variant="caption">
                              Flow directionality (feeder-wide dim -&gt; bright)
                            </Typography>
                          }
                          sx={{ ml: 0 }}
                        />
                      )}

                      {/* Distribution phase filter */}
                      {hasPhaseData && (
                        <Stack direction="row" alignItems="center" spacing={1}>
                          <Typography variant="caption" sx={{ minWidth: 90 }}>Phase</Typography>
                          <Select
                            size="small"
                            value={phaseFilter}
                            onChange={(e) =>
                              onGenericLayerLocalStyleChange?.(layer.id, {
                                ...cur,
                                phaseFilter: e.target.value,
                              })
                            }
                            sx={{ flex: 1, fontSize: 12, '& .MuiSelect-select': { py: 0.5 } }}
                          >
                            <MenuItem value="all">All phases</MenuItem>
                            <MenuItem value="ABC">3-Phase (ABC)</MenuItem>
                            <MenuItem value="A">Phase A (incl. ABC)</MenuItem>
                            <MenuItem value="B">Phase B (incl. ABC)</MenuItem>
                            <MenuItem value="C">Phase C (incl. ABC)</MenuItem>
                            <MenuItem value="CT">Service drops (CT)</MenuItem>
                          </Select>
                        </Stack>
                      )}

                      {displayMode === 'voltage' && (
                        <>
                          <Stack direction="row" alignItems="center" spacing={1}>
                            <Typography variant="caption" sx={{ minWidth: 90 }}>Palette</Typography>
                            <Select
                              size="small"
                              value={voltageColormap}
                              onChange={(e) =>
                                onGenericLayerLocalStyleChange?.(layer.id, {
                                  ...cur,
                                  voltageColormap: e.target.value,
                                })
                              }
                              sx={{ flex: 1, fontSize: 12, '& .MuiSelect-select': { py: 0.5 } }}
                            >
                              <MenuItem value="coolwarm">Coolwarm (low blue -&gt; high red)</MenuItem>
                              <MenuItem value="rdylgn">RdYlGn (low red -&gt; high green)</MenuItem>
                              <MenuItem value="viridis">Viridis</MenuItem>
                              <MenuItem value="plasma">Plasma</MenuItem>
                            </Select>
                          </Stack>
                          <Stack direction="row" alignItems="center" spacing={1}>
                            <Typography variant="caption" sx={{ minWidth: 120, lineHeight: 1.2 }}>
                              Voltage (p.u.)<br/>
                              {Number(voltageDomain[0]).toFixed(2)} – {Number(voltageDomain[1]).toFixed(2)}
                            </Typography>
                            <Slider
                              size="small"
                              min={0.85}
                              max={1.12}
                              step={0.01}
                              value={[Number(voltageDomain[0]), Number(voltageDomain[1])]}
                              disableSwap
                              onChange={(_, v) =>
                                onGenericLayerLocalStyleChange?.(layer.id, {
                                  ...cur,
                                  voltageDomain: v,
                                })
                              }
                            />
                          </Stack>
                        </>
                      )}

                      {/* Loading color mode selector */}
                      {displayMode === 'flow' && (
                        <>
                          <Stack direction="row" alignItems="center" spacing={1}>
                            <Typography variant="caption" sx={{ minWidth: 90 }}>Color</Typography>
                            <Select
                              size="small"
                              value={colorMode}
                              onChange={(e) =>
                                onGenericLayerLocalStyleChange?.(layer.id, { ...cur, colorMode: e.target.value })
                              }
                              sx={{ flex: 1, fontSize: 12, '& .MuiSelect-select': { py: 0.5 } }}
                            >
                              <MenuItem value="piecewise">Piecewise (grey/orange/red)</MenuItem>
                              <MenuItem value="plasma">Plasma</MenuItem>
                              <MenuItem value="viridis">Viridis</MenuItem>
                              <MenuItem value="coolwarm">Coolwarm</MenuItem>
                              <MenuItem value="rdylgn">RdYlGn</MenuItem>
                              <MenuItem value="loading">Loading (green→red)</MenuItem>
                            </Select>
                          </Stack>

                          {isPiecewise && (
                            <>
                              <Stack direction="row" alignItems="center" spacing={1}>
                                <Typography variant="caption" sx={{ minWidth: 140, lineHeight: 1.2 }}>
                                  Stress &gt; {Math.round(orange * 100)}%<br/>Overload &gt; {Math.round(red * 100)}%
                                </Typography>
                                <Slider
                                  size="small"
                                  min={0}
                                  max={1}
                                  step={0.01}
                                  marks={marks}
                                  value={[orange, red]}
                                  disableSwap
                                  onChange={(_, v) => {
                                    const [o, r] = v;
                                    onGenericLayerLocalStyleChange?.(layer.id, {
                                      ...cur, orangeThreshold: o, redThreshold: r,
                                    });
                                  }}
                                  sx={{
                                    '& .MuiSlider-markLabel': { fontSize: 10, top: 18 },
                                    '& .MuiSlider-mark': { height: 6 },
                                  }}
                                />
                              </Stack>

                              <Stack direction="row" alignItems="center" spacing={1}>
                                <Typography variant="caption" sx={{ minWidth: 140 }}>
                                  Unstressed alpha {Math.round(greyAlphaMax * 100)}%
                                </Typography>
                                <Slider
                                  size="small"
                                  min={0}
                                  max={1}
                                  step={0.05}
                                  value={greyAlphaMax}
                                  onChange={(_, v) =>
                                    onGenericLayerLocalStyleChange?.(layer.id, { ...cur, greyAlphaMax: v })
                                  }
                                />
                              </Stack>
                            </>
                          )}
                        </>
                      )}
                    </Stack>
                  );
                })()}
                <GenericLayerStyler
                  layerConfig={layer}
                  geoData={genericLayerGeo?.[layer.id] ?? null}
                  layerData={genericLayerData?.[layer.id] ?? null}
                  localStyle={genericLayerLocalStyle?.[layer.id] ?? {}}
                  onLocalStyleChange={(style) => onGenericLayerLocalStyleChange?.(layer.id, style)}
                  onStyleMappingsChange={(mappings) => onGenericLayerStyleMappingChange?.(layer.id, mappings)}
                  onAskAI={onAskAI}
                  onPopoutLegend={onPopoutLegend}
                />
              </AccordionDetails>
            </Accordion>
          </Box>
        );
      })}

      {/* ── Add Layer button ──────────────────────────────────────────── */}
      <Box sx={{ m: 1 }}>
        <Button
          variant="outlined"
          startIcon={<AddIcon />}
          fullWidth
          onClick={() => setAddLayerOpen(true)}
          disabled={!scenarioProp?.project || !scenarioProp?.scenario}
        >
          Add Layer
        </Button>
        {(!scenarioProp?.project || !scenarioProp?.scenario) && (
          <Typography variant="caption" color="text.secondary">
            Select a scenario first
          </Typography>
        )}
      </Box>

      <AddLayerDialog
        open={addLayerOpen}
        onClose={() => setAddLayerOpen(false)}
        onLayerCreated={(layer) => {
          setAddLayerOpen(false);
          onGenericLayerAdded?.(layer);
        }}
        project={scenarioProp?.project ?? ""}
        scenario={scenarioProp?.scenario ?? ""}
      />
    </Wrapper>
  );
}
