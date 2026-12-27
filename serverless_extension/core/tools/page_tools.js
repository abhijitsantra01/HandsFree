/**
 * SkyDiveLite Serverless — Page-Level Read & Action Tools
 * 1-to-1 JS port of backend/tools/page_tools.py.
 */

import { executeSkill } from "../../skills/runner.js";

export const SUPPORTED_BASE_KEYS = new Set([
  "/",
  "Enter",
  "Escape",
  "Space",
  "Tab",
  "Backspace",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "ArrowDown",
  "ArrowUp",
  "ArrowLeft",
  "ArrowRight",
  "F2",
  "f",
  "i",
  "m",
  "n",
  "p",
  "t",
  "a",
  "c",
  "v",
  "z",
]);

export const SUPPORTED_KEY_MODS = new Set([
  "control",
  "ctrl",
  "shift",
  "alt",
  "meta",
  "cmd",
  "command",
]);

export const SUPPORTED_MEDIA_ACTIONS = new Set([
  "fullscreen",
  "exit_fullscreen",
  "minimize",
  "restore",
  "theater",
  "play",
  "pause",
  "mute",
  "unmute",
  "set_quality",
  "set_speed",
  "seek",
  "set_volume",
  "captions",
]);

export const SUPPORTED_AX_ACTIONS = new Set([
  "click",
  "double_click",
  "focus",
  "hover",
  "type",
]);

export class PageTools {
  constructor({ graphManager, bridge, policy, skillRegistry = null, skillDispatcher = null }) {
    this.graphManager = graphManager;
    this.bridge = bridge;
    this.policy = policy;
    this.skillRegistry = skillRegistry || graphManager.skillRegistry || null;
    this.skillDispatcher = skillDispatcher;
  }

  _findTab(tabId) {
    for (const win of Object.values(this.graphManager.graph.windows || {})) {
      if (win.tabs && tabId in win.tabs) {
        return win.tabs[tabId];
      }
    }
    return null;
  }

  _resolveTargetTab(tabId = null) {
    const targetTabId =
      tabId !== null && tabId !== undefined ? tabId : this.graphManager.graph.active_tab_id;
    if (targetTabId === null || targetTabId === undefined) {
      return {
        tabId: null,
        error: {
          success: false,
          error_code: "ERR_TAB_NOT_FOUND",
          error_message: "No active tab available.",
        },
      };
    }

    const tab = this._findTab(targetTabId);
    if (!tab) {
      return {
        tabId: null,
        error: {
          success: false,
          error_code: "ERR_TAB_NOT_FOUND",
          error_message: `Tab ${targetTabId} not found.`,
        },
      };
    }

    if (tab.restricted) {
      return {
        tabId: null,
        error: {
          success: false,
          error_code: "ERR_RESTRICTED_PAGE",
          error_message: `Tab ${targetTabId} is on a restricted URL.`,
        },
      };
    }

    return { tabId: targetTabId, error: null };
  }

  get_page_summary({ tab_id = null } = {}) {
    return this.graphManager.getPageSummary(tab_id);
  }

  read_page_content({ max_chars = 4000, include_tables = true, tab_id = null } = {}) {
    return this.graphManager.readPageContent({
      maxChars: max_chars,
      includeTables: include_tables,
      tabId: tab_id,
    });
  }

  find_elements({ query = "", role = null, tab_id = null } = {}) {
    return this.graphManager.findElements(query, { role, tabId: tab_id });
  }

  list_page_items({ kind = "all", limit = 20, tab_id = null } = {}) {
    return this.graphManager.listPageItems({ kind, limit, tabId: tab_id });
  }

  async refresh_page_state({ tab_id = null } = {}) {
    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("refresh_page_state", {
      targetKey: `refresh:${tabId}`,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand("refresh_page_state", { tab_id: tabId });
  }

  async click_element({
    uid = null,
    tab_id = null,
    expected_name = null,
    dismiss_overlay = false,
    confirmation_id = null,
  } = {}) {
    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    if (dismiss_overlay === true) {
      const decision = this.policy.authorize("click_element", {
        elementName: "Dismiss overlay",
        sensitive: false,
        targetKey: `dismiss_overlay:${tabId}`,
        confirmationId: confirmation_id,
      });
      if (!decision.allowed) return this.policy.toToolDict(decision);

      return await this.bridge.dispatchCommand("click_element", {
        tab_id: tabId,
        dismiss_overlay: true,
      });
    }

    const [valid, errCode] = this.graphManager.validateElement(tabId, uid);
    if (!valid) {
      return {
        success: false,
        error_code: errCode,
        error_message: `Element '${uid}' failed freshness validation.`,
      };
    }

    const page = this.graphManager.graph.pages[tabId];
    const element = page.elements[uid];

    if (!element.visible || !element.enabled) {
      return {
        success: false,
        error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
        error_message: `Element '${uid}' is hidden or disabled.`,
      };
    }

    const effectiveName = expected_name || element.name;
    const decision = this.policy.authorize("click_element", {
      elementName: effectiveName,
      sensitive: element.sensitive,
      targetKey: `click:${tabId}:${uid}:${page.nav_gen}`,
      confirmationId: confirmation_id,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand("click_element", {
      tab_id: tabId,
      uid,
      expected_name: effectiveName,
      expected_nav_gen: page.nav_gen,
    });
  }

  async type_text({
    uid,
    text,
    tab_id = null,
    expected_name = null,
    clear_first = true,
    press_enter = false,
    confirmation_id = null,
  } = {}) {
    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const [valid, errCode] = this.graphManager.validateElement(tabId, uid);
    if (!valid) {
      return {
        success: false,
        error_code: errCode,
        error_message: `Element '${uid}' failed freshness validation.`,
      };
    }

    const page = this.graphManager.graph.pages[tabId];
    const element = page.elements[uid];

    if (!element.visible || !element.enabled) {
      return {
        success: false,
        error_code: "ERR_ELEMENT_NOT_INTERACTABLE",
        error_message: `Element '${uid}' is hidden or disabled.`,
      };
    }

    const effectiveName = expected_name || element.name;
    const decision = this.policy.authorize("type_text", {
      elementName: effectiveName,
      sensitive: element.sensitive,
      targetKey: `type:${tabId}:${uid}:${page.nav_gen}`,
      confirmationId: confirmation_id,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand("type_text", {
      tab_id: tabId,
      uid,
      text: String(text ?? ""),
      expected_name: effectiveName,
      expected_nav_gen: page.nav_gen,
      clear_first: Boolean(clear_first),
      press_enter: Boolean(press_enter),
      sensitive: element.sensitive,
    });
  }

  async press_key({ key, tab_id = null } = {}) {
    const parts = String(key || "")
      .split("+")
      .map((p) => p.trim())
      .filter(Boolean);
    if (
      parts.length === 0 ||
      !SUPPORTED_BASE_KEYS.has(parts[parts.length - 1]) ||
      parts.slice(0, -1).some((m) => !SUPPORTED_KEY_MODS.has(m.toLowerCase()))
    ) {
      return {
        success: false,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: `Unsupported key '${key}'.`,
      };
    }

    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("press_key", {
      targetKey: `key:${tabId}:${key}`,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand("press_key", { tab_id: tabId, key });
  }

  async control_media({ action, value = null, tab_id = null } = {}) {
    const actionNorm = String(action || "").trim().toLowerCase();
    if (!SUPPORTED_MEDIA_ACTIONS.has(actionNorm)) {
      return {
        success: false,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: `Unsupported media action '${action}'.`,
      };
    }

    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("control_media", {
      targetKey: `media:${tabId}:${actionNorm}`,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    const params = { tab_id: tabId, action: actionNorm };
    if (value !== null && value !== undefined) {
      params.value = String(value);
    }

    return await this.bridge.dispatchCommand("control_media", params, { timeoutMs: 6000 });
  }

  async inspect_ax_tree({ query = null, role = null, limit = 40, tab_id = null } = {}) {
    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("inspect_ax_tree", { targetKey: `ax:${tabId}` });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand(
      "inspect_ax_tree",
      {
        tab_id: tabId,
        query: query || "",
        role,
        limit,
      },
      { timeoutMs: 6000 }
    );
  }

  async act_on_ax_node({
    ref,
    action = "click",
    text = null,
    press_enter = false,
    clear_first = false,
    tab_id = null,
  } = {}) {
    const actionNorm = String(action || "").trim().toLowerCase();
    if (!SUPPORTED_AX_ACTIONS.has(actionNorm)) {
      return {
        success: false,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: `Unsupported AX action '${action}'.`,
      };
    }

    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("act_on_ax_node", {
      targetKey: `ax_act:${tabId}:${ref}:${actionNorm}`,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand("act_on_ax_node", {
      tab_id: tabId,
      ref,
      action: actionNorm,
      text: text || "",
      press_enter: Boolean(press_enter),
      clear_first: Boolean(clear_first),
    });
  }

  async capture_viewport({ tab_id = null } = {}) {
    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("capture_viewport", { targetKey: `shot:${tabId}` });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand(
      "capture_viewport",
      { tab_id: tabId },
      { timeoutMs: 6000 }
    );
  }

  async click_at({ x, y, double_click = false, button = "left", tab_id = null } = {}) {
    if (!["left", "right", "middle"].includes(button)) {
      return {
        success: false,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: `Unsupported mouse button '${button}'.`,
      };
    }

    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("click_at", {
      targetKey: `click_at:${tabId}:${x}:${y}`,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand("click_at", {
      tab_id: tabId,
      x,
      y,
      double_click: Boolean(double_click),
      button,
    });
  }

  async hover_at({ x, y, tab_id = null } = {}) {
    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("hover_at", {
      targetKey: `hover_at:${tabId}:${x}:${y}`,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand("hover_at", { tab_id: tabId, x, y });
  }

  async type_focused({ text, press_enter = false, clear_first = false, tab_id = null } = {}) {
    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("type_focused", {
      targetKey: `type_focused:${tabId}`,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand("type_focused", {
      tab_id: tabId,
      text: String(text ?? ""),
      press_enter: Boolean(press_enter),
      clear_first: Boolean(clear_first),
    });
  }

  async scroll_page({ direction = "down", amount = 500, target = "auto", tab_id = null } = {}) {
    const { tabId, error } = this._resolveTargetTab(tab_id);
    if (error) return error;

    const decision = this.policy.authorize("scroll_page", {
      targetKey: `scroll:${tabId}:${direction}:${target}`,
    });
    if (!decision.allowed) return this.policy.toToolDict(decision);

    return await this.bridge.dispatchCommand("scroll_page", {
      tab_id: tabId,
      direction,
      amount,
      target,
    });
  }

  async run_skill({ skill_id, params = null, tab_id = null, confirmation_id = null } = {}) {
    const dispatcher = this.skillDispatcher || {
      get_page_summary: (a) => this.get_page_summary(a),
      read_page_content: (a) => this.read_page_content(a),
      find_elements: (a) => this.find_elements(a),
      list_page_items: (a) => this.list_page_items(a),
      refresh_page_state: (a) => this.refresh_page_state(a),
      click_element: (a) => this.click_element(a),
      type_text: (a) => this.type_text(a),
      press_key: (a) => this.press_key(a),
      control_media: (a) => this.control_media(a),
      inspect_ax_tree: (a) => this.inspect_ax_tree(a),
      act_on_ax_node: (a) => this.act_on_ax_node(a),
      capture_viewport: (a) => this.capture_viewport(a),
      click_at: (a) => this.click_at(a),
      hover_at: (a) => this.hover_at(a),
      type_focused: (a) => this.type_focused(a),
      scroll_page: (a) => this.scroll_page(a),
    };

    return await executeSkill({
      skillId: skill_id,
      params,
      tabId: tab_id,
      dispatcher,
      registry: this.skillRegistry,
      policy: this.policy,
      confirmationId: confirmation_id,
    });
  }
}
