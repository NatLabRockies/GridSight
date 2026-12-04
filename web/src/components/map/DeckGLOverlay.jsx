import { useRef } from "react";
import { useControl } from "react-map-gl/maplibre";
import { MapboxOverlay as DeckOverlay } from "@deck.gl/mapbox";
import { _StatsWidget as StatsWidget } from "@deck.gl/widgets";
import "@deck.gl/widgets/stylesheet.css";
import { useApplyDeckLayers } from "../../lib/useApplyDeckLayers.js";

/**
 * Shared deck.gl MapboxOverlay control used across GridSight's map surfaces
 * (App.jsx main map, CompareMapPane.jsx multi-tile panes, and MapPanel.jsx).
 *
 * Manages optional StatsWidget lifecycle without recreating the overlay
 * (preventing WebGL context leaks) and eagerly flushes pending layer updates
 * via `useApplyDeckLayers`.
 */
export default function DeckGLOverlay({
  showStats = false,
  exposeDebugGlobal = false,
  ...props
}) {
  const statsRef = useRef(null);
  if (showStats && !statsRef.current) {
    statsRef.current = new StatsWidget({
      initialExpanded: true,
      placement: "top-right",
    });
  } else if (!showStats && statsRef.current) {
    statsRef.current = null;
  }
  const widgets = showStats && statsRef.current ? [statsRef.current] : [];
  const overlayProps = { ...props, widgets };
  const overlay = useControl(() => new DeckOverlay(overlayProps));
  overlay.setProps(overlayProps);
  useApplyDeckLayers(overlay, props.layers);
  if (exposeDebugGlobal && typeof window !== "undefined") {
    window.__gsOverlay = overlay;
  }
  return null;
}
