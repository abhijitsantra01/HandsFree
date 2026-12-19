/**
 * SkyDiveLite — Phase 6 WebSocket Client (ws_client.js)
 *
 * Connects to ws://127.0.0.1:8765/ws, authenticates via hello frame,
 * pushes browser_snapshot + active page_snapshot on connect/reconnect,
 * sends 20s ping keepalive frames, and dispatches incoming commands.
 */

import { getSnapshot } from "./tab_observer.js";

const LOG_PREFIX = "[SkyDiveLite:WS]";
const DEFAULT_WS_PORT = 8765;
const PING_INTERVAL_MS = 20_000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

let socket = null;
let pingTimer = null;
let reconnectTimer = null;
let backoffMs = INITIAL_BACKOFF_MS;
let actionHandlers = null;
let manualClose = false;

export function isWsConnected() {
  return Boolean(socket && socket.readyState === WebSocket.OPEN);
}

async function broadcastConnState(connected) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (typeof tab?.id !== "number") continue;
      chrome.tabs
        .sendMessage(tab.id, { type: "SKYDIVE_CONN_STATE", connected: Boolean(connected) })
        .catch(() => {});
    }
  } catch {
    // Ignore tab query errors during startup/shutdown.
  }
}

async function setConnectionStatus(connected, lastError = null) {
  try {
    await chrome.storage.session.set({
      wsConnected: connected,
      wsLastError: lastError,
    });
  } catch {
    // Ignore storage errors during shutdown
  }
  await broadcastConnState(connected);
}

function stopPingTimer() {
  if (pingTimer !== null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function startPingTimer() {
  stopPingTimer();
  pingTimer = setInterval(() => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: "ping",
          timestamp_ms: Date.now(),
        })
      );
    }
  }, PING_INTERVAL_MS);
}

function scheduleReconnect() {
  if (reconnectTimer !== null || manualClose) {
    return;
  }
  const delay = backoffMs;
  backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  console.log(`${LOG_PREFIX} Scheduling reconnect in ${delay}ms`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

/**
 * Send an incremental or snapshot event frame to Python if connected.
 */
export function sendWsEvent(eventName, payload, tabId = null) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  const frame = {
    type: "event",
    event_name: eventName,
    timestamp_ms: Date.now(),
    payload,
  };
  if (typeof tabId === "number") {
    frame.tab_id = tabId;
  }
  socket.send(JSON.stringify(frame));
  return true;
}

async function pushInitialSnapshots() {
  const snapshot = await getSnapshot();
  sendWsEvent("browser_snapshot", snapshot);

  const activeTabId = snapshot.active_tab_id;
  if (typeof activeTabId === "number") {
    const { pageSnapshots } = await chrome.storage.session.get("pageSnapshots");
    const activePage = pageSnapshots?.[activeTabId];
    if (activePage) {
      sendWsEvent("page_snapshot", activePage, activeTabId);
    }
  }
}

async function handleIncomingCommand(frame) {
  const { request_id: requestId, action, params = {} } = frame;
  let result;

  try {
    if (!actionHandlers) {
      result = {
        success: false,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: "Action handlers not initialized.",
        data: {},
      };
    } else if (
      action === "create_new_tab" ||
      action === "switch_tab" ||
      action === "navigate_to_url" ||
      action === "navigate_history" ||
      action === "close_tab" ||
      action === "refresh_page_state" ||
      action === "press_key" ||
      action === "control_media" ||
      action === "inspect_ax_tree" ||
      action === "act_on_ax_node" ||
      action === "capture_viewport" ||
      action === "click_at" ||
      action === "hover_at" ||
      action === "type_focused" ||
      action === "set_ai_status"
    ) {
      result = await actionHandlers.executeBrowserAction(action, params);
    } else if (
      action === "click_element" ||
      action === "type_text" ||
      action === "scroll_page"
    ) {
      result = await actionHandlers.forwardPageAction(
        params.tab_id,
        action,
        params
      );
    } else {
      result = {
        success: false,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: `Unsupported action: ${action}`,
        data: {},
      };
    }
  } catch (error) {
    result = {
      success: false,
      error_code: "ERR_TIMEOUT",
      error_message: error?.message || "Command execution threw an exception.",
      data: {},
    };
  }

  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify({
        type: "response",
        request_id: requestId,
        success: Boolean(result?.success),
        error_code: result?.error_code ?? null,
        error_message: result?.error_message ?? null,
        data: result?.data ?? {},
      })
    );
  }
}

export async function connectWebSocket() {
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  const { wsToken, profileId, wsPort } = await chrome.storage.local.get([
    "wsToken",
    "profileId",
    "wsPort",
  ]);
  if (!wsToken) {
    await setConnectionStatus(false, "Missing wsToken — open Backend Config below and paste SKYDIVE_LOCAL_TOKEN.");
    return;
  }

  const parsedPort = Number.parseInt(wsPort, 10);
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536
    ? parsedPort
    : DEFAULT_WS_PORT;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  manualClose = false;
  const effectiveProfile = (profileId || "default").trim();
  const manifest = chrome.runtime.getManifest();

  try {
    const ws = new WebSocket(wsUrl);
    socket = ws;

    ws.onopen = async () => {
      if (socket !== ws) {
        return;
      }
      backoffMs = INITIAL_BACKOFF_MS;
      ws.send(
        JSON.stringify({
          type: "hello",
          protocol_version: "1.0",
          token: wsToken,
          profile_id: effectiveProfile,
          extension_version: manifest.version,
        })
      );
      await setConnectionStatus(true, null);
      startPingTimer();
      await pushInitialSnapshots();
      console.log(`${LOG_PREFIX} Connected to ${wsUrl} (profile=${effectiveProfile})`);
    };

    ws.onmessage = async (event) => {
      try {
        const frame = JSON.parse(event.data);
        if (frame?.type === "command") {
          await handleIncomingCommand(frame);
        }
      } catch (error) {
        console.error(`${LOG_PREFIX} Failed to process message:`, error);
      }
    };

    ws.onerror = () => {
      // onclose handles cleanup and reconnect backoff.
    };

    ws.onclose = async (event) => {
      if (socket === ws) {
        socket = null;
      }
      stopPingTimer();
      const errMsg =
        event.code === 4001
          ? `Auth rejected (4001): ${event.reason || "Check token/profile/origin"}`
          : null;
      await setConnectionStatus(false, errMsg);
      if (event.code !== 4001) {
        scheduleReconnect();
      } else {
        console.warn(`${LOG_PREFIX} Closed with 4001: ${event.reason}`);
      }
    };
  } catch (error) {
    await setConnectionStatus(false, error?.message || "WebSocket error");
    scheduleReconnect();
  }
}

export async function reconnectWebSocket() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  backoffMs = INITIAL_BACKOFF_MS;
  if (socket) {
    manualClose = true;
    try {
      socket.close(1000, "Manual reconnect");
    } catch {
      // Ignore close error
    }
    socket = null;
  }
  stopPingTimer();
  await connectWebSocket();
}

export function initWsClient(handlers) {
  actionHandlers = handlers;
  connectWebSocket();
}
