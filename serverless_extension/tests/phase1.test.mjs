import assert from "node:assert/strict";
import test from "node:test";

import {
  SUPPORTED_COMMANDS,
  SUPPORTED_EVENTS,
  dispatchCommand,
  initLocalBridge,
  isBridgeReady,
  resetLocalBridge,
  sendLocalEvent,
} from "../core/local_bridge.js";
import { GraphManager } from "../core/environment/graph_manager.js";
import { EventHandler } from "../core/environment/event_handler.js";

test("local_bridge supports all 18 commands and 9 events", () => {
  assert.equal(SUPPORTED_COMMANDS.size, 18);
  assert.equal(SUPPORTED_EVENTS.size, 9);
});

test("local_bridge round-trip command, event delivery, unsupported, and timeout", async () => {
  resetLocalBridge();
  assert.equal(isBridgeReady(), false);

  const uninitRes = await dispatchCommand("get_tab_count", {});
  assert.equal(uninitRes.success, false);
  assert.equal(uninitRes.error_code, "ERR_TIMEOUT");

  const receivedEvents = [];
  initLocalBridge({
    onCommand: async (action, params) => {
      if (action === "switch_tab") {
        return { success: true, error_code: null, error_message: null, data: { tab_id: params.tab_id } };
      }
      if (action === "refresh_page_state") {
        await new Promise((r) => setTimeout(r, 80));
        return { success: true, data: {} };
      }
      return { success: false, error_code: "ERR_PERMISSION_DENIED", error_message: "Unexpected" };
    },
    onEvent: (eventName, payload, tabId) => {
      receivedEvents.push({ eventName, payload, tabId });
    },
  });

  assert.equal(isBridgeReady(), true);

  const okRes = await dispatchCommand("switch_tab", { tab_id: 42 });
  assert.equal(okRes.success, true);
  assert.equal(okRes.data.tab_id, 42);
  assert.match(okRes.request_id, /^req_/);

  const badCmd = await dispatchCommand("nonexistent_cmd", {});
  assert.equal(badCmd.success, false);
  assert.equal(badCmd.error_code, "ERR_PERMISSION_DENIED");

  const timeoutRes = await dispatchCommand("refresh_page_state", { tab_id: 1 }, { timeoutMs: 20 });
  assert.equal(timeoutRes.success, false);
  assert.equal(timeoutRes.error_code, "ERR_TIMEOUT");

  const sent = sendLocalEvent("tab_activated", { tab_id: 42, window_id: 1 });
  assert.equal(sent, true);
  assert.equal(receivedEvents.length, 1);
  assert.equal(receivedEvents[0].eventName, "tab_activated");

  const rejected = sendLocalEvent("unknown_event", {});
  assert.equal(rejected, false);
});

test("GraphManager + EventHandler handle all 9 events accurately", () => {
  const gm = new GraphManager();
  const eh = new EventHandler(gm);

  // 1. browser_snapshot
  assert.equal(
    eh.handleEvent("browser_snapshot", {
      profile_id: "test-profile",
      active_window_id: 1,
      active_tab_id: 10,
      windows: {
        1: {
          window_id: 1,
          focused: true,
          tabs: {
            10: {
              tab_id: 10,
              window_id: 1,
              index: 0,
              title: "Example Home",
              url: "https://example.com/?token=secret#hash",
              active: true,
              status: "complete",
              restricted: false,
              last_updated_ms: 1000,
            },
          },
        },
      },
    }).ok,
    true
  );
  assert.deepEqual(gm.getTabCount(), { count: 1, windows: 1 });
  assert.equal(gm.getActiveTab().domain, "example.com");

  // 2. tab_created
  assert.equal(
    eh.handleEvent("tab_created", {
      tab_id: 11,
      window_id: 1,
      index: 1,
      title: "Docs",
      url: "https://docs.example.com/",
      active: false,
      status: "complete",
      restricted: false,
      last_updated_ms: 1010,
    }).ok,
    true
  );
  assert.deepEqual(gm.getTabCount(), { count: 2, windows: 1 });

  // 3. tab_updated
  assert.equal(
    eh.handleEvent("tab_updated", {
      tab_id: 11,
      window_id: 1,
      index: 1,
      title: "Docs Updated",
      url: "https://docs.example.com/guide",
      active: false,
      status: "complete",
      restricted: false,
      last_updated_ms: 1020,
    }).ok,
    true
  );
  assert.equal(gm.getAllTabs().find((t) => t.tab_id === 11).title, "Docs Updated");

  // 4. tab_activated
  assert.equal(eh.handleEvent("tab_activated", { tab_id: 11, window_id: 1 }).ok, true);
  assert.equal(gm.getActiveTab().tab_id, 11);

  // 5. page_snapshot (with password redaction)
  assert.equal(
    eh.handleEvent(
      "page_snapshot",
      {
        url: "https://docs.example.com/guide",
        title: "Docs Guide",
        doc_id: "doc_1",
        nav_gen: 2,
        headings: ["Getting Started"],
        text_excerpt: "Welcome to the docs.",
        elements: {
          sd_2_1: {
            uid: "sd_2_1",
            nav_gen: 2,
            tag: "input",
            role: "textbox",
            name: "Search docs",
            input_type: "search",
            visible: true,
            enabled: true,
            in_main: true,
            last_updated_ms: 1030,
          },
          sd_2_2: {
            uid: "sd_2_2",
            nav_gen: 2,
            tag: "input",
            role: "textbox",
            name: "Password",
            input_type: "password",
            visible: true,
            enabled: true,
            in_main: true,
            last_updated_ms: 1030,
          },
        },
        last_updated_ms: 1030,
      },
      11
    ).ok,
    true
  );
  assert.equal(gm.graph.pages[11].elements.sd_2_2.sensitive, true);
  assert.equal(gm.graph.pages[11].elements.sd_2_2.redacted_value, "[REDACTED]");
  assert.equal(gm.findElements("search", { tabId: 11 })[0].uid, "sd_2_1");

  // Stale nav_gen snapshot must be rejected
  assert.equal(
    eh.handleEvent(
      "page_snapshot",
      { url: "https://docs.example.com/guide", doc_id: "doc_1", nav_gen: 1, last_updated_ms: 1040 },
      11
    ).ok,
    false
  );

  // 6. page_diff
  assert.equal(
    eh.handleEvent(
      "page_diff",
      {
        hasChanges: true,
        doc_id: "doc_1",
        nav_gen: 2,
        url: "https://docs.example.com/guide",
        title: "Docs Guide",
        added: [
          {
            uid: "sd_2_3",
            nav_gen: 2,
            tag: "button",
            role: "button",
            name: "Submit feedback",
            visible: true,
            enabled: true,
            in_main: true,
            last_updated_ms: 1050,
          },
        ],
        updated: [],
        removed: ["sd_2_2"],
        last_updated_ms: 1050,
      },
      11
    ).ok,
    true
  );
  assert.equal("sd_2_2" in gm.graph.pages[11].elements, false);
  assert.equal("sd_2_3" in gm.graph.pages[11].elements, true);
  assert.equal(gm.getPageSummary(11).top_actions.length, 2);

  // 7. tab_removed (cascades PageState cleanup)
  assert.equal(eh.handleEvent("tab_removed", { tab_id: 11, window_id: 1, is_window_closing: false }).ok, true);
  assert.equal(11 in gm.graph.pages, false);
  assert.deepEqual(gm.getTabCount(), { count: 1, windows: 1 });

  // 8. window_focus_changed (ignores -1)
  eh.handleEvent("tab_created", {
    tab_id: 20,
    window_id: 2,
    index: 0,
    title: "Window 2 Tab",
    url: "https://second.example.com/",
    active: true,
    status: "complete",
    restricted: false,
    last_updated_ms: 1060,
  });
  assert.equal(eh.handleEvent("window_focus_changed", { window_id: -1 }).ok, true);
  assert.equal(gm.graph.active_window_id, 1);
  assert.equal(eh.handleEvent("window_focus_changed", { window_id: 2 }).ok, true);
  assert.equal(gm.graph.active_window_id, 2);
  assert.equal(gm.getActiveTab().tab_id, 20);

  // 9. window_removed
  assert.equal(eh.handleEvent("window_removed", { window_id: 2 }).ok, true);
  assert.deepEqual(gm.getTabCount(), { count: 1, windows: 1 });
  assert.equal(gm.graph.active_window_id, 1);
});
