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
import { callExtensionTool, fetchExtensionPanelHtml } from "../../lib/loaders.js";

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
  const [html, setHtml] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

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
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [panel, postContext, onFlyTo, onClose]);

  if (!panel) return null;

  const width = expanded ? "min(92vw, 1280px)" : Math.min(panel.default_width || 780, 960);
  const height = expanded ? "min(80vh, 760px)" : Math.min(panel.default_height || 460, 620);

  return (
    <Paper
      elevation={10}
      sx={{
        position: "fixed",
        right: 16,
        bottom: 92,
        width,
        height,
        zIndex: 1250,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        borderRadius: 2,
        border: 1,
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
