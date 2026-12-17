/**
 * useCompareDeltaEngine — manages spatial delta & period-summary fetching for
 * Compare panes with:
 *   - Reference-stable `baseFc` geometry caching (fetched once per pair+layer)
 *   - 240-entry LRU values-only frame cache (0ms replay on loop/scrub)
 *   - 2-step look-ahead prefetching during playback
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchCompareDelta } from "../lib/api/compare.js";
import { computeGeoBounds } from "../lib/compareStyling.js";

export function layerKeyFor(slotId, layerKind, metric) {
  return `${slotId}::${layerKind}::${metric}`;
}

export function useCompareDeltaEngine({
  activeLayerReqs,
  alignment,
  effectiveAgg,
  effectiveStep,
  playing,
  totalSteps,
  onFirstBounds,
}) {
  const [layerResults, setLayerResults] = useState({});
  const baseGeoRef = useRef(new Map());        // geoKey -> base FeatureCollection
  const frameCacheRef = useRef(new Map());     // frameKey -> valuesResp (240-frame LRU)
  const prefetchInflightRef = useRef(new Set());
  const didAutoFitRef = useRef(false);

  const fetchSignature = JSON.stringify({
    activeLayerReqs,
    alignment,
    effectiveAgg,
    effectiveStep,
  });

  // Main fetch effect (keeps baseFc reference-stable across ticks for GPU transitions)
  useEffect(() => {
    if (!activeLayerReqs.length) return;
    const controller = new AbortController();

    for (const req of activeLayerReqs) {
      const geoKey = `${req.baseline.project}:${req.baseline.scenario}::${req.target.project}:${req.target.scenario}::${req.layerKind}`;
      const baseFc = baseGeoRef.current.get(geoKey) || null;
      const frameKey = `${req.baseline.slot_id}:${req.baseline.window_preset}::${req.target.slot_id}:${req.target.window_preset}::${req.layerKind}::${req.metric}::${alignment}::${effectiveAgg}::${effectiveStep}`;

      const cachedValues = baseFc ? frameCacheRef.current.get(frameKey) : null;
      if (cachedValues) {
        setLayerResults((prev) => ({
          ...prev,
          [req.key]: {
            baseFc,
            valuesMap: cachedValues.values || null,
            summary: cachedValues.summary || baseFc.summary || null,
            version: (prev[req.key]?.version || 0) + 1,
            loading: false,
            error: null,
          },
        }));
        continue;
      }

      setLayerResults((prev) => ({
        ...prev,
        [req.key]: { ...(prev[req.key] || {}), loading: true, error: null },
      }));

      const includeGeometry = !baseFc;
      fetchCompareDelta(
        {
          baseline: req.baseline,
          target: req.target,
          layer_kind: req.layerKind,
          metric: req.metric,
          alignment,
          agg_mode: effectiveAgg,
          step_index: effectiveStep,
          include_geometry: includeGeometry,
        },
        {
          name: req.layerKind === "transmission" ? "compareDeltaTx" : "compareDeltaGen",
          signal: controller.signal,
        },
      )
        .then((resp) => {
          if (controller.signal.aborted) return;
          if (resp?.values_only && baseFc) {
            if (frameCacheRef.current.size >= 240) {
              const firstKey = frameCacheRef.current.keys().next().value;
              frameCacheRef.current.delete(firstKey);
            }
            frameCacheRef.current.set(frameKey, resp);
            setLayerResults((prev) => ({
              ...prev,
              [req.key]: {
                baseFc,
                valuesMap: resp.values || null,
                summary: resp.summary || baseFc.summary || null,
                version: (prev[req.key]?.version || 0) + 1,
                loading: false,
                error: null,
              },
            }));
          } else {
            baseGeoRef.current.set(geoKey, resp);
            setLayerResults((prev) => ({
              ...prev,
              [req.key]: {
                baseFc: resp,
                valuesMap: null,
                summary: resp?.summary || null,
                version: (prev[req.key]?.version || 0) + 1,
                loading: false,
                error: null,
              },
            }));

            if (!didAutoFitRef.current && resp?.features?.length) {
              const b = computeGeoBounds(resp);
              if (b) {
                didAutoFitRef.current = true;
                onFirstBounds?.(b);
              }
            }
          }
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setLayerResults((prev) => ({
            ...prev,
            [req.key]: {
              ...(prev[req.key] || {}),
              loading: false,
              error: err?.message || "Delta fetch failed",
            },
          }));
        });
    }

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchSignature]);

  const anyLayerLoading = activeLayerReqs.some((r) => layerResults[r.key]?.loading);

  // Look-ahead prefetch next 2 frames during playback
  useEffect(() => {
    if (!playing || alignment === "summary" || totalSteps <= 1 || !activeLayerReqs.length || anyLayerLoading) {
      return;
    }
    for (const offset of [1, 2]) {
      const nextStep = (effectiveStep + offset) % totalSteps;
      for (const req of activeLayerReqs) {
        const geoKey = `${req.baseline.project}:${req.baseline.scenario}::${req.target.project}:${req.target.scenario}::${req.layerKind}`;
        if (!baseGeoRef.current.has(geoKey)) continue;
        const frameKey = `${req.baseline.slot_id}:${req.baseline.window_preset}::${req.target.slot_id}:${req.target.window_preset}::${req.layerKind}::${req.metric}::${alignment}::${effectiveAgg}::${nextStep}`;
        if (frameCacheRef.current.has(frameKey) || prefetchInflightRef.current.has(frameKey)) {
          continue;
        }
        prefetchInflightRef.current.add(frameKey);
        fetchCompareDelta(
          {
            baseline: req.baseline,
            target: req.target,
            layer_kind: req.layerKind,
            metric: req.metric,
            alignment,
            agg_mode: effectiveAgg,
            step_index: nextStep,
            include_geometry: false,
          },
          { name: "compareDeltaPrefetch" },
        )
          .then((resp) => {
            if (resp?.values_only) {
              if (frameCacheRef.current.size >= 240) {
                const firstKey = frameCacheRef.current.keys().next().value;
                frameCacheRef.current.delete(firstKey);
              }
              frameCacheRef.current.set(frameKey, resp);
            }
          })
          .catch(() => {
            /* best-effort prefetch */
          })
          .finally(() => {
            prefetchInflightRef.current.delete(frameKey);
          });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, alignment, totalSteps, effectiveStep, anyLayerLoading, fetchSignature]);

  const getPaneData = useCallback(
    (slotId, gMetric, tMetric, wantGen, wantTx) => {
      const gEntry = wantGen ? layerResults[layerKeyFor(slotId, "generators", gMetric)] : null;
      const tEntry = wantTx ? layerResults[layerKeyFor(slotId, "transmission", tMetric)] : null;
      const genFc = gEntry?.baseFc || null;
      const txFc = tEntry?.baseFc || null;
      const isLoading = Boolean((wantGen && gEntry?.loading) || (wantTx && tEntry?.loading));
      const hasData = Boolean(genFc || txFc);
      return {
        genFc,
        genValues: gEntry?.valuesMap || null,
        genVersion: gEntry?.version || 0,
        genSummary: gEntry?.summary || genFc?.summary || null,
        txFc,
        txValues: tEntry?.valuesMap || null,
        txVersion: tEntry?.version || 0,
        txSummary: tEntry?.summary || txFc?.summary || null,
        loading: isLoading && !hasData,
        fetching: isLoading,
      };
    },
    [layerResults],
  );

  return {
    layerResults,
    anyLayerLoading,
    getPaneData,
    didAutoFitRef,
  };
}
