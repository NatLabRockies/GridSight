/**
 * LegendPanel — auto-shows stacked legends for all visible layers.
 *
 * Derives legend configs from layer style_mappings + local overrides.
 * Each layer with a color mapping gets a legend entry.
 * Categorical legends retain click-to-filter behavior.
 * Draggable and resizable.
 */

import React, { useMemo, useState, useCallback, useRef } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import IconButton from '@mui/material/IconButton';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import DragIndicatorIcon from '@mui/icons-material/DragIndicator';
import PushPinIcon from '@mui/icons-material/PushPin';
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined';
import Tooltip from '@mui/material/Tooltip';
import ColorMapLegend from './ColorMapLegend.jsx';
import { formatFieldLabel } from '../../lib/formatFieldLabel.js';

/**
 * Build legend configs from visible layers and their style mappings.
 *
 * Also synthesizes an entry for TransmissionLayer visibility since that
 * layer type colors lines by a calculated "Line Loading %" (flow / capacity)
 * rather than a declarative style_mapping — without this synthesis it would
 * show no legend despite being visually driven by a colormap.
 */
function toRgbaArray(c) {
  if (Array.isArray(c)) return c.length >= 4 ? c : [...c.slice(0, 3), 220];
  if (typeof c === 'string' && /^#?[0-9a-f]{6}$/i.test(c.trim())) {
    const h = c.trim().replace('#', '');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 220];
  }
  return [120, 120, 120, 220];
}

function clampPx(v, lo, hi) {
  return Math.max(lo ?? 0, Math.min(hi ?? Infinity, v));
}

function SizeLegend({ label, samples, shape, fillColor, strokeColor }) {
  return (
    <Box sx={{ px: 1.25, py: 0.75, my: 0.5, bgcolor: 'rgba(20,20,20,0.85)', backdropFilter: 'blur(6px)',
      border: '1px solid rgba(255,255,255,0.12)', borderRadius: 1.5 }}>
      <Typography variant="caption" sx={{ display: 'block', fontWeight: 600, mb: 0.5 }}>{label}</Typography>
      <Box sx={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-around', gap: 1.5 }}>
        {samples.map(({ value, label: sampleLabel, px }) => (
          <Box key={String(value)} sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            {shape === 'line'
              ? <Box sx={{ width: 28, height: Math.max(1, px), bgcolor: strokeColor || 'text.secondary', borderRadius: 1 }} />
              : <Box sx={{ width: Math.max(3, 2 * px), height: Math.max(3, 2 * px), borderRadius: '50%',
                  border: '1px solid', borderColor: strokeColor || 'text.secondary',
                  bgcolor: fillColor || 'action.selected' }} />}
            <Typography variant="caption" sx={{ fontSize: 10, mt: 0.35 }}>
              {sampleLabel ?? value.toLocaleString()}
            </Typography>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

function deriveLegends(layerConfigs, visibility, localStyles) {
  const legends = [];
  for (const lc of layerConfigs) {
    if (visibility[lc.id] === false) continue;
    const ls = localStyles[lc.id] ?? {};
    const overrides = ls.styleOverrides ?? {};

    // TransmissionLayer — synthesize a Line Loading (%) legend entry.
    const groupName = ls.group_display_name || lc.display_name || lc.name;

    if (lc.deck_layer_type === 'TransmissionLayer' && ls.displayMode === 'capacity') {
      // Static capacity view: colors by a property, width by rating.
      if (ls.colorProperty && ls.categoryColors && Object.keys(ls.categoryColors).length) {
        const active = ls.filterEnabled && ls.filterProperty === ls.colorProperty
          ? new Set((ls.filterCategories || []).map(String)) : null;
        const cats = Object.keys(ls.categoryColors)
          .filter((c) => !active || active.has(String(c)))
          .sort((a, b) => (Number(b) - Number(a)) || String(a).localeCompare(String(b)));
        const colors = {};
        for (const c of cats) colors[c] = toRgbaArray(ls.categoryColors[c]);
        legends.push({
          layerId: lc.id, layerName: lc.display_name || lc.name,
          filterProperty: ls.colorProperty, label: ls.colorLabel || formatFieldLabel(ls.colorProperty),
          categoryColors: colors, categories: cats, type: 'categorical',
        });
      }
      const f = ls.capacityWidthFactor ?? 0.3;
      legends.push({
        layerId: lc.id, layerName: lc.display_name || lc.name,
        label: 'Line rating (MW), width', type: 'size', shape: 'line',
        samples: [250, 1000, 4000].map((mw) => ({
          value: mw,
          px: clampPx(Math.sqrt(mw) * f, ls.lineWidthMinPixels ?? 0.5, ls.lineWidthMaxPixels ?? 14),
        })),
      });
    } else if (lc.deck_layer_type === 'TransmissionLayer' && ls.displayMode === 'voltage') {
      const dom = Array.isArray(ls.voltageDomain) ? ls.voltageDomain : [0.92, 1.06];
      legends.push({
        layerId: lc.id,
        layerName: lc.display_name || lc.name,
        filterProperty: 'v_from_pu',
        label: 'Line Voltage (p.u.)',
        colormap: ls.voltageColormap ?? 'coolwarm',
        domainMin: Number(dom[0] ?? 0.92),
        domainMax: Number(dom[1] ?? 1.06),
        type: 'continuous',
      });
    } else if (lc.deck_layer_type === 'TransmissionLayer') {
      legends.push({
        layerId: lc.id,
        layerName: lc.display_name || lc.name,
        filterProperty: 'loading_pct',
        label: 'Line Loading (%)',
        colormap: (ls.colorMode && ls.colorMode !== 'piecewise') ? ls.colorMode : 'loading',
        domainMin: 0,
        domainMax: 100,
        type: 'continuous',
      });
    }

    if (lc.deck_layer_type === 'GeneratorLayer' && (ls.radiusUnits ?? 'meters') === 'pixels') {
      // Circle size in MW (pixel units only; meter radii change with zoom).
      const showCap = ls.capacityVisible ?? true;
      const showGen = ls.generationVisible ?? true;
      const what = !showGen ? (ls.capacitySource === 'nameplate' ? 'Installed capacity' : 'Available capacity')
        : showCap ? 'Generation in available capacity' : 'Generation';
      const scale = ls.radiusScale ?? 1;
      legends.push({
        layerId: ls.group_key || lc.id, layerName: groupName,
        label: `${what} (MW)`, type: 'size', shape: 'circle',
        samples: [100, 500, 1000].map((mw) => ({
          value: mw, px: clampPx(mw * scale, ls.radiusMinPixels ?? 0, ls.radiusMaxPixels ?? 100),
        })),
      });
    }

    if (ls.legendLabel) {
      // A single-color layer (e.g. an overlay): one swatch with its label.
      const c = toRgbaArray(ls.staticLineColor ?? ls.staticFillColor ?? [100, 149, 237, 180]);
      legends.push({
        layerId: lc.id, layerName: lc.display_name || lc.name, label: 'Layer',
        filterProperty: null, categoryColors: { [ls.legendLabel]: [c[0], c[1], c[2], 220] },
        categories: [ls.legendLabel], type: 'categorical',
      });
    }

    // TransmissionLayer colors come from its own loading/capacity logic
    // (legends above), not from the raw time-series style mapping.
    for (const sm of lc.deck_layer_type === 'TransmissionLayer' ? [] : (lc.style_mappings ?? [])) {
      const ovr = overrides[sm.id] ?? {};
      const stype = ovr.scale_type ?? sm.scale_type;
      const col = ovr.column ?? sm.column;

      // Proportional point-size legend (e.g. categorical solar sites sized by available MW)
      if ((sm.visual_property === 'getPointRadius' || sm.visual_property === 'getRadius')
          && (ls.radiusUnits ?? 'meters') === 'pixels') {
        const dMin = Number(ovr.domain_min ?? sm.domain_min ?? 0);
        const dMax = Number(ovr.domain_max ?? sm.domain_max ?? 1);
        const span = Math.max(1e-9, dMax - dMin);
        const scale = Number(ls.radiusScale ?? 1);
        const rMin = Number(ls.radiusMinPixels ?? 2);
        const rMax = Number(ls.radiusMaxPixels ?? 24);
        const fillRgba = toRgbaArray(ls.staticFillColor ?? [255, 201, 3, 240]);
        const strokeRgba = toRgbaArray(ls.staticLineColor ?? [15, 23, 42, 220]);
        const fillCss = `rgba(${fillRgba[0]}, ${fillRgba[1]}, ${fillRgba[2]}, ${(fillRgba[3] ?? 240) / 255})`;
        const strokeCss = `rgba(${strokeRgba[0]}, ${strokeRgba[1]}, ${strokeRgba[2]}, ${(strokeRgba[3] ?? 220) / 255})`;
        const rawTicks = [dMin + span * 0.15, dMin + span * 0.5, dMax];
        const samples = rawTicks.map((v, idx) => {
          const nice = v >= 10 ? Math.round(v) : Number(v.toFixed(1));
          const norm = Math.max(0, Math.min(1, (v - dMin) / span));
          const px = Math.min(18, clampPx(norm * scale, rMin, rMax));
          return {
            value: nice,
            label: idx === rawTicks.length - 1 ? `${nice.toLocaleString()}+` : nice.toLocaleString(),
            px,
          };
        });
        legends.push({
          layerId: lc.id,
          layerName: lc.display_name || lc.name,
          filterProperty: col,
          label: ls.sizeLegendLabel || (col === '__value__' ? 'Size' : formatFieldLabel(col)),
          type: 'size',
          shape: 'circle',
          fillColor: fillCss,
          strokeColor: strokeCss,
          samples,
        });
        continue;
      }

      // Color mappings produce continuous/categorical legends
      if (sm.visual_property !== 'fill_color' && sm.visual_property !== 'get_color'
          && sm.visual_property !== 'getColor' && sm.visual_property !== 'getFillColor') continue;

      if (stype === 'categorical') {
        const catColors = ovr.categoryColors ?? {};
        if (Object.keys(catColors).length === 0) continue;
        legends.push({
          layerId: lc.id,
          layerName: lc.display_name || lc.name,
          filterProperty: col,
          label: formatFieldLabel(col),
          categoryColors: catColors,
          categories: Object.keys(catColors),
          type: 'categorical',
        });
        continue;
      } else {
        const cmap = ovr.colormap ?? sm.colormap ?? 'viridis';
        const dMin = ovr.domain_min ?? sm.domain_min ?? 0;
        const dMax = ovr.domain_max ?? sm.domain_max ?? 1;
        legends.push({
          layerId: lc.id,
          layerName: lc.display_name || lc.name,
          filterProperty: col,
          label: formatFieldLabel(col),
          colormap: cmap,
          domainMin: dMin,
          domainMax: dMax,
          type: 'continuous',
        });
      }
    }

    // geoMappings-based categorical legend. Geometry-only layers (e.g. user
    // point layers from create_point_layer) carry their color rule in
    // geoMappings rather than a DB style_mapping. Prefer the live localStyle
    // override; fall back to the layer's default_style.geoMappings so the
    // legend auto-appears even when a layer arrives via the merge path
    // (reload-layers) that hasn't bootstrapped localStyle yet.
    const gm = ls.geoMappings ?? lc.default_style?.geoMappings ?? {};
    for (const vp of ['getFillColor', 'getColor']) {
      const m = gm[vp];
      if (!m || m.scale_type !== 'categorical') continue;
      const catColors = m.categoryColors ?? {};
      if (Object.keys(catColors).length === 0) continue;
      legends.push({
        // Grouped layers (GAT renewable + thermal) share one legend.
        layerId: ls.group_key || lc.id,
        filterLayerId: lc.id,
        layerName: groupName,
        filterProperty: m.property,
        label: m.label ?? (m.property === '__category' ? 'Category' : formatFieldLabel(m.property)),
        categoryColors: catColors,
        categories: Object.keys(catColors),
        type: 'categorical',
      });
    }
  }
  // Collapse aliased/duplicate entries: a layer often carries the same color
  // rule under both getFillColor and getColor (e.g. an agent set both), which
  // would otherwise render two identical legend blocks for one layer. Dedupe
  // by (layer, property, type) so each distinct legend shows once.
  const seen = new Set();
  return legends.filter((l) => {
    const key = `${l.layerId}|${l.type}|${l.filterProperty}|${l.label}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export default function LegendPanel({
  layerConfigs,
  visibility,
  localStyles,
  onFilterChange,
  bottomOffset = 0,    // room to clear a bottom ChartDock
  forceOpen = false,   // story chapters / agents: keep the legend visible
  rightOffset = 0,     // room to clear the chart tray on the right
}) {
  const legends = useMemo(
    () => deriveLegends(layerConfigs, visibility, localStyles),
    [layerConfigs, visibility, localStyles],
  );

  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [collapsedEntries, setCollapsedEntries] = useState(new Set());
  // Pinned = stay open at a fixed spot regardless of hover. Dragging the panel
  // auto-pins it (otherwise it hides the moment the cursor leaves the
  // bottom-right hover zone, and can't be reached at its new position).
  const [pinnedState, setPinned] = useState(false);
  const pinned = pinnedState || forceOpen;
  const panelRef = useRef(null);
  const posRef = useRef({ x: 0, y: 0 });

  const unpin = useCallback(() => {
    setPinned(false);
    posRef.current = { x: 0, y: 0 };
    if (panelRef.current) panelRef.current.style.transform = '';
  }, []);

  const toggleEntry = useCallback((key) => {
    setCollapsedEntries((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleDragPointerDown = useCallback((e) => {
    e.preventDefault();
    // Moving it out of the way should keep it there — pin so it no longer
    // depends on hovering the bottom-right zone.
    setPinned(true);
    e.target.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startY = e.clientY;
    const startPos = { ...posRef.current };
    function onMove(ev) {
      posRef.current = {
        x: startPos.x + (ev.clientX - startX),
        y: startPos.y + (ev.clientY - startY),
      };
      if (panelRef.current) {
        panelRef.current.style.transform = `translate(${posRef.current.x}px, ${posRef.current.y}px)`;
      }
    }
    function onUp(ev) {
      e.target.releasePointerCapture(ev.pointerId);
      e.target.removeEventListener('pointermove', onMove);
      e.target.removeEventListener('pointerup', onUp);
    }
    e.target.addEventListener('pointermove', onMove);
    e.target.addEventListener('pointerup', onUp);
  }, []);

  if (legends.length === 0) return null;

  // The panel lives inside a fixed hover zone. At rest only a small pill tab
  // is visible; hovering the zone or the panel itself reveals the full panel.
  // This keeps map real-estate uncluttered while the legend stays reachable.
  return (
    <Box
      sx={{
        position: 'fixed',
        bottom: 48 + bottomOffset,
        right: rightOffset,
        zIndex: 1400,
        width: 340,
        display: 'flex',
        justifyContent: 'flex-end',
        alignItems: 'flex-end',
        pb: 1,
        // The container never intercepts pointer events, so it can't block a
        // chart being scrubbed in the bottom-right corner. Only the small pill
        // (hover trigger) and the revealed/pinned body are interactive.
        pointerEvents: 'none',
        ...(pinned ? {
          // Pinned: always visible; the inline drag transform positions it.
          '& .legend-panel-body': { opacity: 1, pointerEvents: 'auto' },
        } : {
          '& .legend-panel-body': {
            opacity: 0,
            pointerEvents: 'none',
            transform: 'translateX(12px)',
            transition: 'opacity 0.2s ease, transform 0.2s ease',
          },
          // Reveal only when the pill (small target) or the panel itself is
          // hovered — so it doesn't pop up just because the cursor passed
          // through the bottom-right while working.
          '& .legend-pill:hover ~ .legend-panel-body, & .legend-panel-body:hover': {
            opacity: 1,
            pointerEvents: 'auto',
            transform: 'translateX(0)',
          },
        }),
      }}
    >
      {/* Visible-at-rest pill: the hover trigger (hidden once pinned). */}
      {!pinned && (
        <Box
          className="legend-pill"
          sx={{
            position: 'absolute',
            right: 0,
            bottom: 8,
            width: 6,
            height: Math.min(legends.length * 36 + 12, 120),
            borderRadius: '4px 0 0 4px',
            background: 'linear-gradient(to bottom, rgba(255,255,255,0.25), rgba(255,255,255,0.08))',
            pointerEvents: 'auto',
            cursor: 'pointer',
            // Invisible padding so the user doesn't have to hit a 6px sliver.
            '&::before': {
              content: '""',
              position: 'absolute',
              top: -10,
              bottom: -10,
              right: 0,
              left: -22,
            },
          }}
        />
      )}

      {/* Full panel — revealed on hover, or always shown when pinned */}
      <Box
        className="legend-panel-body"
        ref={panelRef}
        sx={{
          display: 'flex',
          flexDirection: 'column',
          gap: 0.5,
          maxHeight: '60vh',
          maxWidth: 300,
          mr: 1.5,
          overflow: 'auto',
        }}
      >
        {/* Drag handle row — minimal, no counter label */}
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 0.5,
            bgcolor: 'rgba(20,20,20,0.85)',
            backdropFilter: 'blur(6px)',
            border: '1px solid rgba(255,255,255,0.1)',
            borderRadius: 1.5,
            px: 1,
            py: 0.25,
          }}
        >
          <Box
            onPointerDown={handleDragPointerDown}
            sx={{ cursor: 'grab', display: 'flex', alignItems: 'center', '&:active': { cursor: 'grabbing' } }}
          >
            <DragIndicatorIcon sx={{ fontSize: 14, color: 'text.secondary' }} />
          </Box>
          <Typography variant="caption" sx={{ flex: 1, fontWeight: 600, color: 'text.primary' }}>
            Legend
          </Typography>
          <Tooltip title={pinned ? 'Unpin — return to the corner' : 'Pin open'}>
            <IconButton size="small" onClick={() => (pinned ? unpin() : setPinned(true))} sx={{ p: 0.25 }}>
              {pinned ? <PushPinIcon sx={{ fontSize: 14 }} /> : <PushPinOutlinedIcon sx={{ fontSize: 14 }} />}
            </IconButton>
          </Tooltip>
          <IconButton size="small" onClick={() => setPanelCollapsed((p) => !p)} sx={{ p: 0.25 }}>
            {panelCollapsed ? <ExpandMoreIcon sx={{ fontSize: 14 }} /> : <ExpandLessIcon sx={{ fontSize: 14 }} />}
          </IconButton>
        </Box>

        {/* Legend entries */}
        {!panelCollapsed && legends.map((legend) => {
          const key = `${legend.layerId}-${legend.label}`;
          if (legend.type === 'size') {
            return (
              <Box key={key}>
                <SizeLegend
                  label={`${legend.layerName}: ${legend.label}`}
                  samples={legend.samples}
                  shape={legend.shape}
                  fillColor={legend.fillColor}
                  strokeColor={legend.strokeColor}
                />
              </Box>
            );
          }
          return (
            <Box key={key}>
              <ColorMapLegend
                colormap={legend.colormap}
                domainMin={legend.domainMin}
                domainMax={legend.domainMax}
                categoryColors={legend.categoryColors}
                categories={legend.categories}
                label={`${legend.layerName}: ${legend.label}`}
                collapsed={collapsedEntries.has(key)}
                onCollapsedChange={() => toggleEntry(key)}
                onFilterChange={onFilterChange && legend.filterProperty ? (filter) => onFilterChange(legend.filterLayerId ?? legend.layerId, legend.filterProperty, filter) : undefined}
              />
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}
