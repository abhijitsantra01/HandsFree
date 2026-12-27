import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildFunctionDeclarations } from "../voice/tool_registry.js";
import {
  GOAL_ROUTING_DIRECTIVE,
  buildSystemInstruction,
  evaluateGoalStartIntent,
} from "../voice/live_protocol.js";
import { formatActiveGoalSummary } from "../core/goal_runner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");

test("35-tool invariant preserved and delegate_complex_task carries optional goal_action parameters", () => {
  const decls = buildFunctionDeclarations();
  assert.equal(decls.length, 35);
  const d = decls.find((t) => t.name === "delegate_complex_task");
  assert.ok(d, "delegate_complex_task must exist");
  assert.ok(d.parameters.properties.task, "Legacy task param must stay intact");
  assert.ok(d.parameters.properties.task_type, "Legacy task_type param must stay intact");
  assert.ok(d.parameters.properties.goal_action, "goal_action param must exist");
  assert.ok(d.parameters.properties.goal, "goal param must exist");
  assert.ok(d.parameters.properties.constraints, "constraints param must exist");
  assert.ok(d.parameters.properties.user_reply, "user_reply param must exist");
  assert.equal(d.parameters.required, undefined, "task must not block goal_action calls");
});

test("Zero-token idle prompt: ACTIVE_GOAL omitted when idle and included when active/paused", () => {
  assert.equal(formatActiveGoalSummary({ status: "idle" }), "");
  assert.equal(formatActiveGoalSummary({ status: "completed", goal: "Done" }), "");
  assert.equal(formatActiveGoalSummary({ status: "stopped", goal: "Stopped" }), "");

  const pausedSummary = formatActiveGoalSummary({
    status: "paused_choice",
    step: 4,
    maxSteps: 18,
    goal: "Book 3AC train Bengaluru to Howrah",
    checkpoint: {
      question: "Which train?",
      options: ["Duronto ₹2,150", "Howrah Exp ₹1,890"],
    },
  });
  assert.ok(pausedSummary.startsWith("ACTIVE_GOAL: status=paused_choice"));
  assert.ok(pausedSummary.includes("step=4/18"));
  assert.ok(pausedSummary.includes("Duronto"));

  const idlePrompt = buildSystemInstruction({ activeGoalSummary: "" });
  assert.ok(idlePrompt.includes(GOAL_ROUTING_DIRECTIVE));
  assert.ok(!idlePrompt.includes("ACTIVE_GOAL:"));

  const activePrompt = buildSystemInstruction({ activeGoalSummary: pausedSummary });
  assert.ok(activePrompt.includes(GOAL_ROUTING_DIRECTIVE));
  assert.ok(activePrompt.includes("ACTIVE_GOAL: status=paused_choice"));
});

test("Noise guard blocks phantom goal_action=start while allowing genuine starts, short resumes, and stop", () => {
  // Blocked starts
  assert.equal(
    evaluateGoalStartIntent("Book a train from Bengaluru to Howrah", "delegate_complex_task", { goal_action: "start" }, { hasVerifiedUserSpeechInTurn: false }).allowed,
    false
  );
  for (const frag of ["", "uh", "book", "Poste.", "okay yeah"]) {
    const r = evaluateGoalStartIntent(frag, "delegate_complex_task", { goal_action: "start" });
    assert.equal(r.allowed, false, `Expected blocked goal start for "${frag}"`);
    assert.equal(r.reason, "no_genuine_goal_intent");
  }

  // Allowed genuine multi-step start
  assert.equal(
    evaluateGoalStartIntent(
      "Book a train from Bengaluru to Howrah on Dec 30",
      "delegate_complex_task",
      { goal_action: "start" }
    ).allowed,
    true
  );

  // Short 1-word resume allowed when user speech is verified
  assert.equal(
    evaluateGoalStartIntent("Continue", "delegate_complex_task", { goal_action: "resume" }, { hasVerifiedUserSpeechInTurn: true }).allowed,
    true
  );
  assert.equal(
    evaluateGoalStartIntent("Duronto", "delegate_complex_task", { goal_action: "resume" }, { hasVerifiedUserSpeechInTurn: true }).allowed,
    true
  );
  assert.equal(
    evaluateGoalStartIntent("Continue", "delegate_complex_task", { goal_action: "resume" }, { hasVerifiedUserSpeechInTurn: false }).allowed,
    false
  );

  // Emergency stop always allowed
  assert.equal(
    evaluateGoalStartIntent("", "delegate_complex_task", { goal_action: "stop" }, { hasVerifiedUserSpeechInTurn: false }).allowed,
    true
  );

  // Legacy complex_worker call (no goal_action) untouched
  assert.equal(
    evaluateGoalStartIntent("", "delegate_complex_task", { task: "Write Python script" }).allowed,
    true
  );
});

test("Background non-blocking start, GET_TAB_SNAPSHOT activeGoalSummary, and offscreen checkpoint wiring", async () => {
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");

  // Non-blocking start returns goalStarted: true immediately (does NOT await waitForIdle)
  assert.ok(bgSrc.includes('if (goalAction === "start")'));
  assert.ok(bgSrc.includes("goalStarted: true"));
  assert.ok(!bgSrc.includes("await goalRunner.waitForIdle()"));
  assert.ok(bgSrc.includes("goalResumed: true"));
  assert.ok(bgSrc.includes("goalStopped: true"));
  assert.ok(bgSrc.includes('error: "no_paused_goal"'));

  // Snapshot & checkpoint relay wiring
  assert.ok(bgSrc.includes("activeGoalSummary: formatActiveGoalSummary(goalRunner.getState())"));
  assert.ok(bgSrc.includes('type: "GOAL_CHECKPOINT_EVENT"'));

  // Offscreen wiring: forwards activeGoalSummary, guards goal start, exempts goal stop, keeps Auto-Sleep intact
  assert.ok(offscreenSrc.includes("activeGoalSummary,"));
  assert.ok(offscreenSrc.includes("evaluateGoalStartIntent("));
  assert.ok(offscreenSrc.includes("turnGoalStartCount >= 1"));
  assert.ok(offscreenSrc.includes('(isGoalCall && goalActionNorm === "stop")'));
  assert.ok(offscreenSrc.includes('message.type === "GOAL_CHECKPOINT_EVENT"'));
  assert.ok(offscreenSrc.includes('reason: "no_genuine_goal_intent"'));
});
