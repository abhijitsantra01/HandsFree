import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { DEFAULT_CONFIG, clampSleepTimeoutSec } from "../core/config.js";
import { classifyVoiceMode } from "../core/tools/policy.js";
import {
  buildClientContentMessage,
  formatContextUpdateText,
} from "../voice/live_protocol.js";
import { SessionState, classifyCloseEvent } from "../voice/session_manager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");

test("manifest.json defines Phase 4 commands, keeps debugger in permissions, no optional_permissions", async () => {
  const manifest = JSON.parse(await readFile(path.join(EXT_ROOT, "manifest.json"), "utf8"));
  assert.ok(manifest.permissions.includes("debugger"));
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.commands["toggle-listening"].suggested_key.default, "Alt+Shift+S");
  assert.equal(manifest.commands["toggle-mute"].suggested_key.default, "Alt+Shift+M");
});

test("DEFAULT_CONFIG includes showOverlay: true, enableCdp: true, voiceResponseEnabled: true, allowInterruption: true, sleepTimeoutSec: 15", () => {
  assert.equal(DEFAULT_CONFIG.showOverlay, true);
  assert.equal(DEFAULT_CONFIG.enableCdp, true);
  assert.equal(DEFAULT_CONFIG.voiceResponseEnabled, true);
  assert.equal(DEFAULT_CONFIG.responseMode, "quiet");
  assert.equal(DEFAULT_CONFIG.allowInterruption, true);
  assert.equal(DEFAULT_CONFIG.sleepTimeoutSec, 15);
  assert.equal(clampSleepTimeoutSec(1), 5);
  assert.equal(clampSleepTimeoutSec(999), 300);
  assert.equal(clampSleepTimeoutSec("20"), 20);
});

test("context update formatting and clientContent message builder work cleanly", () => {
  const text = formatContextUpdateText({
    activeTab: { title: "YouTube Video", domain: "youtube.com" },
    tabCount: 3,
    windowCount: 1,
    siteSkills: ["[yt_minimize] miniplayer -> control_media('minimize')"],
  });
  assert.ok(text.includes("YouTube Video"));
  assert.ok(text.includes("youtube.com"));
  assert.ok(text.includes("3 tab(s)"));
  assert.ok(text.includes("[yt_minimize]"));

  const msg = buildClientContentMessage(text, false);
  assert.deepEqual(msg.clientContent.turnComplete, false);
  assert.equal(msg.clientContent.turns[0].role, "user");
  assert.equal(msg.clientContent.turns[0].parts[0].text, text);
});

test("standby close event produces non-error standby state", () => {
  const info = classifyCloseEvent(1008, "Session idle timeout");
  assert.equal(info.kind, "inactivity_timeout");
  assert.equal(info.nextState, SessionState.STANDBY);
  assert.equal(info.shouldReconnect, false);
});

test("performance safeguards: active-tab observer, RAM graph, and targeted overlay", async () => {
  const contentSrc = await readFile(path.join(EXT_ROOT, "content.js"), "utf8");
  assert.ok(contentSrc.includes("DEBOUNCE_MS = 1000"));
  assert.ok(contentSrc.includes("MAX_WAIT_MS = 2500"));
  assert.ok(!contentSrc.includes("characterData: true"));

  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  assert.ok(bgSrc.includes("let observedTabId = null;"));
  assert.ok(bgSrc.includes("let lastOverlayTabId = null;"));
  assert.ok(bgSrc.includes("PAGE_TOOLS_NEEDING_SNAPSHOT"));
  assert.ok(!bgSrc.includes("Failed to store ${message.type}:"));
});

test("Strict Quiet Mode silences routine actions, preserves speak for errors/confirmations/reads, and normal mode stays brief", () => {
  const ok = { success: true, ok: true, status: "ok" };

  // Quiet mode: routine action tools are silent on success
  for (const tool of [
    "create_new_tab",
    "navigate_to_url",
    "click_element",
    "type_text",
    "scroll_page",
    "control_media",
    "switch_tab",
    "edit_code_lines",
    "workspace_find_replace",
    "cancel_active_task",
  ]) {
    assert.equal(classifyVoiceMode(tool, {}, ok, "quiet"), "silent", `Expected silent for ${tool}`);
  }
  for (const mode of ["update_cell", "update_row", "fill_column", "append_rows", "clear_range", "undo", "write", "append"]) {
    assert.equal(classifyVoiceMode("sheets_write_data", { mode }, ok, "quiet"), "silent");
  }

  // Quiet mode: reads, inspect, errors, warnings, confirmations ALWAYS speak
  assert.equal(classifyVoiceMode("sheets_write_data", { mode: "inspect" }, ok, "quiet"), "speak");
  assert.equal(classifyVoiceMode("get_page_summary", {}, ok, "quiet"), "speak");
  assert.equal(classifyVoiceMode("read_code_lines", {}, ok, "quiet"), "speak");
  assert.equal(classifyVoiceMode("capture_viewport", {}, ok, "quiet"), "speak");
  assert.equal(classifyVoiceMode("close_tab", {}, { status: "confirmation_required", requiresConfirmation: true }, "quiet"), "speak");
  assert.equal(classifyVoiceMode("click_element", {}, { success: false, ok: false }, "quiet"), "speak");
  assert.equal(classifyVoiceMode("sheets_write_data", { mode: "fill_column" }, { ok: true, errorType: "collision_warning" }, "quiet"), "speak");

  // Normal mode preserves brief confirmations
  assert.equal(classifyVoiceMode("create_new_tab", {}, ok, "normal"), "brief");
  assert.equal(classifyVoiceMode("sheets_write_data", { mode: "fill_column" }, ok, "normal"), "brief");
  assert.equal(classifyVoiceMode("edit_code_lines", {}, ok, "normal"), "brief");
});
