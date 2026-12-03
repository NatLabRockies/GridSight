/**
 * Domain categorization helper for GridSight extensions.
 *
 * Groups extensions under domain categories ("Bulk Power Systems",
 * "Distribution Systems", "Contextual Overlays", "Reference & Other")
 * using each extension's manifest `domain`, `contributes_to_domain`, and
 * `scope` metadata — keeping the UI completely domain-agnostic.
 */

const DOMAIN_META = {
  bulk: { label: "Bulk Power Systems", order: 10 },
  distribution: { label: "Distribution Systems", order: 20 },
  overlay: { label: "Contextual Overlays", order: 80 },
  other: { label: "Reference & Other", order: 90 },
};

function formatDomainLabel(key) {
  if (DOMAIN_META[key]) return DOMAIN_META[key].label;
  return String(key)
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function resolveExtensionDomainKey(ext) {
  if (!ext) return "other";
  if (ext.scope === "overlay") return "overlay";
  const raw = ext.contributes_to_domain || ext.domain;
  if (typeof raw === "string" && raw.trim()) {
    return raw.trim().toLowerCase();
  }
  return "other";
}

/**
 * Group an array of extensions into ordered domain buckets:
 * `[{ key, label, extensions }]`.
 */
export function groupExtensionsByDomain(extensions) {
  const buckets = new Map();
  for (const ext of extensions || []) {
    const key = resolveExtensionDomainKey(ext);
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        label: formatDomainLabel(key),
        order: DOMAIN_META[key]?.order ?? 50,
        extensions: [],
      });
    }
    buckets.get(key).extensions.push(ext);
  }
  return Array.from(buckets.values()).sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return a.label.localeCompare(b.label);
  });
}

/**
 * Scope the loaded layer list to the active selection so multi-scenario
 * extensions NEVER stack multiple scenarios' layers on top of each other.
 *
 * Rules:
 * - Contextual overlays (`scope === 'overlay'`) and unscoped/user layers
 *   (`!l.project`) always pass through.
 * - When a project is selected, show ONLY the selected `(project, scenario)`
 *   (falling back to that project's first scenario when `scenario` is empty,
 *   never all scenarios simultaneously).
 * - When no project is selected yet, keep at most the first `(project, scenario)`
 *   per extension so startup never renders duplicate layers.
 */
export function scenarioScopedLayers(
  layers,
  scenarioState,
  activeExtName,
  overlayExtNames = null,
) {
  if (!Array.isArray(layers) || layers.length === 0) return layers;
  const proj = scenarioState?.project || "";
  const scen = scenarioState?.scenario || "";
  const overlays = overlayExtNames instanceof Set ? overlayExtNames : new Set();

  if (proj) {
    const effectiveScen =
      scen || layers.find((l) => l.project === proj && l.scenario)?.scenario || "";
    return layers.filter((l) => {
      const ext = l.source_extension || l.extension_name;
      if (ext && overlays.has(ext)) return true;
      if (!l.project) return true;
      if (l.project !== proj) return false;
      if (!effectiveScen || !l.scenario) return true;
      return l.scenario === effectiveScen;
    });
  }

  const firstComboByExt = new Map();
  return layers.filter((l) => {
    const ext = l.source_extension || l.extension_name;
    if (!ext || overlays.has(ext) || !l.project) return true;
    const combo = `${l.project}::${l.scenario || ""}`;
    if (!firstComboByExt.has(ext)) {
      firstComboByExt.set(ext, combo);
      return true;
    }
    return firstComboByExt.get(ext) === combo;
  });
}
