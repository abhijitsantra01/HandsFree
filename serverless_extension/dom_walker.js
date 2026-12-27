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
  function getVisibilityWithRect(el) {
    if (!el.isConnected || el.hasAttribute("hidden")) {
      return { visible: false, rect: null };
    }
    if (el.closest('[hidden], [aria-hidden="true"]')) {
      return { visible: false, rect: null };
    }
    if (
      typeof el.checkVisibility === "function" &&
      !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    ) {
      return { visible: false, rect: null };
    }
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity) === 0
    ) {
      return { visible: false, rect: null };
    }
    const rect = el.getBoundingClientRect();
    return { visible: rect.width > 0 && rect.height > 0, rect };
  }

  function isVisible(el) {
    return getVisibilityWithRect(el).visible;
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

  const REPEATED_FEED_LABEL_RE = /^(like|unlike|comment|comments|share|save|unsave|bookmark|mute|unmute|follow|following|audio is muted|toggle mute)$/i;

  function rectsIntersectViewport(rect, vw, vh) {
    const iw = Math.max(0, Math.min(vw, rect.right) - Math.max(0, rect.left));
    const ih = Math.max(0, Math.min(vh, rect.bottom) - Math.max(0, rect.top));
    return iw > 0 && ih > 0;
  }

  function rankAndDedupeFeedCandidates(candidates, vw, vh) {
    const inVpFeedLabels = new Set();
    for (const item of candidates) {
      if (!item.inViewport) continue;
      const role = item.role || "";
      if (item.tag === "button" || role === "button") {
        const key = String(item.name || "").trim().toLowerCase();
        if (key && REPEATED_FEED_LABEL_RE.test(key)) {
          inVpFeedLabels.add(key);
        }
      }
    }

    const filtered = candidates.filter((item) => {
      if (item.inViewport) return true;
      const role = item.role || "";
      if (item.tag === "button" || role === "button") {
        const key = String(item.name || "").trim().toLowerCase();
        if (key && inVpFeedLabels.has(key)) {
          return false;
        }
      }
      return true;
    });

    const centerY = vh / 2;
    filtered.sort((a, b) => {
      // In-viewport controls strictly ahead of offscreen preloaded cards
      if (a.inViewport !== b.inViewport) {
        return a.inViewport ? -1 : 1;
      }
      // Prioritize controls inside/closer to centered active card inside the viewport
      if (a.inViewport && a.activeCardDist !== b.activeCardDist) {
        if (Math.abs(a.activeCardDist - b.activeCardDist) > 120) {
          return a.activeCardDist - b.activeCardDist;
        }
      }
      const dy = Math.round(a.rect.top) - Math.round(b.rect.top);
      if (Math.abs(dy) > 8) {
        return dy;
      }
      return Math.round(a.rect.left) - Math.round(b.rect.left);
    });
    return filtered;
  }

  /**
   * Build a full PageState snapshot from the current DOM.
   */
  const OVERLAY_SEMANTIC_SELECTOR =
    'dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]';
  const OVERLAY_SAMPLE_POINTS = [
    [0.5, 0.5],
    [0.5, 0.25],
    [0.5, 0.86],
    [0.5, 0.1],
    [0.85, 0.18],
  ];
  const OVERLAY_CLOSE_ATTR_RE =
    /(close|dismiss|cancel|skip|reject|decline|no[-_\s]?thanks|not[-_\s]?now)/i;
  const OVERLAY_CLOSE_GLYPH_RE = /^(?:×|✕|✖|╳|x)$/i;

  function isHandsFreeOwnedNode(el) {
    if (!el) return false;
    if (el.id === "skydive-chromatic-host") return true;
    try {
      if (el.closest?.('#skydive-chromatic-host, [data-skydive-ignore="true"]')) {
        return true;
      }
      if (el.getAttribute?.("data-skydive-ignore") === "true") {
        return true;
      }
    } catch {}
    return false;
  }

  function classifyOverlayKind(rawText = "") {
    const text = String(rawText || "").toLowerCase();
    if (/\b(sign in|log in|login|create account|continue with google|one tap|register|sign up|forgot password)\b/i.test(text)) {
      return "login";
    }
    if (/\b(subscribe|subscription|paywall|membership|unlock article|free trial|upgrade to|premium)\b/i.test(text)) {
      return "paywall";
    }
    if (/\b(notifications?|push alerts?|enable alerts?|allow notifications?|stay updated)\b/i.test(text)) {
      return "notification";
    }
    if (/\b(cookie|cookies|consent|gdpr|privacy preference|privacy policy|we use cookies|manage preferences|tracking)\b/i.test(text)) {
      return "cookie";
    }
    return "modal";
  }

  function isCrossOriginIframe(el) {
    if (!el || String(el.tagName || "").toUpperCase() !== "IFRAME") return false;
    try {
      return !el.contentDocument;
    } catch {
      return true;
    }
  }

  function parseZIndex(style) {
    const z = Number.parseInt(style?.zIndex, 10);
    return Number.isFinite(z) ? z : 0;
  }

  function isOverlayContainerVisible(el) {
    if (!el || !el.isConnected || el.hasAttribute?.("hidden") || isHandsFreeOwnedNode(el)) {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 80 && rect.height >= 40;
  }

  function detectActiveOverlays() {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const found = new Map();
    const crossOriginIframes = [];

    const registerOverlay = (el, zIndex = 0, hitPriority = 0) => {
      if (!el || isHandsFreeOwnedNode(el)) return;
      if (el === document.body || el === document.documentElement) return;
      if (!isOverlayContainerVisible(el)) return;
      const existing = found.get(el);
      const rect = el.getBoundingClientRect();
      if (existing) {
        existing.zIndex = Math.max(existing.zIndex, zIndex);
        existing.hitPriority = Math.max(existing.hitPriority, hitPriority);
        return;
      }
      const text = sanitizeText(el.innerText || el.textContent || "", 600);
      const attrs = `${el.id || ""} ${el.className || ""} ${el.getAttribute?.("aria-label") || ""}`;
      found.set(el, {
        el,
        rect,
        zIndex,
        hitPriority,
        kind: classifyOverlayKind(`${attrs} ${text}`),
        isShadowHost: Boolean(getShadowRoot(el)),
      });
    };

    // 1. Semantic modal selectors
    try {
      for (const el of document.querySelectorAll(OVERLAY_SEMANTIC_SELECTOR)) {
        const style = window.getComputedStyle(el);
        registerOverlay(el, parseZIndex(style), 2);
      }
    } catch {}

    // 2. Targeted 5-point elementsFromPoint sampling (zero full-page layout thrashing)
    if (typeof document.elementsFromPoint === "function") {
      for (let i = 0; i < OVERLAY_SAMPLE_POINTS.length; i += 1) {
        const [rx, ry] = OVERLAY_SAMPLE_POINTS[i];
        const x = Math.round(vw * rx);
        const y = Math.round(vh * ry);
        let hits = [];
        try {
          hits = document.elementsFromPoint(x, y) || [];
        } catch {
          continue;
        }
        for (const hit of hits) {
          if (isHandsFreeOwnedNode(hit)) continue;
          if (isCrossOriginIframe(hit)) {
            const ir = hit.getBoundingClientRect();
            if (ir.width >= 100 && ir.height >= 40) {
              crossOriginIframes.push({
                el: hit,
                rect: { x: Math.round(ir.x), y: Math.round(ir.y), width: Math.round(ir.width), height: Math.round(ir.height) },
              });
            }
          }
          let node = hit;
          let depth = 0;
          while (node && node !== document.body && node !== document.documentElement && depth < 12) {
            if (isHandsFreeOwnedNode(node)) break;
            const style = window.getComputedStyle(node);
            const pos = style.position;
            const z = parseZIndex(style);
            const isSemantic =
              node.matches?.(OVERLAY_SEMANTIC_SELECTOR) ||
              node.id?.toLowerCase?.().includes("onetrust") ||
              node.id?.toLowerCase?.().includes("cookie");
            if (isSemantic || ((pos === "fixed" || pos === "sticky") && z >= 100)) {
              registerOverlay(node, z, 3);
              break;
            }
            if ((pos === "fixed" || pos === "sticky") && i <= 2 && z >= 10) {
              registerOverlay(node, z, 1);
            }
            node = node.parentElement;
            depth += 1;
          }
        }
      }
    }

    const overlays = Array.from(found.values()).sort((a, b) => {
      if (b.zIndex !== a.zIndex) return b.zIndex - a.zIndex;
      return b.hitPriority - a.hitPriority;
    });
    return { overlays, crossOriginIframes };
  }

  function isTopRightCloseIcon(el, overlayRect) {
    if (!el || !overlayRect || overlayRect.width <= 0 || overlayRect.height <= 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 14 || rect.width > 56 || rect.height < 14 || rect.height > 56) return false;
    const nearTop = Math.abs(rect.top - overlayRect.top) <= 48;
    const nearRight = Math.abs(overlayRect.right - rect.right) <= 48;
    return nearTop && nearRight;
  }

  function inferOverlayCloseLabel(el, overlayRect = null) {
    if (!el) return "";
    const aria = el.getAttribute?.("aria-label");
    if (aria && sanitizeText(aria)) return sanitizeText(aria);
    const title = el.getAttribute?.("title");
    if (title && sanitizeText(title)) return sanitizeText(title);
    const svgTitle = el.querySelector?.("svg title")?.textContent;
    if (svgTitle && sanitizeText(svgTitle)) return sanitizeText(svgTitle);
    const childAria = el.querySelector?.("[aria-label]")?.getAttribute("aria-label");
    if (childAria && sanitizeText(childAria)) return sanitizeText(childAria);

    const text = sanitizeText(el.innerText || el.textContent || "");
    if (text && OVERLAY_CLOSE_GLYPH_RE.test(text)) {
      return "Close popup (×)";
    }
    if (text) return text;

    const hintAttrs = [
      el.getAttribute?.("class"),
      el.getAttribute?.("id"),
      el.getAttribute?.("data-testid"),
    ];
    for (const h of hintAttrs) {
      if (h && OVERLAY_CLOSE_ATTR_RE.test(h)) {
        const m = String(h).match(OVERLAY_CLOSE_ATTR_RE);
        return sanitizeText(m ? m[0].replace(/[-_]+/g, " ") : "Close");
      }
    }

    if (isTopRightCloseIcon(el, overlayRect)) {
      return "Close popup (×)";
    }
    return "";
  }

  function queryOverlayInteractiveElements(overlayContainer, overlayRect = null) {
    const results = [];
    const seen = new Set();
    const walk = (root) => {
      if (!root || !root.querySelectorAll) return;
      for (const el of root.querySelectorAll("button, a, [role='button'], [role='link'], div, span")) {
        if (seen.has(el) || isHandsFreeOwnedNode(el)) continue;
        const tag = String(el.tagName || "").toLowerCase();
        const role = String(el.getAttribute?.("role") || "").toLowerCase();
        const isSemantic = tag === "button" || tag === "a" || role === "button" || role === "link";
        if (!isSemantic) {
          // Only consider small clickable div/span icon buttons containing an SVG or close glyph
          const txt = sanitizeText(el.textContent || "", 8);
          const hasCloseGlyph = txt && OVERLAY_CLOSE_GLYPH_RE.test(txt);
          const hasSvg = Boolean(el.querySelector?.("svg"));
          if (!hasCloseGlyph && !hasSvg) continue;
          const style = window.getComputedStyle(el);
          if (style.cursor !== "pointer") continue;
          const r = el.getBoundingClientRect();
          if (r.width < 14 || r.width > 56 || r.height < 14 || r.height > 56) continue;
        }
        const vis = getVisibilityWithRect(el);
        if (!vis.visible || !vis.rect) continue;
        seen.add(el);
        const label = inferOverlayCloseLabel(el, overlayRect);
        results.push({
          el,
          label,
          inShadow: root !== overlayContainer,
          isTopRightCloseIcon: isTopRightCloseIcon(el, overlayRect),
          rect: vis.rect,
        });
      }
      for (const child of root.querySelectorAll("*")) {
        if (isHandsFreeOwnedNode(child)) continue;
        const sr = child.shadowRoot || null;
        if (sr) walk(sr);
      }
    };
    if (overlayContainer.shadowRoot) {
      walk(overlayContainer.shadowRoot);
    }
    walk(overlayContainer);
    return results;
  }

  function isElementInsideOverlay(el, overlays) {
    if (!el || !overlays || overlays.length === 0) return null;
    for (const ov of overlays) {
      if (ov.el === el || ov.el.contains?.(el)) return ov;
      const rootNode = el.getRootNode?.();
      if (rootNode && rootNode.host && (ov.el === rootNode.host || ov.el.contains?.(rootNode.host))) {
        return ov;
      }
    }
    return null;
  }

  const DROPDOWN_SEMANTIC_SELECTOR = '[role="listbox"], [role="menu"]';
  const DROPDOWN_OPTION_SELECTOR = '[role="option"], [role="menuitem"], li, button, a, div[tabindex]';

  function detectOpenDropdowns() {
    const found = new Set();
    const addIfValid = (el) => {
      if (!el || isHandsFreeOwnedNode(el)) return;
      if (el === document.body || el === document.documentElement) return;
      if (!isOverlayContainerVisible(el)) return;
      found.add(el);
    };

    // 1. Semantic open listbox / menu containers
    try {
      for (const el of document.querySelectorAll(DROPDOWN_SEMANTIC_SELECTOR)) {
        addIfValid(el);
      }
    } catch {}

    // 2. aria-controls / aria-owns target of focused combobox/autocomplete input
    const active = getDeepActiveElement();
    if (active && typeof active.getAttribute === "function") {
      const refIds = [active.getAttribute("aria-controls"), active.getAttribute("aria-owns")]
        .filter(Boolean)
        .join(" ")
        .split(/\s+/)
        .filter(Boolean);
      for (const id of refIds) {
        try {
          addIfValid(document.getElementById(id));
        } catch {}
      }

      // 3. React portal dropdown positioned immediately below focused input
      if (typeof document.elementsFromPoint === "function") {
        try {
          const ar = active.getBoundingClientRect();
          if (ar.width >= 60 && ar.height >= 20) {
            const cx = Math.round(ar.left + ar.width / 2);
            const probes = [ar.bottom + 18, ar.bottom + 64, ar.bottom + 120];
            for (const py of probes) {
              if (py >= (window.innerHeight || 720)) continue;
              const hits = document.elementsFromPoint(cx, Math.round(py)) || [];
              for (const hit of hits) {
                if (isHandsFreeOwnedNode(hit)) continue;
                let node = hit;
                let depth = 0;
                while (node && node !== document.body && node !== document.documentElement && depth < 10) {
                  if (isHandsFreeOwnedNode(node)) break;
                  const role = String(node.getAttribute?.("role") || "").toLowerCase();
                  const style = window.getComputedStyle(node);
                  const z = parseZIndex(style);
                  const nr = node.getBoundingClientRect();
                  const belowInput = nr.top >= ar.top - 10 && nr.top <= ar.bottom + 40;
                  if (
                    role === "listbox" ||
                    role === "menu" ||
                    ((style.position === "fixed" || style.position === "absolute") &&
                      z >= 20 &&
                      belowInput &&
                      nr.height >= 40 &&
                      nr.width >= Math.min(120, ar.width * 0.6))
                  ) {
                    addIfValid(node);
                    break;
                  }
                  node = node.parentElement;
                  depth += 1;
                }
              }
            }
          }
        } catch {}
      }
    }

    return Array.from(found);
  }

  function extractDropdownOptions(containers = null) {
    const list = Array.isArray(containers) ? containers : detectOpenDropdowns();
    const results = [];
    const seen = new Set();
    for (const box of list) {
      if (!box || !box.querySelectorAll || isHandsFreeOwnedNode(box)) continue;
      let rawNodes = [];
      try {
        rawNodes = Array.from(box.querySelectorAll(DROPDOWN_OPTION_SELECTOR));
      } catch {
        continue;
      }
      // Prefer semantic [role="option"] / [role="menuitem"] / innermost clickable rows
      const hasSemanticOptions = rawNodes.some((n) => {
        const r = String(n.getAttribute?.("role") || "").toLowerCase();
        return r === "option" || r === "menuitem";
      });
      for (const el of rawNodes) {
        if (seen.has(el) || isHandsFreeOwnedNode(el)) continue;
        const role = String(el.getAttribute?.("role") || "").toLowerCase();
        if (hasSemanticOptions && role !== "option" && role !== "menuitem") continue;
        if (!hasSemanticOptions && el.querySelector?.("li, button, [role='option'], [role='menuitem']")) {
          continue;
        }
        const vis = getVisibilityWithRect(el);
        if (!vis.visible || !vis.rect) continue;
        const text = sanitizeText(el.innerText || el.textContent || el.getAttribute?.("aria-label") || "", 120);
        if (!text) continue;
        seen.add(el);
        results.push({
          el,
          text,
          label: text,
          rect: vis.rect,
          inDropdown: true,
          dropdownEl: box,
        });
      }
    }
    return results;
  }

  const MONTH_NAMES_RE = /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i;
  const DAY_NUMBER_RE = /^([1-9]|[12]\d|3[01])$/;

  function parseRgbColor(raw) {
    const m = String(raw || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return null;
    const a = m[4] === undefined ? 1 : Number(m[4]);
    if (!Number.isFinite(a) || a <= 0.05) return null;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
  }

  function classifyCalendarCellVisual(el) {
    let selected = Boolean(
      el.getAttribute?.("aria-selected") === "true" ||
        el.getAttribute?.("aria-pressed") === "true" ||
        el.getAttribute?.("aria-checked") === "true" ||
        el.getAttribute?.("data-selected") === "true" ||
        el.getAttribute?.("aria-current") === "date"
    );
    let bg = null;
    try {
      const st = window.getComputedStyle(el);
      bg = parseRgbColor(st?.backgroundColor);
      if (!bg && el.querySelector) {
        const inner = el.querySelector("span, div");
        if (inner) {
          bg = parseRgbColor(window.getComputedStyle(inner)?.backgroundColor);
        }
      }
    } catch {}

    let priceTier = null;
    if (bg) {
      const { r, g, b } = bg;
      if (b >= 160 && b > r + 40 && b > g + 20) {
        selected = true;
      } else if (g >= 110 && g > r + 20 && g >= b - 10) {
        priceTier = "cheap";
      } else if (r >= 180 && g >= 90 && g <= 215 && b <= 95) {
        priceTier = "mid";
      } else if (r >= 180 && g <= 105 && b <= 115) {
        priceTier = "high";
      }
    }
    return { selected, priceTier };
  }

  function resolveCalendarMonthShort(el, containerEl) {
    let node = el?.parentElement || null;
    for (let depth = 0; node && depth < 6; depth += 1) {
      const txt = sanitizeText(node.innerText || node.textContent || "", 200);
      const m = txt.match(MONTH_NAMES_RE);
      if (m) return m[1].slice(0, 3);
      if (node === containerEl) break;
      node = node.parentElement;
    }
    const fallbackTxt = sanitizeText(containerEl?.innerText || containerEl?.textContent || "", 400);
    const fm = fallbackTxt.match(MONTH_NAMES_RE);
    return fm ? fm[1].slice(0, 3) : "";
  }

  function isElementDisabledInCalendar(el) {
    if (!el) return true;
    if ("disabled" in el && Boolean(el.disabled)) return true;
    if (el.getAttribute?.("aria-disabled") === "true") return true;
    try {
      if (window.getComputedStyle(el)?.pointerEvents === "none") return true;
    } catch {}
    return false;
  }

  function detectCalendarPopovers() {
    const found = new Set();
    const checkCandidate = (el) => {
      if (!el || isHandsFreeOwnedNode(el) || el === document.body || el === document.documentElement) return;
      if (!isOverlayContainerVisible(el)) return;
      const attrs = `${el.id || ""} ${el.className || ""} ${el.getAttribute?.("aria-label") || ""}`;
      const hasGrid = Boolean(el.querySelector?.('[role="grid"]'));
      const buttons = el.querySelectorAll ? Array.from(el.querySelectorAll('button, [role="gridcell"]')) : [];
      let dayCount = 0;
      for (const b of buttons) {
        const t = sanitizeText(b.innerText || b.textContent || "", 8);
        if (DAY_NUMBER_RE.test(t)) dayCount += 1;
        if (dayCount >= 10) break;
      }
      const txt = sanitizeText(el.innerText || el.textContent || "", 300);
      const isCalendarAttr = /\b(datepicker|calendar|date[-_\s]?picker)\b/i.test(attrs);
      if (hasGrid || (dayCount >= 10 && MONTH_NAMES_RE.test(txt)) || (isCalendarAttr && dayCount >= 5)) {
        found.add(el);
      }
    };

    try {
      for (const grid of document.querySelectorAll('[role="grid"]')) {
        let host = grid.parentElement || grid;
        for (let d = 0; host && host !== document.body && d < 5; d += 1) {
          const btns = host.querySelectorAll ? host.querySelectorAll("button").length : 0;
          if (btns >= 12) {
            checkCandidate(host);
            if (found.has(host)) break;
          }
          host = host.parentElement;
        }
        if (found.size === 0) checkCandidate(grid);
      }
    } catch {}

    try {
      for (const el of document.querySelectorAll('[class*="calendar" i], [class*="datepicker" i], [id*="calendar" i], [id*="datepicker" i]')) {
        checkCandidate(el);
      }
    } catch {}

    return Array.from(found);
  }

  function extractCalendarPopoverElements(containers) {
    const items = [];
    const seen = new Set();
    for (const box of containers || []) {
      if (!box || !box.querySelectorAll || isHandsFreeOwnedNode(box)) continue;
      let controls = [];
      try {
        controls = Array.from(box.querySelectorAll('button, [role="button"], [role="gridcell"], [role="tab"]'));
      } catch {
        continue;
      }
      for (const el of controls) {
        if (seen.has(el) || isHandsFreeOwnedNode(el)) continue;
        const vis = getVisibilityWithRect(el);
        if (!vis.visible || !vis.rect) continue;
        const rawText = sanitizeText(el.innerText || el.textContent || "", 80);
        const aria = sanitizeText(el.getAttribute?.("aria-label") || el.getAttribute?.("title") || "", 80);
        const isNumericDay = DAY_NUMBER_RE.test(rawText);

        if (isNumericDay) {
          if (isElementDisabledInCalendar(el)) continue; // skip past/disabled dates
          const { selected, priceTier } = classifyCalendarCellVisual(el);
          const monthShort = resolveCalendarMonthShort(el, box);
          const label = monthShort ? `${monthShort} ${rawText}` : rawText;
          seen.add(el);
          items.push({
            el,
            name: label,
            rect: vis.rect,
            inOverlay: true,
            popoverRole: "calendar_day",
            selected,
            priceTier,
          });
        } else {
          const actionLabel = aria || rawText || inferOverlayCloseLabel(el, box.getBoundingClientRect());
          if (!actionLabel) continue;
          seen.add(el);
          items.push({
            el,
            name: actionLabel,
            rect: vis.rect,
            inOverlay: true,
            popoverRole: "popover_action",
            selected: el.getAttribute?.("aria-selected") === "true" || el.getAttribute?.("aria-pressed") === "true",
            priceTier: null,
          });
        }
      }
    }
    return items;
  }

  function extractPageState() {
    pruneDisconnected();
    const now = Date.now();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const vpCenterY = vh / 2;
    const calendarPopovers = detectCalendarPopovers();
    const calendarItems = calendarPopovers.length > 0 ? extractCalendarPopoverElements(calendarPopovers) : [];
    const openDropdowns = detectOpenDropdowns();
    const dropdownOptions = extractDropdownOptions(openDropdowns);
    const { overlays } = detectActiveOverlays();
    const matched = querySelectorAllDeep(document, INTERACTIVE_SELECTOR);

    // Collect visible elements, deduplicating repeated <a> links with identical normalized href.
    const rawCandidates = [];
    const bestLinkByHref = new Map();
    const seenEls = new Set();

    // Dropdown-first: bubble live autocomplete/combobox suggestions to the very top
    for (const opt of dropdownOptions) {
      if (seenEls.has(opt.el)) continue;
      seenEls.add(opt.el);
      const tag = String(opt.el.tagName || "div").toLowerCase();
      const role = resolveRole(opt.el) || "option";
      rawCandidates.push({
        el: opt.el,
        tag,
        role: role === "div" ? "option" : role,
        name: opt.text,
        rect: opt.rect,
        inViewport: rectsIntersectViewport(opt.rect, vw, vh),
        activeCardDist: Math.abs(opt.rect.top + opt.rect.height / 2 - vpCenterY),
        href: null,
        score: 0,
        inOverlay: false,
        inDropdown: true,
        popoverRole: null,
        priceTier: null,
        calSelected: false,
        overlayKind: null,
      });
    }

    // Calendar popover actions & enabled days (skipping disabled/past dates)
    for (const cal of calendarItems) {
      if (seenEls.has(cal.el)) continue;
      seenEls.add(cal.el);
      const tag = String(cal.el.tagName || "button").toLowerCase();
      const role = resolveRole(cal.el) || "button";
      rawCandidates.push({
        el: cal.el,
        tag,
        role,
        name: cal.name,
        rect: cal.rect,
        inViewport: rectsIntersectViewport(cal.rect, vw, vh),
        activeCardDist: Math.abs(cal.rect.top + cal.rect.height / 2 - vpCenterY),
        href: null,
        score: 0,
        inOverlay: true,
        inDropdown: false,
        popoverRole: cal.popoverRole,
        priceTier: cal.priceTier,
        calSelected: Boolean(cal.selected),
        overlayKind: "calendar",
      });
    }

    // Overlay-first: collect controls inside active overlays (including open Shadow DOM icon buttons)
    for (const ov of overlays) {
      for (const item of queryOverlayInteractiveElements(ov.el, ov.rect)) {
        if (seenEls.has(item.el)) continue;
        seenEls.add(item.el);
        const tag = item.el.tagName.toLowerCase();
        const role = resolveRole(item.el);
        const inViewport = rectsIntersectViewport(item.rect, vw, vh);
        const activeCardDist = Math.abs(item.rect.top + item.rect.height / 2 - vpCenterY);
        rawCandidates.push({
          el: item.el,
          tag,
          role,
          name: item.label || computeAccessibleName(item.el),
          rect: item.rect,
          inViewport,
          activeCardDist,
          href: tag === "a" ? normalizeHref(item.el.getAttribute("href")) : null,
          score: 0,
          inOverlay: true,
          overlayKind: ov.kind,
        });
      }
    }

    for (const el of matched) {
      if (seenEls.has(el) || isHandsFreeOwnedNode(el)) {
        continue;
      }
      const vis = getVisibilityWithRect(el);
      if (!vis.visible || !vis.rect) {
        continue;
      }

      const tag = el.tagName.toLowerCase();
      const role = resolveRole(el);
      const ovMatch = isElementInsideOverlay(el, overlays);
      const name = ovMatch
        ? inferOverlayCloseLabel(el, ovMatch.rect) || computeAccessibleName(el)
        : computeAccessibleName(el);
      const rect = vis.rect;
      const inViewport = rectsIntersectViewport(rect, vw, vh);
      const activeCardDist = Math.abs(rect.top + rect.height / 2 - vpCenterY);
      const href = tag === "a" ? normalizeHref(el.getAttribute("href")) : null;

      if (tag === "a" && href) {
        const score =
          (inViewport ? 5000 : 0) +
          (el.id === "video-title" ? 1000 : 0) +
          (name ? name.length : 0);
        const existing = bestLinkByHref.get(href);
        if (existing) {
          if (score > existing.score) {
            existing.el = el;
            existing.name = name;
            existing.rect = rect;
            existing.inViewport = inViewport;
            existing.activeCardDist = activeCardDist;
            existing.score = score;
          }
          continue;
        }
        const entry = {
          el,
          tag,
          role,
          name,
          rect,
          inViewport,
          activeCardDist,
          href,
          score,
          inOverlay: Boolean(ovMatch),
          overlayKind: ovMatch?.kind || null,
        };
        bestLinkByHref.set(href, entry);
        rawCandidates.push(entry);
      } else {
        rawCandidates.push({
          el,
          tag,
          role,
          name,
          rect,
          inViewport,
          activeCardDist,
          href: null,
          score: 0,
          inOverlay: Boolean(ovMatch),
          overlayKind: ovMatch?.kind || null,
        });
      }
    }

    // Priority order: dropdown -> popover_action -> other overlay -> calendar_day (selected -> cheap -> upcoming) -> page
    const dropdownCandidates = rawCandidates.filter((c) => c.inDropdown);
    const popoverActionCandidates = rawCandidates.filter((c) => !c.inDropdown && c.popoverRole === "popover_action");
    const overlayCandidates = rawCandidates.filter((c) => !c.inDropdown && c.inOverlay && !c.popoverRole);
    const calendarDayCandidates = rawCandidates
      .filter((c) => !c.inDropdown && c.popoverRole === "calendar_day")
      .sort((a, b) => {
        const pa = (a.calSelected ? 4 : 0) + (a.priceTier === "cheap" ? 2 : 0);
        const pb = (b.calSelected ? 4 : 0) + (b.priceTier === "cheap" ? 2 : 0);
        return pb - pa;
      });
    const pageCandidates = rankAndDedupeFeedCandidates(
      rawCandidates.filter((c) => !c.inDropdown && !c.inOverlay),
      vw,
      vh
    );
    const candidates = [
      ...dropdownCandidates,
      ...popoverActionCandidates,
      ...overlayCandidates,
      ...calendarDayCandidates,
      ...pageCandidates,
    ];

    const elements = {};
    for (const item of candidates) {
      const { el, tag, role, name, rect, inViewport, href } = item;
      const uid = getOrAssignUid(el);
      const sensitive = isSensitiveElement(el);
      const inputType =
        tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : null;
      const rawPlaceholder = el.getAttribute("placeholder");
      const inMain = !el.closest('header, nav, [role="navigation"], [role="banner"]');
      let fieldValue = null;
      if (!sensitive) {
        if (tag === "input" || tag === "textarea") {
          const v = sanitizeText(el.value || "", 60);
          if (v) fieldValue = v;
        } else if (tag === "select") {
          const optText = el.options?.[el.selectedIndex]?.text || el.value || "";
          const v = sanitizeText(optText, 60);
          if (v) fieldValue = v;
        }
      }
      const isSelected = Boolean(
        item.calSelected ||
          el.getAttribute?.("aria-checked") === "true" ||
          el.getAttribute?.("aria-selected") === "true" ||
          el.getAttribute?.("aria-pressed") === "true"
      );

      elements[uid] = {
        uid,
        nav_gen: navGen,
        tag,
        role,
        name,
        input_type: inputType,
        placeholder: rawPlaceholder ? sanitizeText(rawPlaceholder) : null,
        value: fieldValue,
        selected: isSelected || undefined,
        popover_role: item.popoverRole || undefined,
        price_tier: item.priceTier || undefined,
        href,
        in_main: inMain,
        in_viewport: inViewport,
        in_dropdown: Boolean(item.inDropdown),
        in_overlay: Boolean(item.inOverlay),
        overlay_kind: item.overlayKind || null,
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
    rankAndDedupeFeedCandidates,
    detectActiveOverlays,
    detectCalendarPopovers,
    extractCalendarPopoverElements,
    classifyCalendarCellVisual,
    detectOpenDropdowns,
    extractDropdownOptions,
    inferOverlayCloseLabel,
    classifyOverlayKind,
    isHandsFreeOwnedNode,
    queryOverlayInteractiveElements,
    getNavGen: () => navGen,
    getDocId: () => docId,
  };
})();
