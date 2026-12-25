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

  function isVerticalSnapStyle(style) {
    if (!style) return false;
    const snap = String(style.scrollSnapType || "").toLowerCase();
    return Boolean(snap && snap !== "none" && (snap.includes("y") || snap.includes("both")));
  }

  function findScrollableContainer(direction, targetHint = "auto") {
    const hint = String(targetHint || "auto").toLowerCase();
    const normDir = direction === "next" ? "down" : direction === "previous" ? "up" : direction;
    const isHorizontal = normDir === "left" || normDir === "right";
    if (hint === "page") return null;

    const inspectScrollable = (el) => {
      if (!el || el === document.body || el === document.documentElement) return null;
      // Cheap geometry filter BEFORE getComputedStyle() / getBoundingClientRect() to prevent layout thrashing.
      const hasOverflow = isHorizontal
        ? el.scrollWidth > el.clientWidth + 8
        : el.scrollHeight > el.clientHeight + 8;
      if (!hasOverflow) return null;
      if (el.clientWidth < 120 || el.clientHeight < 120) return null;
      const style = getComputedStyle(el);
      const ov = isHorizontal ? style.overflowX : style.overflowY;
      if (!/(auto|scroll|overlay)/i.test(ov)) return null;
      return style;
    };

    // Fast path: walk up ancestors (~14 parents) from activeElement or centered playing <video> first.
    if (hint === "active" || hint === "auto") {
      const startNodes = [];
      if (document.activeElement) startNodes.push(document.activeElement);
      if (hint === "auto") {
        const vpH = window.innerHeight || 720;
        const videos = document.querySelectorAll("video");
        let bestVideo = null;
        let bestDist = Infinity;
        for (const v of videos) {
          if (v.paused || v.ended || v.readyState < 2) continue;
          const r = v.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.top >= vpH) continue;
          const dist = Math.abs(r.top + r.height / 2 - vpH / 2);
          if (dist < bestDist) {
            bestDist = dist;
            bestVideo = v;
          }
        }
        if (bestVideo) startNodes.unshift(bestVideo);
      }
      for (const start of startNodes) {
        let cur = start;
        for (let depth = 0; cur && cur !== document.body && cur !== document.documentElement && depth < 14; depth += 1) {
          const style = inspectScrollable(cur);
          if (style) {
            if (hint === "active" || (!isHorizontal && isVerticalSnapStyle(style))) {
              return cur;
            }
          }
          cur = cur.parentElement;
        }
      }
    }

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const candidates = [];
    const nodes = document.querySelectorAll("main, [role='main'], [role='region'], aside, nav, div, section");
    for (const el of nodes) {
      const style = inspectScrollable(el);
      if (!style) continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      const centerX = r.left + r.width / 2;
      const isSide = r.width < vw * 0.42 && (centerX < vw * 0.35 || centerX > vw * 0.65);

      if (hint === "sidebar" && !isSide) continue;
      if (hint === "main" && isSide) continue;

      let score = area;
      if (el.tagName === "MAIN" || el.getAttribute("role") === "main") score *= 1.3;
      if (hint === "sidebar" && isSide) score *= 1.5;
      if (!isHorizontal && isVerticalSnapStyle(style) && area >= vw * vh * 0.25) {
        score *= 3.0;
      }
      candidates.push({ el, score });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].el;
  }

  function scrollPage(params) {
    const rawDir = String(params?.direction || "down").toLowerCase();
    const direction = rawDir === "next" ? "down" : rawDir === "previous" ? "up" : rawDir;
    const hasExplicitSmallAmount =
      Number.isFinite(params?.amount) && Number(params.amount) > 0 && Number(params.amount) < 350;
    const rawAmount = Number.isFinite(params?.amount) ? Math.abs(Number(params.amount)) : 500;
    const target = String(params?.target || "auto").toLowerCase();

    const container = findScrollableContainer(direction, target);
    const scroller = container || document.scrollingElement || document.documentElement;
    const isSnap =
      isVerticalSnapStyle(scroller && getComputedStyle(scroller)) ||
      isVerticalSnapStyle(document.documentElement && getComputedStyle(document.documentElement)) ||
      isVerticalSnapStyle(document.body && getComputedStyle(document.body));
    const useSnapStep =
      isSnap &&
      !hasExplicitSmallAmount &&
      (direction === "down" || direction === "up");
    const stepSize = useSnapStep
      ? Math.max(300, Math.round((scroller?.clientHeight || window.innerHeight || 720) * 0.92))
      : rawAmount;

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
      container
        ? container.scrollBy({ top: -stepSize, behavior: "instant" })
        : window.scrollBy({ top: -stepSize, behavior: "instant" });
    } else if (direction === "left") {
      container ? (container.scrollLeft -= stepSize) : window.scrollBy({ left: -stepSize, behavior: "instant" });
    } else if (direction === "right") {
      container ? (container.scrollLeft += stepSize) : window.scrollBy({ left: stepSize, behavior: "instant" });
    } else {
      container
        ? container.scrollBy({ top: stepSize, behavior: "instant" })
        : window.scrollBy({ top: stepSize, behavior: "instant" });
    }

    const afterTop = scroller.scrollTop;
    const afterLeft = scroller.scrollLeft;
    const moved = afterTop !== beforeTop || afterLeft !== beforeLeft;

    return makeResponse(true, null, null, {
      direction: rawDir,
      target,
      container_type: container ? container.tagName.toLowerCase() : "window",
      is_snap: isSnap,
      step_size: stepSize,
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
    findScrollableContainer,
    getFocusedInputInfo,
  };
})();
