/**
 * SkyDiveLite Serverless — In-Memory Environment Graph Manager
 * 1-to-1 JS port of backend/environment/graph_manager.py.
 */

import {
  MAX_HEADINGS,
  MAX_TABLES,
  MAX_TEXT_EXCERPT,
  createEnvironmentGraph,
} from "./models.js";

const MAX_TABS_SUMMARY = 50;
const MAX_SUMMARY_HEADINGS = 10;
const MAX_SUMMARY_ACTIONS = 20;
const MAX_CALENDAR_SUMMARY_ACTIONS = 32;
const MAX_FIND_MATCHES = 5;
const WINDOW_ID_NONE = -1;
const TEXT_INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "input"]);

export function extractDomain(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host) {
      return parsed.host;
    }
    if (parsed.protocol) {
      const hostOrPath = parsed.host || parsed.pathname.split("/")[0] || "";
      return `${parsed.protocol}//${hostOrPath}`;
    }
  } catch {
    // Fall through to manual strip
  }
  return String(url).split("?", 1)[0].split("#", 1)[0];
}

const NOOP_SKILL_REGISTRY = {
  formatCompactHints() {
    return [];
  },
};

export class GraphManager {
  constructor({ profileId = "serverless", skillRegistry = null } = {}) {
    this.graph = createEnvironmentGraph(profileId);
    this.skillRegistry = skillRegistry || NOOP_SKILL_REGISTRY;
  }

  applyBrowserSnapshot(snapshot) {
    if (snapshot.profile_id) {
      this.graph.profile_id = snapshot.profile_id;
    }
    this.graph.windows = snapshot.windows || {};
    this.graph.active_window_id = snapshot.active_window_id ?? null;
    this.graph.active_tab_id = snapshot.active_tab_id ?? null;

    const liveTabIds = new Set();
    for (const win of Object.values(this.graph.windows)) {
      for (const tid of Object.keys(win.tabs || {})) {
        liveTabIds.add(Number(tid));
      }
    }
    for (const tidStr of Object.keys(this.graph.pages)) {
      const tid = Number(tidStr);
      if (!liveTabIds.has(tid)) {
        delete this.graph.pages[tid];
      }
    }
  }

  upsertTab(tab) {
    let win = this.graph.windows[tab.window_id];
    if (!win) {
      win = { window_id: tab.window_id, focused: false, tabs: {} };
      this.graph.windows[tab.window_id] = win;
    }
    if (tab.active) {
      for (const existing of Object.values(win.tabs)) {
        existing.active = false;
      }
      if (this.graph.active_window_id === tab.window_id) {
        this.graph.active_tab_id = tab.tab_id;
      }
    }
    win.tabs[tab.tab_id] = tab;
  }

  removeTab(tabId, windowId = null) {
    let removed = false;
    const targets =
      windowId !== null && this.graph.windows[windowId]
        ? [this.graph.windows[windowId]]
        : Object.values(this.graph.windows);

    for (const win of targets) {
      if (win.tabs && tabId in win.tabs) {
        delete win.tabs[tabId];
        removed = true;
      }
    }

    delete this.graph.pages[tabId];

    if (this.graph.active_tab_id === tabId) {
      this._recomputeActiveTab();
    }
    return removed;
  }

  setActiveTab(tabId, windowId) {
    const win = this.graph.windows[windowId];
    if (!win) return false;

    const found = Boolean(win.tabs && tabId in win.tabs);
    for (const [tidStr, tab] of Object.entries(win.tabs || {})) {
      tab.active = Number(tidStr) === tabId;
    }

    if (this.graph.active_window_id === null || this.graph.active_window_id === windowId) {
      this.graph.active_window_id = windowId;
      this.graph.active_tab_id = tabId;
    }
    return found;
  }

  setFocusedWindow(windowId) {
    if (windowId === WINDOW_ID_NONE || !this.graph.windows[windowId]) {
      return false;
    }
    for (const [widStr, win] of Object.entries(this.graph.windows)) {
      win.focused = Number(widStr) === windowId;
    }
    this.graph.active_window_id = windowId;
    this._recomputeActiveTab();
    return true;
  }

  removeWindow(windowId) {
    const win = this.graph.windows[windowId];
    if (!win) return false;
    delete this.graph.windows[windowId];

    for (const tidStr of Object.keys(win.tabs || {})) {
      delete this.graph.pages[Number(tidStr)];
    }

    if (this.graph.active_window_id === windowId) {
      const remaining = Object.values(this.graph.windows);
      const focused = remaining.find((w) => w.focused) || remaining[0] || null;
      this.graph.active_window_id = focused ? focused.window_id : null;
      this._recomputeActiveTab();
    }
    return true;
  }

  _recomputeActiveTab() {
    if (this.graph.active_window_id !== null) {
      const activeWin = this.graph.windows[this.graph.active_window_id];
      if (activeWin && activeWin.tabs) {
        const activeTab = Object.values(activeWin.tabs).find((t) => t.active);
        this.graph.active_tab_id = activeTab ? activeTab.tab_id : null;
        return;
      }
    }
    this.graph.active_tab_id = null;
  }

  applyPageSnapshot(tabId, snapshot) {
    const existing = this.graph.pages[tabId];
    if (existing) {
      const sameDoc =
        !snapshot.doc_id || !existing.doc_id || snapshot.doc_id === existing.doc_id;
      if (sameDoc && snapshot.nav_gen < existing.nav_gen) {
        console.warn(
          `[HandsFree:Graph] Rejected stale page_snapshot for tab=${tabId} (incoming=${snapshot.nav_gen} < current=${existing.nav_gen})`
        );
        return false;
      }
    }

    const elements = {};
    for (const [uid, node] of Object.entries(snapshot.elements || {})) {
      elements[uid] = { ...node, tab_id: tabId };
    }

    this.graph.pages[tabId] = {
      tab_id: tabId,
      url: snapshot.url,
      title: snapshot.title,
      doc_id: snapshot.doc_id,
      nav_gen: snapshot.nav_gen,
      headings: (snapshot.headings || []).slice(0, MAX_HEADINGS),
      focused_element: snapshot.focused_element || null,
      canvas_heavy: Boolean(snapshot.canvas_heavy),
      text_excerpt: String(snapshot.text_excerpt || "").slice(0, MAX_TEXT_EXCERPT),
      tables: (snapshot.tables || []).slice(0, MAX_TABLES),
      elements,
      last_updated_ms: snapshot.last_updated_ms,
    };
    return true;
  }

  applyPageDiff(tabId, diff) {
    const existing = this.graph.pages[tabId];
    if (!existing) {
      console.warn(`[HandsFree:Graph] Rejected page_diff for tab=${tabId}: no baseline PageState`);
      return false;
    }
    if (diff.doc_id && existing.doc_id && diff.doc_id !== existing.doc_id) {
      console.warn(
        `[HandsFree:Graph] Rejected page_diff for tab=${tabId} (doc_id mismatch)`
      );
      return false;
    }
    if (diff.nav_gen !== existing.nav_gen) {
      console.warn(
        `[HandsFree:Graph] Rejected page_diff for tab=${tabId} (nav_gen ${diff.nav_gen} != ${existing.nav_gen})`
      );
      return false;
    }

    for (const uid of diff.removed || []) {
      delete existing.elements[uid];
    }
    for (const node of diff.added || []) {
      existing.elements[node.uid] = { ...node, tab_id: tabId };
    }
    for (const node of diff.updated || []) {
      existing.elements[node.uid] = { ...node, tab_id: tabId };
    }

    existing.url = diff.url;
    existing.title = diff.title;
    existing.last_updated_ms = diff.last_updated_ms;
    if (Array.isArray(diff.headings)) {
      existing.headings = diff.headings.slice(0, MAX_HEADINGS);
    }
    return true;
  }

  validateElement(tabId, uid, expectedNavGen = null) {
    const page = this.graph.pages[tabId];
    if (!page) {
      return [false, "ERR_TAB_NOT_FOUND"];
    }
    if (expectedNavGen !== null && page.nav_gen !== expectedNavGen) {
      return [false, "ERR_STALE_ELEMENT"];
    }
    const element = page.elements[uid];
    if (!element || element.nav_gen !== page.nav_gen) {
      return [false, "ERR_STALE_ELEMENT"];
    }
    return [true, null];
  }

  // ------------------------------------------------------------------
  // Token-Compressed Read Helpers
  // ------------------------------------------------------------------

  getTabCount() {
    let total = 0;
    const windows = Object.values(this.graph.windows);
    for (const win of windows) {
      total += Object.keys(win.tabs || {}).length;
    }
    return { count: total, windows: windows.length };
  }

  getAllTabs() {
    const result = [];
    for (const win of Object.values(this.graph.windows)) {
      const sortedTabs = Object.values(win.tabs || {}).sort((a, b) => a.index - b.index);
      for (const tab of sortedTabs) {
        result.push({
          tab_id: tab.tab_id,
          window_id: tab.window_id,
          title: tab.title,
          domain: extractDomain(tab.url),
          active: tab.active,
        });
        if (result.length >= MAX_TABS_SUMMARY) {
          return result;
        }
      }
    }
    return result;
  }

  getActiveTab() {
    if (this.graph.active_window_id === null || this.graph.active_tab_id === null) {
      return null;
    }
    const win = this.graph.windows[this.graph.active_window_id];
    if (!win || !win.tabs) return null;
    const tab = win.tabs[this.graph.active_tab_id];
    if (!tab) return null;
    return {
      tab_id: tab.tab_id,
      window_id: tab.window_id,
      title: tab.title,
      domain: extractDomain(tab.url),
      active: tab.active,
      status: tab.status,
      restricted: tab.restricted,
    };
  }

  getPageSummary(tabId = null) {
    const targetTabId = tabId !== null ? tabId : this.graph.active_tab_id;
    if (targetTabId === null) return null;
    const page = this.graph.pages[targetTabId];
    if (!page) return null;

    const allElements = Object.values(page.elements || {});
    const hasCalendarPopover = allElements.some(
      (el) => el.visible && (el.popover_role === "calendar_day" || el.popover_role === "popover_action")
    );
    const actionCap = hasCalendarPopover ? MAX_CALENDAR_SUMMARY_ACTIONS : MAX_SUMMARY_ACTIONS;
    const rankPriority = (el) => {
      if (el.in_dropdown) return 100;
      if (el.popover_role === "popover_action") return 90;
      if (el.in_overlay && el.popover_role !== "calendar_day") return 80;
      if (el.popover_role === "calendar_day") {
        if (el.selected) return 75;
        if (el.price_tier === "cheap") return 70;
        return 60;
      }
      return 0;
    };
    const topActions = allElements
      .filter((el) => el.visible && el.enabled)
      .sort((a, b) => rankPriority(b) - rankPriority(a))
      .slice(0, actionCap)
      .map((el) => {
        let label = el.name;
        if (el.in_dropdown) {
          label = `[DROPDOWN] ${el.name || "Option"}`;
        } else if (el.popover_role === "popover_action") {
          label = `[POPOVER ACTION] ${el.name || "Action"}`;
        } else if (el.popover_role === "calendar_day") {
          label = `[DATE] ${el.name}`;
          if (el.price_tier === "cheap") label += " [CHEAP/GREEN]";
          else if (el.price_tier === "mid") label += " [MID/ORANGE]";
          else if (el.price_tier === "high") label += " [HIGH/RED]";
        } else if (el.in_overlay) {
          label = `[OVERLAY] ${el.name || "Control"}`;
        }
        if (!el.sensitive && el.value) {
          label = `${label} [value="${String(el.value).slice(0, 40)}"]`;
        }
        if (el.selected) {
          label = `${label} [SELECTED]`;
        }
        return {
          uid: el.uid,
          role: el.role,
          name: label,
          value: !el.sensitive && el.value ? String(el.value).slice(0, 60) : undefined,
          selected: el.selected || undefined,
          popover_role: el.popover_role || undefined,
          price_tier: el.price_tier || undefined,
          sensitive: el.sensitive,
          in_overlay: Boolean(el.in_overlay),
          in_dropdown: Boolean(el.in_dropdown),
        };
      });

    const contentItems = this.listPageItems({
      kind: "all",
      limit: MAX_SUMMARY_ACTIONS,
      tabId: targetTabId,
    });

    const searchAndInputs = allElements
      .filter(
        (el) =>
          el.visible &&
          el.enabled &&
          (TEXT_INPUT_ROLES.has(el.role.toLowerCase()) ||
            el.input_type === "search" ||
            el.tag === "input" ||
            el.tag === "textarea" ||
            el.name.toLowerCase().includes("search"))
      )
      .slice(0, 8)
      .map((el) => ({
        uid: el.uid,
        role: el.role,
        name: el.name,
        placeholder: el.placeholder,
        input_type: el.input_type,
        in_main: el.in_main,
      }));

    let tabUrl = page.url;
    if (!tabUrl) {
      for (const win of Object.values(this.graph.windows)) {
        if (win.tabs && targetTabId in win.tabs) {
          tabUrl = win.tabs[targetTabId].url;
          break;
        }
      }
    }

    const siteSkills =
      typeof this.skillRegistry?.formatCompactHints === "function"
        ? this.skillRegistry.formatCompactHints(tabUrl)
        : [];

    const focusedEl = page.focused_element ? { ...page.focused_element } : null;
    const focusedField =
      focusedEl &&
      (TEXT_INPUT_ROLES.has(String(focusedEl.role || "").toLowerCase()) ||
        ["input", "select", "textarea"].includes(String(focusedEl.tag || "").toLowerCase()))
        ? `${focusedEl.name || focusedEl.tag}="${String(focusedEl.value || "").slice(0, 40)}"`
        : null;

    return {
      tab_id: page.tab_id,
      url: page.url,
      title: page.title,
      domain: extractDomain(page.url),
      nav_gen: page.nav_gen,
      canvas_heavy: page.canvas_heavy,
      focused_element: focusedEl,
      focused_field: focusedField,
      has_calendar_popover: hasCalendarPopover,
      headings: page.headings.slice(0, MAX_SUMMARY_HEADINGS),
      search_and_inputs: searchAndInputs,
      top_actions: topActions,
      content_items: contentItems,
      tables_count: page.tables.length,
      text_excerpt: page.text_excerpt.slice(0, 400),
      site_skills: siteSkills,
    };
  }

  readPageContent({ maxChars = 4000, includeTables = true, tabId = null } = {}) {
    const targetTabId = tabId !== null ? tabId : this.graph.active_tab_id;
    if (targetTabId === null) return null;
    const page = this.graph.pages[targetTabId];
    if (!page) return null;

    const capped = Math.max(100, Math.min(Number(maxChars) || 4000, 8000));
    const result = {
      tab_id: page.tab_id,
      url: page.url,
      title: page.title,
      text_excerpt: page.text_excerpt.slice(0, capped),
    };
    if (includeTables) {
      result.tables = page.tables.map((t) => ({ ...t }));
    }
    return result;
  }

  listPageItems({ kind = "all", limit = MAX_SUMMARY_ACTIONS, tabId = null } = {}) {
    const targetTabId = tabId !== null ? tabId : this.graph.active_tab_id;
    if (targetTabId === null) return [];
    const page = this.graph.pages[targetTabId];
    if (!page) return [];

    const kindNorm = String(kind || "all").trim().toLowerCase();
    const cappedLimit = Math.max(1, Math.min(Number(limit) || MAX_SUMMARY_ACTIONS, 50));
    const items = [];

    for (const el of Object.values(page.elements || {})) {
      if (!el.visible || !el.enabled) continue;
      const elRole = el.role.toLowerCase();

      if (kindNorm === "inputs") {
        if (!TEXT_INPUT_ROLES.has(elRole) && el.tag !== "input" && el.tag !== "textarea") {
          continue;
        }
      } else {
        if (!el.in_main) continue;
        if (!el.name) continue;
        if (kindNorm === "links" && elRole !== "link" && el.tag !== "a") continue;
        if (kindNorm === "videos") {
          const hrefVal = String(el.href || "").toLowerCase();
          const isVideoLink = hrefVal.includes("/watch") || hrefVal.includes("/shorts");
          if (!isVideoLink && elRole !== "link") continue;
        }
      }

      items.push({
        index: items.length + 1,
        uid: el.uid,
        title: el.name || el.placeholder || "",
        role: el.role,
        href: el.href,
      });
      if (items.length >= cappedLimit) break;
    }

    return items;
  }

  findElements(query, { role = null, tabId = null } = {}) {
    const targetTabId = tabId !== null ? tabId : this.graph.active_tab_id;
    if (targetTabId === null) return [];
    const page = this.graph.pages[targetTabId];
    if (!page) return [];

    const needle = String(query || "").trim().toLowerCase();
    const tokens = needle
      ? needle.split(/[\s,._\-:/]+/).filter((t) => t.length >= 2)
      : [];
    const roleFilter = role ? String(role).trim().toLowerCase() : null;
    const isSearchIntent = ["search box", "search bar", "search input", "search"].some((kw) =>
      needle.includes(kw)
    );
    const isInputIntent =
      isSearchIntent ||
      ["input", "textbox", "text box", "type here"].some((kw) => needle.includes(kw));

    const runSearch = (activeRoleFilter) => {
      const scored = [];
      for (const el of Object.values(page.elements || {})) {
        const elRole = el.role.toLowerCase();
        if (activeRoleFilter) {
          if (TEXT_INPUT_ROLES.has(activeRoleFilter)) {
            if (!TEXT_INPUT_ROLES.has(elRole)) continue;
          } else if (elRole !== activeRoleFilter) {
            continue;
          }
        }

        const nameLower = el.name.toLowerCase();
        const placeholderLower = String(el.placeholder || "").toLowerCase();
        const hrefLower = String(el.href || "").toLowerCase();
        const typeLower = String(el.input_type || "").toLowerCase();
        const haystack = `${nameLower} ${placeholderLower} ${hrefLower} ${el.tag.toLowerCase()} ${elRole} ${typeLower}`;

        let score = 0;
        if (!needle) {
          score = 1;
        } else if (nameLower === needle) {
          score = 100;
        } else if (nameLower.startsWith(needle)) {
          score = 80;
        } else if (nameLower.includes(needle)) {
          score = 60;
        } else if (placeholderLower.includes(needle)) {
          score = 45;
        } else if (tokens.length > 0 && tokens.some((tok) => haystack.includes(tok))) {
          const matched = tokens.filter((tok) => haystack.includes(tok)).length;
          score = Math.floor((matched / tokens.length) * 50);
        } else if (
          isSearchIntent &&
          (typeLower === "search" ||
            elRole === "searchbox" ||
            (TEXT_INPUT_ROLES.has(elRole) && haystack.includes("search")))
        ) {
          score = 52;
        } else if (
          isInputIntent &&
          (TEXT_INPUT_ROLES.has(elRole) || el.tag === "input" || el.tag === "textarea")
        ) {
          score = 42;
        } else {
          continue;
        }

        if (el.visible && el.enabled) score += 10;
        if (el.in_main) score += 5;

        scored.push([
          score,
          {
            uid: el.uid,
            role: el.role,
            name: el.name,
            enabled: el.enabled,
            sensitive: el.sensitive,
          },
        ]);
      }

      scored.sort((a, b) => b[0] - a[0]);
      return scored.slice(0, MAX_FIND_MATCHES).map((item) => item[1]);
    };

    let matches = runSearch(roleFilter);
    if (matches.length === 0 && roleFilter && needle) {
      matches = runSearch(null);
    }
    return matches;
  }
}
