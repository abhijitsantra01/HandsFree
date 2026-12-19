/**
 * SkyDiveLite — Phase 6 Popup Script (popup.js)
 *
 * Displays live browser/page state, WebSocket connection status, and
 * allows saving wsToken / profileId into chrome.storage.local.
 */

import { initTabObserver } from "./tab_observer.js";

const wsDotEl = document.getElementById("ws-dot");
const wsStatusTextEl = document.getElementById("ws-status-text");
const wsErrorNoteEl = document.getElementById("ws-error-note");
const popupOrbEl = document.getElementById("popup-orb");
const aiStatusTextEl = document.getElementById("ai-status-text");
const reconnectBtn = document.getElementById("reconnect-btn");
const tokenInputEl = document.getElementById("token-input");
const portInputEl = document.getElementById("port-input");
const profileInputEl = document.getElementById("profile-input");
const saveConfigBtn = document.getElementById("save-config-btn");
const cdpStatusPillEl = document.getElementById("cdp-status-pill");
const enableCdpBtn = document.getElementById("enable-cdp-btn");

const windowCountEl = document.getElementById("window-count");
const tabCountEl = document.getElementById("tab-count");
const activeTabTitleEl = document.getElementById("active-tab-title");
const activeTabStatusEl = document.getElementById("active-tab-status");
const pageNavGenEl = document.getElementById("page-nav-gen");
const pageElementCountEl = document.getElementById("page-element-count");
const pageHeadingCountEl = document.getElementById("page-heading-count");

let cachedBrowserState = null;
let cachedPageStates = {};

function renderAiStatus(aiStatus) {
  if (!aiStatusTextEl) return;
  const active = Boolean(aiStatus?.active);
  const label = aiStatus?.label || (active ? "Thinking..." : "Idle");
  aiStatusTextEl.textContent = label.replace(/^SkyDiveLite\s*•\s*/i, "");
  aiStatusTextEl.classList.toggle("active", active);
}

function renderWsStatus(connected, lastError) {
  wsDotEl.classList.toggle("connected", Boolean(connected));
  wsStatusTextEl.textContent = connected ? "Connected" : "Disconnected";
  if (lastError && !connected) {
    wsErrorNoteEl.textContent = lastError;
    wsErrorNoteEl.hidden = false;
  } else {
    wsErrorNoteEl.hidden = true;
  }
}

function renderPageSummary() {
  const activeTabId = cachedBrowserState?.active_tab_id;
  const summary =
    activeTabId !== null && activeTabId !== undefined
      ? cachedPageStates?.[activeTabId]
      : null;

  if (!summary) {
    pageNavGenEl.textContent = "gen --";
    pageElementCountEl.textContent = "--";
    pageHeadingCountEl.textContent = "--";
    return;
  }

  pageNavGenEl.textContent = `gen ${summary.nav_gen ?? "--"}`;
  pageElementCountEl.textContent = String(summary.element_count ?? "--");
  pageHeadingCountEl.textContent = String(summary.heading_count ?? "--");
}

function renderState(state) {
  cachedBrowserState = state || null;

  if (!state || !state.windows) {
    windowCountEl.textContent = "--";
    tabCountEl.textContent = "--";
    activeTabTitleEl.textContent = "--";
    activeTabStatusEl.textContent = "--";
    renderPageSummary();
    return;
  }

  const windows = Object.values(state.windows);
  const totalTabs = windows.reduce(
    (sum, win) => sum + Object.keys(win.tabs || {}).length,
    0
  );

  windowCountEl.textContent = String(windows.length);
  tabCountEl.textContent = String(totalTabs);

  let activeTab = null;
  if (state.active_window_id !== null && state.active_tab_id !== null) {
    const activeWin = state.windows[state.active_window_id];
    activeTab = activeWin?.tabs?.[state.active_tab_id] ?? null;
  }

  if (activeTab) {
    activeTabTitleEl.textContent = activeTab.title || activeTab.url || "Untitled";
    activeTabTitleEl.title = activeTab.title || activeTab.url || "";
    activeTabStatusEl.textContent = activeTab.restricted
      ? `${activeTab.status} (restricted)`
      : activeTab.status;
  } else {
    activeTabTitleEl.textContent = "None";
    activeTabTitleEl.title = "";
    activeTabStatusEl.textContent = "--";
  }

  renderPageSummary();
}

async function refreshCdpPermissionStatus() {
  if (!cdpStatusPillEl || !enableCdpBtn || !chrome.permissions?.contains) {
    return;
  }
  const granted = await chrome.permissions.contains({ permissions: ["debugger"] });
  cdpStatusPillEl.textContent = granted ? "Enabled" : "Not Enabled";
  cdpStatusPillEl.style.color = granted ? "#22c55e" : "#cbd5e1";
  enableCdpBtn.textContent = granted ? "CDP Permission Enabled" : "Enable CDP (Debugger)";
  enableCdpBtn.disabled = granted;
}

async function initPopup() {
  try {
    const [{ wsToken, profileId, wsPort }, sessionData] = await Promise.all([
      chrome.storage.local.get(["wsToken", "profileId", "wsPort"]),
      chrome.storage.session.get([
        "browserState",
        "pageStates",
        "wsConnected",
        "wsLastError",
        "aiStatus",
      ]),
    ]);

    globalThis.SkyDiveLottieOrb?.mount(popupOrbEl);
    renderAiStatus(sessionData.aiStatus);

    if (wsToken) {
      tokenInputEl.value = wsToken;
    }
    if (portInputEl) {
      portInputEl.value = String(wsPort || 8765);
    }
    if (profileId) {
      profileInputEl.value = profileId;
    }

    await refreshCdpPermissionStatus();

    renderWsStatus(sessionData.wsConnected, sessionData.wsLastError);
    cachedPageStates = sessionData.pageStates || {};

    if (sessionData.browserState && sessionData.browserState.windows) {
      renderState(sessionData.browserState);
    } else {
      const hydrated = await initTabObserver();
      renderState(hydrated);
    }
  } catch (error) {
    console.error("[SkyDiveLite] Popup initialization failed:", error);
  }
}

saveConfigBtn.addEventListener("click", async () => {
  const wsToken = tokenInputEl.value.trim();
  const profileId = profileInputEl.value.trim();
  const parsedPort = Number.parseInt(portInputEl?.value || "8765", 10);
  const wsPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 8765;
  await chrome.storage.local.set({ wsToken, profileId, wsPort });
  await chrome.runtime.sendMessage({ type: "ws_config_updated" });
});

if (enableCdpBtn) {
  enableCdpBtn.addEventListener("click", async () => {
    try {
      const granted = await chrome.permissions.request({ permissions: ["debugger"] });
      await refreshCdpPermissionStatus();
      if (!granted) {
        console.info("[SkyDiveLite] Optional debugger permission declined.");
      }
    } catch (error) {
      console.error("[SkyDiveLite] Failed to request debugger permission:", error);
    }
  });
}

reconnectBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "ws_reconnect" });
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "session") {
    return;
  }
  if (changes.aiStatus) {
    renderAiStatus(changes.aiStatus.newValue);
  }
  if (changes.wsConnected || changes.wsLastError) {
    renderWsStatus(
      changes.wsConnected?.newValue ?? wsStatusTextEl.textContent === "Connected",
      changes.wsLastError?.newValue ?? null
    );
  }
  if (changes.pageStates) {
    cachedPageStates = changes.pageStates.newValue || {};
  }
  if (changes.browserState) {
    renderState(changes.browserState.newValue);
  } else if (changes.pageStates) {
    renderPageSummary();
  }
});

document.addEventListener("DOMContentLoaded", initPopup);
