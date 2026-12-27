/**
 * SkyDiveLite Serverless — Browser-Level Tools
 * 1-to-1 JS port of backend/tools/browser_tools.py.
 */

export class BrowserTools {
  constructor({ graphManager, bridge, policy }) {
    this.graphManager = graphManager;
    this.bridge = bridge;
    this.policy = policy;
  }

  _hasTab(tabId) {
    return Object.values(this.graphManager.graph.windows || {}).some(
      (win) => win.tabs && tabId in win.tabs
    );
  }

  get_tab_count() {
    return this.graphManager.getTabCount();
  }

  get_all_tabs() {
    return this.graphManager.getAllTabs();
  }

  get_active_tab() {
    return this.graphManager.getActiveTab();
  }

  async switch_tab({ tab_id = null, position = null, query = null } = {}) {
    let resolvedTabId = tab_id;
    const hasPosition = position !== null && position !== undefined && Number.isFinite(Number(position));
    const resolvedPos = hasPosition ? Math.round(Number(position)) : null;

    if ((resolvedTabId === null || resolvedTabId === undefined) && resolvedPos === null && query) {
      const needle = String(query).trim().toLowerCase();
      const match = this.graphManager
        .getAllTabs()
        .find(
          (t) =>
            String(t.title || "").toLowerCase().includes(needle) ||
            String(t.domain || "").toLowerCase().includes(needle)
        );
      if (match) {
        resolvedTabId = match.tab_id;
      }
    }

    if (resolvedTabId === null && resolvedPos === null && !query) {
      return {
        success: false,
        error_code: "ERR_TAB_NOT_FOUND",
        error_message: "No tab_id, position, or query provided for switch_tab.",
      };
    }

    const targetKey =
      resolvedTabId !== null && resolvedTabId !== undefined
        ? `tab:${resolvedTabId}`
        : resolvedPos !== null
          ? `pos:${resolvedPos}`
          : `query:${query}`;
    const decision = this.policy.authorize("switch_tab", { targetKey });
    if (!decision.allowed) {
      return this.policy.toToolDict(decision);
    }

    const params = {};
    if (resolvedTabId !== null && resolvedTabId !== undefined) params.tab_id = resolvedTabId;
    if (resolvedPos !== null) params.position = resolvedPos;
    if (query) params.query = query;
    return await this.bridge.dispatchCommand("switch_tab", params);
  }

  async create_new_tab({ url = null, active = true, force_new = false } = {}) {
    const decision = this.policy.authorize("create_new_tab", {
      url,
      targetKey: `new_tab:${url || ""}`,
    });
    if (!decision.allowed) {
      return this.policy.toToolDict(decision);
    }

    const params = { active: Boolean(active), force_new: Boolean(force_new) };
    if (url !== null && url !== undefined) {
      params.url = url;
    }
    const resp = await this.bridge.dispatchCommand("create_new_tab", params);
    // Keep GraphManager immediately in sync even before async tab events fire.
    if (resp?.success && resp?.data && Number.isInteger(resp.data.tab_id)) {
      const tid = resp.data.tab_id;
      const wid = Number.isInteger(resp.data.window_id)
        ? resp.data.window_id
        : (this.graphManager.graph.active_window_id ?? 1);
      const resolvedUrl = resp.data.url || url || "";
      this.graphManager.upsertTab({
        tab_id: tid,
        window_id: wid,
        index: 0,
        title: resolvedUrl || "New Tab",
        url: resolvedUrl,
        active: Boolean(active),
        status: "loading",
        restricted: /^(chrome|edge|about):/i.test(resolvedUrl),
        last_updated_ms: Date.now(),
      });
      if (active) {
        this.graphManager.graph.active_window_id = wid;
        this.graphManager.setActiveTab(tid, wid);
      }
    }
    return resp;
  }

  async navigate_to_url({ url, tab_id = null } = {}) {
    const targetTabId =
      tab_id !== null && tab_id !== undefined ? tab_id : this.graphManager.graph.active_tab_id;
    if (targetTabId === null || targetTabId === undefined || !this._hasTab(targetTabId)) {
      return {
        success: false,
        error_code: "ERR_TAB_NOT_FOUND",
        error_message: `Tab ${targetTabId} not found.`,
      };
    }

    const decision = this.policy.authorize("navigate_to_url", {
      url,
      targetKey: `nav:${targetTabId}:${url}`,
    });
    if (!decision.allowed) {
      return this.policy.toToolDict(decision);
    }

    const resp = await this.bridge.dispatchCommand("navigate_to_url", { tab_id: targetTabId, url });
    if (resp?.success && resp?.data) {
      const existingWin = Object.values(this.graphManager.graph.windows || {}).find(
        (w) => w.tabs && targetTabId in w.tabs
      );
      if (existingWin?.tabs?.[targetTabId]) {
        existingWin.tabs[targetTabId].url = resp.data.url || url;
        existingWin.tabs[targetTabId].last_updated_ms = Date.now();
      }
    }
    return resp;
  }

  async navigate_history({ action, tab_id = null } = {}) {
    const actionNorm = String(action || "").trim().toLowerCase();
    if (!["back", "forward", "reload"].includes(actionNorm)) {
      return {
        success: false,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: `Unsupported history action '${action}'. Allowed: ['back', 'forward', 'reload'].`,
      };
    }

    const targetTabId =
      tab_id !== null && tab_id !== undefined ? tab_id : this.graphManager.graph.active_tab_id;
    if (targetTabId === null || targetTabId === undefined || !this._hasTab(targetTabId)) {
      return {
        success: false,
        error_code: "ERR_TAB_NOT_FOUND",
        error_message: `Tab ${targetTabId} not found.`,
      };
    }

    const decision = this.policy.authorize("navigate_history", {
      targetKey: `history:${targetTabId}:${actionNorm}`,
    });
    if (!decision.allowed) {
      return this.policy.toToolDict(decision);
    }

    return await this.bridge.dispatchCommand("navigate_history", {
      tab_id: targetTabId,
      action: actionNorm,
    });
  }

  async close_tab({ tab_id = null, tab_ids = null, confirmation_id = null } = {}) {
    let targets = [];
    if (Array.isArray(tab_ids)) {
      targets = Array.from(new Set(tab_ids));
    } else if (tab_id !== null && tab_id !== undefined) {
      targets = [tab_id];
    } else if (this.graphManager.graph.active_tab_id !== null) {
      targets = [this.graphManager.graph.active_tab_id];
    }

    if (targets.length === 0 || targets.some((tid) => !this._hasTab(tid))) {
      return {
        success: false,
        error_code: "ERR_TAB_NOT_FOUND",
        error_message: "One or more target tabs were not found.",
      };
    }

    const sortedKey = targets
      .slice()
      .sort((a, b) => a - b)
      .join(",");
    const decision = this.policy.authorize("close_tab", {
      tabCount: targets.length,
      targetKey: `close:${sortedKey}`,
      confirmationId: confirmation_id,
    });
    if (!decision.allowed) {
      return this.policy.toToolDict(decision);
    }

    const params = targets.length > 1 ? { tab_ids: targets } : { tab_id: targets[0] };
    return await this.bridge.dispatchCommand("close_tab", params);
  }
}
