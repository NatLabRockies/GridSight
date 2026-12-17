/**
 * Dedicated Compare & Bulk Scenario API client module.
 * Centralizes all `/api/compare/*` and `/api/bulk/scenarios` calls so
 * Compare components and hooks never invoke raw `apiFetch` paths directly.
 */

import { apiFetch } from "../apiFetch.js";

export function listBulkScenarios({ signal } = {}) {
  return apiFetch("/api/bulk/scenarios", { name: "listBulkScenarios", signal });
}

export function fetchStressWindows(project, scenario, { signal } = {}) {
  return apiFetch(
    `/api/compare/windows/${encodeURIComponent(project)}/${encodeURIComponent(scenario)}`,
    { name: "detectStressWindows", signal },
  );
}

export function fetchCompareDelta(body, { name = "compareDelta", signal } = {}) {
  return apiFetch("/api/compare/delta", {
    method: "POST",
    name,
    signal,
    body,
  });
}

export function fetchCompareScorecard(body, { signal } = {}) {
  return apiFetch("/api/compare/scorecard", {
    method: "POST",
    name: "compareScorecard",
    signal,
    body,
  });
}

export function fetchCompareEntitySeries(body, { signal } = {}) {
  return apiFetch("/api/compare/entity-series", {
    method: "POST",
    name: "compareEntitySeries",
    signal,
    body,
  });
}
