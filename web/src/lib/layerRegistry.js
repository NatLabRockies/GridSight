/**
 * Frontend Layer-Type Descriptor Registry.
 *
 * Isolates domain/layer-type-specific rendering rules (draw order rank, tile
 * style adaptation, live entity snapshot extraction, visibility gating) behind
 * a uniform descriptor contract so core orchestration modules
 * (`ScenarioRenderPipeline`, `CompareWorkspace`, `CompareMapPane`) remain
 * layer-type agnostic.
 */

const _registry = new Map();

const DEFAULT_DESCRIPTOR = {
  type: "default",
  layerKind: "generic",
  drawRank: 1,
  isVisible: () => true,
  hasScaleOverride: () => false,
  metricKey: () => "default",
  adaptTileStyle: (baseStyle) => baseStyle,
  getLiveSnapshot: (baseProps, buffersByRole) => {
    const eid = String(baseProps?.entity_id ?? baseProps?.name ?? "");
    const primaryBuf = buffersByRole?.get?.("primary") || null;
    const primaryVal = primaryBuf?.currentValues?.has(eid)
      ? Number(primaryBuf.currentValues.get(eid))
      : null;
    return {
      ...baseProps,
      entity_id: eid,
      val_primary: primaryVal,
      _nativePipeline: true,
    };
  },
};

export function registerLayerType(typeName, descriptor) {
  if (!typeName) return;
  _registry.set(String(typeName), {
    ...DEFAULT_DESCRIPTOR,
    ...descriptor,
    type: String(typeName),
  });
}

export function getLayerDescriptor(typeName) {
  return _registry.get(String(typeName || "")) || DEFAULT_DESCRIPTOR;
}

export function listRegisteredLayerTypes() {
  return Array.from(_registry.keys());
}

/**
 * Resolve a generic layerKind ("generators" | "transmission") back to its
 * registered deck_layer_type name, or null.
 */
export function layerTypeForKind(layerKind) {
  for (const desc of _registry.values()) {
    if (desc.layerKind === layerKind) return desc.type;
  }
  return null;
}

// ── Built-in Layer-Type Descriptors ──────────────────────────────────────────

registerLayerType("TransmissionLayer", {
  layerKind: "transmission",
  drawRank: 0,
  isVisible: ({ showTransmission = true } = {}) => Boolean(showTransmission),
  hasScaleOverride: ({ txWidthMult } = {}) =>
    txWidthMult != null && Math.abs(Number(txWidthMult) - 1) > 1e-3,
  metricKey: () => "default",
  adaptTileStyle: (baseStyle, { txWidthMult } = {}) => {
    const wMult = Number(txWidthMult);
    if (!Number.isFinite(wMult) || wMult <= 0 || Math.abs(wMult - 1) <= 1e-3) {
      return baseStyle;
    }
    const rawBase = Number(baseStyle.lineWidthScale ?? 1);
    const effBase = rawBase > 0 && rawBase < 0.25 && wMult > 1 ? 0.45 : rawBase || 1;
    const baseMin = Number(baseStyle.lineWidthMinPixels ?? 1);
    const baseMax = Number(baseStyle.lineWidthMaxPixels ?? 14);
    return {
      ...baseStyle,
      lineWidthScale: effBase * wMult,
      lineWidthMinPixels: Math.max(0.5, baseMin * Math.min(wMult, 2.5)),
      lineWidthMaxPixels: Math.max(baseMax, Math.round(baseMax * wMult)),
    };
  },
  getLiveSnapshot: (baseProps, buffersByRole) => {
    const eid = String(baseProps?.entity_id ?? baseProps?.name ?? "");
    const primaryBuf = buffersByRole?.get?.("primary") || null;
    const primaryVal = primaryBuf?.currentValues?.has(eid)
      ? Number(primaryBuf.currentValues.get(eid))
      : null;
    const rating = Number(baseProps?.rating_mw ?? baseProps?.capacity ?? 0);
    const loadingPct =
      primaryVal != null && rating > 0 ? (Math.abs(primaryVal) / rating) * 100 : null;
    return {
      ...baseProps,
      entity_id: eid,
      flow_mw: primaryVal,
      loading_pct: loadingPct,
      val_primary: loadingPct != null ? loadingPct : primaryVal,
      unit: loadingPct != null ? "%" : "MW",
      _nativePipeline: true,
    };
  },
});

registerLayerType("GeneratorLayer", {
  layerKind: "generators",
  drawRank: 2,
  isVisible: ({ showGenerators = true } = {}) => Boolean(showGenerators),
  hasScaleOverride: ({ genRadiusMult } = {}) =>
    genRadiusMult != null && Math.abs(Number(genRadiusMult) - 1) > 1e-3,
  metricKey: ({ genMetric } = {}) =>
    genMetric && genMetric !== "generation" ? String(genMetric) : "default",
  adaptTileStyle: (baseStyle, { genMetric, genRadiusMult } = {}) => {
    let style = baseStyle;
    if (genMetric === "curtailment") {
      style = { ...style, curtailmentVisible: true };
    } else if (genMetric === "availability") {
      style = {
        ...style,
        generationVisible: false,
        capacityVisible: true,
        curtailmentVisible: false,
      };
    }
    const rMult = Number(genRadiusMult);
    if (Number.isFinite(rMult) && rMult > 0 && Math.abs(rMult - 1) > 1e-3) {
      const baseR = Number(style.radiusScale ?? 1);
      const baseMax = Number(style.radiusMaxPixels ?? 100);
      style = {
        ...style,
        radiusScale: baseR * rMult,
        radiusMaxPixels: Math.max(baseMax, Math.round(baseMax * rMult)),
      };
    }
    return style;
  },
  getLiveSnapshot: (baseProps, buffersByRole) => {
    const eid = String(baseProps?.entity_id ?? baseProps?.name ?? "");
    const primaryBuf = buffersByRole?.get?.("primary") || null;
    const availBuf = buffersByRole?.get?.("availability") || null;
    const primaryVal = primaryBuf?.currentValues?.has(eid)
      ? Number(primaryBuf.currentValues.get(eid))
      : null;
    const availVal = availBuf?.currentValues?.has(eid)
      ? Number(availBuf.currentValues.get(eid))
      : null;
    const capStatic = Number(baseProps?.capacity_mw ?? baseProps?.nameplate_mw ?? 0);
    const effectiveVal = primaryVal != null ? primaryVal : availVal != null ? availVal : capStatic;
    return {
      ...baseProps,
      entity_id: eid,
      generation_mw: primaryVal,
      availability_mw: availVal,
      val_primary: effectiveVal,
      unit: "MW",
      _nativePipeline: true,
    };
  },
});
