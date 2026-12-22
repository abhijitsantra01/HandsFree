/**
 * SkyDiveLite Serverless — Hard Retry Circuit-Breaker (RAM-only)
 * Prevents infinite retry loops when a tool fails repeatedly.
 */

export const MAX_TOOL_RETRIES = 2;
export const DEFAULT_RETRY_WINDOW_MS = 25000;

export const PREFLIGHT_ERROR_TYPES = new Set([
  "collision_warning",
  "shape_mismatch",
  "ambiguous_row",
  "duplicate_detected",
  "column_mismatch",
]);

/**
 * Scope retry signatures by (toolName, mode, normalizedTarget) so failing on
 * e.g. fill_column:F never locks out clear_range:H2:J2 or update_cell:F2.
 */
export function buildRetrySignature(toolName, args = {}) {
  const name = String(toolName || "");
  const mode = String(args?.mode || "").trim().toLowerCase();
  let target = "";
  if (name === "sheets_write_data") {
    target =
      args?.range ||
      args?.column ||
      args?.cell ||
      args?.match ||
      (args?.row !== undefined && args?.row !== null ? `row_${args.row}` : "");
  } else {
    target = args?.cell || args?.range || args?.column || args?.start_line || args?.find_text || "";
  }
  const normTarget = String(target || "").trim().toUpperCase().replace(/\s+/g, "");
  return `${name}:${mode || "default"}:${normTarget}`;
}

/**
 * Recovery actions (clear_range, undo, inspect, or explicit user force=true)
 * always bypass prior RetryGuard locks.
 */
export function isRetryRecoveryBypass(toolName, args = {}) {
  if (toolName === "cancel_active_task") return true;
  if (toolName === "sheets_write_data") {
    const mode = String(args?.mode || "").trim().toLowerCase();
    if (mode === "clear_range" || mode === "undo" || mode === "inspect") return true;
    if (args?.force === true) return true;
  }
  return false;
}

export class RetryGuard {
  constructor({
    maxRetries = MAX_TOOL_RETRIES,
    windowMs = DEFAULT_RETRY_WINDOW_MS,
    timeFn = null,
  } = {}) {
    this.maxRetries = maxRetries;
    this.windowMs = windowMs;
    this._timeFn = timeFn || (() => Date.now());
    this._entries = new Map();
  }

  _prune(signature) {
    const entry = this._entries.get(signature);
    if (!entry) return null;
    const now = this._timeFn();
    if (now - entry.lastAt > this.windowMs) {
      this._entries.delete(signature);
      return null;
    }
    return entry;
  }

  check(signature) {
    const entry = this._prune(signature);
    if (entry && entry.failures >= this.maxRetries) {
      return {
        blocked: true,
        attempts: entry.failures,
        lastError: entry.lastError,
      };
    }
    return { blocked: false, attempts: entry ? entry.failures : 0, lastError: null };
  }

  recordFailure(signature, errorMessage = "Tool failed.") {
    const now = this._timeFn();
    const existing = this._prune(signature);
    const failures = (existing ? existing.failures : 0) + 1;
    const next = { failures, lastError: String(errorMessage || "Tool failed."), lastAt: now };
    this._entries.set(signature, next);

    if (failures >= this.maxRetries) {
      return {
        stopRetrying: true,
        attempts: failures,
        error: next.lastError,
        next_step: "Tell the user what failed and stop retrying.",
      };
    }
    return {
      stopRetrying: false,
      attempts: failures,
      error: next.lastError,
    };
  }

  recordSuccess(signature) {
    this._entries.delete(signature);
  }

  reset(signature = null) {
    if (signature) {
      this._entries.delete(signature);
    } else {
      this._entries.clear();
    }
  }
}
