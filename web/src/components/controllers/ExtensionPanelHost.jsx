import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import Typography from "@mui/material/Typography";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import CircularProgress from "@mui/material/CircularProgress";
import Alert from "@mui/material/Alert";
import CloseIcon from "@mui/icons-material/Close";
import RefreshIcon from "@mui/icons-material/Refresh";
import OpenInFullIcon from "@mui/icons-material/OpenInFull";
import CloseFullscreenIcon from "@mui/icons-material/CloseFullscreen";
import AccountTreeIcon from "@mui/icons-material/AccountTree";
import { useTheme } from "@mui/material/styles";
import {
  callExtensionTool,
  deleteExtensionCredential,
  fetchExtensionCredentials,
  fetchExtensionPanelHtml,
  saveExtensionCredentials,
  summarizeWithDefaultAgent,
  uploadExtensionSpecFile,
} from "../../lib/loaders.js";

/**
 * Domain-agnostic host for extension-contributed `Capability.UI_PANELS` widgets.
 *
 * Loads the extension's self-contained HTML through GridSight's authenticated API
 * and mounts it inside a strict sandboxed `<iframe sandbox="allow-scripts allow-downloads" srcDoc={...}>`.
 *
 * Bidirectional postMessage protocol:
 *   Host -> Panel:
 *     { type: "gridsight:context", project, scenario, selectedEntity, timestamp, theme }
 *     { type: "gridsight:toolResult", requestId, result, error }
 *   Panel -> Host:
 *     { type: "gridsight:ready" }
 *     { type: "gridsight:callTool", requestId, extension?, tool, arguments? }
 *     { type: "gridsight:flyTo", longitude, latitude, zoom?, entityId?, label?, properties?, geometry? }
 *     { type: "gridsight:close" }
 */
export default function ExtensionPanelHost({
  panel,
  scenarioState,
  interactionState,
  currentTime,
  onFlyTo,
  onClose,
}) {
  const theme = useTheme();
  const iframeRef = useRef(null);
  const folderInputRef = useRef(null);
  const pickedFilesRef = useRef({});
  const pendingPickRef = useRef(null);
  const [html, setHtml] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const defaultFullscreen =
    panel?.placement === "fullscreen" || panel?.placement === "page";
  const [expanded, setExpanded] = useState(defaultFullscreen);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    setExpanded(
      panel?.placement === "fullscreen" || panel?.placement === "page",
    );
    pickedFilesRef.current = {};
    pendingPickRef.current = null;
  }, [panel?.extension, panel?.name, panel?.placement]);

  // Ensure native folder-selection attributes are set imperatively on the parent-window <input>
  useEffect(() => {
    const el = folderInputRef.current;
    if (!el) return;
    el.webkitdirectory = true;
    el.directory = true;
    el.setAttribute("webkitdirectory", "");
    el.setAttribute("directory", "");
  }, [panel]);

  // Handle native folder chooser completion or cancellation in the non-sandboxed parent window
  useEffect(() => {
    const el = folderInputRef.current;
    if (!el) return;
    const finishPick = (cancelled) => {
      const pending = pendingPickRef.current;
      if (!pending) return;
      pendingPickRef.current = null;
      const { requestId, specName, acceptExts, win } = pending;
      if (cancelled) {
        el.value = "";
        try {
          win.postMessage(
            {
              type: "gridsight:pickResult",
              requestId,
              result: { cancelled: true, specName, fileCount: 0, totalBytes: 0, folderName: "" },
              error: null,
            },
            "*",
          );
        } catch {
          // ignore detached iframe
        }
        return;
      }
      const rawFiles = Array.from(el.files || []);
      const allowed =
        Array.isArray(acceptExts) && acceptExts.length > 0
          ? acceptExts.map((e) => String(e).toLowerCase())
          : [".parquet", ".pq", ".geoparquet", ".csv", ".tsv", ".txt"];
      const filtered = rawFiles.filter((f) => {
        const lower = (f.name || "").toLowerCase();
        return allowed.some((ext) => lower.endsWith(ext));
      });
      if (filtered.length > 0) {
        pickedFilesRef.current[specName] = filtered;
      } else {
        delete pickedFilesRef.current[specName];
      }
      const totalBytes = filtered.reduce((acc, f) => acc + (f.size || 0), 0);
      const firstRel = (filtered[0]?.webkitRelativePath || rawFiles[0]?.webkitRelativePath || "");
      const folderName = firstRel.includes("/") ? firstRel.split("/")[0] : "";
      el.value = "";
      try {
        win.postMessage(
          {
            type: "gridsight:pickResult",
            requestId,
            result: {
              cancelled: false,
              specName,
              mode: "folder",
              folderName,
              fileCount: filtered.length,
              totalScanned: rawFiles.length,
              totalBytes,
              sampleNames: filtered.slice(0, 5).map((f) => f.webkitRelativePath || f.name),
            },
            error: null,
          },
          "*",
        );
      } catch {
        // ignore detached iframe
      }
    };

    const onChange = () => finishPick(false);
    const onCancel = () => finishPick(true);
    el.addEventListener("change", onChange);
    el.addEventListener("cancel", onCancel);
    return () => {
      el.removeEventListener("change", onChange);
      el.removeEventListener("cancel", onCancel);
    };
  }, [panel]);

  const selectedEntity = useMemo(() => {
    const feat = interactionState?.feature;
    if (!feat?.properties) return null;
    const p = feat.properties;
    const id =
      p.equipment_id ??
      p.bus_id ??
      p.line_id ??
      p.entity_id ??
      p.id ??
      p.name ??
      null;
    if (!id) return null;
    return {
      id: String(id),
      kind: p.equipment_id
        ? "transformer"
        : p.line_id
          ? "line"
          : p.bus_id
            ? "bus"
            : "entity",
      properties: p,
      trigger: interactionState?.trigger || "click",
    };
  }, [interactionState]);

  const contextPayload = useMemo(
    () => ({
      type: "gridsight:context",
      extension: panel?.extension || "",
      panel: panel?.name || "",
      project: scenarioState?.project || "",
      scenario: scenarioState?.scenario || "",
      selectedEntity,
      timestamp: currentTime || null,
      theme: theme.palette.mode || "dark",
    }),
    [panel, scenarioState?.project, scenarioState?.scenario, selectedEntity, currentTime, theme.palette.mode],
  );

  const postContext = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(contextPayload, "*");
    } catch {
      // ignore detached iframe races
    }
  }, [contextPayload]);

  // Fetch panel HTML whenever panel identity or manual refresh changes
  useEffect(() => {
    if (!panel?.extension || !panel?.name) return;
    let alive = true;
    setLoading(true);
    setError(null);
    fetchExtensionPanelHtml(panel.extension, panel.name, {
      project: scenarioState?.project || "",
      scenario: scenarioState?.scenario || "",
      theme: theme.palette.mode || "dark",
    })
      .then((doc) => {
        if (alive) setHtml(doc || "");
      })
      .catch((err) => {
        if (alive) setError(err?.message || String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [panel?.extension, panel?.name, reloadTick]);

  // Push live context updates into the iframe whenever selection / scenario / clock / theme changes
  useEffect(() => {
    postContext();
  }, [postContext]);

  // Handle inbound postMessage requests from THIS sandboxed iframe only
  useEffect(() => {
    if (!panel) return;
    const onMessage = async (event) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

      if (msg.type === "gridsight:ready") {
        postContext();
        return;
      }

      if (msg.type === "gridsight:close") {
        onClose?.();
        return;
      }

      if (msg.type === "gridsight:flyTo" || msg.type === "gridsight:selectEntity") {
        onFlyTo?.(msg);
        return;
      }

      if (msg.type === "gridsight:callTool") {
        const reqId = msg.requestId;
        const targetExt = msg.extension || panel.extension;
        const toolName = msg.tool;
        try {
          const resp = await callExtensionTool(targetExt, toolName, msg.arguments || {});
          win.postMessage(
            {
              type: "gridsight:toolResult",
              requestId: reqId,
              result: resp?.result ?? resp,
              error: null,
            },
            "*",
          );
        } catch (err) {
          win.postMessage(
            {
              type: "gridsight:toolResult",
              requestId: reqId,
              result: null,
              error: err?.message || String(err),
            },
            "*",
          );
        }
        return;
      }

      if (msg.type === "gridsight:getCredentials") {
        const reqId = msg.requestId;
        try {
          const result = await fetchExtensionCredentials(panel.extension);
          win.postMessage(
            { type: "gridsight:credentialsResult", requestId: reqId, result, error: null },
            "*",
          );
        } catch (err) {
          win.postMessage(
            {
              type: "gridsight:credentialsResult",
              requestId: reqId,
              result: null,
              error: err?.message || String(err),
            },
            "*",
          );
        }
        return;
      }

      if (msg.type === "gridsight:saveCredentials") {
        const reqId = msg.requestId;
        try {
          const result = await saveExtensionCredentials(panel.extension, msg.values || {});
          win.postMessage(
            { type: "gridsight:credentialsResult", requestId: reqId, result, error: null },
            "*",
          );
        } catch (err) {
          win.postMessage(
            {
              type: "gridsight:credentialsResult",
              requestId: reqId,
              result: null,
              error: err?.message || String(err),
            },
            "*",
          );
        }
        return;
      }

      if (msg.type === "gridsight:deleteCredential") {
        const reqId = msg.requestId;
        try {
          const result = await deleteExtensionCredential(panel.extension, msg.envVar);
          win.postMessage(
            { type: "gridsight:credentialsResult", requestId: reqId, result, error: null },
            "*",
          );
        } catch (err) {
          win.postMessage(
            {
              type: "gridsight:credentialsResult",
              requestId: reqId,
              result: null,
              error: err?.message || String(err),
            },
            "*",
          );
        }
        return;
      }

      if (msg.type === "gridsight:summarize") {
        const reqId = msg.requestId;
        try {
          const result = await summarizeWithDefaultAgent(msg.prompt || "", {
            activeExtensions: panel.extension ? [panel.extension] : [],
            activeProject: scenarioState?.project || "",
          });
          win.postMessage(
            {
              type: "gridsight:summaryResult",
              requestId: reqId,
              result,
              error: result?.error || null,
            },
            "*",
          );
        } catch (err) {
          win.postMessage(
            {
              type: "gridsight:summaryResult",
              requestId: reqId,
              result: null,
              error: err?.message || String(err),
            },
            "*",
          );
        }
        return;
      }

      if (msg.type === "gridsight:pickFolder") {
        const reqId = msg.requestId;
        const specName = String(msg.specName || "default");
        const el = folderInputRef.current;
        if (!el) {
          win.postMessage(
            {
              type: "gridsight:pickResult",
              requestId: reqId,
              result: null,
              error: "Host folder picker is not mounted.",
            },
            "*",
          );
          return;
        }
        el.webkitdirectory = true;
        el.directory = true;
        el.setAttribute("webkitdirectory", "");
        el.setAttribute("directory", "");
        el.value = "";
        pendingPickRef.current = {
          requestId: reqId,
          specName,
          acceptExts: Array.isArray(msg.acceptExtensions) ? msg.acceptExtensions : null,
          win,
        };
        // Must be called synchronously before any await to preserve user activation
        el.click();
        return;
      }

      if (msg.type === "gridsight:clearPickedFiles") {
        const specName = String(msg.specName || "default");
        delete pickedFilesRef.current[specName];
        return;
      }

      if (msg.type === "gridsight:uploadPickedFiles") {
        const reqId = msg.requestId;
        const targetExt = msg.extension || panel.extension;
        const specName = String(msg.specName || "");
        const fileGroup = msg.fileGroup || "file";
        const formFields = { ...(msg.formFields || {}) };
        const picked = pickedFilesRef.current[specName] || [];
        if (picked.length === 0) {
          win.postMessage(
            {
              type: "gridsight:uploadResult",
              requestId: reqId,
              result: null,
              error: "No folder files are currently selected. Choose a folder first.",
            },
            "*",
          );
          return;
        }
        try {
          const relPaths = picked.map((f, idx) => f.webkitRelativePath || f.name || `part_${idx}.parquet`);
          formFields.relative_paths = JSON.stringify(relPaths);
          const prepared = picked.map((f, idx) => ({
            file: f,
            fileName: relPaths[idx],
          }));
          const result = await uploadExtensionSpecFile(targetExt, specName, {
            fileGroup,
            files: prepared,
            formFields,
          });
          win.postMessage(
            {
              type: "gridsight:uploadResult",
              requestId: reqId,
              result,
              error: null,
            },
            "*",
          );
        } catch (err) {
          win.postMessage(
            {
              type: "gridsight:uploadResult",
              requestId: reqId,
              result: null,
              error: err?.message || String(err),
            },
            "*",
          );
        }
        return;
      }

      if (msg.type === "gridsight:uploadFile") {
        const reqId = msg.requestId;
        const targetExt = msg.extension || panel.extension;
        const specName = msg.specName;
        const fileGroup = msg.fileGroup || "file";
        const formFields = { ...(msg.formFields || {}) };
        try {
          let result;
          if (Array.isArray(msg.files) && msg.files.length > 0) {
            const relPaths = msg.files.map(
              (item, idx) => item.relativePath || item.fileName || `part_${idx}.parquet`,
            );
            if (relPaths.some((p) => p.includes("/"))) {
              formFields.relative_paths = JSON.stringify(relPaths);
            }
            const prepared = msg.files.map((item, idx) => ({
              file: new Blob([item.fileBytes], {
                type: item.fileType || "application/octet-stream",
              }),
              fileName: relPaths[idx],
            }));
            result = await uploadExtensionSpecFile(targetExt, specName, {
              fileGroup,
              files: prepared,
              formFields,
            });
          } else {
            const fileName = msg.fileName || "upload.csv";
            const fileType = msg.fileType || "application/octet-stream";
            const blob = new Blob([msg.fileBytes], { type: fileType });
            result = await uploadExtensionSpecFile(targetExt, specName, {
              fileGroup,
              file: blob,
              fileName,
              formFields,
            });
          }
          win.postMessage(
            {
              type: "gridsight:uploadResult",
              requestId: reqId,
              result,
              error: null,
            },
            "*",
          );
        } catch (err) {
          win.postMessage(
            {
              type: "gridsight:uploadResult",
              requestId: reqId,
              result: null,
              error: err?.message || String(err),
            },
            "*",
          );
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [panel, postContext, onFlyTo, onClose]);

  if (!panel) return null;

  const isFullscreen =
    (panel.placement === "fullscreen" || panel.placement === "page") && expanded;
  const width = isFullscreen
    ? "100vw"
    : expanded
      ? "min(92vw, 1280px)"
      : Math.min(panel.default_width || 780, 960);
  const height = isFullscreen
    ? "100vh"
    : expanded
      ? "min(80vh, 760px)"
      : Math.min(panel.default_height || 460, 620);

  return (
    <Paper
      elevation={isFullscreen ? 0 : 10}
      sx={{
        position: "fixed",
        ...(isFullscreen
          ? { inset: 0, zIndex: 1300, borderRadius: 0 }
          : { right: 16, bottom: 92, zIndex: 1250, borderRadius: 2 }),
        width,
        height,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        border: isFullscreen ? 0 : 1,
        borderColor: "divider",
        bgcolor: "background.paper",
      }}
    >
      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1,
          px: 1.5,
          py: 0.75,
          borderBottom: 1,
          borderColor: "divider",
          bgcolor: theme.palette.mode === "dark" ? "rgba(15, 23, 42, 0.92)" : "grey.100",
        }}
      >
        <AccountTreeIcon fontSize="small" color="primary" />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="subtitle2" noWrap sx={{ fontWeight: 600, lineHeight: 1.2 }}>
            {panel.display_name || panel.name}
          </Typography>
          <Typography variant="caption" color="text.secondary" noWrap display="block">
            {panel.extension}
            {scenarioState?.scenario ? ` · ${scenarioState.scenario}` : ""}
            {selectedEntity?.id ? ` · ${selectedEntity.id}` : ""}
          </Typography>
        </Box>
        <Tooltip title="Reload panel">
          <IconButton size="small" onClick={() => setReloadTick((t) => t + 1)}>
            <RefreshIcon fontSize="small" />
          </IconButton>
        </Tooltip>
        <Tooltip title={expanded ? "Compact size" : "Expand"}>
          <IconButton size="small" onClick={() => setExpanded((v) => !v)}>
            {expanded ? <CloseFullscreenIcon fontSize="small" /> : <OpenInFullIcon fontSize="small" />}
          </IconButton>
        </Tooltip>
        <Tooltip title="Close">
          <IconButton size="small" onClick={onClose}>
            <CloseIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      </Box>

      <Box sx={{ flex: 1, position: "relative", minHeight: 0 }}>
        {/* Parent-window folder input (non-sandboxed) so webkitdirectory works reliably across browsers */}
        <input
          ref={folderInputRef}
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          style={{ display: "none" }}
        />
        {loading && (
          <Box
            sx={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              bgcolor: "background.paper",
              zIndex: 2,
            }}
          >
            <CircularProgress size={28} />
          </Box>
        )}
        {error && (
          <Box sx={{ p: 2 }}>
            <Alert severity="error">{error}</Alert>
          </Box>
        )}
        {!error && html && (
          <iframe
            ref={iframeRef}
            title={panel.display_name || panel.name}
            sandbox="allow-scripts allow-downloads"
            srcDoc={html}
            onLoad={postContext}
            style={{
              width: "100%",
              height: "100%",
              border: "none",
              display: "block",
            }}
          />
        )}
      </Box>
    </Paper>
  );
}
