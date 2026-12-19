/**
 * SkyDiveLite — Phase 3 DOM Walker (dom_walker.js)
 *
 * Isolated-world DOM extractor that stamps interactive elements with
 * monotonic page-scoped IDs (data-skydive-id="sd_<nav_gen>_<seq>"),
 * computes sanitized accessible names, detects visibility/enabled state,
 * and redacts sensitive fields before data leaves the page.
 */

(() => {
  "use strict";

  const INTERACTIVE_SELECTOR = [
    "button",
    "a[href]",
    'input:not([type="hidden"])',
    "textarea",
    "select",
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[role="combobox"]',
    '[role="checkbox"]',
    '[role="tab"]',
    '[contenteditable="true"]',
    '[contenteditable=""]',
    '[contenteditable="plaintext-only"]',
  ].join(", ");

  const SENSITIVE_FIELD_REGEX = /otp|cvv|cvc|ssn|pin|secret|token/i;
  const MAX_NAME_LEN = 120;
  const MAX_HEADINGS = 15;

  const docId =
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  let navGen = 1;
  let seq = 0;
  const elementRegistry = new Map();

  function getShadowRoot(el) {
    try {
      return chrome.dom?.openOrClosedShadowRoot?.(el) || el.shadowRoot || null;
    } catch {
      return el.shadowRoot || null;
    }
  }

  function querySelectorAllDeep(root, selector, results = [], seen = new Set()) {
    if (!root || !root.querySelectorAll) {
      return results;
    }
    try {
      for (const match of root.querySelectorAll(selector)) {
        if (match.closest?.('[data-skydive-ignore="true"]')) {
          continue;
        }
        if (!seen.has(match)) {
          seen.add(match);
          results.push(match);
        }
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.getAttribute?.("data-skydive-ignore") === "true" || el.closest?.('[data-skydive-ignore="true"]')) {
          continue;
        }
        const sr = getShadowRoot(el);
        if (sr) {
          querySelectorAllDeep(sr, selector, results, seen);
        }
        if (el.tagName === "IFRAME") {
          try {
            if (el.contentDocument) {
              querySelectorAllDeep(el.contentDocument, selector, results, seen);
            }
          } catch {
            // Cross-origin iframe; ignore safely.
          }
        }
      }
    } catch {
      // Ignore invalid selector or detached root errors.
    }
    return results;
  }

  function getDeepActiveElement() {
    let active = document.activeElement;
    while (active) {
      const sr = getShadowRoot(active);
      if (sr && sr.activeElement) {
        active = sr.activeElement;
        continue;
      }
      if (active.tagName === "IFRAME") {
        try {
          if (active.contentDocument?.activeElement) {
            active = active.contentDocument.activeElement;
            continue;
          }
        } catch {
          break;
        }
      }
      break;
    }
    return active || null;
  }

  /**
   * Strip control characters, collapse whitespace, and cap length.
   * @param {string | null | undefined} raw
   * @param {number} maxLen
   * @returns {string}
   */
  function sanitizeText(raw, maxLen = MAX_NAME_LEN) {
    if (!raw) {
      return "";
    }
    return String(raw)
      .replace(/[\u0000-\u001F\u007F]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen);
  }

  /**
   * Determine if an element represents a sensitive credential/secret field.
   * NEVER reads .value from sensitive fields.
   * @param {Element} el
   * @returns {boolean}
   */
  function isSensitiveElement(el) {
    const tag = el.tagName.toLowerCase();
    const inputType = (el.getAttribute("type") || "").toLowerCase();
    if (tag === "input" && inputType === "password") {
      return true;
    }

    const autocomplete = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (autocomplete.startsWith("cc-")) {
      return true;
    }

    const attrsToCheck = [
      el.getAttribute("name"),
      el.getAttribute("id"),
      el.getAttribute("aria-label"),
      el.getAttribute("placeholder"),
      autocomplete,
    ];

    return attrsToCheck.some((val) => val && SENSITIVE_FIELD_REGEX.test(val));
  }

  /**
   * Check whether an element is visible in the rendered viewport/layout.
   * @param {Element} el
   * @returns {boolean}
   */
  function isVisible(el) {
    if (!el.isConnected || el.hasAttribute("hidden")) {
      return false;
    }
    if (el.closest('[hidden], [aria-hidden="true"]')) {
      return false;
    }
    if (
      typeof el.checkVisibility === "function" &&
      !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    ) {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function normalizeHref(rawHref) {
    if (!rawHref) {
      return null;
    }
    try {
      const parsed = new URL(rawHref, window.location.href);
      const path = parsed.pathname.replace(/\/+$/, "") || "/";
      return `${parsed.origin}${path}${parsed.search}`.slice(0, 160);
    } catch {
      return String(rawHref).slice(0, 160);
    }
  }

  /**
   * Check whether an element is enabled and interactable.
   * @param {Element} el
   * @returns {boolean}
   */
  function isEnabled(el) {
    if ("disabled" in el && Boolean(el.disabled)) {
      return false;
    }
    return el.getAttribute("aria-disabled") !== "true";
  }

  /**
   * Resolve accessible name in strict priority order:
   * aria-label -> aria-labelledby -> <label> -> innerText -> placeholder -> title -> button value.
   * @param {Element} el
   * @returns {string}
   */
  function computeAccessibleName(el) {
    const rootNode = typeof el.getRootNode === "function" ? el.getRootNode() : document;

    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel && sanitizeText(ariaLabel)) {
      return sanitizeText(ariaLabel);
    }

    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => {
          const localEl = rootNode?.getElementById?.(id) || document.getElementById(id);
          return localEl?.textContent || "";
        })
        .join(" ");
      if (sanitizeText(text)) {
        return sanitizeText(text);
      }
    }

    if ("labels" in el && el.labels && el.labels.length > 0) {
      const labelText = Array.from(el.labels)
        .map((lbl) => lbl.textContent || "")
        .join(" ");
      if (sanitizeText(labelText)) {
        return sanitizeText(labelText);
      }
    } else if (el.id && rootNode?.querySelector) {
      try {
        const lbl = rootNode.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl && sanitizeText(lbl.textContent)) {
          return sanitizeText(lbl.textContent);
        }
      } catch {
        // Ignore CSS.escape edge cases
      }
    }

    const tag = el.tagName.toLowerCase();
    if (tag !== "input" && tag !== "textarea" && tag !== "select") {
      const inner = el.innerText || el.textContent;
      if (sanitizeText(inner)) {
        return sanitizeText(inner);
      }
      const svgTitle = el.querySelector?.("svg title")?.textContent;
      if (svgTitle && sanitizeText(svgTitle)) {
        return sanitizeText(svgTitle);
      }
      const childAria = el.querySelector?.("[aria-label]")?.getAttribute("aria-label");
      if (childAria && sanitizeText(childAria)) {
        return sanitizeText(childAria);
      }
      const imgAlt = el.querySelector?.("img[alt]")?.getAttribute("alt");
      if (imgAlt && sanitizeText(imgAlt)) {
        return sanitizeText(imgAlt);
      }
    }

    const placeholder = el.getAttribute("placeholder");
    if (placeholder && sanitizeText(placeholder)) {
      return sanitizeText(placeholder);
    }

    const title = el.getAttribute("title");
    if (title && sanitizeText(title)) {
      return sanitizeText(title);
    }

    if (tag === "input") {
      const inputType = (el.getAttribute("type") || "").toLowerCase();
      if (inputType === "button" || inputType === "submit" || inputType === "reset") {
        const btnVal = el.getAttribute("value");
        if (btnVal && sanitizeText(btnVal)) {
          return sanitizeText(btnVal);
        }
      }
    }

    // Fallback hints for icon-only search buttons or unlabeled search inputs
    const isSubmitOrButton =
      tag === "button" ||
      el.getAttribute("role") === "button" ||
      (tag === "input" && (el.getAttribute("type") || "").toLowerCase() === "submit");
    if (
      isSubmitOrButton &&
      (el.closest('[role="search"]') ||
        el.closest("form")?.querySelector('input[type="search"], [role="searchbox"]'))
    ) {
      return "Search";
    }

    const hintAttrs = [
      el.getAttribute("data-testid"),
      el.getAttribute("name"),
      el.getAttribute("id"),
      el.getAttribute("class"),
      el.querySelector?.("svg, i, span")?.getAttribute?.("class"),
    ];
    for (const hint of hintAttrs) {
      if (hint && /search/i.test(hint)) {
        return "Search";
      }
    }
    const cleanAttr = el.getAttribute("name") || el.getAttribute("id");
    if (cleanAttr && sanitizeText(cleanAttr.replace(/[_-]+/g, " "))) {
      return sanitizeText(cleanAttr.replace(/[_-]+/g, " "));
    }

    return "";
  }

  /**
   * Determine semantic role for an element.
   * @param {Element} el
   * @returns {string}
   */
  function resolveRole(el) {
    const explicitRole = el.getAttribute("role");
    if (explicitRole) {
      return explicitRole.toLowerCase();
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "a") {
      return "link";
    }
    if (tag === "button") {
      return "button";
    }
    if (tag === "textarea") {
      return "textbox";
    }
    if (tag === "select") {
      return "combobox";
    }
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "submit" || type === "reset" || type === "button") {
        return "button";
      }
      if (type === "checkbox") {
        return "checkbox";
      }
      if (type === "radio") {
        return "radio";
      }
      return "textbox";
    }
    if (el.isContentEditable) {
      return "textbox";
    }
    return tag;
  }

  /**
   * Get or assign a monotonic page-scoped data-skydive-id for the current navGen.
   * @param {Element} el
   * @returns {string}
   */
  function getOrAssignUid(el) {
    const existing = el.getAttribute("data-skydive-id");
    const prefix = `sd_${navGen}_`;
    if (existing && existing.startsWith(prefix)) {
      elementRegistry.set(existing, el);
      return existing;
    }

    seq += 1;
    const uid = `${prefix}${seq}`;
    el.setAttribute("data-skydive-id", uid);
    elementRegistry.set(uid, el);
    return uid;
  }

  /**
   * Remove disconnected elements from the live element registry.
   * @returns {string[]} Pruned UIDs
   */
  function pruneDisconnected() {
    const pruned = [];
    for (const [uid, el] of elementRegistry.entries()) {
      if (!el.isConnected) {
        elementRegistry.delete(uid);
        pruned.push(uid);
      }
    }
    return pruned;
  }

  /**
   * Extract visible h1-h3 headings, capped at MAX_HEADINGS.
   * @returns {string[]}
   */
  function extractHeadings() {
    const headings = [];
    const nodes = document.querySelectorAll("h1, h2, h3");
    for (const node of nodes) {
      if (headings.length >= MAX_HEADINGS) {
        break;
      }
      if (!isVisible(node)) {
        continue;
      }
      const text = sanitizeText(node.innerText || node.textContent);
      if (text) {
        headings.push(text);
      }
    }
    return headings;
  }

  function extractFocusedElement() {
    const active = getDeepActiveElement();
    if (!active || active === document.body || active === document.documentElement) {
      return null;
    }
    const tag = active.tagName?.toLowerCase() || "";
    const sensitive = isSensitiveElement(active);
    let value = null;
    if (sensitive) {
      value = "[REDACTED]";
    } else if (tag === "input" || tag === "textarea" || tag === "select") {
      value = sanitizeText(active.value || "", 120);
    } else if (active.isContentEditable) {
      value = sanitizeText(active.textContent || "", 120);
    }
    const uid =
      active.getAttribute?.("data-skydive-id") ||
      getOrAssignUid(active);
    return {
      uid,
      tag,
      role: resolveRole(active),
      name: computeAccessibleName(active),
      value,
    };
  }

  function detectCanvasHeavy() {
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const viewportArea = vw * vh;
    const canvases = querySelectorAllDeep(document, "canvas");
    let totalCanvasArea = 0;

    for (const c of canvases) {
      if (!isVisible(c)) {
        continue;
      }
      const r = c.getBoundingClientRect();
      const area = r.width * r.height;
      if (area / viewportArea >= 0.3) {
        return true;
      }
      totalCanvasArea += area;
    }
    return totalCanvasArea / viewportArea >= 0.3;
  }

  function extractTextExcerpt(maxChars = 4000) {
    const root =
      document.querySelector("main, [role='main'], article") || document.body;
    if (!root) {
      return "";
    }
    const clone = root.cloneNode(true);
    if (clone.querySelectorAll) {
      for (const el of clone.querySelectorAll(
        "header, nav, footer, aside, script, style, noscript, [aria-hidden='true']"
      )) {
        el.remove();
      }
    }
    const raw = clone.innerText || clone.textContent || "";
    return sanitizeText(raw, maxChars);
  }

  function extractTables(maxTables = 3, maxRows = 5) {
    const tables = querySelectorAllDeep(document, "table");
    const summaries = [];
    for (const tbl of tables) {
      if (summaries.length >= maxTables) {
        break;
      }
      if (!isVisible(tbl)) {
        continue;
      }
      const allRows = Array.from(tbl.querySelectorAll("tr"));
      if (allRows.length === 0) {
        continue;
      }

      const headerRow = tbl.querySelector("thead tr") || allRows[0];
      const headers = Array.from(headerRow.querySelectorAll("th, td"))
        .map((c) => sanitizeText(c.innerText || c.textContent, 80))
        .slice(0, 12);

      const dataRows = [];
      const startIdx = headerRow === allRows[0] ? 1 : 0;
      for (let i = startIdx; i < allRows.length && dataRows.length < maxRows; i += 1) {
        const cells = Array.from(allRows[i].querySelectorAll("th, td"))
          .map((c) => sanitizeText(c.innerText || c.textContent, 80))
          .slice(0, 12);
        if (cells.some(Boolean)) {
          dataRows.push(cells);
        }
      }

      const totalCols = Math.max(
        headers.length,
        ...dataRows.map((r) => r.length),
        0
      );
      summaries.push({
        headers,
        rows: dataRows,
        total_rows: allRows.length,
        total_cols: totalCols,
      });
    }
    return summaries;
  }

  /**
   * Build a full PageState snapshot from the current DOM.
   */
  function extractPageState() {
    pruneDisconnected();
    const now = Date.now();
    const matched = querySelectorAllDeep(document, INTERACTIVE_SELECTOR);

    // Collect visible elements, deduplicating repeated <a> links with identical normalized href.
    const candidates = [];
    const bestLinkByHref = new Map();

    for (const el of matched) {
      if (el.closest?.('[data-skydive-ignore="true"]') || !isVisible(el)) {
        continue;
      }

      const tag = el.tagName.toLowerCase();
      const name = computeAccessibleName(el);
      const rect = el.getBoundingClientRect();
      const href = tag === "a" ? normalizeHref(el.getAttribute("href")) : null;

      if (tag === "a" && href) {
        const score =
          (el.id === "video-title" ? 1000 : 0) +
          (name ? name.length : 0);
        const existing = bestLinkByHref.get(href);
        if (existing) {
          if (score > existing.score) {
            existing.el = el;
            existing.name = name;
            existing.rect = rect;
            existing.score = score;
          }
          continue;
        }
        const entry = { el, tag, name, rect, href, score };
        bestLinkByHref.set(href, entry);
        candidates.push(entry);
      } else {
        candidates.push({ el, tag, name, rect, href: null, score: 0 });
      }
    }

    // Order visually top-to-bottom, then left-to-right.
    candidates.sort((a, b) => {
      const dy = Math.round(a.rect.top) - Math.round(b.rect.top);
      if (Math.abs(dy) > 8) {
        return dy;
      }
      return Math.round(a.rect.left) - Math.round(b.rect.left);
    });

    const elements = {};
    for (const item of candidates) {
      const { el, tag, name, rect, href } = item;
      const uid = getOrAssignUid(el);
      const sensitive = isSensitiveElement(el);
      const inputType =
        tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : null;
      const rawPlaceholder = el.getAttribute("placeholder");
      const inMain = !el.closest('header, nav, [role="navigation"], [role="banner"]');

      elements[uid] = {
        uid,
        nav_gen: navGen,
        tag,
        role: resolveRole(el),
        name,
        input_type: inputType,
        placeholder: rawPlaceholder ? sanitizeText(rawPlaceholder) : null,
        href,
        in_main: inMain,
        visible: true,
        enabled: isEnabled(el),
        sensitive,
        redacted_value: sensitive ? "[REDACTED]" : undefined,
        bounds: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        last_updated_ms: now,
      };
    }

    return {
      url: window.location.href,
      title: sanitizeText(document.title),
      doc_id: docId,
      nav_gen: navGen,
      headings: extractHeadings(),
      focused_element: extractFocusedElement(),
      canvas_heavy: detectCanvasHeavy(),
      text_excerpt: extractTextExcerpt(),
      tables: extractTables(),
      elements,
      last_updated_ms: now,
    };
  }

  /**
   * Compute a compact incremental diff between two PageState snapshots.
   * @param {object} prevState
   * @param {object} nextState
   */
  function computeDiff(prevState, nextState) {
    const added = [];
    const updated = [];
    const removed = [];

    const prevElements = prevState?.elements || {};
    const nextElements = nextState.elements || {};

    for (const [uid, nextEl] of Object.entries(nextElements)) {
      const prevEl = prevElements[uid];
      if (!prevEl) {
        added.push(nextEl);
      } else if (
        prevEl.name !== nextEl.name ||
        prevEl.visible !== nextEl.visible ||
        prevEl.enabled !== nextEl.enabled ||
        prevEl.role !== nextEl.role ||
        prevEl.sensitive !== nextEl.sensitive ||
        prevEl.bounds?.width !== nextEl.bounds?.width ||
        prevEl.bounds?.height !== nextEl.bounds?.height
      ) {
        updated.push(nextEl);
      }
    }

    for (const uid of Object.keys(prevElements)) {
      if (!nextElements[uid]) {
        removed.push(uid);
      }
    }

    const headingsChanged =
      JSON.stringify(prevState?.headings || []) !== JSON.stringify(nextState.headings);
    const metaChanged =
      prevState?.title !== nextState.title || prevState?.url !== nextState.url;

    const hasChanges =
      added.length > 0 ||
      updated.length > 0 ||
      removed.length > 0 ||
      headingsChanged ||
      metaChanged;

    return {
      hasChanges,
      doc_id: docId,
      nav_gen: nextState.nav_gen,
      url: nextState.url,
      title: nextState.title,
      headings: headingsChanged ? nextState.headings : undefined,
      added,
      updated,
      removed,
      element_count: Object.keys(nextElements).length,
      heading_count: nextState.headings.length,
      last_updated_ms: nextState.last_updated_ms,
    };
  }

  /**
   * Increment nav_gen on SPA route changes and reset the live element registry.
   * @returns {number}
   */
  function advanceNavGen() {
    navGen += 1;
    seq = 0;
    elementRegistry.clear();
    return navGen;
  }

  globalThis.SkyDiveDomWalker = {
    extractPageState,
    computeDiff,
    advanceNavGen,
    getElementByUid: (uid) => elementRegistry.get(uid) || null,
    getOrAssignUid,
    getDeepActiveElement,
    computeAccessibleName,
    resolveRole,
    getNavGen: () => navGen,
    getDocId: () => docId,
  };
})();
