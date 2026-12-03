/**
 * 3-state global map tooltip interaction mode:
 *   "hover+click" -> "click-only" -> "off" -> "hover+click"
 */

export const TOOLTIP_MODES = ["hover+click", "click-only", "off"];
export const TOOLTIP_MODE_STORAGE_KEY = "gridsight.tooltipMode";

export const TOOLTIP_MODE_META = {
  "hover+click": {
    label: "Hover + Click",
    shortLabel: "Hover+Click",
    nextHint: "Click to switch to Click Only",
  },
  "click-only": {
    label: "Click Only",
    shortLabel: "Click Only",
    nextHint: "Click to turn Tooltips Off",
  },
  off: {
    label: "Off",
    shortLabel: "Tooltips Off",
    nextHint: "Click to enable Hover + Click",
  },
};

export function normalizeTooltipMode(value) {
  return TOOLTIP_MODES.includes(value) ? value : "hover+click";
}

export function nextTooltipMode(current) {
  const idx = TOOLTIP_MODES.indexOf(normalizeTooltipMode(current));
  return TOOLTIP_MODES[(idx + 1) % TOOLTIP_MODES.length];
}

export function allowsHoverTooltip(mode) {
  return normalizeTooltipMode(mode) === "hover+click";
}

export function allowsClickTooltip(mode) {
  const norm = normalizeTooltipMode(mode);
  return norm === "hover+click" || norm === "click-only";
}

/**
 * Resolve a layer's effective tooltip mode from its localStyle.
 * Respects explicit `localStyle.tooltipMode`; otherwise infers
 * "hover+click" when hoverContent is configured, else "click-only".
 */
export function resolveLayerTooltipMode(localStyle) {
  if (localStyle?.tooltipMode && TOOLTIP_MODES.includes(localStyle.tooltipMode)) {
    return localStyle.tooltipMode;
  }
  const hoverContent = localStyle?.interaction?.hoverContent;
  return Array.isArray(hoverContent) && hoverContent.length > 0
    ? "hover+click"
    : "click-only";
}

export function loadTooltipMode() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return normalizeTooltipMode(window.localStorage.getItem(TOOLTIP_MODE_STORAGE_KEY));
    }
  } catch {
    // ignore storage errors
  }
  return "hover+click";
}

export function saveTooltipMode(mode) {
  const norm = normalizeTooltipMode(mode);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(TOOLTIP_MODE_STORAGE_KEY, norm);
    }
  } catch {
    // ignore storage errors
  }
  return norm;
}
