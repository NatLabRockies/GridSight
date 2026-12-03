/**
 * Unified Scenario Render Pipeline — single-source-of-truth animation &
 * rendering engine wrapping GridSight's native single-scenario stack:
 *
 *   fetchScenarioLayers -> fetchGeometryData -> TimeseriesBuffer (Arrow IPC)
 *     -> LayerWorkerCache (Web Worker precompute)
 *     -> createGenericLayer (GpuGeneratorLayer / GpuTransmissionLayer WebGL2
 *        rgba32float styles texture + shader-side cross-step easing)
 *
 * Multiple map tiles (e.g. Compare overview + city insets, N-way grid,
 * Curtain Swipe Raw panes, Pop-Out tabs) simply spawn or share instances of
 * ScenarioRenderPipeline instead of maintaining separate animation loops or
 * per-hour HTTP polling paths.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { fetchGeometryData, fetchScenarioLayers } from "./loaders.js";
import { TimeseriesBuffer } from "./TimeseriesBuffer.js";
import { createGenericLayer } from "./layer_generators.js";
import { release as releaseWorkerCache } from "./workers/LayerWorkerCache.js";
import { computeGeoBounds } from "./compareStyling.js";

// Module-level caches for immutable scenario metadata & static GeoJSON so
// multiple tiles/windows viewing the same scenario download them once.
const LAYER_CONFIG_CACHE = new Map(); // `${project}::${scenario}` -> Promise<LayerConfig[]>
const GEO_CACHE = new Map();          // geoId -> Promise<GeoJSON>

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function getCachedScenarioLayers(project, scenario) {
  const key = `${project}::${scenario}`;
  let p = LAYER_CONFIG_CACHE.get(key);
  if (!p) {
    p = fetchScenarioLayers(project, scenario).catch((err) => {
      LAYER_CONFIG_CACHE.delete(key);
      throw err;
    });
    LAYER_CONFIG_CACHE.set(key, p);
  }
  return p;
}

function getCachedGeometry(geoId) {
  let p = GEO_CACHE.get(geoId);
  if (!p) {
    p = fetchGeometryData(geoId).catch((err) => {
      GEO_CACHE.delete(geoId);
      throw err;
    });
    GEO_CACHE.set(geoId, p);
  }
  return p;
}

/**
 * Parse an ISO-ish timestamp string ("YYYY-MM-DD[T ]HH:MM:SS...") into
 * `{ dateStr, secOfDay }`, or null if unparseable.
 */
function parseIsoDateAndSec(isoStr) {
  if (!isoStr || typeof isoStr !== "string" || isoStr.length < 10) return null;
  const dateStr = isoStr.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  let hh = 0;
  let mm = 0;
  let ss = 0;
  const timeMatch = isoStr.slice(10).match(/[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (timeMatch) {
    hh = Number(timeMatch[1]) || 0;
    mm = Number(timeMatch[2]) || 0;
    ss = Number(timeMatch[3]) || 0;
  }
  return { dateStr, secOfDay: hh * 3600 + mm * 60 + ss };
}

function isoToBufferIndex(buf, isoStr) {
  const parsed = parseIsoDateAndSec(isoStr);
  if (!parsed || !buf?.dates?.length) return null;
  const { dateStr, secOfDay } = parsed;
  const res = Number(buf.resolutionSeconds) > 0 ? Number(buf.resolutionSeconds) : 3600;
  const rowInDay = Math.floor(secOfDay / res);

  if (dateStr in (buf.dateOffsets || {})) {
    const dayCount = buf.rowCounts?.[dateStr] || 24;
    return clamp(
      buf.dateOffsets[dateStr] + Math.min(rowInDay, Math.max(0, dayCount - 1)),
      0,
      buf.totalRows - 1,
    );
  }

  // Fallback for cross-year alignment (e.g. day_of_year aligning 2012 vs 2019):
  // match MM-DD against this scenario's calendar dates.
  const md = dateStr.slice(5, 10);
  const matchedDate = buf.dates.find((d) => typeof d === "string" && d.slice(5, 10) === md);
  if (matchedDate && matchedDate in (buf.dateOffsets || {})) {
    const dayCount = buf.rowCounts?.[matchedDate] || 24;
    return clamp(
      buf.dateOffsets[matchedDate] + Math.min(rowInDay, Math.max(0, dayCount - 1)),
      0,
      buf.totalRows - 1,
    );
  }
  return null;
}

/**
 * Resolve a Compare step index + optional ISO target / window start into an
 * exact global row index in a `TimeseriesBuffer`.
 */
export function resolveBufferRowIndex(buf, stepIndex, { targetIsoTs = null, windowStartTs = null } = {}) {
  if (!buf || !buf.totalRows || !buf.dates?.length) return 0;
  const step = Math.max(0, Number(stepIndex) || 0);

  if (targetIsoTs) {
    const exact = isoToBufferIndex(buf, targetIsoTs);
    if (exact != null) return exact;
  }

  if (windowStartTs) {
    const base = isoToBufferIndex(buf, windowStartTs);
    if (base != null) {
      return clamp(base + step, 0, buf.totalRows - 1);
    }
  }

  return clamp(step, 0, buf.totalRows - 1);
}

/**
 * Stable key identifying a unique scenario-window pipeline instance.
 * Multiple tiles looking at the same scenario+window share one instance (one
 * Arrow IPC TimeseriesBuffer + one Web Worker precompute), while separate
 * windows of the same scenario get independent instances so their playheads
 * never collide.
 */
export function buildPipelineInstanceKey(slot) {
  if (!slot?.project || !slot?.scenario) return null;
  return [
    "cmp",
    slot.project,
    slot.scenario,
    slot.window_preset || "full",
    slot.start_ts || "",
    slot.end_ts || "",
  ].join("::");
}

function resolveLayerLocalStyle(layer) {
  const { default_visible: _dv, ...ds } = layer.default_style || {};
  return {
    ...ds,
    ...(layer.default_painting?.style || {}),
  };
}

function adaptStyleForTile(layerConfig, baseStyle, { genMetric, genRadiusMult, txWidthMult, layerStyles } = {}) {
  const layerType = layerConfig?.deck_layer_type;
  // Merge saved single-scenario style overrides (captured from the main Map
  // Editor or a saved Perspective) matched by layer id or deck_layer_type.
  const customOverride =
    (layerStyles && (layerStyles[String(layerConfig?.id)] || layerStyles[layerType])) || null;
  let style = customOverride ? { ...baseStyle, ...customOverride } : baseStyle;

  if (layerType === "GeneratorLayer") {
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
  } else if (layerType === "TransmissionLayer") {
    const wMult = Number(txWidthMult);
    if (Number.isFinite(wMult) && wMult > 0 && Math.abs(wMult - 1) > 1e-3) {
      const rawBase = Number(style.lineWidthScale ?? 1);
      // Bulk datasets sometimes ship a tiny default lineWidthScale (e.g. 0.012)
      // that pins lines to lineWidthMinPixels (1px); use a sensible floor when
      // the user explicitly scales line width up so the slider visibly responds.
      const effBase = rawBase > 0 && rawBase < 0.25 && wMult > 1 ? 0.45 : rawBase || 1;
      const baseMin = Number(style.lineWidthMinPixels ?? 1);
      const baseMax = Number(style.lineWidthMaxPixels ?? 14);
      style = {
        ...style,
        lineWidthScale: effBase * wMult,
        lineWidthMinPixels: Math.max(0.5, baseMin * Math.min(wMult, 2.5)),
        lineWidthMaxPixels: Math.max(baseMax, Math.round(baseMax * wMult)),
      };
    }
  }
  return style;
}

/**
 * One self-contained single-scenario rendering & animation pipeline instance.
 */
export class ScenarioRenderPipeline {
  constructor({
    instanceKey,
    project,
    scenario,
    windowStartTs = null,
    windowEndTs = null,
    onChange = null,
  }) {
    this.instanceKey = instanceKey;
    this.project = project;
    this.scenario = scenario;
    this.windowStartTs = windowStartTs;
    this.windowEndTs = windowEndTs;
    this.onChange = onChange;

    this.disposed = false;
    this.loading = true;
    this.ready = false;
    this.error = null;

    this.layerConfigs = [];
    this._scopedConfigs = new Map(); // `${layer.id}::${metricSuffix}` -> scoped config
    this._workerLayerIds = new Set(); // exact `generic-${id}` keys to release on dispose
    this.localStyles = new Map();    // layer.id -> localStyle
    this.geoByLayer = new Map();     // layer.id -> GeoJSON
    this.buffersByLayer = new Map(); // layer.id -> Map<role, TimeseriesBuffer>
    this.allBuffers = [];            // unique TimeseriesBuffer instances owned by this pipeline
    this._bufferByDsId = new Map();  // datasetId -> TimeseriesBuffer
    this._pendingLoads = new Set();  // `${dsId}:${rowIdx}`

    this.bounds = null;
    this.tsVersion = 0;
    this.totalSteps = 0;
    this.hasTimeseries = false;
    this.currentTimestampLabel = null;
    this._lastStepArgs = { stepIndex: 0, targetIsoTs: null, windowStartTs };
    this._rafScheduled = false;

    this._handleWorkerUpdate = () => {
      if (this.disposed) return;
      this.tsVersion += 1;
      this._scheduleNotify();
    };
  }

  _scheduleNotify() {
    if (this.disposed || this._rafScheduled) return;
    this._rafScheduled = true;
    const flush = () => {
      this._rafScheduled = false;
      if (!this.disposed) this.onChange?.(this);
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(flush);
    } else {
      setTimeout(flush, 0);
    }
  }

  setWindow(startTs, endTs) {
    const changed = startTs !== this.windowStartTs || endTs !== this.windowEndTs;
    this.windowStartTs = startTs || null;
    this.windowEndTs = endTs || null;
    if (changed && this.allBuffers.length) {
      this._recomputeTotalSteps();
      this.seekToStep(this._lastStepArgs.stepIndex, {
        targetIsoTs: this._lastStepArgs.targetIsoTs,
        windowStartTs: this.windowStartTs,
      });
    }
  }

  _recomputeTotalSteps() {
    const primary = this.allBuffers[0];
    if (!primary || !primary.totalRows) {
      this.totalSteps = 0;
      return;
    }
    if (this.windowStartTs && this.windowEndTs) {
      const lo = isoToBufferIndex(primary, this.windowStartTs);
      const hi = isoToBufferIndex(primary, this.windowEndTs);
      if (lo != null && hi != null && hi >= lo) {
        this.totalSteps = hi - lo + 1;
        return;
      }
    }
    this.totalSteps = primary.totalRows;
  }

  async load() {
    if (this.disposed) return;
    this.loading = true;
    this.error = null;
    try {
      const layers = await getCachedScenarioLayers(this.project, this.scenario);
      if (this.disposed) return;
      this.layerConfigs = Array.isArray(layers) ? layers : [];
      for (const layer of this.layerConfigs) {
        this.localStyles.set(layer.id, resolveLayerLocalStyle(layer));
      }

      // Kick off geometry + TimeseriesBuffer init concurrently across all layers
      const tasks = [];
      for (const layer of this.layerConfigs) {
        if (layer.geometry?.id && !layer.geometry?.is_spatial) {
          tasks.push(
            getCachedGeometry(layer.geometry.id)
              .then((geo) => {
                if (this.disposed || !geo) return;
                this.geoByLayer.set(layer.id, geo);
                if (!this.bounds) {
                  const b = computeGeoBounds(geo);
                  if (b) this.bounds = b;
                }
                this.ready = true;
                this._scheduleNotify();
              })
              .catch((err) => {
                console.warn(`[ScenarioRenderPipeline] geo load failed for ${layer.id}:`, err);
              }),
          );
        }

        for (const ld of layer.layer_datasets || []) {
          const ds = ld?.dataset;
          if (!ds?.timestamp_col) continue;
          const role = ld.role || "primary";
          if (!this.buffersByLayer.has(layer.id)) {
            this.buffersByLayer.set(layer.id, new Map());
          }
          let buf = this._bufferByDsId.get(ds.id);
          if (!buf) {
            buf = new TimeseriesBuffer(ds.id, ds.timestamp_col);
            this._bufferByDsId.set(ds.id, buf);
            this.allBuffers.push(buf);
            this.hasTimeseries = true;
            tasks.push(
              buf
                .init()
                .then((b) => {
                  if (this.disposed) return;
                  this._recomputeTotalSteps();
                  const rowIdx = resolveBufferRowIndex(b, this._lastStepArgs.stepIndex, {
                    targetIsoTs: this._lastStepArgs.targetIsoTs,
                    windowStartTs: this._lastStepArgs.windowStartTs || this.windowStartTs,
                  });
                  const hit = b.getDataAtIndex(rowIdx);
                  if (!hit) {
                    b.ensurePartitionLoaded(rowIdx).then(() => {
                      if (this.disposed) return;
                      b.getDataAtIndex(rowIdx);
                      this.currentTimestampLabel = b.getTimestampAtIndex(rowIdx) || this.currentTimestampLabel;
                      this.tsVersion += 1;
                      this._scheduleNotify();
                    });
                  } else {
                    this.currentTimestampLabel = b.getTimestampAtIndex(rowIdx) || this.currentTimestampLabel;
                  }
                  this.tsVersion += 1;
                  this._scheduleNotify();
                })
                .catch((err) => {
                  console.warn(`[ScenarioRenderPipeline] TimeseriesBuffer init failed for ds ${ds.id}:`, err);
                }),
            );
          }
          this.buffersByLayer.get(layer.id).set(role, buf);
        }
      }

      await Promise.allSettled(tasks);
      if (!this.disposed) {
        this.loading = false;
        this.ready = this.geoByLayer.size > 0;
        this._scheduleNotify();
      }
    } catch (err) {
      if (!this.disposed) {
        this.loading = false;
        this.error = err?.message || "Failed to load scenario render pipeline";
        this._scheduleNotify();
      }
    }
  }

  /**
   * Advance all TimeseriesBuffers owned by this pipeline to the given step
   * (zero HTTP per-step when inside the 7-day Arrow partition buffer).
   * Returns true if every buffer's partition is immediately in memory.
   */
  seekToStep(stepIndex, { targetIsoTs = null, windowStartTs = null } = {}) {
    if (this.disposed) return true;
    const effWinStart = windowStartTs || this.windowStartTs;
    this._lastStepArgs = { stepIndex, targetIsoTs, windowStartTs: effWinStart };
    if (!this.allBuffers.length) return true;

    let allReady = true;
    let firstTsLabel = null;

    for (const buf of this.allBuffers) {
      if (!buf.totalRows) continue;
      const rowIdx = resolveBufferRowIndex(buf, stepIndex, {
        targetIsoTs,
        windowStartTs: effWinStart,
      });
      const hit = buf.getDataAtIndex(rowIdx);
      if (hit) {
        if (!firstTsLabel) {
          firstTsLabel = buf.getTimestampAtIndex(rowIdx) || null;
        }
      } else {
        allReady = false;
        const loadKey = `${buf.datasetId}:${rowIdx}`;
        if (!this._pendingLoads.has(loadKey)) {
          this._pendingLoads.add(loadKey);
          buf
            .ensurePartitionLoaded(rowIdx)
            .then(() => {
              this._pendingLoads.delete(loadKey);
              if (this.disposed) return;
              // Re-apply latest requested step in case playhead moved while loading
              const latestRow = resolveBufferRowIndex(buf, this._lastStepArgs.stepIndex, {
                targetIsoTs: this._lastStepArgs.targetIsoTs,
                windowStartTs: this._lastStepArgs.windowStartTs || this.windowStartTs,
              });
              buf.getDataAtIndex(latestRow);
              this.currentTimestampLabel = buf.getTimestampAtIndex(latestRow) || this.currentTimestampLabel;
              this.tsVersion += 1;
              this._scheduleNotify();
            })
            .catch(() => {
              this._pendingLoads.delete(loadKey);
            });
        }
      }
    }

    if (firstTsLabel) {
      this.currentTimestampLabel = firstTsLabel;
    }
    this.tsVersion += 1;
    this._scheduleNotify();
    return allReady;
  }

  /**
   * Read live point-in-time values for an entity from the active Arrow
   * TimeseriesBuffers so hover tooltips and chart drilldowns reflect exact
   * current values even when rendering on the Phase 3 GPU texture path.
   */
  getEntityLiveSnapshot(layerKind, baseProps) {
    if (!baseProps) return null;
    const eid = String(baseProps.entity_id ?? baseProps.name ?? "");
    const targetType = layerKind === "transmission" ? "TransmissionLayer" : "GeneratorLayer";
    const layer = this.layerConfigs.find((l) => l.deck_layer_type === targetType);
    const roleMap = layer ? this.buffersByLayer.get(layer.id) : null;
    const primaryBuf = roleMap?.get("primary") || null;
    const availBuf = roleMap?.get("availability") || null;

    const primaryVal = primaryBuf?.currentValues?.has(eid)
      ? Number(primaryBuf.currentValues.get(eid))
      : null;
    const availVal = availBuf?.currentValues?.has(eid)
      ? Number(availBuf.currentValues.get(eid))
      : null;

    if (layerKind === "transmission") {
      const rating = Number(baseProps.rating_mw ?? baseProps.capacity ?? 0);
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
    }

    const capStatic = Number(baseProps.capacity_mw ?? baseProps.nameplate_mw ?? 0);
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
  }

  /**
   * Build deck.gl layers through GridSight's exact `createGenericLayer`
   * (Web Worker precompute + WebGL2 rgba32float GPU Styles Texture).
   */
  buildDeckLayers({
    tileId = null,
    showGenerators = true,
    showTransmission = true,
    genMetric = "generation",
    genRadiusMult = 1,
    txWidthMult = 1,
    layerStyles = null,
    transitionDuration = 0,
    isAnimating = false,
    useWorkerPrecompute = true,
    useGpuTimeseries = true,
    onHover = null,
    onClick = null,
  } = {}) {
    if (!this.layerConfigs.length) return [];

    // Draw order: transmission/lines beneath generators/points
    const ordered = [...this.layerConfigs].sort((a, b) => {
      const rank = (t) => (t === "TransmissionLayer" ? 0 : t === "GeneratorLayer" ? 2 : 1);
      return rank(a.deck_layer_type) - rank(b.deck_layer_type);
    });

    const out = [];
    for (const lc of ordered) {
      if (lc.deck_layer_type === "TransmissionLayer" && !showTransmission) continue;
      if (lc.deck_layer_type === "GeneratorLayer" && !showGenerators) continue;

      const geoData = this.geoByLayer.get(lc.id);
      if (!geoData) continue;

      const hasCustomOverride = Boolean(
        layerStyles && (layerStyles[String(lc.id)] || layerStyles[lc.deck_layer_type]),
      );
      const hasScaleOverride =
        (lc.deck_layer_type === "GeneratorLayer" &&
          genRadiusMult != null &&
          Math.abs(Number(genRadiusMult) - 1) > 1e-3) ||
        (lc.deck_layer_type === "TransmissionLayer" &&
          txWidthMult != null &&
          Math.abs(Number(txWidthMult) - 1) > 1e-3);
      const metricKey =
        lc.deck_layer_type === "GeneratorLayer" && genMetric && genMetric !== "generation"
          ? genMetric
          : "default";
      // Tiles with default styling share ONE worker entry; tiles with custom
      // per-tile style/scale overrides isolate by tileId so they never fight
      // over STYLE_CHANGED on a shared worker.
      const customKey =
        (hasCustomOverride || hasScaleOverride) && tileId ? `tile:${tileId}` : metricKey;
      const scopeKey = `${lc.id}::${customKey}`;
      let scopedConfig = this._scopedConfigs.get(scopeKey);
      if (!scopedConfig) {
        const scopedId =
          customKey === "default"
            ? `${this.instanceKey}::${lc.id}`
            : `${this.instanceKey}::${lc.id}::${customKey}`;
        scopedConfig = { ...lc, id: scopedId };
        this._scopedConfigs.set(scopeKey, scopedConfig);
      }
      this._workerLayerIds.add(`generic-${scopedConfig.id}`);
      const baseStyle = this.localStyles.get(lc.id) || {};
      const effectiveStyle = adaptStyleForTile(lc, baseStyle, {
        genMetric,
        genRadiusMult,
        txWidthMult,
        layerStyles,
      });

      const roleMap = this.buffersByLayer.get(lc.id);
      const tsBufs = {};
      if (roleMap) {
        for (const [role, buf] of roleMap.entries()) {
          tsBufs[role] = buf;
        }
      }
      const primaryBuf = tsBufs.primary || null;
      const layerKind = lc.deck_layer_type === "TransmissionLayer" ? "transmission" : "generators";

      const wrappedHover = onHover
        ? (info) => {
            onHover({ ...info, layerKind });
          }
        : null;
      const wrappedClick = onClick
        ? (info) => {
            onClick({ ...info, layerKind });
          }
        : null;

      const deckLayer = createGenericLayer(
        scopedConfig,
        geoData,
        null,
        effectiveStyle,
        primaryBuf,
        this.tsVersion,
        transitionDuration,
        wrappedHover,
        wrappedClick,
        tsBufs,
        isAnimating,
        useWorkerPrecompute,
        this._handleWorkerUpdate,
        useGpuTimeseries,
        0,
      );
      if (deckLayer) out.push(deckLayer);
    }
    return out;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const workerLayerId of this._workerLayerIds) {
      try {
        releaseWorkerCache(workerLayerId);
      } catch {
        /* ignore */
      }
    }
    this._workerLayerIds.clear();
    this.allBuffers = [];
    this.buffersByLayer.clear();
    this._bufferByDsId.clear();
  }
}

/**
 * React hook that manages a live registry of `ScenarioRenderPipeline` instances
 * for all active scenario-window slices in Compare / multi-tile workspaces.
 *
 * @param {Array<{ instanceKey: string, project: string, scenario: string, windowStartTs?: string|null, windowEndTs?: string|null }>} specs
 * @returns {{ pipelines: Map<string, ScenarioRenderPipeline>, pipelineVersion: number }}
 */
export function useScenarioPipelines(specs) {
  const mapRef = useRef(new Map());
  const [pipelineVersion, setPipelineVersion] = useState(0);

  const specSig = useMemo(
    () =>
      JSON.stringify(
        (specs || []).map((s) => [
          s.instanceKey,
          s.project,
          s.scenario,
          s.windowStartTs || "",
          s.windowEndTs || "",
        ]),
      ),
    [specs],
  );

  useEffect(() => {
    const map = mapRef.current;
    const wantedKeys = new Set();

    for (const spec of specs || []) {
      if (!spec?.instanceKey || !spec.project || !spec.scenario) continue;
      wantedKeys.add(spec.instanceKey);
      const existing = map.get(spec.instanceKey);
      if (existing) {
        existing.setWindow(spec.windowStartTs || null, spec.windowEndTs || null);
      } else {
        const p = new ScenarioRenderPipeline({
          instanceKey: spec.instanceKey,
          project: spec.project,
          scenario: spec.scenario,
          windowStartTs: spec.windowStartTs || null,
          windowEndTs: spec.windowEndTs || null,
          onChange: () => setPipelineVersion((v) => v + 1),
        });
        map.set(spec.instanceKey, p);
        p.load();
      }
    }

    // Dispose pipelines no longer referenced by any active slot/tile
    for (const [key, pipeline] of map.entries()) {
      if (!wantedKeys.has(key)) {
        pipeline.dispose();
        map.delete(key);
      }
    }
    setPipelineVersion((v) => v + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [specSig]);

  useEffect(() => {
    const map = mapRef.current;
    return () => {
      for (const pipeline of map.values()) {
        pipeline.dispose();
      }
      map.clear();
    };
  }, []);

  return { pipelines: mapRef.current, pipelineVersion };
}
