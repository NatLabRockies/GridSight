import { useEffect, useRef } from 'react';
import { basemapById, saveHiddenCategories } from '../lib/basemaps.js';
import {
  fetchAllLayers,
  createPerspective,
  createStory,
  addStoryStep,
} from '../lib/loaders.js';
import bus from '../lib/stateBus.js';

/**
 * Subscribe to the `mcp` stateBus channel and route incoming MCP / AI-assistant
 * commands into App state and map actions.
 *
 * Uses a ref to always read the latest callbacks/refs without re-subscribing
 * on every render, preserving exact single-subscription semantics.
 */
export default function useMcpCommandRouter(deps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  useEffect(() => {
    return bus.subscribe('mcp', async (payload) => {
      if (!payload) return;
      const {
        handleApplyPerspective,
        layout,
        ui,
        map,
        mapRef,
        extensions,
        setHiddenBasemapCategories,
        refreshExtensionsAndLayers,
        bootstrapLayers,
        filterLayersByExtensions,
        handleAILayerVisibilityChanged,
        handleAILayerStyleChanged,
        handleAILayerGeoMappingChanged,
        updateBaseLayer,
        layerToDatasetsRef,
        timeseriesBuffersRef,
        setLegendOpen,
        setCompareConfig,
        setCompareOpen,
        setCompareMountKey,
        captureLiveStateRef,
      } = depsRef.current;

      try {
        if (payload.type === 'apply-perspective' && payload.perspectiveId != null) {
          handleApplyPerspective(payload.perspectiveId);
        } else if (payload.type === 'apply-story' && payload.storyId != null) {
          layout.setActiveStory(payload.storyId);
        } else if (payload.type === 'set-basemap-detail' && Array.isArray(payload.hidden)) {
          // Declarative: the payload IS the hidden set, so the assistant does
          // not have to know the current state to reach a target one.
          const next = new Set(payload.hidden);
          setHiddenBasemapCategories(next);
          saveHiddenCategories(next);
        } else if (payload.type === 'extensions-changed') {
          await refreshExtensionsAndLayers({
            forceReloadData: payload.reason === 'refresh',
          });
        } else if (payload.type === 'reload-layers') {
          // A layer was created server-side (e.g. via MCP create_point_layer).
          // Re-fetch and merge so it appears live without a scenario reload.
          const all = await fetchAllLayers();
          await bootstrapLayers(filterLayersByExtensions(all, extensions), {});
        } else if (payload.type === 'remove-layer' && payload.layerId != null) {
          map.removeLayer(Number(payload.layerId));
        } else if (payload.type === 'set-layer-visibility' && payload.layerId != null) {
          handleAILayerVisibilityChanged(Number(payload.layerId), !!payload.visible);
        } else if (payload.type === 'set-layer-style' && payload.layerId != null && payload.mapping) {
          handleAILayerStyleChanged(Number(payload.layerId), payload.mapping);
        } else if (
          payload.type === 'set-layer-geo-mapping'
          && payload.layerId != null
          && (payload.mapping || payload.style)
        ) {
          handleAILayerGeoMappingChanged(
            Number(payload.layerId),
            payload.visualProperty,
            payload.mapping,
            payload.style,
          );
        } else if (payload.type === 'popout-legend' && payload.layerId != null) {
          const all = await fetchAllLayers();
          const lc = all.find((l) => l.id === Number(payload.layerId));
          const gf = lc?.default_style?.geoMappings?.getFillColor;
          if (gf?.scale_type === 'categorical') {
            layout.setMapLegend({
              layerId: lc.id,
              filterProperty: gf.property,
              label: gf.label ?? gf.property,
              categoryColors: gf.categoryColors ?? {},
              categories: Object.keys(gf.categoryColors ?? {}),
            });
            ui.setLegendCollapsed(false);
          }
        } else if (
          payload.type === 'set-basemap'
          && (payload.basemap || Array.isArray(payload.hiddenFeatures))
        ) {
          if (payload.basemap) {
            updateBaseLayer(basemapById(payload.basemap).id);
          }
          if (Array.isArray(payload.hiddenFeatures)) {
            const next = new Set(payload.hiddenFeatures);
            setHiddenBasemapCategories(next);
            saveHiddenCategories(next);
          }
        } else if (payload.type === 'inspect-layers' && payload.requestId) {
          const KEYS = [
            'radiusScale', 'radiusMinPixels', 'radiusMaxPixels', 'radiusUnits',
            'widthScale', 'widthMinPixels', 'widthMaxPixels', 'opacity', 'visible',
            'generationVisible', 'capacityVisible', 'filterEnabled', 'filterRange',
          ];
          const ov = window.__gsOverlay;
          const deck = ov?._deck;
          const m = ov?._map;
          let deckInfo = null;
          try {
            const managed = deck?.layerManager?.getLayers?.() ?? [];
            deckInfo = {
              initialized: !!deck?.isInitialized,
              metrics: deck?.metrics
                ? {
                    fps: deck.metrics.fps,
                    framesRedrawn: deck.metrics.framesRedrawn,
                    redrawCount: deck.metrics.redraw,
                  }
                : null,
              needsRedraw: deck?.needsRedraw?.({ clearRedrawFlags: false }) ?? null,
              managed: managed.filter((l) => !l.parent).map((l) => ({
                id: l.id,
                loaded: l.isLoaded,
                visible: l.props.visible,
                numInstances: l.getNumInstances?.() ?? null,
                sublayers: (l.getSubLayers?.() || []).length,
              })),
              attachedToMap: m
                ? (window.__gsDeckLayers || []).filter((l) => l && m.getLayer(l.id)).map((l) => l.id)
                : null,
              pendingLayerUpdate: deck?.layerManager?.needsUpdate?.() || false,
              animationLoop: deck?.animationLoop
                ? {
                    running: !!deck.animationLoop._running,
                    frameId: deck.animationLoop._animationFrameId ?? null,
                  }
                : null,
              layerApplies: window.__gsLayerApplies || 0,
              viewport: deck?.getViewports?.()[0]
                ? { w: deck.getViewports()[0].width, h: deck.getViewports()[0].height }
                : null,
            };
          } catch (e) {
            deckInfo = { error: String(e?.message || e) };
          }
          const result = {
            deck: deckInfo,
            layers: (window.__gsDeckLayers || []).map((l) => {
              const p = l.props || {};
              const out = {
                id: l.id,
                class: l.constructor?.name,
                count: Array.isArray(p.data) ? p.data.length : (p.data?.length ?? null),
              };
              for (const k of KEYS) if (p[k] !== undefined) out[k] = p[k];
              return out;
            }),
            window: (() => {
              const st = window.__gsMapState;
              if (!st) return null;
              const FK = [
                'filterEnabled', 'filterProperty', 'filterCategories', 'hoverCategory',
                'displayMode', 'generationVisible', 'capacityVisible',
              ];
              const per = {};
              for (const lc of st.configs || []) {
                const ls = st.localStyle?.[lc.id] || {};
                const o = { visible: st.visibility?.[lc.id] !== false, hasGeo: !!st.geo?.[lc.id] };
                for (const k of FK) if (ls[k] !== undefined) o[k] = ls[k];
                const ds = layerToDatasetsRef.current.get(lc.id);
                if (ds) {
                  o.buffers = Object.fromEntries([...ds].map(([role, dsId]) => {
                    const b = timeseriesBuffersRef.current.get(dsId);
                    return [
                      role,
                      b ? { dsId, hasIndex: b.getTimestampAtIndex?.(window.__gsClockIndex) != null } : null,
                    ];
                  }));
                }
                per[lc.id] = o;
              }
              const dd = window.__gsDrillDown;
              return {
                clockIndex: window.__gsClockIndex,
                drillDown: dd
                  ? {
                      hiddenLayers: [...(dd.hiddenLayers || [])],
                      shownLayers: [...(dd.shownLayers || [])],
                      filteredLayers: [...(dd.filteredLayers || [])],
                      zoomThreshold: dd.zoomThreshold,
                    }
                  : null,
                layers: per,
              };
            })(),
          };
          const g = window.__GRIDSIGHT__;
          const q = g?.apiKey ? `?api_key=${encodeURIComponent(g.apiKey)}` : '';
          await fetch(`${g?.backendUrl || ''}/internal/capture/result/${encodeURIComponent(payload.requestId)}${q}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ notes: [JSON.stringify(result)] }),
          }).catch((e) => console.error('[inspect-layers] upload failed', e));
        } else if (payload.type === 'set-legend-open') {
          setLegendOpen(!!payload.open);
        } else if (payload.type === 'configure-compare') {
          const active = payload.active !== false;
          setCompareConfig(payload.config || null);
          setCompareOpen(active);
          if (active) setCompareMountKey((k) => k + 1);
        } else if (payload.type === 'capture-view' && payload.requestId) {
          const { captureView } = await import('../lib/captureView.js');
          let result;
          try {
            result = await captureView({
              map: mapRef.current?.getMap?.(),
              includeUi: payload.includeUi !== false,
              maxWidth: payload.maxWidth || 1600,
            });
          } catch (e) {
            result = { error: String(e?.message || e) };
          }
          const g = window.__GRIDSIGHT__;
          const base = g?.backendUrl || '';
          const q = g?.apiKey ? `?api_key=${encodeURIComponent(g.apiKey)}` : '';
          await fetch(`${base}/internal/capture/result/${encodeURIComponent(payload.requestId)}${q}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(result),
          }).catch((e) => console.error('[capture-view] upload failed', e));
        } else if (payload.type === 'capture-perspective') {
          const capture = captureLiveStateRef.current;
          const blob = capture ? await capture() : null;
          if (!blob) return;
          const { id: perspectiveId } = await createPerspective({
            name: payload.name || 'Saved view',
            description: payload.description || '',
            config: blob,
          });
          if (payload.storyName && perspectiveId != null) {
            const { id: storyId } = await createStory({
              name: payload.storyName,
              description: payload.description || '',
            });
            if (storyId != null) {
              await addStoryStep(storyId, {
                perspective_id: perspectiveId,
                narration: payload.description || '',
              });
            }
          }
        }
      } catch (e) {
        console.warn('[App] mcp channel error:', e);
      }
    });
  }, []);
}
