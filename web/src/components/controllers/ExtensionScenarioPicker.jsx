import React, { useState, useEffect } from "react";
import FormControl from "@mui/material/FormControl";
import InputLabel from "@mui/material/InputLabel";
import Select from "@mui/material/Select";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import CircularProgress from "@mui/material/CircularProgress";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import Dialog from "@mui/material/Dialog";
import DialogTitle from "@mui/material/DialogTitle";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogActions from "@mui/material/DialogActions";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Typography from "@mui/material/Typography";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import { deleteExtensionScenario, queryExtension } from "../../lib/loaders.js";

async function fetchScenarios(project) {
  const response = await fetch(`/api/projects/${encodeURIComponent(project)}`, {
    credentials: "include",
  });
  if (!response.ok)
    throw new Error(`Failed to fetch scenarios: ${response.status}`);
  const data = await response.json();
  return Array.isArray(data) ? data : (data?.body ?? []);
}

async function fetchProjectSystems(project) {
  try {
    const response = await fetch(`/api/projects/${encodeURIComponent(project)}/systems`, {
      credentials: "include",
    });
    if (!response.ok) return [];
    const data = await response.json();
    const body = data?.body ?? data;
    return Array.isArray(body?.systems) ? body.systems : [];
  } catch {
    return [];
  }
}

/**
 * Compact project/scenario picker for inline use in the sidebar extension collapse.
 *
 * Props:
 *   extension     { name, projects, ... }
 *   scenarioProp  { project, scenario }
 *   onChange       (newScenarioProp) => void
 */
export default function ExtensionScenarioPicker({
  extension,
  scenarioProp,
  onChange,
  autoSelect = true,
}) {
  const projects = extension.projects ?? [];
  const [scenarios, setScenarios] = useState([]);
  const [systems, setSystems] = useState([]);
  const [selectedSystemName, setSelectedSystemName] = useState("");
  const [loadingScenarios, setLoadingScenarios] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(null); // { project, scenario } | null
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  // Model dropdown — Sienna H5 files contain multiple optimization
  // stages (UC / RAUC / Emulation Model / ...); each is ingested into
  // its own DuckDB schema. The dropdown lists models the backend has
  // ingested for this (project, scenario); switching flips the
  // ``is_default`` flag in the registry so every subsequent query
  // resolves to the chosen model without threading a ``model=`` param
  // through every endpoint. Only relevant for GAT today.
  const supportsModels = extension.name === "gat";
  const [models, setModels] = useState([]); // [{model, status, is_default}]
  const [switchingModel, setSwitchingModel] = useState(false);

  const refreshModels = async () => {
    if (!supportsModels) return;
    if (!scenarioProp.project || !scenarioProp.scenario) {
      setModels([]);
      return;
    }
    try {
      const res = await queryExtension(extension.name, "available_models", {
        project: scenarioProp.project,
        scenario: scenarioProp.scenario,
      });
      setModels(Array.isArray(res?.models) ? res.models : []);
    } catch (e) {
      console.warn("[ExtensionScenarioPicker] available_models:", e);
      setModels([]);
    }
  };

  const refreshScenarios = async (project) => {
    if (!project) return [];
    setLoadingScenarios(true);
    try {
      const list = await fetchScenarios(project);
      setScenarios(list);
      return list;
    } finally {
      setLoadingScenarios(false);
    }
  };

  const handleDelete = async () => {
    if (!confirmDelete) return;
    const { project, scenario } = confirmDelete;
    setDeleting(true);
    setDeleteError("");
    try {
      await deleteExtensionScenario(extension.name, project, scenario);
      const remaining = await refreshScenarios(project);
      const next = remaining[0] || "";
      // Move off the deleted scenario before closing — if we were
      // viewing it, the parent app's downstream queries would otherwise
      // 404 against a now-missing schema.
      if (scenarioProp.scenario === scenario) {
        onChange({ ...scenarioProp, scenario: next });
      }
      setConfirmDelete(null);
    } catch (e) {
      console.error("[ExtensionScenarioPicker] delete failed:", e);
      setDeleteError(String(e?.message || e));
    } finally {
      setDeleting(false);
    }
  };

  // Auto-select first project if current selection isn't in this extension's projects
  useEffect(() => {
    if (autoSelect && projects.length > 0 && !projects.includes(scenarioProp.project)) {
      onChange({ ...scenarioProp, project: projects[0], scenario: "" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fetch scenarios when project changes OR when the parent forces the
  // selection onto a scenario name we don't yet have in the list (e.g.
  // immediately after a CreateScenarioDialog upload completes — App.jsx
  // calls updateScenarioState() with the brand-new scenario name, but
  // the project hasn't changed, so the project-only dependency below
  // wouldn't re-run on its own).
  useEffect(() => {
    if (!scenarioProp.project || !projects.includes(scenarioProp.project)) {
      setScenarios([]);
      setSystems([]);
      setSelectedSystemName("");
      return;
    }

    let cancelled = false;
    setLoadingScenarios(true);

    Promise.all([
      fetchScenarios(scenarioProp.project),
      fetchProjectSystems(scenarioProp.project),
    ])
      .then(([list, sysList]) => {
        if (cancelled) return;
        setScenarios(list);
        setSystems(sysList);
        if (sysList.length > 0) {
          const matchedSys =
            sysList.find(
              (sy) =>
                sy.base_scenario === scenarioProp.scenario ||
                (sy.scenarios || []).some((sc) => sc.name === scenarioProp.scenario),
            ) || sysList[0];
          setSelectedSystemName(matchedSys.name);
          const validNames = [
            ...(matchedSys.base_scenario ? [matchedSys.base_scenario] : []),
            ...(matchedSys.scenarios || []).map((sc) => sc.name),
          ];
          if (autoSelect && !validNames.includes(scenarioProp.scenario)) {
            onChange({
              ...scenarioProp,
              scenario: matchedSys.base_scenario || validNames[0] || list[0] || "",
            });
          }
        } else {
          setSelectedSystemName("");
          if (autoSelect && !list.includes(scenarioProp.scenario) && list.length > 0) {
            onChange({ ...scenarioProp, scenario: list[0] });
          }
        }
      })
      .catch((e) => console.error("[ExtensionScenarioPicker] fetchScenarios error:", e))
      .finally(() => { if (!cancelled) setLoadingScenarios(false); });

    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenarioProp.project]);

  // After upload, the parent flips scenarioProp.scenario to the newly
  // created name. If it isn't in our cached list, the parent created
  // it just now — refetch so the dropdown shows the new entry.
  useEffect(() => {
    if (!scenarioProp.project || !scenarioProp.scenario) return;
    if (scenarios.includes(scenarioProp.scenario)) return;
    let cancelled = false;
    fetchScenarios(scenarioProp.project)
      .then((list) => { if (!cancelled) setScenarios(list); })
      .catch((e) => console.error("[ExtensionScenarioPicker] post-upload refetch:", e));
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenarioProp.scenario]);

  // Re-fetch models when (project, scenario) settles.
  useEffect(() => {
    refreshModels();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenarioProp.project, scenarioProp.scenario]);

  const activeModel = (models.find((m) => m.is_default) || models[0] || {}).model || "";

  const handleModelChange = async (newModel) => {
    if (!newModel || newModel === activeModel) return;
    setSwitchingModel(true);
    try {
      await queryExtension(extension.name, "set_default_model", {
        project: scenarioProp.project,
        scenario: scenarioProp.scenario,
        model: newModel,
      });
      await refreshModels();
      // Force the parent to reload data against the new default model
      // by re-emitting the current scenario (same value triggers the
      // App.jsx scenario-change effect that rebuilds layers).
      onChange({ ...scenarioProp });
    } catch (e) {
      console.error("[ExtensionScenarioPicker] set_default_model:", e);
    } finally {
      setSwitchingModel(false);
    }
  };

  const canDelete = !!(scenarioProp.project && scenarioProp.scenario && projects.includes(scenarioProp.project));

  const projectValue = projects.includes(scenarioProp.project) ? scenarioProp.project : "";
  const activeSystem =
    systems.find((sy) => sy.name === selectedSystemName) || systems[0] || null;
  const systemScenarioOptions = activeSystem
    ? [
        ...(activeSystem.base_scenario
          ? [
              {
                name: activeSystem.base_scenario,
                display_name: "None (Static System)",
                has_availability: false,
                has_dispatch: false,
                has_line_flow: false,
              },
            ]
          : []),
        ...(activeSystem.scenarios || []),
      ]
    : [];
  const activeScenarioMeta =
    systemScenarioOptions.find((o) => o.name === scenarioProp.scenario) || null;
  const scenarioValue = activeSystem
    ? (systemScenarioOptions.some((o) => o.name === scenarioProp.scenario) ? scenarioProp.scenario : "")
    : (scenarios.includes(scenarioProp.scenario) ? scenarioProp.scenario : "");

  const singleOption = !activeSystem && projects.length <= 1 && scenarios.length <= 1;

  return (
    <Stack spacing={0.75} sx={{ width: '100%', py: 0.5 }}>
      {!singleOption && (<>
      <FormControl size="small" fullWidth>
        <InputLabel id={`ext-proj-${extension.name}`}>Project</InputLabel>
        <Select
          labelId={`ext-proj-${extension.name}`}
          value={projectValue}
          label="Project"
          onChange={(e) => onChange({ ...scenarioProp, project: e.target.value, scenario: "" })}
        >
          {projects.map((name) => (
            <MenuItem key={name} value={name}>{name}</MenuItem>
          ))}
        </Select>
      </FormControl>

      {activeSystem && (
        <FormControl size="small" fullWidth>
          <InputLabel id={`ext-sys-${extension.name}`}>System</InputLabel>
          <Select
            labelId={`ext-sys-${extension.name}`}
            value={activeSystem.name}
            label="System"
            onChange={(e) => {
              const nextSys = systems.find((sy) => sy.name === e.target.value);
              setSelectedSystemName(e.target.value);
              if (nextSys?.base_scenario) {
                onChange({ ...scenarioProp, scenario: nextSys.base_scenario });
              }
            }}
          >
            {systems.map((sy) => (
              <MenuItem key={sy.name} value={sy.name}>
                {sy.display_name || sy.name}
              </MenuItem>
            ))}
          </Select>
        </FormControl>
      )}

      <Stack direction="row" spacing={0.5} alignItems="center">
        <FormControl size="small" sx={{ flex: 1 }}>
          <InputLabel id={`ext-scn-${extension.name}`}>Scenario</InputLabel>
          {loadingScenarios ? (
            <Box sx={{ display: "flex", justifyContent: "center", py: 1 }}>
              <CircularProgress size={18} />
            </Box>
          ) : (
            <Select
              labelId={`ext-scn-${extension.name}`}
              value={scenarioValue}
              label="Scenario"
              onChange={(e) => onChange({ ...scenarioProp, scenario: e.target.value })}
              disabled={
                !scenarioProp.project ||
                (activeSystem ? systemScenarioOptions.length === 0 : scenarios.length === 0)
              }
            >
              {!activeSystem && scenarios.length === 0 && (
                <MenuItem value="" disabled>
                  {scenarioProp.project ? "No scenarios" : "Select project"}
                </MenuItem>
              )}
              {activeSystem
                ? systemScenarioOptions.map((opt) => (
                    <MenuItem key={opt.name} value={opt.name}>
                      {opt.display_name || opt.name}
                    </MenuItem>
                  ))
                : scenarios.map((name) => (
                    <MenuItem key={name} value={name}>{name}</MenuItem>
                  ))}
            </Select>
          )}
        </FormControl>
        <Tooltip title={canDelete ? "Delete scenario" : "Pick a scenario to delete"}>
          <span>
            <IconButton
              size="small"
              disabled={!canDelete}
              onClick={() => setConfirmDelete({
                project: scenarioProp.project,
                scenario: scenarioProp.scenario,
              })}
              aria-label="Delete scenario"
            >
              <DeleteOutlineIcon fontSize="small" />
            </IconButton>
          </span>
        </Tooltip>
      </Stack>
      {activeScenarioMeta && (
        <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap sx={{ pt: 0.25 }}>
          <Chip label="Capacity" size="small" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
          {activeScenarioMeta.has_availability && (
            <Chip label="Availability" size="small" color="success" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
          )}
          {activeScenarioMeta.has_dispatch && (
            <Chip label="Dispatch" size="small" color="primary" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
          )}
          {activeScenarioMeta.has_line_flow && (
            <Chip label="Line Flow" size="small" color="warning" variant="outlined" sx={{ height: 18, fontSize: 10 }} />
          )}
        </Stack>
      )}
      </>)}

      {/* Per-scenario optimization-model picker. Only shown for
          extensions that report multiple ingested models (today: GAT
          Sienna with UC / Emulation / etc.). Hidden otherwise to avoid
          a useless dropdown next to single-model extensions. */}
      {supportsModels && models.length > 1 && (
        <FormControl size="small" fullWidth>
          <InputLabel id={`ext-model-${extension.name}`}>Model</InputLabel>
          <Select
            labelId={`ext-model-${extension.name}`}
            value={activeModel}
            label="Model"
            disabled={switchingModel}
            onChange={(e) => handleModelChange(e.target.value)}
          >
            {models.map((m) => (
              <MenuItem key={m.model} value={m.model}>
                {m.model}
                {m.status !== "ready" ? ` (${m.status})` : ""}
              </MenuItem>
            ))}
          </Select>
        </FormControl>
      )}

      <Dialog
        open={!!confirmDelete}
        onClose={() => !deleting && setConfirmDelete(null)}
      >
        <DialogTitle>Delete scenario?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            This will permanently remove <b>{confirmDelete?.project}/{confirmDelete?.scenario}</b>{' '}
            from the {extension.display_name || extension.name} extension. Underlying tables and
            registry entries are dropped and cannot be recovered without re-uploading the source files.
          </DialogContentText>
          {deleteError && (
            <Box sx={{ mt: 2, color: 'error.main', fontSize: '0.85rem' }}>
              {deleteError}
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmDelete(null)} disabled={deleting}>Cancel</Button>
          <Button onClick={handleDelete} color="error" disabled={deleting}>
            {deleting ? 'Deleting…' : 'Delete'}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
