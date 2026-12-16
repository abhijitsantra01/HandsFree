/**
 * SkyDiveLite — Phase 2 Multi-Window Tab Observer (tab_observer.js)
 *
 * Maintains a normalized browser state snapshot matching WindowNode and TabNode
 * in docs/03_PROTOCOL_AND_SCHEMAS.md, persisted in chrome.storage.session.
 */

const LOG_PREFIX = "[SkyDiveLite:Observer]";
const STORAGE_KEY = "browserState";

const RESTRICTED_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "https://chromewebstore.google.com/",
  "https://chrome.google.com/webstore",
];

/** Serialize all state reads/mutations to prevent race conditions during event bursts. */
let mutationQueue = Promise.resolve();
let eventCallback = null;

/**
 * Register a callback invoked with (eventName, payload) after state mutations.
 * @param {(eventName: string, payload: object) => void} cb
 */
export function setTabEventCallback(cb) {
  eventCallback = cb;
}

function emitTabEvent(eventName, payload) {
  if (typeof eventCallback === "function") {
    try {
      eventCallback(eventName, payload);
    } catch (error) {
      console.error(`${LOG_PREFIX} Event callback error for ${eventName}:`, error);
    }
  }
}

function enqueue(task) {
  const next = mutationQueue.then(task, task);
  mutationQueue = next.catch(() => {});
  return next;
}

/**
 * Determine whether a URL is restricted from content script injection.
 * @param {string | undefined} url
 * @returns {boolean}
 */
function isRestrictedUrl(url) {
  if (!url) {
    return false;
  }
  const lower = url.toLowerCase();
  return RESTRICTED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Normalize Chrome's tab status to "loading" | "complete" | "unloaded".
 * @param {chrome.tabs.Tab} tab
 * @returns {"loading" | "complete" | "unloaded"}
 */
function normalizeTabStatus(tab) {
  if (tab.discarded) {
    return "unloaded";
  }
  if (tab.status === "loading" || tab.status === "complete" || tab.status === "unloaded") {
    return tab.status;
  }
  return "complete";
}

/**
 * Convert a chrome.tabs.Tab into a normalized TabNode.
 * @param {chrome.tabs.Tab} tab
 */
function toTabNode(tab) {
  const url = tab.url || tab.pendingUrl || "";
  return {
    tab_id: tab.id,
    window_id: tab.windowId,
    index: typeof tab.index === "number" ? tab.index : 0,
    title: tab.title || url || "New Tab",
    url,
    active: Boolean(tab.active),
    status: normalizeTabStatus(tab),
    restricted: isRestrictedUrl(url),
    last_updated_ms: Date.now(),
  };
}

/**
 * Convert a chrome.windows.Window into a normalized WindowNode.
 * @param {chrome.windows.Window} win
 */
function toWindowNode(win) {
  return {
    window_id: win.id,
    focused: Boolean(win.focused),
    tabs: {},
  };
}

/**
 * Re-index all tabs in a WindowNode sequentially (0..N-1) to prevent off-by-one drift.
 * @param {object} winNode
 */
function reindexWindowTabs(winNode) {
  const sorted = Object.values(winNode.tabs).sort((a, b) => {
    if (a.index !== b.index) {
      return a.index - b.index;
    }
    return a.tab_id - b.tab_id;
  });
  for (let i = 0; i < sorted.length; i += 1) {
    sorted[i].index = i;
  }
}

/**
 * Recompute active_tab_id based on active_window_id and each window's active tab.
 * @param {object} state
 */
function recomputeActiveTab(state) {
  if (state.active_window_id !== null && state.windows[state.active_window_id]) {
    const activeTab = Object.values(state.windows[state.active_window_id].tabs).find(
      (tab) => tab.active
    );
    state.active_tab_id = activeTab ? activeTab.tab_id : null;
    return;
  }
  state.active_tab_id = null;
}

/**
 * Build a fresh snapshot directly from Chrome's windows and tabs APIs.
 */
async function hydrateFromChrome() {
  const chromeWindows = await chrome.windows.getAll({ populate: true });
  const state = {
    active_window_id: null,
    active_tab_id: null,
    windows: {},
  };

  for (const win of chromeWindows) {
    const winNode = toWindowNode(win);
    if (win.focused) {
      state.active_window_id = win.id;
    }

    const tabs = win.tabs || [];
    for (const tab of tabs) {
      if (typeof tab.id !== "number") {
        continue;
      }
      const tabNode = toTabNode(tab);
      winNode.tabs[tab.id] = tabNode;
      if (win.focused && tabNode.active) {
        state.active_tab_id = tabNode.tab_id;
      }
    }

    reindexWindowTabs(winNode);
    state.windows[win.id] = winNode;
  }

  // Fallback if no window is currently marked focused (e.g. DevTools or another app focused).
  if (state.active_window_id === null && chromeWindows.length > 0) {
    state.active_window_id = chromeWindows[0].id;
    recomputeActiveTab(state);
  }

  await chrome.storage.session.set({ [STORAGE_KEY]: state });
  return state;
}

/**
 * Load persisted state from chrome.storage.session, hydrating if empty.
 */
async function loadState() {
  const result = await chrome.storage.session.get(STORAGE_KEY);
  const state = result[STORAGE_KEY];
  if (state && typeof state === "object" && state.windows) {
    return state;
  }
  return hydrateFromChrome();
}

/**
 * Persist normalized state to chrome.storage.session.
 * @param {object} state
 */
async function saveState(state) {
  await chrome.storage.session.set({ [STORAGE_KEY]: state });
}

/**
 * Initialize or re-hydrate the tab observer state.
 * @param {{ forceHydrate?: boolean }} [options]
 */
export async function initTabObserver(options = {}) {
  return enqueue(async () => {
    try {
      if (options.forceHydrate) {
        return await hydrateFromChrome();
      }
      return await loadState();
    } catch (error) {
      console.error(`${LOG_PREFIX} Initialization failed:`, error);
      return { active_window_id: null, active_tab_id: null, windows: {} };
    }
  });
}

async function handleTabCreated(tab) {
  if (typeof tab.id !== "number") {
    return;
  }
  const state = await loadState();
  if (!state.windows[tab.windowId]) {
    state.windows[tab.windowId] = {
      window_id: tab.windowId,
      focused: false,
      tabs: {},
    };
  }

  const winNode = state.windows[tab.windowId];
  const newNode = toTabNode(tab);

  for (const existing of Object.values(winNode.tabs)) {
    if (existing.index >= newNode.index) {
      existing.index += 1;
    }
    if (newNode.active) {
      existing.active = false;
    }
  }

  winNode.tabs[newNode.tab_id] = newNode;
  reindexWindowTabs(winNode);

  if (newNode.active && state.active_window_id === tab.windowId) {
    state.active_tab_id = newNode.tab_id;
  }

  await saveState(state);
  emitTabEvent("tab_created", newNode);
  console.log(`${LOG_PREFIX} tabs.onCreated:`, {
    tab_id: newNode.tab_id,
    window_id: newNode.window_id,
    index: newNode.index,
  });
}

async function handleTabRemoved(tabId, removeInfo) {
  const state = await loadState();
  const winNode = state.windows[removeInfo.windowId];

  if (winNode && winNode.tabs[tabId]) {
    delete winNode.tabs[tabId];
    if (!removeInfo.isWindowClosing) {
      reindexWindowTabs(winNode);
    }
  }

  if (state.active_tab_id === tabId) {
    recomputeActiveTab(state);
  }

  await saveState(state);
  emitTabEvent("tab_removed", {
    tab_id: tabId,
    window_id: removeInfo.windowId,
    is_window_closing: removeInfo.isWindowClosing,
  });
  console.log(`${LOG_PREFIX} tabs.onRemoved:`, {
    tab_id: tabId,
    window_id: removeInfo.windowId,
    is_window_closing: removeInfo.isWindowClosing,
  });
}

async function handleTabUpdated(tabId, _changeInfo, tab) {
  const state = await loadState();
  if (!state.windows[tab.windowId]) {
    state.windows[tab.windowId] = {
      window_id: tab.windowId,
      focused: false,
      tabs: {},
    };
  }

  const winNode = state.windows[tab.windowId];
  const updatedNode = toTabNode(tab);
  winNode.tabs[tabId] = updatedNode;

  if (tab.active && state.active_window_id === tab.windowId) {
    state.active_tab_id = tabId;
  }

  await saveState(state);
  emitTabEvent("tab_updated", updatedNode);
}

async function handleTabActivated(activeInfo) {
  const { tabId, windowId } = activeInfo;
  const state = await loadState();

  if (!state.windows[windowId]) {
    state.windows[windowId] = {
      window_id: windowId,
      focused: false,
      tabs: {},
    };
  }

  const winNode = state.windows[windowId];
  for (const tabNode of Object.values(winNode.tabs)) {
    tabNode.active = tabNode.tab_id === tabId;
  }

  if (!winNode.tabs[tabId]) {
    try {
      const tab = await chrome.tabs.get(tabId);
      winNode.tabs[tabId] = toTabNode(tab);
      reindexWindowTabs(winNode);
    } catch {
      // Tab may have closed before get() resolved; ignore gracefully.
    }
  } else {
    winNode.tabs[tabId].last_updated_ms = Date.now();
  }

  if (state.active_window_id === windowId || state.active_window_id === null) {
    state.active_window_id = windowId;
    state.active_tab_id = tabId;
  }

  await saveState(state);
  emitTabEvent("tab_activated", { tab_id: tabId, window_id: windowId });
  console.log(`${LOG_PREFIX} tabs.onActivated:`, { tab_id: tabId, window_id: windowId });
}

async function handleTabMoved(tabId, moveInfo) {
  const { windowId, fromIndex, toIndex } = moveInfo;
  const state = await loadState();
  const winNode = state.windows[windowId];
  if (!winNode || !winNode.tabs[tabId]) {
    return;
  }

  for (const tabNode of Object.values(winNode.tabs)) {
    if (tabNode.tab_id === tabId) {
      tabNode.index = toIndex;
      tabNode.last_updated_ms = Date.now();
    } else if (fromIndex < toIndex && tabNode.index > fromIndex && tabNode.index <= toIndex) {
      tabNode.index -= 1;
    } else if (fromIndex > toIndex && tabNode.index >= toIndex && tabNode.index < fromIndex) {
      tabNode.index += 1;
    }
  }

  reindexWindowTabs(winNode);
  await saveState(state);
  console.log(`${LOG_PREFIX} tabs.onMoved:`, {
    tab_id: tabId,
    window_id: windowId,
    from_index: fromIndex,
    to_index: toIndex,
  });
}

async function handleTabDetached(tabId, detachInfo) {
  const { oldWindowId } = detachInfo;
  const state = await loadState();
  const oldWin = state.windows[oldWindowId];

  if (oldWin && oldWin.tabs[tabId]) {
    delete oldWin.tabs[tabId];
    reindexWindowTabs(oldWin);
  }

  if (state.active_tab_id === tabId) {
    state.active_tab_id = null;
  }

  await saveState(state);
  console.log(`${LOG_PREFIX} tabs.onDetached:`, {
    tab_id: tabId,
    old_window_id: oldWindowId,
  });
}

async function handleTabAttached(tabId, attachInfo) {
  const { newWindowId, newPosition } = attachInfo;
  const state = await loadState();

  if (!state.windows[newWindowId]) {
    state.windows[newWindowId] = {
      window_id: newWindowId,
      focused: false,
      tabs: {},
    };
  }

  const newWin = state.windows[newWindowId];
  let tabNode = null;

  try {
    const tab = await chrome.tabs.get(tabId);
    tabNode = toTabNode(tab);
    tabNode.index = newPosition;
    tabNode.window_id = newWindowId;
  } catch {
    return;
  }

  for (const existing of Object.values(newWin.tabs)) {
    if (existing.index >= newPosition) {
      existing.index += 1;
    }
    if (tabNode.active) {
      existing.active = false;
    }
  }

  newWin.tabs[tabId] = tabNode;
  reindexWindowTabs(newWin);

  if (tabNode.active && state.active_window_id === newWindowId) {
    state.active_tab_id = tabId;
  }

  await saveState(state);
  console.log(`${LOG_PREFIX} tabs.onAttached:`, {
    tab_id: tabId,
    new_window_id: newWindowId,
    new_position: newPosition,
  });
}

async function handleWindowCreated(win) {
  if (typeof win.id !== "number") {
    return;
  }
  const state = await loadState();
  const winNode = toWindowNode(win);

  if (Array.isArray(win.tabs)) {
    for (const tab of win.tabs) {
      if (typeof tab.id === "number") {
        winNode.tabs[tab.id] = toTabNode(tab);
      }
    }
    reindexWindowTabs(winNode);
  }

  if (win.focused) {
    for (const other of Object.values(state.windows)) {
      other.focused = false;
    }
    state.active_window_id = win.id;
  }

  state.windows[win.id] = winNode;
  if (win.focused) {
    recomputeActiveTab(state);
  }

  await saveState(state);
  console.log(`${LOG_PREFIX} windows.onCreated:`, { window_id: win.id, focused: win.focused });
}

async function handleWindowRemoved(windowId) {
  const state = await loadState();
  delete state.windows[windowId];

  if (state.active_window_id === windowId) {
    const remaining = Object.values(state.windows);
    const focusedWin = remaining.find((w) => w.focused) || remaining[0] || null;
    state.active_window_id = focusedWin ? focusedWin.window_id : null;
    recomputeActiveTab(state);
  }

  await saveState(state);
  emitTabEvent("window_removed", { window_id: windowId });
  console.log(`${LOG_PREFIX} windows.onRemoved:`, { window_id: windowId });
}

async function handleWindowFocusChanged(windowId) {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    return;
  }

  const state = await loadState();
  if (!state.windows[windowId]) {
    return;
  }

  for (const winNode of Object.values(state.windows)) {
    winNode.focused = winNode.window_id === windowId;
  }

  state.active_window_id = windowId;
  recomputeActiveTab(state);

  await saveState(state);
  emitTabEvent("window_focus_changed", { window_id: windowId });
  console.log(`${LOG_PREFIX} windows.onFocusChanged:`, {
    active_window_id: state.active_window_id,
    active_tab_id: state.active_tab_id,
  });
}

/**
 * Register all Chrome tab and window lifecycle listeners synchronously.
 */
export function registerTabObserverListeners() {
  chrome.tabs.onCreated.addListener((tab) => enqueue(() => handleTabCreated(tab)));
  chrome.tabs.onRemoved.addListener((tabId, removeInfo) =>
    enqueue(() => handleTabRemoved(tabId, removeInfo))
  );
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) =>
    enqueue(() => handleTabUpdated(tabId, changeInfo, tab))
  );
  chrome.tabs.onActivated.addListener((activeInfo) =>
    enqueue(() => handleTabActivated(activeInfo))
  );
  chrome.tabs.onMoved.addListener((tabId, moveInfo) =>
    enqueue(() => handleTabMoved(tabId, moveInfo))
  );
  chrome.tabs.onDetached.addListener((tabId, detachInfo) =>
    enqueue(() => handleTabDetached(tabId, detachInfo))
  );
  chrome.tabs.onAttached.addListener((tabId, attachInfo) =>
    enqueue(() => handleTabAttached(tabId, attachInfo))
  );

  chrome.windows.onCreated.addListener((win) => enqueue(() => handleWindowCreated(win)));
  chrome.windows.onRemoved.addListener((windowId) =>
    enqueue(() => handleWindowRemoved(windowId))
  );
  chrome.windows.onFocusChanged.addListener((windowId) =>
    enqueue(() => handleWindowFocusChanged(windowId))
  );
}

/**
 * Return the current normalized browser state snapshot.
 */
export async function getSnapshot() {
  return enqueue(() => loadState());
}

/**
 * Return all tracked WindowNode objects.
 */
export async function getAllWindows() {
  const snapshot = await getSnapshot();
  return Object.values(snapshot.windows);
}

/**
 * Return all tracked TabNode objects across all windows.
 */
export async function getAllTabs() {
  const windows = await getAllWindows();
  return windows.flatMap((win) => Object.values(win.tabs));
}

/**
 * Return the currently active TabNode, or null if none.
 */
export async function getActiveTab() {
  const snapshot = await getSnapshot();
  if (snapshot.active_window_id !== null && snapshot.active_tab_id !== null) {
    const activeWin = snapshot.windows[snapshot.active_window_id];
    if (activeWin && activeWin.tabs[snapshot.active_tab_id]) {
      return activeWin.tabs[snapshot.active_tab_id];
    }
  }
  return null;
}

/**
 * Return the total number of open tabs across all windows.
 */
export async function getTabCount() {
  const tabs = await getAllTabs();
  return tabs.length;
}

/**
 * Find tabs whose title contains the given query (case-insensitive).
 * @param {string} query
 */
export async function findTabsByTitle(query) {
  const needle = (query || "").trim().toLowerCase();
  const tabs = await getAllTabs();
  if (!needle) {
    return tabs;
  }
  return tabs.filter((tab) => tab.title.toLowerCase().includes(needle));
}
