import Tray from "./Tray.jsx";
import React, { useState, useEffect, useRef, useMemo, useCallback, Suspense, lazy } from "react";
import {
  DEFAULT_BASEMAP_ID, basemapById, applyFeatureVisibility,
  loadHiddenCategories, saveHiddenCategories,
} from '../lib/basemaps.js';
import { sortForDrawing } from '../lib/drawOrder.js';
import "./app.css";
import MapView, { AttributionControl } from "react-map-gl/maplibre";
import { reportError } from '../lib/errorReporter.js';
import DeckGLOverlay from "./map/DeckGLOverlay.jsx";
import {
  styled,
  useTheme,
} from "@mui/material/styles";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Paper from "@mui/material/Paper";
import Typography from "@mui/material/Typography";
import Drawer from "@mui/material/Drawer";
import List from "@mui/material/List";
import IconButton from "@mui/material/IconButton";
import Divider from "@mui/material/Divider";
import Tooltip from "@mui/material/Tooltip";
import AutoAwesomeIcon from "@mui/icons-material/AutoAwesome";
import ChevronLeftIcon from "@mui/icons-material/ChevronLeft";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import ListItem from "@mui/material/ListItem";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import AccessTimeIcon from "@mui/icons-material/AccessTime";
import LayersIcon from "@mui/icons-material/Layers";
import FolderOpenIcon from "@mui/icons-material/FolderOpen";
import ChatPanel from "./chat/ChatPanel.jsx";
import DataPreviewPanel from "./controllers/DataPreviewPanel.jsx";
import ColorMapLegend from "./controllers/ColorMapLegend.jsx";
import LegendPanel from "./controllers/LegendPanel.jsx";
import ChartFrame from "./charts/ChartFrame.jsx";
import { getPanelDef } from "../lib/panelRegistry.jsx";
import SyncIcon from "@mui/icons-material/Sync";
import SyncDisabledIcon from "@mui/icons-material/SyncDisabled";
import Draggable from "react-draggable";
import ClockOverlay from "./shell/ClockOverlay.jsx";
import DialogsHost from "./shell/DialogsHost.jsx";
import BusSyncHost from "./shell/BusSyncHost.jsx";
import ViewportDebugHUD from "./shell/ViewportDebugHUD.jsx";
import SidebarHeader from "./shell/sidebar/SidebarHeader.jsx";
import ExtensionsSection from "./shell/sidebar/ExtensionsSection.jsx";
import SidebarToolsList from "./shell/sidebar/SidebarToolsList.jsx";
import WeatherControlsPanel from "./panels/WeatherControlsPanel.jsx";
import LegacyLegend from "./shell/LegacyLegend.jsx";
import FloatingActionButtons from "./shell/FloatingActionButtons.jsx";

import {
  createGenericLayer,
  createHighlightLayer,
  buildDataIndex,
} from "../lib/layer_generators.js";
import {
  fetchScenarioLayers,
  fetchAllLayers,
  fetchInputControls,
  setInputControl,
  fetchGeometryData,
  fetchDatasetData,
  fetchExtensions,
  setExtensionPreference,
  fetchPerspective,
  updatePerspective,
  createPerspective,
  createStory,
  addStoryStep,
  invalidateCachePrefix,
  queryExtension,
} from "../lib/loaders.js";
import {
  captureViewState,
  applyViewState,
  DEFAULT_CHART_BOARD,
  normalizeChartBoardConfig,
} from "../lib/viewState.js";
import {
  DEFAULT_WEATHER_STATE,
  WEATHER_PRESETS,
  normalizeWeatherConfig,
  buildStormTimestamps,
  getNexradRegionBbox,
  getNexradFrameSize,
  getCachedNexradBitmap,
  loadNexradFrameBitmap,
  buildFastNexradBitmapLayer,
  buildWeatherChoroplethLayer,
  buildWeatherWindLayer,
} from "../lib/weatherLayers.js";
import { decodeCompareSlotParam, normalizeTileConfig } from "../lib/compareStyling.js";
import { buildTileTreePreset, splitLeaf } from "../lib/compareTiling.js";
import { TimeseriesBuffer } from "../lib/TimeseriesBuffer.js";
import { formatClockTimestamp } from "../lib/clockTimezone.js";
import useChartDAG from "../lib/useChartDAG.js";
import { useCategoryColors } from "../lib/categoryColors.jsx";
import bus, { openSyncedTab } from "../lib/stateBus.js";
import useClockEngine from "../hooks/useClockEngine.js";
import useChartFrames from "../hooks/useChartFrames.js";
import useGpuPreference from "../hooks/useGpuPreference.js";
import useShowStats from "../hooks/useShowStats.js";
import useForceDpr1 from "../hooks/useForceDpr1.js";
import useMaxCanvasSize from "../hooks/useMaxCanvasSize.js";
import useWorkerPrecompute from "../hooks/useWorkerPrecompute.js";
import useGpuTimeseries from "../hooks/useGpuTimeseries.js";
import useMcpCommandRouter from "../hooks/useMcpCommandRouter.js";
import { useDisplayScale } from "../lib/DisplayScaleContext.jsx";
import { applyVerticalFillMinZoom, applyRenderPixelRatio } from "../lib/mapCamera.js";
import {
  allowsHoverTooltip,
  allowsClickTooltip,
  resolveLayerTooltipMode,
} from "../lib/tooltipMode.js";
import { logViewport } from "../lib/viewportDebug.js";
import useExtensionsCatalog from "../hooks/useExtensionsCatalog.js";
import { useActiveStoryPrompts } from "../hooks/useActiveStoryPrompts.js";
import { useChartFrameRenderers } from "../hooks/useChartFrameRenderers.jsx";
import { useLayerActions } from "../hooks/useLayerActions.js";
import { useScenarioLayerSync } from "../hooks/useScenarioLayerSync.js";
import useSpatialViewportLayers, { isSpatialLayer } from "../hooks/useSpatialViewportLayers.js";
import { useAiActions } from "../hooks/useAiActions.js";
import { useUiPanelState } from '../state/uiPanelState.js';
import { useMapDataState } from '../state/mapDataState.js';
import { useClockUIState } from '../state/clockUIState.js';
import { useExtensionDialogState } from '../state/extensionDialogState.js';
import { useLayoutState } from '../state/layoutState.js';
import { useLayerVersionState } from '../state/layerVersionState.js';
const EntityInteractionManager = lazy(() => import("./interaction/EntityInteractionManager.jsx"));
const ScenarioChartsPanel = lazy(() => import("./charts/ScenarioChartsPanel.jsx"));
const AiChartPanel = lazy(() => import("./charts/AiChartPanel.jsx"));
const BuiltinTimeseriesPanel = lazy(() => import("./charts/BuiltinTimeseriesPanel.jsx"));
const ExtensionPanelHost = lazy(() => import("./controllers/ExtensionPanelHost.jsx"));
const CompareWorkspace = lazy(() => import("./compare/CompareWorkspace.jsx"));
const ChartBoardWorkspace = lazy(() => import("./charts/ChartBoardWorkspace.jsx"));
import ChartTrayContainer from './shell/ChartTrayContainer.jsx';
import ChartsMenu from './shell/ChartsMenu.jsx';
import ChartDocks from './shell/ChartDocks.jsx';
import "maplibre-gl/dist/maplibre-gl.css";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DRAWER_FULL = 240;
const DRAWER_ICONS = 56;

// ---------------------------------------------------------------------------
// Styled components
// ---------------------------------------------------------------------------

const Main = styled("main", {
  shouldForwardProp: (prop) => prop !== "open" && prop !== "drawerWidth",
})(({ theme, open, drawerWidth: dw }) => ({
  flexGrow: 1,
  padding: theme.spacing(3),
  transition: theme.transitions.create("margin", {
    easing: theme.transitions.easing.sharp,
    duration: theme.transitions.duration.leavingScreen,
  }),
  marginLeft: open ? 0 : `-${dw || DRAWER_FULL}px`,
}));

const DrawerHeader = styled("div")(({ theme }) => ({
  display: "flex",
  alignItems: "center",
  padding: theme.spacing(0, 1),
  ...theme.mixins.toolbar,
  justifyContent: "flex-end",
}));

// ---------------------------------------------------------------------------
// DeckGL overlay bridge
// ---------------------------------------------------------------------------

// deck.gl reports layer failures (shader compile, attribute update,
// layer-class swap) through onError, and by default only logs them. A
// failing layer can stop the whole overlay from drawing, so send these to
// the agent-readable error log (MCP get_errors).
function handleDeckError(error, layer) {
  reportError('deck', `deck.gl error${layer ? ` in layer ${layer.id}` : ''}: ${error?.message || error}`,
    { stack: String(error?.stack || '').slice(0, 1500) });
  return true;
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export function App() {
  const theme = useTheme();
  // Legend shown open (not only on hover). Saved with perspectives so a
  // story chapter can show its legend; MCP set_legend_open toggles it.
  const [legendOpen, setLegendOpen] = useState(false);
  const legendOpenRef = useRef(false);
  legendOpenRef.current = legendOpen;

  // Window role and view mode from URL params
  const [windowRole] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('role') || 'full';
  });
  const [viewMode] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('view') || 'full'; // 'full', 'chartTray', 'display'
  });
  const [popoutCompareSpec] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return decodeCompareSlotParam(params.get('compareSlot'));
  });
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareConfig, setCompareConfig] = useState(null);
  const [compareMountKey, setCompareMountKey] = useState(0);
  const [compareStepIndex, setCompareStepIndex] = useState(null);
  const [compareStepRequest, setCompareStepRequest] = useState(null);
  const [tileStylingSession, setTileStylingSession] = useState(null);
  const appliedTileStyleRef = useRef(null);
  const compareOpenRef = useRef(false);
  compareOpenRef.current = compareOpen;
  const compareConfigRef = useRef(null);
  compareConfigRef.current = compareConfig;
  const [weatherState, setWeatherState] = useState(() => ({ ...DEFAULT_WEATHER_STATE }));
  const weatherStateRef = useRef(weatherState);
  weatherStateRef.current = weatherState;
  const [chartBoardState, setChartBoardState] = useState(() => ({ ...DEFAULT_CHART_BOARD, widgets: [] }));
  const chartBoardStateRef = useRef(chartBoardState);
  chartBoardStateRef.current = chartBoardState;
  const [weatherFrame, setWeatherFrame] = useState({ features: [], wind_vectors: [], timestamps: [], timestamp_utc: '' });
  const [nexradFrame, setNexradFrame] = useState({ image: null, bounds: null, ts: '' });
  const [weatherCaches, setWeatherCaches] = useState([]);
  const [nexradCachedTiles, setNexradCachedTiles] = useState(0);
  const [weatherLoading, setWeatherLoading] = useState(false);
  const [windPhase, setWindPhase] = useState(0);
  const isDisplay = windowRole === 'display' || viewMode === 'display';
  const isController = windowRole === 'controller';

  const ui = useUiPanelState();
  const map = useMapDataState();
  const clockUi = useClockUIState();
  const extDialogs = useExtensionDialogState();
  const layout = useLayoutState();
  const versions = useLayerVersionState();

  const open = true; // sidebar is always visible
  const showLabels = ui.state.sidebarMode === 'full';
  const currentDrawerWidth = ui.state.sidebarMode === 'icons' ? DRAWER_ICONS : DRAWER_FULL;

  const handleDrawerToggle = () => {
    if (ui.state.sidebarMode === 'full') {
      layout.setListItemOpen({ layers: false, data: false, inputControls: false, animation: false, display: false, extensions: false, compute: false, agentIntegration: false, developer: false });
      ui.collapseDrawer();
    } else {
      ui.setSidebarMode('full');
    }
  };

  // ── Extension manifests + per-extension scenario chart specs ─────────────
  // Both fetches live in useExtensionsCatalog. setExtensions is exposed so
  // optimistic local updates (extension toggle, scenario create) can patch
  // the cached manifest list without waiting for a re-fetch round-trip.
  const {
    extensions, extensionsLoaded, scenarioChartSpecs, setExtensions,
    refreshScenarioCharts,
  } = useExtensionsCatalog();

  // Scenario-charts menu (which extension's "Charts" button is currently open)
  // -> ui.state.chartsMenu / ui.setChartsMenu
  // Open scenario chart panels. Each entry is ONE ChartFrame and can host
  // multiple charts stacked vertically (via the "combine" action), all
  // sharing a single toolbar + x-axis. Shape:
  //   { key, charts: [{ extName, spec }, ...], anchorMode }
  // useChartFrames owns the state, all CRUD ops, and the 'charts' bus
  // surface (open-frame / close-frame / sync-request).
  const {
    frames: openScenarioCharts,
    setFrames: setOpenScenarioCharts,
    framesRef: openScenarioChartsRef,
    openScenarioChart: hookOpenScenarioChart,
    openEntityChart,
    openBuiltinTimeseries,
    openCompareEntityChart,
    openPanel,
    closeFrame: closeScenarioChart,
    setAnchor: setScenarioChartAnchor,
    setGeom: setScenarioChartGeom,
    combine: combineScenarioCharts,
    split: splitScenarioChart,
    transfer: transferScenarioChart,
  } = useChartFrames({ defaultAnchor: 'tray' }); // charts pop up docked in the tray; float on demand

  function openScenarioChart(extName, spec) {
    hookOpenScenarioChart(extName, spec);
    ui.setChartsMenu(null);
  }

  // Live refresh of already-open chart frames when the catalog re-fetches
  // (e.g. after GAT display-group color writes — useExtensionsCatalog bumps
  // its refreshTick which yields a new scenarioChartSpecs object). Each
  // open chart holds a captured spec object; here we swap in the fresh
  // one when the (extName, spec.name) tuple matches and the chart_options
  // actually differ. JSON stringify is cheap for a single spec and avoids
  // re-rendering when nothing actually changed.
  useEffect(() => {
    setOpenScenarioCharts((prev) => {
      let anyChange = false;
      const next = prev.map((frame) => {
        let frameChanged = false;
        const newCharts = (frame.charts || []).map((c) => {
          if (!c?.extName || !c?.spec?.name) return c;
          const fresh = (scenarioChartSpecs[c.extName] || []).find(
            (s) => s.name === c.spec.name,
          );
          if (!fresh || fresh === c.spec) return c;
          if (JSON.stringify(fresh.chart_options) === JSON.stringify(c.spec.chart_options)) {
            return c;
          }
          frameChanged = true;
          return { ...c, spec: fresh };
        });
        if (frameChanged) {
          anyChange = true;
          return { ...frame, charts: newCharts };
        }
        return frame;
      });
      return anyChange ? next : prev;
    });
  }, [scenarioChartSpecs, setOpenScenarioCharts]);

  // Dock sizes — reported by ChartDock on every resize. Used by siblings
  // that need to dodge the dock (map legends, chart tray) so they stay
  // visible when the dock is open.
  const [bottomDockSize, setBottomDockSize] = useState(0);
  const hasBottomDock = openScenarioCharts.some((c) => c.anchorMode === 'bottom');
  const legendBottomOffset = hasBottomDock ? bottomDockSize : 0;

  // Group open scenario-chart entries by anchor mode and build a shared
  // render helper. Lifted out of the JSX so the ChartTray (far down) can
  // also render tray-mode frames via the same path.
  const groupedScenarioCharts = { floating: [], 'side-left': [], 'side-right': [], bottom: [], tray: [] };
  openScenarioCharts.forEach((entry) => {
    (groupedScenarioCharts[entry.anchorMode] ?? groupedScenarioCharts.floating).push(entry);
  });

  // Per-AI-chart anchor mode (chartDAG only knows 'floating'/'tray'/'chat',
  // so we layer side/bottom anchors on top via this map). When the user
  // picks a non-tray anchor we stash it here and tell chartDAG the chart
  // is 'floating'; when they pick 'tray' we forward to chartDAG.
  const [aiAnchorModes, setAiAnchorModes] = useState({}); // chartId -> anchorMode
  const aiAnchorFor = (chart) => {
    if (chart.placement === 'tray') return 'tray';
    return aiAnchorModes[chart.id] || 'floating';
  };
  const setAiAnchor = (chartId, mode) => {
    if (mode === 'tray') {
      chartDAG.setPlacement(chartId, 'tray');
      setAiAnchorModes((prev) => {
        const { [chartId]: _, ...rest } = prev;
        return rest;
      });
    } else {
      chartDAG.setPlacement(chartId, 'floating');
      setAiAnchorModes((prev) => ({ ...prev, [chartId]: mode }));
    }
  };
  const candidateTitleFor = (entry) => {
    if (entry.kind === 'compare-entity') {
      const c = entry.compare || {};
      return c.entity?.properties?.name || c.entity?.entity_id || 'Compare Entity';
    }
    if (entry.kind === 'builtin-ts') {
      const b = entry.builtin || {};
      return `${b.label || 'Timeseries'} — ${b.entityId}`;
    }
    if (entry.charts.length > 1) return `${entry.charts.length} charts`;
    const c = entry.charts[0];
    const base = c?.spec?.display_name || c?.spec?.name || 'Untitled chart';
    return c?.entityId ? `${base} — ${c.entityId}` : base;
  };
  // Chart-frame renderers are built via useChartFrameRenderers below
  // (after currentTime / handleApplyPerspective / handleExtensionToggle
  // exist) and consumed in the JSX further down.

  // ── Scenario state ────────────────────────────────────────────────────────
  const [scenarioState, updateScenarioState] = useState({
    project: "",
    scenario: "",
  });

  const onSChange = (value) => updateScenarioState(value);

  // ── Base layer ────────────────────────────────────────────────────────────
  // Tracked by registry id (string) — clean to sync across displays and to
  // know whether feature toggles apply (vector vs raster). Resolved to a
  // MapLibre style at render via basemapById().
  const [BaseLayer, updateBaseLayer] = useState(DEFAULT_BASEMAP_ID);
  // Basemap feature categories the operator has hidden (streets, waterways, …)
  // to declutter — especially on the wall. Persisted across reloads.
  const [hiddenBasemapCategories, setHiddenBasemapCategories] = useState(loadHiddenCategories);
  // Ref mirror so the map's `style.load` handler (attached once) always reads
  // the current hidden set without re-binding.
  const hiddenBasemapCategoriesRef = useRef(hiddenBasemapCategories);
  hiddenBasemapCategoriesRef.current = hiddenBasemapCategories;
  // Same pattern for the open extension sub-tray (see refreshExtensionsAndLayers).
  const expandedExtRef = useRef(null);
  expandedExtRef.current = ui.state.expandedExt;
  const toggleBasemapCategory = (catId) => {
    setHiddenBasemapCategories((prev) => {
      const next = new Set(prev);
      if (next.has(catId)) next.delete(catId); else next.add(catId);
      saveHiddenCategories(next);
      return next;
    });
  };
  // Re-apply when the operator toggles a category (same style, no reload).
  useEffect(() => {
    const m = mapRef.current?.getMap?.();
    if (m) applyFeatureVisibility(m, hiddenBasemapCategories);
  }, [hiddenBasemapCategories]);

  // ── Generic layer state ────────────────────────────────────────────────────
  // genericLayerConfigs: layer records from the DB (geometry + datasets + style_mappings)
  // genericLayerGeo: { layerId -> GeoJSON FeatureCollection }
  // genericLayerData: { layerId -> Map(joinKey -> row|number) }
  //   static dataset: Map<entityId -> rowObject>   (from buildDataIndex)
  //   timeseries:     Map<entityId -> number>       (from TimeseriesBuffer at current index)
  // genericLayerVisibility: { layerId -> boolean }
  // Generic layer state (configs, geo, data, visibility, localStyle, anchoredLayers, anchoredCharts)
  // now lives in `map` (useMapDataState).
  // handleAnchorToggle / handleChartAnchorToggle now come from useLayerActions
  // (called further down, after autoRescaleColormap is defined).
  // inputControlRefreshKey lives in `versions` (useLayerVersionState).

  // Extension chart specs + data are cached by name (cachedRequest). With
  // stable chart names (no control-state token), the cache key no longer
  // changes when controls change — so bust the chart caches whenever the
  // input-control refresh key bumps. That key is synced across tabs via the
  // 'controls' channel, so a follower display busts + re-fetches too and
  // picks up the controller's selection from the shared extension instance.
  // (Static layer datasets use cache:'no-store', so they need no busting.)
  useEffect(() => {
    invalidateCachePrefix('chart-data:');
    invalidateCachePrefix('ext-charts:');
  }, [versions.state.inputControlRefreshKey]);

  // Shared categorical color map — used by charts and map layers
  const { registerCategories } = useCategoryColors();

  // Reactive chart DAG — manages active charts and refreshes them on data changes
  const chartDAG = useChartDAG(registerCategories);

  // ── StateBus initialization (session-based, opt-in sync) ─────────────────
  const [sessionBorderFlash, setSessionBorderFlash] = useState(false);
  useEffect(() => {
    // Load session + sync flags from URL params (auto-join if ?join_session=...)
    bus.loadFromURL();

    // Flash border when another tab requests identification
    const unflash = bus.onFlash(() => {
      setSessionBorderFlash(true);
      setTimeout(() => setSessionBorderFlash(false), 1500);
    });

    return () => {
      unflash();
      // Don't destroy the bus — it's a singleton that survives HMR re-mounts.
      // The discovery heartbeat continues running in the background.
    };
  }, []);

  // Hide the local ChartTray when a peer in the session is the dedicated
  // chart-tray view (view=chartTray). The tray "moved" to the popout; if
  // the user closes that popout, this returns to true and the tray
  // reappears with its existing contents (state is preserved locally).
  useEffect(() => {
    const check = () => {
      const sid = bus.getSessionId();
      if (!sid) { layout.setTrayPoppedOut(false); return; }
      const has = bus.discovery.getTabs().some(
        (t) => t.sessionId === sid && (t.url || '').includes('view=chartTray')
      );
      layout.setTrayPoppedOut(has);
    };
    check();
    const unsub = bus.discovery.onChange(check);
    const onSyncChange = bus.onSyncChange(check);
    return () => { unsub(); onSyncChange(); };
  }, []);

  // NOTE: StateBus sync hooks moved below after all useState declarations

  // ── WebGPU support + user preference ─────────────────────────────────────
  // `gpu.active` is the boolean to pass to consumers that opt into a
  // WebGPU code path (chartgpu-react). It's true only when the browser
  // supports WebGPU AND the user hasn't toggled it off in Settings.
  // The user-facing status + toggle live in the Settings panel.
  const gpu = useGpuPreference();
  const stats = useShowStats();
  const forceDpr1 = useForceDpr1();
  const maxCanvasSize = useMaxCanvasSize();
  const workerPrecompute = useWorkerPrecompute();
  const gpuTimeseries = useGpuTimeseries();
  // CSS `body { zoom: scale }` is applied by DisplayScaleProvider for wide
  // monitors (auto-scale starts at 3440px). Anything positioned with
  // `position: fixed` + `vh` units has its real-pixel footprint multiplied
  // by `displayScale`, so the Tray needs to divide by it to fit visibly.
  const { scale: displayScale } = useDisplayScale();
  const gpuCapabilities = {
    webgpu: gpu.active,
    supported: gpu.supported,
    adapter: gpu.adapter,
    checked: gpu.checked,
  };

  // Holds TimeseriesBuffer instances keyed by datasetId (not layerId) to avoid
  // duplicate buffers when multiple layers share the same timeseries dataset.
  /** @type {React.MutableRefObject<Map<number, TimeseriesBuffer>>} */
  const mapRef = useRef(null);

  // Track cross-layer drill-down so zoom-out can reverse it.
  // { hiddenLayers: [id, …], shownLayers: [id, …], filteredLayers: [{ id, prev }, …], zoomThreshold: number }
  const drillDownRef = useRef(null);
  // Monotonic counter bumped whenever any buffer's currentValues changes.
  // Triggers React re-render so deck.gl layers pick up new data.
  // tsVersion lives in `versions` (useLayerVersionState).
  // Bumped whenever a static (non-timeseries) layer dataset is re-fetched.
  // Threaded into createGenericLayer so deck.gl's updateTriggers see a
  // new sig and re-evaluate fillColor accessors against the fresh dataIndex.
  // staticVersion lives in `versions` (useLayerVersionState).

  // ── Clock / animation state ───────────────────────────────────────────────
  // useClockEngine owns the rAF tick + bus sync. Only the *anchor*
  // (animate, frequency, range, startWallTime, startIndex, showClock)
  // travels over the bus; the live index is computed locally from the
  // anchor on every animation frame so two tabs don't race-publish
  // per-tick index updates.
  const [clockState, updateClockState, broadcastClockAnchor] = useClockEngine();

  // StateBus sync hooks + viewport/extensions subscribers live in BusSyncHost
  // (mounted in the render tree below).
  // 'clock' channel sync is handled inside useClockEngine — see hook for
  // the anchor/derived-index split.

  // ── Scenario-driven layer sync (refs + bootstrap + filter + autoRescale + effect)
  const layerSync = useScenarioLayerSync({
    scenarioState,
    extensions,
    extensionsLoaded,
    map,
    versions,
    updateClockState,
  });
  const {
    timeseriesBuffersRef,
    layerToDatasetsRef,
    scenarioGenRef,
    bootstrapLayers,
    filterLayersByExtensions,
    autoRescaleColormap,
    pendingPerspectiveStyleRef,
  } = layerSync;

  // Viewport-driven loading for spatial (DuckDB-backed) geometry layers. Only
  // the features inside the current map bounds are fetched, at a zoom-
  // appropriate detail. Fired on moveend (below) and when the set of visible
  // spatial layers changes.
  const setSpatialLayerGeo = useCallback(
    (layerId, fc) => map.setLayerGeo(layerId, fc),
    [map],
  );
  const refetchSpatialViewport = useSpatialViewportLayers({
    layers: map.state.configs,
    visibility: map.state.visibility,
    localStyle: map.state.localStyle,
    onGeo: setSpatialLayerGeo,
  });

  // Fetch an initial viewport whenever the set of visible spatial layers
  // changes (e.g. a spatial layer is added or toggled on) — otherwise nothing
  // shows until the user first pans. Uses the map's current bounds/zoom.
  const visibleSpatialKey = (map.state.configs || [])
    .filter((lc) => isSpatialLayer(lc) && map.state.visibility?.[lc.id] !== false)
    .map((lc) => lc.id)
    .join(',');
  useEffect(() => {
    if (!visibleSpatialKey) return;
    const m = mapRef.current?.getMap?.();
    const b = m?.getBounds?.();
    if (!b) return;
    refetchSpatialViewport(
      { w: b.getWest(), s: b.getSouth(), e: b.getEast(), n: b.getNorth() },
      m.getZoom(),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleSpatialKey]);

  // (Removed: an initial `fetchAllLayers()` effect used to fire when
  // extensions finished loading. It pulled layers for *every* (project,
  // scenario) pair and started downloading their geometry + dataset
  // partitions, racing the scenario-specific effect below. With multiple
  // scenarios in the registry that meant ~2× the geometry/dataset traffic
  // on every cold load. The scenario-change effect handles the active
  // scenario fully; when no scenario is selected the map is intentionally
  // empty until the user picks one. Extension-toggle / scenario-create
  // paths still call `fetchAllLayers()` because they need a fresh view
  // across all scenarios after a backend-side change.)


  // ── Update timeseries buffer data on every clock tick ─────────────────────
  // getDataAtIndex() updates buffer.currentValues in-place and returns true/false.
  // We bump tsVersion to trigger a React re-render so deck.gl sees new updateTrigger values.
  //
  // When the index change is a SCRUB (vs. sequential playback) the target
  // partition may not be in memory yet — getDataAtIndex returns false. In
  // that case we fire an on-demand partition load and re-read once it lands,
  // so scrubbing to any time (including far-ahead via chart click) reliably
  // updates the map instead of freezing on the last loaded frame.
  // rAF coalescing: ticks arrive from setTimeout boundaries, which can land
  // mid-frame. Gating setTsVersion behind rAF aligns the React render +
  // deck.gl attribute upload with the start of a fresh frame, giving them
  // the full 16.7 ms budget. If multiple ticks land in one frame (rapid
  // scrubbing), they coalesce into a single render with the latest values
  // (getDataAtIndex mutates buf.currentValues in place, so by the time the
  // rAF fires the buffer already holds the most recent index's data).
  const tsRafRef = useRef(null);
  const scheduleTsCommit = () => {
    if (tsRafRef.current != null) return;
    tsRafRef.current = requestAnimationFrame(() => {
      tsRafRef.current = null;
      versions.bumpTs();
    });
  };
  useEffect(() => () => {
    if (tsRafRef.current != null) cancelAnimationFrame(tsRafRef.current);
  }, []);

  useEffect(() => {
    const buffers = timeseriesBuffersRef.current;
    if (!buffers.size) return;

    // Only advance buffers feeding a VISIBLE layer. Every buffer used to tick,
    // including those behind hidden layers, and advancing one isn't free: it
    // prefetches ±3 partitions, and each new partition costs a fetch plus a
    // main-thread Arrow parse and vector-cache rebuild (10k+ columns on the
    // bigger tables). A hidden layer whose dataset spans far more partitions
    // than the clock's range therefore keeps loading partitions the animation
    // will never display, overflowing the LRU and hitching at every partition
    // boundary — the stutter, at consistent spots, with everything "cached".
    //
    // Safe to skip: the next tick advances a layer that just became visible,
    // and visibility is in this effect's deps so showing one advances it
    // immediately even while paused. A miss is already handled below.
    const visibleDatasetIds = new Set();
    const mappedDatasetIds = new Set();
    for (const [layerId, roleMap] of layerToDatasetsRef.current) {
      const hidden = map.state.visibility[layerId] === false;
      for (const dsId of roleMap.values()) {
        mappedDatasetIds.add(dsId);
        if (!hidden) visibleDatasetIds.add(dsId);
      }
    }

    let changed = false;
    const misses = [];
    for (const [dsId, buf] of buffers) {
      // Skip only datasets a layer actually claims AND that no visible layer
      // uses. Buffers no layer has mapped yet still tick — dropping them would
      // stall a layer whose dataset mapping lands after its buffer does.
      if (mappedDatasetIds.has(dsId) && !visibleDatasetIds.has(dsId)) continue;
      if (buf.getDataAtIndex(clockState.index)) {
        changed = true;
      } else {
        misses.push(buf);
      }
    }
    if (changed) scheduleTsCommit();

    if (misses.length === 0) return;
    const targetIndex = clockState.index;
    let cancelled = false;
    (async () => {
      await Promise.all(misses.map((buf) => buf.ensurePartitionLoaded(targetIndex)));
      // The effect's cleanup sets `cancelled = true` when the clock moves
      // to a new index before our loads finish — skip the commit in that
      // case so we don't briefly paint a stale frame.
      if (cancelled) return;
      let late = false;
      for (const buf of misses) {
        if (buf.getDataAtIndex(targetIndex)) late = true;
      }
      if (late) scheduleTsCommit();
    })();
    return () => { cancelled = true; };
    // `visibility` is a dep so a layer switched on mid-animation (or while
    // paused) advances its buffer right away instead of waiting for the next
    // tick, which would otherwise leave it a frame stale.
  }, [clockState.index, map.state.visibility]);

  // handleGenericLayer{Visibility,LocalStyle,StyleMapping,Deleted,Added}Change
  // now come from useLayerActions (called further down).

  // ── Build deck.gl layers ─────────────────────────────────────────────────

  // ── Entity interaction state (hover/click popups) ─────────────────────────
  // Shape: { layerId, entityId, feature, coordinate: {x,y,lng,lat}, trigger: 'hover'|'click', content: string[] }
  const [interactionState, setInteractionState] = useState(null);
  const [activeExtensionPanel, setActiveExtensionPanel] = useState(null);

  // Dismiss any active popup if its layer's per-layer tooltipMode no longer permits it
  useEffect(() => {
    if (!interactionState?.layerId) return;
    const mode = resolveLayerTooltipMode(map.state.localStyle[interactionState.layerId]);
    if (interactionState.trigger === "hover" && !allowsHoverTooltip(mode)) {
      setInteractionState(null);
    } else if (interactionState.trigger === "click" && !allowsClickTooltip(mode)) {
      setInteractionState(null);
    }
  }, [interactionState, map.state.localStyle]);

  const handleExtensionPanelFlyTo = useCallback((msg) => {
    const lon = Number(msg?.longitude);
    const lat = Number(msg?.latitude);
    const m = mapRef.current?.getMap?.();
    if (m && Number.isFinite(lon) && Number.isFinite(lat)) {
      const targetZoom = Number.isFinite(Number(msg?.zoom))
        ? Number(msg.zoom)
        : Math.max(m.getZoom?.() ?? 14, 15.8);
      m.flyTo({ center: [lon, lat], zoom: targetZoom, duration: 650 });
    }
    if (msg?.geometry || (Number.isFinite(lon) && Number.isFinite(lat))) {
      const geom = msg.geometry || { type: "Point", coordinates: [lon, lat] };
      const props = msg.properties || { id: msg.entityId || msg.label || "" };
      setInteractionState({
        layerId: msg.layerId || "extension-panel-highlight",
        entityId: msg.entityId || props.equipment_id || props.bus_id || props.line_id || "",
        feature: { type: "Feature", geometry: geom, properties: props },
        coordinate: Number.isFinite(lon) && Number.isFinite(lat) ? { lng: lon, lat } : null,
        trigger: "click",
        content: [],
      });
    }
  }, []);

  // Clear any active hover when playback starts — picking is disabled during
  // animation, so a stale hover tooltip would never auto-dismiss otherwise.
  useEffect(() => {
    if (clockState.animate) {
      setInteractionState((prev) => (prev?.trigger === 'hover' ? null : prev));
    }
  }, [clockState.animate]);

  // 'tooltip' sync (publish + subscribe) lives in BusSyncHost.
  // Refs so the bus subscriber (which mounts once) can dispatch into the
  // latest version of the click handler — handleLayerClick is recreated
  // each render and closes over map.state.configs / map.state.localStyle,
  // which we need fresh values of when running cross-layer actions.
  const handleLayerClickRef = useRef(null);
  const handleLayerHoverRef = useRef(null);
  // Stable dispatchers — identity-stable across renders so the layer-
  // construction memo doesn't invalidate on every render.
  const stableLayerClick = useCallback((info) => handleLayerClickRef.current?.(info), []);
  const stableLayerHover = useCallback((info) => handleLayerHoverRef.current?.(info), []);

  function handleLayerHover(info) {
    if (!info.object) {
      setInteractionState((prev) => (prev?.trigger === 'hover' ? null : prev));
      return;
    }
    const layerTipMode = resolveLayerTooltipMode(map.state.localStyle[info.layerId]);
    if (!allowsHoverTooltip(layerTipMode)) {
      setInteractionState((prev) => (prev?.trigger === 'hover' ? null : prev));
      return;
    }
    setInteractionState((prev) => {
      if (prev?.trigger === 'click') return prev;
      const layerId = info.layerId;
      const interaction = map.state.localStyle[layerId]?.interaction ?? {};
      // Hover tooltips are off by default — opt in by setting
      // interaction.hoverContent on the layer's local style. Click
      // tooltips remain on by default (see clickContent below).
      const hoverContent = interaction.hoverContent ?? [];
      if (!hoverContent.length) return prev;
      const lc = map.state.configs.find((c) => c.id === layerId);
      const geomJoinKey = lc?.geometry?.join_key;
      const entityId = geomJoinKey ? String(info.object.properties?.[geomJoinKey] ?? '') : null;
      return {
        layerId,
        entityId,
        feature: info.object,
        coordinate: { x: info.x, y: info.y, lng: info.coordinate?.[0], lat: info.coordinate?.[1] },
        trigger: 'hover',
        content: hoverContent,
      };
    });
  }

  function handleLayerClick(info) {
    if (!info.object) {
      setInteractionState(null);
      return;
    }
    const layerTipMode = resolveLayerTooltipMode(map.state.localStyle[info.layerId]);
    if (!allowsClickTooltip(layerTipMode)) {
      return;
    }
    const layerId = info.layerId;
    const interaction = map.state.localStyle[layerId]?.interaction ?? {};

    // ── Cross-layer actions ──────────────────────────────────────────────
    const crossActions = interaction.crossLayerActions;
    if (crossActions?.length) {
      const feature = info.object;
      // Record drill-down so zoom-out can reverse it
      const drillDown = { hiddenLayers: [], shownLayers: [], filteredLayers: [], zoomThreshold: null };
      // NOTE: `map` (outer scope) is the React hook from useMapDataState
      // — it owns setLayerVisibility, patchLayerStyle, state.configs etc.
      // `mapInstance` is the raw MapLibre handle, used only for fitBounds
      // below. A prior version of this block declared `const map = ...`
      // here and shadowed the hook for the whole if-block, which crashed
      // hide_self/show/filter at runtime (MapLibre has no setLayerVisibility).
      const mapInstance = mapRef.current?.getMap?.();

      for (const act of crossActions) {
        if (act.action === 'hide_self') {
          map.setLayerVisibility(layerId, false);
          drillDown.hiddenLayers.push(layerId);
        } else if (act.action === 'show' && act.targetLayerName) {
          const target = map.state.configs.find((c) => c.name === act.targetLayerName);
          if (target) {
            map.setLayerVisibility(target.id, true);
            drillDown.shownLayers.push(target.id);
          }
        } else if (act.action === 'filter' && act.targetLayerName) {
          const target = map.state.configs.find((c) => c.name === act.targetLayerName);
          if (target) {
            const sourceVal = String(feature.properties?.[act.sourceProperty] ?? '');
            map.patchLayerStyle(target.id, {
              filterEnabled: true,
              filterProperty: act.filterProperty,
              filterCategories: [sourceVal],
            });
            drillDown.filteredLayers.push(target.id);
          }
        } else if (act.action === 'fly_to_bounds') {
          // Compute bounding box of clicked feature and fly to it
          if (mapInstance && feature.geometry) {
            const coords = [];
            const extractCoords = (geom) => {
              if (geom.type === 'Polygon') {
                for (const ring of geom.coordinates) for (const c of ring) coords.push(c);
              } else if (geom.type === 'MultiPolygon') {
                for (const poly of geom.coordinates) for (const ring of poly) for (const c of ring) coords.push(c);
              }
            };
            extractCoords(feature.geometry);
            if (coords.length > 0) {
              let [minLng, minLat, maxLng, maxLat] = [Infinity, Infinity, -Infinity, -Infinity];
              for (const [lng, lat] of coords) {
                if (lng < minLng) minLng = lng;
                if (lat < minLat) minLat = lat;
                if (lng > maxLng) maxLng = lng;
                if (lat > maxLat) maxLat = lat;
              }
              mapInstance.fitBounds([[minLng, minLat], [maxLng, maxLat]], { padding: 40, duration: 1000 });
            }
          }
        }
      }

      // Record drill-down state. Wait for the fly animation to finish, then
      // snapshot the destination zoom and set the threshold just below it so
      // the reversal triggers consistently as soon as the user zooms out.
      if (drillDown.hiddenLayers.length || drillDown.shownLayers.length || drillDown.filteredLayers.length) {
        // Use a fixed zoom threshold so the reversal feels consistent
        // regardless of state size. The initial view is zoom ~5; states
        // become clearly distinguishable around zoom 5.
        drillDown.zoomThreshold = 5;
        drillDownRef.current = null;
        // `once` is a MapLibre listener — use the raw instance, not the
        // hook (the hook has no `.once`).
        if (mapInstance) {
          mapInstance.once('idle', () => { drillDownRef.current = drillDown; });
        }
      }

      // Cross-layer actions handled. If the layer also declares clickContent,
      // fall through so the popup (e.g. a comparison chart) opens alongside
      // the drilldown. If clickContent is empty/unset, dismiss as before so
      // the drill-only behavior of older configs is preserved.
      if (!(interaction.clickContent ?? []).length) {
        setInteractionState(null);
        return;
      }
    }

    // ── Normal click interaction ─────────────────────────────────────────
    const clickContent = interaction.clickContent ?? ['infocard', 'timeseries'];
    if (!clickContent.length) return;
    const lc = map.state.configs.find((c) => c.id === layerId);
    const geomJoinKey = lc?.geometry?.join_key;
    const entityId = geomJoinKey ? String(info.object.properties?.[geomJoinKey] ?? '') : null;
    setInteractionState({
      layerId,
      entityId,
      feature: info.object,
      coordinate: { x: info.x, y: info.y, lng: info.coordinate?.[0], lat: info.coordinate?.[1] },
      trigger: 'click',
      content: clickContent,
    });
  }

  // ── Zoom-out reversal of cross-layer drill-down ────────────────────────
  // Track whether the user is actively interacting with the map
  const mapInteractingRef = useRef(false);
  const viewportDebounceRef = useRef(null);
  // Suppress viewport publishing while a sync-triggered flyTo is animating
  const syncFlyingRef = useRef(false);

  function handleMapMoveStart() {
    mapInteractingRef.current = true;
  }

  // Enforce the vertical-fill minimum zoom (see lib/mapCamera.js) on load and
  // on every resize, so a tall viewport can't lock the camera to the pole.
  function handleMapLoad(evt) {
    // Tell agents (get_errors) when the map breaks: a lost WebGL context or a
    // style/tile error freezes the canvas without any visible error.
    try {
      const m = evt?.target;
      if (m && !m.__gsHealthHooks) {
        m.__gsHealthHooks = true;
        m.getCanvas().addEventListener('webglcontextlost', () =>
          reportError('map', 'WebGL context lost; the map is frozen until the window reloads'));
        m.getCanvas().addEventListener('webglcontextrestored', () =>
          reportError('map', 'WebGL context restored'));
        m.on('error', (e) => reportError('map', `MapLibre error: ${e?.error?.message || e?.error || 'unknown'}`,
          { sourceId: e?.sourceId ?? null }));
      }
    } catch { /* never block map load */ }
    const m = evt?.target;
    if (!m) return;
    // Apply the operator's basemap feature toggles now, and re-apply on every
    // subsequent style swap (selecting a different basemap reloads the style,
    // which resets layer visibility). Reads the ref so it stays current.
    const applyBasemapFeatures = () => applyFeatureVisibility(m, hiddenBasemapCategoriesRef.current);
    applyBasemapFeatures();
    m.on('style.load', applyBasemapFeatures);
    const minZoom = applyVerticalFillMinZoom(m);
    const pixelRatio = applyRenderPixelRatio(m, displayScale);
    logViewport('load', {
      minZoom,
      pixelRatio,
      containerH: m.getContainer?.()?.clientHeight,
      containerW: m.getContainer?.()?.clientWidth,
      dpr: typeof window !== 'undefined' ? window.devicePixelRatio : null,
    });
    m.on('resize', () => {
      const mz = applyVerticalFillMinZoom(m);
      logViewport('resize', {
        minZoom: mz,
        containerH: m.getContainer?.()?.clientHeight,
        containerW: m.getContainer?.()?.clientWidth,
      });
    });
  }

  function handleMapMoveEnd(evt) {
    mapInteractingRef.current = false;
    // Don't publish if this moveEnd was caused by an incoming sync flyTo
    if (syncFlyingRef.current) return;
    // Debounce: publish viewport after interaction stops + 150ms settle time
    if (viewportDebounceRef.current) clearTimeout(viewportDebounceRef.current);
    viewportDebounceRef.current = setTimeout(() => {
      if (evt.viewState) {
        // Include the visible lat/lon bounds so a follower in "fit to bounds"
        // mode can frame the same geography regardless of its viewport
        // size/aspect (see lib/viewportSyncMode.js).
        const m = mapRef.current?.getMap?.();
        const b = m?.getBounds?.();
        const boundsObj = b ? { w: b.getWest(), s: b.getSouth(), e: b.getEast(), n: b.getNorth() } : null;
        const payload = {
          latitude: evt.viewState.latitude,
          longitude: evt.viewState.longitude,
          zoom: evt.viewState.zoom,
          bearing: evt.viewState.bearing ?? 0,
          pitch: evt.viewState.pitch ?? 0,
          bounds: boundsObj,
        };
        bus.publish('viewport', payload);
        logViewport('publish', payload);
        // Reload spatial layers for the new viewport (only fetches is_spatial
        // layers; no-op otherwise). Server + snapped-bbox cache keep this cheap.
        if (boundsObj) refetchSpatialViewport(boundsObj, evt.viewState.zoom);
      }
    }, 150);
  }

  function handleMapMove(evt) {
    const dd = drillDownRef.current;
    if (!dd) return;
    const zoom = evt.viewState?.zoom ?? evt.target?.getZoom?.() ?? null;
    if (zoom == null || zoom > dd.zoomThreshold) return;

    // Reverse: re-show hidden layers, re-hide shown layers, clear filters
    {
      const next = { ...map.state.visibility };
      for (const id of dd.hiddenLayers) next[id] = true;
      for (const id of dd.shownLayers) next[id] = false;
      map.replaceVisibilityMap(next);
    }
    {
      const next = { ...map.state.localStyle };
      for (const id of dd.filteredLayers) {
        next[id] = { ...(next[id] || {}), filterEnabled: false, filterCategories: [] };
      }
      map.replaceLocalStyleMap(next);
    }
    drillDownRef.current = null;
  }

  // ── Dataset invalidation callback for input controls ────────────────────
  // When an extension's input control changes and returns invalidated_datasets,
  // destroy affected timeseries buffers and re-initialize them so the map
  // picks up fresh data.
  // (autoRescaleColormap now lives in useScenarioLayerSync — destructured above.)

  const {
    handleAnchorToggle,
    handleChartAnchorToggle,
    handleGenericLayerVisibilityChange,
    handleGenericLayerLocalStyleChange,
    handleGenericLayerStyleMappingChange,
    handleGenericLayerDeleted,
    handleGenericLayerAdded,
    handleDatasetsInvalidated,
    handleLayerActions,
  } = useLayerActions({
    map,
    versions,
    chartDAG,
    clockState,
    timeseriesBuffersRef,
    layerToDatasetsRef,
    autoRescaleColormap,
    extensions,
    filterLayersByExtensions,
    bootstrapLayers,
  });

  // 'controls:effects' subscribe + AI chart mirror subscribe live in BusSyncHost.

  // AI-driven handlers (input controls, layer style/visibility, cross-layer,
  // hover chart, perspective/story/scenario triggers) live in useAiActions
  // and are called below, after handleApplyPerspective is defined.

  // ── Perspective round-trip ───────────────────────────────────────────────
  // Live state is read via captureLiveStateRef.current() at the moment a
  // perspective is created, and applied via applyViewState's dispatchers.
  // The ref pattern lets the helper functions (defined here) close over
  // the latest values without re-binding the callbacks on every render.
  const captureLiveStateRef = useRef(null);
  const applyDispatchersRef = useRef(null);

  const handleApplyPerspective = useCallback(async (perspectiveId) => {
    if (!perspectiveId) { layout.setActivePerspective(null); return; }
    try {
      const persp = await fetchPerspective(perspectiveId);
      const blob = persp?.config_json
        ? (typeof persp.config_json === 'string'
            ? JSON.parse(persp.config_json) : persp.config_json)
        : null;
      if (!blob) {
        layout.setActivePerspective(perspectiveId);
        return;
      }
      // Stage the chapter's presentation so an async scenario/extension reload
      // re-asserts it instead of clobbering it with default_style/painting.
      // Without this the FIRST click on a chapter that changes scenario landed
      // on defaults (the reload raced applyViewState) and only a second click
      // — same scenario, no reload — looked right. TTL covers the reload(s).
      pendingPerspectiveStyleRef.current = blob.layers ? {
        localStyle: blob.layers.localStyle || {},
        visibility: blob.layers.visibility || {},
        deadline: Date.now() + 3000,
      } : null;
      const dispatchers = applyDispatchersRef.current;
      if (dispatchers) applyViewState(blob, dispatchers);
      layout.setActivePerspective(perspectiveId);
    } catch (e) {
      console.warn('[App] applyPerspective error:', e);
    }
  }, []);

  const {
    handleAIInputControlChanged,
    handleAILayerStyleChanged,
    handleAILayerGeoMappingChanged,
    handleAILayerVisibilityChanged,
    handleAICrossLayerConfig,
    handleAIApplyPerspective,
    handleAICreatePerspective,
    handleAIApplyStory,
    handleAISwitchScenario,
    handleAIHoverChart,
  } = useAiActions({
    map,
    layout,
    ui,
    versions,
    updateScenarioState,
    handleDatasetsInvalidated,
    handleApplyPerspective,
    captureLiveStateRef,
  });

  // Build a set of disabled extension names for fast lookup. Memoized so
  // its identity is stable across unrelated re-renders (otherwise it'd
  // invalidate the layer-construction memo below every tick).
  const disabledExtensions = useMemo(
    () => new Set(extensions.filter(e => e.state === "disabled").map(e => e.name)),
    [extensions],
  );

  // Stable refs to the latest hover/click handlers. Layers capture stable
  // dispatchers that delegate through these refs, so we don't need to
  // include the per-render handler identities in the memo deps below.
  handleLayerClickRef.current = handleLayerClick;
  handleLayerHoverRef.current = handleLayerHover;

  // Line Loading (%) legend is now auto-derived inside LegendPanel from
  // TransmissionLayer visibility so it groups with the standard color-bar
  // container. No legacy single-legend auto-show here.

  // Areas at the bottom, then lines, then points (see lib/drawOrder.js).
  const genericDeckLayers = useMemo(() => sortForDrawing(map.state.configs, map.state.geo)
    .filter((lc) => {
      if (map.state.visibility[lc.id] === false) return false;
      // Hide layers from disabled extensions
      const ext = lc.source_extension || lc.extension_name;
      if (ext && disabledExtensions.has(ext)) return false;
      return true;
    })
    .map((lc) => {
      const dsMap = layerToDatasetsRef.current.get(lc.id);
      // Primary buffer (backward compat for single-dataset layers)
      const primaryDsId = dsMap?.get('primary') ?? null;
      const tsBuf = primaryDsId != null ? timeseriesBuffersRef.current.get(primaryDsId) ?? null : null;
      // All buffers keyed by role (for multi-dataset layers like GeneratorLayer)
      const tsBufs = {};
      if (dsMap) {
        for (const [role, dsId] of dsMap) {
          tsBufs[role] = timeseriesBuffersRef.current.get(dsId) ?? null;
        }
      }
      const hasAnyBuf = tsBuf || Object.values(tsBufs).some(Boolean);
      return createGenericLayer(
        lc,
        map.state.geo[lc.id] ?? null,
        map.state.data[lc.id] ?? null,
        map.state.localStyle[lc.id] ?? {},
        tsBuf,
        versions.state.tsVersion,
        // Transitions only while the clock plays. When paused, style and
        // index changes apply at once: deck.gl transitions need continuous
        // frames, which a hidden window (background agent) does not get,
        // so a paused change could stay half-applied indefinitely.
        hasAnyBuf && clockState.animate ? clockState.frequency : 0,
        stableLayerHover,
        stableLayerClick,
        tsBufs,
        clockState.animate,
        workerPrecompute.enabled,
        scheduleTsCommit,
        gpuTimeseries.enabled,
        versions.state.staticVersion,
      );
    })
    .filter(Boolean),
    [
      map.state.configs,
      map.state.visibility,
      disabledExtensions,
      map.state.geo,
      map.state.data,
      map.state.localStyle,
      versions.state.tsVersion,
      versions.state.staticVersion,
      clockState.frequency,
      clockState.animate,
      workerPrecompute.enabled,
      gpuTimeseries.enabled,
    ]);

  // Highlight layer: renders a bright ring around the entity referenced by interactionState
  // Derive current timestamp label from the first active TimeseriesBuffer.
  const currentTime = useMemo(() => {
    if (clockState.source === "weather") {
      const ts = clockState.timestamps?.[clockState.index] ?? "";
      return ts ? ts.replace("T", " ").replace(/\.\d+Z?$/, "").replace("Z", "") : "";
    }
    const buffers = timeseriesBuffersRef.current;
    for (const [, buf] of buffers) {
      const ts = buf.getTimestampAtIndex(clockState.index);
      if (ts) return ts.replace("T", " ").replace(/\.\d+Z?$/, "").replace("Z", "");
    }
    return (clockState.timestamps?.[clockState.index] ?? "").split(".")[0];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clockState.index, clockState.source, clockState.timestamps, versions.state.tsVersion]);

  // Human-facing clock text converted to the viewer's native timezone (or explicit override) with TZ label.
  const displayClockTime = useMemo(
    () => formatClockTimestamp(currentTime, clockState.displayTimezone || "local"),
    [currentTime, clockState.displayTimezone],
  );

  // ONE unified clock drives all extensions and weather layers.
  // `overrideTimestampUtc` is only used as the initial anchor before the unified
  // Timeline clock is seeded with the storm's timestamp array.
  const effectiveWeatherTimestamp = currentTime || weatherState.overrideTimestampUtc || '';
  const effectiveWeatherHour = effectiveWeatherTimestamp ? effectiveWeatherTimestamp.slice(0, 13) : '';
  const lastSyncedWeatherTimelineRef = useRef('');

  // Load storm timestamps into GridSight's ONE main Timeline clock unless an
  // active PCM / distribution scenario already overlaps the storm's date range.
  const syncStormToMainClock = useCallback((rawTimestamps, stepMins, focusTs = '', force = false) => {
    if (!Array.isArray(rawTimestamps) || rawTimestamps.length < 2) return;
    const stormStart = rawTimestamps[0];
    const stormEnd = rawTimestamps[rawTimestamps.length - 1];
    const stormStartMs = Date.parse(stormStart);
    const stormEndMs = Date.parse(stormEnd);
    if (!Number.isFinite(stormStartMs) || !Number.isFinite(stormEndMs)) return;

    // Check if an active scenario TimeseriesBuffer already overlaps this storm
    if (!force) {
      const buffers = timeseriesBuffersRef.current;
      for (const [, buf] of buffers) {
        const bStart = Date.parse(buf.getTimestampAtIndex(0) || '');
        const bEnd = Date.parse(buf.getTimestampAtIndex(Math.max(0, (buf.length || 1) - 1)) || '');
        if (Number.isFinite(bStart) && Number.isFinite(bEnd) && bStart <= stormEndMs && bEnd >= stormStartMs) {
          // Scenario timeline already covers this storm — stay unified on scenario clock!
          return;
        }
      }
    }

    const step = Number(stepMins || 60);
    const expanded = step < 60
      ? buildStormTimestamps(stormStart, stormEnd, step)
      : rawTimestamps;
    if (!expanded.length) return;

    const targetMs = Date.parse(focusTs || effectiveWeatherTimestamp || expanded[0]);
    let focusIdx = 0;
    if (Number.isFinite(targetMs)) {
      let bestDiff = Infinity;
      for (let i = 0; i < expanded.length; i += 1) {
        const diff = Math.abs(Date.parse(expanded[i]) - targetMs);
        if (diff < bestDiff) {
          bestDiff = diff;
          focusIdx = i;
        }
      }
    }

    updateClockState((prev) => ({
      ...prev,
      source: 'weather',
      timestamps: expanded,
      startDate: expanded[0],
      endDate: expanded[expanded.length - 1],
      min_index: 0,
      max_index: expanded.length - 1,
      start_index: 0,
      end_index: expanded.length - 1,
      index: focusIdx,
      showClock: true,
    }));
  }, [updateClockState, effectiveWeatherTimestamp]);

  // Fetch cached weather regions & NEXRAD tile count when the Weather & Storm panel opens.
  useEffect(() => {
    if (!weatherState.panelOpen) return undefined;
    let alive = true;
    const refreshCacheMeta = () => {
      queryExtension('weather', 'list_caches', {})
        .then((res) => {
          if (!alive || !res) return;
          if (Array.isArray(res.caches)) setWeatherCaches(res.caches);
          if (Number.isFinite(Number(res.nexrad_cached_tiles))) {
            setNexradCachedTiles(Number(res.nexrad_cached_tiles));
          }
        })
        .catch(() => {});
    };
    refreshCacheMeta();
    const timer = weatherState.radarEnabled ? setInterval(refreshCacheMeta, 5000) : null;
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, [weatherState.panelOpen, weatherState.radarEnabled, weatherState.weatherRegion]);

  // Fetch weather mesh / wind frame whenever an active weather layer needs it.
  useEffect(() => {
    const needsFrame = (weatherState.choroplethEnabled || weatherState.windStreamlinesEnabled)
      && !!weatherState.weatherRegion;
    if (!needsFrame) return undefined;
    let alive = true;
    setWeatherLoading(true);
    queryExtension('weather', 'frame', {
      region: weatherState.weatherRegion,
      timestamp_utc: effectiveWeatherTimestamp || undefined,
      variable: weatherState.weatherVariable,
      cumulative_window_start: weatherState.cumulativeWindowStart || undefined,
    })
      .then((res) => {
        if (!alive || !res) return;
        const tsList = Array.isArray(res.timestamps) ? res.timestamps : [];
        setWeatherFrame({
          features: Array.isArray(res.features) ? res.features : [],
          wind_vectors: Array.isArray(res.wind_vectors) ? res.wind_vectors : [],
          timestamps: tsList,
          timestamp_utc: res.timestamp_utc || '',
        });
        const syncSig = `${weatherState.weatherRegion}:${weatherState.stepMinutes || 5}:${tsList.length}`;
        const clockEmpty = (clockState.timestamps?.length ?? 0) < 2 || !clockState.startDate || !clockState.endDate;
        if (tsList.length > 1 && (lastSyncedWeatherTimelineRef.current !== syncSig || clockEmpty)) {
          lastSyncedWeatherTimelineRef.current = syncSig;
          syncStormToMainClock(
            tsList,
            weatherState.stepMinutes || 5,
            weatherState.overrideTimestampUtc || res.timestamp_utc || '',
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setWeatherLoading(false);
      });
    return () => { alive = false; };
  }, [
    weatherState.choroplethEnabled,
    weatherState.windStreamlinesEnabled,
    weatherState.weatherRegion,
    weatherState.weatherVariable,
    weatherState.cumulativeWindowStart,
    weatherState.stepMinutes,
    effectiveWeatherHour,
  ]);

  // Ensure the unified Timeline always has valid Window Start / End whenever
  // any weather layer (including radar-only) is enabled and the clock is empty.
  useEffect(() => {
    const anyWeatherOn = weatherState.radarEnabled || weatherState.choroplethEnabled || weatherState.windStreamlinesEnabled;
    if (!anyWeatherOn) return;
    const clockEmpty = (clockState.timestamps?.length ?? 0) < 2 || !clockState.startDate || !clockState.endDate;
    if (!clockEmpty) return;

    if (weatherFrame.timestamps?.length > 1) {
      syncStormToMainClock(
        weatherFrame.timestamps,
        weatherState.stepMinutes || 5,
        weatherState.overrideTimestampUtc || weatherFrame.timestamp_utc || '',
        true,
      );
      return;
    }

    const preset = WEATHER_PRESETS.find(
      (p) => p.id === weatherState.activePreset || p.region === weatherState.weatherRegion
    );
    if (preset?.startDate && preset?.endDate) {
      syncStormToMainClock(
        [`${preset.startDate}T00:00:00Z`, `${preset.endDate}T23:00:00Z`],
        weatherState.stepMinutes || 5,
        weatherState.overrideTimestampUtc || preset.defaultTimestampUtc || '',
        true,
      );
      return;
    }

    // Fallback: 24-hour window around overrideTimestampUtc (or Winter Storm Uri peak)
    const anchor = weatherState.overrideTimestampUtc || '2021-02-15T12:00:00Z';
    const anchorMs = Date.parse(anchor);
    if (Number.isFinite(anchorMs)) {
      const startIso = new Date(anchorMs - 12 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const endIso = new Date(anchorMs + 12 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      syncStormToMainClock([startIso, endIso], weatherState.stepMinutes || 5, anchor, true);
    }
  }, [
    weatherState.radarEnabled,
    weatherState.choroplethEnabled,
    weatherState.windStreamlinesEnabled,
    weatherState.activePreset,
    weatherState.weatherRegion,
    weatherState.stepMinutes,
    weatherState.overrideTimestampUtc,
    weatherFrame.timestamps,
    weatherFrame.timestamp_utc,
    clockState.timestamps?.length,
    clockState.startDate,
    clockState.endDate,
    syncStormToMainClock,
  ]);

  // Animate wind streamlines only when explicitly enabled.
  useEffect(() => {
    if (!weatherState.windStreamlinesEnabled || !weatherFrame.wind_vectors.length) return undefined;
    let rafId = 0;
    let last = performance.now();
    const tick = (now) => {
      const dt = (now - last) / 1000;
      last = now;
      setWindPhase((p) => (p + dt * 0.45) % 1);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [weatherState.windStreamlinesEnabled, weatherFrame.wind_vectors.length]);

  const handleSelectWeatherPreset = useCallback(async (preset) => {
    if (!preset) return;
    setWeatherLoading(true);
    try {
      await queryExtension('weather', 'preset', { preset_id: preset.id });
    } catch {
      // Extension may not be running in isolated frontend mode; still apply UI state.
    } finally {
      setWeatherLoading(false);
    }
    setWeatherState((prev) => ({
      ...prev,
      panelOpen: true,
      activePreset: preset.id,
      weatherRegion: preset.region,
      weatherVariable: preset.defaultVariable,
      radarEnabled: !!preset.radarEnabled,
      choroplethEnabled: !!preset.choroplethEnabled,
      windStreamlinesEnabled: !!preset.windStreamlinesEnabled,
      meshResolution: preset.meshResolution ?? 6,
      cumulativeWindowStart: preset.startDate || '',
      overrideTimestampUtc: preset.defaultTimestampUtc || '',
    }));
    if (preset.startDate && preset.endDate) {
      lastSyncedWeatherTimelineRef.current = '';
      syncStormToMainClock(
        [`${preset.startDate}T00:00:00Z`, `${preset.endDate}T23:00:00Z`],
        weatherStateRef.current?.stepMinutes || 5,
        preset.defaultTimestampUtc || '',
        true,
      );
    }
    if (preset.center) {
      const m = mapRef?.current?.getMap?.();
      if (m) {
        try {
          m.flyTo({
            center: [preset.center.longitude, preset.center.latitude],
            zoom: preset.center.zoom,
            duration: 900,
          });
        } catch {
          setViewState((prev) => ({ ...prev, ...preset.center }));
        }
      } else {
        setViewState((prev) => ({ ...prev, ...preset.center }));
      }
    }
  }, []);

  // High-speed double-buffered NEXRAD radar frame loader + 8-frame lookahead prefetcher.
  // Automatically uses full CONUS (1200x640) when zoomed out or panned outside the
  // regional preset, and crisp local detail (768x512) when zoomed in.
  const lastPrefetchBatchRef = useRef('');
  const [nexradViewSample, setNexradViewSample] = useState({ zoom: 5.5, longitude: -98.8, latitude: 31.4 });
  useEffect(() => {
    if (!weatherState.radarEnabled) return undefined;
    const m = mapRef?.current?.getMap?.();
    if (!m) return undefined;
    const syncView = () => {
      try {
        const z = m.getZoom();
        const c = m.getCenter();
        setNexradViewSample((prev) => {
          const prevConus = prev.zoom < 6.2;
          const nextConus = z < 6.2;
          if (
            prevConus === nextConus
            && Math.abs(prev.longitude - c.lng) < 2.0
            && Math.abs(prev.latitude - c.lat) < 2.0
          ) {
            return prev;
          }
          return { zoom: z, longitude: c.lng, latitude: c.lat };
        });
      } catch { /* ignore */ }
    };
    syncView();
    m.on('moveend', syncView);
    return () => {
      try { m.off('moveend', syncView); } catch { /* ignore */ }
    };
  }, [weatherState.radarEnabled]);

  const nexradRegionBbox = useMemo(
    () => getNexradRegionBbox(weatherState.weatherRegion || weatherState.activePreset, nexradViewSample),
    [weatherState.weatherRegion, weatherState.activePreset, nexradViewSample],
  );
  useEffect(() => {
    if (!weatherState.radarEnabled) {
      setNexradFrame({ image: null, bounds: null, ts: '' });
      return undefined;
    }
    const ts = effectiveWeatherTimestamp || weatherFrame.timestamp_utc;
    if (!ts) return undefined;
    const bbox = nexradRegionBbox;
    const { width, height } = getNexradFrameSize(bbox);
    let alive = true;

    // 1. Instant 0 ms swap if already decoded in RAM LRU cache
    const cached = getCachedNexradBitmap(bbox, ts);
    if (cached) {
      setNexradFrame({ image: cached, bounds: bbox, ts });
    } else {
      // Double-buffered: keep displaying previous frame while fetching current frame
      loadNexradFrameBitmap(bbox, ts, width, height).then((bmp) => {
        if (alive && bmp) {
          setNexradFrame({ image: bmp, bounds: bbox, ts });
        }
      });
    }

    // 2. Lookahead prefetch: decode next 8 frames into RAM & warm next 16 frames on disk
    const allTs = clockState.timestamps || [];
    const curIdx = Number(clockState.index || 0);
    if (allTs.length > 1) {
      const lookaheadBrowser = [];
      const lookaheadDisk = [];
      for (let off = 1; off <= 16; off += 1) {
        const nextIdx = (curIdx + off) % allTs.length;
        const nextTs = allTs[nextIdx];
        if (!nextTs) continue;
        lookaheadDisk.push(nextTs);
        if (off <= 8) lookaheadBrowser.push(nextTs);
      }
      const batchKey = `${bbox.join(',')}|${Math.floor(curIdx / 8)}`;
      if (lookaheadDisk.length > 0 && lastPrefetchBatchRef.current !== batchKey) {
        lastPrefetchBatchRef.current = batchKey;
        queryExtension('weather', 'prefetch_radar', { bbox, timestamps: lookaheadDisk, width, height }).catch(() => {});
      }
      for (const nextTs of lookaheadBrowser) {
        if (!getCachedNexradBitmap(bbox, nextTs)) {
          loadNexradFrameBitmap(bbox, nextTs, width, height);
        }
      }
    }

    return () => { alive = false; };
  }, [
    weatherState.radarEnabled,
    nexradRegionBbox,
    effectiveWeatherTimestamp,
    weatherFrame.timestamp_utc,
    clockState.index,
    clockState.timestamps,
  ]);

  const weatherUnderlayLayers = useMemo(() => {
    const out = [];
    const radar = buildFastNexradBitmapLayer({
      enabled: weatherState.radarEnabled,
      image: nexradFrame.image,
      bounds: nexradFrame.bounds,
      opacity: weatherState.radarOpacity,
    });
    if (radar) out.push(radar);
    const choro = buildWeatherChoroplethLayer({
      enabled: weatherState.choroplethEnabled,
      features: weatherFrame.features,
      variable: weatherState.weatherVariable,
      opacity: weatherState.choroplethOpacity,
      extruded: weatherState.choroplethExtruded,
    });
    if (choro) out.push(choro);
    return out;
  }, [
    weatherState.radarEnabled,
    weatherState.radarOpacity,
    nexradFrame.image,
    nexradFrame.bounds,
    weatherState.choroplethEnabled,
    weatherState.weatherVariable,
    weatherState.choroplethOpacity,
    weatherState.choroplethExtruded,
    weatherFrame.features,
  ]);

  const weatherWindLayer = useMemo(() => (
    buildWeatherWindLayer({
      enabled: weatherState.windStreamlinesEnabled,
      windVectors: weatherFrame.wind_vectors,
      phase: windPhase,
    })
  ), [weatherState.windStreamlinesEnabled, weatherFrame.wind_vectors, windPhase]);

  let highlightLayer = null;
  if (interactionState?.trigger === 'click' && interactionState.feature) {
    const feat = interactionState.feature;
    const coords = feat.geometry?.coordinates;
    if (coords && feat.geometry?.type === 'Point') {
      highlightLayer = createHighlightLayer(coords);
    }
  }

  const layers = [
    ...weatherUnderlayLayers,
    ...genericDeckLayers,
    weatherWindLayer,
    highlightLayer,
  ].filter(Boolean);
  // Exposed for MCP inspect_layers (what deck.gl is really asked to draw).
  if (typeof window !== 'undefined') {
    window.__gsDeckLayers = layers;
    // Also for inspect_layers: the window's own layer state (what the UI
    // toggles and filters say), to find mismatches with what deck.gl draws.
    window.__gsMapState = map.state;
    window.__gsDrillDown = drillDownRef.current;
    window.__gsClockIndex = clockState.index;
  }

  const { buildGroupedAiCharts, renderAiPanel, renderScenarioPanel } = useChartFrameRenderers({
    chartDAG, aiAnchorFor, setAiAnchor, handleChartAnchorToggle, map,
    gpuCapabilities, layout, scenarioState, clockState, updateClockState,
    currentTime, handleApplyPerspective, captureLiveStateRef,
    handleGenericLayerStyleMappingChange, extensions, handleExtensionToggle,
    updateScenarioState, openScenarioChart, closeScenarioChart,
    setScenarioChartAnchor, setScenarioChartGeom, transferScenarioChart, openScenarioCharts,
    combineScenarioCharts, splitScenarioChart, candidateTitleFor,
    inputControlRefreshKey: versions.state.inputControlRefreshKey,
    compareStepIndex,
    onCompareScrubStep: (idx) => setCompareStepRequest({ index: idx, seq: Date.now() }),
  });

  // The previous scrub path here POSTed /api/datasets/rows for one row per
  // visible dataset on every clock tick. It piled up requests during rapid
  // scrubbing AND raced with the partition-loading effect above (in-flight
  // single-row responses landed AFTER the user moved on, overwriting the
  // newer in-memory frame). Removed in favor of the partition path: load
  // the Arrow batch once per day, scrub instantly within it, and let the
  // cancellation flag in the partition effect drop stale loads.

  // ── Tray panel open/close state ──────────────────────────────────────────
  // listItemOpen, trayTop, mapLegend, previewSource, activePerspective,
  // activeStory, chatPendingMessage now live in `layout`.
  // chatOpen, legendCollapsed, colorPanelOpen, quickStyleOpen, giveControlOpen
  // now live in `ui`.
  const legendPosRef = useRef({ x: 0, y: 0 }); // tracks current drag offset
  const legendSavedPosRef = useRef({ x: 0, y: 0 }); // saved position before collapse
  const legendNodeRef = useRef(null);

  // 'story' sync channel + peer-join rebroadcast live in BusSyncHost.

  // Auto-open / close the story playback panel as a singleton. When a
  // story is selected we ensure the panel is mounted (via its default
  // anchor); when the story is cleared we close it. Users are free to
  // re-anchor or pop it out in the meantime — we only touch presence,
  // not placement.
  useEffect(() => {
    if (layout.state.activeStory) {
      openPanel('story-playback');
    } else {
      setOpenScenarioCharts((prev) => prev.filter(
        (e) => !(e.kind === 'panel' && e.panelId === 'story-playback')
      ));
    }
  }, [layout.state.activeStory, openPanel, setOpenScenarioCharts]);

  // True while Atlas's full drawer covers the bottom-right corner, so the
  // chat FAB hides instead of overlapping the composer's send button.
  const [chatDrawerExpanded, setChatDrawerExpanded] = useState(false);
  // Occupied width of the right-side ChartTray (0 when absent), reported by
  // ChartTray. Lets the chat bubble + FAB dock to the LEFT of the tray.
  const [trayWidth, setTrayWidth] = useState(0);

  // Suggested prompts authored on the active story step, surfaced as
  // tap-to-send chips in the Atlas chat.
  const activeStoryPrompts = useActiveStoryPrompts(
    layout.state.activeStory,
    layout.state.activePerspective,
  );

  function handleListItemClick(key, event) {
    const keyMap = { 0: 'layers', 1: 'data', 2: 'animation' };
    const resolved = keyMap[key] ?? key;
    // Toggle: if already open, close all trays.
    if (layout.state.listItemOpen[resolved]) {
      layout.setListItemOpen({ layers: false, data: false, inputControls: false, animation: false, display: false, extensions: false, compute: false, agentIntegration: false, developer: false });
      return;
    }
    // Always anchor trays near the top of the drawer (first list item
    // position). If the drawer first-item query misses, fall back to a
    // small fixed offset rather than the clicked button's own position
    // — otherwise opening a settings section (last items) would anchor the
    // tray near the bottom of the drawer and leave no room for the panel.
    const firstItem = document.querySelector('.gridsight-drawer-first-item');
    if (firstItem) {
      layout.setTrayTop(firstItem.getBoundingClientRect().top);
    } else {
      layout.setTrayTop(64);
    }
    const next = { layers: false, data: false, inputControls: false, animation: false, display: false, extensions: false, compute: false, agentIntegration: false, developer: false };
    next[resolved] = true;
    layout.setListItemOpen(next);
  }

  const listIcons = [
    <LayersIcon />,
    <FolderOpenIcon />,
    <AccessTimeIcon />,
  ];
  // ── Draggable clock position + size ──────────────────────────────────────
  // clockPosition, clockFontSize, clockColor now live in `clockUi`.

  const handleDragStop = (event) => {
    ui.setDeckControl(true);
    clockUi.setPosition({ x: event.layerX, y: event.layerY });
  };

  // Pointer-captured resize handle for the clock overlay.
  // Drag away from clock center (down-right) = bigger, towards center = smaller.
  function onClockResizePointerDown(e) {
    e.stopPropagation();
    e.target.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startY = e.clientY;
    const startSize = clockUi.state.fontSize;
    function onMove(ev) {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      // Use the dominant axis, average both for diagonal drags
      const delta = (dx + dy) * 0.5;
      clockUi.setFontSize(Math.max(12, Math.min(72, startSize + delta * 0.2)));
    }
    function onUp(ev) {
      e.target.releasePointerCapture(ev.pointerId);
      e.target.removeEventListener("pointermove", onMove);
      e.target.removeEventListener("pointerup", onUp);
    }
    e.target.addEventListener("pointermove", onMove);
    e.target.addEventListener("pointerup", onUp);
  }

  // ── Viewport / hi-DPI ────────────────────────────────────────────────────
  const [viewState, setViewState] = useState({
    latitude: 39.0,
    longitude: -104.0,
    zoom: 5,
    width: 1920,
    height: 1080,
  });

  useEffect(() => {
    const adjustViewportforHiDPI = () => {
      const newWidth = window.innerWidth;
      const newHeight = window.innerHeight;
      console.log("screen resize detected", [newWidth, newHeight]);
      setViewState((vs) => ({ ...vs, width: newWidth, height: newHeight }));
    };
    adjustViewportforHiDPI();
    window.addEventListener("resize", adjustViewportforHiDPI);
    return () => window.removeEventListener("resize", adjustViewportforHiDPI);
  }, []);

  // Re-apply the vertical-fill minZoom whenever the viewport size or the
  // display scale changes. Changing `displayScale` (CSS body zoom) alters the
  // map container's effective height but does NOT always fire MapLibre's own
  // 'resize' event, so the minZoom computed at load goes stale and lets the
  // camera zoom out past the point where the world fills the screen (the
  // pole-lock). This effect keeps minZoom in lockstep with the real size.
  useEffect(() => {
    const m = mapRef.current?.getMap?.();
    if (m) {
      const mz = applyVerticalFillMinZoom(m);
      const pr = applyRenderPixelRatio(m, displayScale);
      logViewport('reapply', {
        minZoom: mz,
        pixelRatio: pr,
        displayScale,
        containerH: m.getContainer?.()?.clientHeight,
        winH: typeof window !== 'undefined' ? window.innerHeight : null,
      });
    }
  }, [displayScale, viewState.width, viewState.height]);

  // ── Bind perspective capture + apply refs (after all state is in scope)
  // Plain assignment outside an effect — this runs every render so the
  // refs always see the latest state without waiting for an effect tick.
  captureLiveStateRef.current = async () => {
    // The MapView is uncontrolled (initialViewState only) so React's
    // `viewState` is the initial default and doesn't reflect user pan/
    // zoom. Read the LIVE viewport from the map handle when available;
    // fall back to React state on the rare case the map isn't mounted.
    let liveView = viewState;
    try {
      const m = mapRef?.current?.getMap?.();
      if (m) {
        const c = m.getCenter();
        liveView = {
          ...viewState,
          latitude: c.lat,
          longitude: c.lng,
          zoom: m.getZoom(),
          bearing: m.getBearing(),
          pitch: m.getPitch(),
        };
      }
    } catch { /* fall back to React state */ }
    // Snapshot the focused extension's input-control values (e.g. Sector =
    // Data Center) so the chapter restores them on apply. The focused
    // extension owns the current project.
    let controls = null;
    try {
      const extName = extensions.find(
        (e) => (e.projects || []).includes(scenarioState.project),
      )?.name;
      if (extName && scenarioState.project && scenarioState.scenario) {
        const list = await fetchInputControls(
          extName, scenarioState.project, scenarioState.scenario,
        );
        const arr = Array.isArray(list) ? list : (list?.data ?? list?.controls ?? []);
        const values = {};
        for (const c of arr) {
          if (c?.name != null) values[c.name] = c.current_value;
        }
        controls = {
          extName, project: scenarioState.project,
          scenario: scenarioState.scenario, values,
        };
      }
    } catch (e) {
      console.warn('[capture] input-control capture failed:', e);
    }
    return captureViewState({
      viewState: liveView,
      baseLayer: BaseLayer,
      hiddenBasemapFeatures: hiddenBasemapCategories,
      scenarioState,
      genericLayerVisibility: map.state.visibility,
      genericLayerLocalStyle: map.state.localStyle,
      clockState,
      openScenarioCharts,
      aiAnchorModes,
      sidebarMode: ui.state.sidebarMode,
      expandedExt: ui.state.expandedExt,
      legendOpen: legendOpenRef.current,
      extensions,
      controls,
      compare: {
        active: compareOpenRef.current,
        config: compareConfigRef.current,
      },
      weather: weatherStateRef.current,
      chartBoard: chartBoardStateRef.current,
    });
  };
  // ── MCP control channel ───────────────────────────────────────────────────
  // External agent (Claude Desktop via the MCP server) drives perspective/story
  // apply + "save current view". Kept off the 'story' sync channel so it can't
  // clobber cross-tab story state. Reads captureLiveStateRef lazily at event
  // time, so an empty dep array is correct.
  // Re-read extensions and rebuild the layer set from the new preferences.
  // Shared by the Settings toggle and the assistant's set_extension_state:
  // the preference is stored server-side but inert until the app reloads
  // both, so an agent enabling an extension without this would change a row
  // in the database and nothing on screen.
  const refreshExtensionsAndLayers = useCallback(async ({ forceReloadData = false } = {}) => {
    try {
      const updatedExts = await fetchExtensions();
      setExtensions(updatedExts);
      // Collapse the open sub-tray if its extension just went away. Leaving it
      // expanded shows the panels of an extension whose data is no longer
      // loaded — controls that drive nothing and charts that cannot resolve.
      const stillUsable = new Set(
        updatedExts.filter((e) => e.state !== 'disabled' && e.state !== 'hidden')
          .map((e) => e.name),
      );
      // Read through a ref: setExpandedExt takes a value, not an updater, and
      // this callback is a bus-subscription dependency, so closing over the
      // state directly would either go stale or churn the subscription.
      const openExt = expandedExtRef.current;
      if (openExt && !stillUsable.has(openExt)) ui.setExpandedExt(null);
      const allLayers = await fetchAllLayers();
      await bootstrapLayers(
        filterLayersByExtensions(allLayers, updatedExts),
        { replace: true, forceReloadData },
      );
    } catch (e) {
      console.warn('[App] refreshExtensionsAndLayers:', e);
    }
  }, [bootstrapLayers, filterLayersByExtensions]);

  useMcpCommandRouter({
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
  });

  // Extension on/off handler shared between the sidebar icon and the
  // registered ExtensionsPanel (inline or popped-out). Persists via
  // setExtensionPreference and re-bootstraps layers filtered by the
  // updated enabled set — identical side effects to the inline path.
  async function handleExtensionToggle(extName, newState) {
    try {
      await setExtensionPreference(extName, newState);
      const updated = extensions.map(
        (x) => x.name === extName ? { ...x, state: newState } : x
      );
      setExtensions(updated);
      const all = await fetchAllLayers();
      await bootstrapLayers(filterLayersByExtensions(all, updated), { replace: true });
    } catch (err) {
      console.error('[App] handleExtensionToggle failed:', err);
    }
  }

  applyDispatchersRef.current = {
    setViewState,
    setBaseLayer: updateBaseLayer,
    setHiddenBasemapFeatures: (arr) => {
      const next = new Set(arr || []);
      setHiddenBasemapCategories(next);
      saveHiddenCategories(next);
    },
    updateScenarioState,
    // When a perspective is applied, the chapter is the AUTHORITY for
    // which layers are visible. Layers absent from the chapter's
    // visibility map should be hidden, even if they were on locally.
    // Expand the desired map across every known layer id; anything not
    // explicitly true becomes false.
    setGenericLayerVisibility: (desired) => {
      const next = {};
      for (const lc of map.state.configs) {
        next[lc.id] = desired?.[lc.id] === true;
      }
      // Also preserve any explicit-false entries in the desired map for
      // layers we don't know about yet (loaded after the chapter saved).
      for (const [id, v] of Object.entries(desired || {})) {
        if (!(id in next)) next[id] = v === true;
      }
      map.replaceVisibilityMap(next);
    },
    setGenericLayerLocalStyle: map.replaceLocalStyleMap,
    updateClockState,
    setOpenScenarioCharts,
    setAiAnchorModes,
    setSidebarMode: ui.setSidebarMode,
    setExpandedExt: ui.setExpandedExt,
    setLegendOpen,
    mapRef,
    applyExtensionStates: async (enabledNames) => {
      // Diff the desired enabled-set against current state. Toggle only
      // those that need to change, then re-bootstrap layers once.
      const want = new Set(enabledNames || []);
      const changes = extensions
        .filter((e) => e?.state != null)
        .map((e) => ({
          ext: e,
          target: want.has(e.name) ? 'enabled' : 'disabled',
        }))
        .filter(({ ext, target }) => ext.state !== target);
      if (changes.length === 0) return;
      const updated = extensions.map((e) => {
        const c = changes.find((x) => x.ext.name === e.name);
        return c ? { ...e, state: c.target } : e;
      });
      // Apply the target enabled-set to local state SYNCHRONOUSLY, before the
      // preference PATCHes below. applyViewState calls this and then
      // updateScenarioState in the same tick; React batches both, so the
      // scenario-change layer bootstrap runs with the chapter's extension set
      // already applied. Without this, that bootstrap saw the stale
      // (pre-chapter) set and eagerly loaded a to-be-disabled extension's
      // geometries + partitions (e.g. all of GAT/Grid) before the toggle
      // took effect.
      setExtensions(updated);
      try {
        await Promise.all(changes.map(
          ({ ext, target }) => setExtensionPreference(ext.name, target)
        ));
        const allLayers = await fetchAllLayers();
        await bootstrapLayers(filterLayersByExtensions(allLayers, updated), { replace: true });
      } catch (err) {
        console.error('[App] applyExtensionStates failed:', err);
      }
    },
    // Restore a chapter's captured input-control values by POSTing each back
    // to the extension, then refresh the panels/charts/datasets that depend
    // on them (mirrors what an interactive control change would do).
    applyInputControls: async (controls) => {
      const { extName, project, scenario, values } = controls || {};
      if (!extName || !values) return;
      try {
        let invalidated = [];
        for (const [name, value] of Object.entries(values)) {
          const res = await setInputControl(extName, project, scenario, name, value);
          const ds = res?.invalidated_datasets;
          if (Array.isArray(ds)) invalidated = invalidated.concat(ds);
        }
        if (invalidated.length) handleDatasetsInvalidated(extName, invalidated);
        versions.bumpInputControl();
      } catch (e) {
        console.warn('[App] applyInputControls failed:', e);
      }
    },
    applyCompareState: ({ active, config }) => {
      setCompareConfig(config || null);
      setCompareOpen(!!active);
      if (active) setCompareMountKey((k) => k + 1);
    },
    applyWeatherState: (nextWeather) => {
      setWeatherState(normalizeWeatherConfig(nextWeather));
    },
    applyChartBoardState: (nextBoard) => {
      setChartBoardState(normalizeChartBoardConfig(nextBoard));
    },
  };

  // Single-scenario tile styling round-trip: load a tile's scenario into the
  // main GridSight map with the Layers panel open so the user can style it
  // freely, then capture all layer styles/visibility/basemap/camera back into
  // the tile (or as a brand-new tile) for Compare & Stories.
  const handleStartTileStyling = useCallback(({ tileId, tile, slot, camera: tileCam, baseLayer: tileBase }) => {
    if (!slot?.project || !slot?.scenario) return;
    appliedTileStyleRef.current = null;
    setTileStylingSession({ tileId, tile, slot });
    setCompareOpen(false);
    updateScenarioState((prev) => ({
      ...prev,
      project: slot.project,
      scenario: slot.scenario,
    }));
    if (tileBase) updateBaseLayer(basemapById(tileBase).id);
    if (Array.isArray(tile?.hiddenBasemapFeatures)) {
      const nextHidden = new Set(tile.hiddenBasemapFeatures);
      setHiddenBasemapCategories(nextHidden);
      saveHiddenCategories(nextHidden);
    }
    if (tileCam && Number.isFinite(tileCam.longitude) && Number.isFinite(tileCam.latitude)) {
      setViewState((prev) => ({
        ...prev,
        longitude: Number(tileCam.longitude),
        latitude: Number(tileCam.latitude),
        zoom: Number.isFinite(tileCam.zoom) ? Number(tileCam.zoom) : prev.zoom,
        bearing: Number(tileCam.bearing || 0),
        pitch: Number(tileCam.pitch || 0),
      }));
    }
    ui.setSidebarMode('full');
    layout.setListItemOpen((prev) => ({ ...prev, layers: true }));
  }, [ui, layout]);

  useEffect(() => {
    if (!tileStylingSession || compareOpen) return;
    const existingStyles = tileStylingSession.tile?.layerStyles;
    if (!existingStyles || !map.state.configs.length) return;
    if (
      scenarioState?.project !== tileStylingSession.slot?.project
      || scenarioState?.scenario !== tileStylingSession.slot?.scenario
    ) return;
    const sessionKey = `${tileStylingSession.tileId}::${scenarioState.project}::${scenarioState.scenario}`;
    if (appliedTileStyleRef.current === sessionKey) return;
    appliedTileStyleRef.current = sessionKey;
    for (const lc of map.state.configs) {
      const ovr = existingStyles[String(lc.id)] || existingStyles[lc.deck_layer_type];
      if (ovr && typeof ovr === 'object') {
        map.patchLayerStyle(lc.id, ovr);
      }
    }
  }, [tileStylingSession, compareOpen, map, scenarioState?.project, scenarioState?.scenario]);

  const handleCommitTileStyling = useCallback((asNewTile = false) => {
    if (!tileStylingSession) return;
    const capturedLayerStyles = {};
    let showGen = null;
    let showTx = null;
    for (const lc of map.state.configs) {
      const st = map.state.localStyle[lc.id];
      if (st && typeof st === 'object') {
        const cleaned = JSON.parse(JSON.stringify(st));
        delete cleaned.hoverCategory;
        capturedLayerStyles[String(lc.id)] = cleaned;
        if (lc.deck_layer_type) capturedLayerStyles[lc.deck_layer_type] = cleaned;
      }
      if (lc.deck_layer_type === 'GeneratorLayer' && lc.id in map.state.visibility) {
        showGen = map.state.visibility[lc.id] !== false;
      }
      if (lc.deck_layer_type === 'TransmissionLayer' && lc.id in map.state.visibility) {
        showTx = map.state.visibility[lc.id] !== false;
      }
    }

    const capturedCamera = {
      longitude: Number(viewState.longitude),
      latitude: Number(viewState.latitude),
      zoom: Number(viewState.zoom),
      bearing: Number(viewState.bearing || 0),
      pitch: Number(viewState.pitch || 0),
    };

    const prevCfg = compareConfigRef.current || {};
    const prevSlots = Array.isArray(prevCfg.slots) ? prevCfg.slots : [];
    const baseTiles =
      Array.isArray(prevCfg.tiles) && prevCfg.tiles.length > 0
        ? prevCfg.tiles.map((t, i) => normalizeTileConfig(t, t?.slot_id, i))
        : prevSlots.map((s, i) => normalizeTileConfig({ tile_id: s.slot_id, slot_id: s.slot_id }, s.slot_id, i));

    let nextTiles;
    let nextTree = prevCfg.tileTree || null;
    if (asNewTile) {
      const newTileId = `tile-${Date.now().toString(36)}`;
      const srcTile = tileStylingSession.tile || {};
      const newTile = normalizeTileConfig(
        {
          ...srcTile,
          tile_id: newTileId,
          title: srcTile.title ? `${srcTile.title} (Styled)` : `${tileStylingSession.slot?.label || tileStylingSession.slot?.scenario} (Styled)`,
          slot_id: tileStylingSession.slot?.slot_id || srcTile.slot_id,
          renderMode: 'raw',
          cameraLink: 'independent',
          camera: capturedCamera,
          baseLayer: BaseLayer,
          hiddenBasemapFeatures: [...hiddenBasemapCategories].sort(),
          showGenerators: showGen,
          showTransmission: showTx,
          genRadiusMult: null,
          txWidthMult: null,
          layerStyles: capturedLayerStyles,
        },
        tileStylingSession.slot?.slot_id,
        baseTiles.length,
      );
      nextTiles = [...baseTiles, newTile];
      const baseTree = nextTree || buildTileTreePreset(baseTiles.map((t) => t.tile_id), prevCfg.gridPreset || 'even');
      nextTree = splitLeaf(baseTree, tileStylingSession.tileId, newTileId, 'row');
    } else {
      nextTiles = baseTiles.map((t) =>
        t.tile_id === tileStylingSession.tileId
          ? normalizeTileConfig(
              {
                ...t,
                renderMode: 'raw',
                cameraLink: 'independent',
                camera: capturedCamera,
                baseLayer: BaseLayer,
                showGenerators: showGen,
                showTransmission: showTx,
                genRadiusMult: null,
                txWidthMult: null,
                layerStyles: capturedLayerStyles,
              },
              t.slot_id,
            )
          : t,
      );
    }

    setCompareConfig({
      ...prevCfg,
      layoutMode: 'grid',
      tiles: nextTiles,
      tileTree: nextTree,
    });
    setCompareMountKey((k) => k + 1);
    setTileStylingSession(null);
    setCompareOpen(true);
  }, [tileStylingSession, map.state.configs, map.state.localStyle, map.state.visibility, viewState, BaseLayer, hiddenBasemapCategories]);

  // ── Render ────────────────────────────────────────────────────────────────
  // The `?view=chartTray` path used to live here as an early-return branch
  // that still paid the cost of initializing the full App (deck.gl, layer
  // state, extension discovery). It now routes to a separate lightweight
  // root (ChartTrayApp) at the main.jsx entry.
  //
  // TODO(shell-decomp): The Drawer + sidebar accordion + Tray container
  // ("LayoutShell") and the MapView + DeckGLOverlay + interaction
  // ("MapShell") still live inline here. LayoutShell would require ~30
  // props to keep the same surface area without state migration; the
  // boundary needs rethinking before extracting (e.g. lift the inline
  // extension-toggle handler out so the drawer doesn't need setExtensions
  // / bootstrapLayers / filterLayersByExtensions, then revisit). MapShell
  // is the most coupled (deck.gl overlay + clock-driven re-renders +
  // interaction state) and was intentionally skipped in this pass.

  const sessionColor = bus.getSessionColor();

  // Pop-out synced compare pane (?compareSlot=...) for multi-monitor layouts
  if (popoutCompareSpec?.slot) {
    return (
      <Suspense fallback={null}>
        <CompareWorkspace
          baseLayer={BaseLayer}
          initialViewState={viewState}
          popoutSpec={popoutCompareSpec}
        />
      </Suspense>
    );
  }

  return (
    <Box sx={{
      display: "flex",
      ...(sessionBorderFlash && sessionColor ? {
        outline: `3px solid ${sessionColor}`,
        outlineOffset: -3,
        transition: 'outline 0.3s ease',
      } : {}),
    }}>
      <BusSyncHost
        map={map}
        layout={layout}
        versions={versions}
        scenarioState={scenarioState}
        updateScenarioState={updateScenarioState}
        extensions={extensions}
        interactionState={interactionState}
        setInteractionState={setInteractionState}
        chartDAG={chartDAG}
        setAiAnchor={setAiAnchor}
        broadcastClockAnchor={broadcastClockAnchor}
        handlers={{
          onExtensionToggle: handleExtensionToggle,
          onApplyPerspective: handleApplyPerspective,
          onDatasetsInvalidated: handleDatasetsInvalidated,
        }}
        refs={{
          mapRef,
          mapInteractingRef,
          syncFlyingRef,
          handleLayerClickRef,
        }}
      />
      <MapView
        ref={mapRef}
        // Keep the last frame readable so MCP capture_view can copy the map
        // even when the window is in the background and not repainting.
        preserveDrawingBuffer
        initialViewState={{
          latitude: viewState.latitude,
          longitude: viewState.longitude,
          zoom: viewState.zoom,
        }}
        // The map container must be sized in *logical* (pre-zoom) pixels:
        // DisplayScaleProvider applies `body { zoom: displayScale }`, so a
        // container styled at the full device width/height would render
        // displayScale× too large and overflow the screen — you'd only see
        // the top-left corner, and the camera would lock to the pole when
        // zoomed out (the world fills the oversized canvas, not your screen).
        // Dividing by displayScale makes the rendered canvas match the
        // visible viewport exactly. No-op when displayScale === 1.
        style={{ width: viewState.width / displayScale, height: viewState.height / displayScale }}
        mapStyle={basemapById(BaseLayer).style}
        maxCanvasSize={[maxCanvasSize.width, maxCanvasSize.height]}
        onLoad={handleMapLoad}
        onMoveStart={handleMapMoveStart}
        onMove={handleMapMove}
        onMoveEnd={handleMapMoveEnd}
      >
        {/* ── Side Drawer (hidden in display-only mode) ──────────────── */}
        {!isDisplay && <Drawer
          onMouseEnter={() => ui.setDrawerHovered(true)}
          onMouseLeave={() => ui.setDrawerHovered(false)}
          sx={{
            width: currentDrawerWidth,
            flexShrink: 0,
            "& .MuiDrawer-paper": {
              width: currentDrawerWidth,
              boxSizing: "border-box",
              opacity: (ui.state.drawerHovered || showLabels || Object.values(layout.state.listItemOpen).some(Boolean)) ? 1 : 0.08,
              transition: (t) => [
                t.transitions.create("width", {
                  easing: t.transitions.easing.easeOut,
                  duration: t.transitions.duration.enteringScreen,
                }),
                "opacity 0.25s ease",
              ].join(", "),
              overflowX: "hidden",
            },
          }}
          variant="permanent"
          anchor="left"
        >
          <DrawerHeader>
            <IconButton onClick={handleDrawerToggle}>
              {showLabels ? <ChevronLeftIcon /> : <ChevronRightIcon />}
            </IconButton>
          </DrawerHeader>
          {showLabels && (
            <SidebarHeader
              activeStory={layout.state.activeStory}
              activePerspective={layout.state.activePerspective}
              onActiveStoryChange={layout.setActiveStory}
              onApplyChapter={handleApplyPerspective}
              onCapture={() => captureLiveStateRef.current?.()}
              onGiveControlOpen={() => ui.setGiveControlOpen(true)}
              compareOpen={compareOpen}
              onOpenCompare={() => setCompareOpen((v) => !v)}
            />
          )}
          <Divider />
          {showLabels && (
            <Typography variant="overline" color="text.secondary" sx={{ px: 2, pt: 1, display: "block", lineHeight: 1.5 }}>
              Map
            </Typography>
          )}
          <List>
            {["Layers", "Data Catalog", "Timeline"].map((text, idx) => (
              <ListItem key={text} disablePadding className={idx === 0 ? 'gridsight-drawer-first-item' : undefined}>
                <ListItemButton onClick={(e) => handleListItemClick(idx, e)}>
                  <ListItemIcon sx={{ minWidth: showLabels ? 56 : 'auto' }}>{listIcons[idx]}</ListItemIcon>
                  {showLabels && <ListItemText primary={text} />}
                </ListItemButton>
              </ListItem>
            ))}
          </List>
          <ExtensionsSection
            extensions={extensions}
            showLabels={showLabels}
            expandedExt={ui.state.expandedExt}
            setExpandedExt={ui.setExpandedExt}
            scenarioState={scenarioState}
            updateScenarioState={updateScenarioState}
            extDialogs={extDialogs}
            scenarioChartSpecs={scenarioChartSpecs}
            setChartsMenu={ui.setChartsMenu}
            onToggleExtension={handleExtensionToggle}
            onOpenInputControls={(e) => handleListItemClick('inputControls', e)}
            onOpenUiPanel={(panelSpec) => setActiveExtensionPanel(panelSpec)}
          />
          <SidebarToolsList
            showLabels={showLabels}
            colorPanelOpen={ui.state.colorPanelOpen}
            onColorPaletteClick={() => {
              ui.setColorPanelOpen(!ui.state.colorPanelOpen);
              // Close tray panels when opening color palette
              layout.setListItemOpen({ layers: false, data: false, inputControls: false, animation: false, display: false, extensions: false, compute: false, agentIntegration: false, developer: false });
            }}
            weatherPanelOpen={weatherState.panelOpen}
            onWeatherPanelClick={() => {
              setWeatherState((prev) => ({ ...prev, panelOpen: !prev.panelOpen }));
            }}
            openKey={Object.entries(layout.state.listItemOpen).find(([, v]) => v)?.[0] ?? null}
            onSettingsSectionClick={handleListItemClick}
          />
        </Drawer>}

        {/* ── Main canvas area ─────────────────────────────────────────── */}
        <Main open={open} drawerWidth={currentDrawerWidth}>
          <DeckGLOverlay
            layers={layers}
            interleaved
            showStats={stats.show}
            exposeDebugGlobal
            useDevicePixelRatio={forceDpr1.enabled ? 1 : undefined}
            onError={handleDeckError}
          />

          <WeatherControlsPanel
            weatherState={weatherState}
            onChangeWeatherState={setWeatherState}
            onSelectPreset={handleSelectWeatherPreset}
            onChangeStepMinutes={(mins) => {
              lastSyncedWeatherTimelineRef.current = '';
              setWeatherState((prev) => ({ ...prev, stepMinutes: mins }));
              if (weatherFrame.timestamps?.length > 1) {
                syncStormToMainClock(weatherFrame.timestamps, mins, effectiveWeatherTimestamp, true);
              }
            }}
            onOpenTimeline={(e) => handleListItemClick('animation', e)}
            availableCaches={weatherCaches}
            nexradCachedTiles={nexradCachedTiles}
            effectiveTimestampUtc={effectiveWeatherTimestamp || weatherFrame.timestamp_utc}
            timelineModeLabel={
              clockState.source === 'weather'
                ? 'Timeline · Storm Window'
                : 'Timeline · Synced to Scenario'
            }
            loading={weatherLoading}
            onClose={() => setWeatherState((prev) => ({ ...prev, panelOpen: false }))}
          />

          <Suspense fallback={null}>
            <EntityInteractionManager
              interactionState={interactionState}
              onDismiss={() => setInteractionState(null)}
              genericLayerConfigs={map.state.configs}
              genericLayerLocalStyle={map.state.localStyle}
              genericLayerData={map.state.data}
              timeseriesBuffersRef={timeseriesBuffersRef}
              layerToDatasetsRef={layerToDatasetsRef}
              clockState={clockState}
              updateClockState={updateClockState}
              scenarioState={scenarioState}
              onPopOutChart={openEntityChart}
              onPopOutBuiltinTimeseries={openBuiltinTimeseries}
              onPopOutUiPanel={(panelSpec) => setActiveExtensionPanel(panelSpec)}
              onFlyTo={handleExtensionPanelFlyTo}
              webgpu={gpuCapabilities.webgpu}
              inputControlRefreshKey={versions.state.inputControlRefreshKey}
              onInputControlInvalidated={handleDatasetsInvalidated}
            />
          </Suspense>

          {activeExtensionPanel && (
            <Suspense fallback={null}>
              <ExtensionPanelHost
                panel={activeExtensionPanel}
                scenarioState={scenarioState}
                interactionState={interactionState}
                currentTime={currentTime}
                onFlyTo={handleExtensionPanelFlyTo}
                onClose={() => setActiveExtensionPanel(null)}
              />
            </Suspense>
          )}

          {Object.values(layout.state.listItemOpen).some(Boolean) && (
              <Box
                sx={{
                  maxWidth: DRAWER_FULL * 3.5,
                  // Divide both terms by displayScale so the rendered
                  // (post-zoom) height fits within the actual viewport.
                  // With scale=1 this collapses to the original
                  // `calc(100vh - trayTop)`.
                  maxHeight: `calc(${100 / displayScale}vh - ${
                    layout.state.trayTop / displayScale
                  }px)`,
                  overflowY: "auto",
                  position: "fixed",
                  // `left` is NOT divided by displayScale — the Drawer paper
                  // also lives under the body zoom, so its actual right edge
                  // is at `currentDrawerWidth × scale` real pixels. Setting
                  // CSS left = currentDrawerWidth (un-divided) lands the
                  // tray's left edge at the same real-pixel position.
                  // `top` is divided so the tray's actual top edge sits at
                  // `trayTop` real pixels (otherwise it'd be `trayTop ×
                  // scale`); maxHeight does the same so the bottom of the
                  // tray reaches exactly the viewport bottom.
                  left: currentDrawerWidth,
                  top: layout.state.trayTop / displayScale,
                  zIndex: 1100,
                }}
              >
                <Tray
                  trayFlags={layout.state.listItemOpen}
                  onInspectData={layout.setPreviewSource}
                  userState="test"
                  gpu={gpu}
                  stats={stats}
                  forceDpr1={forceDpr1}
                  maxCanvasSize={maxCanvasSize}
                  workerPrecompute={workerPrecompute}
                  gpuTimeseries={gpuTimeseries}
                  baseLayerProp={BaseLayer}
                  onBaseLayerChange={(val) => updateBaseLayer(val)}
                  hiddenBasemapCategories={hiddenBasemapCategories}
                  onToggleBasemapCategory={toggleBasemapCategory}
                  scenarioProp={scenarioState}
                  clockState={clockState}
                  onClockChange={updateClockState}
                  clockColor={clockUi.state.color}
                  onClockColorChange={clockUi.setColor}
                  currentTimeLabel={displayClockTime}
                  genericLayers={map.state.configs.filter(lc => {
                    const ext = lc.source_extension || lc.extension_name;
                    return !ext || !disabledExtensions.has(ext);
                  })}
                  genericLayerVisibility={map.state.visibility}
                  onGenericLayerVisibilityChange={handleGenericLayerVisibilityChange}
                  onGenericLayerAdded={handleGenericLayerAdded}
                  genericLayerLocalStyle={map.state.localStyle}
                  onGenericLayerLocalStyleChange={handleGenericLayerLocalStyleChange}
                  onGenericLayerStyleMappingChange={handleGenericLayerStyleMappingChange}
                  onGenericLayerDeleted={handleGenericLayerDeleted}
                  genericLayerGeo={map.state.geo}
                  genericLayerData={map.state.data}
                  extensions={extensions}
                  activeExtName={ui.state.expandedExt}
                  onDatasetsInvalidated={handleDatasetsInvalidated}
                  onLayerActions={handleLayerActions}
                  inputControlRefreshKey={versions.state.inputControlRefreshKey}
                  onExtensionPrefChanged={refreshExtensionsAndLayers}
                  onSelectScenario={(project, scenario) => {
                    updateScenarioState((prev) => ({ ...prev, project, scenario }));
                  }}
                  onAskAI={(prompt) => {
                    layout.setChatPendingMessage(prompt);
                    ui.setChatOpen(true);
                  }}
                  onPopoutLegend={(legend) => {
                    layout.setMapLegend(legend);
                    ui.setLegendCollapsed(false);
                    legendPosRef.current = { x: 0, y: 0 };
                    legendSavedPosRef.current = { x: 0, y: 0 };
                    const node = legendNodeRef.current;
                    if (node) node.style.transform = 'translate(0px, 0px)';
                  }}
                  onQuickStyleOpen={() => ui.setQuickStyleOpen(true)}
                  anchoredLayers={map.state.anchoredLayers}
                  onAnchorToggle={handleAnchorToggle}
                />
              </Box>
          )}
        </Main>

        {/* ── Draggable + resizable clock overlay ─────────────────────── */}
        <ClockOverlay
          show={clockState.showClock}
          position={clockUi.state.position}
          fontSize={clockUi.state.fontSize}
          color={clockUi.state.color}
          displayText={displayClockTime}
          onDragStart={() => ui.setDeckControl(false)}
          onDragStop={handleDragStop}
          onResizePointerDown={onClockResizePointerDown}
        />
        {/* Data-provider attribution. The control aggregates each active
            style's source `attribution` (Carto + OpenStreetMap for the vector
            basemaps; Esri/Maxar for satellite) and re-reads it on every style
            swap, so the correct credit shows per basemap. MapLibre added
            explicitly as a courtesy (the library itself doesn't require it). */}
        <AttributionControl
          position="bottom-right"
          customAttribution='<a href="https://maplibre.org/" target="_blank" rel="noopener noreferrer">MapLibre</a>'
        />
      </MapView>
      <ViewportDebugHUD mapRef={mapRef} />
      {tileStylingSession && !compareOpen && (
        <Paper
          elevation={8}
          sx={{
            position: "fixed",
            top: 12,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 1450,
            px: 1.75,
            py: 0.9,
            display: "flex",
            alignItems: "center",
            gap: 1.25,
            borderRadius: 1.5,
            border: "1px solid",
            borderColor: "primary.main",
            bgcolor: theme.custom?.panel?.bgcolor || "background.paper",
            color: theme.custom?.panel?.color || "text.primary",
            backdropFilter: theme.custom?.panel?.backdropFilter || "blur(12px)",
          }}
        >
          <Box>
            <Typography variant="caption" sx={{ fontWeight: 700, display: "block" }}>
              Styling Tile: {tileStylingSession.tile?.title || tileStylingSession.slot?.label || tileStylingSession.slot?.scenario}
            </Typography>
            <Typography variant="caption" sx={{ color: "text.secondary", fontSize: "0.7rem" }}>
              Adjust layers, colors, radius & line width in the Layers panel, then save back to Compare.
            </Typography>
          </Box>
          <Button
            size="small"
            variant="contained"
            onClick={() => handleCommitTileStyling(false)}
            sx={{ textTransform: "none", whiteSpace: "nowrap" }}
          >
            Save to Tile & Return
          </Button>
          <Button
            size="small"
            variant="outlined"
            onClick={() => handleCommitTileStyling(true)}
            sx={{ textTransform: "none", whiteSpace: "nowrap" }}
          >
            Save as New Tile
          </Button>
          <Button
            size="small"
            color="inherit"
            onClick={() => {
              setTileStylingSession(null);
              setCompareOpen(true);
            }}
            sx={{ textTransform: "none" }}
          >
            Cancel
          </Button>
        </Paper>
      )}
      {chartBoardState?.enabled && (
        <Suspense fallback={null}>
          <ChartBoardWorkspace
            chartBoard={chartBoardState}
            onChangeChartBoard={setChartBoardState}
            project={scenarioState?.project || ''}
            scenario={scenarioState?.scenario || ''}
            sidebarOffsetPx={currentDrawerWidth}
          />
        </Suspense>
      )}
      {compareOpen && (
        <Suspense fallback={null}>
          <CompareWorkspace
            key={compareMountKey}
            baseLayer={BaseLayer}
            initialViewState={viewState}
            initialConfig={compareConfig}
            onConfigChange={setCompareConfig}
            onExit={() => setCompareOpen(false)}
            onOpenEntityChart={(payload) => openCompareEntityChart(payload)}
            onStartTileStyling={handleStartTileStyling}
            externalStepRequest={compareStepRequest}
            onStepReport={setCompareStepIndex}
            clockState={clockState}
            updateClockState={updateClockState}
          />
        </Suspense>
      )}
      {!isDisplay && <ChatPanel open={ui.state.chatOpen} onClose={() => ui.setChatOpen(false)} chartDAG={chartDAG} webgpu={gpuCapabilities.webgpu} onInputControlChanged={handleAIInputControlChanged} onLayerStyleChanged={handleAILayerStyleChanged} onLayerVisibilityChanged={handleAILayerVisibilityChanged} onCrossLayerConfig={handleAICrossLayerConfig} onApplyPerspective={handleAIApplyPerspective} onCreatePerspective={handleAICreatePerspective} onApplyStory={handleAIApplyStory} onSwitchScenario={handleAISwitchScenario} onHoverChart={handleAIHoverChart} anchoredLayers={map.state.anchoredLayers} anchoredCharts={map.state.anchoredCharts} activeExtensions={ui.state.expandedExt ? [ui.state.expandedExt] : extensions.filter(e => e.state !== "disabled").map(e => e.name)} activeProject={scenarioState?.project || null} pendingMessage={layout.state.chatPendingMessage} onPendingMessageConsumed={() => layout.setChatPendingMessage(null)} suggestedPrompts={activeStoryPrompts} activeStoryId={layout.state.activeStory} activePerspectiveId={layout.state.activePerspective} visibleLayerIds={Object.entries(map.state.visibility).filter(([, v]) => v).map(([k]) => Number(k))} onExpandedChange={setChatDrawerExpanded} trayInset={trayWidth} />}
      {layout.state.previewSource && <DataPreviewPanel source={layout.state.previewSource} onClose={() => layout.setPreviewSource(null)} />}
      <DialogsHost
        extDialogs={extDialogs}
        ui={ui}
        scenarioState={scenarioState}
        currentDrawerWidth={currentDrawerWidth}
        mapConfigs={map.state.configs}
        mapVisibility={map.state.visibility}
        mapLocalStyle={map.state.localStyle}
        onColorPanelClose={() => ui.setColorPanelOpen(false)}
        onColorPanelAskAI={(prompt) => {
          layout.setChatPendingMessage(prompt);
          ui.setChatOpen(true);
        }}
        onCreateScenarioCreated={async (result) => {
          // Refresh extensions so new project/scenario appears
          try {
            const exts = await fetchExtensions();
            setExtensions(exts);
            if (result.project_name && result.scenario_name) {
              updateScenarioState({ project: result.project_name, scenario: result.scenario_name });
            }
            const allLayers = await fetchAllLayers();
            await bootstrapLayers(filterLayersByExtensions(allLayers, exts), { replace: true });
          } catch (e) {
            console.error("[App] post-create refresh error:", e);
          }
        }}
        onBusGeoCreated={async () => {
          // Geometry doesn't change scenario membership, but layers/charts
          // may need a refresh once we hook the sidecars in. Best-effort.
          try {
            const allLayers = await fetchAllLayers();
            await bootstrapLayers(filterLayersByExtensions(allLayers, extensions), { replace: true });
          } catch (e) {
            console.error("[App] post-bus-geo refresh error:", e);
          }
        }}
        onQuickStyleVisibilityChange={handleGenericLayerVisibilityChange}
        onQuickStyleLocalStyleChange={handleGenericLayerLocalStyleChange}
        onQuickStyleMappingChange={handleGenericLayerStyleMappingChange}
        onSyncSettingsClose={() => ui.setSyncSettingsOpen(false)}
        onGiveControlClose={() => ui.setGiveControlOpen(false)}
        // GAT category overrides invalidate chart specs (and the
        // override-aware view). Bumping inputControlRefreshKey alone is
        // not enough — the per-extension chart spec list lives in
        // useExtensionsCatalog's local state, which is captured ONCE
        // on load and serves ChartsMenu directly. Without an explicit
        // refresh, re-opening the System Generation Stack chart
        // re-uses the original spec object (and its original colours).
        onDisplayGroupsInvalidated={() => {
          versions.bumpInputControl();
          refreshScenarioCharts('gat');
        }}
      />
      <LegendPanel
        forceOpen={legendOpen}
        rightOffset={trayWidth}
        layerConfigs={map.state.configs}
        visibility={map.state.visibility}
        localStyles={map.state.localStyle}
        bottomOffset={legendBottomOffset}
        onFilterChange={(layerId, filterProperty, { enabledCategories, hoverCategory }) => {
          // A legend can stand for a layer group (GAT renewable + thermal
          // share one): filter every member that has the property.
          const all = map.state.localStyle;
          const groupKey = all[layerId]?.group_key;
          const ids = groupKey
            ? Object.keys(all).filter((id) => all[id]?.group_key === groupKey).map(Number)
            : [layerId];
          const next = { ...all };
          for (const id of ids) {
            const ls = all[id] ?? {};
            if (!enabledCategories && !hoverCategory) {
              next[id] = { ...ls, filterEnabled: false, filterProperty: null, filterCategories: [], hoverCategory: null };
            } else {
              next[id] = {
                ...ls,
                filterEnabled: true,
                filterProperty,
                // Hover isolates the hovered category (like the classic
                // legend); otherwise show the enabled categories.
                filterCategories: hoverCategory ? [hoverCategory] : [...(enabledCategories ?? [])],
                hoverCategory: hoverCategory ?? null,
              };
            }
          }
          map.replaceLocalStyleMap(next);
        }}
      />

      <LegacyLegend
        mapLegend={layout.state.mapLegend}
        legendCollapsed={ui.state.legendCollapsed}
        legendBottomOffset={legendBottomOffset}
        legendNodeRef={legendNodeRef}
        legendPosRef={legendPosRef}
        legendSavedPosRef={legendSavedPosRef}
        mapConfigs={map.state.configs}
        mapLocalStyle={map.state.localStyle}
        setLayerStyle={map.setLayerStyle}
        setMapLegend={layout.setMapLegend}
        setLegendCollapsed={ui.setLegendCollapsed}
      />
      <FloatingActionButtons
        isDisplay={isDisplay}
        sessionColor={sessionColor}
        syncSettingsOpen={ui.state.syncSettingsOpen}
        chatOpen={ui.state.chatOpen}
        chatExpanded={chatDrawerExpanded}
        chatRightInset={trayWidth}
        onSyncSettingsToggle={() => ui.setSyncSettingsOpen(!ui.state.syncSettingsOpen)}
        onChatToggle={() => ui.setChatOpen(!ui.state.chatOpen)}
      />
      {/* Floating + docked AI chart frames are rendered alongside
          scenario charts via ChartDocks. Only tray-mode frames flow
          into the bottom ChartTray. */}
      {(() => {
        const groupedAiCharts = buildGroupedAiCharts();
        return (
          <>
            <ChartTrayContainer
              trayPoppedOut={layout.state.trayPoppedOut}
              chatExpanded={chatDrawerExpanded}
              webgpu={gpuCapabilities.webgpu}
              trayScenarioFrames={groupedScenarioCharts.tray.map(renderScenarioPanel)}
              trayAiFrames={groupedAiCharts.tray.map(renderAiPanel)}
              openScenarioCharts={openScenarioCharts}
              onAddPanel={(panelId) => openPanel(panelId, { anchorMode: 'tray' })}
              onTrayWidthChange={setTrayWidth}
            />
            <ChartsMenu
              chartsMenu={ui.state.chartsMenu}
              onClose={() => ui.setChartsMenu(null)}
              scenarioChartSpecs={scenarioChartSpecs}
              scenarioState={scenarioState}
              onOpenScenarioChart={openScenarioChart}
            />
            <ChartDocks
              floating={[
                ...groupedScenarioCharts.floating.map(renderScenarioPanel),
                ...groupedAiCharts.floating.map(renderAiPanel),
              ]}
              sideLeft={[
                ...groupedScenarioCharts['side-left'].map(renderScenarioPanel),
                ...groupedAiCharts['side-left'].map(renderAiPanel),
              ]}
              sideRight={[
                ...groupedScenarioCharts['side-right'].map(renderScenarioPanel),
                ...groupedAiCharts['side-right'].map(renderAiPanel),
              ]}
              bottom={[
                ...groupedScenarioCharts.bottom.map(renderScenarioPanel),
                ...groupedAiCharts.bottom.map(renderAiPanel),
              ]}
              onBottomSizeChange={setBottomDockSize}
            />
          </>
        );
      })()}
    </Box>
  );
}
