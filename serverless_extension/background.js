/**
 * SkyDiveLite Serverless — Phase 1 Service Worker (background.js)
 *
 * Connects tab_observer.js, content scripts, local_bridge.js, and GraphManager.
 */

import {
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
import { getConfig, saveConfig } from "./core/config.js";
import { formatContextUpdateText } from "./voice/live_protocol.js";
import {
  actOnAxNode,
  captureViewport,
  clickAt,
  hoverAt,
  inspectAxTree,
  readActiveCellIndicator,
  typeFocused,
} from "./cdp_tools.js";

const LOG_PREFIX = "[SkyDiveLite]";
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

const DEBUGGER_DETACH_GRACE_MS = 400;
const debuggerPool = new Map();
const activeOverlayTasks = new Map();
let aiThinkingState = { active: false, label: "SkyDiveLite • Thinking...", tabId: null };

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

async function detachAllDebuggers() {
  for (const [tabId, entry] of debuggerPool.entries()) {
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
 * Attach chrome.debugger for CDP-only operations, detaching after a short
 * idle grace period (~400ms) so rapid back-to-back CDP calls don't re-attach.
 */
async function withDebugger(tabId, fn, { bringToFront = false } = {}) {
  const cfg = await getConfig();
  if (!cfg.enableCdp || !chrome.debugger) {
    throw new Error(
      "CDP Assist is disabled. Enable it in the SkyDiveLite Serverless popup or Setup page."
    );
  }
  ensureDebuggerListener();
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
  if (!entry.attached) {
    await chrome.debugger.attach(debuggee, "1.3");
    entry.attached = true;
  }
  entry.activeCount += 1;

  try {
    if (bringToFront) {
      await chrome.debugger.sendCommand(debuggee, "Page.bringToFront");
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
      }, DEBUGGER_DETACH_GRACE_MS);
    }
  }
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
      return `SkyDiveLite • Setting quality to ${params.value}`;
    }
    if (act === "set_speed" && params?.value) {
      return `SkyDiveLite • Setting speed to ${params.value}`;
    }
    return `SkyDiveLite • Media (${act})`;
  }
  const labels = {
    read_page_content: "SkyDiveLite • Reading page",
    refresh_page_state: "SkyDiveLite • Reading page",
    type_text: "SkyDiveLite • Typing text",
    type_focused: "SkyDiveLite • Typing text",
    click_element: "SkyDiveLite • Clicking target",
    click_at: "SkyDiveLite • Clicking target",
    inspect_ax_tree: "SkyDiveLite • Inspecting page",
    act_on_ax_node: "SkyDiveLite • Interacting",
    capture_viewport: "SkyDiveLite • Capturing view",
    scroll_page: "SkyDiveLite • Scrolling",
    hover_at: "SkyDiveLite • Hovering",
    press_key: "SkyDiveLite • Pressing key",
  };
  return labels[action] || "SkyDiveLite • Working";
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
  const text = label || "SkyDiveLite";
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

async function executeMediaControlInMainWorld(mediaAction, rawValue) {
  const req = String(rawValue ?? "").trim();
  const reqLower = req.toLowerCase();

  const getPrimaryVideo = () => {
    const videos = Array.from(document.querySelectorAll("video"))
      .filter((v) => {
        const r = v.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return rb.width * rb.height - ra.width * ra.height;
      });
    return videos[0] || null;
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

  if (mediaAction === "set_volume") {
    const v = getPrimaryVideo();
    if (!v) return { ok: false, error: "No visible video element found." };
    const prevPct = Math.round((v.volume ?? 1) * 100);
    let nextPct = prevPct;
    if (reqLower === "up" || reqLower === "louder" || reqLower === "increase") nextPct = prevPct + 15;
    else if (reqLower === "down" || reqLower === "quieter" || reqLower === "decrease") nextPct = prevPct - 15;
    else {
      const parsed = parseFloat(reqLower.replace("%", ""));
      if (Number.isNaN(parsed)) return { ok: false, error: `Invalid volume value: ${reqLower}` };
      nextPct = parsed;
    }
    nextPct = Math.max(0, Math.min(100, Math.round(nextPct)));
    v.volume = nextPct / 100;
    if (nextPct > 0) v.muted = false;
    const player = document.querySelector(".html5-video-player, #movie_player");
    if (player && typeof player.setVolume === "function") {
      try {
        player.setVolume(nextPct);
      } catch {}
    }
    return { ok: true, previous_volume: prevPct, volume: nextPct, muted: v.muted };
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
  if (mediaAction === "play") await v.play();
  else if (mediaAction === "pause") v.pause();
  else if (mediaAction === "mute") v.muted = true;
  else if (mediaAction === "unmute") v.muted = false;
  else return { ok: false, error: `Unsupported media action: ${mediaAction}` };
  return { ok: true, paused: v.paused, muted: v.muted };
}

/**
 * Execute a browser-level action locally via Chrome tabs/windows APIs.
 */
export async function executeBrowserAction(action, params = {}) {
  try {
    if (action === "create_new_tab") {
      const targetUrl = typeof params.url === "string" ? params.url.trim() : "";
      const active = params.active ?? true;
      let tab = null;
      let reused = false;

      // Reuse the current blank/new tab when asked to open a URL in a new tab.
      if (targetUrl && active) {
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
        url: tab.pendingUrl || tab.url || targetUrl || "",
        reused_blank_tab: reused,
      });
    }

    if (action === "switch_tab") {
      const tabId = params.tab_id;
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        return makeActionResult(false, "ERR_TAB_NOT_FOUND", `Tab ${tabId} not found.`);
      }
      await chrome.windows.update(tab.windowId, { focused: true });
      const updated = await chrome.tabs.update(tabId, { active: true });
      return makeActionResult(true, null, null, {
        tab_id: updated.id,
        window_id: updated.windowId,
        active: Boolean(updated.active),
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
      const label = params?.label || "SkyDiveLite • Thinking...";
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
      if (isRestrictedUrl(tab.url || tab.pendingUrl || "")) {
        return makeActionResult(false, "ERR_RESTRICTED_PAGE", "Cannot dispatch key on restricted URL.");
      }
      await beginTabOverlay(tabId, formatOverlayLabel(action, params));
      try {
        await focusTabForActivation(tab);
        const activeCell = await withDebugger(
          tabId,
          async (debuggee) => {
            await cdpDispatchKey(debuggee, key);
            await new Promise((resolve) => setTimeout(resolve, 60));
            return readActiveCellIndicator(debuggee, { cdpEvaluate });
          },
          { bringToFront: true }
        );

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
      if (isRestrictedUrl(tab.url || tab.pendingUrl || "")) {
        return makeActionResult(false, "ERR_RESTRICTED_PAGE", "Cannot control media on restricted URL.");
      }

      await beginTabOverlay(tabId, formatOverlayLabel(action, params));
      try {
        if (["fullscreen", "minimize", "restore", "play"].includes(mediaAction)) {
          await focusTabForActivation(tab);
        }

        if (mediaAction === "fullscreen") {
          const fsResult = await withDebugger(
            tabId,
            async (debuggee) => {
              const apiCheck = await cdpEvaluate(
                debuggee,
                `(async () => {
                  if (document.fullscreenElement) return { fullscreen: true, method: 'already_fullscreen' };
                  const videos = Array.from(document.querySelectorAll('video')).filter(v => {
                    const r = v.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  }).sort((a, b) => {
                    const ra = a.getBoundingClientRect();
                    const rb = b.getBoundingClientRect();
                    return (rb.width * rb.height) - (ra.width * ra.height);
                  });
                  const target = document.querySelector('#movie_player') || videos[0];
                  let error = null;
                  if (target && target.requestFullscreen) {
                    try {
                      await target.requestFullscreen();
                    } catch (e) {
                      error = e?.message || String(e);
                    }
                  }
                  if (document.fullscreenElement) return { fullscreen: true, method: 'requestFullscreen' };
                  const btn = document.querySelector('.ytp-fullscreen-button, [aria-label*="fullscreen" i], [title*="fullscreen" i]');
                  if (btn) {
                    const r = btn.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) {
                      return { fullscreen: false, click: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }, error };
                    }
                  }
                  return { fullscreen: false, error: error || 'No fullscreen target available.' };
                })()`
              );
              const step1 = apiCheck?.result?.value;
              if (step1?.fullscreen) {
                return { ok: true, fullscreen: true, method: step1.method };
              }
              if (step1?.click) {
                await cdpDispatchClick(debuggee, step1.click.x, step1.click.y);
                const afterClick = await cdpEvaluate(debuggee, `Boolean(document.fullscreenElement)`);
                if (afterClick?.result?.value) {
                  return { ok: true, fullscreen: true, method: "trusted_button_click" };
                }
              }
              await cdpEvaluate(
                debuggee,
                `(() => {
                  const p = document.querySelector('#movie_player, video');
                  if (p && p.focus) p.focus();
                })()`
              );
              await cdpDispatchKey(debuggee, "f");
              const afterKey = await cdpEvaluate(debuggee, `Boolean(document.fullscreenElement)`);
              if (afterKey?.result?.value) {
                return { ok: true, fullscreen: true, method: "cdp_key_f" };
              }
              return {
                ok: false,
                fullscreen: false,
                error: step1?.error || "Fullscreen verification failed (document.fullscreenElement is null).",
              };
            },
            { bringToFront: true }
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

        const execResults = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: executeMediaControlInMainWorld,
          args: [mediaAction, params.value ?? ""],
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
  } else if (voiceState.muted && voiceState.state === "listening") {
    text = "MUTE";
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
  const ctx = buildContextSummaryForVoice();
  return await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "OFFSCREEN_START",
    config: { ...cfg, geminiApiKey: apiKey },
    apiKey,
    contextSummary: ctx.contextSummary,
    activeSkillsHint: ctx.activeSkillsHint,
  });
}

async function stopVoiceListening({ sleep = false } = {}) {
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
  return { ok: true, state: voiceState.state };
}

async function toggleVoiceMute() {
  const nextMuted = !voiceState.muted;
  voiceState = { ...voiceState, muted: nextMuted };
  if (await hasOffscreenDocument()) {
    await chrome.runtime
      .sendMessage({ target: "offscreen", type: "OFFSCREEN_SET_MUTE", muted: nextMuted })
      .catch(() => {});
  }
  await updateVoiceBadge();
  return { ok: true, muted: nextMuted };
}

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

async function executeTool(name, args = {}) {
  await ensureInitialized();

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

  const isUiTool = !["get_tab_count", "get_all_tabs", "get_active_tab", "stop_listening", "enter_sleep"].includes(name);
  if (isUiTool) {
    await syncToolOverlay(true, formatOverlayLabel(name, args));
  }
  try {
    return await toolRegistry.dispatch(name, args);
  } finally {
    if (isUiTool && voiceState.state !== "idle") {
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
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  if (typeof activeInfo?.tabId === "number") {
    syncObservedTab({ targetTabId: activeInfo.tabId }).catch(() => {});
  }
  scheduleContextSync();
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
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
    const activeStates = new Set(["listening", "connecting", "reconnecting"]);
    if (activeStates.has(voiceState.state)) {
      await toggleVoiceMute();
    }
  }
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.geminiApiKey) {
    const nextKey = String(changes.geminiApiKey.newValue || "").trim();
    if (nextKey && voiceState.state === "error") {
      voiceState = { ...voiceState, state: "idle", error: null, reason: "api_key_saved" };
      updateVoiceBadge();
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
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
    sendResponse({ ...voiceState });
    return false;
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
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "OFFSCREEN_STATUS") {
    voiceState = {
      state: message.state || voiceState.state,
      muted: typeof message.muted === "boolean" ? message.muted : voiceState.muted,
      model: message.model ?? voiceState.model,
      error: message.error ?? null,
      reason: message.reason || "",
    };
    updateVoiceBadge();
    syncObservedTab().catch(() => {});
    if (
      voiceState.state === "idle" ||
      voiceState.state === "standby" ||
      voiceState.state === "error" ||
      voiceState.state === "sleeping"
    ) {
      hideOverlayEverywhere().catch(() => {});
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
