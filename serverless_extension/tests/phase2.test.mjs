import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  dispatchCommand,
  initLocalBridge,
  isBridgeReady,
  resetLocalBridge,
} from "../core/local_bridge.js";
import { GraphManager } from "../core/environment/graph_manager.js";
import { EventHandler } from "../core/environment/event_handler.js";
import { SkillRegistry } from "../skills/registry.js";
import { SkillRunner } from "../skills/runner.js";
import { PermissionTier, PolicyEngine } from "../core/tools/policy.js";
import { BrowserTools } from "../core/tools/browser_tools.js";
import { PageTools } from "../core/tools/page_tools.js";
import { ToolRegistry, buildFunctionDeclarations } from "../voice/tool_registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");

async function fsLoadJson(relativePath) {
  const fullPath = path.join(EXT_ROOT, relativePath);
  return JSON.parse(await readFile(fullPath, "utf8"));
}

test("SkillRegistry loads all 4 builtin JSON files (21 total: 14 runnable + 7 hint)", async () => {
  const registry = new SkillRegistry({ loadJson: fsLoadJson });
  await registry.init();

  assert.equal(registry.skills.length, 21);
  assert.equal(registry.getRunnableSkills().length, 14);
  assert.equal(registry.getHintSkills().length, 7);

  const ytSkills = registry.getSkillsForUrl("https://www.youtube.com/watch?v=abc", 10);
  assert.equal(ytSkills[0].domain, "youtube.com");
  assert.ok(ytSkills.some((s) => s.id === "yt_minimize"));
  assert.ok(ytSkills.some((s) => s.id === "universal_back"));

  const ghSkills = registry.getSkillsForUrl("https://github.com/openai/openai-node", 10);
  assert.equal(ghSkills[0].domain, "github.com");
  assert.ok(ghSkills.some((s) => s.id === "gh_search"));

  const sheetsSkills = registry.getSkillsForUrl("https://docs.google.com/spreadsheets/d/123/edit", 10);
  assert.equal(sheetsSkills[0].domain, "docs.google.com/spreadsheets");
  assert.ok(sheetsSkills.some((s) => s.id === "sheets_jump_a1"));

  const univSkills = registry.getSkillsForUrl("https://example.org/hello", 10);
  assert.ok(univSkills.every((s) => s.domain === "universal"));

  const hints = registry.formatCompactHints("https://www.youtube.com/watch?v=abc");
  assert.ok(hints.length > 0);
  assert.ok(hints[0].startsWith("[yt_"));
});

test("SkillRunner executes multi-step deterministic skill via mocked local_bridge", async () => {
  const calls = [];
  const registry = {
    getSkill(id) {
      if (id === "test_multi") {
        return {
          id: "test_multi",
          domain: "example.com",
          match_patterns: ["example.com"],
          trigger: "multi step",
          hint: "focus then enter",
          steps: [
            { tool: "press_key", args: { key: "/" } },
            { tool: "type_focused", args: { text: "{query}", press_enter: true } },
          ],
          source: "builtin",
          verified_count: 1,
        };
      }
      return null;
    },
  };
  const policy = new PolicyEngine();
  const gm = new GraphManager();
  const eh = new EventHandler(gm);
  eh.handleEvent("browser_snapshot", {
    active_window_id: 1,
    active_tab_id: 1,
    windows: {
      1: {
        window_id: 1,
        focused: true,
        tabs: {
          1: {
            tab_id: 1,
            window_id: 1,
            index: 0,
            title: "Example",
            url: "https://example.com/",
            active: true,
            status: "complete",
            restricted: false,
            last_updated_ms: 1000,
          },
        },
      },
    },
  });

  resetLocalBridge();
  initLocalBridge({
    onCommand: async (action, params) => {
      calls.push({ action, params });
      return { success: true, error_code: null, error_message: null, data: { action } };
    },
    onEvent: (name, payload, tabId) => eh.handleEvent(name, payload, tabId),
  });

  const bridge = { dispatchCommand, isBridgeReady };
  const pageTools = new PageTools({ graphManager: gm, bridge, policy, skillRegistry: registry });
  const runner = new SkillRunner({ registry, policy, dispatcher: pageTools });

  const res = await runner.run("test_multi", { params: { query: "hello" }, tabId: 1 });
  assert.equal(res.success, true);
  assert.equal(res.completed_steps, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].action, "press_key");
  assert.equal(calls[1].action, "type_focused");
  assert.equal(calls[1].params.text, "hello");
  assert.equal(calls[1].params.press_enter, true);
});

test("PolicyEngine enforces Tier-3 confirmation and ToolRegistry handles confirm_action", async () => {
  const closedCalls = [];
  const gm = new GraphManager();
  const eh = new EventHandler(gm);
  eh.handleEvent("browser_snapshot", {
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
            title: "Tab A",
            url: "https://a.example.com/",
            active: true,
            status: "complete",
            restricted: false,
            last_updated_ms: 1000,
          },
          11: {
            tab_id: 11,
            window_id: 1,
            index: 1,
            title: "Tab B",
            url: "https://b.example.com/",
            active: false,
            status: "complete",
            restricted: false,
            last_updated_ms: 1000,
          },
        },
      },
    },
  });
  eh.handleEvent(
    "page_snapshot",
    {
      url: "https://a.example.com/",
      title: "Tab A",
      doc_id: "doc_1",
      nav_gen: 1,
      elements: {
        sd_1_1: {
          uid: "sd_1_1",
          nav_gen: 1,
          tag: "button",
          role: "button",
          name: "Delete account",
          visible: true,
          enabled: true,
          in_main: true,
          last_updated_ms: 1000,
        },
      },
      last_updated_ms: 1000,
    },
    10
  );

  resetLocalBridge();
  initLocalBridge({
    onCommand: async (action, params) => {
      closedCalls.push({ action, params });
      return { success: true, data: { action, params } };
    },
    onEvent: (name, payload, tabId) => eh.handleEvent(name, payload, tabId),
  });

  const policy = new PolicyEngine();
  assert.equal(policy.classifyAction("get_tab_count"), PermissionTier.TIER_0_READ);
  assert.equal(policy.classifyAction("switch_tab"), PermissionTier.TIER_1_SAFE_NAV);
  assert.equal(policy.classifyAction("close_tab", { tabCount: 1 }), PermissionTier.TIER_3_HIGH_RISK);
  assert.equal(policy.classifyAction("close_tab", { tabCount: 2 }), PermissionTier.TIER_3_HIGH_RISK);

  const bridge = { dispatchCommand, isBridgeReady };
  const browserTools = new BrowserTools({ graphManager: gm, bridge, policy });
  const pageTools = new PageTools({ graphManager: gm, bridge, policy });
  const toolRegistry = new ToolRegistry({ browserTools, pageTools });

  const blocked = await toolRegistry.dispatch("click_element", { uid: "sd_1_1" });
  assert.equal(blocked.status, "confirmation_required");
  assert.equal(blocked.requiresConfirmation, true);
  assert.equal(blocked.voiceMode, "speak");
  assert.ok(blocked.confirmation_id.startsWith("conf_"));
  assert.equal(closedCalls.length, 0);

  // close_tab (even single tab) must require confirmation
  const closeBlocked = await toolRegistry.dispatch("close_tab", { tab_id: 10 });
  assert.equal(closeBlocked.status, "confirmation_required");
  assert.equal(closeBlocked.requiresConfirmation, true);
  assert.equal(closeBlocked.voiceMode, "speak");

  const confirmed = await toolRegistry.dispatch("confirm_action", {
    confirmation_id: blocked.confirmation_id,
  });
  assert.equal(confirmed.status, "ok");
  assert.equal(closedCalls.length, 1);
  assert.equal(closedCalls[0].action, "click_element");

  // Single-use token must fail if reused
  const reused = await toolRegistry.dispatch("confirm_action", {
    confirmation_id: blocked.confirmation_id,
  });
  assert.equal(reused.status, "error");
  assert.equal(reused.error_code, "ERR_PERMISSION_DENIED");
});

test("ToolRegistry exports all 35 Gemini Live declarations and dispatches tools", async () => {
  const decls = buildFunctionDeclarations("BLOCKING");
  assert.equal(decls.length, 35);
  const names = new Set(decls.map((d) => d.name));
  assert.equal(names.size, 35);
  assert.ok(names.has("cancel_active_task"));
  assert.ok(names.has("delegate_complex_task"));
  assert.ok(names.has("write_code"));
  assert.ok(names.has("read_code_lines"));
  assert.ok(names.has("edit_code_lines"));
  assert.ok(names.has("sheets_write_data"));
  assert.ok(names.has("workspace_find_replace"));
  for (const d of decls) {
    assert.equal(typeof d.name, "string");
    assert.equal(typeof d.description, "string");
    assert.equal(d.behavior, "BLOCKING");
    assert.equal(d.parameters.type, "OBJECT");
  }

  let stopped = false;
  let slept = false;
  let capturedViewport = null;

  const registry = new SkillRegistry({ loadJson: fsLoadJson });
  await registry.init();
  const gm = new GraphManager({ skillRegistry: registry });
  const eh = new EventHandler(gm);
  eh.handleEvent("browser_snapshot", {
    active_window_id: 1,
    active_tab_id: 7,
    windows: {
      1: {
        window_id: 1,
        focused: true,
        tabs: {
          7: {
            tab_id: 7,
            window_id: 1,
            index: 0,
            title: "YouTube",
            url: "https://www.youtube.com/watch?v=123",
            active: true,
            status: "complete",
            restricted: false,
            last_updated_ms: 1000,
          },
        },
      },
    },
  });

  resetLocalBridge();
  initLocalBridge({
    onCommand: async (action, params) => {
      if (action === "capture_viewport") {
        return {
          success: true,
          data: { image_base64: "AAAA", mime_type: "image/jpeg", width: 100, height: 100 },
        };
      }
      return { success: true, data: { action, params } };
    },
    onEvent: (name, payload, tabId) => eh.handleEvent(name, payload, tabId),
  });

  const policy = new PolicyEngine();
  const bridge = { dispatchCommand, isBridgeReady };
  const browserTools = new BrowserTools({ graphManager: gm, bridge, policy });
  const pageTools = new PageTools({ graphManager: gm, bridge, policy, skillRegistry: registry });
  const toolRegistry = new ToolRegistry({
    browserTools,
    pageTools,
    onStopListening: () => {
      stopped = true;
    },
    onEnterSleep: () => {
      slept = true;
    },
    onViewportCaptured: (data) => {
      capturedViewport = data;
    },
  });

  const tabCount = await toolRegistry.dispatch("get_tab_count", {});
  assert.equal(tabCount.status, "ok");
  assert.equal(tabCount.count, 1);
  assert.equal(tabCount.voiceMode, "speak");

  const skillRes = await toolRegistry.dispatch("run_skill", { skill_id: "yt_minimize" });
  assert.equal(skillRes.status, "ok");
  assert.equal(skillRes.completed_steps, 1);
  assert.equal(skillRes.voiceMode, "silent");

  const scrollRes = await toolRegistry.dispatch("scroll_page", { direction: "down" });
  assert.equal(scrollRes.status, "ok");
  assert.equal(scrollRes.voiceMode, "silent");

  const mediaRes = await toolRegistry.dispatch("control_media", { action: "fullscreen" });
  assert.equal(mediaRes.status, "ok");
  assert.equal(mediaRes.voiceMode, "silent");

  const shotRes = await toolRegistry.dispatch("capture_viewport", {});
  assert.equal(shotRes.status, "ok");
  assert.equal(shotRes.voiceMode, "speak");
  assert.equal(capturedViewport.mime_type, "image/jpeg");

  const stopRes = await toolRegistry.dispatch("stop_listening", {});
  assert.equal(stopRes.status, "listening_stopped");
  assert.equal(stopped, true);

  const sleepRes = await toolRegistry.dispatch("enter_sleep", {});
  assert.equal(sleepRes.status, "entering_deep_sleep");
  assert.equal(slept, true);
});

test("create_new_tab immediately syncs active tab so navigate_to_url and go back target the new tab", async () => {
  const dispatched = [];
  const gm = new GraphManager();
  const eh = new EventHandler(gm);
  eh.handleEvent("browser_snapshot", {
    active_window_id: 1,
    active_tab_id: 1,
    windows: {
      1: {
        window_id: 1,
        focused: true,
        tabs: {
          1: {
            tab_id: 1,
            window_id: 1,
            index: 0,
            title: "Original",
            url: "https://example.com/",
            active: true,
            status: "complete",
            restricted: false,
            last_updated_ms: 1000,
          },
        },
      },
    },
  });

  resetLocalBridge();
  initLocalBridge({
    onCommand: async (action, params) => {
      dispatched.push({ action, params });
      if (action === "create_new_tab") {
        return {
          success: true,
          data: { tab_id: 99, window_id: 1, url: params.url },
        };
      }
      return { success: true, data: { action, ...params } };
    },
    onEvent: (name, payload, tabId) => eh.handleEvent(name, payload, tabId),
  });

  const policy = new PolicyEngine();
  const bridge = { dispatchCommand, isBridgeReady };
  const browserTools = new BrowserTools({ graphManager: gm, bridge, policy });

  // Single-step direct search in a new tab
  const searchUrl = "https://www.google.com/search?q=instagram";
  const created = await browserTools.create_new_tab({ url: searchUrl, active: true });
  assert.equal(created.success, true);
  assert.equal(created.data.tab_id, 99);
  assert.equal(gm.getActiveTab().tab_id, 99);
  assert.equal(gm.getActiveTab().domain, "www.google.com");

  // Follow-up navigation updates the NEW tab in place (preserving history)
  const nav = await browserTools.navigate_to_url({ url: "https://www.instagram.com" });
  assert.equal(nav.success, true);
  assert.equal(dispatched[1].action, "navigate_to_url");
  assert.equal(dispatched[1].params.tab_id, 99);

  // Follow-up go back targets the NEW tab (tab 99), not tab 1
  const back = await browserTools.navigate_history({ action: "back" });
  assert.equal(back.success, true);
  assert.equal(dispatched[2].action, "navigate_history");
  assert.equal(dispatched[2].params.tab_id, 99);
  assert.equal(dispatched[2].params.action, "back");
});
