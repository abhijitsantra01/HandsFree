/**
 * SkyDiveLite Serverless — Environment Graph Models
 * 1-to-1 JS port of backend/environment/models.py.
 */

export const MAX_TEXT_LEN = 120;
export const MAX_HEADINGS = 15;
export const MAX_TEXT_EXCERPT = 4000;
export const MAX_TABLES = 3;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;
const VALID_TAB_STATUSES = new Set(["loading", "complete", "unloaded"]);

export function sanitizeText(value, maxLen = MAX_TEXT_LEN) {
  if (value == null) return "";
  const cleaned = String(value).replace(CONTROL_CHARS_RE, " ");
  return cleaned.trim().replace(/\s+/g, " ").slice(0, maxLen);
}

export function normalizeBounds(raw) {
  if (!raw || typeof raw !== "object") return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if ([x, y, width, height].some((n) => Number.isNaN(n))) return null;
  return { x, y, width, height };
}

export function normalizeElementNode(raw, fallbackTabId = 0) {
  if (!raw || typeof raw !== "object" || typeof raw.uid !== "string" || !raw.uid) {
    throw new Error("ElementNode requires a non-empty string uid.");
  }
  const navGen = Number(raw.nav_gen);
  if (!Number.isInteger(navGen) || navGen < 1) {
    throw new Error(`ElementNode '${raw.uid}' requires integer nav_gen >= 1.`);
  }
  const inputType = raw.input_type ?? null;
  const sensitive = Boolean(raw.sensitive) || inputType === "password";
  return {
    uid: raw.uid,
    tab_id: Number.isInteger(raw.tab_id) ? raw.tab_id : fallbackTabId,
    nav_gen: navGen,
    tag: String(raw.tag || ""),
    role: String(raw.role || ""),
    name: sanitizeText(raw.name, MAX_TEXT_LEN),
    input_type: inputType !== null ? String(inputType) : null,
    placeholder: raw.placeholder != null ? sanitizeText(raw.placeholder, MAX_TEXT_LEN) : null,
    href: raw.href != null ? String(raw.href) : null,
    in_main: raw.in_main !== undefined ? Boolean(raw.in_main) : true,
    visible: Boolean(raw.visible),
    enabled: Boolean(raw.enabled),
    sensitive,
    redacted_value: sensitive ? "[REDACTED]" : null,
    bounds: normalizeBounds(raw.bounds),
    last_updated_ms: Number(raw.last_updated_ms ?? Date.now()),
  };
}

export function normalizeFocusedElement(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    uid: String(raw.uid || ""),
    tag: String(raw.tag || ""),
    role: String(raw.role || ""),
    name: String(raw.name || ""),
    value: raw.value != null ? String(raw.value) : null,
  };
}

export function normalizeTableSummary(raw) {
  if (!raw || typeof raw !== "object") {
    return { headers: [], rows: [], total_rows: 0, total_cols: 0 };
  }
  return {
    headers: Array.isArray(raw.headers) ? raw.headers.map(String) : [],
    rows: Array.isArray(raw.rows)
      ? raw.rows.map((r) => (Array.isArray(r) ? r.map(String) : []))
      : [],
    total_rows: Number(raw.total_rows || 0),
    total_cols: Number(raw.total_cols || 0),
  };
}

export function normalizeHeadings(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= MAX_HEADINGS) break;
    const text = sanitizeText(item, MAX_TEXT_LEN);
    if (text) out.push(text);
  }
  return out;
}

export function normalizeTabNode(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("TabNode must be an object.");
  }
  const tabId = Number(raw.tab_id);
  const windowId = Number(raw.window_id);
  if (!Number.isInteger(tabId) || !Number.isInteger(windowId)) {
    throw new Error("TabNode requires integer tab_id and window_id.");
  }
  const index = Number(raw.index ?? 0);
  const status = VALID_TAB_STATUSES.has(raw.status) ? raw.status : "complete";
  return {
    tab_id: tabId,
    window_id: windowId,
    index: Number.isInteger(index) && index >= 0 ? index : 0,
    title: sanitizeText(raw.title, MAX_TEXT_LEN),
    url: String(raw.url || ""),
    active: Boolean(raw.active),
    status,
    restricted: Boolean(raw.restricted),
    last_updated_ms: Number(raw.last_updated_ms ?? Date.now()),
  };
}

export function normalizeWindowNode(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("WindowNode must be an object.");
  }
  const windowId = Number(raw.window_id);
  if (!Number.isInteger(windowId)) {
    throw new Error("WindowNode requires integer window_id.");
  }
  const tabs = {};
  if (raw.tabs && typeof raw.tabs === "object") {
    for (const [k, v] of Object.entries(raw.tabs)) {
      const tid = Number(k);
      if (Number.isInteger(tid)) {
        tabs[tid] = normalizeTabNode(v);
      }
    }
  }
  return {
    window_id: windowId,
    focused: Boolean(raw.focused),
    tabs,
  };
}

export function createEnvironmentGraph(profileId = "serverless") {
  return {
    profile_id: profileId,
    connected: true,
    active_window_id: null,
    active_tab_id: null,
    windows: {},
    pages: {},
  };
}

export function normalizeBrowserSnapshot(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("BrowserSnapshotPayload must be an object.");
  }
  const windows = {};
  if (raw.windows && typeof raw.windows === "object") {
    for (const [k, v] of Object.entries(raw.windows)) {
      const wid = Number(k);
      if (Number.isInteger(wid)) {
        windows[wid] = normalizeWindowNode(v);
      }
    }
  }
  return {
    profile_id: raw.profile_id != null ? String(raw.profile_id) : null,
    active_window_id: Number.isInteger(raw.active_window_id) ? raw.active_window_id : null,
    active_tab_id: Number.isInteger(raw.active_tab_id) ? raw.active_tab_id : null,
    windows,
  };
}

export function normalizePageSnapshot(raw, fallbackTabId = null) {
  if (!raw || typeof raw !== "object") {
    throw new Error("PageSnapshotPayload must be an object.");
  }
  const navGen = Number(raw.nav_gen);
  if (!Number.isInteger(navGen) || navGen < 1) {
    throw new Error("PageSnapshotPayload requires integer nav_gen >= 1.");
  }
  const tabId = Number.isInteger(raw.tab_id) ? raw.tab_id : fallbackTabId;
  const elements = {};
  if (raw.elements && typeof raw.elements === "object") {
    for (const [uid, node] of Object.entries(raw.elements)) {
      elements[uid] = normalizeElementNode(node, Number.isInteger(tabId) ? tabId : 0);
    }
  }
  return {
    tab_id: Number.isInteger(tabId) ? tabId : null,
    url: String(raw.url || ""),
    title: sanitizeText(raw.title, MAX_TEXT_LEN),
    doc_id: String(raw.doc_id || ""),
    nav_gen: navGen,
    headings: normalizeHeadings(raw.headings),
    focused_element: normalizeFocusedElement(raw.focused_element),
    canvas_heavy: Boolean(raw.canvas_heavy),
    text_excerpt: String(raw.text_excerpt || "").slice(0, MAX_TEXT_EXCERPT),
    tables: Array.isArray(raw.tables)
      ? raw.tables.slice(0, MAX_TABLES).map(normalizeTableSummary)
      : [],
    elements,
    last_updated_ms: Number(raw.last_updated_ms ?? Date.now()),
  };
}

export function normalizePageDiff(raw, fallbackTabId = null) {
  if (!raw || typeof raw !== "object") {
    throw new Error("PageDiffPayload must be an object.");
  }
  const navGen = Number(raw.nav_gen);
  if (!Number.isInteger(navGen) || navGen < 1) {
    throw new Error("PageDiffPayload requires integer nav_gen >= 1.");
  }
  const tabId = Number.isInteger(raw.tab_id) ? raw.tab_id : fallbackTabId;
  const ownerTabId = Number.isInteger(tabId) ? tabId : 0;
  return {
    tab_id: Number.isInteger(tabId) ? tabId : null,
    hasChanges: raw.hasChanges !== undefined ? Boolean(raw.hasChanges) : true,
    doc_id: String(raw.doc_id || ""),
    nav_gen: navGen,
    url: String(raw.url || ""),
    title: sanitizeText(raw.title, MAX_TEXT_LEN),
    headings: Array.isArray(raw.headings) ? normalizeHeadings(raw.headings) : null,
    added: Array.isArray(raw.added)
      ? raw.added.map((n) => normalizeElementNode(n, ownerTabId))
      : [],
    updated: Array.isArray(raw.updated)
      ? raw.updated.map((n) => normalizeElementNode(n, ownerTabId))
      : [],
    removed: Array.isArray(raw.removed) ? raw.removed.map(String) : [],
    element_count: Number.isInteger(raw.element_count) ? raw.element_count : null,
    heading_count: Number.isInteger(raw.heading_count) ? raw.heading_count : null,
    last_updated_ms: Number(raw.last_updated_ms ?? Date.now()),
  };
}
