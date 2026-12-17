import React, { useEffect, useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Divider from "@mui/material/Divider";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import Alert from "@mui/material/Alert";
import DnsOutlinedIcon from "@mui/icons-material/DnsOutlined";
import CloudQueueIcon from "@mui/icons-material/CloudQueue";

/**
 * Compact sidebar badge + dialog for switching between the Local Backend and a
 * Remote HPC Backend (e.g. GILA Slurm compute/vis node over an SSH tunnel or
 * Open OnDemand proxy) without copying multi-TB datasets to a laptop.
 */
export default function BackendSwitcher() {
  const [status, setStatus] = useState(null);
  const [open, setOpen] = useState(false);
  const [urlInput, setUrlInput] = useState("http://127.0.0.1:5002");
  const [labelInput, setLabelInput] = useState("GILA HPC (SSH Tunnel)");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const loadStatus = async () => {
    try {
      const res = await fetch("/api/backend/status", { credentials: "include" });
      if (!res.ok) return;
      const data = await res.json();
      setStatus(data);
    } catch {
      // Static/desktop mode without Bun proxy — silently hide switcher
    }
  };

  useEffect(() => {
    loadStatus();
  }, []);

  if (!status?.active) return null;

  const active = status.active;
  const isRemote = Boolean(active.isRemote);

  const handleSelect = async (targetUrl, targetLabel, targetId) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/backend/select", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: targetId,
          label: targetLabel,
          url: targetUrl,
        }),
      });
      const payload = await res.json();
      if (!res.ok) {
        setError(payload?.error || `Switch failed (HTTP ${res.status})`);
        return;
      }
      setStatus(payload);
      setOpen(false);
      // Reload workspace state so extensions, DuckDB tables, and scenarios reflect the new backend
      window.location.reload();
    } catch (e) {
      setError(e?.message || "Failed to connect to backend");
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/backend/reset", {
        method: "POST",
        credentials: "include",
      });
      if (res.ok) {
        setStatus(await res.json());
        setOpen(false);
        window.location.reload();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Box
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
        sx={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 0.75,
          mt: 0.5,
          px: 1,
          py: 0.5,
          borderRadius: 0.75,
          cursor: "pointer",
          border: "1px solid",
          borderColor: isRemote ? "info.main" : "divider",
          bgcolor: isRemote ? "rgba(2, 136, 209, 0.08)" : "transparent",
          "&:hover": { bgcolor: "action.hover" },
        }}
        title="Switch between Local Backend and Remote HPC Backend (e.g. GILA)"
      >
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.6, minWidth: 0 }}>
          {isRemote ? (
            <CloudQueueIcon sx={{ fontSize: 14, color: "info.main", flexShrink: 0 }} />
          ) : (
            <DnsOutlinedIcon sx={{ fontSize: 14, color: "success.main", flexShrink: 0 }} />
          )}
          <Typography variant="caption" noWrap sx={{ fontWeight: 500 }}>
            {active.label}
          </Typography>
        </Box>
        <Chip
          size="small"
          label={active.hostId || "local"}
          color={isRemote ? "info" : "success"}
          variant="outlined"
          sx={{ height: 18, fontSize: "0.65rem", "& .MuiChip-label": { px: 0.75 } }}
        />
      </Box>

      <Dialog open={open} onClose={() => !busy && setOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ pb: 1 }}>Backend Connection (Local / Remote HPC)</DialogTitle>
        <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 1.5, pt: 1 }}>
          <Typography variant="body2" color="text.secondary">
            Point GridSight at a headless backend running on a Slurm compute/vis node (e.g. GILA) to
            query multi-TB Lustre Parquet in place with zero local copies.
          </Typography>

          {error && <Alert severity="error">{error}</Alert>}

          <Box sx={{ p: 1.25, borderRadius: 1, bgcolor: "action.hover" }}>
            <Typography variant="caption" sx={{ fontWeight: 600, display: "block" }}>
              Active: {active.label} ({active.url})
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
              Host ID: <code>{active.hostId}</code> · Storage roots:{" "}
              {(active.storageRoots || []).map((r) => r.location_id).join(", ") || "none"}
            </Typography>
          </Box>

          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
            {(status.backends || []).map((b) => (
              <Chip
                key={b.id}
                label={`${b.label} (${b.url})`}
                variant={b.url === active.url ? "filled" : "outlined"}
                color={b.url === active.url ? "primary" : "default"}
                size="small"
                onClick={() => {
                  setUrlInput(b.url);
                  setLabelInput(b.label);
                }}
              />
            ))}
          </Box>

          <Box sx={{ display: "flex", gap: 1 }}>
            <TextField
              size="small"
              label="Backend URL (SSH Tunnel or Open OnDemand)"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              fullWidth
              placeholder="http://127.0.0.1:5002"
            />
            <TextField
              size="small"
              label="Label"
              value={labelInput}
              onChange={(e) => setLabelInput(e.target.value)}
              sx={{ width: 200 }}
            />
          </Box>

          <Divider />
          <Box>
            <Typography variant="caption" sx={{ fontWeight: 600, display: "block", mb: 0.5 }}>
              Quick Start on GILA (Slurm Compute/Vis Node)
            </Typography>
            <Box
              component="pre"
              sx={{
                m: 0,
                p: 1,
                borderRadius: 1,
                bgcolor: "rgba(0,0,0,0.25)",
                fontSize: "0.7rem",
                overflowX: "auto",
                whiteSpace: "pre-wrap",
              }}
            >
{`# 1. On GILA login node:
sbatch --account=<alloc> --time=04:00:00 --cpus-per-task=8 --mem=64G \\
  scripts/hpc/launch_gridsight_slurm.sh --data-dir /projects/<alloc>/gridsight --host-id gila

# 2. On laptop (use node/port printed in hpc_session.json):
ssh -N -L 5002:<gila-node>:5001 gila`}
            </Box>
          </Box>
        </DialogContent>
        <DialogActions>
          {isRemote && (
            <Button onClick={handleReset} disabled={busy} color="inherit">
              Reset to Local
            </Button>
          )}
          <Button onClick={() => setOpen(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="contained"
            disabled={busy || !urlInput.trim()}
            onClick={() => handleSelect(urlInput.trim(), labelInput.trim())}
          >
            {busy ? "Connecting…" : "Connect & Reload"}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
