/**
 * SkyDiveLite Serverless — Phase 1 Service Worker (background.js)
 *
 * Connects tab_observer.js, content scripts, local_bridge.js, and GraphManager.
 */

import {
  findMatchingOpenTab,
  getCompactTabSnapshot,
  getSnapshot,
  initTabObserver,
  registerTabObserverListeners,
  setTabEventCallback,
} from "./tab_observer.js";
import {
  dispatchCommand,
  initLocalBridge,
  isBridgeReady,
  sendLocalEvent,
} from "./core/local_bridge.js";
import { GraphManager } from "./core/environment/graph_manager.js";
import { EventHandler } from "./core/environment/event_handler.js";
import { SkillRegistry } from "./skills/registry.js";
import { SkillRunner } from "./skills/runner.js";
import { PolicyEngine } from "./core/tools/policy.js";
import { BrowserTools } from "./core/tools/browser_tools.js";
import { PageTools } from "./core/tools/page_tools.js";
import { ToolRegistry } from "./voice/tool_registry.js";
import {
  getConfig,
  getResponseLanguageName,
  normalizeResponseLanguage,
  saveConfig,
} from "./core/config.js";
import {
  DUCK_MIN_VOLUME,
  DUCK_TARGET_VOLUME,
  MediaDuckTracker,
  USER_OVERRIDE_MEDIA_ACTIONS,
} from "./core/media_tools.js";
import { formatContextUpdateText } from "./voice/live_protocol.js";
import { runComplexTask, runRawCodeTask, stripHeaderIfRequested } from "./core/complex_worker.js";
import { GoalRunner, formatActiveGoalSummary, formatShortModelName } from "./core/goal_runner.js";
import {
  PREFLIGHT_ERROR_TYPES,
  RetryGuard,
  buildRetrySignature,
  isRetryRecoveryBypass,
} from "./core/retry_guard.js";
import {
  buildMouseWheelEvent,
  searchCodeLines,
  sliceCodeWindow,
  spliceCodeLines,
} from "./core/editor_tools.js";
import {
  DEBUGGER_DETACH_STANDARD_MS,
  DEBUGGER_DETACH_WORKSPACE_MS,
  buildColumnFillTsv,
  buildRowCellUpdates,
  buildRowsAppendTsv,
  convertTableToTsv,
  detectColumnCollision,
  detectDuplicateAppend,
  extractSpreadsheetInfo,
  findRowMatches,
  getDebuggerDetachGraceMs,
  headersMatch,
  inferNextSequenceHint,
  isWorkspaceUrl,
  parseCellRefToRowCol,
  parseSheetsFindCounter,
  parseTsvGrid,
  resolveColumnStrict,
  sanitizeSingleCellValue,
  validateCellRef,
  validateRangeRef,
  valuesMatchReadback,
} from "./core/workspace_tools.js";
import { runDeterministicFullscreen } from "./core/media_tools.js";
import {
  actOnAxNode,
  captureViewport,
  clickAt,
  hoverAt,
  inspectAxTree,
  readActiveCellIndicator,
  typeFocused,
} from "./cdp_tools.js";

const LOG_PREFIX = "[HandsFree]";
const PAGE_STATES_KEY = "pageStates";
const PAGE_SNAPSHOTS_KEY = "pageSnapshots";

const RESTRICTED_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "https://chromewebstore.google.com/",
  "https://chrome.google.com/webstore",
];

function isRestrictedUrl(url) {
  if (!url) {
    return false;
  }
  const lower = url.toLowerCase();
  return RESTRICTED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function makeActionResult(success, errorCode = null, errorMessage = null, data = {}) {
  return {
    success,
    error_code: errorCode,
    error_message: errorMessage,
    data,
  };
}

const CDP_KEY_MAP = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  F2: { key: "F2", code: "F2", keyCode: 113 },
  "/": { key: "/", code: "Slash", keyCode: 191, text: "/" },
  f: { key: "f", code: "KeyF", keyCode: 70, text: "f" },
  i: { key: "i", code: "KeyI", keyCode: 73, text: "i" },
  m: { key: "m", code: "KeyM", keyCode: 77, text: "m" },
  t: { key: "t", code: "KeyT", keyCode: 84, text: "t" },
};

function parseKeyCombo(keyCombo) {
  const parts = String(keyCombo || "").split("+").map((p) => p.trim()).filter(Boolean);
  let modifiers = 0;
  let baseKey = parts[parts.length - 1] || "";

  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = parts[i].toLowerCase();
    if (mod === "alt") modifiers |= 1;
    else if (mod === "control" || mod === "ctrl") modifiers |= 2;
    else if (mod === "meta" || mod === "cmd" || mod === "command") modifiers |= 4;
    else if (mod === "shift") modifiers |= 8;
  }
  return { baseKey, modifiers };
}

const debuggerPool = new Map();
const activeOverlayTasks = new Map();
let aiThinkingState = { active: false, label: "HandsFree • Thinking...", tabId: null };

async function syncActionBadgeAndStorage(active, label) {
  try {
    await chrome.action.setBadgeText({ text: active ? "..." : "" });
    if (active) {
      await chrome.action.setBadgeBackgroundColor({ color: "#9b5de5" });
    }
    await chrome.storage.session.set({
      aiStatus: { active: Boolean(active), label: label || "Idle", updated_ms: Date.now() },
    });
  } catch {
    // Ignore badge/storage errors during shutdown.
  }
}

let debuggerListenerAttached = false;

function ensureDebuggerListener() {
  if (debuggerListenerAttached || !chrome.debugger?.onDetach) {
    return;
  }
  chrome.debugger.onDetach.addListener((source) => {
    if (typeof source?.tabId === "number") {
      const entry = debuggerPool.get(source.tabId);
      if (entry?.detachTimer) {
        clearTimeout(entry.detachTimer);
      }
      debuggerPool.delete(source.tabId);
    }
  });
  debuggerListenerAttached = true;
}

ensureDebuggerListener();

async function detachAllDebuggers({ exceptTabId = null } = {}) {
  for (const [tabId, entry] of debuggerPool.entries()) {
    if (exceptTabId !== null && tabId === exceptTabId) {
      continue;
    }
    if (entry?.detachTimer) {
      clearTimeout(entry.detachTimer);
    }
    debuggerPool.delete(tabId);
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // Ignore already-detached tabs.
    }
  }
}

/**
 * Attach chrome.debugger for CDP-only operations or explicit DOM-first fallbacks.
 * Auto-detaches after 1500 ms on standard webpages and 4000 ms on Google Workspace tabs.
 */
async function withDebugger(tabId, fn, { bringToFront = false, tabUrl = null } = {}) {
  const cfg = await getConfig();
  if (!cfg.enableCdp || !chrome.debugger) {
    throw new Error(
      "CDP Assist is disabled. Enable it in the HandsFree popup or Setup page."
    );
  }
  ensureDebuggerListener();
  let resolvedUrl = tabUrl;
  if (!resolvedUrl) {
    try {
      const t = await chrome.tabs.get(tabId);
      resolvedUrl = t?.url || t?.pendingUrl || "";
    } catch {
      resolvedUrl = "";
    }
  }
  const detachGraceMs = getDebuggerDetachGraceMs(resolvedUrl);
  let entry = debuggerPool.get(tabId);
  if (!entry) {
    entry = { attached: false, activeCount: 0, detachTimer: null };
    debuggerPool.set(tabId, entry);
  }
  if (entry.detachTimer !== null) {
    clearTimeout(entry.detachTimer);
    entry.detachTimer = null;
  }

  const debuggee = { tabId };
  let freshlyAttached = false;
  if (!entry.attached) {
    await chrome.debugger.attach(debuggee, "1.3");
    entry.attached = true;
    freshlyAttached = true;
  }
  entry.activeCount += 1;

  try {
    if (bringToFront) {
      await chrome.debugger.sendCommand(debuggee, "Page.bringToFront");
    }
    if (freshlyAttached) {
      // Wait briefly for Chrome's "started debugging this browser" infobar to settle viewport size.
      await new Promise((r) => setTimeout(r, 120));
    }
    return await fn(debuggee);
  } finally {
    entry.activeCount = Math.max(0, entry.activeCount - 1);
    if (entry.activeCount === 0) {
      entry.detachTimer = setTimeout(async () => {
        const cur = debuggerPool.get(tabId);
        if (!cur || cur.activeCount > 0) {
          return;
        }
        debuggerPool.delete(tabId);
        try {
          await chrome.debugger.detach(debuggee);
        } catch {
          // Tab may have closed or navigated; ignore detach error.
        }
      }, detachGraceMs);
    }
  }
}

async function dispatchDomKeyInMainWorld(keyCombo) {
  const parts = String(keyCombo || "").split("+").map((p) => p.trim()).filter(Boolean);
  const baseKey = parts[parts.length - 1] || "";
  if (!baseKey) return { ok: false, needsCdp: true };

  let ctrlKey = false;
  let altKey = false;
  let shiftKey = false;
  let metaKey = false;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = parts[i].toLowerCase();
    if (mod === "control" || mod === "ctrl") ctrlKey = true;
    else if (mod === "alt") altKey = true;
    else if (mod === "shift") shiftKey = true;
    else if (mod === "meta" || mod === "cmd" || mod === "command") metaKey = true;
  }

  const keyCodeMap = {
    Enter: 13, Escape: 27, Space: 32, Tab: 9, Backspace: 8, Delete: 46,
    Home: 36, End: 35, PageUp: 33, PageDown: 34,
    ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39,
    "/": 191,
  };
  const key = baseKey === "Space" ? " " : baseKey;
  const keyCode = keyCodeMap[baseKey] || (baseKey.length === 1 ? baseKey.toUpperCase().charCodeAt(0) : 0);
  const code =
    baseKey === "Space" ? "Space"
      : baseKey === "/" ? "Slash"
        : baseKey.length === 1 && /[a-z]/i.test(baseKey) ? `Key${baseKey.toUpperCase()}`
          : baseKey;

  const target =
    document.activeElement && document.activeElement !== document.body
      ? document.activeElement
      : document.querySelector("#movie_player, video") || document.body || document.documentElement;
  if (!target) return { ok: false, needsCdp: true };

  const wasFullscreen = Boolean(document.fullscreenElement);
  const wasMini = Boolean(document.querySelector(".ytp-miniplayer-active"));
  const init = { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, ctrlKey, altKey, shiftKey, metaKey };

  target.dispatchEvent(new KeyboardEvent("keydown", init));
  if (key.length === 1 && !ctrlKey && !altKey && !metaKey) {
    target.dispatchEvent(new KeyboardEvent("keypress", init));
  }
  target.dispatchEvent(new KeyboardEvent("keyup", init));

  // Verify fullscreen/miniplayer shortcuts actually took effect; otherwise request CDP fallback.
  const lower = baseKey.toLowerCase();
  if (!ctrlKey && !altKey && !metaKey && (lower === "f" || lower === "i")) {
    await new Promise((r) => setTimeout(r, 80));
    const isFullscreen = Boolean(document.fullscreenElement);
    const isMini = Boolean(document.querySelector(".ytp-miniplayer-active"));
    if (lower === "f" && isFullscreen === wasFullscreen) {
      return { ok: false, needsCdp: true };
    }
    if (lower === "i" && isMini === wasMini && document.querySelector("#movie_player")) {
      return { ok: false, needsCdp: true };
    }
  }
  return { ok: true, method: "dom_keyboard_event" };
}

async function focusTabForActivation(tab) {
  await chrome.windows.update(tab.windowId, { focused: true });
  await chrome.tabs.update(tab.id, { active: true });
}

async function cdpEvaluate(debuggee, expression) {
  return chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
    expression,
    userGesture: true,
    awaitPromise: true,
    returnByValue: true,
  });
}

async function cdpDispatchKey(debuggee, keyCombo) {
  const { baseKey, modifiers } = parseKeyCombo(keyCombo);
  const spec = CDP_KEY_MAP[baseKey] || {
    key: baseKey,
    code: baseKey.length === 1 ? `Key${baseKey.toUpperCase()}` : baseKey,
    keyCode: baseKey.length === 1 ? baseKey.toUpperCase().charCodeAt(0) : 0,
    text: modifiers === 0 && baseKey.length === 1 ? baseKey : undefined,
  };
  await chrome.debugger.sendCommand(debuggee, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
    modifiers,
    text: modifiers === 0 ? spec.text : undefined,
  });
  await chrome.debugger.sendCommand(debuggee, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
    modifiers,
  });
}

async function cdpDispatchClick(debuggee, x, y, button = "left", clickCount = 1) {
  await chrome.debugger.sendCommand(debuggee, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button,
    clickCount,
  });
  await chrome.debugger.sendCommand(debuggee, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button,
    clickCount,
  });
}

async function sendTabMessageWithEnsure(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const msg = String(err?.message || err || "");
    if (!/Receiving end does not exist/i.test(msg)) {
      throw err;
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["dom_walker.js", "action_executor.js", "task_overlay.js", "content.js"],
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

function formatOverlayLabel(action, params = {}) {
  if (action === "control_media") {
    const act = params?.action || "media";
    if (act === "set_quality" && params?.value) {
      return `HandsFree • Setting quality to ${params.value}`;
    }
    if (act === "set_speed" && params?.value) {
      return `HandsFree • Setting speed to ${params.value}`;
    }
    return `HandsFree • Media (${act})`;
  }
  const labels = {
    read_page_content: "HandsFree • Reading page",
    refresh_page_state: "HandsFree • Reading page",
    type_text: "HandsFree • Typing text",
    type_focused: "HandsFree • Typing text",
    click_element: "HandsFree • Clicking target",
    click_at: "HandsFree • Clicking target",
    inspect_ax_tree: "HandsFree • Inspecting page",
    act_on_ax_node: "HandsFree • Interacting",
    capture_viewport: "HandsFree • Capturing view",
    scroll_page: "HandsFree • Scrolling",
    hover_at: "HandsFree • Hovering",
    press_key: "HandsFree • Pressing key",
  };
  return labels[action] || "HandsFree • Working";
}

async function beginTabOverlay(tabId, label) {
  if (typeof tabId !== "number") {
    return;
  }
  const cfg = await getConfig();
  if (!cfg.showOverlay) {
    return;
  }
  const nextCount = (activeOverlayTasks.get(tabId) || 0) + 1;
  activeOverlayTasks.set(tabId, nextCount);
  const text = label || "HandsFree";
  await syncActionBadgeAndStorage(true, text);
  try {
    await sendTabMessageWithEnsure(tabId, {
      type: "SKYDIVE_OVERLAY",
      active: true,
      label: text,
    });
  } catch {
    // Ignore restricted pages or closed tabs.
  }
}

async function endTabOverlay(tabId) {
  if (typeof tabId !== "number") {
    return;
  }
  const nextCount = Math.max(0, (activeOverlayTasks.get(tabId) || 1) - 1);
  if (nextCount === 0) {
    activeOverlayTasks.delete(tabId);
    if (aiThinkingState.active && aiThinkingState.tabId === tabId) {
      await syncActionBadgeAndStorage(true, aiThinkingState.label);
      try {
        await sendTabMessageWithEnsure(tabId, {
          type: "SKYDIVE_OVERLAY",
          active: true,
          label: aiThinkingState.label,
        });
      } catch {
        // Ignore restricted/closed tabs.
      }
      return;
    }
    await syncActionBadgeAndStorage(activeOverlayTasks.size > 0 || aiThinkingState.active, aiThinkingState.active ? aiThinkingState.label : "Idle");
    try {
      await chrome.tabs.sendMessage(tabId, {
        type: "SKYDIVE_OVERLAY",
        active: false,
      });
    } catch {
      // Ignore closed/restricted tabs.
    }
  } else {
    activeOverlayTasks.set(tabId, nextCount);
  }
}

async function setOverlaySuspended(tabId, suspended) {
  if (typeof tabId !== "number") {
    return;
  }
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: "SKYDIVE_OVERLAY",
      suspended: Boolean(suspended),
    });
  } catch {
    // Ignore closed/restricted tabs.
  }
}

let lastReplyPillState = null;

async function getTargetTabIdForReplyPill() {
  try {
    const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (typeof activeTabs?.[0]?.id === "number") return activeTabs[0].id;
  } catch {
    // Fallback to graph active tab.
  }
  const graphTabId = graphManager.graph.active_tab_id;
  return typeof graphTabId === "number" ? graphTabId : null;
}

async function sendReplyPillToActiveTab(payload = {}) {
  const hide = Boolean(payload.hide);
  lastReplyPillState = hide ? null : { ...payload, updatedAt: Date.now() };
  const tabId = await getTargetTabIdForReplyPill();
  if (typeof tabId !== "number") return;
  let theme = "dark";
  try {
    const cfg = await getConfig();
    theme = cfg.theme === "light" ? "light" : "dark";
  } catch {
    // Default to dark theme.
  }
  try {
    if (hide) {
      await chrome.tabs.sendMessage(tabId, {
        type: "SKYDIVE_REPLY_PILL",
        hide: true,
      });
    } else {
      await sendTabMessageWithEnsure(tabId, {
        type: "SKYDIVE_REPLY_PILL",
        payload: { ...payload, theme },
      });
    }
  } catch {
    // Ignore restricted pages (chrome://, Web Store) or closed tabs.
  }
}

async function flushTabSnapshot(tabId, waitMs = 0) {
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  try {
    const refreshRes = await sendTabMessageWithEnsure(tabId, { type: "refresh_page_state" });
    if (refreshRes?.snapshot) {
      sendLocalEvent("page_snapshot", refreshRes.snapshot, tabId);
    }
    return refreshRes?.data?.focused_input ?? null;
  } catch {
    return null;
  }
}

/**
 * Forward a DOM action to a specific tab's content script.
 */
export async function forwardPageAction(tabId, action, params = {}) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return makeActionResult(
      false,
      "ERR_TAB_NOT_FOUND",
      `Tab ${tabId} was closed or does not exist.`
    );
  }

  const url = tab.url || tab.pendingUrl || "";
  if (isRestrictedUrl(url)) {
    return makeActionResult(
      false,
      "ERR_RESTRICTED_PAGE",
      `Cannot execute page action on restricted URL: ${url}`
    );
  }

  await beginTabOverlay(tabId, formatOverlayLabel(action, params));
  try {
    // Dedicated 3-tier privacy-first overlay dismiss path (zero overhead on regular actions).
    if (action === "click_element" && params?.dismiss_overlay === true) {
      let spawnedPopupTabId = null;
      const onCreatedPopup = (createdTab) => {
        if (createdTab && createdTab.openerTabId === tabId && typeof createdTab.id === "number") {
          spawnedPopupTabId = createdTab.id;
        }
      };
      chrome.tabs?.onCreated?.addListener?.(onCreatedPopup);
      try {
        const checkPopupTrap = async () => {
          if (spawnedPopupTabId !== null) return spawnedPopupTabId;
          await new Promise((r) => setTimeout(r, 400));
          return spawnedPopupTabId;
        };

        // Tier 1: DOM & Open Shadow DOM privacy-first click
        const tier1 = await sendTabMessageWithEnsure(tabId, {
          type: "exec_action",
          action: "dismiss_overlay",
          params: {},
        });
        const t1Data = tier1?.data || {};
        if (t1Data.dismissed) {
          const popupId = await checkPopupTrap();
          if (popupId !== null) {
            return makeActionResult(
              false,
              "ERR_ELEMENT_NOT_INTERACTABLE",
              "Dismiss click spawned an ad popup tab; stopping retries.",
              { dismissed: false, spawnedPopupTab: true, popupTabId: popupId }
            );
          }
          return tier1;
        }
        // Conditional Escape guard: NEVER fire Escape when no active overlay is confirmed present.
        if (!t1Data.overlayPresent) {
          return makeActionResult(true, null, null, {
            dismissed: false,
            overlayPresent: false,
            reason: "no_active_overlay",
          });
        }

        const cfg = await getConfig();
        if (cfg.enableCdp && chrome.debugger) {
          // Tier 2: Conditional trusted CDP Escape (only when overlay was confirmed present)
          if (t1Data.needsEscape !== false) {
            try {
              await withDebugger(tabId, async (debuggee) => {
                await cdpDispatchKey(debuggee, "Escape");
              }, { tabUrl: url });
              await new Promise((r) => setTimeout(r, 80));
              const afterEsc = await sendTabMessageWithEnsure(tabId, {
                type: "exec_action",
                action: "dismiss_overlay",
                params: { checkOnly: true },
              });
              if (!afterEsc?.data?.overlayPresent) {
                return makeActionResult(true, null, null, {
                  dismissed: true,
                  overlayPresent: false,
                  method: "cdp_escape",
                });
              }
            } catch (escErr) {
              console.warn(`${LOG_PREFIX} Overlay Tier 2 CDP Escape failed:`, escErr);
            }
          }

          // Tier 3: Cross-origin iframe / closed Shadow DOM fallback via CDP pierce
          try {
            const pierceRes = await withDebugger(tabId, async (debuggee) => {
              const axTree = await chrome.debugger
                .sendCommand(debuggee, "Accessibility.getFullAXTree", {})
                .catch(() => null);
              const closeRe =
                /(\bclose\b|\bdismiss\b|\bskip\b|\bnot now\b|\bno thanks\b|\breject all\b|\breject\b|\bdecline\b|×|✕|✖)/i;
              const nodes = axTree?.nodes || [];
              let bestNode = null;
              for (const n of nodes) {
                if (n?.ignored) continue;
                const role = String(n?.role?.value || "").toLowerCase();
                if (role !== "button" && role !== "link") continue;
                const name = String(n?.name?.value || "").trim();
                if (!name || !closeRe.test(name)) continue;
                if (typeof n.backendDOMNodeId === "number") {
                  bestNode = { backendDOMNodeId: n.backendDOMNodeId, name };
                  if (/^(close|dismiss|reject all|×|✕)$/i.test(name)) break;
                }
              }
              if (!bestNode) return { clicked: false };
              const box = await chrome.debugger
                .sendCommand(debuggee, "DOM.getBoxModel", {
                  backendNodeId: bestNode.backendDOMNodeId,
                })
                .catch(() => null);
              const content = box?.model?.content;
              if (!Array.isArray(content) || content.length < 8) return { clicked: false };
              const cx = Math.round((content[0] + content[2] + content[4] + content[6]) / 4);
              const cy = Math.round((content[1] + content[3] + content[5] + content[7]) / 4);
              await chrome.debugger.sendCommand(debuggee, "Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: cx,
                y: cy,
                button: "left",
                clickCount: 1,
              });
              await chrome.debugger.sendCommand(debuggee, "Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x: cx,
                y: cy,
                button: "left",
                clickCount: 1,
              });
              return { clicked: true, label: bestNode.name, x: cx, y: cy };
            }, { tabUrl: url });

            if (pierceRes?.clicked) {
              const popupId = await checkPopupTrap();
              if (popupId !== null) {
                return makeActionResult(
                  false,
                  "ERR_ELEMENT_NOT_INTERACTABLE",
                  "Dismiss click spawned an ad popup tab; stopping retries.",
                  { dismissed: false, spawnedPopupTab: true, popupTabId: popupId }
                );
              }
              await new Promise((r) => setTimeout(r, 80));
              const afterPierce = await sendTabMessageWithEnsure(tabId, {
                type: "exec_action",
                action: "dismiss_overlay",
                params: { checkOnly: true },
              });
              return makeActionResult(true, null, null, {
                dismissed: !afterPierce?.data?.overlayPresent,
                overlayPresent: Boolean(afterPierce?.data?.overlayPresent),
                clickedLabel: pierceRes.label,
                method: "cdp_pierce_click",
              });
            }
          } catch (pierceErr) {
            console.warn(`${LOG_PREFIX} Overlay Tier 3 CDP pierce failed:`, pierceErr);
          }
        }

        return makeActionResult(false, "ERR_ELEMENT_NOT_INTERACTABLE", "Could not dismiss active overlay.", {
          dismissed: false,
          overlayPresent: true,
          overlayKind: t1Data.overlayKind || "modal",
        });
      } finally {
        chrome.tabs?.onCreated?.removeListener?.(onCreatedPopup);
      }
    }

    const response = await sendTabMessageWithEnsure(tabId, {
      type: "exec_action",
      action,
      params,
    });
    if (
      action === "type_text" &&
      params?.press_enter &&
      response?.success &&
      !response?.data?.form_submitted
    ) {
      try {
        await withDebugger(tabId, (debuggee) => cdpDispatchKey(debuggee, "Enter"));
        response.data = { ...(response.data || {}), cdp_enter_dispatched: true };
      } catch (cdpErr) {
        console.warn(`${LOG_PREFIX} CDP Enter fallback failed:`, cdpErr);
      }
    }
    // Step B: CDP fallback only when instant DOM scroll did not move (zero 180ms wait or double-scroll).
    if (action === "scroll_page" && response?.success && response?.data?.moved === false) {
      const isSnap = Boolean(response?.data?.is_snap);
      const dir = String(params?.direction || "down").toLowerCase();
      const cfg = await getConfig();
      if (cfg.enableCdp && chrome.debugger) {
        try {
          await withDebugger(tabId, async (debuggee) => {
            if (isSnap && (dir === "down" || dir === "next" || dir === "up" || dir === "previous")) {
              const key = dir === "up" || dir === "previous" ? "ArrowUp" : "ArrowDown";
              await cdpDispatchKey(debuggee, key);
              response.data = { ...(response.data || {}), moved: true, method: `cdp_key_${key}` };
              return;
            }
            const vpRes = await cdpEvaluate(
              debuggee,
              `({ w: window.innerWidth || 1280, h: window.innerHeight || 720 })`
            );
            const vp = vpRes?.result?.value || { w: 1280, h: 720 };
            const target = String(params?.target || "auto").toLowerCase();
            const x =
              target === "sidebar"
                ? Math.round(vp.w * 0.14)
                : Math.round(vp.w * 0.5);
            const y = Math.round(vp.h * 0.5);
            const wheelAmount = isSnap ? Math.round(vp.h * 0.92) : params?.amount || 600;
            const wheelDir = dir === "next" ? "down" : dir === "previous" ? "up" : dir;
            const wheelEvent = buildMouseWheelEvent({
              x,
              y,
              direction: wheelDir,
              amount: wheelAmount,
            });
            await chrome.debugger.sendCommand(debuggee, "Input.dispatchMouseEvent", wheelEvent);
            response.data = { ...(response.data || {}), moved: true, method: "cdp_mouse_wheel" };
          });
        } catch (wheelErr) {
          console.warn(`${LOG_PREFIX} CDP scroll fallback failed:`, wheelErr);
        }
      }
    }
    return response || makeActionResult(false, "ERR_TIMEOUT", "Empty content script response.");
  } catch (error) {
    return makeActionResult(
      false,
      "ERR_STALE_ELEMENT",
      error?.message || "Content script unreachable."
    );
  } finally {
    await endTabOverlay(tabId);
  }
}

async function executeMediaControlInMainWorld(mediaAction, rawValue, baseVolumePct = null) {
  const req = String(rawValue ?? "").trim();
  const reqLower = req.toLowerCase();

  const getPrimaryVideo = () => {
    const vpW = window.innerWidth || 1280;
    const vpH = window.innerHeight || 720;
    const measured = Array.from(document.querySelectorAll("video"))
      .map((v) => {
        const r = v.getBoundingClientRect();
        const visible = r.width > 0 && r.height > 0;
        const inVp = visible && r.right > 0 && r.bottom > 0 && r.left < vpW && r.top < vpH;
        const interW = Math.max(0, Math.min(vpW, r.right) - Math.max(0, r.left));
        const interH = Math.max(0, Math.min(vpH, r.bottom) - Math.max(0, r.top));
        const centerY = r.top + r.height / 2;
        const distNorm = Math.min(1.5, Math.abs(centerY - vpH / 2) / Math.max(1, vpH / 2));
        const centerWeight = Math.max(0.15, 1.15 - distNorm * 0.75);
        const playing = !v.paused && !v.ended && v.readyState >= 2;
        return { v, r, area: r.width * r.height, score: interW * interH * centerWeight, visible, inVp, playing };
      })
      .filter((x) => x.visible);
    if (measured.length === 0) return null;
    const playingInVp = measured.filter((x) => x.inVp && x.playing).sort((a, b) => b.score - a.score);
    if (playingInVp.length > 0) return playingInVp[0].v;
    const largeInVp = measured
      .filter((x) => x.inVp && x.r.width >= 160 && x.r.height >= 90)
      .sort((a, b) => b.score - a.score);
    if (largeInVp.length > 0) return largeInVp[0].v;
    measured.sort((a, b) => b.area - a.area);
    return measured[0].v;
  };

  const getYtPlayer = (video) => {
    if (!/(^|\.)(youtube\.com|youtu\.be)$/i.test(location.hostname)) return null;
    return (
      video?.closest?.(".html5-video-player, #shorts-player, #movie_player") ||
      document.querySelector("#shorts-player, #movie_player, .html5-video-player") ||
      null
    );
  };

  const findActiveCardMuteBtn = (video) => {
    const muteRe = /\b(mute|unmute|audio|sound|volume)\b/i;
    const excludeRe = /\b(original audio|audio page|use audio|soundtrack|audio clip)\b/i;
    const vpW = window.innerWidth || 1280;
    const vpH = window.innerHeight || 720;
    let node = video?.parentElement || null;
    for (let depth = 0; node && node !== document.body && node !== document.documentElement && depth < 10; depth += 1) {
      const nr = node.getBoundingClientRect();
      if (nr.width > vpW * 1.15 && nr.height > vpH * 1.15 && depth > 2) break;
      const btns = node.querySelectorAll('button, [role="button"]');
      for (const btn of btns) {
        if (btn.tagName === "A") continue;
        const aria = btn.getAttribute("aria-label") || "";
        const title = btn.getAttribute("title") || "";
        const svgTitle = btn.querySelector("svg title")?.textContent || "";
        const svgAria = btn.querySelector("svg[aria-label]")?.getAttribute("aria-label") || "";
        const label = `${aria} ${title} ${svgTitle} ${svgAria}`.replace(/\s+/g, " ").trim();
        if (!label || excludeRe.test(label) || !muteRe.test(label)) continue;
        const br = btn.getBoundingClientRect();
        if (br.width > 0 && br.height > 0 && br.bottom > 0 && br.top < vpH) {
          return btn;
        }
      }
      node = node.parentElement;
    }
    return null;
  };

  const clickNativeButton = (btn) => {
    if (!btn) return false;
    try {
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
      btn.click();
      return true;
    } catch {
      try { btn.click(); return true; } catch { return false; }
    }
  };

  const readMuteState = (video, ytPlayer) => {
    if (ytPlayer && typeof ytPlayer.isMuted === "function") {
      try { return Boolean(ytPlayer.isMuted()); } catch {}
    }
    return Boolean(video?.muted);
  };

  if (mediaAction === "set_quality") {
    const labelMap = {
      "2160p": "hd2160",
      "4k": "hd2160",
      "1440p": "hd1440",
      "2k": "hd1440",
      "1080p": "hd1080",
      "720p": "hd720",
      "480p": "large",
      "360p": "medium",
      "240p": "small",
      "144p": "tiny",
      auto: "auto",
      default: "auto",
    };
    const order = ["hd2160", "hd1440", "hd1080", "hd720", "large", "medium", "small", "tiny"];
    const player = document.querySelector(".html5-video-player, #movie_player");
    if (
      player &&
      typeof player.getAvailableQualityLevels === "function" &&
      typeof player.setPlaybackQualityRange === "function"
    ) {
      const rawAvail = player.getAvailableQualityLevels() || [];
      const avail = rawAvail.filter((q) => q && q !== "auto");
      const prev = typeof player.getPlaybackQuality === "function" ? player.getPlaybackQuality() : null;
      if (avail.length > 0) {
        let target = null;
        if (reqLower === "auto" || reqLower === "default") {
          target = "auto";
        } else if (reqLower === "highest" || reqLower === "max" || reqLower === "best") {
          target = avail[0];
        } else if (reqLower === "lowest" || reqLower === "min") {
          target = avail[avail.length - 1];
        } else if (reqLower === "higher" || reqLower === "up" || reqLower === "increase") {
          const curIdx = avail.indexOf(prev);
          target = curIdx > 0 ? avail[curIdx - 1] : avail[0];
        } else if (reqLower === "lower" || reqLower === "down" || reqLower === "decrease") {
          const curIdx = avail.indexOf(prev);
          target = curIdx >= 0 && curIdx < avail.length - 1 ? avail[curIdx + 1] : avail[avail.length - 1];
        } else {
          const mapped = labelMap[reqLower] || reqLower;
          if (avail.includes(mapped)) {
            target = mapped;
          } else {
            const wantRank = order.indexOf(mapped);
            if (wantRank >= 0) {
              let best = avail[0];
              let bestDist = 999;
              for (const q of avail) {
                const r = order.indexOf(q);
                if (r >= 0 && Math.abs(r - wantRank) < bestDist) {
                  bestDist = Math.abs(r - wantRank);
                  best = q;
                }
              }
              target = best;
            } else {
              target = avail[0];
            }
          }
        }
        if (target === "auto") {
          player.setPlaybackQualityRange("auto");
          if (typeof player.setPlaybackQuality === "function") player.setPlaybackQuality("default");
        } else {
          player.setPlaybackQualityRange(target, target);
          if (typeof player.setPlaybackQuality === "function") player.setPlaybackQuality(target);
        }
        const after = typeof player.getPlaybackQuality === "function" ? player.getPlaybackQuality() : target;
        return {
          ok: true,
          requested: reqLower || "highest",
          previous_quality: prev,
          applied_quality: after || target,
          available_qualities: rawAvail,
          method: "player_api",
        };
      }
    }

    const allowPremium = reqLower.includes("premium");
    const container = player || getPrimaryVideo();
    if (container) {
      const pr = container.getBoundingClientRect();
      container.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, clientX: pr.left + 20, clientY: pr.top + 20 })
      );
    }
    const settingsBtn = document.querySelector(
      '.ytp-settings-button, [aria-label*="Settings" i], [aria-label*="Quality" i]'
    );
    if (!settingsBtn) return { ok: false, error: "No player settings/quality button found." };
    settingsBtn.click();
    await new Promise((r) => setTimeout(r, 150));

    const menuItems = Array.from(
      document.querySelectorAll('.ytp-menuitem, [role="menuitem"], [role="menuitemradio"]')
    );
    const qItem = menuItems.find((el) => /quality/i.test(el.textContent || ""));
    if (qItem) {
      qItem.click();
      await new Promise((r) => setTimeout(r, 150));
    }

    const options = Array.from(
      document.querySelectorAll('.ytp-quality-menu .ytp-menuitem, [role="menuitemradio"], [role="menuitem"]')
    ).filter((el) => {
      const t = (el.textContent || "").trim();
      if (!t) return false;
      if (!allowPremium && /premium/i.test(t)) return false;
      return /\d+p|auto|high|low/i.test(t);
    });
    if (options.length === 0) {
      settingsBtn.click();
      return { ok: false, error: "No quality options found in settings menu." };
    }
    let chosen = options[0];
    if (reqLower === "lowest" || reqLower === "min") {
      chosen = options[options.length - 1];
    } else if (reqLower === "auto") {
      chosen = options.find((o) => /auto/i.test(o.textContent || "")) || options[options.length - 1];
    } else if (/\d+p/i.test(reqLower)) {
      const num = reqLower.match(/\d+/)?.[0];
      chosen = options.find((o) => (o.textContent || "").includes(`${num}p`)) || options[0];
    }
    const chosenLabel = (chosen.textContent || "").trim();
    chosen.click();
    await new Promise((r) => setTimeout(r, 100));
    if (settingsBtn.getAttribute("aria-expanded") === "true") {
      settingsBtn.click();
    }
    return {
      ok: true,
      requested: reqLower || "highest",
      applied_quality: chosenLabel,
      available_qualities: options.map((o) => (o.textContent || "").trim()),
      method: "settings_menu",
    };
  }

  if (mediaAction === "set_speed") {
    const v = getPrimaryVideo();
    if (!v) return { ok: false, error: "No visible video element found." };
    const prev = v.playbackRate || 1.0;
    let next = prev;
    if (reqLower === "faster" || reqLower === "up" || reqLower === "increase") next = prev + 0.25;
    else if (reqLower === "slower" || reqLower === "down" || reqLower === "decrease") next = prev - 0.25;
    else if (reqLower === "normal" || reqLower === "reset") next = 1.0;
    else {
      const parsed = parseFloat(reqLower.replace("x", ""));
      if (Number.isNaN(parsed)) return { ok: false, error: `Invalid speed value: ${reqLower}` };
      next = parsed;
    }
    next = Math.max(0.25, Math.min(4.0, Math.round(next * 100) / 100));
    v.playbackRate = next;
    const player = document.querySelector(".html5-video-player, #movie_player");
    if (player && typeof player.setPlaybackRate === "function") {
      try {
        player.setPlaybackRate(next);
      } catch {}
    }
    return { ok: true, previous_speed: prev, playback_rate: v.playbackRate };
  }

  if (mediaAction === "seek") {
    const v = getPrimaryVideo();
    if (!v) return { ok: false, error: "No visible video element found." };
    const prev = v.currentTime || 0;
    let target = prev;
    if (/^[+-]\d+(\.\d+)?$/.test(req)) {
      target = prev + parseFloat(req);
    } else if (/^\d+:\d{1,2}(:\d{1,2})?$/.test(req)) {
      const parts = req.split(":").map(Number);
      target = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
    } else {
      const abs = parseFloat(req);
      if (Number.isNaN(abs)) return { ok: false, error: `Invalid seek value: ${req}` };
      target = abs;
    }
    const maxDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : target;
    target = Math.max(0, Math.min(target, maxDur));
    v.currentTime = target;
    return { ok: true, previous_time: Math.round(prev * 10) / 10, current_time: Math.round(v.currentTime * 10) / 10 };
  }

  if (mediaAction === "set_volume" || mediaAction === "volume_up" || mediaAction === "volume_down") {
    const v = getPrimaryVideo();
    if (!v) return { ok: false, error: "No visible video element found." };
    const ytPlayer = getYtPlayer(v);
    const livePct =
      ytPlayer && typeof ytPlayer.getVolume === "function"
        ? Math.round(Number(ytPlayer.getVolume()) || 0)
        : Math.round((v.volume ?? 1) * 100);
    const prevPct =
      Number.isFinite(baseVolumePct) && baseVolumePct >= 0
        ? Math.round(baseVolumePct)
        : livePct;
    let nextPct = prevPct;
    if (mediaAction === "volume_up" || reqLower === "up" || reqLower === "louder" || reqLower === "increase") {
      nextPct = prevPct + 15;
    } else if (mediaAction === "volume_down" || reqLower === "down" || reqLower === "quieter" || reqLower === "decrease") {
      nextPct = prevPct - 15;
    } else {
      const parsed = parseFloat(reqLower.replace("%", ""));
      if (Number.isNaN(parsed)) return { ok: false, error: `Invalid volume value: ${reqLower}` };
      nextPct = parsed;
    }
    nextPct = Math.max(0, Math.min(100, Math.round(nextPct)));

    // Tier 1: YouTube / Shorts Player API
    if (ytPlayer && typeof ytPlayer.setVolume === "function") {
      try {
        if (nextPct > 0 && readMuteState(v, ytPlayer) && typeof ytPlayer.unMute === "function") {
          ytPlayer.unMute();
        } else if (nextPct === 0 && typeof ytPlayer.mute === "function") {
          ytPlayer.mute();
        }
        ytPlayer.setVolume(nextPct);
        return {
          ok: true,
          previous_volume: prevPct,
          volume: nextPct,
          muted: readMuteState(v, ytPlayer),
          method: "youtube_player_api",
        };
      } catch {}
    }

    // Tier 2: Unmute via active SPA native button before raising volume from muted
    if (nextPct > 0 && v.muted) {
      const muteBtn = findActiveCardMuteBtn(v);
      if (muteBtn) {
        clickNativeButton(muteBtn);
        if (v.muted) await new Promise((r) => setTimeout(r, 20));
      }
    }

    // Tier 3: Plain HTML5 volume + volumechange event
    v.volume = nextPct / 100;
    if (nextPct > 0 && v.muted) v.muted = false;
    v.dispatchEvent(new Event("volumechange", { bubbles: true }));
    return { ok: true, previous_volume: prevPct, volume: nextPct, muted: v.muted, method: "html5_volumechange" };
  }

  if (mediaAction === "captions") {
    const subBtn = document.querySelector('.ytp-subtitles-button, [aria-label*="Subtitles" i], [aria-label*="Captions" i]');
    const mode = reqLower || "toggle";
    if (subBtn) {
      const pressed = subBtn.getAttribute("aria-pressed") === "true";
      const shouldClick = mode === "toggle" || (mode === "on" && !pressed) || (mode === "off" && pressed);
      if (shouldClick) subBtn.click();
      return { ok: true, captions_on: subBtn.getAttribute("aria-pressed") === "true", method: "subtitle_button" };
    }
    const v = document.querySelector("video");
    if (!v || !v.textTracks || v.textTracks.length === 0) {
      return { ok: false, error: "No captions or subtitles available on this video." };
    }
    const tracks = Array.from(v.textTracks);
    const anyShowing = tracks.some((t) => t.mode === "showing");
    const targetMode = mode === "on" ? "showing" : mode === "off" ? "disabled" : anyShowing ? "disabled" : "showing";
    tracks[0].mode = targetMode;
    return { ok: true, captions_on: targetMode === "showing", method: "text_tracks" };
  }

  if (mediaAction === "fullscreen") {
    if (document.fullscreenElement) return { ok: true, fullscreen: true, method: "already_fullscreen" };
    const target = document.querySelector("#movie_player") || getPrimaryVideo();
    let error = null;
    if (target && target.requestFullscreen) {
      try {
        await target.requestFullscreen();
      } catch (e) {
        error = e?.message || String(e);
      }
    }
    if (document.fullscreenElement) return { ok: true, fullscreen: true, method: "requestFullscreen" };
    const btn = document.querySelector('.ytp-fullscreen-button, [aria-label*="fullscreen" i], [title*="fullscreen" i]');
    if (btn) {
      btn.click();
      await new Promise((r) => setTimeout(r, 80));
      if (document.fullscreenElement) return { ok: true, fullscreen: true, method: "button_click" };
    }
    return { ok: false, fullscreen: false, error: error || "Fullscreen verification failed." };
  }

  if (mediaAction === "exit_fullscreen") {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    }
    return { ok: !Boolean(document.fullscreenElement), fullscreen: Boolean(document.fullscreenElement), method: "exitFullscreen" };
  }

  if (mediaAction === "minimize") {
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {}
    }
    const isYouTube =
      /(^|\.)youtube\.com$/i.test(location.hostname) ||
      Boolean(document.querySelector("#movie_player, .html5-video-player"));
    if (document.querySelector(".ytp-miniplayer-active")) {
      return { ok: true, method: "button", already_active: true };
    }
    const ytMiniBtn = document.querySelector(".ytp-miniplayer-button");
    if (ytMiniBtn) {
      const rect = ytMiniBtn.getBoundingClientRect();
      const style = getComputedStyle(ytMiniBtn);
      if (rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden") {
        ytMiniBtn.click();
        await new Promise((r) => setTimeout(r, 100));
        if (document.querySelector(".ytp-miniplayer-active")) {
          return { ok: true, method: "button" };
        }
      }
    }
    if (isYouTube) {
      return {
        ok: false,
        needsFallback: true,
        isYouTube: true,
        error: "YouTube miniplayer button did not activate.",
      };
    }
    if (document.pictureInPictureElement) {
      return { ok: true, method: "pip", already_active: true };
    }
    const v = getPrimaryVideo();
    if (v && typeof v.requestPictureInPicture === "function" && !v.disablePictureInPicture) {
      try {
        await v.requestPictureInPicture();
        if (document.pictureInPictureElement) {
          return { ok: true, method: "pip" };
        }
      } catch (e) {
        return {
          ok: false,
          needsFallback: true,
          isYouTube: false,
          error: e?.message || String(e),
        };
      }
      return {
        ok: false,
        needsFallback: true,
        isYouTube: false,
        error: "Picture-in-Picture did not activate.",
      };
    }
    return { ok: false, error: "Minimize / Picture-in-Picture unavailable on this page." };
  }

  if (mediaAction === "restore") {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
      return { ok: !Boolean(document.pictureInPictureElement), method: "exit_picture_in_picture" };
    }
    const expandBtn = document.querySelector(".ytp-miniplayer-expand-watch-page-button");
    if (expandBtn) {
      expandBtn.click();
      return { ok: true, method: "yt_expand_button" };
    }
    return { ok: false, error: "No minimized player to restore." };
  }

  if (mediaAction === "theater") {
    const btn = document.querySelector(".ytp-size-button");
    if (btn) {
      btn.click();
      return { ok: true, method: "yt_size_button" };
    }
    return { ok: false, error: "Theater mode button not found." };
  }

  const v = getPrimaryVideo();
  if (!v) return { ok: false, error: "No visible video element found." };
  const ytPlayer = getYtPlayer(v);

  if (mediaAction === "play") {
    if (ytPlayer && typeof ytPlayer.playVideo === "function") {
      try { ytPlayer.playVideo(); return { ok: true, paused: false, muted: readMuteState(v, ytPlayer), method: "youtube_player_api" }; } catch {}
    }
    await v.play();
    return { ok: true, paused: v.paused, muted: v.muted, method: "html5" };
  }
  if (mediaAction === "pause") {
    if (ytPlayer && typeof ytPlayer.pauseVideo === "function") {
      try { ytPlayer.pauseVideo(); return { ok: true, paused: true, muted: readMuteState(v, ytPlayer), method: "youtube_player_api" }; } catch {}
    }
    v.pause();
    return { ok: true, paused: v.paused, muted: v.muted, method: "html5" };
  }
  if (mediaAction === "toggle" || mediaAction === "toggle_play") {
    if (v.paused) {
      if (ytPlayer && typeof ytPlayer.playVideo === "function") {
        try { ytPlayer.playVideo(); return { ok: true, paused: false, muted: readMuteState(v, ytPlayer), method: "youtube_player_api" }; } catch {}
      }
      await v.play();
    } else {
      if (ytPlayer && typeof ytPlayer.pauseVideo === "function") {
        try { ytPlayer.pauseVideo(); return { ok: true, paused: true, muted: readMuteState(v, ytPlayer), method: "youtube_player_api" }; } catch {}
      }
      v.pause();
    }
    return { ok: true, paused: v.paused, muted: v.muted, method: "html5" };
  }
  if (mediaAction === "mute" || mediaAction === "unmute") {
    const wantMuted = mediaAction === "mute";
    const curMuted = readMuteState(v, ytPlayer);
    // Idempotent: no-op if already in desired mute state
    if (curMuted === wantMuted) {
      return { ok: true, muted: curMuted, unchanged: true, method: "idempotent_noop" };
    }
    // Tier 1: YouTube / Shorts Player API
    if (ytPlayer && typeof ytPlayer.mute === "function" && typeof ytPlayer.unMute === "function") {
      try {
        if (wantMuted) ytPlayer.mute();
        else ytPlayer.unMute();
        return { ok: true, muted: readMuteState(v, ytPlayer), method: "youtube_player_api" };
      } catch {}
    }
    // Tier 2: SPA active-card native Mute/Unmute button
    const muteBtn = findActiveCardMuteBtn(v);
    if (muteBtn) {
      clickNativeButton(muteBtn);
      if (v.muted !== wantMuted) await new Promise((r) => setTimeout(r, 20));
      if (v.muted === wantMuted) {
        return { ok: true, muted: v.muted, method: "native_button" };
      }
    }
    // Tier 3: Plain HTML5 fallback + volumechange event
    v.muted = wantMuted;
    v.dispatchEvent(new Event("volumechange", { bubbles: true }));
    return { ok: true, muted: v.muted, method: "html5_volumechange" };
  }
  return { ok: false, error: `Unsupported media action: ${mediaAction}` };
}

/**
 * Execute a browser-level action locally via Chrome tabs/windows APIs.
 */
export async function executeBrowserAction(action, params = {}) {
  try {
    if (action === "create_new_tab") {
      const targetUrl = typeof params.url === "string" ? params.url.trim() : "";
      const active = params.active ?? true;
      const forceNew = params.force_new === true;
      const lowerTarget = targetUrl.toLowerCase();
      const isBlankTarget =
        !targetUrl ||
        lowerTarget === "about:blank" ||
        lowerTarget.startsWith("chrome://newtab") ||
        lowerTarget.startsWith("edge://newtab");
      let tab = null;
      let reused = false;

      // Smart existing-tab reuse: switch to an already-open tab for bare sites or exact URLs
      // unless the caller explicitly passed force_new: true or requested a blank new tab.
      if (targetUrl && !forceNew && !isBlankTarget) {
        try {
          const match = await findMatchingOpenTab({ url: targetUrl });
          if (match && typeof match.id === "number") {
            let liveTab = null;
            try {
              liveTab = await chrome.tabs.get(match.id);
            } catch {
              await initTabObserver({ forceHydrate: true });
            }
            if (liveTab && typeof liveTab.id === "number") {
              await chrome.windows.update(liveTab.windowId, { focused: true });
              const activated = await chrome.tabs.update(liveTab.id, { active: true });
              const openTabs = await getCompactTabSnapshot({ maxTabs: 20 });
              const resolvedUrl = activated?.url || activated?.pendingUrl || liveTab.url || targetUrl;
              const position = (typeof activated?.index === "number" ? activated.index : liveTab.index || 0) + 1;
              graphManager.upsertTab({
                tab_id: liveTab.id,
                window_id: liveTab.windowId,
                index: typeof liveTab.index === "number" ? liveTab.index : 0,
                title: activated?.title || liveTab.title || resolvedUrl,
                url: resolvedUrl,
                active: true,
                status: "complete",
                restricted: isRestrictedUrl(resolvedUrl),
                last_updated_ms: Date.now(),
              });
              graphManager.graph.active_window_id = liveTab.windowId;
              graphManager.setActiveTab(liveTab.id, liveTab.windowId);
              return makeActionResult(true, null, null, {
                switchedExisting: true,
                tabId: liveTab.id,
                tab_id: liveTab.id,
                window_id: liveTab.windowId,
                position,
                title: activated?.title || liveTab.title || "",
                url: resolvedUrl,
                open_tabs: openTabs,
              });
            }
          }
        } catch {
          // Fall through to blank-tab reuse / chrome.tabs.create
        }
      }

      // Reuse the current blank/new tab when asked to open a URL in a new tab.
      if (targetUrl && active && !forceNew && !isBlankTarget) {
        try {
          const [curTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          const curUrl = (curTab?.url || curTab?.pendingUrl || "").toLowerCase();
          const isBlankNewTab =
            !curUrl ||
            curUrl === "about:blank" ||
            curUrl.startsWith("chrome://newtab") ||
            curUrl.startsWith("edge://newtab");
          if (curTab && typeof curTab.id === "number" && isBlankNewTab) {
            tab = await chrome.tabs.update(curTab.id, { url: targetUrl, active: true });
            reused = true;
          }
        } catch {
          // Fall through to chrome.tabs.create
        }
      }

      if (!tab) {
        const createProps = { active };
        if (targetUrl) {
          createProps.url = targetUrl;
        }
        tab = await chrome.tabs.create(createProps);
      }

      // Immediately sync GraphManager so follow-up commands always target this tab.
      if (tab && typeof tab.id === "number") {
        const resolvedUrl = tab.pendingUrl || tab.url || targetUrl || "";
        graphManager.upsertTab({
          tab_id: tab.id,
          window_id: tab.windowId,
          index: typeof tab.index === "number" ? tab.index : 0,
          title: tab.title || resolvedUrl || "New Tab",
          url: resolvedUrl,
          active: Boolean(tab.active ?? active),
          status: tab.status === "loading" ? "loading" : "complete",
          restricted: isRestrictedUrl(resolvedUrl),
          last_updated_ms: Date.now(),
        });
        if (tab.active ?? active) {
          graphManager.graph.active_window_id = tab.windowId;
          graphManager.setActiveTab(tab.id, tab.windowId);
        }
      }

      return makeActionResult(true, null, null, {
        tab_id: tab.id,
        window_id: tab.windowId,
        position: (typeof tab.index === "number" ? tab.index : 0) + 1,
        url: tab.pendingUrl || tab.url || targetUrl || "",
        reused_blank_tab: reused,
        switchedExisting: false,
      });
    }

    if (action === "switch_tab") {
      let tabId = typeof params.tab_id === "number" ? params.tab_id : null;
      if (tabId === null && (params.position !== undefined || params.query)) {
        const match = await findMatchingOpenTab({
          position: params.position ?? null,
          query: params.query ?? null,
        });
        if (match && typeof match.id === "number") {
          tabId = match.id;
        }
      }
      if (tabId === null) {
        const openTabs = await getCompactTabSnapshot({ maxTabs: 20 });
        return makeActionResult(
          false,
          "ERR_TAB_NOT_FOUND",
          params.position
            ? `No open tab at position #${params.position}.`
            : `No open tab matched '${params.query || ""}'.`,
          { error: "tab_closed", open_tabs: openTabs }
        );
      }
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        await initTabObserver({ forceHydrate: true });
        const openTabs = await getCompactTabSnapshot({ maxTabs: 20 });
        return makeActionResult(
          false,
          "ERR_TAB_NOT_FOUND",
          `Tab ${tabId} was already closed.`,
          { error: "tab_closed", open_tabs: openTabs }
        );
      }
      await chrome.windows.update(tab.windowId, { focused: true });
      const updated = await chrome.tabs.update(tabId, { active: true });
      const openTabs = await getCompactTabSnapshot({ maxTabs: 20 });
      return makeActionResult(true, null, null, {
        tab_id: updated.id,
        window_id: updated.windowId,
        position: (typeof updated.index === "number" ? updated.index : tab.index || 0) + 1,
        active: Boolean(updated.active),
        open_tabs: openTabs,
      });
    }

    if (action === "navigate_to_url") {
      const tabId = params.tab_id;
      try {
        await chrome.tabs.get(tabId);
      } catch {
        return makeActionResult(false, "ERR_TAB_NOT_FOUND", `Tab ${tabId} not found.`);
      }
      const updated = await chrome.tabs.update(tabId, { url: params.url });
      if (updated && typeof updated.id === "number") {
        const nextUrl = updated.pendingUrl || updated.url || params.url;
        graphManager.upsertTab({
          tab_id: updated.id,
          window_id: updated.windowId,
          index: typeof updated.index === "number" ? updated.index : 0,
          title: updated.title || nextUrl,
          url: nextUrl,
          active: Boolean(updated.active),
          status: updated.status === "loading" ? "loading" : "complete",
          restricted: isRestrictedUrl(nextUrl),
          last_updated_ms: Date.now(),
        });
      }
      return makeActionResult(true, null, null, {
        tab_id: updated.id,
        url: updated.pendingUrl || updated.url || params.url,
      });
    }

    if (action === "close_tab") {
      const tabIds = Array.isArray(params.tab_ids)
        ? params.tab_ids
        : [params.tab_id];
      await chrome.tabs.remove(tabIds);
      return makeActionResult(true, null, null, { closed_tab_ids: tabIds });
    }

    if (action === "navigate_history") {
      let tabId = params.tab_id;
      const navAction = params.action;
      let tab;
      try {
        if (typeof tabId !== "number") {
          const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          tab = activeTab || null;
          tabId = activeTab?.id;
        } else {
          tab = await chrome.tabs.get(tabId);
        }
        if (!tab || typeof tabId !== "number") {
          return makeActionResult(false, "ERR_TAB_NOT_FOUND", `Tab ${tabId} not found.`);
        }
      } catch {
        return makeActionResult(false, "ERR_TAB_NOT_FOUND", `Tab ${tabId} not found.`);
      }
      try {
        if (navAction === "back") {
          await chrome.tabs.goBack(tabId);
        } else if (navAction === "forward") {
          await chrome.tabs.goForward(tabId);
        } else if (navAction === "reload") {
          await chrome.tabs.reload(tabId);
        } else {
          return makeActionResult(false, "ERR_PERMISSION_DENIED", `Unknown history action: ${navAction}`);
        }
        return makeActionResult(true, null, null, {
          tab_id: tab.id,
          action: navAction,
        });
      } catch (err) {
        // Fallback to window.history API inside the page for back/forward.
        if (
          (navAction === "back" || navAction === "forward") &&
          !isRestrictedUrl(tab.url || tab.pendingUrl || "")
        ) {
          try {
            const [res] = await chrome.scripting.executeScript({
              target: { tabId },
              func: (dir) => {
                if (dir === "back") {
                  if (window.history.length <= 1) return { ok: false, reason: "no_history" };
                  window.history.back();
                  return { ok: true };
                }
                window.history.forward();
                return { ok: true };
              },
              args: [navAction],
            });
            if (res?.result?.ok) {
              return makeActionResult(true, null, null, {
                tab_id: tab.id,
                action: navAction,
                method: "window_history",
              });
            }
          } catch {
            // Fall through to structured ERR_NO_HISTORY response.
          }
        }
        const msg = err?.message || `Cannot perform '${navAction}' on tab ${tabId}.`;
        const isHistoryErr = /history|previous|next|cannot find/i.test(msg);
        return makeActionResult(
          false,
          isHistoryErr ? "ERR_NO_HISTORY" : "ERR_TAB_NOT_FOUND",
          isHistoryErr
            ? `This tab has no prior page to go ${navAction} to.`
            : msg
        );
      }
    }

    if (action === "set_ai_status") {
      const isActive = Boolean(params?.active);
      const label = params?.label || "HandsFree • Thinking...";
      let targetTabId = typeof params?.tab_id === "number" ? params.tab_id : null;
      if (targetTabId === null) {
        const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        targetTabId = activeTab?.id ?? null;
      }

      const prevTabId = aiThinkingState.tabId;
      aiThinkingState = { active: isActive, label, tabId: isActive ? targetTabId : null };
      await syncActionBadgeAndStorage(isActive || activeOverlayTasks.size > 0, isActive ? label : "Idle");

      if (!isActive && typeof prevTabId === "number" && (activeOverlayTasks.get(prevTabId) || 0) === 0) {
        try {
          await chrome.tabs.sendMessage(prevTabId, { type: "SKYDIVE_OVERLAY", active: false });
        } catch {}
      }

      if (typeof targetTabId === "number") {
        let tab;
        try {
          tab = await chrome.tabs.get(targetTabId);
        } catch {
          tab = null;
        }
        if (tab && !isRestrictedUrl(tab.url || tab.pendingUrl || "")) {
          if (isActive) {
            try {
              await sendTabMessageWithEnsure(targetTabId, {
                type: "SKYDIVE_OVERLAY",
                active: true,
                label,
              });
            } catch {}
          } else if ((activeOverlayTasks.get(targetTabId) || 0) === 0) {
            try {
              await chrome.tabs.sendMessage(targetTabId, { type: "SKYDIVE_OVERLAY", active: false });
            } catch {}
          }
        }
      }
      return makeActionResult(true, null, null, { active: isActive, tab_id: targetTabId });
    }

    if (action === "refresh_page_state") {
      const tabId = params.tab_id;
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        return makeActionResult(false, "ERR_TAB_NOT_FOUND", `Tab ${tabId} not found.`);
      }
      if (isRestrictedUrl(tab.url || tab.pendingUrl || "")) {
        return makeActionResult(false, "ERR_RESTRICTED_PAGE", "Cannot inspect restricted URL.");
      }
      await beginTabOverlay(tabId, formatOverlayLabel(action, params));
      try {
        const res = await sendTabMessageWithEnsure(tabId, { type: "refresh_page_state" });
        if (res?.snapshot) {
          sendLocalEvent("page_snapshot", res.snapshot, tabId);
        }
        return makeActionResult(Boolean(res?.success), res?.error_code || null, res?.error_message || null, res?.data || {});
      } finally {
        await endTabOverlay(tabId);
      }
    }

    if (action === "press_key") {
      const tabId = params.tab_id;
      const key = params.key;
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        return makeActionResult(false, "ERR_TAB_NOT_FOUND", `Tab ${tabId} not found.`);
      }
      const tabUrl = tab.url || tab.pendingUrl || "";
      if (isRestrictedUrl(tabUrl)) {
        return makeActionResult(false, "ERR_RESTRICTED_PAGE", "Cannot dispatch key on restricted URL.");
      }
      await beginTabOverlay(tabId, formatOverlayLabel(action, params));
      try {
        await focusTabForActivation(tab);
        let activeCell = null;
        let method = "cdp";

        // DOM-first on standard webpages (zero debugger attach unless fallback is required).
        if (!isWorkspaceUrl(tabUrl)) {
          let domKeyOk = false;
          try {
            const domRes = await chrome.scripting.executeScript({
              target: { tabId },
              world: "MAIN",
              func: dispatchDomKeyInMainWorld,
              args: [key],
            });
            if (domRes?.[0]?.result?.ok) {
              domKeyOk = true;
              method = domRes[0].result.method || "dom_keyboard_event";
            }
          } catch {
            domKeyOk = false;
          }
          if (!domKeyOk) {
            activeCell = await withDebugger(
              tabId,
              async (debuggee) => {
                await cdpDispatchKey(debuggee, key);
                await new Promise((resolve) => setTimeout(resolve, 60));
                return readActiveCellIndicator(debuggee, { cdpEvaluate });
              },
              { bringToFront: true, tabUrl }
            );
            method = "cdp_fallback";
          }
        } else {
          activeCell = await withDebugger(
            tabId,
            async (debuggee) => {
              await cdpDispatchKey(debuggee, key);
              await new Promise((resolve) => setTimeout(resolve, 60));
              return readActiveCellIndicator(debuggee, { cdpEvaluate });
            },
            { bringToFront: true, tabUrl }
          );
        }

        // Wait briefly for key-triggered modals (e.g. '/' search) and flush fresh DOM
        await new Promise((resolve) => setTimeout(resolve, 100));
        let focusedInput = null;
        try {
          const refreshRes = await sendTabMessageWithEnsure(tabId, { type: "refresh_page_state" });
          if (refreshRes?.snapshot) {
            sendLocalEvent("page_snapshot", refreshRes.snapshot, tabId);
          }
          focusedInput = refreshRes?.data?.focused_input ?? null;
        } catch {
          // Ignore if key navigated to a restricted/reloading page
        }
        return makeActionResult(true, null, null, {
          tab_id: tabId,
          key,
          method,
          focused_input: focusedInput,
          ...(activeCell ? { active_cell: activeCell } : {}),
        });
      } finally {
        await endTabOverlay(tabId);
      }
    }

    if (action === "control_media") {
      const tabId = params.tab_id;
      const mediaAction = params.action;
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        return makeActionResult(false, "ERR_TAB_NOT_FOUND", `Tab ${tabId} not found.`);
      }
      const tabUrl = tab.url || tab.pendingUrl || "";
      if (isRestrictedUrl(tabUrl)) {
        return makeActionResult(false, "ERR_RESTRICTED_PAGE", "Cannot control media on restricted URL.");
      }

      await beginTabOverlay(tabId, formatOverlayLabel(action, params));
      try {
        if (["fullscreen", "minimize", "restore", "play"].includes(mediaAction)) {
          await focusTabForActivation(tab);
        }

        if (mediaAction === "fullscreen") {
          // Deterministic 4-step enter fullscreen via shared withDebugger() (1500 ms auto-detach).
          const pickVideoExpr = `(() => {
            const vpW = window.innerWidth || 1280;
            const vpH = window.innerHeight || 720;
            const measured = Array.from(document.querySelectorAll('video'))
              .map((v) => {
                const r = v.getBoundingClientRect();
                const visible = r.width > 0 && r.height > 0;
                const inVp = visible && r.right > 0 && r.bottom > 0 && r.left < vpW && r.top < vpH;
                const playing = !v.paused && !v.ended && v.readyState >= 2;
                return { v, r, area: r.width * r.height, visible, inVp, playing };
              })
              .filter((x) => x.visible);
            if (measured.length === 0) return null;
            const playingInVp = measured.filter((x) => x.inVp && x.playing).sort((a, b) => b.area - a.area);
            if (playingInVp.length > 0) return playingInVp[0].v;
            const largeInVp = measured.filter((x) => x.inVp && x.r.width >= 160 && x.r.height >= 90).sort((a, b) => b.area - a.area);
            if (largeInVp.length > 0) return largeInVp[0].v;
            measured.sort((a, b) => b.area - a.area);
            return measured[0].v;
          })()`;

          const fsResult = await withDebugger(
            tabId,
            async (debuggee) =>
              runDeterministicFullscreen({
                verifyDelayMs: 100,
                checkFullscreen: async () => {
                  const res = await cdpEvaluate(debuggee, `Boolean(document.fullscreenElement)`);
                  return Boolean(res?.result?.value);
                },
                clearFocusAndPrepare: async () => {
                  const res = await cdpEvaluate(
                    debuggee,
                    `(() => {
                      let blurredInput = false;
                      const active = document.activeElement;
                      const tag = active ? String(active.tagName || '').toUpperCase() : '';
                      if (active && (tag === 'INPUT' || tag === 'TEXTAREA' || active.isContentEditable)) {
                        active.blur();
                        blurredInput = true;
                      }
                      const v = ${pickVideoExpr};
                      const player = document.querySelector('#movie_player, .html5-video-player') || v?.parentElement || v;
                      if (player && typeof player.focus === 'function') {
                        player.focus();
                      }
                      return { blurredInput };
                    })()`
                  );
                  return res?.result?.value || { blurredInput: false };
                },
                dispatchTrustedKeyF: async () => {
                  await cdpDispatchKey(debuggee, "f");
                },
                requestFullscreenFallback: async () => {
                  const res = await cdpEvaluate(
                    debuggee,
                    `(async () => {
                      if (document.fullscreenElement) return { fullscreen: true, method: 'already_fullscreen' };
                      const v = ${pickVideoExpr};
                      const target = v || document.querySelector('#movie_player, .html5-video-player');
                      let error = null;
                      if (target && typeof target.requestFullscreen === 'function') {
                        try {
                          await target.requestFullscreen();
                        } catch (e) {
                          error = e?.message || String(e);
                        }
                      }
                      if (!document.fullscreenElement && v?.parentElement && typeof v.parentElement.requestFullscreen === 'function') {
                        try {
                          await v.parentElement.requestFullscreen();
                        } catch (e) {
                          error = e?.message || String(e);
                        }
                      }
                      return {
                        fullscreen: Boolean(document.fullscreenElement),
                        method: document.fullscreenElement ? 'cdp_request_fullscreen' : null,
                        error,
                      };
                    })()`
                  );
                  return res?.result?.value || { fullscreen: false, error: "requestFullscreen failed." };
                },
              }),
            { bringToFront: true, tabUrl }
          );
          if (!fsResult?.ok) {
            return makeActionResult(
              false,
              "ERR_ELEMENT_NOT_INTERACTABLE",
              fsResult?.error || "Fullscreen failed."
            );
          }
          return makeActionResult(true, null, null, { action: mediaAction, ...fsResult });
        }

        const baseVolumePct = mediaDuckTracker.getPreDuckVolumePct(tabId);
        const execResults = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: executeMediaControlInMainWorld,
          args: [mediaAction, params.value ?? "", baseVolumePct],
        });
        const evalResult = execResults?.[0]?.result;
        if (!evalResult?.ok && mediaAction === "minimize" && evalResult?.needsFallback) {
          const minResult = await withDebugger(
            tabId,
            async (debuggee) => {
              if (evalResult.isYouTube) {
                await cdpEvaluate(
                  debuggee,
                  `(() => {
                    const p = document.querySelector('#movie_player, video');
                    if (p && p.focus) p.focus();
                  })()`
                );
                await cdpDispatchKey(debuggee, "i");
                await new Promise((r) => setTimeout(r, 120));
                const ytActive = await cdpEvaluate(
                  debuggee,
                  `Boolean(document.querySelector(".ytp-miniplayer-active"))`
                );
                if (ytActive?.result?.value) {
                  return { ok: true, method: "shortcut_i" };
                }
              }

              const pipRes = await cdpEvaluate(
                debuggee,
                `(async () => {
                  if (document.pictureInPictureElement) {
                    return { ok: true, method: "pip", already_active: true };
                  }
                  const videos = Array.from(document.querySelectorAll("video")).filter((el) => {
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  }).sort((a, b) => {
                    const ra = a.getBoundingClientRect();
                    const rb = b.getBoundingClientRect();
                    return (rb.width * rb.height) - (ra.width * ra.height);
                  });
                  const v = videos[0] || document.querySelector("video");
                  if (!v || typeof v.requestPictureInPicture !== "function" || v.disablePictureInPicture) {
                    return { ok: false, error: "Picture-in-Picture unsupported on this page." };
                  }
                  try {
                    await v.requestPictureInPicture();
                    return { ok: Boolean(document.pictureInPictureElement), method: "pip" };
                  } catch (e) {
                    return { ok: false, error: e?.message || String(e) };
                  }
                })()`
              );
              return pipRes?.result?.value || { ok: false, error: "Minimize fallback failed." };
            },
            { bringToFront: true }
          );
          if (!minResult?.ok) {
            return makeActionResult(
              false,
              "ERR_ELEMENT_NOT_INTERACTABLE",
              minResult?.error || evalResult?.error || "Minimize failed."
            );
          }
          return makeActionResult(true, null, null, { action: mediaAction, ...minResult });
        }
        if (!evalResult?.ok) {
          return makeActionResult(
            false,
            "ERR_ELEMENT_NOT_INTERACTABLE",
            evalResult?.error || "Media control failed."
          );
        }
        if (USER_OVERRIDE_MEDIA_ACTIONS.has(mediaAction)) {
          mediaDuckTracker.markUserOverride(tabId);
        }
        return makeActionResult(true, null, null, { action: mediaAction, ...evalResult });
      } finally {
        await endTabOverlay(tabId);
      }
    }

    const cdpToolsMap = {
      inspect_ax_tree: inspectAxTree,
      act_on_ax_node: actOnAxNode,
      capture_viewport: captureViewport,
      click_at: clickAt,
      hover_at: hoverAt,
      type_focused: typeFocused,
    };

    if (action in cdpToolsMap) {
      const tabId = params.tab_id;
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        return makeActionResult(false, "ERR_TAB_NOT_FOUND", `Tab ${tabId} not found.`);
      }
      if (isRestrictedUrl(tab.url || tab.pendingUrl || "")) {
        return makeActionResult(false, "ERR_RESTRICTED_PAGE", "Cannot execute CDP tool on restricted URL.");
      }
      await beginTabOverlay(tabId, formatOverlayLabel(action, params));
      try {
        return await cdpToolsMap[action](tab, params, {
          withDebugger,
          focusTabForActivation,
          cdpEvaluate,
          cdpDispatchKey,
          cdpDispatchClick,
          flushTabSnapshot,
          setOverlaySuspended,
        });
      } finally {
        await endTabOverlay(tabId);
      }
    }

    return makeActionResult(
      false,
      "ERR_PERMISSION_DENIED",
      `Unknown browser action: ${action}`
    );
  } catch (error) {
    return makeActionResult(
      false,
      "ERR_TAB_NOT_FOUND",
      error?.message || "Browser action failed."
    );
  }
}

const skillRegistry = new SkillRegistry();
const graphManager = new GraphManager({ profileId: "serverless", skillRegistry });
const eventHandler = new EventHandler(graphManager);
const policyEngine = new PolicyEngine();
const bridgeAdapter = { dispatchCommand, isBridgeReady };
const browserTools = new BrowserTools({ graphManager, bridge: bridgeAdapter, policy: policyEngine });
const pageTools = new PageTools({
  graphManager,
  bridge: bridgeAdapter,
  policy: policyEngine,
  skillRegistry,
});
const OFFSCREEN_URL = "offscreen.html";
let voiceState = {
  state: "idle",
  muted: false,
  model: null,
  error: null,
  reason: "",
};
let creatingOffscreen = null;

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    return;
  }
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ["USER_MEDIA", "AUDIO_PLAYBACK"],
        justification: "Real-time microphone capture and Gemini Live voice playback.",
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function closeOffscreenDocument() {
  try {
    if (await hasOffscreenDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // Ignore close errors if already gone.
  }
}

async function updateVoiceBadge() {
  let text = "";
  let color = "#7c5cff";
  if (voiceState.state === "error") {
    text = "ERR";
    color = "#e74c3c";
  } else if (
    voiceState.muted &&
    (voiceState.state === "listening" || voiceState.state === "sleeping")
  ) {
    text = "MUT";
    color = "#f39c12";
  } else if (voiceState.state === "listening") {
    text = "ON";
    color = "#2ecc71";
  } else if (voiceState.state === "sleeping" || voiceState.state === "standby") {
    text = "SLP";
    color = "#607d8b";
  } else if (voiceState.state === "connecting" || voiceState.state === "reconnecting") {
    text = "...";
    color = "#9b5de5";
  }
  try {
    await chrome.action.setBadgeText({ text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ color });
    }
  } catch {
    // Ignore badge errors.
  }
}

function buildContextSummaryForVoice() {
  const counts = graphManager.getTabCount();
  const active = graphManager.getActiveTab();
  const activeDesc = active ? `'${active.title}' (${active.domain})` : "none";
  return {
    contextSummary: `${counts.count} open tabs across ${counts.windows} window(s); active tab: ${activeDesc}.`,
    activeSkillsHint: active?.tab_id
      ? (graphManager.getPageSummary(active.tab_id)?.site_skills || []).join(" | ")
      : "",
  };
}

const mediaDuckTracker = new MediaDuckTracker();
let browserAudioPlaying = false;

function duckTabMediaInMainWorld(targetVol, minVol) {
  const isYt = /(^|\.)(youtube\.com|youtu\.be)$/i.test(location.hostname);
  const ytPlayer = isYt
    ? document.querySelector("#movie_player, #shorts-player, .html5-video-player")
    : null;
  const mediaEls = Array.from(document.querySelectorAll("video, audio")).filter(
    (el) => !el.paused && !el.ended && !el.muted
  );

  // Measure current pre-duck volume
  let savedVolumePct = null;
  let savedMuted = false;
  let method = "html5";
  if (ytPlayer && typeof ytPlayer.getVolume === "function" && typeof ytPlayer.setVolume === "function") {
    try {
      savedMuted = typeof ytPlayer.isMuted === "function" ? Boolean(ytPlayer.isMuted()) : false;
      if (savedMuted) return { ok: true, skipped: true, reason: "muted" };
      savedVolumePct = Math.round(Number(ytPlayer.getVolume()) || 0);
      method = "youtube_player_api";
    } catch {}
  }
  if (savedVolumePct === null) {
    if (mediaEls.length === 0) return { ok: true, skipped: true, reason: "no_playing_media" };
    savedVolumePct = Math.round(Math.max(...mediaEls.map((el) => Number(el.volume ?? 1))) * 100);
  }

  const targetPct = Math.round(Math.max(minVol, targetVol) * 100);
  if (savedVolumePct <= targetPct) {
    return { ok: true, skipped: true, reason: "already_low", savedVolumePct };
  }

  if (!window.__handsFreePreDuck) {
    window.__handsFreePreDuck = {
      ytVolumePct: method === "youtube_player_api" ? savedVolumePct : null,
      elements: mediaEls.map((el) => ({ el, volume: Number(el.volume ?? 1) })),
    };
  }

  const clampedVol = Math.max(minVol, targetVol);
  if (method === "youtube_player_api") {
    try {
      ytPlayer.setVolume(targetPct);
      return { ok: true, ducked: true, savedVolumePct, savedMuted, targetPct, method };
    } catch {}
  }
  for (const el of mediaEls) {
    try {
      if (el.volume > clampedVol) el.volume = clampedVol;
    } catch {}
  }
  return { ok: true, ducked: true, savedVolumePct, savedMuted, targetPct, method: "html5" };
}

function restoreTabMediaInMainWorld(savedVolumePct) {
  const saved = window.__handsFreePreDuck || null;
  delete window.__handsFreePreDuck;
  const isYt = /(^|\.)(youtube\.com|youtu\.be)$/i.test(location.hostname);
  const ytPlayer = isYt
    ? document.querySelector("#movie_player, #shorts-player, .html5-video-player")
    : null;
  const pct = Math.max(0, Math.min(100, Math.round(Number(saved?.ytVolumePct ?? savedVolumePct ?? 100))));
  if (ytPlayer && typeof ytPlayer.setVolume === "function") {
    try {
      ytPlayer.setVolume(pct);
      return { ok: true, restored: true, volume: pct, method: "youtube_player_api" };
    } catch {}
  }
  if (saved && Array.isArray(saved.elements)) {
    for (const item of saved.elements) {
      try {
        if (item?.el && Number.isFinite(item.volume)) {
          item.el.volume = Math.max(0, Math.min(1, item.volume));
        }
      } catch {}
    }
    return { ok: true, restored: true, volume: pct, method: "html5" };
  }
  return { ok: true, skipped: true };
}

async function refreshBrowserAudioState({ forceNotify = false } = {}) {
  let next = false;
  try {
    const audibleTabs = await chrome.tabs.query({ audible: true });
    next = Array.isArray(audibleTabs) && audibleTabs.some((t) => typeof t?.id === "number");
  } catch {
    next = false;
  }
  const changed = next !== browserAudioPlaying;
  browserAudioPlaying = next;
  if ((changed || forceNotify) && (await hasOffscreenDocument())) {
    await chrome.runtime
      .sendMessage({
        target: "offscreen",
        type: "OFFSCREEN_MEDIA_STATE",
        browserAudioPlaying,
      })
      .catch(() => {});
  }
  return browserAudioPlaying;
}

async function duckAudibleTabs() {
  const cfg = await getConfig();
  if (cfg.autoDuckMedia === false) return;
  let audibleTabs = [];
  try {
    audibleTabs = await chrome.tabs.query({ audible: true });
  } catch {
    return;
  }
  for (const tab of audibleTabs || []) {
    if (typeof tab?.id !== "number") continue;
    const url = tab.url || tab.pendingUrl || "";
    if (isRestrictedUrl(url)) continue;
    try {
      const execResults = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: duckTabMediaInMainWorld,
        args: [DUCK_TARGET_VOLUME, DUCK_MIN_VOLUME],
      });
      const res = execResults?.[0]?.result;
      if (res?.ducked && Number.isFinite(res.savedVolumePct)) {
        mediaDuckTracker.recordDuck(tab.id, {
          savedVolumePct: res.savedVolumePct,
          savedMuted: Boolean(res.savedMuted),
          method: res.method || "html5",
        });
      }
    } catch {
      // Ignore tabs that block scripting
    }
  }
}

async function restoreDuckedTabs() {
  const entries = mediaDuckTracker.getRestorableEntries();
  mediaDuckTracker.clearAll();
  for (const entry of entries) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: entry.tabId },
        world: "MAIN",
        func: restoreTabMediaInMainWorld,
        args: [entry.savedVolumePct],
      });
    } catch {
      // Tab closed or restricted — ignore safely
    }
  }
}

async function startVoiceListening() {
  await ensureInitialized();
  const cfg = await getConfig();
  const apiKey = String(cfg.geminiApiKey || "").trim();
  if (!apiKey) {
    voiceState = {
      ...voiceState,
      state: "error",
      error: "Missing Gemini API key. Open Setup to add your key.",
      reason: "missing_api_key",
    };
    await updateVoiceBadge();
    await chrome.tabs.create({ url: chrome.runtime.getURL("setup.html") });
    return { ok: false, error: voiceState.error };
  }
  await ensureOffscreenDocument();
  await refreshBrowserAudioState({ forceNotify: false });
  const ctx = buildContextSummaryForVoice();
  const openTabsSnapshot = await getCompactTabSnapshot({ maxTabs: 20 }).catch(() => "");
  const activeGoalSummary = formatActiveGoalSummary(goalRunner.getState());
  return await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "OFFSCREEN_START",
    config: { ...cfg, geminiApiKey: apiKey },
    apiKey,
    browserAudioPlaying,
    openTabsSnapshot,
    activeGoalSummary,
    contextSummary: ctx.contextSummary,
    activeSkillsHint: ctx.activeSkillsHint,
  });
}

async function stopVoiceListening({ sleep = false } = {}) {
  restoreDuckedTabs().catch(() => {});
  if (await hasOffscreenDocument()) {
    await chrome.runtime
      .sendMessage({ target: "offscreen", type: "OFFSCREEN_STOP", sleep })
      .catch(() => {});
  }
  if (!sleep) {
    await closeOffscreenDocument();
  }
  voiceState = {
    ...voiceState,
    state: sleep ? "sleeping" : "idle",
    reason: sleep ? "enter_sleep" : "stop_listening",
  };
  await updateVoiceBadge();
  await syncObservedTab();
  await hideOverlayEverywhere();
  await detachAllDebuggers();
  return { ok: true, state: voiceState.state };
}

async function toggleVoiceMute() {
  const nextMuted = !voiceState.muted;
  voiceState = { ...voiceState, muted: nextMuted };
  if (nextMuted) {
    restoreDuckedTabs().catch(() => {});
    detachAllDebuggers().catch(() => {});
  }
  if (await hasOffscreenDocument()) {
    await chrome.runtime
      .sendMessage({ target: "offscreen", type: "OFFSCREEN_SET_MUTE", muted: nextMuted })
      .catch(() => {});
  }
  await updateVoiceBadge();
  return { ok: true, muted: nextMuted };
}

let lastWorkerResult = null;
let activeJob = null;
let executionEpoch = 0;
let jobSeq = 0;
const retryGuard = new RetryGuard();

function notifyJobComplete(text) {
  if (!text) return;
  chrome.runtime
    .sendMessage({ target: "offscreen", type: "OFFSCREEN_JOB_COMPLETE", text: String(text) })
    .catch(() => {});
}

async function cancelActiveTask(reason = "user_cancelled") {
  executionEpoch += 1;
  const stoppedLabel = activeJob?.label || null;
  if (activeJob) {
    activeJob.cancelled = true;
    try {
      activeJob.abortController.abort();
    } catch {
      // Ignore abort errors.
    }
    activeJob = null;
  }
  retryGuard.reset();
  await hideOverlayEverywhere();
  return {
    success: true,
    ok: true,
    cancelled: true,
    stopped_job: stoppedLabel,
    reason,
  };
}

async function handleComplexTask(args = {}) {
  if (activeJob) {
    return {
      success: false,
      ok: false,
      stopRetrying: true,
      error_code: "ERR_PERMISSION_DENIED",
      error_message: "A Flash-Lite task is already running. Wait for it or call cancel_active_task first.",
    };
  }

  const cfg = await getConfig();
  const task = String(args.task || "").trim();
  const taskType = String(args.task_type || "analysis");
  const includePageContext = args.include_page_context !== false;
  const deliveryMode = String(args.delivery_mode || "overlay_card");
  let targetCell = String(args.target_cell || "").trim();
  const includeHeaders = args.include_headers !== false;
  const thinkingLevel = args.thinking_level || cfg.workerThinkingLevel || "MEDIUM";
  const primaryModel = cfg.workerPrimaryModel || "gemini-3.5-flash-lite";
  const fallbackModel = cfg.workerFallbackModel || "gemini-3.1-flash-lite";
  const shortModel = primaryModel.replace(/^models\//, "");

  let pageContext = "";
  let activeTabId = await resolveActiveNormalTabId();
  let activeTabUrl = "";
  if (typeof activeTabId === "number") {
    try {
      const t = await chrome.tabs.get(activeTabId);
      activeTabUrl = String(t?.url || "");
    } catch {
      activeTabUrl = "";
    }
    await dismissResultCard(activeTabId);
  }

  // Auto-ground tabular tasks on Google Sheets so headers, ID sequence (e.g. CID125),
  // and nextEmptyCell match the live spreadsheet automatically.
  let effectiveIncludeHeaders = includeHeaders;
  if (
    String(taskType).toLowerCase() === "tabular" &&
    typeof activeTabId === "number" &&
    activeTabUrl.includes("docs.google.com/spreadsheets") &&
    (!targetCell || targetCell.toLowerCase() === "auto")
  ) {
    const sheetRead = await readSheetTable(activeTabId, activeTabUrl);
    if (sheetRead.ok) {
      const hint = inferNextSequenceHint(sheetRead.grid);
      targetCell = hint.nextEmptyCell;
      if (sheetRead.grid.totalRows >= 1) {
        effectiveIncludeHeaders = false;
      }
      pageContext = [
        `Google Sheet headers (${hint.headers.length} columns): ${hint.headers.join(" | ")}`,
        `Total populated rows: ${sheetRead.grid.totalRows}. Next empty cell: ${hint.nextEmptyCell}.`,
        hint.idHint ? `Continue ID sequence starting at: ${hint.idHint}` : "",
        hint.lastRowsPreview.length
          ? `Last rows:\n${hint.lastRowsPreview.map((r) => r.join("\t")).join("\n")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");
    }
  } else if (includePageContext && typeof activeTabId === "number") {
    if (!graphManager.graph.pages[activeTabId]) {
      try {
        await executeBrowserAction("refresh_page_state", { tab_id: activeTabId });
      } catch {
        // Ignore restricted/closed tab.
      }
    }
    const summary = graphManager.getPageSummary(activeTabId);
    if (summary) {
      pageContext = `URL: ${summary.url}\nTitle: ${summary.title}\nHeadings: ${(summary.headings || []).join(" | ")}\nExcerpt: ${summary.text_excerpt || ""}`;
    }
  }

  jobSeq += 1;
  const jobId = `job_${jobSeq}`;
  const epoch = executionEpoch;
  const abortController = new AbortController();
  const job = {
    id: jobId,
    kind: "complex_task",
    label: task.length > 48 ? `${task.slice(0, 45)}...` : task,
    model: shortModel,
    startedAt: Date.now(),
    abortController,
    cancelled: false,
  };
  activeJob = job;

  await syncToolOverlay(true, `Solving with ${shortModel}...`);

  // Run worker asynchronously so voice model remains immediately free to talk or cancel.
  (async () => {
    try {
      const res = await runComplexTask({
        apiKey: cfg.geminiApiKey,
        task,
        taskType,
        pageContext,
        primaryModel,
        fallbackModel,
        thinkingLevel,
        includeHeaders: effectiveIncludeHeaders,
        responseLanguage: normalizeResponseLanguage(cfg.responseLanguage),
        signal: abortController.signal,
      });

      if (epoch !== executionEpoch || job.cancelled || res.aborted) {
        return;
      }

      // Always clear the "Solving with..." pill immediately upon finish/failure.
      activeJob = null;
      await hideOverlayEverywhere();

      if (!res.success) {
        const failMsg = res.error_message || "Flash-Lite task failed.";
        notifyJobComplete(`Task failed: ${failMsg}`);
        return;
      }

      let finalOutput = res.output;
      if (String(taskType).toLowerCase() === "tabular") {
        const converted = convertTableToTsv(res.output, "auto");
        finalOutput = stripHeaderIfRequested(converted.tsv, effectiveIncludeHeaders);
      }

      lastWorkerResult = {
        title: job.label,
        summary: res.summary,
        output: finalOutput,
        outputType: res.outputType,
        language: res.language,
        targetCell: targetCell || "",
        modelUsed: res.modelUsed,
        createdAt: Date.now(),
      };

      const curTabId = typeof activeTabId === "number" ? activeTabId : await resolveActiveNormalTabId();
      let deliveryStatus = "summary_only";
      let notice = res.summary;

      // Direct-pipe typed ops (fill_column / append_rows) or legacy target_cell straight into Google Sheets.
      if (typeof curTabId === "number" && (res.op === "fill_column" || res.op === "append_rows" || targetCell)) {
        let sheetRes;
        if (res.op === "fill_column") {
          sheetRes = await handleSheetsWriteData({
            mode: "fill_column",
            column: res.column,
            start_row: res.start_row,
            values: res.values,
          });
        } else if (res.op === "append_rows") {
          sheetRes = await handleSheetsWriteData({
            mode: "append_rows",
            rows: res.rows,
          });
        } else {
          sheetRes = await handleSheetsWriteData({
            cell: targetCell,
            data: finalOutput,
            format: "tsv",
          });
        }
        if (sheetRes.success) {
          deliveryStatus = "pasted_into_sheet";
          notice = sheetRes.summary || `Done — pasted ${sheetRes.rows || ""} row(s) into ${sheetRes.verifiedCell || targetCell}.`;
        } else if (sheetRes.errorType === "collision_warning" || sheetRes.stopRetrying) {
          deliveryStatus = "shown_in_result_card";
          notice = sheetRes.message || sheetRes.error_message || "Paused before overwriting existing sheet cells.";
        } else {
          deliveryStatus = "shown_in_result_card";
          notice = `Finished — output is ready in the result card, but couldn't paste into ${targetCell || res.column || "sheet"}: ${sheetRes.error_message || "unknown error"}.`;
        }
      } else if (deliveryMode === "insert_active" && typeof curTabId === "number") {
        try {
          const insertRes = await sendTabMessageWithEnsure(curTabId, {
            type: "SKYDIVE_INSERT_TEXT",
            text: finalOutput,
          });
          if (insertRes?.ok) {
            deliveryStatus = "inserted_into_active_editor";
          }
        } catch {
          // Fall back to overlay card.
        }
      }

      if (
        deliveryMode === "overlay_card" ||
        (deliveryMode !== "summary_only" &&
          deliveryStatus !== "pasted_into_sheet" &&
          deliveryStatus !== "inserted_into_active_editor")
      ) {
        if (typeof curTabId === "number") {
          try {
            await sendTabMessageWithEnsure(curTabId, {
              type: "SKYDIVE_RESULT_CARD",
              show: true,
              payload: lastWorkerResult,
            });
            deliveryStatus = "shown_in_result_card";
          } catch {
            deliveryStatus = "saved_in_popup";
          }
        } else {
          deliveryStatus = "saved_in_popup";
        }
      }

      retryGuard.recordSuccess("delegate_complex_task");
      if (
        currentResponseMode !== "quiet" ||
        (deliveryStatus !== "pasted_into_sheet" && deliveryStatus !== "inserted_into_active_editor")
      ) {
        notifyJobComplete(notice);
      }
    } catch (err) {
      if (epoch === executionEpoch && !job.cancelled) {
        activeJob = null;
        await hideOverlayEverywhere();
        notifyJobComplete(`Task failed: ${err?.message || "Unexpected worker error."}`);
      }
    } finally {
      if (activeJob?.id === jobId) {
        activeJob = null;
        await hideOverlayEverywhere();
      }
    }
  })();

  return {
    success: true,
    ok: true,
    status: "started",
    job_id: jobId,
    model: shortModel,
    message: "Running in background. Voice remains free; user can say stop or cancel anytime.",
  };
}

/**
 * Atomic 3-tier code injection into the active tab:
 *   Tier 1: Native editor API (Monaco, CodeMirror 5, CodeMirror 6, Ace) in MAIN world
 *   Tier 2: Plain <textarea>/<input>/contenteditable via content.js (native value setter)
 *   Tier 3: Clipboard write + atomic CDP Ctrl+A / Ctrl+V (Meta+V on macOS)
 */
async function injectCodeIntoTab(tabId, { code, replace = true } = {}) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, reason: "tab_not_found" };
  }
  if (isRestrictedUrl(tab.url || tab.pendingUrl || "")) {
    return { ok: false, reason: "restricted_page" };
  }

  // Tier 1: Native Web Editor APIs in MAIN world.
  try {
    const [execRes] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (codeText, shouldReplace) => {
        // Monaco Editor (VS Code Web, StackBlitz, CodeSandbox)
        try {
          if (globalThis.monaco?.editor?.getModels) {
            const editors = globalThis.monaco.editor.getEditors?.() || [];
            const focused = editors.find((e) => e.hasTextFocus?.()) || editors[0];
            const model = focused?.getModel?.() || globalThis.monaco.editor.getModels()[0];
            if (model) {
              if (shouldReplace || !focused) {
                model.setValue(codeText);
              } else {
                const sel = focused.getSelection();
                focused.executeEdits("skydive", [{ range: sel, text: codeText, forceMoveMarkers: true }]);
              }
              return { ok: true, method: "monaco" };
            }
          }
        } catch {}

        // CodeMirror 5 (CodePen, JSFiddle)
        try {
          const cmNodes = Array.from(document.querySelectorAll(".CodeMirror"));
          const cmEl = cmNodes.find((el) => el.contains(document.activeElement)) || cmNodes[0];
          const cm = cmEl?.CodeMirror;
          if (cm && typeof cm.setValue === "function") {
            if (shouldReplace) {
              cm.setValue(codeText);
            } else {
              cm.replaceSelection(codeText);
            }
            return { ok: true, method: "codemirror5" };
          }
        } catch {}

        // CodeMirror 6 (Replit, modern editors)
        try {
          const cm6Nodes = Array.from(document.querySelectorAll(".cm-editor"));
          const cm6El = cm6Nodes.find((el) => el.contains(document.activeElement)) || cm6Nodes[0];
          const view = cm6El?.querySelector(".cm-content")?.cmView?.view || cm6El?.cmView?.view;
          if (view && view.state && typeof view.dispatch === "function") {
            const from = shouldReplace ? 0 : view.state.selection.main.from;
            const to = shouldReplace ? view.state.doc.length : view.state.selection.main.to;
            view.dispatch({ changes: { from, to, insert: codeText } });
            return { ok: true, method: "codemirror6" };
          }
        } catch {}

        // Ace Editor
        try {
          if (globalThis.ace?.edit) {
            const aceNodes = Array.from(document.querySelectorAll(".ace_editor"));
            const aceEl = aceNodes.find((el) => el.contains(document.activeElement)) || aceNodes[0];
            if (aceEl) {
              const editor = globalThis.ace.edit(aceEl);
              if (editor && typeof editor.setValue === "function") {
                if (shouldReplace) {
                  editor.setValue(codeText, -1);
                } else {
                  editor.insert(codeText);
                }
                return { ok: true, method: "ace" };
              }
            }
          }
        } catch {}

        return { ok: false, reason: "no_native_editor" };
      },
      args: [code, Boolean(replace)],
    });
    if (execRes?.result?.ok) {
      return execRes.result;
    }
  } catch {
    // Fall through to Tier 2.
  }

  // Tier 2: Plain <textarea>/<input>/contenteditable via content.js (native setter).
  try {
    const insertRes = await sendTabMessageWithEnsure(tabId, {
      type: "SKYDIVE_INSERT_TEXT",
      text: code,
      replace: Boolean(replace),
    });
    if (insertRes?.ok) {
      return { ok: true, method: "textarea_or_editable" };
    }
  } catch {
    // Fall through to Tier 3.
  }

  // Tier 3: Atomic Clipboard Paste fallback via CDP Ctrl+A / Ctrl+V (Meta+V on macOS).
  try {
    const [clipRes] = await chrome.scripting.executeScript({
      target: { tabId },
      func: async (textToCopy) => {
        const active = document.activeElement;
        if (!active || active === document.body || active === document.documentElement) {
          return { ok: false, reason: "no_editor_focused" };
        }
        try {
          await navigator.clipboard.writeText(textToCopy);
          return { ok: true, isMac: /Mac|iPhone|iPad/i.test(navigator.platform || "") };
        } catch {
          return { ok: false, reason: "clipboard_denied" };
        }
      },
      args: [code],
    });
    if (clipRes?.result?.ok) {
      const mod = clipRes.result.isMac ? "Meta" : "Control";
      await withDebugger(tabId, async (debuggee) => {
        if (replace) {
          await cdpDispatchKey(debuggee, `${mod}+a`);
        }
        await cdpDispatchKey(debuggee, `${mod}+v`);
      });
      return { ok: true, method: "clipboard_paste" };
    }
  } catch {
    // Fall through cleanly to no_editor_focused.
  }

  return { ok: false, reason: "no_editor_focused" };
}

async function handleWriteCode(args = {}) {
  if (activeJob) {
    return {
      success: false,
      ok: false,
      stopRetrying: true,
      error_code: "ERR_PERMISSION_DENIED",
      error_message: "A Flash-Lite task is already running. Wait for it or call cancel_active_task first.",
    };
  }

  const cfg = await getConfig();
  const prompt = String(args.prompt || "").trim();
  const language = String(args.language || "html").trim().toLowerCase();
  const filename = String(args.filename || "").trim();
  const target = String(args.target || "auto").trim().toLowerCase();
  const replace = args.replace !== false;
  const primaryModel = cfg.workerPrimaryModel || "gemini-3.5-flash-lite";
  const fallbackModel = cfg.workerFallbackModel || "gemini-3.1-flash-lite";
  const shortModel = primaryModel.replace(/^models\//, "");
  const thinkingLevel =
    language === "html" && String(cfg.workerThinkingLevel || "").toUpperCase() === "LOW"
      ? "MEDIUM"
      : cfg.workerThinkingLevel || "MEDIUM";

  const activeTabId = await resolveActiveNormalTabId();
  jobSeq += 1;
  const jobId = `job_${jobSeq}`;
  const epoch = executionEpoch;
  const abortController = new AbortController();
  const job = {
    id: jobId,
    kind: "write_code",
    label: filename || prompt.slice(0, 48),
    model: shortModel,
    startedAt: Date.now(),
    abortController,
    cancelled: false,
  };
  activeJob = job;

  await syncToolOverlay(true, `Writing ${language} with ${shortModel}...`);

  (async () => {
    try {
      const res = await runRawCodeTask({
        apiKey: cfg.geminiApiKey,
        prompt,
        language,
        filename,
        primaryModel,
        fallbackModel,
        thinkingLevel,
        signal: abortController.signal,
      });

      if (epoch !== executionEpoch || job.cancelled || res.aborted) {
        return;
      }

      activeJob = null;
      await hideOverlayEverywhere();

      if (!res.success) {
        notifyJobComplete(`Code generation failed: ${res.error_message || "Unknown error."}`);
        return;
      }

      lastWorkerResult = {
        title: res.filename || prompt.slice(0, 48),
        summary: res.summary,
        output: res.code,
        outputType: "code",
        language: res.language,
        filename: res.filename,
        modelUsed: res.modelUsed,
        createdAt: Date.now(),
      };

      const curTabId = typeof activeTabId === "number" ? activeTabId : await resolveActiveNormalTabId();
      let injected = false;
      let notice = res.summary;

      if ((target === "auto" || target === "editor") && typeof curTabId === "number") {
        const injectRes = await injectCodeIntoTab(curTabId, { code: res.code, replace });
        if (injectRes.ok) {
          injected = true;
          notice = `${res.summary} Inserted via ${injectRes.method}.`;
        }
      }

      if (!injected && typeof curTabId === "number") {
        try {
          await sendTabMessageWithEnsure(curTabId, {
            type: "SKYDIVE_RESULT_CARD",
            show: true,
            payload: lastWorkerResult,
          });
        } catch {
          // Saved in popup fallback.
        }
      }

      if (target === "preview" && (res.language === "html" || /\.html?$/i.test(res.filename))) {
        try {
          const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(res.code)}`;
          await chrome.tabs.create({ url: dataUrl, active: true });
        } catch {
          // Ignore preview tab errors.
        }
      }

      if (!injected || currentResponseMode !== "quiet") {
        notifyJobComplete(notice);
      }
    } catch (err) {
      if (epoch === executionEpoch && !job.cancelled) {
        activeJob = null;
        await hideOverlayEverywhere();
        notifyJobComplete(`Code generation failed: ${err?.message || "Unexpected error."}`);
      }
    } finally {
      if (activeJob?.id === jobId) {
        activeJob = null;
        await hideOverlayEverywhere();
      }
    }
  })();

  return {
    success: true,
    ok: true,
    status: "started",
    job_id: jobId,
    model: shortModel,
    message: "Generating code in background. Voice remains free; user can say stop or cancel anytime.",
  };
}

async function resolveActiveNormalTabId() {
  let tabId = graphManager.graph.active_tab_id;
  if (typeof tabId !== "number") {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      tabId = activeTab?.id ?? null;
    } catch {
      tabId = null;
    }
  }
  return tabId;
}

async function readEditorBufferFromTab(tabId) {
  const [execRes] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: () => {
      try {
        if (globalThis.monaco?.editor?.getModels) {
          const editors = globalThis.monaco.editor.getEditors?.() || [];
          const focused = editors.find((e) => e.hasTextFocus?.()) || editors[0];
          const model = focused?.getModel?.() || globalThis.monaco.editor.getModels()[0];
          if (model) {
            return {
              ok: true,
              editorType: "monaco",
              language: model.getLanguageId?.() || "",
              text: model.getValue(),
            };
          }
        }
      } catch {}
      try {
        const cmNodes = Array.from(document.querySelectorAll(".CodeMirror"));
        const cmEl = cmNodes.find((el) => el.contains(document.activeElement)) || cmNodes[0];
        if (cmEl?.CodeMirror) {
          return {
            ok: true,
            editorType: "codemirror5",
            language: "",
            text: cmEl.CodeMirror.getValue(),
          };
        }
      } catch {}
      try {
        const cm6Nodes = Array.from(document.querySelectorAll(".cm-editor"));
        const cm6El = cm6Nodes.find((el) => el.contains(document.activeElement)) || cm6Nodes[0];
        const view = cm6El?.querySelector(".cm-content")?.cmView?.view || cm6El?.cmView?.view;
        if (view?.state?.doc) {
          return {
            ok: true,
            editorType: "codemirror6",
            language: "",
            text: view.state.doc.toString(),
          };
        }
      } catch {}
      try {
        if (globalThis.ace?.edit) {
          const aceNodes = Array.from(document.querySelectorAll(".ace_editor"));
          const aceEl = aceNodes.find((el) => el.contains(document.activeElement)) || aceNodes[0];
          if (aceEl) {
            const editor = globalThis.ace.edit(aceEl);
            if (editor?.getValue) {
              return {
                ok: true,
                editorType: "ace",
                language: "",
                text: editor.getValue(),
              };
            }
          }
        }
      } catch {}
      const ta =
        (document.activeElement?.tagName === "TEXTAREA" && document.activeElement) ||
        document.querySelector("textarea");
      if (ta) {
        return {
          ok: true,
          editorType: "textarea",
          language: "",
          text: ta.value || "",
        };
      }
      return { ok: false, reason: "no_editor_found" };
    },
  });
  return execRes?.result || { ok: false, reason: "no_editor_found" };
}

async function scrollEditorToLine(tabId, lineNumber) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (line) => {
        try {
          if (globalThis.monaco?.editor?.getEditors) {
            const editors = globalThis.monaco.editor.getEditors() || [];
            const ed = editors.find((e) => e.hasTextFocus?.()) || editors[0];
            if (ed?.revealLineInCenter) {
              ed.revealLineInCenter(line);
              return true;
            }
          }
        } catch {}
        try {
          const cmNodes = Array.from(document.querySelectorAll(".CodeMirror"));
          const cmEl = cmNodes.find((el) => el.contains(document.activeElement)) || cmNodes[0];
          if (cmEl?.CodeMirror?.scrollIntoView) {
            cmEl.CodeMirror.scrollIntoView({ line: Math.max(0, line - 1), ch: 0 }, 80);
            return true;
          }
        } catch {}
        try {
          const cm6Nodes = Array.from(document.querySelectorAll(".cm-editor"));
          const cm6El = cm6Nodes.find((el) => el.contains(document.activeElement)) || cm6Nodes[0];
          const view = cm6El?.querySelector(".cm-content")?.cmView?.view || cm6El?.cmView?.view;
          if (view?.state?.doc) {
            const clamped = Math.max(1, Math.min(line, view.state.doc.lines));
            const pos = view.state.doc.line(clamped).from;
            view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
            return true;
          }
        } catch {}
        try {
          if (globalThis.ace?.edit) {
            const aceNodes = Array.from(document.querySelectorAll(".ace_editor"));
            const aceEl = aceNodes.find((el) => el.contains(document.activeElement)) || aceNodes[0];
            if (aceEl) {
              const ed = globalThis.ace.edit(aceEl);
              if (ed?.scrollToLine) {
                ed.scrollToLine(line, true, true, () => {});
                return true;
              }
            }
          }
        } catch {}
        return false;
      },
      args: [lineNumber],
    });
  } catch {
    // Non-fatal.
  }
}

async function handleReadCodeLines(args = {}) {
  const tabId = await resolveActiveNormalTabId();
  if (typeof tabId !== "number") {
    return { success: false, error_code: "ERR_TAB_NOT_FOUND", error_message: "No active tab." };
  }
  const buf = await readEditorBufferFromTab(tabId);
  if (!buf.ok) {
    return {
      success: false,
      error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
      error_message: "No supported code editor (Monaco, CodeMirror, Ace, or textarea) found on this tab.",
    };
  }
  const scrollToMatch = args.scroll_to_match !== false;
  if (args.query) {
    const res = searchCodeLines(buf.text, args.query);
    if (scrollToMatch && res.matches.length > 0) {
      await scrollEditorToLine(tabId, res.matches[0].line);
    }
    return {
      success: true,
      status: "ok",
      editorType: buf.editorType,
      language: buf.language,
      totalLines: res.totalLines,
      matches: res.matches,
    };
  }
  const win = sliceCodeWindow(buf.text, {
    startLine: args.start_line || 1,
    endLine: args.end_line ?? null,
  });
  if (scrollToMatch) {
    await scrollEditorToLine(tabId, win.startLine);
  }
  return {
    success: true,
    status: "ok",
    editorType: buf.editorType,
    language: buf.language,
    totalLines: win.totalLines,
    startLine: win.startLine,
    endLine: win.endLine,
    lines: win.formatted,
  };
}

async function handleEditCodeLines(args = {}) {
  const tabId = await resolveActiveNormalTabId();
  if (typeof tabId !== "number") {
    return { success: false, error_code: "ERR_TAB_NOT_FOUND", error_message: "No active tab." };
  }
  const buf = await readEditorBufferFromTab(tabId);
  if (!buf.ok) {
    return {
      success: false,
      error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
      error_message: "No supported code editor found on this tab.",
    };
  }
  const splice = spliceCodeLines(buf.text, {
    startLine: args.start_line,
    endLine: args.end_line,
    newCode: args.new_code,
    expectedSnippet: args.expected_snippet || null,
  });
  if (!splice.ok) {
    return {
      success: false,
      error_code: splice.error_code,
      error_message: splice.error_message,
      ...(splice.actualLines ? { actualLines: splice.actualLines } : {}),
    };
  }

  await scrollEditorToLine(tabId, splice.startLine);

  const [applyRes] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: (s, e, insertText, fullNextText) => {
      try {
        if (globalThis.monaco?.editor?.getEditors) {
          const editors = globalThis.monaco.editor.getEditors() || [];
          const ed = editors.find((x) => x.hasTextFocus?.()) || editors[0];
          const model = ed?.getModel?.();
          if (ed && model) {
            const isInsert = e < s;
            const endLine = isInsert ? s : e;
            const endCol = isInsert ? 1 : model.getLineMaxColumn(endLine);
            const textToWrite = isInsert ? `${insertText}\n` : insertText;
            ed.executeEdits("skydive", [
              {
                range: { startLineNumber: s, startColumn: 1, endLineNumber: endLine, endColumn: endCol },
                text: textToWrite,
                forceMoveMarkers: true,
              },
            ]);
            ed.revealLineInCenter?.(s);
            return { ok: true, editorType: "monaco" };
          }
        }
      } catch {}
      try {
        const cmNodes = Array.from(document.querySelectorAll(".CodeMirror"));
        const cmEl = cmNodes.find((el) => el.contains(document.activeElement)) || cmNodes[0];
        const cm = cmEl?.CodeMirror;
        if (cm && typeof cm.replaceRange === "function") {
          const isInsert = e < s;
          const from = { line: Math.max(0, s - 1), ch: 0 };
          const endIdx = isInsert ? Math.max(0, s - 1) : Math.max(0, e - 1);
          const to = isInsert ? from : { line: endIdx, ch: (cm.getLine(endIdx) || "").length };
          cm.replaceRange(isInsert ? `${insertText}\n` : insertText, from, to);
          cm.scrollIntoView?.(from, 80);
          return { ok: true, editorType: "codemirror5" };
        }
      } catch {}
      try {
        const cm6Nodes = Array.from(document.querySelectorAll(".cm-editor"));
        const cm6El = cm6Nodes.find((el) => el.contains(document.activeElement)) || cm6Nodes[0];
        const view = cm6El?.querySelector(".cm-content")?.cmView?.view || cm6El?.cmView?.view;
        if (view?.state?.doc && typeof view.dispatch === "function") {
          const isInsert = e < s;
          const doc = view.state.doc;
          const fromLine = doc.line(Math.max(1, Math.min(s, doc.lines)));
          const toLine = isInsert ? fromLine : doc.line(Math.max(1, Math.min(e, doc.lines)));
          view.dispatch({
            changes: {
              from: fromLine.from,
              to: isInsert ? fromLine.from : toLine.to,
              insert: isInsert ? `${insertText}\n` : insertText,
            },
            scrollIntoView: true,
          });
          return { ok: true, editorType: "codemirror6" };
        }
      } catch {}
      try {
        if (globalThis.ace?.edit) {
          const aceNodes = Array.from(document.querySelectorAll(".ace_editor"));
          const aceEl = aceNodes.find((el) => el.contains(document.activeElement)) || aceNodes[0];
          if (aceEl) {
            const ed = globalThis.ace.edit(aceEl);
            const session = ed?.getSession?.();
            if (ed && session) {
              ed.setValue(fullNextText, -1);
              ed.scrollToLine?.(s, true, true, () => {});
              return { ok: true, editorType: "ace" };
            }
          }
        }
      } catch {}
      const ta =
        (document.activeElement?.tagName === "TEXTAREA" && document.activeElement) ||
        document.querySelector("textarea");
      if (ta) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        if (setter) setter.call(ta, fullNextText);
        else ta.value = fullNextText;
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        ta.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, editorType: "textarea" };
      }
      return { ok: false, reason: "apply_failed" };
    },
    args: [splice.startLine, splice.endLine, splice.insertText, splice.nextText],
  });

  if (!applyRes?.result?.ok) {
    return {
      success: false,
      error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
      error_message: "Failed to apply line edit to editor.",
    };
  }
  return {
    success: true,
    status: "ok",
    editorType: applyRes.result.editorType,
    startLine: splice.startLine,
    endLine: splice.endLine,
    replacedLineCount: splice.replacedLineCount,
    newLineCount: splice.newLineCount,
  };
}

async function dismissResultCard(tabId) {
  if (typeof tabId !== "number") return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: "SKYDIVE_RESULT_CARD", show: false });
  } catch {
    // Ignore tabs without content script.
  }
}

const SHEET_CACHE_TTL_MS = 3000;
let sheetCache = null;

function invalidateSheetCache(tabId = null) {
  if (tabId === null || !sheetCache || sheetCache.tabId === tabId) {
    sheetCache = null;
  }
}

/**
 * Read live Google Sheets contents (zero OAuth) with 3s RAM cache:
 *   1. Live-first path: save #t-name-box -> select A1:Z200 -> CDP Ctrl+C -> read clipboard -> restore
 *   2. Fallback path: export?format=tsv&gid=<gid> with credentials: "include"
 */
async function readSheetTable(tabId, url, { forceClipboard = false, bypassCache = false } = {}) {
  const parsed = extractSpreadsheetInfo(url);
  if (!parsed) {
    return { ok: false, error: "Active tab is not a valid Google Sheets URL." };
  }

  if (
    !bypassCache &&
    !forceClipboard &&
    sheetCache &&
    sheetCache.tabId === tabId &&
    sheetCache.gid === parsed.gid &&
    Date.now() - sheetCache.capturedAt < SHEET_CACHE_TTL_MS
  ) {
    return { ok: true, method: "ram_cache", grid: sheetCache.grid };
  }

  const saveGrid = (method, grid) => {
    sheetCache = { tabId, gid: parsed.gid, grid, capturedAt: Date.now() };
    return { ok: true, method, grid };
  };

  // Live-first path: in-tab A1:Z200 clipboard snapshot (sees unsaved column renames immediately).
  try {
    const cfg = await getConfig();
    if (cfg.enableCdp && chrome.debugger) {
      const tab = await chrome.tabs.get(tabId);
      await focusTabForActivation(tab);
      const isMac = await chrome.scripting
        .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
        .then((r) => Boolean(r?.[0]?.result))
        .catch(() => false);
      const mod = isMac ? "Meta" : "Control";

      const tsv = await withDebugger(tabId, async (debuggee) => {
        await cdpDispatchKey(debuggee, "Escape");
        await new Promise((r) => setTimeout(r, 50));
        const prevBoxRes = await cdpEvaluate(
          debuggee,
          `(() => {
            const b = document.querySelector('#t-name-box, input[aria-label="Name box"]');
            return b ? { found: true, value: String(b.value || '').trim() } : { found: false, value: '' };
          })()`
        );
        if (!prevBoxRes?.result?.value?.found) return null;
        const prevSel = prevBoxRes.result.value.value;

        const nav = await navigateNameBox(debuggee, mod, "A1:Z200");
        if (!nav.ok) return null;
        await cdpDispatchKey(debuggee, `${mod}+c`);
        await new Promise((r) => setTimeout(r, 120));
        const [clipRead] = await chrome.scripting.executeScript({
          target: { tabId },
          func: async () => {
            try {
              return await navigator.clipboard.readText();
            } catch {
              return null;
            }
          },
        });
        if (prevSel && prevSel.toUpperCase() !== "A1:Z200") {
          navigateNameBox(debuggee, mod, prevSel).catch(() => {});
        }
        return clipRead?.result ?? null;
      });
      if (typeof tsv === "string" && tsv.replace(/\t/g, "").trim().length > 0) {
        return saveGrid("live_clipboard", parseTsvGrid(tsv));
      }
    }
  } catch {
    // Fall through to export TSV fallback.
  }

  // Fallback path: export?format=tsv&gid=<gid> inside tab context so Google session cookies apply.
  if (!forceClipboard) {
    try {
      const exportUrl = `https://docs.google.com/spreadsheets/d/${parsed.spreadsheetId}/export?format=tsv&gid=${parsed.gid}`;
      const [fetchRes] = await chrome.scripting.executeScript({
        target: { tabId },
        func: async (u) => {
          try {
            const res = await fetch(u, { credentials: "include" });
            if (!res.ok) return { ok: false, status: res.status };
            const ct = (res.headers.get("content-type") || "").toLowerCase();
            const text = await res.text();
            if (ct.includes("text/html") || /^\s*<!doctype|^\s*<html/i.test(text)) {
              return { ok: false, reason: "html_login_redirect" };
            }
            return { ok: true, tsv: text };
          } catch (err) {
            return { ok: false, reason: err?.message || "fetch_failed" };
          }
        },
        args: [exportUrl],
      });
      if (fetchRes?.result?.ok && typeof fetchRes.result.tsv === "string") {
        return saveGrid("export_tsv", parseTsvGrid(fetchRes.result.tsv));
      }
    } catch {
      // Fall through to error.
    }
  }

  return { ok: false, error: "Could not read Google Sheet contents." };
}

function normalizeCellForCompare(cellStr) {
  return String(cellStr || "")
    .replace(/^[^!]+!/, "")
    .trim()
    .toUpperCase();
}

async function readLiveActiveCellValue(debuggee) {
  try {
    const res = await cdpEvaluate(
      debuggee,
      `(() => {
        const el =
          document.querySelector('#t-formula-bar-input .cell-input') ||
          document.querySelector('[aria-label="Formula bar"] .cell-input') ||
          document.querySelector('#t-formula-bar-input') ||
          document.querySelector('.cell-input');
        if (!el) return '';
        const raw = typeof el.value === 'string' ? el.value : (el.innerText ?? el.textContent ?? '');
        return String(raw).replace(/\\u200b/g, '').trim();
      })()`
    );
    return String(res?.result?.value ?? "").trim();
  } catch {
    return "";
  }
}

async function navigateNameBox(debuggee, mod, targetCell) {
  const want = normalizeCellForCompare(targetCell);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await cdpDispatchKey(debuggee, "Escape");
    await new Promise((r) => setTimeout(r, 50));
    const focusRes = await cdpEvaluate(
      debuggee,
      `(() => {
        const box = document.querySelector('#t-name-box, input[aria-label="Name box"]');
        if (!box) return { found: false };
        box.focus();
        box.select();
        return { found: true };
      })()`
    );
    if (!focusRes?.result?.value?.found) {
      return { ok: false, found: false, actual: null };
    }
    await cdpDispatchKey(debuggee, `${mod}+a`);
    await chrome.debugger.sendCommand(debuggee, "Input.insertText", { text: targetCell });
    await cdpDispatchKey(debuggee, "Enter");
    await new Promise((r) => setTimeout(r, 110));

    const verifyRes = await cdpEvaluate(
      debuggee,
      `(() => {
        const box = document.querySelector('#t-name-box, input[aria-label="Name box"]');
        return box ? String(box.value || '').trim() : null;
      })()`
    );
    const actual = verifyRes?.result?.value ?? null;
    if (normalizeCellForCompare(actual) === want) {
      return { ok: true, found: true, actual };
    }
  }
  const finalCheck = await cdpEvaluate(
    debuggee,
    `(() => {
      const box = document.querySelector('#t-name-box, input[aria-label="Name box"]');
      return box ? String(box.value || '').trim() : null;
    })()`
  );
  return { ok: false, found: true, actual: finalCheck?.result?.value ?? null };
}

async function executeVerifiedSingleCellUpdate(tabId, tab, update, { allowRetryLiveRead = true, tabUrl = "" } = {}) {
  await focusTabForActivation(tab);
  const isMac = await chrome.scripting
    .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
    .then((r) => Boolean(r?.[0]?.result))
    .catch(() => false);
  const mod = isMac ? "Meta" : "Control";
  const cleanValue = sanitizeSingleCellValue(update.value);

  return await withDebugger(
    tabId,
    async (debuggee) => {
      // Gate 2: Live pre-write column header verification (when updating by header name).
      if (update.expectedHeader && update.headerCell) {
        const hdrNav = await navigateNameBox(debuggee, mod, update.headerCell);
        if (!hdrNav.ok) {
          return {
            ok: false,
            error_code: "ERR_CELL_JUMP_FAILED",
            error_message: hdrNav.found
              ? `Could not select header cell ${update.headerCell} (landed on ${hdrNav.actual}).`
              : "Google Sheets Name Box (#t-name-box) not found.",
          };
        }
        const liveHeader = await readLiveActiveCellValue(debuggee);
        if (!headersMatch(update.expectedHeader, liveHeader)) {
          return {
            ok: false,
            headerMismatch: true,
            allowRetryLiveRead,
            error_code: "ERR_PERMISSION_DENIED",
            error_message: `Column mismatch: ${update.headerCell} is '${liveHeader}', expected '${update.expectedHeader}'. Refusing to overwrite.`,
          };
        }
      }

      // Gate 1: Navigate deterministically to target cell and verify #t-name-box.
      const nav = await navigateNameBox(debuggee, mod, update.cell);
      if (!nav.ok) {
        return {
          ok: false,
          error_code: "ERR_CELL_JUMP_FAILED",
          error_message: nav.found
            ? `Could not select target cell ${update.cell} (landed on ${nav.actual}). Aborting without writing.`
            : "Google Sheets Name Box (#t-name-box) not found.",
        };
      }
      const previousValue = await readLiveActiveCellValue(debuggee);

      // Gate 3: Atomic single-cell write via clipboard paste + post-write readback.
      const copyRes = await chrome.scripting.executeScript({
        target: { tabId },
        func: async (textToCopy) => {
          try {
            await navigator.clipboard.writeText(textToCopy);
            return true;
          } catch {
            try {
              const ta = document.createElement("textarea");
              ta.value = textToCopy;
              ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;";
              document.body.appendChild(ta);
              ta.select();
              const ok = document.execCommand("copy");
              ta.remove();
              return ok;
            } catch {
              return false;
            }
          }
        },
        args: [cleanValue],
      });
      if (!copyRes?.[0]?.result) {
        return {
          ok: false,
          error_code: "ERR_PERMISSION_DENIED",
          error_message: "Failed to copy sanitized cell value to clipboard.",
        };
      }
      await cdpDispatchKey(debuggee, `${mod}+v`);
      await new Promise((r) => setTimeout(r, 120));

      // Re-select target cell (so user visually sees the edited cell & Enter didn't drift it)
      // and verify the live Formula Bar readback value.
      await navigateNameBox(debuggee, mod, update.cell);
      const actualNewValue = await readLiveActiveCellValue(debuggee);
      const verified = valuesMatchReadback(cleanValue, actualNewValue);

      return {
        ok: verified,
        verified,
        cell: update.cell,
        header: update.expectedHeader || update.column || "",
        previousValue,
        newValue: actualNewValue,
        error_code: verified ? null : "ERR_INPUT_NOT_ACCEPTED",
        error_message: verified
          ? null
          : `Readback mismatch at ${update.cell}: expected '${cleanValue}', got '${actualNewValue}'.`,
      };
    },
    { bringToFront: true }
  );
}

async function handleSheetsWriteData(args = {}) {
  const mode = String(args.mode || "write").trim().toLowerCase();
  const tabId = await resolveActiveNormalTabId();
  if (typeof tabId !== "number") {
    return { success: false, error_code: "ERR_TAB_NOT_FOUND", error_message: "No active tab." };
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { success: false, error_code: "ERR_TAB_NOT_FOUND", error_message: "Tab not found." };
  }
  const tabUrl = String(tab.url || "");

  if (mode === "inspect") {
    const read = await readSheetTable(tabId, tabUrl);
    if (!read.ok) {
      return { success: false, error_code: "ERR_ELEMENT_NOT_INTERACTABLE", error_message: read.error };
    }
    const hint = inferNextSequenceHint(read.grid);
    return {
      success: true,
      ok: true,
      status: "ok",
      method: read.method,
      headerRowNumber: read.grid.headerRowNumber,
      headers: hint.headers,
      blankHeaderCols: read.grid.blankHeaderCols || [],
      totalRows: read.grid.totalRows,
      nextEmptyRow: read.grid.nextEmptyRow,
      nextEmptyCell: hint.nextEmptyCell,
      lastRowsPreview: hint.lastRowsPreview,
      idHint: hint.idHint,
    };
  }

  if (mode === "undo") {
    await dismissResultCard(tabId);
    await focusTabForActivation(tab);
    const isMac = await chrome.scripting
      .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
      .then((r) => Boolean(r?.[0]?.result))
      .catch(() => false);
    const mod = isMac ? "Meta" : "Control";
    await withDebugger(
      tabId,
      async (debuggee) => {
        await cdpDispatchKey(debuggee, "Escape");
        await new Promise((r) => setTimeout(r, 50));
        await cdpDispatchKey(debuggee, `${mod}+z`);
      },
      { bringToFront: true }
    );
    invalidateSheetCache(tabId);
    return { success: true, ok: true, status: "ok", undone: true, summary: "Undid last Google Sheets change." };
  }

  if (mode === "clear_range") {
    const validRange = validateRangeRef(args.range || args.cell);
    if (!validRange.ok) {
      return {
        success: false,
        ok: false,
        stopRetrying: true,
        errorType: "shape_mismatch",
        error_code: "ERR_PERMISSION_DENIED",
        error_message: validRange.error,
      };
    }
    await dismissResultCard(tabId);
    await focusTabForActivation(tab);
    const isMac = await chrome.scripting
      .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
      .then((r) => Boolean(r?.[0]?.result))
      .catch(() => false);
    const mod = isMac ? "Meta" : "Control";
    const clearRes = await withDebugger(
      tabId,
      async (debuggee) => {
        const nav = await navigateNameBox(debuggee, mod, validRange.range);
        if (!nav.ok) {
          return {
            ok: false,
            error_code: "ERR_CELL_JUMP_FAILED",
            error_message: `Could not select range '${validRange.range}' (landed on ${nav.actual}).`,
          };
        }
        await cdpDispatchKey(debuggee, "Delete");
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true, clearedRange: validRange.range };
      },
      { bringToFront: true }
    );
    if (!clearRes?.ok) {
      return { success: false, ok: false, error_code: clearRes?.error_code || "ERR_ELEMENT_NOT_INTERACTABLE", error_message: clearRes?.error_message || "Failed to clear range." };
    }
    invalidateSheetCache(tabId);
    return {
      success: true,
      ok: true,
      status: "ok",
      clearedRange: validRange.range,
      summary: `Cleared ${validRange.range}.`,
    };
  }

  if (mode === "update_cell") {
    const validCell = validateCellRef(args.cell);
    if (!validCell.ok || validCell.cell.includes(":")) {
      return {
        success: false,
        ok: false,
        stopRetrying: true,
        errorType: "shape_mismatch",
        error_code: "ERR_PERMISSION_DENIED",
        error_message: validCell.ok ? `update_cell expects a single cell, got range '${validCell.cell}'.` : validCell.error,
      };
    }
    await dismissResultCard(tabId);
    const res = await executeVerifiedSingleCellUpdate(
      tabId,
      tab,
      {
        cell: validCell.cell,
        column: validCell.cell,
        expectedHeader: "",
        headerCell: "",
        value: sanitizeSingleCellValue(args.value ?? args.data ?? ""),
      },
      { allowRetryLiveRead: false, tabUrl }
    );
    if (!res.ok) {
      return {
        success: false,
        ok: false,
        verified: false,
        error_code: res.error_code || "ERR_ELEMENT_NOT_INTERACTABLE",
        error_message: res.error_message || "Failed to update cell.",
      };
    }
    invalidateSheetCache(tabId);
    return {
      success: true,
      ok: true,
      status: "ok",
      verified: true,
      cell: res.cell,
      previousValue: res.previousValue,
      newValue: res.newValue,
      summary: `Updated ${res.cell} from '${res.previousValue}' to '${res.newValue}' (verified).`,
    };
  }

  if (mode === "fill_column") {
    await dismissResultCard(tabId);
    const ser = buildColumnFillTsv(args.values);
    if (!ser.ok) {
      return {
        success: false,
        ok: false,
        stopRetrying: true,
        errorType: ser.errorType || "shape_mismatch",
        error_code: "ERR_PERMISSION_DENIED",
        error_message: ser.error,
      };
    }
    const read = await readSheetTable(tabId, tabUrl);
    if (!read.ok) {
      return { success: false, ok: false, error_code: "ERR_ELEMENT_NOT_INTERACTABLE", error_message: read.error };
    }
    const resolvedCol = resolveColumnStrict(args.column, read.grid.headers);
    if (!resolvedCol.ok) {
      return {
        success: false,
        ok: false,
        stopRetrying: true,
        errorType: "column_mismatch",
        error_code: "ERR_PERMISSION_DENIED",
        error_message: resolvedCol.error,
        availableHeaders: resolvedCol.availableHeaders,
      };
    }
    const headerRowNumber = read.grid.headerRowNumber || 1;
    const startRow =
      Number.isInteger(args.start_row) && args.start_row >= 1
        ? args.start_row
        : headerRowNumber + 1;
    const existingCells = [];
    for (let i = 0; i < ser.rows; i += 1) {
      const targetRow = startRow + i;
      const dataIdx = targetRow - (headerRowNumber + 1);
      existingCells.push(dataIdx >= 0 ? String(read.grid.rows[dataIdx]?.[resolvedCol.index] ?? "") : "");
    }
    const colCheck = detectColumnCollision(existingCells, ser.values, {
      startRow,
      columnLetter: resolvedCol.letter,
      force: Boolean(args.force),
    });
    if (!colCheck.ok) {
      return {
        success: false,
        ok: false,
        ...colCheck,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: colCheck.message,
      };
    }

    const topCell = `${resolvedCol.letter}${startRow}`;
    const bottomCell = `${resolvedCol.letter}${startRow + ser.rows - 1}`;
    await focusTabForActivation(tab);
    const isMac = await chrome.scripting
      .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
      .then((r) => Boolean(r?.[0]?.result))
      .catch(() => false);
    const mod = isMac ? "Meta" : "Control";

    const fillRes = await withDebugger(
      tabId,
      async (debuggee) => {
        // Only run Gate 2 live header check when caller referenced column by header name.
        if (!resolvedCol.isLetterInput && resolvedCol.header) {
          const hdrCell = `${resolvedCol.letter}${headerRowNumber}`;
          const hdrNav = await navigateNameBox(debuggee, mod, hdrCell);
          if (!hdrNav.ok) {
            return { ok: false, error_code: "ERR_CELL_JUMP_FAILED", error_message: `Could not verify header cell ${hdrCell}.` };
          }
          const liveHeader = await readLiveActiveCellValue(debuggee);
          if (!headersMatch(resolvedCol.header, liveHeader)) {
            return {
              ok: false,
              stopRetrying: true,
              errorType: "column_mismatch",
              error_code: "ERR_PERMISSION_DENIED",
              error_message: `Column mismatch: ${hdrCell} is '${liveHeader}', expected '${resolvedCol.header}'.`,
            };
          }
        }
        const nav = await navigateNameBox(debuggee, mod, topCell);
        if (!nav.ok) {
          return { ok: false, error_code: "ERR_CELL_JUMP_FAILED", error_message: `Could not select ${topCell}.` };
        }
        const copyRes = await chrome.scripting.executeScript({
          target: { tabId },
          func: async (textToCopy) => {
            try {
              await navigator.clipboard.writeText(textToCopy);
              return true;
            } catch {
              try {
                const ta = document.createElement("textarea");
                ta.value = textToCopy;
                ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;";
                document.body.appendChild(ta);
                ta.select();
                const ok = document.execCommand("copy");
                ta.remove();
                return ok;
              } catch {
                return false;
              }
            }
          },
          args: [ser.tsv],
        });
        if (!copyRes?.[0]?.result) {
          return { ok: false, error_code: "ERR_PERMISSION_DENIED", error_message: "Failed to write column TSV to clipboard." };
        }
        await cdpDispatchKey(debuggee, `${mod}+v`);
        await new Promise((r) => setTimeout(r, 150));
        await navigateNameBox(debuggee, mod, topCell);
        const topRead = await readLiveActiveCellValue(debuggee);
        await navigateNameBox(debuggee, mod, bottomCell);
        const bottomRead = await readLiveActiveCellValue(debuggee);
        const verified =
          valuesMatchReadback(ser.values[0], topRead) &&
          valuesMatchReadback(ser.values[ser.rows - 1], bottomRead);
        return { ok: true, verified, topRead, bottomRead };
      },
      { bringToFront: true }
    );
    if (!fillRes?.ok) {
      return { success: false, ok: false, ...fillRes };
    }
    invalidateSheetCache(tabId);
    const rangeLabel = ser.rows === 1 ? topCell : `${topCell}:${bottomCell}`;
    return {
      success: true,
      ok: true,
      status: "ok",
      verified: fillRes.verified,
      column: resolvedCol.header || resolvedCol.letter,
      range: rangeLabel,
      rows: ser.rows,
      cols: 1,
      summary: `Filled ${resolvedCol.header || resolvedCol.letter} (${rangeLabel}) with ${ser.rows} value(s).`,
    };
  }

  if (mode === "append_rows") {
    await dismissResultCard(tabId);
    const read = await readSheetTable(tabId, tabUrl);
    if (!read.ok) {
      return { success: false, ok: false, error_code: "ERR_ELEMENT_NOT_INTERACTABLE", error_message: read.error };
    }
    const ser = buildRowsAppendTsv(args.rows, read.grid.headers, { skipHeaderIfMatches: true });
    if (!ser.ok) {
      return {
        success: false,
        ok: false,
        stopRetrying: true,
        errorType: ser.errorType || "shape_mismatch",
        error_code: "ERR_PERMISSION_DENIED",
        error_message: ser.error,
        ...(ser.expectedCols ? { expectedCols: ser.expectedCols } : {}),
        ...(ser.actualRowLengths ? { actualRowLengths: ser.actualRowLengths } : {}),
      };
    }
    if (!args.force) {
      const dupCheck = detectDuplicateAppend(read.grid, ser.tsv);
      if (dupCheck.duplicateDetected) {
        return {
          success: false,
          ok: false,
          stopRetrying: true,
          errorType: "duplicate_detected",
          duplicateDetected: true,
          existingRow: dupCheck.existingRow,
          matchedValue: dupCheck.matchedValue,
          suggestion: dupCheck.suggestion,
          error_code: "ERR_PERMISSION_DENIED",
          error_message: `Blocked duplicate append: '${dupCheck.matchedValue}' already exists at row ${dupCheck.existingRow}. ${dupCheck.suggestion}`,
        };
      }
    }
    const targetCell = read.grid.nextEmptyCell;
    await focusTabForActivation(tab);
    const isMac = await chrome.scripting
      .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
      .then((r) => Boolean(r?.[0]?.result))
      .catch(() => false);
    const mod = isMac ? "Meta" : "Control";
    const appendRes = await withDebugger(
      tabId,
      async (debuggee) => {
        const nav = await navigateNameBox(debuggee, mod, targetCell);
        if (!nav.ok) {
          return { ok: false, error_code: "ERR_CELL_JUMP_FAILED", error_message: `Could not select ${targetCell}.` };
        }
        const copyRes = await chrome.scripting.executeScript({
          target: { tabId },
          func: async (textToCopy) => {
            try {
              await navigator.clipboard.writeText(textToCopy);
              return true;
            } catch {
              try {
                const ta = document.createElement("textarea");
                ta.value = textToCopy;
                ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;";
                document.body.appendChild(ta);
                ta.select();
                const ok = document.execCommand("copy");
                ta.remove();
                return ok;
              } catch {
                return false;
              }
            }
          },
          args: [ser.tsv],
        });
        if (!copyRes?.[0]?.result) {
          return { ok: false, error_code: "ERR_PERMISSION_DENIED", error_message: "Failed to write rows TSV to clipboard." };
        }
        await cdpDispatchKey(debuggee, `${mod}+v`);
        return { ok: true, cell: targetCell };
      },
      { bringToFront: true }
    );
    if (!appendRes?.ok) {
      return { success: false, ok: false, ...appendRes };
    }
    invalidateSheetCache(tabId);
    return {
      success: true,
      ok: true,
      status: "ok",
      cell: targetCell,
      rows: ser.rows,
      cols: ser.cols,
      summary: `Appended ${ser.rows} row(s) starting at ${targetCell}.`,
    };
  }

  if (mode === "update_row") {
    await dismissResultCard(tabId);
    const runUpdateAttempt = async (forceClipboard = false) => {
      const read = await readSheetTable(tabId, tabUrl, { forceClipboard });
      let grid = read.ok ? read.grid : null;
      let matchedRowNumber = null;
      let lookupMethod = read.ok ? read.method : null;

      if (grid) {
        const rowMatch = findRowMatches(grid, {
          match: args.match ?? null,
          rowNumber: args.row ?? null,
        });
        if (rowMatch.ok) {
          matchedRowNumber = rowMatch.rowNumber;
        } else if (rowMatch.ambiguousMatches?.length > 1) {
          return {
            success: false,
            error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
            error_message: `${rowMatch.error} Did not create a new row.`,
            ambiguousMatches: rowMatch.ambiguousMatches,
            availableHeaders: grid.headers,
          };
        }
      }

      // Live Google Sheets Ctrl+F fallback when export?format=tsv failed or missed a newly added row.
      if (matchedRowNumber === null && args.match) {
        const ctrlF = await findRowViaSheetsCtrlF(tabId, tab, String(args.match));
        if (!ctrlF.ok) {
          return {
            success: false,
            error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
            error_message: ctrlF.ambiguous
              ? `Multiple rows (${ctrlF.matchCount}) matched '${args.match}' in live Find. Specify a row number or unique ID — did not create a new row.`
              : `Could not find unique row for '${args.match}' — did not create a new row.`,
            ...(ctrlF.ambiguous ? { ambiguous: true, matchCount: ctrlF.matchCount } : {}),
            ...(ctrlF.notFound ? { notFound: true } : {}),
            ...(grid?.headers ? { availableHeaders: grid.headers } : {}),
          };
        }
        matchedRowNumber = ctrlF.row;
        lookupMethod = "sheets_ctrl_f";
      }

      if (matchedRowNumber === null) {
        return {
          success: false,
          error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
          error_message: `Could not find unique row for '${args.match ?? args.row}' — did not create a new row.`,
          ...(grid?.headers ? { availableHeaders: grid.headers } : {}),
        };
      }

      // If export was unavailable or forceClipboard requested, read live Row 1 headers directly.
      if (!grid || !Array.isArray(grid.headers) || grid.headers.length === 0) {
        const liveHdr = await readHeaderRowLive(tabId, tab);
        if (!liveHdr.ok) {
          return {
            success: false,
            error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
            error_message: liveHdr.error || "Could not read live column headers from Row 1.",
          };
        }
        grid = {
          headers: liveHdr.headers,
          headerRowNumber: 1,
          rows: [],
          totalRows: matchedRowNumber,
          nextEmptyRow: matchedRowNumber + 1,
          nextEmptyCell: `A${matchedRowNumber + 1}`,
        };
      }

      const mapped = buildRowCellUpdates(grid, matchedRowNumber, args.updates || {});
      if (!mapped.ok) {
        return {
          success: false,
          error_code: "ERR_PERMISSION_DENIED",
          error_message: mapped.errors.join("; ") || "No valid column updates provided.",
          availableHeaders: grid.headers,
        };
      }

      const updatedCells = [];
      for (const u of mapped.updates) {
        const res = await executeVerifiedSingleCellUpdate(tabId, tab, u, {
          allowRetryLiveRead: !forceClipboard,
          tabUrl,
        });
        if (!res.ok) {
          if (res.headerMismatch && !forceClipboard) {
            return { retryWithClipboard: true, error: res.error_message };
          }
          return {
            success: false,
            verified: false,
            error_code: res.error_code || "ERR_ELEMENT_NOT_INTERACTABLE",
            error_message: res.error_message || "Failed to update cell.",
          };
        }
        updatedCells.push({
          cell: res.cell,
          header: res.header,
          previousValue: res.previousValue,
          newValue: res.newValue,
          verified: true,
        });
      }

      const first = updatedCells[0];
      const summary = first
        ? `Updated ${args.match || `row ${matchedRowNumber}`}'s ${first.header || "cell"} at ${first.cell} from '${first.previousValue}' to '${first.newValue}' (verified).`
        : `Updated row ${matchedRowNumber} (verified).`;
      return {
        success: true,
        status: "ok",
        verified: true,
        lookupMethod,
        matchedRow: matchedRowNumber,
        updatedCells,
        summary,
      };
    };

    const firstAttempt = await runUpdateAttempt(false);
    if (firstAttempt?.retryWithClipboard) {
      const secondAttempt = await runUpdateAttempt(true);
      if (secondAttempt?.success) invalidateSheetCache(tabId);
      return secondAttempt;
    }
    if (firstAttempt?.success) invalidateSheetCache(tabId);
    return firstAttempt;
  }

  let targetCell = args.cell;
  let rawData = args.data;
  if (mode === "append") {
    const read = await readSheetTable(tabId, tabUrl);
    if (!read.ok) {
      return { success: false, error_code: "ERR_ELEMENT_NOT_INTERACTABLE", error_message: read.error };
    }
    targetCell = read.grid.nextEmptyCell;
    const conv = convertTableToTsv(rawData, args.format || "auto");
    rawData = stripHeaderIfRequested(conv.tsv, false);
    const dupCheck = detectDuplicateAppend(read.grid, rawData);
    if (dupCheck.duplicateDetected) {
      return {
        success: false,
        duplicateDetected: true,
        existingRow: dupCheck.existingRow,
        matchedValue: dupCheck.matchedValue,
        suggestion: dupCheck.suggestion,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: `Blocked duplicate append: '${dupCheck.matchedValue}' already exists at row ${dupCheck.existingRow}. ${dupCheck.suggestion}`,
      };
    }
  }

  const valid = validateCellRef(targetCell);
  if (!valid.ok) {
    return { success: false, error_code: "ERR_PERMISSION_DENIED", error_message: valid.error };
  }
  const { tsv, rows, cols } = convertTableToTsv(rawData, mode === "append" ? "tsv" : args.format || "auto");
  if (!tsv) {
    return { success: false, error_code: "ERR_PERMISSION_DENIED", error_message: "No data to write." };
  }

  await dismissResultCard(tabId);
  await focusTabForActivation(tab);

  const isMac = await chrome.scripting
    .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
    .then((r) => Boolean(r?.[0]?.result))
    .catch(() => false);
  const mod = isMac ? "Meta" : "Control";

  const result = await withDebugger(
    tabId,
    async (debuggee) => {
      // 1. Exit any active cell editor or Formula Bar trap.
      await cdpDispatchKey(debuggee, "Escape");
      await new Promise((r) => setTimeout(r, 60));

      // 2. Focus Name Box, enter cell ref, press Enter (jumps to cell & focuses grid).
      const jump = async () => {
        const res = await cdpEvaluate(
          debuggee,
          `(() => {
            const box = document.querySelector('#t-name-box, input[aria-label="Name box"]');
            if (!box) return { found: false };
            box.focus();
            box.select();
            return { found: true };
          })()`
        );
        if (!res?.result?.value?.found) return { found: false, verified: null };
        await cdpDispatchKey(debuggee, `${mod}+a`);
        await chrome.debugger.sendCommand(debuggee, "Input.insertText", { text: valid.cell });
        await cdpDispatchKey(debuggee, "Enter");
        await new Promise((r) => setTimeout(r, 110));
        const verifyRes = await cdpEvaluate(
          debuggee,
          `(() => {
            const box = document.querySelector('#t-name-box, input[aria-label="Name box"]');
            return box ? String(box.value || '').trim() : null;
          })()`
        );
        return { found: true, verified: verifyRes?.result?.value ?? null };
      };

      let jumpRes = await jump();
      if (!jumpRes.found) {
        return {
          success: false,
          error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
          error_message: "Google Sheets Name Box (#t-name-box) not found on this tab.",
        };
      }
      if ((jumpRes.verified || "").toUpperCase() !== valid.cell.toUpperCase()) {
        jumpRes = await jump();
      }

      // 3. Copy TSV cleanly inside tab (clipboard API with hidden textarea execCommand fallback).
      const copyRes = await chrome.scripting.executeScript({
        target: { tabId },
        func: async (textToCopy) => {
          try {
            await navigator.clipboard.writeText(textToCopy);
            return true;
          } catch {
            try {
              const ta = document.createElement("textarea");
              ta.value = textToCopy;
              ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;";
              document.body.appendChild(ta);
              ta.select();
              const ok = document.execCommand("copy");
              ta.remove();
              return ok;
            } catch {
              return false;
            }
          }
        },
        args: [tsv],
      });
      if (!copyRes?.[0]?.result) {
        return {
          success: false,
          error_code: "ERR_PERMISSION_DENIED",
          error_message: "Failed to write TSV data to clipboard.",
        };
      }

      // 4. Atomic Ctrl+V paste into Google Sheets grid.
      await cdpDispatchKey(debuggee, `${mod}+v`);
      return {
        success: true,
        status: "ok",
        cell: valid.cell,
        verifiedCell: jumpRes.verified || valid.cell,
        rows,
        cols,
      };
    },
    { bringToFront: true }
  );

  if (result?.success) {
    invalidateSheetCache(tabId);
  }
  return result;
}

async function findRowViaSheetsCtrlF(tabId, tab, matchText) {
  const query = String(matchText || "").trim();
  if (!query) return { ok: false, notFound: true, error: "Empty match query." };
  const cfg = await getConfig();
  if (!cfg.enableCdp || !chrome.debugger) {
    return { ok: false, error: "CDP Assist is disabled; cannot run live Ctrl+F lookup." };
  }
  await focusTabForActivation(tab);
  const isMac = await chrome.scripting
    .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
    .then((r) => Boolean(r?.[0]?.result))
    .catch(() => false);
  const findCombo = isMac ? "Meta+f" : "Control+f";

  return await withDebugger(
    tabId,
    async (debuggee) => {
      await cdpDispatchKey(debuggee, "Escape");
      await new Promise((r) => setTimeout(r, 60));
      await cdpDispatchKey(debuggee, findCombo);
      await new Promise((r) => setTimeout(r, 130));

      const focusRes = await cdpEvaluate(
        debuggee,
        `(() => {
          const active = document.activeElement;
          const isTextInput = (el) => el && el.tagName === 'INPUT' && (el.type === 'text' || !el.type || el.type === 'search');
          let input = isTextInput(active) ? active : null;
          if (!input) {
            const candidates = Array.from(document.querySelectorAll('input')).filter((el) => {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return false;
              const aria = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').toLowerCase();
              return aria.includes('find') || Boolean(el.closest('[role="dialog"], .docs-findinput-container, .waffle-find-bar'));
            });
            input = candidates[candidates.length - 1] || null;
          }
          if (!input) return { found: false };
          input.focus();
          input.select?.();
          return { found: true };
        })()`
      );
      if (!focusRes?.result?.value?.found) {
        await cdpDispatchKey(debuggee, "Escape");
        return { ok: false, error: "Google Sheets Find bar input not found." };
      }

      await chrome.debugger.sendCommand(debuggee, "Input.insertText", { text: query });
      await new Promise((r) => setTimeout(r, 190));

      const countRes = await cdpEvaluate(
        debuggee,
        `(() => {
          const nodes = Array.from(document.querySelectorAll('span, div')).filter((el) => {
            if (el.children.length > 0) return false;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return false;
            const t = (el.textContent || '').trim();
            return /^\\d+\\s+of\\s+\\d+$/i.test(t);
          });
          return nodes.length ? (nodes[nodes.length - 1].textContent || '').trim() : '';
        })()`
      );
      const parsedCount = parseSheetsFindCounter(countRes?.result?.value || "");
      if (parsedCount.notFound) {
        await cdpDispatchKey(debuggee, "Escape");
        return { ok: false, notFound: true, matchCount: 0 };
      }
      if (parsedCount.ambiguous) {
        await cdpDispatchKey(debuggee, "Escape");
        return { ok: false, ambiguous: true, matchCount: parsedCount.total };
      }

      await cdpDispatchKey(debuggee, "Enter");
      await new Promise((r) => setTimeout(r, 110));
      await cdpDispatchKey(debuggee, "Escape");
      await new Promise((r) => setTimeout(r, 60));

      const boxRes = await cdpEvaluate(
        debuggee,
        `(() => {
          const b = document.querySelector('#t-name-box, input[aria-label="Name box"]');
          return b ? String(b.value || '').trim() : '';
        })()`
      );
      const cellInfo = parseCellRefToRowCol(boxRes?.result?.value || "");
      if (!cellInfo) {
        return { ok: false, error: "Could not read active cell reference after Ctrl+F jump." };
      }
      return { ok: true, ...cellInfo, matchCount: parsedCount.parsed ? parsedCount.total : 1 };
    },
    { bringToFront: true }
  );
}

async function readHeaderRowLive(tabId, tab) {
  try {
    const cfg = await getConfig();
    if (!cfg.enableCdp || !chrome.debugger) {
      return { ok: false, error: "CDP Assist is disabled; cannot read live headers." };
    }
    await focusTabForActivation(tab);
    const isMac = await chrome.scripting
      .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
      .then((r) => Boolean(r?.[0]?.result))
      .catch(() => false);
    const mod = isMac ? "Meta" : "Control";

    const tsv = await withDebugger(tabId, async (debuggee) => {
      const nav = await navigateNameBox(debuggee, mod, "A1:Z1");
      if (!nav.ok) return null;
      await cdpDispatchKey(debuggee, `${mod}+c`);
      await new Promise((r) => setTimeout(r, 120));
      const [clipRead] = await chrome.scripting.executeScript({
        target: { tabId },
        func: async () => {
          try {
            return await navigator.clipboard.readText();
          } catch {
            return null;
          }
        },
      });
      return clipRead?.result ?? null;
    });
    if (typeof tsv === "string" && tsv.trim().length > 0) {
      const firstLine = tsv.replace(/\r\n/g, "\n").split("\n")[0] || "";
      const headers = firstLine.replace(/\r$/, "").split("\t").map((c) => c.trim());
      while (headers.length > 0 && headers[headers.length - 1] === "") headers.pop();
      if (headers.length > 0) {
        return { ok: true, headers };
      }
    }
  } catch (err) {
    return { ok: false, error: err?.message || "Failed to read live Row 1 headers." };
  }
  return { ok: false, error: "Row 1 headers appear empty or clipboard access was denied." };
}

async function handleWorkspaceFindReplace(args = {}) {
  const findText = String(args.find_text || "");
  const replaceText = String(args.replace_text ?? "");
  const replaceAll = Boolean(args.replace_all);
  const range = args.range ? String(args.range).trim() : "";
  if (!findText) {
    return { success: false, error_code: "ERR_PERMISSION_DENIED", error_message: "find_text is required." };
  }
  const tabId = await resolveActiveNormalTabId();
  if (typeof tabId !== "number") {
    return { success: false, error_code: "ERR_TAB_NOT_FOUND", error_message: "No active tab." };
  }
  const tab = await chrome.tabs.get(tabId);
  const tabUrl = String(tab.url || "");
  const isSheets = tabUrl.includes("docs.google.com/spreadsheets");
  const matchEntireCell =
    args.match_entire_cell !== undefined ? Boolean(args.match_entire_cell) : isSheets;
  const matchCase = Boolean(args.match_case);

  if (range) {
    const vr = validateCellRef(range);
    if (!vr.ok) {
      return { success: false, error_code: "ERR_PERMISSION_DENIED", error_message: vr.error };
    }
  }

  await focusTabForActivation(tab);

  const isMac = await chrome.scripting
    .executeScript({ target: { tabId }, func: () => /Mac|iPhone|iPad/i.test(navigator.platform || "") })
    .then((r) => Boolean(r?.[0]?.result))
    .catch(() => false);
  const mod = isMac ? "Meta" : "Control";
  const combo = isMac ? "Meta+Shift+h" : "Control+h";

  return await withDebugger(
    tabId,
    async (debuggee) => {
      await cdpDispatchKey(debuggee, "Escape");
      await new Promise((r) => setTimeout(r, 60));

      if (isSheets && range) {
        const nav = await navigateNameBox(debuggee, mod, range);
        if (!nav.ok) {
          return {
            success: false,
            error_code: "ERR_CELL_JUMP_FAILED",
            error_message: `Could not select range '${range}' before Find & Replace.`,
          };
        }
      }

      await cdpDispatchKey(debuggee, combo);
      await new Promise((r) => setTimeout(r, 260));
      const execRes = await cdpEvaluate(
        debuggee,
        `(() => {
          const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .docs-findinput-container'));
          const dialog = dialogs.find((d) => {
            const r = d.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && d.querySelectorAll('input[type="text"], input:not([type])').length >= 2;
          }) || dialogs[0];
          if (!dialog) return { ok: false, error: 'Find & Replace dialog did not open.' };
          const inputs = Array.from(dialog.querySelectorAll('input[type="text"], input:not([type])'));
          if (inputs.length < 2) return { ok: false, error: 'Find & Replace inputs not found.' };
          const setVal = (el, v) => {
            el.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(el, v);
            else el.value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          setVal(inputs[0], ${JSON.stringify(findText)});
          setVal(inputs[1], ${JSON.stringify(replaceText)});

          const setCheckbox = (labelNeedle, desired) => {
            const boxes = Array.from(dialog.querySelectorAll('input[type="checkbox"], [role="checkbox"]'));
            for (const box of boxes) {
              const container = box.closest('label, tr, div') || box.parentElement;
              const txt = ((container?.textContent || '') + ' ' + (box.getAttribute('aria-label') || '')).toLowerCase();
              if (txt.includes(labelNeedle)) {
                const checked = box.type === 'checkbox'
                  ? Boolean(box.checked)
                  : box.getAttribute('aria-checked') === 'true';
                if (checked !== desired) box.click();
                break;
              }
            }
          };
          if (${isSheets ? "true" : "false"}) {
            setCheckbox('match entire cell', ${matchEntireCell ? "true" : "false"});
            setCheckbox('match case', ${matchCase ? "true" : "false"});
          }

          const buttons = Array.from(dialog.querySelectorAll('button, [role="button"]'));
          const wantLabel = ${replaceAll ? "'replace all'" : "'replace'"};
          const btn = buttons.find((b) => (b.textContent || '').trim().toLowerCase() === wantLabel);
          if (!btn) return { ok: false, error: 'Replace button not found.' };
          btn.click();

          const doneBtn = buttons.find((b) => (b.textContent || '').trim().toLowerCase() === 'done');
          if (doneBtn) setTimeout(() => doneBtn.click(), 120);
          return { ok: true };
        })()`
      );
      await new Promise((r) => setTimeout(r, 200));
      await cdpDispatchKey(debuggee, "Escape");
      const val = execRes?.result?.value;
      if (!val?.ok) {
        return {
          success: false,
          error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
          error_message: val?.error || "Find & Replace failed.",
        };
      }
      if (isSheets) {
        invalidateSheetCache(tabId);
      }
      return {
        success: true,
        ok: true,
        status: "ok",
        app: isSheets ? "sheets" : "docs_or_slides",
        findText,
        replaceText,
        replaceAll,
        matchEntireCell,
        matchCase,
        ...(range ? { range } : {}),
      };
    },
    { bringToFront: true }
  );
}

let currentResponseMode = "quiet";

const skillRunner = new SkillRunner({ registry: skillRegistry, policy: policyEngine });
const toolRegistry = new ToolRegistry({
  browserTools,
  pageTools,
  onStopListening: () => {
    stopVoiceListening({ sleep: false }).catch(() => {});
  },
  onEnterSleep: () => {
    stopVoiceListening({ sleep: true }).catch(() => {});
  },
  onComplexTask: (args) => handleComplexTask(args),
  onWriteCode: (args) => handleWriteCode(args),
  onReadCodeLines: (args) => handleReadCodeLines(args),
  onEditCodeLines: (args) => handleEditCodeLines(args),
  onSheetsWriteData: (args) => handleSheetsWriteData(args),
  onWorkspaceFindReplace: (args) => handleWorkspaceFindReplace(args),
  onCancelActiveTask: (args) => cancelActiveTask(args?.reason || "voice_veto"),
  getResponseMode: () => currentResponseMode,
});
skillRunner.setDispatcher(toolRegistry);

const PAGE_ACTION_COMMANDS = new Set(["click_element", "type_text", "scroll_page"]);

async function handleBridgeCommand(action, params = {}) {
  if (PAGE_ACTION_COMMANDS.has(action)) {
    return forwardPageAction(params.tab_id, action, params);
  }
  return executeBrowserAction(action, params);
}

let observedTabId = null;
let lastOverlayTabId = null;

function isVoiceObservationActive() {
  return voiceState.state === "listening" || voiceState.state === "connecting";
}

async function syncObservedTab({ targetTabId = null } = {}) {
  const shouldObserve = isVoiceObservationActive();
  let nextTabId = null;

  if (shouldObserve) {
    if (typeof targetTabId === "number") {
      nextTabId = targetTabId;
    } else {
      try {
        const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (activeTab && typeof activeTab.id === "number" && !isRestrictedUrl(activeTab.url || activeTab.pendingUrl || "")) {
          nextTabId = activeTab.id;
        }
      } catch {
        nextTabId = null;
      }
    }
  }

  if (observedTabId !== null && observedTabId !== nextTabId) {
    const prevId = observedTabId;
    chrome.tabs
      .sendMessage(prevId, { type: "SKYDIVE_CONN_STATE", connected: false })
      .catch(() => {});
  }

  observedTabId = nextTabId;
  if (observedTabId !== null) {
    chrome.tabs
      .sendMessage(observedTabId, { type: "SKYDIVE_CONN_STATE", connected: true })
      .catch(() => {});
  }
}

async function broadcastLocalReady() {
  // Optimized: only observe the active normal tab while voice is listening/connecting.
  await syncObservedTab();
}

async function hydrateGraphFromObserver({ forceHydrate = false } = {}) {
  try {
    const snapshot = forceHydrate
      ? await initTabObserver({ forceHydrate: true })
      : await getSnapshot();
    sendLocalEvent("browser_snapshot", snapshot);

    const activeTabId = snapshot?.active_tab_id;
    if (typeof activeTabId === "number") {
      const { pageSnapshots } = await chrome.storage.session.get(PAGE_SNAPSHOTS_KEY);
      const activePage = pageSnapshots?.[activeTabId];
      if (activePage) {
        sendLocalEvent("page_snapshot", activePage, activeTabId);
      }
    }
    await broadcastLocalReady();
  } catch (err) {
    console.warn(`${LOG_PREFIX} Initial graph hydration failed:`, err);
  }
}

let initPromise = null;

function ensureInitialized() {
  if (!initPromise) {
    initPromise = (async () => {
      await skillRegistry.init();
      await hydrateGraphFromObserver({ forceHydrate: false });
    })();
  }
  return initPromise;
}

async function hideOverlayEverywhere() {
  const targetId = lastOverlayTabId ?? aiThinkingState.tabId;
  lastOverlayTabId = null;
  activeOverlayTasks.clear();
  aiThinkingState = { active: false, label: "Idle", tabId: null };
  if (typeof targetId === "number") {
    chrome.tabs
      .sendMessage(targetId, { type: "SKYDIVE_OVERLAY", active: false })
      .catch(() => {});
  }
}

async function syncToolOverlay(active, label) {
  const cfg = await getConfig();
  if (!cfg.showOverlay) {
    if (!active) await hideOverlayEverywhere();
    return;
  }
  const res = await executeBrowserAction("set_ai_status", { active, label });
  if (active && typeof res?.data?.tab_id === "number") {
    lastOverlayTabId = res.data.tab_id;
  }
}

let contextSyncTimer = null;

function scheduleContextSync() {
  if (voiceState.state !== "listening") {
    return;
  }
  if (contextSyncTimer !== null) {
    clearTimeout(contextSyncTimer);
  }
  contextSyncTimer = setTimeout(async () => {
    contextSyncTimer = null;
    if (voiceState.state !== "listening") return;
    if (!(await hasOffscreenDocument())) return;

    const counts = graphManager.getTabCount();
    const active = graphManager.getActiveTab();
    const siteSkills = active?.tab_id
      ? graphManager.getPageSummary(active.tab_id)?.site_skills || []
      : [];
    const contextText = formatContextUpdateText({
      activeTab: active,
      tabCount: counts.count,
      windowCount: counts.windows,
      siteSkills,
    });
    const ctx = buildContextSummaryForVoice();
    chrome.runtime
      .sendMessage({
        target: "offscreen",
        type: "OFFSCREEN_CONTEXT_UPDATE",
        contextSummary: ctx.contextSummary,
        activeSkillsHint: ctx.activeSkillsHint,
        contextText,
      })
      .catch(() => {});
  }, 400);
}

const PAGE_TOOLS_NEEDING_SNAPSHOT = new Set([
  "get_page_summary",
  "read_page_content",
  "list_page_items",
  "find_elements",
  "click_element",
  "type_text",
]);

const RETRY_GUARDED_TOOLS = new Set([
  "sheets_write_data",
  "delegate_complex_task",
  "edit_code_lines",
  "workspace_find_replace",
]);

async function executeTool(name, args = {}) {
  await ensureInitialized();

  // Phase 4: Zero-growth multi-step Goal Engine handoff via delegate_complex_task.goal_action.
  // When goal_action is omitted, fall straight through to existing complex_worker.js behavior.
  if (name === "delegate_complex_task" && args && typeof args.goal_action === "string" && args.goal_action.trim()) {
    const goalAction = args.goal_action.trim().toLowerCase();
    if (goalAction === "start") {
      let targetTabId = typeof args.tab_id === "number" ? args.tab_id : graphManager.graph.active_tab_id;
      if (typeof targetTabId !== "number") {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
        targetTabId = active?.id ?? null;
      }
      const cfg = await getConfig();
      const responseLanguage = normalizeResponseLanguage(cfg.responseLanguage);
      const goalText = String(args.goal || args.task || "").trim();
      const res = await goalRunner.start({
        goal: goalText,
        constraints: String(args.constraints || "").trim(),
        responseLanguage,
        tabId: targetTabId,
      });
      if (!res?.ok) {
        return { success: false, ok: false, error: res?.error || "Failed to start goal.", voiceMode: "speak" };
      }
      return {
        success: true,
        goalStarted: true,
        goalId: res.goalId,
        status: "running",
        responseLanguage,
        message:
          responseLanguage !== "auto"
            ? `Goal started in background. Progress pill is visible; I will pause for choices, CAPTCHA/login, or payment. Respond to the user in ${getResponseLanguageName(responseLanguage)}.`
            : "Goal started in background. Progress pill is visible; I will pause for choices, CAPTCHA/login, or payment.",
        voiceMode: "brief",
      };
    }
    if (goalAction === "resume") {
      const res = await goalRunner.resume(String(args.user_reply || args.task || "").trim());
      if (!res?.ok) {
        return { success: false, ok: false, error: "no_paused_goal", voiceMode: "speak" };
      }
      return { success: true, goalResumed: true, status: "running", voiceMode: "brief" };
    }
    if (goalAction === "stop") {
      await goalRunner.stop("user_voice_stop");
      return { success: true, goalStopped: true, status: "stopped", voiceMode: "brief" };
    }
    if (goalAction === "status") {
      const st = goalRunner.getStatus();
      const lang = normalizeResponseLanguage(st.responseLanguage);
      const extra =
        st.status === "paused_choice"
          ? {
              needsClarification: true,
              responseLanguage: lang,
              message:
                lang !== "auto"
                  ? `Ask the user the clarification question naturally in ${getResponseLanguageName(lang)}: ${st.checkpoint?.question || st.statusLine || ""}`
                  : st.checkpoint?.question || st.statusLine || "",
            }
          : { responseLanguage: lang };
      return { success: true, ...st, ...extra, voiceMode: "speak" };
    }
    return {
      success: false,
      ok: false,
      error: `Unsupported goal_action: ${goalAction}`,
      voiceMode: "speak",
    };
  }

  // Hard retry circuit-breaker: scoped by (toolName, mode, target) with recovery bypass.
  const bypassRetry = isRetryRecoveryBypass(name, args);
  const retrySig =
    RETRY_GUARDED_TOOLS.has(name) && !bypassRetry
      ? buildRetrySignature(name, args)
      : null;
  if (retrySig) {
    const check = retryGuard.check(retrySig);
    if (check.blocked) {
      await hideOverlayEverywhere();
      return {
        success: false,
        ok: false,
        status: "error",
        stopRetrying: true,
        attempts: check.attempts,
        error: check.lastError,
        error_message: check.lastError,
        next_step: "Tell the user what failed and stop retrying.",
        voiceMode: "speak",
      };
    }
  }

  // On-demand fallback: if GraphManager RAM has no snapshot for the target tab yet,
  // refresh it right before running page-level tools.
  if (PAGE_TOOLS_NEEDING_SNAPSHOT.has(name)) {
    const targetTabId =
      typeof args?.tab_id === "number" ? args.tab_id : graphManager.graph.active_tab_id;
    if (typeof targetTabId === "number" && !graphManager.graph.pages[targetTabId]) {
      try {
        await executeBrowserAction("refresh_page_state", { tab_id: targetTabId });
      } catch {
        // Ignore restricted/closed tabs; tool itself will report clearly.
      }
    }
  }

  const isUiTool = ![
    "get_tab_count",
    "get_all_tabs",
    "get_active_tab",
    "stop_listening",
    "enter_sleep",
    "cancel_active_task",
  ].includes(name);
  if (isUiTool) {
    await syncToolOverlay(true, formatOverlayLabel(name, args));
  }
const TAB_SNAPSHOT_TOOL_NAMES = new Set([
  "switch_tab",
  "create_new_tab",
  "close_tab",
  "navigate_to_url",
  "navigate_history",
  "get_all_tabs",
  "get_tab_count",
]);

  try {
    let res = await toolRegistry.dispatch(name, args);
    if (res && typeof res === "object" && TAB_SNAPSHOT_TOOL_NAMES.has(name) && !res.open_tabs) {
      const openTabs = await getCompactTabSnapshot({ maxTabs: 20 }).catch(() => "");
      if (openTabs) {
        res = { ...res, open_tabs: openTabs };
      }
    }
    if (res && typeof res === "object" && res.status === "confirmation_required" && res.confirmation_id) {
      const promptText = String(res.prompt || res.message || `Allow ${name.replace(/_/g, " ")}?`).trim();
      sendReplyPillToActiveTab({
        mode: "confirm",
        confirmationId: res.confirmation_id,
        text: promptText,
        actionLabel: name.replace(/_/g, " "),
      }).catch(() => {});
    } else if (name === "confirm_action") {
      // Dismiss pinned permission pill whether approved via voice or button click.
      sendReplyPillToActiveTab({ hide: true }).catch(() => {});
    }
    if (retrySig) {
      if (res?.success === false || res?.ok === false || res?.status === "error") {
        // Preflight rejections stop immediately on attempt 1 without locking recovery calls.
        if (res?.stopRetrying && PREFLIGHT_ERROR_TYPES.has(res?.errorType)) {
          return { ...res, stopRetrying: true, voiceMode: "speak" };
        }
        const guard = retryGuard.recordFailure(retrySig, res?.error_message || res?.error || `${name} failed.`);
        if (guard.stopRetrying) {
          return { ...res, ...guard, voiceMode: "speak" };
        }
      } else if (res?.status !== "started") {
        retryGuard.recordSuccess(retrySig);
      }
    } else if (name === "sheets_write_data" && (res?.success === true || res?.ok === true)) {
      retryGuard.reset();
    }
    return res;
  } finally {
    // Keep the "Solving with..." pill visible while a background Flash-Lite job is running.
    if (isUiTool && voiceState.state !== "idle" && !activeJob) {
      await syncToolOverlay(false, "Idle");
    }
  }
}

// Register all listeners synchronously at top level for MV3 Service Worker resilience.
initLocalBridge({
  onCommand: handleBridgeCommand,
  onEvent: (eventName, payload, tabId) => eventHandler.handleEvent(eventName, payload, tabId),
});

setTabEventCallback((eventName, payload) => {
  sendLocalEvent(eventName, payload);
});

registerTabObserverListeners();

// Expose read-only/debug handles for Phase 1 & Phase 2 manual verification.
globalThis.__skydiveGraph = graphManager;
globalThis.__skydiveBridge = bridgeAdapter;
globalThis.__skydiveSkills = skillRegistry;
globalThis.__skydiveTools = toolRegistry;
globalThis.__skydiveExec = (name, args = {}) => executeTool(name, args);

// Hydrate SkillRegistry + GraphManager immediately on every Service Worker boot/wake.
ensureInitialized();

chrome.runtime.onInstalled.addListener(async (details) => {
  console.log(`${LOG_PREFIX} Extension installed/updated:`, {
    reason: details.reason,
    previousVersion: details.previousVersion ?? null,
  });

  await hydrateGraphFromObserver({ forceHydrate: true });
  if (details.reason === "install") {
    await chrome.tabs.create({ url: chrome.runtime.getURL("setup.html") });
  }
});

chrome.runtime.onStartup.addListener(async () => {
  console.log(`${LOG_PREFIX} Browser startup detected; hydrating browserState.`);
  voiceState = { state: "idle", muted: false, model: null, error: null, reason: "" };
  await updateVoiceBadge();
  await closeOffscreenDocument();
  await hydrateGraphFromObserver({ forceHydrate: true });
  await refreshBrowserAudioState();
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  if (typeof activeInfo?.tabId === "number") {
    detachAllDebuggers({ exceptTabId: activeInfo.tabId }).catch(() => {});
    syncObservedTab({ targetTabId: activeInfo.tabId }).catch(() => {});
  }
  scheduleContextSync();
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo?.audible !== undefined) {
    refreshBrowserAudioState().catch(() => {});
  }
  if (tab?.active && changeInfo?.status === "complete") {
    scheduleContextSync();
  }
});

chrome.commands?.onCommand?.addListener(async (command) => {
  if (command === "toggle-listening") {
    const activeStates = new Set(["listening", "connecting", "sleeping", "reconnecting"]);
    if (activeStates.has(voiceState.state)) {
      await stopVoiceListening({ sleep: false });
      return;
    }
    const cfg = await getConfig();
    if (String(cfg.geminiApiKey || "").trim() && cfg.micGranted) {
      await startVoiceListening();
    } else {
      await chrome.tabs.create({ url: chrome.runtime.getURL("setup.html") });
    }
    return;
  }
  if (command === "toggle-mute") {
    const activeStates = new Set(["listening", "connecting", "reconnecting", "sleeping"]);
    if (activeStates.has(voiceState.state)) {
      await toggleVoiceMute();
    }
    return;
  }
  if (command === "cancel-task") {
    await cancelActiveTask("shortcut_alt_shift_x");
  }
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.responseMode) {
    currentResponseMode = changes.responseMode.newValue === "normal" ? "normal" : "quiet";
  }
  if (changes.geminiApiKey) {
    const nextKey = String(changes.geminiApiKey.newValue || "").trim();
    if (nextKey && voiceState.state === "error") {
      voiceState = { ...voiceState, state: "idle", error: null, reason: "api_key_saved" };
      updateVoiceBadge();
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (goalRunner.getState().tabId === tabId && goalRunner.getState().status === "running") {
    goalRunner.stop("Target tab was closed.").catch(() => {});
  }
  mediaDuckTracker.clearTab(tabId);
  refreshBrowserAudioState().catch(() => {});
  activeOverlayTasks.delete(tabId);
  const dbg = debuggerPool.get(tabId);
  if (dbg?.detachTimer) {
    clearTimeout(dbg.detachTimer);
  }
  debuggerPool.delete(tabId);
  try {
    const result = await chrome.storage.session.get([
      PAGE_STATES_KEY,
      PAGE_SNAPSHOTS_KEY,
    ]);
    const pageStates = result[PAGE_STATES_KEY] || {};
    const pageSnapshots = result[PAGE_SNAPSHOTS_KEY] || {};
    let changed = false;

    if (pageStates[tabId]) {
      delete pageStates[tabId];
      changed = true;
    }
    if (pageSnapshots[tabId]) {
      delete pageSnapshots[tabId];
      changed = true;
    }
    if (changed) {
      await chrome.storage.session.set({
        [PAGE_STATES_KEY]: pageStates,
        [PAGE_SNAPSHOTS_KEY]: pageSnapshots,
      });
    }
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to clean up page state for tab ${tabId}:`, error);
  }
});

async function sendGoalPillToTab(tabId, state) {
  if (typeof tabId !== "number") return;
  let theme = "dark";
  try {
    const cfg = await getConfig();
    theme = cfg.theme === "light" ? "light" : "dark";
  } catch {}
  try {
    if (!state || state.status === "idle") {
      await chrome.tabs.sendMessage(tabId, { type: "SKYDIVE_GOAL_PILL", hide: true });
      return;
    }
    await sendTabMessageWithEnsure(tabId, {
      type: "SKYDIVE_GOAL_PILL",
      payload: {
        ...state,
        modelLabel: state.lastModel ? formatShortModelName(state.lastModel) : "",
        theme,
      },
    });
  } catch {
    // Ignore restricted/closed tabs
  }
}

let goalKeepaliveTimer = null;
function syncGoalKeepalive(status) {
  if (status === "running") {
    if (!goalKeepaliveTimer) {
      goalKeepaliveTimer = setInterval(() => {
        if (goalRunner.getState().status !== "running") {
          clearInterval(goalKeepaliveTimer);
          goalKeepaliveTimer = null;
        }
      }, 20_000);
    }
  } else if (goalKeepaliveTimer) {
    clearInterval(goalKeepaliveTimer);
    goalKeepaliveTimer = null;
  }
}

const GOAL_CHECKPOINT_STATUSES = new Set([
  "paused_choice",
  "paused_user_action",
  "paused_payment",
  "completed",
  "failed",
]);
let lastCheckpointNotifyKey = "";

const goalRunner = new GoalRunner({
  getApiKey: async () => {
    const cfg = await getConfig();
    return String(cfg.geminiApiKey || "").trim();
  },
  onProgress: (state) => {
    syncGoalKeepalive(state.status);
    sendGoalPillToTab(state.tabId, state).catch(() => {});
    if (GOAL_CHECKPOINT_STATUSES.has(state.status)) {
      const key = `${state.goalId}:${state.status}:${state.step}`;
      if (key !== lastCheckpointNotifyKey) {
        lastCheckpointNotifyKey = key;
        hasOffscreenDocument()
          .then((hasDoc) => {
            if (!hasDoc) return;
            chrome.runtime
              .sendMessage({
                target: "offscreen",
                type: "GOAL_CHECKPOINT_EVENT",
                status: state.status,
                responseLanguage: normalizeResponseLanguage(state.responseLanguage),
                message: state.checkpoint?.message || state.statusLine || "",
                question: state.checkpoint?.question || "",
                options: Array.isArray(state.checkpoint?.options) ? state.checkpoint.options : [],
              })
              .catch(() => {});
          })
          .catch(() => {});
      }
    }
  },
  adapters: {
    observe: async (tabId) => {
      await flushTabSnapshot(tabId, 0);
      const summary = graphManager.getPageSummary(tabId);
      if (summary) return summary;
      const t = await chrome.tabs.get(tabId).catch(() => null);
      return {
        url: t?.url || "",
        title: t?.title || "",
        top_actions: [],
        text_excerpt: "",
      };
    },
    captureScreenshot: async (tabId) => {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const winId = typeof tab?.windowId === "number" ? tab.windowId : undefined;
      const dataUrl = await chrome.tabs.captureVisibleTab(winId, {
        format: "jpeg",
        quality: 65,
      });
      return String(dataUrl || "").replace(/^data:image\/jpeg;base64,/, "");
    },
    executeAction: async (tabId, action, pageState = null) => {
      const act = String(action.action || "").toLowerCase();
      if (act === "click") {
        let targetUid = action.uid || null;
        let clickRes = null;
        const label = String(action.label || "").trim();
        if (targetUid) {
          clickRes = await executeTool("click_element", {
            tab_id: tabId,
            uid: targetUid,
            expected_name: label || undefined,
          });
        }
        // Stale-UID fallback by label on refreshed live page summary
        if ((!clickRes || clickRes.success === false) && label) {
          await flushTabSnapshot(tabId, 0);
          const refreshed = graphManager.getPageSummary(tabId);
          const needle = label.toLowerCase();
          const match = (refreshed?.top_actions || []).find((el) =>
            String(el?.name || "").toLowerCase().includes(needle)
          );
          if (match?.uid) {
            targetUid = match.uid;
            clickRes = await executeTool("click_element", {
              tab_id: tabId,
              uid: match.uid,
              expected_name: label,
            });
          }
        }
        const d = clickRes?.data || {};
        const beforeUrl = d.before_url || pageState?.url || "";
        let postUrl = d.post_url || beforeUrl;
        let urlChanged = Boolean(d.url_changed || (beforeUrl && postUrl && postUrl !== beforeUrl));
        let domMutated = Boolean(d.dom_mutated);
        let focusedAfter = d.focused_element_after || null;
        const validationHints = Array.isArray(d.validation_hints) ? d.validation_hints : [];

        // If primary submit/search button DOM click didn't change URL or mutate, try 1 trusted CDP click
        const isPrimarySubmit = /\b(search|find|submit|continue|next)\b/i.test(label);
        if (clickRes?.success && isPrimarySubmit && !urlChanged && !domMutated && d.rect && d.rect.width > 0 && d.rect.height > 0) {
          await new Promise((r) => setTimeout(r, 250));
          const cx = Math.round(d.rect.x + d.rect.width / 2);
          const cy = Math.round(d.rect.y + d.rect.height / 2);
          await withDebugger(tabId, async (debuggee) => {
            await cdpDispatchClick(debuggee, cx, cy, "left", 1);
          }).catch(() => {});
          await new Promise((r) => setTimeout(r, 250));
          const liveTab = await chrome.tabs.get(tabId).catch(() => null);
          if (liveTab?.url && liveTab.url !== beforeUrl) {
            postUrl = liveTab.url;
            urlChanged = true;
          } else {
            await flushTabSnapshot(tabId, 0);
            const afterSummary = graphManager.getPageSummary(tabId);
            if (afterSummary?.focused_element) {
              focusedAfter = {
                tag: afterSummary.focused_element.tag,
                label: afterSummary.focused_element.name,
                value: afterSummary.focused_element.value,
                placeholder: "",
              };
            }
          }
        }

        let note = "";
        if (clickRes?.success && !urlChanged && focusedAfter && (focusedAfter.label || focusedAfter.value)) {
          note = `Clicked '${label || targetUid}', URL did not change, and focus jumped to ${focusedAfter.tag || "input"} '${focusedAfter.label || ""}' (value='${focusedAfter.value || ""}').`;
          if (validationHints.length > 0) {
            note += ` Hints: ${validationHints.join(" | ")}`;
          }
        }

        return {
          ok: Boolean(clickRes?.success),
          urlChanged,
          focusedElementAfter: focusedAfter,
          validationHints,
          note: note || undefined,
          error: clickRes?.error_message || null,
        };
      }
      if (act === "dismiss_overlay") {
        const res = await executeTool("click_element", { tab_id: tabId, dismiss_overlay: true });
        return { ok: Boolean(res?.success), error: res?.error_message || null };
      }
      if (act === "select_dropdown") {
        const res = await sendTabMessageWithEnsure(tabId, {
          type: "exec_action",
          action: "select_dropdown",
          params: {
            text: String(action.text || action.label || ""),
            uid: action.uid || null,
          },
        });
        const d = res?.data || {};
        if (d.dropdownStillOpen && d.rect && d.rect.width > 0 && d.rect.height > 0) {
          const cx = Math.round(d.rect.x + d.rect.width / 2);
          const cy = Math.round(d.rect.y + d.rect.height / 2);
          await withDebugger(tabId, async (debuggee) => {
            await cdpDispatchClick(debuggee, cx, cy, "left", 1);
          }).catch(() => {});
        }
        return {
          ok: Boolean(res?.success),
          selectedText: d.selectedText || null,
          error: res?.error_message || null,
        };
      }
      if (act === "type") {
        const wantDropdown = Boolean(action.selectOption);
        const isTravelCombo = /\b(from|to|origin|destination|leaving|going)\b/i.test(
          String(action.label || "")
        );
        if (action.useCdpTyping || wantDropdown) {
          if (action.uid) {
            await executeTool("click_element", { tab_id: tabId, uid: action.uid });
          }
          await withDebugger(tabId, async (debuggee) => {
            await chrome.debugger.sendCommand(debuggee, "Input.insertText", {
              text: String(action.text || ""),
            });
            if (!wantDropdown && action.pressEnter) {
              await cdpDispatchKey(debuggee, "Enter");
            }
          });
          if (wantDropdown) {
            await new Promise((r) => setTimeout(r, 350));
            const dropRes = await sendTabMessageWithEnsure(tabId, {
              type: "exec_action",
              action: "select_dropdown",
              params: { text: String(action.selectOption || action.text || "") },
            });
            const d = dropRes?.data || {};
            if (d.dropdownStillOpen && d.rect && d.rect.width > 0 && d.rect.height > 0) {
              const cx = Math.round(d.rect.x + d.rect.width / 2);
              const cy = Math.round(d.rect.y + d.rect.height / 2);
              await withDebugger(tabId, async (debuggee) => {
                await cdpDispatchClick(debuggee, cx, cy, "left", 1);
              }).catch(() => {});
            }
            return {
              ok: Boolean(dropRes?.success),
              selectedText: d.selectedText || null,
              note: d.selectedText ? `Selected dropdown '${d.selectedText}'.` : undefined,
              error: dropRes?.error_message || null,
            };
          }
          if (isTravelCombo) {
            await new Promise((r) => setTimeout(r, 350));
            await flushTabSnapshot(tabId, 0);
            const dropOpts = (graphManager.getPageSummary(tabId)?.top_actions || [])
              .filter((el) => el.in_dropdown)
              .slice(0, 4)
              .map((el) => el.name);
            if (dropOpts.length > 0) {
              return {
                ok: true,
                dropdownOptions: dropOpts,
                note: `Autocomplete options open: ${dropOpts.join(", ")}. Call select_dropdown next.`,
              };
            }
          }
          return { ok: true };
        }
        const res = await executeTool("type_text", {
          tab_id: tabId,
          uid: action.uid,
          text: String(action.text || ""),
          press_enter: Boolean(action.pressEnter),
        });
        let note;
        if (isTravelCombo && res?.success) {
          await new Promise((r) => setTimeout(r, 350));
          await flushTabSnapshot(tabId, 0);
          const dropOpts = (graphManager.getPageSummary(tabId)?.top_actions || [])
            .filter((el) => el.in_dropdown)
            .slice(0, 4)
            .map((el) => el.name);
          if (dropOpts.length > 0) {
            note = `Autocomplete options open: ${dropOpts.join(", ")}. Call select_dropdown next.`;
          }
        }
        return { ok: Boolean(res?.success), note, error: res?.error_message || null };
      }
      if (act === "click_xy") {
        const xNorm = Math.max(0, Math.min(1000, Number(action.xNorm) || 0));
        const yNorm = Math.max(0, Math.min(1000, Number(action.yNorm) || 0));
        const beforeUrl = pageState?.url || "";
        const clickInfo = await withDebugger(tabId, async (debuggee) => {
          // Attach debugger FIRST so infobar viewport shift is reflected in live visualViewport
          const vpRes = await cdpEvaluate(
            debuggee,
            `(() => {
              const vv = window.visualViewport;
              return {
                w: vv?.width || window.innerWidth || 1280,
                h: vv?.height || window.innerHeight || 720,
                dpr: window.devicePixelRatio || 1,
              };
            })()`
          );
          const vp = vpRes?.result?.value || { w: 1280, h: 720, dpr: 1 };
          const x = Math.round((xNorm / 1000) * vp.w);
          const y = Math.round((yNorm / 1000) * vp.h);

          const hitRes = await cdpEvaluate(
            debuggee,
            `(() => {
              const el = document.elementFromPoint(${x}, ${y});
              if (!el) return { hitTag: "", hitText: "" };
              return {
                hitTag: String(el.tagName || "").toLowerCase(),
                hitText: String(el.getAttribute?.("aria-label") || el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60),
              };
            })()`
          );
          const hit = hitRes?.result?.value || { hitTag: "", hitText: "" };

          await chrome.debugger.sendCommand(debuggee, "Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x,
            y,
          });
          await cdpDispatchClick(debuggee, x, y, "left", 1);
          return { x, y, dpr: vp.dpr, hitTag: hit.hitTag, hitText: hit.hitText };
        });
        await new Promise((r) => setTimeout(r, 120));
        const liveTab = await chrome.tabs.get(tabId).catch(() => null);
        const urlChanged = Boolean(beforeUrl && liveTab?.url && liveTab.url !== beforeUrl);
        return {
          ok: true,
          ...clickInfo,
          urlChanged,
          note: clickInfo.hitText
            ? `Clicked (${clickInfo.x},${clickInfo.y}) hitting <${clickInfo.hitTag}> "${clickInfo.hitText}".`
            : `Clicked (${clickInfo.x},${clickInfo.y}).`,
        };
      }
      if (act === "scroll") {
        const res = await forwardPageAction(tabId, "scroll_page", {
          direction: action.direction || "down",
        });
        return { ok: Boolean(res?.success), error: res?.error_message || null };
      }
      if (act === "navigate" && action.url) {
        await chrome.tabs.update(tabId, { url: String(action.url) });
        return { ok: true };
      }
      if (act === "wait") {
        await new Promise((r) => setTimeout(r, 600));
        return { ok: true };
      }
      return { ok: false, error: `Unsupported goal action: ${act}` };
    },
  },
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === "offscreen") {
    return false;
  }

  if (message?.type === "OPEN_SETUP") {
    chrome.tabs.create({ url: chrome.runtime.getURL("setup.html") }).then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message?.type === "GET_VOICE_STATE") {
    (async () => {
      if (voiceState.state === "idle" && (await hasOffscreenDocument())) {
        try {
          const live = await chrome.runtime.sendMessage({
            target: "offscreen",
            type: "OFFSCREEN_GET_STATE",
          });
          if (live && live.state && live.state !== "idle") {
            voiceState = {
              state: live.state,
              muted: Boolean(live.muted),
              model: live.model ?? voiceState.model,
              error: live.error ?? null,
              reason: "offscreen_sync",
            };
            await updateVoiceBadge();
          }
        } catch {
          // Ignore transient offscreen query failure.
        }
      }
      sendResponse({ ...voiceState });
    })().catch(() => sendResponse({ ...voiceState }));
    return true;
  }

  if (message?.type === "START_LISTENING") {
    startVoiceListening()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "STOP_LISTENING") {
    stopVoiceListening({ sleep: Boolean(message.sleep) })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "TOGGLE_MUTE") {
    toggleVoiceMute()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "OFFSCREEN_KEEPALIVE") {
    const aliveStates = new Set(["listening", "sleeping", "connecting", "reconnecting"]);
    if (message.state && aliveStates.has(message.state)) {
      const nextMuted = typeof message.muted === "boolean" ? message.muted : voiceState.muted;
      if (voiceState.state !== message.state || voiceState.muted !== nextMuted) {
        voiceState = {
          ...voiceState,
          state: message.state,
          muted: nextMuted,
          reason: "keepalive_sync",
        };
        updateVoiceBadge();
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "OFFSCREEN_STATUS") {
    const prevState = voiceState.state;
    voiceState = {
      state: message.state || voiceState.state,
      muted: typeof message.muted === "boolean" ? message.muted : voiceState.muted,
      model: message.model ?? voiceState.model,
      error: message.error ?? null,
      reason: message.reason || "",
    };
    updateVoiceBadge();
    syncObservedTab().catch(() => {});
    if (voiceState.state === "listening" && !voiceState.muted && prevState !== "listening") {
      duckAudibleTabs().catch(() => {});
    }
    if (
      voiceState.muted ||
      voiceState.state === "idle" ||
      voiceState.state === "standby" ||
      voiceState.state === "error" ||
      voiceState.state === "sleeping"
    ) {
      restoreDuckedTabs().catch(() => {});
      hideOverlayEverywhere().catch(() => {});
      detachAllDebuggers().catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "SET_SHOW_OVERLAY") {
    const enabled = Boolean(message.enabled);
    (async () => {
      await saveConfig({ showOverlay: enabled });
      if (!enabled) {
        await hideOverlayEverywhere();
      }
      sendResponse({ ok: true, showOverlay: enabled });
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "SET_VOICE_RESPONSE_ENABLED") {
    const enabled = Boolean(message.enabled);
    (async () => {
      await saveConfig({ voiceResponseEnabled: enabled });
      if (await hasOffscreenDocument()) {
        await chrome.runtime
          .sendMessage({ target: "offscreen", type: "OFFSCREEN_SET_VOICE_RESPONSE", enabled })
          .catch(() => {});
      }
      sendResponse({ ok: true, voiceResponseEnabled: enabled });
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "GET_LAST_WORKER_RESULT") {
    sendResponse({ result: lastWorkerResult });
    return false;
  }

  if (message?.type === "CLEAR_LAST_WORKER_RESULT") {
    lastWorkerResult = null;
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "GET_ACTIVE_JOB") {
    sendResponse({
      job: activeJob
        ? { id: activeJob.id, label: activeJob.label, model: activeJob.model, startedAt: activeJob.startedAt }
        : null,
    });
    return false;
  }

  if (message?.type === "CANCEL_ACTIVE_TASK") {
    cancelActiveTask(message.reason || "ui_cancel")
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "INSERT_LAST_WORKER_RESULT") {
    (async () => {
      if (!lastWorkerResult?.output) {
        sendResponse({ ok: false, error: "No saved output to insert." });
        return;
      }
      const tabId = await resolveActiveNormalTabId();
      if (typeof tabId !== "number") {
        sendResponse({ ok: false, error: "No active tab." });
        return;
      }
      const tab = await chrome.tabs.get(tabId);
      const url = String(tab?.url || "");
      if (url.includes("docs.google.com/spreadsheets")) {
        let cell = String(message.targetCell || lastWorkerResult.targetCell || "").trim();
        if (!cell) {
          const [boxRes] = await chrome.scripting
            .executeScript({
              target: { tabId },
              func: () => {
                const el = document.querySelector('#t-name-box, input[aria-label="Name box"]');
                return el ? String(el.value || "").trim() : "";
              },
            })
            .catch(() => []);
          cell = boxRes?.result || "A1";
        }
        const sheetRes = await handleSheetsWriteData({
          cell,
          data: lastWorkerResult.output,
          format: "tsv",
        });
        sendResponse(
          sheetRes.success
            ? { ok: true, cell: sheetRes.verifiedCell || cell }
            : { ok: false, error: sheetRes.error_message || "Sheet paste failed." }
        );
        return;
      }
      const injectRes = await injectCodeIntoTab(tabId, {
        code: lastWorkerResult.output,
        replace: true,
      });
      sendResponse(
        injectRes.ok
          ? { ok: true, method: injectRes.method }
          : { ok: false, error: injectRes.reason || "No editor focused." }
      );
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "SET_RESPONSE_MODE") {
    const nextMode = message.mode === "normal" ? "normal" : "quiet";
    (async () => {
      currentResponseMode = nextMode;
      const cfg = await saveConfig({ responseMode: nextMode });
      if (await hasOffscreenDocument()) {
        await chrome.runtime
          .sendMessage({
            target: "offscreen",
            type: "OFFSCREEN_UPDATE_CONFIG",
            config: { responseMode: cfg.responseMode },
          })
          .catch(() => {});
      }
      sendResponse({ ok: true, responseMode: cfg.responseMode });
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "SET_ALLOW_INTERRUPTION") {
    const enabled = Boolean(message.enabled);
    (async () => {
      const cfg = await saveConfig({ allowInterruption: enabled });
      if (await hasOffscreenDocument()) {
        await chrome.runtime
          .sendMessage({
            target: "offscreen",
            type: "OFFSCREEN_UPDATE_CONFIG",
            config: { allowInterruption: Boolean(cfg.allowInterruption) },
          })
          .catch(() => {});
      }
      sendResponse({ ok: true, allowInterruption: Boolean(cfg.allowInterruption) });
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "SET_VOICE_SETTINGS") {
    const raw = message.settings || message;
    const patch = {};
    if (typeof raw.voiceLockEnabled === "boolean") patch.voiceLockEnabled = raw.voiceLockEnabled;
    if (typeof raw.voiceLockStrictness === "string") patch.voiceLockStrictness = raw.voiceLockStrictness;
    if (typeof raw.micSensitivity === "string") patch.micSensitivity = raw.micSensitivity;
    if (typeof raw.autoDuckMedia === "boolean") patch.autoDuckMedia = raw.autoDuckMedia;
    if (typeof raw.responseLanguage === "string") {
      patch.responseLanguage = normalizeResponseLanguage(raw.responseLanguage);
    }
    if (Object.prototype.hasOwnProperty.call(raw, "voiceProfile")) {
      patch.voiceProfile = raw.voiceProfile && typeof raw.voiceProfile === "object" ? raw.voiceProfile : null;
    }
    (async () => {
      const cfg = await saveConfig(patch);
      if (patch.autoDuckMedia === false) {
        restoreDuckedTabs().catch(() => {});
      }
      const forwardConfig = {};
      if (Object.prototype.hasOwnProperty.call(patch, "voiceLockEnabled")) {
        forwardConfig.voiceLockEnabled = Boolean(cfg.voiceLockEnabled);
      }
      if (Object.prototype.hasOwnProperty.call(patch, "voiceLockStrictness")) {
        forwardConfig.voiceLockStrictness = cfg.voiceLockStrictness;
      }
      if (Object.prototype.hasOwnProperty.call(patch, "micSensitivity")) {
        forwardConfig.micSensitivity = cfg.micSensitivity;
      }
      if (Object.prototype.hasOwnProperty.call(patch, "responseLanguage")) {
        forwardConfig.responseLanguage = cfg.responseLanguage;
      }
      if (Object.prototype.hasOwnProperty.call(patch, "voiceProfile")) {
        forwardConfig.voiceProfile = cfg.voiceProfile;
      }
      if (Object.keys(forwardConfig).length > 0 && (await hasOffscreenDocument())) {
        await chrome.runtime
          .sendMessage({
            target: "offscreen",
            type: "OFFSCREEN_UPDATE_CONFIG",
            config: forwardConfig,
          })
          .catch(() => {});
      }
      sendResponse({
        ok: true,
        voiceLockEnabled: Boolean(cfg.voiceLockEnabled),
        voiceLockStrictness: cfg.voiceLockStrictness,
        micSensitivity: cfg.micSensitivity,
        autoDuckMedia: cfg.autoDuckMedia !== false,
        responseLanguage: cfg.responseLanguage,
        voiceProfile: cfg.voiceProfile,
      });
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "SHOW_REPLY_PILL") {
    const text = String(message.text || "").trim();
    if (text) {
      // Never let a streaming reply clobber an active pinned permission confirmation.
      const pendingEntries = Array.from(toolRegistry._pendingConfirmations.entries());
      if (pendingEntries.length > 0) {
        const [cid, info] = pendingEntries[pendingEntries.length - 1];
        sendReplyPillToActiveTab({
          mode: "confirm",
          confirmationId: cid,
          text,
          actionLabel: String(info?.tool || "action").replace(/_/g, " "),
        }).catch(() => {});
      } else {
        sendReplyPillToActiveTab({
          mode: "reply",
          text,
          isStreaming: Boolean(message.isStreaming),
          turnComplete: Boolean(message.turnComplete),
        }).catch(() => {});
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "GET_PENDING_CONFIRMATION") {
    const pendingEntries = Array.from(toolRegistry._pendingConfirmations.entries());
    if (pendingEntries.length === 0) {
      sendResponse({ pending: null });
    } else {
      const [cid, info] = pendingEntries[0];
      sendResponse({
        pending: {
          confirmation_id: cid,
          tool: info.tool,
          args: info.origArgs || {},
        },
      });
    }
    return false;
  }

  if (message?.type === "RESOLVE_CONFIRMATION") {
    const cid = message.confirmation_id;
    const approved = Boolean(message.approved);
    sendReplyPillToActiveTab({ hide: true }).catch(() => {});
    hasOffscreenDocument()
      .then((ok) => {
        if (ok) {
          chrome.runtime
            .sendMessage({
              target: "offscreen",
              type: "OFFSCREEN_PRODUCTIVE_ACTIVITY",
              reason: "resolve_confirmation",
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
    if (!approved) {
      toolRegistry._pendingConfirmations.delete(cid);
      sendResponse({ ok: true, status: "cancelled" });
      return false;
    }
    executeTool("confirm_action", { confirmation_id: cid })
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "MIC_PERMISSION_UPDATED") {
    saveConfig({ micGranted: Boolean(message.granted) }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "CONFIG_UPDATED") {
    getConfig()
      .then(async (cfg) => {
        if (String(cfg.geminiApiKey || "").trim() && voiceState.state === "error") {
          voiceState = { ...voiceState, state: "idle", error: null, reason: "config_updated" };
          await updateVoiceBadge();
        }
        sendResponse({ ok: true });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "SET_CDP_ENABLED") {
    const enabled = Boolean(message.enabled);
    (async () => {
      await saveConfig({ enableCdp: enabled });
      if (!enabled) {
        await detachAllDebuggers();
      }
      sendResponse({ ok: true, enableCdp: enabled });
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "GET_CDP_ENABLED") {
    getConfig()
      .then((cfg) => sendResponse({ ok: true, enableCdp: Boolean(cfg.enableCdp) }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "get_conn_state") {
    const active = isVoiceObservationActive() && sender.tab?.id === observedTabId;
    sendResponse({ connected: Boolean(active) });
    return false;
  }

  if (message?.type === "get_graph_stats") {
    const counts = graphManager.getTabCount();
    const active = graphManager.getActiveTab();
    sendResponse({
      bridgeReady: isBridgeReady(),
      windows: counts.windows,
      tabs: counts.count,
      activeTabId: active?.tab_id ?? null,
      activeTitle: active?.title || active?.domain || "None",
    });
    return false;
  }

  if (message?.type === "START_GOAL_TASK") {
    (async () => {
      let targetTabId = typeof message.tabId === "number" ? message.tabId : null;
      if (targetTabId === null) {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        targetTabId = active?.id ?? null;
      }
      const cfg = await getConfig();
      const res = await goalRunner.start({
        goal: message.goal,
        constraints: message.constraints || "",
        responseLanguage: normalizeResponseLanguage(cfg.responseLanguage),
        tabId: targetTabId,
        maxSteps: message.maxSteps,
      });
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "RESUME_GOAL_TASK") {
    goalRunner
      .resume(message.userReply || "")
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "STOP_GOAL_TASK") {
    goalRunner
      .stop(message.reason || "Stopped by user.")
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === "GET_GOAL_STATUS") {
    sendResponse({ ok: true, state: goalRunner.getState() });
    return false;
  }

  if (message?.type === "GET_TAB_SNAPSHOT") {
    getCompactTabSnapshot({ maxTabs: 20 })
      .then((openTabs) =>
        sendResponse({
          ok: true,
          openTabs,
          activeGoalSummary: formatActiveGoalSummary(goalRunner.getState()),
        })
      )
      .catch(() => sendResponse({ ok: false, openTabs: "", activeGoalSummary: "" }));
    return true;
  }

  if (message?.type === "execute_tool") {
    const toolName = message.name || message.tool;
    const toolArgs = message.args || {};
    executeTool(toolName, toolArgs)
      .then((result) => sendResponse(result))
      .catch((err) =>
        sendResponse({
          status: "error",
          success: false,
          retryable: false,
          error_code: "ERR_TIMEOUT",
          error_message: err?.message || "Tool execution failed.",
        })
      );
    return true;
  }

  const tabId = sender.tab?.id;
  if (typeof tabId !== "number" || !message?.type || !message?.payload) {
    return false;
  }

  if (message.type !== "page_snapshot" && message.type !== "page_diff") {
    return false;
  }

  // Keep live page snapshots strictly in GraphManager RAM (no chrome.storage.session IPC rewrite storm).
  sendLocalEvent(message.type, message.payload, tabId);

  return false;
});
