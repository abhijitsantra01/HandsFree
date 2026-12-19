/**
 * SkyDiveLite Serverless — In-Memory Local Command & Event Bridge
 *
 * Replaces ws_client.js + ws_server.py + bridge.py with zero-network,
 * in-process async dispatch matching PORT_CONTRACT.md §1.
 */

export const SUPPORTED_COMMANDS = new Set([
  "create_new_tab",
  "switch_tab",
  "navigate_to_url",
  "navigate_history",
  "close_tab",
  "refresh_page_state",
  "press_key",
  "control_media",
  "inspect_ax_tree",
  "act_on_ax_node",
  "capture_viewport",
  "click_at",
  "hover_at",
  "type_focused",
  "set_ai_status",
  "click_element",
  "type_text",
  "scroll_page",
]);

export const SUPPORTED_EVENTS = new Set([
  "browser_snapshot",
  "tab_created",
  "tab_updated",
  "tab_removed",
  "tab_activated",
  "window_focus_changed",
  "window_removed",
  "page_snapshot",
  "page_diff",
]);

let commandHandler = null;
let eventHandler = null;
let requestCounter = 0;

function makeRequestId() {
  requestCounter += 1;
  const rand = Math.random().toString(16).slice(2, 10);
  return `req_${requestCounter.toString(16)}_${rand}`.slice(0, 16);
}

/**
 * Initialize the in-memory bridge with command and event handlers.
 * @param {{ onCommand: (action: string, params: object) => Promise<object>, onEvent: (eventName: string, payload: object, tabId?: number | null) => object }} handlers
 */
export function initLocalBridge({ onCommand, onEvent } = {}) {
  commandHandler = typeof onCommand === "function" ? onCommand : null;
  eventHandler = typeof onEvent === "function" ? onEvent : null;
}

/**
 * Return true once the command handler is registered.
 */
export function isBridgeReady() {
  return commandHandler !== null;
}

/**
 * Dispatch one of the 9 environment events directly to EventHandler in-process.
 * @param {string} eventType
 * @param {object} payload
 * @param {number | null} [tabId]
 * @returns {boolean}
 */
export function sendLocalEvent(eventType, payload, tabId = null) {
  if (!eventHandler || !SUPPORTED_EVENTS.has(eventType)) {
    return false;
  }
  try {
    eventHandler(eventType, payload, typeof tabId === "number" ? tabId : null);
    return true;
  } catch (err) {
    console.error(`[SkyDiveLite:Bridge] Event handler error for '${eventType}':`, err);
    return false;
  }
}

/**
 * Dispatch one of the 18 commands to background.js with timeout protection.
 * Returns the exact CommandResponse shape expected by backend/tools/bridge.py.
 * @param {string} commandType
 * @param {object} [payload]
 * @param {{ timeoutMs?: number }} [options]
 */
export async function dispatchCommand(commandType, payload = {}, { timeoutMs = 4000 } = {}) {
  const request_id = makeRequestId();

  if (!commandHandler) {
    return {
      request_id,
      success: false,
      error_code: "ERR_TIMEOUT",
      error_message: "Local command bridge is not initialized.",
      data: {},
    };
  }

  if (!SUPPORTED_COMMANDS.has(commandType)) {
    return {
      request_id,
      success: false,
      error_code: "ERR_PERMISSION_DENIED",
      error_message: `Unsupported command: ${commandType}`,
      data: {},
    };
  }

  let timer = null;
  try {
    const execPromise = Promise.resolve().then(() => commandHandler(commandType, payload || {}));
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        resolve({
          success: false,
          error_code: "ERR_TIMEOUT",
          error_message: `Command '${commandType}' timed out after ${timeoutMs}ms.`,
          data: {},
        });
      }, timeoutMs);
    });

    const result = await Promise.race([execPromise, timeoutPromise]);
    return {
      request_id,
      success: Boolean(result?.success),
      error_code: result?.error_code ?? null,
      error_message: result?.error_message ?? null,
      data: result?.data ?? {},
    };
  } catch (err) {
    return {
      request_id,
      success: false,
      error_code: "ERR_TIMEOUT",
      error_message: err?.message || `Command '${commandType}' threw an exception.`,
      data: {},
    };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Reset handlers (useful in unit tests).
 */
export function resetLocalBridge() {
  commandHandler = null;
  eventHandler = null;
}
