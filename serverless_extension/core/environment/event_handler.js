/**
 * SkyDiveLite Serverless — Deterministic Event Router
 * 1-to-1 JS port of backend/environment/event_handler.py.
 */

import {
  normalizeBrowserSnapshot,
  normalizePageDiff,
  normalizePageSnapshot,
  normalizeTabNode,
} from "./models.js";

export class EventHandler {
  constructor(graphManager) {
    this.graphManager = graphManager;
  }

  /**
   * Handle an event either as handleEvent(eventName, payload, tabId) or handleEvent({ event_name, payload, tab_id }).
   */
  handleEvent(eventOrName, payloadArg = null, tabIdArg = null) {
    let eventName;
    let payload;
    let tabId;

    if (eventOrName && typeof eventOrName === "object") {
      eventName = eventOrName.event_name;
      payload = eventOrName.payload;
      tabId = eventOrName.tab_id ?? null;
    } else {
      eventName = eventOrName;
      payload = payloadArg;
      tabId = tabIdArg;
    }

    if (typeof eventName !== "string" || !eventName.trim()) {
      return { ok: false, event_name: "unknown", error: "Missing or invalid event_name" };
    }
    if (!payload || typeof payload !== "object") {
      return { ok: false, event_name: eventName, error: "Payload must be an object" };
    }

    try {
      return this._dispatch(eventName, payload, tabId);
    } catch (err) {
      console.warn(`[SkyDiveLite:Events] Validation error for '${eventName}':`, err?.message || err);
      return { ok: false, event_name: eventName, error: err?.message || "Validation error" };
    }
  }

  _dispatch(eventName, payload, rawTabId) {
    if (eventName === "browser_snapshot") {
      const model = normalizeBrowserSnapshot(payload);
      this.graphManager.applyBrowserSnapshot(model);
      return { ok: true, event_name: eventName };
    }

    if (eventName === "tab_created" || eventName === "tab_updated") {
      const tab = normalizeTabNode(payload);
      this.graphManager.upsertTab(tab);
      return { ok: true, event_name: eventName };
    }

    if (eventName === "tab_removed") {
      const tabId = Number(payload.tab_id);
      if (!Number.isInteger(tabId)) {
        return { ok: false, event_name: eventName, error: "Missing integer tab_id" };
      }
      const windowId = Number.isInteger(payload.window_id) ? payload.window_id : null;
      this.graphManager.removeTab(tabId, windowId);
      return { ok: true, event_name: eventName };
    }

    if (eventName === "tab_activated") {
      const tabId = Number(payload.tab_id);
      const windowId = Number(payload.window_id);
      if (!Number.isInteger(tabId) || !Number.isInteger(windowId)) {
        return { ok: false, event_name: eventName, error: "Missing integer tab_id or window_id" };
      }
      this.graphManager.setActiveTab(tabId, windowId);
      return { ok: true, event_name: eventName };
    }

    if (eventName === "window_focus_changed") {
      const windowId = Number(payload.window_id);
      if (!Number.isInteger(windowId)) {
        return { ok: false, event_name: eventName, error: "Missing integer window_id" };
      }
      this.graphManager.setFocusedWindow(windowId);
      return { ok: true, event_name: eventName };
    }

    if (eventName === "window_removed") {
      const windowId = Number(payload.window_id);
      if (!Number.isInteger(windowId)) {
        return { ok: false, event_name: eventName, error: "Missing integer window_id" };
      }
      this.graphManager.removeWindow(windowId);
      return { ok: true, event_name: eventName };
    }

    if (eventName === "page_snapshot") {
      const snap = normalizePageSnapshot(payload, rawTabId);
      if (!Number.isInteger(snap.tab_id)) {
        return { ok: false, event_name: eventName, error: "Missing integer tab_id for page_snapshot" };
      }
      const applied = this.graphManager.applyPageSnapshot(snap.tab_id, snap);
      if (!applied) {
        return { ok: false, event_name: eventName, error: "Stale nav_gen rejected" };
      }
      return { ok: true, event_name: eventName };
    }

    if (eventName === "page_diff") {
      const diff = normalizePageDiff(payload, rawTabId);
      if (!Number.isInteger(diff.tab_id)) {
        return { ok: false, event_name: eventName, error: "Missing integer tab_id for page_diff" };
      }
      const applied = this.graphManager.applyPageDiff(diff.tab_id, diff);
      if (!applied) {
        return { ok: false, event_name: eventName, error: "Stale nav_gen or missing baseline page" };
      }
      return { ok: true, event_name: eventName };
    }

    return { ok: false, event_name: eventName, error: `Unknown event_name: ${eventName}` };
  }
}
