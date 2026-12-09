/**
 * Domain-agnostic chart option merging for GridSight.
 *
 * Merges extension-declared default chart options / theme (such as
 * `series_colors` and `series_styles`) beneath per-chart or per-widget
 * overrides without clobbering sibling keys in nested dictionaries.
 */
export function mergeChartOptions(baseOptions, overrideOptions) {
  const base = baseOptions && typeof baseOptions === 'object' ? baseOptions : {};
  const over = overrideOptions && typeof overrideOptions === 'object' ? overrideOptions : {};
  const merged = { ...base, ...over };

  for (const nestedKey of ['series_colors', 'series_styles']) {
    const bMap = base[nestedKey];
    const oMap = over[nestedKey];
    if ((bMap && typeof bMap === 'object') || (oMap && typeof oMap === 'object')) {
      merged[nestedKey] = {
        ...(bMap && typeof bMap === 'object' ? bMap : {}),
        ...(oMap && typeof oMap === 'object' ? oMap : {}),
      };
    }
  }

  return merged;
}
