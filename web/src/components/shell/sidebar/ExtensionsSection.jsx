import React from "react";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import Collapse from "@mui/material/Collapse";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import AddIcon from "@mui/icons-material/Add";
import PlaceIcon from "@mui/icons-material/Place";
import TableViewIcon from "@mui/icons-material/TableView";
import TuneIcon from "@mui/icons-material/Tune";
import CategoryIcon from "@mui/icons-material/Category";
import BarChartIcon from "@mui/icons-material/BarChart";
import AccountTreeIcon from "@mui/icons-material/AccountTree";
import BuildIcon from "@mui/icons-material/Build";
import BuildOutlinedIcon from "@mui/icons-material/BuildOutlined";
import { ExtensionIcon } from "../../primitives/index.jsx";
import ExtensionScenarioPicker from "../../controllers/ExtensionScenarioPicker.jsx";
import { groupExtensionsByDomain } from "../../../lib/extensionDomains.js";

/**
 * Sidebar "Extensions" section — the per-extension icon row plus the
 * expand/collapse drawer of nested actions (project picker, create scenario,
 * add bus geometry, inspect system, input controls, charts).
 *
 * Renders nothing when there are no data_provider extensions.
 *
 * Self-contained: holds no state of its own. All interactions are dispatched
 * back to App.jsx via the provided handlers/state setters.
 */
export default function ExtensionsSection({
  extensions,
  showLabels,
  expandedExt,
  setExpandedExt,
  scenarioState,
  updateScenarioState,
  extDialogs,
  scenarioChartSpecs,
  setChartsMenu,
  onToggleExtension,
  onOpenInputControls,
  onOpenUiPanel,
}) {
  const dataProviders = extensions.filter(ext => ext.capabilities?.includes("data_provider"));
  if (dataProviders.length === 0) return null;
  const domainGroups = groupExtensionsByDomain(dataProviders);

  return (
    <>
      <Divider />
      {domainGroups.map((group, groupIdx) => {
        const isManagedDomain = group.key === "bulk" || group.key === "distribution";
        const enabledExts = group.extensions.filter((e) => e.state !== "disabled");
        const domainProjects = Array.from(
          new Set(enabledExts.flatMap((e) => e.projects ?? []))
        );
        const domainExtNames = enabledExts.map((e) => e.name);
        const activeInDomain = domainProjects.includes(scenarioState.project);
        const domainCharts = domainExtNames.flatMap((name) =>
          (scenarioChartSpecs[name] ?? []).filter(
            (spec) =>
              (!spec.project || spec.project === scenarioState.project) &&
              (!spec.scenario || spec.scenario === scenarioState.scenario)
          )
        );
        const domainPickerExt = {
          name: `domain-${group.key}`,
          projects: domainProjects,
        };

        return (
          <React.Fragment key={group.key}>
            {groupIdx > 0 && <Divider sx={{ my: 0.5, opacity: 0.5 }} />}
            {showLabels && (
              <Typography
                variant="overline"
                color="text.secondary"
                sx={{ px: 2, pt: 1, pb: 0.25, display: "block", lineHeight: 1.4, fontWeight: 700 }}
              >
                {group.label}
              </Typography>
            )}

            {/* Domain-level Project / System / Scenario picker + Default Charts */}
            {showLabels && isManagedDomain && domainProjects.length > 0 && (
              <Box sx={{ px: 2, pb: 0.5 }}>
                <ExtensionScenarioPicker
                  extension={domainPickerExt}
                  scenarioProp={
                    activeInDomain
                      ? scenarioState
                      : { project: domainProjects[0], scenario: "" }
                  }
                  onChange={updateScenarioState}
                  autoSelect={activeInDomain}
                />
                {activeInDomain && domainCharts.length > 0 && (
                  <ListItemButton
                    dense
                    sx={{ px: 1, py: 0.5, borderRadius: 1 }}
                    onClick={(e) =>
                      setChartsMenu({ extNames: domainExtNames, anchorEl: e.currentTarget })
                    }
                  >
                    <ListItemIcon sx={{ minWidth: 32 }}>
                      <BarChartIcon fontSize="small" />
                    </ListItemIcon>
                    <ListItemText
                      primary={`Charts (${domainCharts.length})`}
                      primaryTypographyProps={{ variant: "body2", fontWeight: 500 }}
                    />
                  </ListItemButton>
                )}
              </Box>
            )}

            {showLabels && isManagedDomain && (
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ px: 2, pt: 0.25, display: "block", fontSize: 10.5, letterSpacing: 0.5, textTransform: "uppercase" }}
              >
                Extensions
              </Typography>
            )}

            <List dense={false} sx={{ py: 0.25 }}>
              {group.extensions.map((ext) => (
                <React.Fragment key={ext.name}>
                  <ListItem disablePadding secondaryAction={
                    showLabels ? (
                      <IconButton
                        size="small"
                        onClick={async (e) => {
                          e.stopPropagation();
                          const newState = ext.state === "disabled" ? "enabled" : "disabled";
                          try {
                            await onToggleExtension(ext.name, newState);
                          } catch (err) {
                            console.error("[App] extension toggle error:", err);
                          }
                        }}
                        sx={{ opacity: ext.state === "disabled" ? 0.3 : 0.8 }}
                      >
                        {ext.state === "disabled" ? <BuildOutlinedIcon fontSize="small" /> : <BuildIcon fontSize="small" />}
                      </IconButton>
                    ) : undefined
                  }>
                    <ListItemButton onClick={() => {
                      if (ext.state === "disabled") return;
                      const projects = ext.projects ?? [];
                      const onThisExt = projects.includes(scenarioState.project);
                      if (!onThisExt && projects.length > 0) {
                        updateScenarioState({ project: projects[0], scenario: "" });
                      }
                      setExpandedExt(expandedExt === ext.name ? null : ext.name);
                    }}>
                      <ListItemIcon sx={{ minWidth: showLabels ? 44 : 'auto', opacity: ext.state === "disabled" ? 0.4 : 1 }}>
                        <ExtensionIcon ext={ext} />
                      </ListItemIcon>
                      {showLabels && <ListItemText primary={ext.display_name} sx={{ opacity: ext.state === "disabled" ? 0.4 : 1 }} />}
                    </ListItemButton>
                  </ListItem>
                  {showLabels && (
                    <Collapse in={expandedExt === ext.name} timeout="auto" unmountOnExit>
                      <List disablePadding>
                        {!isManagedDomain && (
                          <ListItem sx={{ pl: 2, pr: 1 }}>
                            <ExtensionScenarioPicker
                              extension={ext}
                              scenarioProp={scenarioState}
                              onChange={updateScenarioState}
                            />
                          </ListItem>
                        )}
                        {ext.capabilities?.includes('file_upload') && (
                          <ListItem disablePadding>
                            <ListItemButton sx={{ pl: 4 }} onClick={() => extDialogs.openCreateScenario(ext)}>
                              <ListItemIcon sx={{ minWidth: 40 }}><AddIcon fontSize="small" /></ListItemIcon>
                              <ListItemText primary="Create Scenario" primaryTypographyProps={{ variant: 'body2' }} />
                            </ListItemButton>
                          </ListItem>
                        )}
                        {ext.name === 'gat' && scenarioState.project && (
                          <ListItem disablePadding>
                            <ListItemButton sx={{ pl: 4 }} onClick={() => extDialogs.openBusGeo(ext)}>
                              <ListItemIcon sx={{ minWidth: 40 }}><PlaceIcon fontSize="small" /></ListItemIcon>
                              <ListItemText primary="Add Bus Geometry" primaryTypographyProps={{ variant: 'body2' }} />
                            </ListItemButton>
                          </ListItem>
                        )}
                        {ext.name === 'gat' && scenarioState.project && scenarioState.scenario && (
                          <ListItem disablePadding>
                            <ListItemButton sx={{ pl: 4 }} onClick={() => extDialogs.openInspectSystem(ext)}>
                              <ListItemIcon sx={{ minWidth: 40 }}><TableViewIcon fontSize="small" /></ListItemIcon>
                              <ListItemText primary="Inspect System" primaryTypographyProps={{ variant: 'body2' }} />
                            </ListItemButton>
                          </ListItem>
                        )}
                        {ext.name === 'gat' && scenarioState.project && scenarioState.scenario && (
                          <ListItem disablePadding>
                            <ListItemButton sx={{ pl: 4 }} onClick={() => extDialogs.openDisplayGroups(ext)}>
                              <ListItemIcon sx={{ minWidth: 40 }}><CategoryIcon fontSize="small" /></ListItemIcon>
                              <ListItemText primary="Display Groups" primaryTypographyProps={{ variant: 'body2' }} />
                            </ListItemButton>
                          </ListItem>
                        )}
                        {ext.capabilities?.includes('input_controls') && (
                          <ListItem disablePadding>
                            <ListItemButton sx={{ pl: 4 }} onClick={(e) => onOpenInputControls(e)}>
                              <ListItemIcon sx={{ minWidth: 40 }}><TuneIcon fontSize="small" /></ListItemIcon>
                              <ListItemText primary="Input Controls" primaryTypographyProps={{ variant: 'body2' }} />
                            </ListItemButton>
                          </ListItem>
                        )}
                        {!isManagedDomain && (scenarioChartSpecs[ext.name]?.length ?? 0) > 0 && (
                          <ListItem disablePadding>
                            <ListItemButton
                              sx={{ pl: 4 }}
                              onClick={(e) => setChartsMenu({ extName: ext.name, anchorEl: e.currentTarget })}
                            >
                              <ListItemIcon sx={{ minWidth: 40 }}><BarChartIcon fontSize="small" /></ListItemIcon>
                              <ListItemText primary="Charts" primaryTypographyProps={{ variant: 'body2' }} />
                            </ListItemButton>
                          </ListItem>
                        )}
                        {(ext.ui_panels ?? []).map((panelSpec) => {
                          if (panelSpec.requires_scenario && !scenarioState.scenario) return null;
                          return (
                            <ListItem key={panelSpec.name} disablePadding>
                              <ListItemButton
                                sx={{ pl: 4 }}
                                onClick={() => onOpenUiPanel?.({ ...panelSpec, extension: ext.name })}
                              >
                                <ListItemIcon sx={{ minWidth: 40 }}><AccountTreeIcon fontSize="small" /></ListItemIcon>
                                <ListItemText
                                  primary={panelSpec.display_name || panelSpec.name}
                                  primaryTypographyProps={{ variant: 'body2' }}
                                />
                              </ListItemButton>
                            </ListItem>
                          );
                        })}
                      </List>
                    </Collapse>
                  )}
                </React.Fragment>
              ))}
            </List>
          </React.Fragment>
        );
      })}
    </>
  );
}
