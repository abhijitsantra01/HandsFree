/**
 * SkyDiveLite — Phase 3 Content Script (content.js)
 *
 * Runs in the isolated world, observes DOM mutations with a 250ms debounce
 * (1,000ms max-wait cap), and emits compact PageState snapshots/diffs
 * to background.js via chrome.runtime.sendMessage.
 */

(() => {
  "use strict";

  const RESTRICTED_PROTOCOLS = new Set([
    "chrome:",
    "chrome-extension:",
    "edge:",
    "about:",
  ]);

  if (RESTRICTED_PROTOCOLS.has(window.location.protocol)) {
    return;
  }

  const walker = globalThis.SkyDiveDomWalker;
  if (!walker) {
    return;
  }

  const LOG_PREFIX = "[HandsFree:Content]";
  const DEBOUNCE_MS = 1000;
  const MAX_WAIT_MS = 2500;
  const IGNORED_ATTRIBUTES = new Set(["style", "class", "data-skydive-id"]);

  let lastUrl = window.location.href;
  let lastState = null;
  let debounceTimer = null;
  let maxWaitTimer = null;

  function sendToBackground(payload) {
    try {
      chrome.runtime.sendMessage(payload).catch(() => {
        // Ignore transient disconnect if service worker is reloading.
      });
    } catch {
      // Extension context invalidated during reload; ignore gracefully.
    }
  }

  function emitSnapshot() {
    const state = walker.extractPageState();
    lastState = state;
    sendToBackground({
      type: "page_snapshot",
      payload: state,
    });
    return state;
  }

  globalThis.SkyDiveContentFlush = flushMutations;
  globalThis.SkyDiveContentForceSnapshot = emitSnapshot;

  function flushMutations() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }

    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      walker.advanceNavGen();
      emitSnapshot();
      return;
    }

    const nextState = walker.extractPageState();
    if (!lastState) {
      lastState = nextState;
      sendToBackground({ type: "page_snapshot", payload: nextState });
      return;
    }

    const diff = walker.computeDiff(lastState, nextState);
    lastState = nextState;

    if (diff.hasChanges) {
      sendToBackground({
        type: "page_diff",
        payload: diff,
      });
    }
  }

  function scheduleFlush() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(flushMutations, DEBOUNCE_MS);

    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(flushMutations, MAX_WAIT_MS);
    }
  }

  function isRelevantMutation(mutation) {
    if (mutation.type === "attributes") {
      const attr = mutation.attributeName || "";
      if (IGNORED_ATTRIBUTES.has(attr) || attr.startsWith("data-tracking-")) {
        return false;
      }
    }
    return true;
  }

  let backendConnected = false;
  let observerActive = false;

  const observer = new MutationObserver((mutations) => {
    if (mutations.some(isRelevantMutation)) {
      scheduleFlush();
    }
  });

  function clearFlushTimers() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  }

  function syncObserverState(emitIfBecomingActive = false) {
    const shouldObserve = backendConnected && !document.hidden;
    if (shouldObserve && !observerActive) {
      if (document.documentElement) {
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
        });
        observerActive = true;
      }
      if (emitIfBecomingActive) {
        emitSnapshot();
      }
    } else if (!shouldObserve && observerActive) {
      observer.disconnect();
      clearFlushTimers();
      observerActive = false;
    }
  }

  document.addEventListener("visibilitychange", () => {
    syncObserverState(true);
  });

  window.addEventListener("popstate", () => {
    if (observerActive) scheduleFlush();
  });
  window.addEventListener("hashchange", () => {
    if (observerActive) scheduleFlush();
  });

  try {
    chrome.runtime
      .sendMessage({ type: "get_conn_state" })
      .then((res) => {
        backendConnected = Boolean(res?.connected);
        syncObserverState(true);
      })
      .catch(() => {
        // Ignore if service worker is asleep/reloading; SKYDIVE_CONN_STATE will wake us.
      });
  } catch {
    // Ignore context errors.
  }

  console.log(`${LOG_PREFIX} Initialized on ${lastUrl} (nav_gen=${walker.getNavGen()})`);

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "SKYDIVE_CONN_STATE") {
      backendConnected = Boolean(message.connected);
      syncObserverState(true);
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "SKYDIVE_OVERLAY") {
      const overlay = globalThis.SkyDiveOverlay;
      if (overlay) {
        if (typeof message.suspended === "boolean") {
          overlay.setSuspended(message.suspended);
        }
        if (message.active === true) {
          overlay.show(message.label || "HandsFree");
        } else if (message.active === false) {
          overlay.hide();
        }
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "SKYDIVE_RESULT_CARD") {
      const overlay = globalThis.SkyDiveOverlay;
      if (overlay) {
        if (message.show === false) {
          overlay.hideResultCard?.();
        } else {
          overlay.showResultCard?.(message.payload || {});
        }
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "SKYDIVE_REPLY_PILL") {
      const overlay = globalThis.SkyDiveOverlay;
      if (overlay) {
        if (message.hide === true) {
          overlay.hideReplyPill?.();
        } else {
          overlay.showReplyPill?.(message.payload || {});
        }
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "SKYDIVE_GOAL_PILL") {
      const overlay = globalThis.SkyDiveOverlay;
      if (overlay) {
        if (message.hide === true) {
          overlay.hideGoalPill?.();
        } else {
          overlay.showGoalPill?.(message.payload || {});
        }
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "SKYDIVE_INSERT_TEXT") {
      const overlay = globalThis.SkyDiveOverlay;
      const inserted = Boolean(
        overlay?.insertTextIntoActiveElement?.(String(message.text || ""), {
          replace: Boolean(message.replace),
        })
      );
      sendResponse({ ok: inserted });
      return false;
    }

    if (message?.type === "refresh_page_state") {
      const state = emitSnapshot();
      const focusedInput = globalThis.SkyDiveActionExecutor?.getFocusedInputInfo?.() || null;
      sendResponse({
        success: true,
        error_code: null,
        error_message: null,
        data: {
          nav_gen: state.nav_gen,
          doc_id: state.doc_id,
          element_count: Object.keys(state.elements || {}).length,
          heading_count: (state.headings || []).length,
          focused_input: focusedInput,
        },
        snapshot: state,
      });
      return false;
    }

    if (message?.type !== "exec_action") {
      return false;
    }

    const executor = globalThis.SkyDiveActionExecutor;
    if (!executor) {
      sendResponse({
        success: false,
        error_code: "ERR_STALE_ELEMENT",
        error_message: "Action executor is not loaded.",
        data: {},
      });
      return false;
    }

    executor
      .execute(message.action, message.params || {})
      .then((result) => sendResponse(result))
      .catch((error) =>
        sendResponse({
          success: false,
          error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
          error_message: error?.message || "Unexpected action execution failure.",
          data: {},
        })
      );

    return true;
  });
})();
