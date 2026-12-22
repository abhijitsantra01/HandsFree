/**
 * SkyDiveLite — Phase 5 Action Executor (action_executor.js)
 *
 * Validates element freshness, visibility, enabled state, and expected name
 * before executing deterministic DOM actions (click_element, type_text, scroll_page).
 */

(() => {
  "use strict";

  const POST_CLICK_WAIT_MS = 250;

  function getFocusedInputInfo() {
    const walker = globalThis.SkyDiveDomWalker;
    const active = walker?.getDeepActiveElement?.();
    if (!active) {
      return null;
    }
    const tag = active.tagName?.toLowerCase() || "";
    const role = (walker.resolveRole?.(active) || "").toLowerCase();
    const isEditable =
      (tag === "input" && (active.getAttribute("type") || "text").toLowerCase() !== "hidden") ||
      tag === "textarea" ||
      active.isContentEditable ||
      role === "textbox" ||
      role === "searchbox" ||
      role === "combobox";
    if (!isEditable) {
      return null;
    }
    const uid = walker.getOrAssignUid?.(active) || active.getAttribute("data-skydive-id");
    if (!uid) {
      return null;
    }
    return {
      uid,
      role: role || "textbox",
      name: walker.computeAccessibleName?.(active) || "",
      placeholder: active.getAttribute("placeholder") || null,
    };
  }

  function makeResponse(success, errorCode = null, errorMessage = null, data = {}) {
    return {
      success,
      error_code: errorCode,
      error_message: errorMessage,
      data,
    };
  }

  function sanitizeText(raw) {
    if (!raw) {
      return "";
    }
    return String(raw)
      .replace(/[\u0000-\u001F\u007F]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function getElementName(el) {
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim()) {
      return ariaLabel;
    }
    if ("labels" in el && el.labels && el.labels.length > 0) {
      const labelText = Array.from(el.labels)
        .map((l) => l.textContent || "")
        .join(" ");
      if (labelText.trim()) {
        return labelText;
      }
    }
    const tag = el.tagName.toLowerCase();
    if (tag !== "input" && tag !== "textarea" && tag !== "select") {
      const inner = el.innerText || el.textContent;
      if (inner && inner.trim()) {
        return inner;
      }
    }
    return (
      el.getAttribute("placeholder") ||
      el.getAttribute("title") ||
      el.getAttribute("value") ||
      ""
    );
  }

  function isElementVisible(el) {
    if (!el.isConnected || el.hasAttribute("hidden")) {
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

  function isElementEnabled(el) {
    if ("disabled" in el && Boolean(el.disabled)) {
      return false;
    }
    return el.getAttribute("aria-disabled") !== "true";
  }

  function isSensitiveInput(el, params) {
    if (params?.sensitive) {
      return true;
    }
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    return tag === "input" && type === "password";
  }

  /**
   * Resolve and validate a target element against freshness, interactability, and name.
   */
  function resolveAndValidate(uid, expectedName, expectedNavGen) {
    const walker = globalThis.SkyDiveDomWalker;
    if (!walker) {
      return {
        error: makeResponse(
          false,
          "ERR_STALE_ELEMENT",
          "DOM walker is not initialized."
        ),
      };
    }

    const currentNavGen = walker.getNavGen();
    if (
      typeof expectedNavGen === "number" &&
      expectedNavGen !== currentNavGen
    ) {
      return {
        error: makeResponse(
          false,
          "ERR_STALE_ELEMENT",
          `Navigation generation mismatch (expected=${expectedNavGen}, current=${currentNavGen}).`
        ),
      };
    }

    if (!uid || !String(uid).startsWith(`sd_${currentNavGen}_`)) {
      return {
        error: makeResponse(
          false,
          "ERR_STALE_ELEMENT",
          `Element UID '${uid}' does not belong to current nav_gen=${currentNavGen}.`
        ),
      };
    }

    const el = walker.getElementByUid(uid);
    if (!el || !el.isConnected) {
      return {
        error: makeResponse(
          false,
          "ERR_STALE_ELEMENT",
          `Element '${uid}' is detached or no longer exists.`
        ),
      };
    }

    if (!isElementVisible(el) || !isElementEnabled(el)) {
      return {
        error: makeResponse(
          false,
          "ERR_ELEMENT_NOT_INTERACTABLE",
          `Element '${uid}' is hidden or disabled.`
        ),
      };
    }

    if (expectedName) {
      const expectedNorm = sanitizeText(expectedName);
      const actualNorm = sanitizeText(getElementName(el));
      if (
        expectedNorm &&
        actualNorm &&
        !actualNorm.includes(expectedNorm) &&
        !expectedNorm.includes(actualNorm)
      ) {
        return {
          error: makeResponse(
            false,
            "ERR_NAME_MISMATCH",
            `Expected '${expectedName}', found '${getElementName(el).trim()}'.`
          ),
        };
      }
    }

    return { el };
  }

  async function clickElement(params) {
    const { uid, expected_name: expectedName, expected_nav_gen: expectedNavGen } =
      params || {};
    const { el, error } = resolveAndValidate(uid, expectedName, expectedNavGen);
    if (error) {
      return error;
    }

    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });

    let domMutated = false;
    const observer = new MutationObserver(() => {
      domMutated = true;
    });
    if (document.documentElement) {
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
      });
    }

    el.click();
    await new Promise((resolve) => setTimeout(resolve, POST_CLICK_WAIT_MS));
    observer.disconnect();

    if (typeof globalThis.SkyDiveContentFlush === "function") {
      globalThis.SkyDiveContentFlush();
    }
    const focusedInput = getFocusedInputInfo();

    return makeResponse(true, null, null, {
      clicked: true,
      post_url: window.location.href,
      dom_mutated: domMutated,
      focused_input: focusedInput,
    });
  }

  function typeText(params) {
    const {
      uid,
      text = "",
      expected_name: expectedName,
      expected_nav_gen: expectedNavGen,
      clear_first: clearFirst = true,
      press_enter: pressEnter = false,
    } = params || {};

    const { el, error } = resolveAndValidate(uid, expectedName, expectedNavGen);
    if (error) {
      return error;
    }

    const tag = el.tagName.toLowerCase();
    const isEditable =
      tag === "input" || tag === "textarea" || el.isContentEditable;
    if (!isEditable) {
      return makeResponse(
        false,
        "ERR_ELEMENT_NOT_INTERACTABLE",
        `Element '${uid}' (${tag}) is not a text input.`
      );
    }

    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    el.focus();

    const sensitive = isSensitiveInput(el, params);
    const nextValue =
      tag === "input" || tag === "textarea"
        ? clearFirst
          ? String(text)
          : `${el.value}${text}`
        : clearFirst
          ? String(text)
          : `${el.textContent || ""}${text}`;

    if (tag === "input" || tag === "textarea") {
      const proto =
        tag === "textarea"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
      if (descriptor && descriptor.set) {
        descriptor.set.call(el, nextValue);
      } else {
        el.value = nextValue;
      }
    } else {
      el.textContent = nextValue;
    }

    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: String(text),
        inputType: "insertText",
      })
    );
    el.dispatchEvent(new Event("change", { bubbles: true }));

    const actualValue =
      tag === "input" || tag === "textarea" ? el.value : el.textContent || "";
    const verified = actualValue === nextValue;

    let formSubmitted = false;
    if (verified && pressEnter) {
      const enterInit = {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      };
      el.dispatchEvent(new KeyboardEvent("keydown", enterInit));
      el.dispatchEvent(new KeyboardEvent("keypress", enterInit));
      el.dispatchEvent(new KeyboardEvent("keyup", enterInit));

      if (el.form && typeof el.form.requestSubmit === "function") {
        try {
          el.form.requestSubmit();
          formSubmitted = true;
        } catch {
          // Ignore form submit errors on custom SPA forms; CDP Enter fallback runs in background.js
        }
      }
    }

    return makeResponse(verified, verified ? null : "ERR_ELEMENT_NOT_INTERACTABLE", verified ? null : "Value verification failed after input.", {
      typed: verified,
      sensitive,
      value: sensitive ? "[REDACTED]" : actualValue,
      press_enter: Boolean(pressEnter),
      form_submitted: formSubmitted,
    });
  }

  function findScrollableContainer(direction, targetHint = "auto") {
    const hint = String(targetHint || "auto").toLowerCase();
    const isHorizontal = direction === "left" || direction === "right";
    if (hint === "page") return null;

    const isScrollable = (el) => {
      if (!el || el === document.body || el === document.documentElement) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 120) return false;
      const style = getComputedStyle(el);
      const ov = isHorizontal ? style.overflowX : style.overflowY;
      if (!/(auto|scroll|overlay)/i.test(ov)) return false;
      return isHorizontal
        ? el.scrollWidth > el.clientWidth + 8
        : el.scrollHeight > el.clientHeight + 8;
    };

    if (hint === "active" || hint === "auto") {
      let cur = document.activeElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (isScrollable(cur)) {
          if (hint === "active") return cur;
          break;
        }
        cur = cur.parentElement;
      }
      if (hint === "active" && cur && isScrollable(cur)) return cur;
    }

    const vw = window.innerWidth || 1280;
    const candidates = [];
    const nodes = document.querySelectorAll("main, [role='main'], [role='region'], aside, nav, div, section");
    for (const el of nodes) {
      if (!isScrollable(el)) continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      const centerX = r.left + r.width / 2;
      const isSide = r.width < vw * 0.42 && (centerX < vw * 0.35 || centerX > vw * 0.65);

      if (hint === "sidebar" && !isSide) continue;
      if (hint === "main" && isSide) continue;

      let score = area;
      if (el.tagName === "MAIN" || el.getAttribute("role") === "main") score *= 1.3;
      if (hint === "sidebar" && isSide) score *= 1.5;
      candidates.push({ el, score });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].el;
  }

  function scrollPage(params) {
    const direction = (params?.direction || "down").toLowerCase();
    const amount = Number.isFinite(params?.amount) ? Math.abs(Number(params.amount)) : 500;
    const target = String(params?.target || "auto").toLowerCase();

    const container = findScrollableContainer(direction, target);
    const scroller = container || document.scrollingElement || document.documentElement;
    const beforeTop = scroller.scrollTop;
    const beforeLeft = scroller.scrollLeft;

    if (direction === "top") {
      container ? (container.scrollTop = 0) : window.scrollTo({ top: 0, behavior: "instant" });
    } else if (direction === "bottom") {
      const max = container
        ? container.scrollHeight
        : document.documentElement?.scrollHeight || document.body?.scrollHeight || 0;
      container ? (container.scrollTop = max) : window.scrollTo({ top: max, behavior: "instant" });
    } else if (direction === "up") {
      container ? (container.scrollTop -= amount) : window.scrollBy({ top: -amount, behavior: "instant" });
    } else if (direction === "left") {
      container ? (container.scrollLeft -= amount) : window.scrollBy({ left: -amount, behavior: "instant" });
    } else if (direction === "right") {
      container ? (container.scrollLeft += amount) : window.scrollBy({ left: amount, behavior: "instant" });
    } else {
      container ? (container.scrollTop += amount) : window.scrollBy({ top: amount, behavior: "instant" });
    }

    const afterTop = scroller.scrollTop;
    const afterLeft = scroller.scrollLeft;
    const moved = afterTop !== beforeTop || afterLeft !== beforeLeft;

    return makeResponse(true, null, null, {
      direction,
      target,
      container_type: container ? container.tagName.toLowerCase() : "window",
      moved,
      before_top: Math.round(beforeTop),
      after_top: Math.round(afterTop),
      scroll_x: Math.round(afterLeft),
      scroll_y: Math.round(afterTop),
    });
  }

  async function execute(action, params) {
    if (action === "click_element") {
      return clickElement(params);
    }
    if (action === "type_text") {
      return typeText(params);
    }
    if (action === "scroll_page") {
      return scrollPage(params);
    }
    return makeResponse(
      false,
      "ERR_PERMISSION_DENIED",
      `Unsupported content action: ${action}`
    );
  }

  globalThis.SkyDiveActionExecutor = {
    execute,
    clickElement,
    typeText,
    scrollPage,
    getFocusedInputInfo,
  };
})();
