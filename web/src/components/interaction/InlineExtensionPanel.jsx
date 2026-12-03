import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import Typography from '@mui/material/Typography';
import { useTheme } from '@mui/material/styles';
import { callExtensionTool, fetchExtensionPanelHtml } from '../../lib/loaders.js';

// Cache panel HTML across rapid hover transitions so sweeping across assets
// never re-fetches or flickers the iframe document.
const _htmlCache = new Map();

/**
 * Compact inline host for a `Capability.UI_PANELS` widget embedded inside an
 * entity hover/click tooltip (`interaction.hoverContent` / `clickContent` token
 * `"ui_panel:<panel_name>"`).
 *
 * Keeps the iframe mounted across entity changes and pushes updated selection
 * context via `postMessage({ type: "gridsight:context", ... })`.
 */
export default function InlineExtensionPanel({
  extensionName,
  panelName,
  project,
  scenario,
  entityId,
  feature,
  trigger = 'hover',
  height = 180,
  onFlyTo,
}) {
  const theme = useTheme();
  const mode = theme.palette.mode || 'dark';
  const iframeRef = useRef(null);
  const cacheKey = `${extensionName}:${panelName}:tooltip:${mode}`;

  const [html, setHtml] = useState(() => _htmlCache.get(cacheKey) || '');
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!extensionName || !panelName) return undefined;
    const cached = _htmlCache.get(cacheKey);
    if (cached) {
      setHtml(cached);
      setError(null);
      return undefined;
    }
    let alive = true;
    fetchExtensionPanelHtml(extensionName, panelName, {
      project: project || '',
      scenario: scenario || '',
      theme: mode,
      mode: 'tooltip',
    })
      .then((doc) => {
        if (!alive) return;
        _htmlCache.set(cacheKey, doc || '');
        setHtml(doc || '');
        setError(null);
      })
      .catch((err) => {
        if (alive) setError(err?.message || String(err));
      });
    return () => {
      alive = false;
    };
  }, [extensionName, panelName, project, scenario, mode, cacheKey]);

  const contextPayload = useMemo(() => {
    const props = feature?.properties || {};
    const resolvedId =
      entityId ||
      props.equipment_id ||
      props.line_id ||
      props.bus_id ||
      props.id ||
      '';
    return {
      type: 'gridsight:context',
      mode: 'tooltip',
      extension: extensionName,
      panel: panelName,
      project: project || '',
      scenario: scenario || '',
      selectedEntity: resolvedId
        ? {
            id: String(resolvedId),
            kind: props.equipment_id
              ? 'transformer'
              : props.line_id
                ? 'line'
                : props.bus_id
                  ? 'bus'
                  : 'entity',
            properties: props,
            trigger,
          }
        : null,
      theme: mode,
    };
  }, [extensionName, panelName, project, scenario, entityId, feature, trigger, mode]);

  const postContext = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(contextPayload, '*');
    } catch {
      // ignore detached iframe races
    }
  }, [contextPayload]);

  // Debounce hover updates slightly so rapid mouse sweeps stay silky smooth;
  // click updates fire immediately.
  useEffect(() => {
    if (trigger === 'hover') {
      const timer = setTimeout(postContext, 90);
      return () => clearTimeout(timer);
    }
    postContext();
    return undefined;
  }, [postContext, trigger]);

  useEffect(() => {
    const onMessage = async (event) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

      if (msg.type === 'gridsight:ready') {
        postContext();
        return;
      }
      if (msg.type === 'gridsight:flyTo' || msg.type === 'gridsight:selectEntity') {
        onFlyTo?.(msg);
        return;
      }
      if (msg.type === 'gridsight:callTool') {
        const reqId = msg.requestId;
        const targetExt = msg.extension || extensionName;
        try {
          const resp = await callExtensionTool(targetExt, msg.tool, msg.arguments || {});
          win.postMessage(
            {
              type: 'gridsight:toolResult',
              requestId: reqId,
              result: resp?.result ?? resp,
              error: null,
            },
            '*',
          );
        } catch (err) {
          win.postMessage(
            {
              type: 'gridsight:toolResult',
              requestId: reqId,
              result: null,
              error: err?.message || String(err),
            },
            '*',
          );
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [extensionName, postContext, onFlyTo]);

  if (error) {
    return (
      <Typography variant="caption" sx={{ color: 'error.main', display: 'block', py: 0.5 }}>
        Panel error: {error}
      </Typography>
    );
  }

  return (
    <Box
      sx={{
        position: 'relative',
        width: '100%',
        height,
        borderRadius: 1,
        overflow: 'hidden',
        border: 1,
        borderColor: 'divider',
        bgcolor: mode === 'dark' ? '#0f172a' : '#f8fafc',
      }}
    >
      {!html ? (
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
          <CircularProgress size={18} />
        </Box>
      ) : (
        <iframe
          ref={iframeRef}
          title={`${extensionName}:${panelName}`}
          sandbox="allow-scripts allow-downloads"
          srcDoc={html}
          onLoad={postContext}
          style={{ width: '100%', height: '100%', border: 'none', display: 'block' }}
        />
      )}
    </Box>
  );
}
