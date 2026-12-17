import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import { zoomAnchorProps } from '../../lib/zoomAnchor.js';

/**
 * ChartsMenu — the per-extension "scenario charts" picker that pops
 * out of the sidebar's Charts button. Anchored to the button via
 * ``chartsMenu.anchorEl``; closing dispatches ``onClose``.
 *
 * Specs without a project/scenario (legacy/global) always show;
 * project/scenario-scoped specs filter to the active context.
 */
export default function ChartsMenu({
  chartsMenu,                 // { extName?, extNames?, anchorEl } | null
  onClose,
  scenarioChartSpecs,         // { [extName]: ChartSpec[] }
  scenarioState,              // { project, scenario }
  onOpenScenarioChart,        // (extName, spec) => void
}) {
  const targetExts = chartsMenu
    ? (Array.isArray(chartsMenu.extNames) ? chartsMenu.extNames : (chartsMenu.extName ? [chartsMenu.extName] : []))
    : [];
  const entries = [];
  const seen = new Set();
  for (const extName of targetExts) {
    for (const spec of scenarioChartSpecs[extName] ?? []) {
      if (
        (!spec.project || spec.project === scenarioState.project)
        && (!spec.scenario || spec.scenario === scenarioState.scenario)
        && !seen.has(spec.name)
      ) {
        seen.add(spec.name);
        entries.push({ extName, spec });
      }
    }
  }

  return (
    <Menu
      anchorEl={chartsMenu?.anchorEl ?? null}
      open={!!chartsMenu}
      onClose={onClose}
      anchorOrigin={{ vertical: 'center', horizontal: 'right' }}
      transformOrigin={{ vertical: 'center', horizontal: 'left' }}
      {...zoomAnchorProps(chartsMenu?.anchorEl, { vertical: 'center', horizontal: 'right' })}
    >
      {entries.map(({ extName, spec }) => (
        <MenuItem
          key={`${extName}:${spec.name}`}
          onClick={() => onOpenScenarioChart(extName, spec)}
        >
          {spec.display_name || spec.name}
        </MenuItem>
      ))}
    </Menu>
  );
}
