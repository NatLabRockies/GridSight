/**
 * ComputeSettings — Desktop-only compute bridge for Torc.
 *
 * Defers workflow monitoring, DAG inspection, logs, retries, and cancellation
 * directly to Torc's own web UI (`torc-dash`) embedded via an iframe dialog,
 * keeping GridSight's UI focused strictly on GridSight-side concerns:
 *   1. Torc runtime install / start / stop + "Open Torc Dashboard" iframe
 *   2. Compute Targets (local + HPC/Slurm hosts) and per-project Slurm accounts
 *   3. Extension Workflow Launcher (extension-declared templates) + map sync
 */
import React, { useCallback, useEffect, useState } from "react";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Divider from "@mui/material/Divider";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import CloseIcon from "@mui/icons-material/Close";
import CloudDownloadOutlinedIcon from "@mui/icons-material/CloudDownloadOutlined";
import DashboardOutlinedIcon from "@mui/icons-material/DashboardOutlined";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import RefreshIcon from "@mui/icons-material/Refresh";
import StopIcon from "@mui/icons-material/Stop";

import {
  deleteComputeTarget,
  fetchTorcStatus,
  fetchWorkflowRuns,
  fetchWorkflowTemplates,
  installTorc,
  searchProjects,
  setProjectHpcAccount,
  startLocalTorc,
  startLocalTorcDash,
  stopLocalTorc,
  submitWorkflow,
  syncWorkflowArtifacts,
  testComputeTarget,
  upsertComputeTarget,
} from "../../lib/loaders.js";

const STATUS_COLOR = {
  running: "info",
  completed: "success",
  failed: "error",
  cancelled: "warning",
};

const EMPTY_TARGET_DRAFT = {
  name: "gila",
  kind: "slurm",
  torc_url: "http://127.0.0.1:18080/torc-service/v1",
  work_dir: "/scratch/$USER/gridsight_runs",
  hpc_profile: "slurm",
  ssh_host: "",
  slurm_account: "",
  remote_engine_python: "",
  remote_bundle_root: "",
};

function _defaultParamsFor(tmpl) {
  const init = {};
  for (const p of tmpl?.parameters || []) {
    init[p.name] = p.default ?? (p.type === "boolean" ? false : "");
  }
  return init;
}

export default function ComputeSettings({ onSelectScenario }) {
  const [torc, setTorc] = useState(null);
  const [templates, setTemplates] = useState([]);
  const [runs, setRuns] = useState([]);
  const [projects, setProjects] = useState([]);
  const [selectedKey, setSelectedKey] = useState("");
  const [params, setParams] = useState({});
  const [target, setTarget] = useState("local");
  const [slurmOverride, setSlurmOverride] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  // Embedded torc-dash iframe dialog
  const [dashOpen, setDashOpen] = useState(false);
  const [dashKey, setDashKey] = useState(0);

  // Add / Edit HPC Target form
  const [showTargetForm, setShowTargetForm] = useState(false);
  const [editingTargetName, setEditingTargetName] = useState(null);
  const [targetTestMsg, setTargetTestMsg] = useState(null);
  const [targetDraft, setTargetDraft] = useState(EMPTY_TARGET_DRAFT);

  // Per-target project account inline form state: { [targetName]: { project, account } }
  const [acctDrafts, setAcctDrafts] = useState({});

  const loadAll = useCallback(async () => {
    try {
      const [st, tmpls, runList, projList] = await Promise.all([
        fetchTorcStatus(),
        fetchWorkflowTemplates(),
        fetchWorkflowRuns(12),
        searchProjects().catch(() => []),
      ]);
      setTorc(st);
      setTemplates(tmpls);
      setRuns(runList);
      setProjects(Array.isArray(projList) ? projList : []);
      setSelectedKey((prev) => {
        if (prev && tmpls.some((t) => `${t.extension}:${t.name}` === prev)) {
          return prev;
        }
        if (tmpls.length > 0) {
          const first = tmpls[0];
          setParams(_defaultParamsFor(first));
          return `${first.extension}:${first.name}`;
        }
        return "";
      });
    } catch (e) {
      setError(e.message || String(e));
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const isInstalling = torc?.install?.status === "installing";
  const hasRunning = runs.some((r) => r.status === "running");

  useEffect(() => {
    if (!isInstalling && !hasRunning) return undefined;
    const id = setInterval(loadAll, 2500);
    return () => clearInterval(id);
  }, [isInstalling, hasRunning, loadAll]);

  const selectedTemplate = templates.find(
    (t) => `${t.extension}:${t.name}` === selectedKey
  );
  const targets = torc?.targets || [];
  const selectedTargetObj = targets.find((t) => t.name === target);

  // Resolve effective Slurm account for the currently selected workflow/target
  const currentProject = params.project_name || params.project || "";
  const projectMappedAccount =
    currentProject && selectedTargetObj?.options?.project_accounts?.[currentProject];
  const hostDefaultAccount = selectedTargetObj?.options?.slurm_account || "";
  const resolvedAccount =
    slurmOverride.trim() || projectMappedAccount || hostDefaultAccount || "";

  const handleInstallTorc = async () => {
    setError(null);
    setBusy(true);
    try {
      await installTorc({ version: "latest", background: true });
      await loadAll();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleStartStop = async (action) => {
    setError(null);
    setBusy(true);
    try {
      if (action === "start") {
        await startLocalTorc();
      } else {
        await stopLocalTorc();
        setDashOpen(false);
      }
      await loadAll();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleOpenDashboard = async () => {
    setError(null);
    setBusy(true);
    try {
      if (!torc?.dash_running || !torc?.dash_url) {
        await startLocalTorcDash();
        await loadAll();
      }
      setDashOpen(true);
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleTemplateChange = (key) => {
    setSelectedKey(key);
    const tmpl = templates.find((t) => `${t.extension}:${t.name}` === key);
    if (tmpl) setParams(_defaultParamsFor(tmpl));
  };

  const handleParamChange = (name, value) => {
    setParams((prev) => ({ ...prev, [name]: value }));
  };

  const handleSubmit = async () => {
    if (!selectedTemplate) return;
    setError(null);
    setBusy(true);
    try {
      const coerced = {};
      for (const p of selectedTemplate.parameters || []) {
        const raw = params[p.name];
        if (raw === "" || raw === undefined || raw === null) continue;
        if (p.type === "int") coerced[p.name] = parseInt(raw, 10);
        else if (p.type === "float") coerced[p.name] = parseFloat(raw);
        else if (p.type === "boolean") coerced[p.name] = Boolean(raw);
        else coerced[p.name] = raw;
      }
      if (slurmOverride.trim()) {
        coerced.slurm_account = slurmOverride.trim();
      }
      await submitWorkflow({
        extension: selectedTemplate.extension,
        template: selectedTemplate.name,
        params: coerced,
        target,
      });
      await loadAll();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const openAddTarget = () => {
    setEditingTargetName(null);
    setTargetDraft(EMPTY_TARGET_DRAFT);
    setShowTargetForm(true);
  };

  const openEditTarget = (t) => {
    const opts = t.options || {};
    setEditingTargetName(t.name);
    setTargetDraft({
      name: t.name,
      kind: t.kind || "slurm",
      torc_url: t.torc_url || "",
      work_dir: t.work_dir || "",
      hpc_profile: t.hpc_profile || "",
      ssh_host: opts.ssh_host || "",
      slurm_account: opts.slurm_account || "",
      remote_engine_python: opts.remote_engine_python || "",
      remote_bundle_root: opts.remote_bundle_root || "",
    });
    setShowTargetForm(true);
  };

  const handleSaveTarget = async () => {
    setError(null);
    setBusy(true);
    try {
      const options = {};
      if (targetDraft.ssh_host.trim()) options.ssh_host = targetDraft.ssh_host.trim();
      if (targetDraft.slurm_account.trim()) options.slurm_account = targetDraft.slurm_account.trim();
      if (targetDraft.remote_engine_python.trim()) {
        options.remote_engine_python = targetDraft.remote_engine_python.trim();
      }
      if (targetDraft.remote_bundle_root.trim()) {
        options.remote_bundle_root = targetDraft.remote_bundle_root.trim();
      }
      await upsertComputeTarget({
        name: targetDraft.name.trim(),
        kind: targetDraft.kind,
        torc_url: targetDraft.torc_url.trim(),
        work_dir: targetDraft.work_dir.trim(),
        hpc_profile: targetDraft.hpc_profile.trim() || null,
        options,
      });
      setShowTargetForm(false);
      setEditingTargetName(null);
      await loadAll();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleTestTarget = async (name) => {
    setError(null);
    setTargetTestMsg(null);
    setBusy(true);
    try {
      const res = await testComputeTarget(name);
      setTargetTestMsg({
        ok: Boolean(res?.ok),
        text: `${name}: ${(res?.details || []).join(" · ") || (res?.ok ? "OK" : "Unreachable")}`,
      });
    } catch (e) {
      setTargetTestMsg({ ok: false, text: `${name}: ${e.message || String(e)}` });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTarget = async (name) => {
    setError(null);
    setBusy(true);
    try {
      await deleteComputeTarget(name);
      if (target === name) setTarget("local");
      await loadAll();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleAssignProjectAccount = async (targetName) => {
    const draft = acctDrafts[targetName] || {};
    const proj = (draft.project || "").trim();
    const acct = (draft.account || "").trim();
    if (!proj || !acct) return;
    setError(null);
    setBusy(true);
    try {
      await setProjectHpcAccount(targetName, proj, acct);
      setAcctDrafts((prev) => ({
        ...prev,
        [targetName]: { project: "", account: "" },
      }));
      await loadAll();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveProjectAccount = async (targetName, proj) => {
    setError(null);
    setBusy(true);
    try {
      await setProjectHpcAccount(targetName, proj, "");
      await loadAll();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSyncRun = async (run) => {
    setError(null);
    setBusy(true);
    try {
      const res = await syncWorkflowArtifacts(run.run_id);
      setTargetTestMsg({
        ok: true,
        text: `Synced ${res?.file_count ?? 0} file(s) -> ${res?.local_dest || ""}`,
      });
      await loadAll();
      if (onSelectScenario && run.target_project && run.target_scenario) {
        onSelectScenario(run.target_project, run.target_scenario);
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  if (torc && torc.compute_enabled === false) {
    return (
      <Box sx={{ p: 2 }}>
        <Alert severity="info">
          Local and HPC workflow orchestration (Torc) is only available in GridSight Desktop.
        </Alert>
      </Box>
    );
  }

  const projectNames = projects.map((p) => (typeof p === "string" ? p : p.name)).filter(Boolean);

  return (
    <Box sx={{ p: 1.5, overflowY: "auto", height: "100%" }}>
      <Stack spacing={2}>
        {error && (
          <Alert severity="error" onClose={() => setError(null)} sx={{ py: 0.5 }}>
            {error}
          </Alert>
        )}

        {/* ── 1. Torc Runtime & Embedded Dashboard ─────────────────────── */}
        <Paper variant="outlined" sx={{ p: 1.5 }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 1 }}>
            <Typography variant="subtitle2" fontWeight={600}>
              Torc Workflow Engine
            </Typography>
            <IconButton size="small" onClick={loadAll} title="Refresh status">
              <RefreshIcon fontSize="small" />
            </IconButton>
          </Stack>

          {!torc ? (
            <CircularProgress size={20} />
          ) : !torc.installed ? (
            <Stack spacing={1}>
              <Typography variant="caption" color="text.secondary">
                Torc is not bundled with GridSight. Install official Torc binaries on demand
                to run workflows locally or monitor jobs in the embedded Torc dashboard.
              </Typography>
              {torc.install?.status === "error" && (
                <Alert severity="error" sx={{ py: 0.25 }}>
                  {torc.install.error || torc.install.message}
                </Alert>
              )}
              <Button
                variant="contained"
                size="small"
                startIcon={
                  isInstalling ? <CircularProgress size={14} color="inherit" /> : <CloudDownloadOutlinedIcon />
                }
                disabled={busy || isInstalling}
                onClick={handleInstallTorc}
              >
                {isInstalling ? torc.install?.message || "Installing Torc..." : "Install Torc"}
              </Button>
            </Stack>
          ) : (
            <Stack spacing={1}>
              <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                <Chip size="small" color="success" label={torc.version || "Installed"} />
                <Chip
                  size="small"
                  variant="outlined"
                  color={torc.server_running ? "info" : "default"}
                  label={torc.server_running ? "Server running" : "Server stopped"}
                />
                {torc.dash_running && (
                  <Chip size="small" variant="outlined" color="success" label="Dashboard ready" />
                )}
              </Stack>

              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Button
                  size="small"
                  variant="contained"
                  startIcon={<DashboardOutlinedIcon />}
                  disabled={busy || !torc.torc_dash_path}
                  onClick={handleOpenDashboard}
                >
                  Open Torc Dashboard
                </Button>
                {torc.server_running ? (
                  <Button
                    size="small"
                    variant="outlined"
                    color="warning"
                    startIcon={<StopIcon />}
                    disabled={busy}
                    onClick={() => handleStartStop("stop")}
                  >
                    Stop
                  </Button>
                ) : (
                  <Button
                    size="small"
                    variant="outlined"
                    startIcon={<PlayArrowIcon />}
                    disabled={busy}
                    onClick={() => handleStartStop("start")}
                  >
                    Start Local
                  </Button>
                )}
              </Stack>
            </Stack>
          )}
        </Paper>

        {/* ── 2. Compute Targets & Per-Project HPC Accounts ────────────── */}
        <Paper variant="outlined" sx={{ p: 1.5 }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 1 }}>
            <Typography variant="subtitle2" fontWeight={600}>
              Compute Hosts &amp; Project Accounts
            </Typography>
            <Button
              size="small"
              variant="text"
              onClick={() => (showTargetForm ? setShowTargetForm(false) : openAddTarget())}
            >
              {showTargetForm ? "Close" : "+ Add HPC Host"}
            </Button>
          </Stack>

          {targetTestMsg && (
            <Alert
              severity={targetTestMsg.ok ? "success" : "warning"}
              onClose={() => setTargetTestMsg(null)}
              sx={{ py: 0.25, mb: 1 }}
            >
              {targetTestMsg.text}
            </Alert>
          )}

          <Stack spacing={1}>
            {targets.map((t) => {
              const opts = t.options || {};
              const projAccts = opts.project_accounts || {};
              const draft = acctDrafts[t.name] || { project: "", account: "" };
              return (
                <Paper key={t.name} variant="outlined" sx={{ p: 1, bgcolor: "action.hover" }}>
                  <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={0.5}>
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant="caption" fontWeight={600} display="block" noWrap>
                        {t.name} ({t.kind})
                      </Typography>
                      <Typography variant="caption" color="text.secondary" display="block" noWrap>
                        {opts.ssh_host ? `ssh://${opts.ssh_host}` : t.torc_url || "Managed local server"}
                        {opts.slurm_account ? ` · default acct: ${opts.slurm_account}` : ""}
                      </Typography>
                    </Box>
                    <Stack direction="row" spacing={0.25}>
                      <Button size="small" onClick={() => handleTestTarget(t.name)} disabled={busy}>
                        Test
                      </Button>
                      {!t.builtin && (
                        <>
                          <Button size="small" onClick={() => openEditTarget(t)} disabled={busy}>
                            Edit
                          </Button>
                          <Button
                            size="small"
                            color="error"
                            onClick={() => handleDeleteTarget(t.name)}
                            disabled={busy}
                          >
                            Remove
                          </Button>
                        </>
                      )}
                    </Stack>
                  </Stack>

                  {/* Per-project Slurm/HPC allocation accounts */}
                  {!t.builtin && (
                    <Box sx={{ mt: 1, pt: 0.75, borderTop: "1px solid", borderColor: "divider" }}>
                      <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.5 }}>
                        Project HPC Accounts (override host default per project):
                      </Typography>
                      {Object.keys(projAccts).length > 0 && (
                        <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap sx={{ mb: 0.75 }}>
                          {Object.entries(projAccts).map(([proj, acct]) => (
                            <Chip
                              key={proj}
                              size="small"
                              label={`${proj} -> ${acct}`}
                              onDelete={() => handleRemoveProjectAccount(t.name, proj)}
                            />
                          ))}
                        </Stack>
                      )}
                      <Stack direction="row" spacing={0.5} alignItems="center">
                        <TextField
                          size="small"
                          label="Project"
                          placeholder={projectNames[0] || "smartds-demo"}
                          value={draft.project}
                          onChange={(e) =>
                            setAcctDrafts((prev) => ({
                              ...prev,
                              [t.name]: { ...draft, project: e.target.value },
                            }))
                          }
                          inputProps={{ list: `projects-list-${t.name}` }}
                          sx={{ flex: 1 }}
                        />
                        <datalist id={`projects-list-${t.name}`}>
                          {projectNames.map((pn) => (
                            <option key={pn} value={pn} />
                          ))}
                        </datalist>
                        <TextField
                          size="small"
                          label="Slurm account"
                          placeholder="proj_alloc"
                          value={draft.account}
                          onChange={(e) =>
                            setAcctDrafts((prev) => ({
                              ...prev,
                              [t.name]: { ...draft, account: e.target.value },
                            }))
                          }
                          sx={{ flex: 1 }}
                        />
                        <Button
                          size="small"
                          variant="outlined"
                          disabled={busy || !draft.project.trim() || !draft.account.trim()}
                          onClick={() => handleAssignProjectAccount(t.name)}
                        >
                          Assign
                        </Button>
                      </Stack>
                    </Box>
                  )}
                </Paper>
              );
            })}
          </Stack>

          {showTargetForm && (
            <Stack spacing={1} sx={{ mt: 1.5, pt: 1.5, borderTop: "1px solid", borderColor: "divider" }}>
              <Typography variant="caption" fontWeight={600}>
                {editingTargetName ? `Edit HPC Host: ${editingTargetName}` : "Add Remote / HPC Host"}
              </Typography>
              <Stack direction="row" spacing={1}>
                <TextField
                  size="small"
                  label="Host name"
                  value={targetDraft.name}
                  disabled={Boolean(editingTargetName)}
                  onChange={(e) => setTargetDraft((d) => ({ ...d, name: e.target.value }))}
                  fullWidth
                />
                <TextField
                  select
                  size="small"
                  label="Kind"
                  value={targetDraft.kind}
                  onChange={(e) => setTargetDraft((d) => ({ ...d, kind: e.target.value }))}
                  fullWidth
                >
                  <MenuItem value="slurm">Slurm HPC (e.g. GILA)</MenuItem>
                  <MenuItem value="remote_torc">Remote Torc Server</MenuItem>
                </TextField>
              </Stack>
              <TextField
                size="small"
                label="SSH Host (e.g. user@gila.nrel.gov)"
                value={targetDraft.ssh_host}
                onChange={(e) => setTargetDraft((d) => ({ ...d, ssh_host: e.target.value }))}
                fullWidth
              />
              <TextField
                size="small"
                label="Torc API URL (e.g. via SSH tunnel)"
                value={targetDraft.torc_url}
                onChange={(e) => setTargetDraft((d) => ({ ...d, torc_url: e.target.value }))}
                fullWidth
              />
              <Stack direction="row" spacing={1}>
                <TextField
                  size="small"
                  label="Default Slurm Account"
                  value={targetDraft.slurm_account}
                  onChange={(e) => setTargetDraft((d) => ({ ...d, slurm_account: e.target.value }))}
                  fullWidth
                />
                <TextField
                  size="small"
                  label="HPC Profile"
                  value={targetDraft.hpc_profile}
                  onChange={(e) => setTargetDraft((d) => ({ ...d, hpc_profile: e.target.value }))}
                  fullWidth
                />
              </Stack>
              <TextField
                size="small"
                label="Remote Work Dir"
                value={targetDraft.work_dir}
                onChange={(e) => setTargetDraft((d) => ({ ...d, work_dir: e.target.value }))}
                fullWidth
              />
              <TextField
                size="small"
                label="Remote Engine Python (optional)"
                value={targetDraft.remote_engine_python}
                onChange={(e) => setTargetDraft((d) => ({ ...d, remote_engine_python: e.target.value }))}
                fullWidth
              />
              <TextField
                size="small"
                label="Remote Bundle Output Root (optional)"
                value={targetDraft.remote_bundle_root}
                onChange={(e) => setTargetDraft((d) => ({ ...d, remote_bundle_root: e.target.value }))}
                fullWidth
              />
              <Button
                size="small"
                variant="contained"
                disabled={busy || !targetDraft.name.trim()}
                onClick={handleSaveTarget}
              >
                {editingTargetName ? "Update Host" : "Save Host"}
              </Button>
            </Stack>
          )}
        </Paper>

        {/* ── 3. Launch Extension Workflow ─────────────────────────────── */}
        <Paper variant="outlined" sx={{ p: 1.5 }}>
          <Typography variant="subtitle2" fontWeight={600} sx={{ mb: 1 }}>
            Launch Extension Workflow
          </Typography>

          {templates.length === 0 ? (
            <Typography variant="caption" color="text.secondary">
              No installed extensions declare compute workflows.
            </Typography>
          ) : (
            <Stack spacing={1.25}>
              <TextField
                select
                size="small"
                label="Workflow template"
                value={selectedKey}
                onChange={(e) => handleTemplateChange(e.target.value)}
                fullWidth
              >
                {templates.map((t) => (
                  <MenuItem key={`${t.extension}:${t.name}`} value={`${t.extension}:${t.name}`}>
                    {t.display_name} ({t.extension})
                  </MenuItem>
                ))}
              </TextField>

              {selectedTemplate?.description && (
                <Typography variant="caption" color="text.secondary">
                  {selectedTemplate.description}
                </Typography>
              )}

              <TextField
                select
                size="small"
                label="Compute target"
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                fullWidth
              >
                {targets.map((t) => (
                  <MenuItem key={t.name} value={t.name}>
                    {t.name} ({t.kind})
                  </MenuItem>
                ))}
              </TextField>

              {selectedTargetObj && !selectedTargetObj.builtin && (
                <Stack spacing={0.5}>
                  <TextField
                    size="small"
                    label="Slurm Account Override (optional)"
                    placeholder={
                      projectMappedAccount
                        ? `Project default: ${projectMappedAccount}`
                        : hostDefaultAccount
                        ? `Host default: ${hostDefaultAccount}`
                        : "Enter Slurm allocation account"
                    }
                    value={slurmOverride}
                    onChange={(e) => setSlurmOverride(e.target.value)}
                    fullWidth
                  />
                  {resolvedAccount && (
                    <Typography variant="caption" color="text.secondary">
                      Effective Slurm account: <strong>{resolvedAccount}</strong>
                      {slurmOverride.trim()
                        ? " (per-run override)"
                        : projectMappedAccount
                        ? ` (project '${currentProject}')`
                        : " (host default)"}
                    </Typography>
                  )}
                </Stack>
              )}

              <Divider />

              {(selectedTemplate?.parameters || []).map((p) => {
                if (p.type === "boolean") {
                  return (
                    <FormControlLabel
                      key={p.name}
                      control={
                        <Checkbox
                          size="small"
                          checked={Boolean(params[p.name])}
                          onChange={(e) => handleParamChange(p.name, e.target.checked)}
                        />
                      }
                      label={<Typography variant="caption">{p.label || p.name}</Typography>}
                    />
                  );
                }
                if (p.type === "select" && Array.isArray(p.choices)) {
                  return (
                    <TextField
                      key={p.name}
                      select
                      size="small"
                      label={p.label || p.name}
                      helperText={p.description}
                      value={params[p.name] ?? ""}
                      onChange={(e) => handleParamChange(p.name, e.target.value)}
                      fullWidth
                    >
                      {p.choices.map((c) => (
                        <MenuItem key={String(c)} value={c}>
                          {String(c)}
                        </MenuItem>
                      ))}
                    </TextField>
                  );
                }
                return (
                  <TextField
                    key={p.name}
                    size="small"
                    type={p.type === "int" || p.type === "float" ? "number" : "text"}
                    label={p.label || p.name}
                    helperText={p.description}
                    value={params[p.name] ?? ""}
                    onChange={(e) => handleParamChange(p.name, e.target.value)}
                    fullWidth
                  />
                );
              })}

              <Button
                variant="contained"
                size="small"
                startIcon={busy ? <CircularProgress size={14} color="inherit" /> : <PlayArrowIcon />}
                disabled={busy || (target === "local" && !torc?.installed)}
                onClick={handleSubmit}
              >
                Run via Torc
              </Button>
            </Stack>
          )}
        </Paper>

        {/* ── 4. Map Sync Bridge (detailed monitoring lives in torc-dash) ── */}
        {runs.length > 0 && (
          <Paper variant="outlined" sx={{ p: 1.5 }}>
            <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 1 }}>
              <Typography variant="subtitle2" fontWeight={600}>
                Recent Runs ({runs.length})
              </Typography>
              {torc?.torc_dash_path && (
                <Button size="small" onClick={handleOpenDashboard} disabled={busy}>
                  Monitor in Torc
                </Button>
              )}
            </Stack>

            <Stack spacing={0.75}>
              {runs.map((r) => (
                <Paper key={r.run_id} variant="outlined" sx={{ p: 0.75 }}>
                  <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={0.5}>
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant="caption" fontWeight={600} noWrap display="block">
                        {r.target_scenario || r.template}
                      </Typography>
                      <Typography variant="caption" color="text.secondary" noWrap display="block">
                        {r.target}
                        {r.slurm_account ? ` (${r.slurm_account})` : ""}
                        {r.torc_workflow_id ? ` · wf #${r.torc_workflow_id}` : ""}
                      </Typography>
                    </Box>
                    <Stack direction="row" spacing={0.5} alignItems="center">
                      <Chip
                        size="small"
                        color={STATUS_COLOR[r.status] || "default"}
                        label={r.status}
                      />
                      {r.status === "completed" && r.target && r.target !== "local" && (
                        <Button size="small" onClick={() => handleSyncRun(r)} disabled={busy}>
                          Sync
                        </Button>
                      )}
                      {r.status === "completed" && r.target_project && r.target_scenario && onSelectScenario && (
                        <Button
                          size="small"
                          onClick={() => onSelectScenario(r.target_project, r.target_scenario)}
                        >
                          View
                        </Button>
                      )}
                    </Stack>
                  </Stack>
                </Paper>
              ))}
            </Stack>
          </Paper>
        )}
      </Stack>

      {/* ── Embedded Torc Dashboard (`torc-dash`) iframe dialog ─────────── */}
      <Dialog
        open={dashOpen}
        onClose={() => setDashOpen(false)}
        maxWidth={false}
        fullWidth
        PaperProps={{ sx: { width: "92vw", height: "86vh", maxWidth: "1600px" } }}
      >
        <DialogTitle sx={{ py: 1, px: 2 }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between">
            <Stack direction="row" alignItems="center" spacing={1}>
              <DashboardOutlinedIcon fontSize="small" />
              <Typography variant="subtitle1" fontWeight={600}>
                Torc Dashboard
              </Typography>
              {torc?.dash_url && (
                <Typography variant="caption" color="text.secondary">
                  {torc.dash_url}
                </Typography>
              )}
            </Stack>
            <Stack direction="row" spacing={0.5} alignItems="center">
              <IconButton size="small" onClick={() => setDashKey((k) => k + 1)} title="Reload dashboard">
                <RefreshIcon fontSize="small" />
              </IconButton>
              {torc?.dash_url && (
                <IconButton
                  size="small"
                  component="a"
                  href={torc.dash_url}
                  target="_blank"
                  rel="noreferrer"
                  title="Open in external browser tab"
                >
                  <OpenInNewIcon fontSize="small" />
                </IconButton>
              )}
              <IconButton size="small" onClick={() => setDashOpen(false)} title="Close">
                <CloseIcon fontSize="small" />
              </IconButton>
            </Stack>
          </Stack>
        </DialogTitle>
        <DialogContent sx={{ p: 0, overflow: "hidden", display: "flex", flexDirection: "column" }}>
          {torc?.dash_url ? (
            <iframe
              key={dashKey}
              src={torc.dash_url}
              title="Torc Dashboard"
              style={{ border: 0, width: "100%", height: "100%", flex: 1 }}
            />
          ) : (
            <Box sx={{ p: 3 }}>
              <Alert severity="warning">
                Torc Dashboard is not running. Start local Torc first.
              </Alert>
            </Box>
          )}
        </DialogContent>
      </Dialog>
    </Box>
  );
}
