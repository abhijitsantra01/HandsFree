import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  DEFAULT_CONFIG,
  NON_LATIN_RESPONSE_LANGUAGES,
  SUPPORTED_RESPONSE_LANGUAGES,
  getResponseLanguageName,
  normalizeResponseLanguage,
} from "../core/config.js";
import {
  buildLanguageDirective,
  buildSystemInstruction,
  evaluateGoalStartIntent,
  evaluateSearchIntent,
} from "../voice/live_protocol.js";
import { GoalRunner, buildGoalPlannerPrompt } from "../core/goal_runner.js";
import {
  buildRawCodeRequestBody,
  buildWorkerRequestBody,
} from "../core/complex_worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");

test("SUPPORTED_RESPONSE_LANGUAGES registry, default config, and invalid fallback", () => {
  assert.equal(DEFAULT_CONFIG.responseLanguage, "auto");
  const expectedCodes = [
    "auto",
    "en",
    "hi",
    "bn",
    "ta",
    "te",
    "kn",
    "mr",
    "gu",
    "ml",
    "pa",
    "es",
    "fr",
    "de",
    "ja",
  ];
  assert.deepEqual(
    SUPPORTED_RESPONSE_LANGUAGES.map((entry) => entry.code),
    expectedCodes
  );

  assert.equal(normalizeResponseLanguage("hi"), "hi");
  assert.equal(normalizeResponseLanguage("BN"), "bn");
  assert.equal(normalizeResponseLanguage(" kn "), "kn");
  assert.equal(normalizeResponseLanguage("unknown"), "auto");
  assert.equal(normalizeResponseLanguage(""), "auto");
  assert.equal(normalizeResponseLanguage(null), "auto");
  assert.equal(getResponseLanguageName("hi"), "Hindi");
  assert.equal(getResponseLanguageName("bn"), "Bengali");
  assert.equal(getResponseLanguageName("ja"), "Japanese");
  assert.equal(getResponseLanguageName("invalid"), "Auto");

  for (const code of ["hi", "bn", "ta", "te", "kn", "mr", "gu", "ml", "pa", "ja"]) {
    assert.ok(NON_LATIN_RESPONSE_LANGUAGES.has(code), `Expected ${code} to be non-Latin`);
  }
  for (const code of ["auto", "en", "es", "fr", "de"]) {
    assert.ok(!NON_LATIN_RESPONSE_LANGUAGES.has(code), `Expected ${code} not to be non-Latin`);
  }
});

test("buildSystemInstruction injects DEFAULT RESPONSE LANGUAGE directive cleanly", () => {
  const autoPrompt = buildSystemInstruction({ responseLanguage: "auto" });
  assert.ok(autoPrompt.includes("Reply in the same language the user speaks."));
  assert.ok(!autoPrompt.includes("DEFAULT RESPONSE LANGUAGE:"));

  const hiPrompt = buildSystemInstruction({ responseLanguage: "hi" });
  assert.ok(hiPrompt.includes("DEFAULT RESPONSE LANGUAGE:"));
  assert.ok(hiPrompt.includes("natural, everyday Hindi by default"));
  assert.ok(hiPrompt.includes("Keep all tool names, tool arguments, URLs, and element IDs strictly in English/exact page format."));

  const bnPrompt = buildSystemInstruction({ responseLanguage: "bn" });
  assert.ok(bnPrompt.includes("natural, everyday Bengali by default"));

  const enPrompt = buildSystemInstruction({ responseLanguage: "en" });
  assert.ok(enPrompt.includes("natural, everyday English by default"));

  const invalidDirective = buildLanguageDirective("xx-bad");
  assert.equal(invalidDirective, "Reply in the same language the user speaks.");
});

test("evaluateSearchIntent allows genuine multi-word non-Latin queries only when matching language selected", () => {
  const searchArgs = { url: "https://www.google.com/search?q=test" };

  // Valid multi-word Indic & Japanese queries allowed when non-Latin responseLanguage is active
  const hiOk = evaluateSearchIntent("आज का मौसम कैसा है", "create_new_tab", searchArgs, {
    hasVerifiedUserSpeechInTurn: true,
    responseLanguage: "hi",
  });
  assert.equal(hiOk.allowed, true);
  assert.equal(hiOk.reason, "non_latin_language_query");

  const bnOk = evaluateSearchIntent("কলকাতার আজকের খবর", "create_new_tab", searchArgs, {
    hasVerifiedUserSpeechInTurn: true,
    responseLanguage: "bn",
  });
  assert.equal(bnOk.allowed, true);

  const knOk = evaluateSearchIntent("ಬೆಂಗಳೂರು ಹವಾಮಾನ ಮಾಹಿತಿ", "web_search", {}, {
    hasVerifiedUserSpeechInTurn: true,
    responseLanguage: "kn",
  });
  assert.equal(knOk.allowed, true);

  // When responseLanguage is "auto", isolated non-Latin fragments without '?' remain blocked
  const autoBlocked = evaluateSearchIntent("आज का मौसम", "create_new_tab", searchArgs, {
    hasVerifiedUserSpeechInTurn: true,
    responseLanguage: "auto",
  });
  assert.equal(autoBlocked.allowed, false);
  assert.equal(autoBlocked.reason, "non_latin_fragment");

  // Single-word, empty, punctuation-only, and unverified audio remain strictly blocked
  assert.equal(
    evaluateSearchIntent("मौसम", "create_new_tab", searchArgs, {
      hasVerifiedUserSpeechInTurn: true,
      responseLanguage: "hi",
    }).allowed,
    false
  );
  assert.equal(
    evaluateSearchIntent("... !!! ???", "create_new_tab", searchArgs, {
      hasVerifiedUserSpeechInTurn: true,
      responseLanguage: "hi",
    }).allowed,
    false
  );
  assert.equal(
    evaluateSearchIntent("", "create_new_tab", searchArgs, {
      hasVerifiedUserSpeechInTurn: true,
      responseLanguage: "bn",
    }).allowed,
    false
  );
  assert.equal(
    evaluateSearchIntent("आज का मौसम कैसा है", "create_new_tab", searchArgs, {
      hasVerifiedUserSpeechInTurn: false,
      responseLanguage: "hi",
    }).allowed,
    false
  );
  assert.equal(
    evaluateSearchIntent("123 456", "create_new_tab", searchArgs, {
      hasVerifiedUserSpeechInTurn: true,
      responseLanguage: "hi",
    }).allowed,
    false
  );

  // Goal start intent also supports non-Latin multi-word requests while blocking noise
  assert.equal(
    evaluateGoalStartIntent("बेंगलुरु से दिल्ली फ्लाइट बुक करो", "delegate_complex_task", { goal_action: "start" }, {
      hasVerifiedUserSpeechInTurn: true,
      responseLanguage: "hi",
    }).allowed,
    true
  );
  assert.equal(
    evaluateGoalStartIntent("123 456 789", "delegate_complex_task", { goal_action: "start" }, {
      hasVerifiedUserSpeechInTurn: true,
      responseLanguage: "hi",
    }).allowed,
    false
  );
  assert.equal(
    evaluateGoalStartIntent("फ्लाइट बुक", "delegate_complex_task", { goal_action: "start" }, {
      hasVerifiedUserSpeechInTurn: true,
      responseLanguage: "hi",
    }).allowed,
    false
  );
});

test("buildGoalPlannerPrompt, GoalRunner, and complex_worker honor responseLanguage", async () => {
  const autoPrompt = buildGoalPlannerPrompt({ goal: "Book a flight", responseLanguage: "auto" });
  assert.ok(!autoPrompt.systemInstruction.includes("OUTPUT LANGUAGE:"));

  const hiPrompt = buildGoalPlannerPrompt({ goal: "Book a flight", responseLanguage: "hi" });
  assert.ok(hiPrompt.systemInstruction.includes("OUTPUT LANGUAGE:"));
  assert.ok(hiPrompt.systemInstruction.includes("Keep all JSON keys, action types (click, type, select_dropdown, ask_user, done, etc.), and page selectors strictly in English."));
  assert.ok(hiPrompt.systemInstruction.includes("in natural Hindi."));

  // GoalRunner persists normalized responseLanguage and passes it to plannerFn
  let capturedSystem = "";
  const runner = new GoalRunner({
    stepDelayMs: 0,
    getApiKey: async () => "test-key",
    adapters: {
      observe: async () => ({
        url: "https://example.com",
        title: "Example",
        top_actions: [{ uid: "sd_1", role: "button", name: "Go" }],
      }),
      executeAction: async () => ({ ok: true }),
    },
    plannerFn: async (req) => {
      capturedSystem = req.systemInstruction;
      return {
        ok: true,
        model: "gemini-helium",
        tier: 1,
        text: JSON.stringify({ action: "done", summary: "हो गया" }),
      };
    },
  });
  const startRes = await runner.start({
    goal: "Test goal",
    tabId: 1,
    responseLanguage: "hi",
  });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.state.responseLanguage, "hi");
  await runner.waitForIdle();
  assert.ok(capturedSystem.includes("in natural Hindi."));
  assert.equal(runner.getStatus().responseLanguage, "hi");

  // Invalid language normalizes back to "auto"
  const invalidStart = await runner.start({
    goal: "Test goal 2",
    tabId: 1,
    responseLanguage: "zz-nope",
  });
  assert.equal(invalidStart.state.responseLanguage, "auto");
  await runner.waitForIdle();

  // complex_worker honors responseLanguage for both text/table and raw-code workers
  const workerAuto = buildWorkerRequestBody({ task: "Summarize", responseLanguage: "auto" });
  assert.ok(!workerAuto.systemInstruction.parts[0].text.includes("OUTPUT LANGUAGE:"));

  const workerKn = buildWorkerRequestBody({ task: "Summarize", responseLanguage: "kn" });
  assert.ok(workerKn.systemInstruction.parts[0].text.includes("OUTPUT LANGUAGE:"));
  assert.ok(workerKn.systemInstruction.parts[0].text.includes("in natural Kannada"));

  const codeBn = buildRawCodeRequestBody({ prompt: "Make a button", language: "html", responseLanguage: "bn" });
  assert.ok(codeBn.systemInstruction.parts[0].text.includes("OUTPUT LANGUAGE:"));
  assert.ok(codeBn.systemInstruction.parts[0].text.includes("Write the <SUMMARY> text in natural Bengali"));
});

test("setup.html, setup.js, background.js, and offscreen.js wire responseLanguage end-to-end", async () => {
  const setupHtml = await readFile(path.join(EXT_ROOT, "setup.html"), "utf8");
  const setupJs = await readFile(path.join(EXT_ROOT, "setup.js"), "utf8");
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");

  assert.ok(setupHtml.includes('id="responseLanguageSelect"'));
  assert.ok(setupHtml.includes("Response Language"));
  assert.ok(setupHtml.includes("Default language for HandsFree voice replies, Reply Pill text, and task updates."));
  for (const entry of SUPPORTED_RESPONSE_LANGUAGES) {
    assert.ok(setupHtml.includes(`value="${entry.code}"`), `Missing option value=${entry.code} in setup.html`);
  }

  assert.ok(setupJs.includes('document.getElementById("responseLanguageSelect")'));
  assert.ok(setupJs.includes("normalizeResponseLanguage("));
  assert.ok(setupJs.includes("persistVoiceSettings({ responseLanguage })"));
  assert.ok(setupJs.includes("changes.responseLanguage"));

  assert.ok(bgSrc.includes("raw.responseLanguage"));
  assert.ok(bgSrc.includes("forwardConfig.responseLanguage = cfg.responseLanguage"));
  assert.ok(bgSrc.includes("responseLanguage: cfg.responseLanguage"));
  assert.ok(bgSrc.includes("responseLanguage: normalizeResponseLanguage(cfg.responseLanguage)"));
  assert.ok(bgSrc.includes("needsClarification: true"));

  assert.ok(offscreenSrc.includes("let activeResponseLanguage = \"auto\";"));
  assert.ok(offscreenSrc.includes("responseLanguage: activeResponseLanguage"));
  assert.ok(offscreenSrc.includes("[HandsFree Language"));
  assert.ok(offscreenSrc.includes("sessionManager.state === SessionState.LISTENING"));
});
