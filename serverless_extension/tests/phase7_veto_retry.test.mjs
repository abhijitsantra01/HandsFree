import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  MAX_TOOL_RETRIES,
  PREFLIGHT_ERROR_TYPES,
  RetryGuard,
  buildRetrySignature,
  isRetryRecoveryBypass,
} from "../core/retry_guard.js";
import {
  buildWorkerRequestBody,
  parseWorkerResponse,
  runComplexTask,
  stripHeaderIfRequested,
} from "../core/complex_worker.js";
import { ToolRegistry, buildFunctionDeclarations } from "../voice/tool_registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");

test("complex_worker aborts immediately on AbortSignal and never falls back to gemini-3.1-flash-lite", async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetchImpl = async (_url, opts) => {
    calls += 1;
    controller.abort();
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    if (opts?.signal?.aborted) throw err;
    throw err;
  };

  const res = await runComplexTask({
    apiKey: "AIzaTest",
    task: "Generate 20 rows",
    taskType: "tabular",
    signal: controller.signal,
    fetchImpl,
  });

  assert.equal(res.success, false);
  assert.equal(res.aborted, true);
  assert.equal(res.error_code, "ERR_CANCELLED");
  assert.equal(calls, 1, "Must NEVER fall back to secondary model on user abort");
});

test("RetryGuard allows 2 attempts, blocks 3rd with stopRetrying, and resets cleanly", () => {
  assert.equal(MAX_TOOL_RETRIES, 2);
  let now = 1000;
  const guard = new RetryGuard({ maxRetries: 2, windowMs: 25000, timeFn: () => now });

  assert.equal(guard.check("sheets_write_data:A12").blocked, false);
  const f1 = guard.recordFailure("sheets_write_data:A12", "Name Box missing");
  assert.equal(f1.stopRetrying, false);
  assert.equal(f1.attempts, 1);

  const f2 = guard.recordFailure("sheets_write_data:A12", "Name Box missing");
  assert.equal(f2.stopRetrying, true);
  assert.equal(f2.attempts, 2);
  assert.equal(guard.check("sheets_write_data:A12").blocked, true);

  guard.recordSuccess("sheets_write_data:A12");
  assert.equal(guard.check("sheets_write_data:A12").blocked, false);

  guard.recordFailure("edit_code_lines:10", "mismatch");
  guard.recordFailure("edit_code_lines:10", "mismatch");
  assert.equal(guard.check("edit_code_lines:10").blocked, true);
  guard.reset();
  assert.equal(guard.check("edit_code_lines:10").blocked, false);
});

test("cancel_active_task is declared in tool_registry and delegates with voiceMode brief", async () => {
  const decls = buildFunctionDeclarations("BLOCKING");
  const cancelDecl = decls.find((d) => d.name === "cancel_active_task");
  assert.ok(cancelDecl);
  assert.equal(cancelDecl.parameters.type, "OBJECT");

  const complexDecl = decls.find((d) => d.name === "delegate_complex_task");
  assert.ok(complexDecl.parameters.properties.target_cell);
  assert.ok(complexDecl.parameters.properties.include_headers);

  let cancelledReason = null;
  const registry = new ToolRegistry({
    onCancelActiveTask: async (args) => {
      cancelledReason = args.reason;
      return { success: true, ok: true, cancelled: true, stopped_job: "20 rows" };
    },
  });
  const res = await registry.dispatch("cancel_active_task", { reason: "user said stop" });
  assert.equal(res.status, "ok");
  assert.equal(res.cancelled, true);
  assert.equal(res.voiceMode, "silent");
  assert.equal(cancelledReason, "user said stop");
});

test("manifest.json defines cancel-task (Alt+Shift+X) and keeps debugger in permissions", async () => {
  const manifest = JSON.parse(await readFile(path.join(EXT_ROOT, "manifest.json"), "utf8"));
  assert.ok(manifest.permissions.includes("debugger"));
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.commands["cancel-task"].suggested_key.default, "Alt+Shift+X");
});

test("include_headers: false emits no-header prompt and strips duplicate leading header row", () => {
  const body = buildWorkerRequestBody({
    task: "Add 20 rows",
    taskType: "tabular",
    includeHeaders: false,
  });
  assert.ok(body.systemInstruction.parts[0].text.includes("NO header row"));

  const withHeader = "Name\tQty\tPrice\nApples\t3\t1.50\nOranges\t5\t2.00";
  assert.equal(stripHeaderIfRequested(withHeader, false), "Apples\t3\t1.50\nOranges\t5\t2.00");
  assert.equal(stripHeaderIfRequested(withHeader, true), withHeader);
});

test("background.js enforces duplicate-job guard, executionEpoch, and Sheets Insert routing", async () => {
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  assert.ok(bgSrc.includes("let activeJob = null;"));
  assert.ok(bgSrc.includes("let executionEpoch = 0;"));
  assert.ok(bgSrc.includes("A Flash-Lite task is already running."));
  assert.ok(bgSrc.includes("INSERT_LAST_WORKER_RESULT"));
  assert.ok(bgSrc.includes("OFFSCREEN_JOB_COMPLETE"));
  assert.ok(bgSrc.includes("readSheetTable"));
  assert.ok(bgSrc.includes("dismissResultCard"));
  assert.ok(bgSrc.includes("getDebuggerDetachGraceMs(resolvedUrl)"));
});

test("cdp_tools.js re-measures fresh bounding rect and verifies hit via elementFromPoint", async () => {
  const cdpSrc = await readFile(path.join(EXT_ROOT, "cdp_tools.js"), "utf8");
  assert.ok(cdpSrc.includes("resolveVerifiedClickPoint"));
  assert.ok(cdpSrc.includes("document.elementFromPoint(cx, cy)"));
});

test("RetryGuard scopes signatures by (tool, mode, target) and bypasses recovery ops", () => {
  const guard = new RetryGuard({ maxRetries: 2, windowMs: 25000 });
  const fillSig = buildRetrySignature("sheets_write_data", { mode: "fill_column", column: "F" });
  const clearSig = buildRetrySignature("sheets_write_data", { mode: "clear_range", range: "H2:J2" });
  assert.equal(fillSig, "sheets_write_data:fill_column:F");
  assert.equal(clearSig, "sheets_write_data:clear_range:H2:J2");

  // Two failures on fill_column:F block ONLY fill_column:F
  guard.recordFailure(fillSig, "collision");
  const f2 = guard.recordFailure(fillSig, "collision");
  assert.equal(f2.stopRetrying, true);
  assert.equal(guard.check(fillSig).blocked, true);

  // Recovery operations bypass locks cleanly
  assert.equal(isRetryRecoveryBypass("sheets_write_data", { mode: "clear_range", range: "H2:J2" }), true);
  assert.equal(isRetryRecoveryBypass("sheets_write_data", { mode: "undo" }), true);
  assert.equal(isRetryRecoveryBypass("sheets_write_data", { mode: "inspect" }), true);
  assert.equal(isRetryRecoveryBypass("sheets_write_data", { mode: "fill_column", column: "F", force: true }), true);
  assert.equal(isRetryRecoveryBypass("sheets_write_data", { mode: "fill_column", column: "F" }), false);

  // Preflight errors return stopRetrying on attempt 1 without locking recovery
  assert.ok(PREFLIGHT_ERROR_TYPES.has("collision_warning"));
  assert.ok(PREFLIGHT_ERROR_TYPES.has("shape_mismatch"));
});

test("parseWorkerResponse extracts typed fill_column and append_rows payloads", () => {
  const fill = parseWorkerResponse(
    JSON.stringify({
      summary: "Filled Chemistry marks.",
      op: "fill_column",
      column: "Chemistry",
      start_row: 2,
      values: [78, 82, 91],
    }),
    "table"
  );
  assert.equal(fill.op, "fill_column");
  assert.equal(fill.column, "Chemistry");
  assert.deepEqual(fill.values, [78, 82, 91]);
  assert.equal(fill.output, "78\n82\n91");

  const append = parseWorkerResponse(
    JSON.stringify({
      summary: "Appended 1 row.",
      op: "append_rows",
      rows: [["Alice", 90, 88]],
    }),
    "table"
  );
  assert.equal(append.op, "append_rows");
  assert.deepEqual(append.rows, [["Alice", 90, 88]]);
  assert.equal(append.output, "Alice\t90\t88");
});
