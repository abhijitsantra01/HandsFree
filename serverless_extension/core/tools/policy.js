/**
 * SkyDiveLite Serverless — Four-Tier Permission Policy Gate
 * 1-to-1 JS port of backend/tools/policy.py.
 */

export const CONFIRMATION_TTL_SECONDS = 15.0;
export const ALLOWED_URL_SCHEMES = new Set(["http:", "https:"]);
export const TIER_3_KEYWORD_RE =
  /\b(submit|send|delete|remove|pay|checkout|buy|transfer|confirm|post)\b/i;

export const PermissionTier = Object.freeze({
  TIER_0_READ: 0,
  TIER_1_SAFE_NAV: 1,
  TIER_2_DOM_MUTATE: 2,
  TIER_3_HIGH_RISK: 3,
});

const TIER_0_ACTIONS = new Set([
  "get_tab_count",
  "get_all_tabs",
  "get_active_tab",
  "get_page_summary",
  "read_page_content",
  "find_elements",
  "list_page_items",
  "refresh_page_state",
  "inspect_ax_tree",
  "capture_viewport",
]);

const TIER_1_ACTIONS = new Set([
  "switch_tab",
  "create_new_tab",
  "navigate_to_url",
  "scroll_page",
]);

const TIER_2_ACTIONS = new Set([
  "control_media",
  "press_key",
  "navigate_history",
  "act_on_ax_node",
  "click_at",
  "hover_at",
  "type_focused",
]);

function makeConfirmationId() {
  const part = Math.random().toString(16).slice(2, 12).padEnd(10, "0").slice(0, 10);
  return `conf_${part}`;
}

export function validateNavigationUrl(url) {
  if (typeof url !== "string" || !url.trim()) {
    return [false, "URL must be a non-empty string."];
  }
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return [false, `Invalid URL '${url}'. Only http:// and https:// are allowed.`];
  }
  if (!ALLOWED_URL_SCHEMES.has(parsed.protocol.toLowerCase())) {
    const scheme = parsed.protocol.replace(":", "") || "unknown";
    return [false, `Blocked URL scheme '${scheme}://'. Only http:// and https:// are allowed.`];
  }
  if (!parsed.host) {
    return [false, "URL must include a valid host."];
  }
  return [true, null];
}

export class PolicyEngine {
  constructor({ ttlSeconds = CONFIRMATION_TTL_SECONDS, timeFn = null } = {}) {
    this.ttlSeconds = ttlSeconds;
    this._timeFn = timeFn || (() => Date.now() / 1000);
    this._pending = new Map();
  }

  _purgeExpired() {
    const now = this._timeFn();
    for (const [cid, item] of this._pending.entries()) {
      if (now > item.expires_at) {
        this._pending.delete(cid);
      }
    }
  }

  classifyAction(
    action,
    { elementName = "", sensitive = false, tabCount = 1 } = {}
  ) {
    if (TIER_0_ACTIONS.has(action)) return PermissionTier.TIER_0_READ;
    if (TIER_1_ACTIONS.has(action)) return PermissionTier.TIER_1_SAFE_NAV;
    if (TIER_2_ACTIONS.has(action)) return PermissionTier.TIER_2_DOM_MUTATE;

    if (action === "close_tab") {
      // Closing tabs always requires explicit spoken confirmation (critical-only speech policy).
      return PermissionTier.TIER_3_HIGH_RISK;
    }

    if (action === "type_text") {
      return sensitive
        ? PermissionTier.TIER_3_HIGH_RISK
        : PermissionTier.TIER_2_DOM_MUTATE;
    }

    if (action === "click_element") {
      if (sensitive || (elementName && TIER_3_KEYWORD_RE.test(elementName))) {
        return PermissionTier.TIER_3_HIGH_RISK;
      }
      return PermissionTier.TIER_2_DOM_MUTATE;
    }

    if (action === "run_skill") {
      return sensitive
        ? PermissionTier.TIER_3_HIGH_RISK
        : PermissionTier.TIER_2_DOM_MUTATE;
    }

    return PermissionTier.TIER_3_HIGH_RISK;
  }

  authorize(
    action,
    {
      url = null,
      elementName = "",
      sensitive = false,
      tabCount = 1,
      targetKey = "",
      confirmationId = null,
    } = {}
  ) {
    if (url !== null && url !== undefined) {
      const [ok, reason] = validateNavigationUrl(url);
      if (!ok) {
        return {
          allowed: false,
          tier: PermissionTier.TIER_1_SAFE_NAV,
          status: "denied",
          confirmation_id: null,
          prompt: null,
          error_code: "ERR_PERMISSION_DENIED",
          error_message: reason,
        };
      }
    }

    const tier = this.classifyAction(action, { elementName, sensitive, tabCount });
    if (tier < PermissionTier.TIER_3_HIGH_RISK) {
      return {
        allowed: true,
        tier,
        status: "allowed",
        confirmation_id: null,
        prompt: null,
        error_code: null,
        error_message: null,
      };
    }

    this._purgeExpired();
    const now = this._timeFn();

    if (confirmationId !== null && confirmationId !== undefined) {
      const pending = this._pending.get(confirmationId);
      this._pending.delete(confirmationId);
      if (!pending) {
        return {
          allowed: false,
          tier,
          status: "denied",
          confirmation_id: null,
          prompt: null,
          error_code: "ERR_PERMISSION_DENIED",
          error_message: "Confirmation token is invalid, expired, or already used.",
        };
      }
      if (now > pending.expires_at) {
        return {
          allowed: false,
          tier,
          status: "denied",
          confirmation_id: null,
          prompt: null,
          error_code: "ERR_PERMISSION_DENIED",
          error_message: "Confirmation token has expired.",
        };
      }
      if (pending.action !== action || pending.target_key !== targetKey) {
        return {
          allowed: false,
          tier,
          status: "denied",
          confirmation_id: null,
          prompt: null,
          error_code: "ERR_PERMISSION_DENIED",
          error_message: "Confirmation token does not match the requested action.",
        };
      }
      return {
        allowed: true,
        tier,
        status: "confirmed",
        confirmation_id: null,
        prompt: null,
        error_code: null,
        error_message: null,
      };
    }

    const newId = makeConfirmationId();
    const prompt = this._buildPrompt(action, { elementName, sensitive, tabCount });
    this._pending.set(newId, {
      confirmation_id: newId,
      action,
      target_key: targetKey,
      prompt,
      expires_at: now + this.ttlSeconds,
    });
    return {
      allowed: false,
      tier,
      status: "confirmation_required",
      confirmation_id: newId,
      prompt,
      error_code: null,
      error_message: null,
    };
  }

  _buildPrompt(action, { elementName = "", sensitive = false, tabCount = 1 } = {}) {
    if (action === "close_tab") {
      return `Confirm closing ${tabCount} tabs? Say 'Yes, confirm' within 15 seconds.`;
    }
    if (action === "type_text" && sensitive) {
      const label = elementName || "sensitive field";
      return `Confirm typing into sensitive field '${label}'? Say 'Yes, confirm' within 15 seconds.`;
    }
    const label = elementName || action;
    return `Confirm high-risk action '${label}'? Say 'Yes, confirm' within 15 seconds.`;
  }

  toToolDict(decision) {
    if (decision.status === "confirmation_required") {
      return {
        success: false,
        status: "confirmation_required",
        requiresConfirmation: true,
        confirmation_id: decision.confirmation_id,
        prompt: decision.prompt,
      };
    }
    return {
      success: false,
      error_code: decision.error_code || "ERR_PERMISSION_DENIED",
      error_message: decision.error_message || "Permission denied.",
    };
  }
}

export const SILENT_TIER_TOOLS = new Set([
  "scroll_page",
  "switch_tab",
  "control_media",
  "navigate_history",
]);

export const QUIET_SILENT_ACTION_TOOLS = new Set([
  "create_new_tab",
  "navigate_to_url",
  "navigate_history",
  "switch_tab",
  "scroll_page",
  "control_media",
  "click_element",
  "type_text",
  "press_key",
  "act_on_ax_node",
  "click_at",
  "hover_at",
  "type_focused",
  "refresh_page_state",
  "edit_code_lines",
  "workspace_find_replace",
  "cancel_active_task",
  "stop_listening",
  "enter_sleep",
]);

export const SILENT_SKILL_PREFIXES = ["yt_", "universal_", "univ_"];

export const SPEAK_TIER_TOOLS = new Set([
  "get_tab_count",
  "get_all_tabs",
  "get_active_tab",
  "get_page_summary",
  "read_page_content",
  "list_page_items",
  "find_elements",
  "inspect_ax_tree",
  "capture_viewport",
  "confirm_action",
  "delegate_complex_task",
  "write_code",
  "read_code_lines",
]);

const WARNING_ERROR_TYPES = new Set([
  "collision_warning",
  "shape_mismatch",
  "duplicate_detected",
  "ambiguous_row",
  "column_mismatch",
]);

/**
 * Determine the voice-response tier for a completed tool call:
 * - "silent": execute with zero spoken reply (in "quiet" mode, all routine successful actions).
 * - "brief": substantive navigation/search/form tasks in "normal" mode (1-3 words max).
 * - "speak": reads/vision/inspect/errors/warnings/confirmations/guidance.
 */
export function classifyVoiceMode(tool, args = {}, result = {}, responseMode = "quiet") {
  if (!result || typeof result !== "object") return "speak";
  if (
    result.requiresConfirmation ||
    result.status === "confirmation_required" ||
    result.status === "error" ||
    result.success === false ||
    result.ok === false ||
    result.error_code ||
    result.stopRetrying === true ||
    result.verified === false ||
    result.duplicateDetected === true ||
    WARNING_ERROR_TYPES.has(result.errorType)
  ) {
    return "speak";
  }
  if (tool === "sheets_write_data") {
    const mode = String(args?.mode || "write").trim().toLowerCase();
    if (mode === "inspect") return "speak";
    return responseMode === "normal" ? "brief" : "silent";
  }
  if (SPEAK_TIER_TOOLS.has(tool)) {
    return "speak";
  }
  if (SILENT_TIER_TOOLS.has(tool)) {
    return "silent";
  }
  if (tool === "run_skill") {
    const skillId = String(args?.skill_id || result?.skill_id || "").toLowerCase();
    if (SILENT_SKILL_PREFIXES.some((prefix) => skillId.startsWith(prefix))) {
      return "silent";
    }
    return responseMode === "normal" ? "brief" : "silent";
  }
  if (responseMode === "quiet" && QUIET_SILENT_ACTION_TOOLS.has(tool)) {
    return "silent";
  }
  return "brief";
}

const DEFAULT_POLICY = new PolicyEngine();

export function getToolTier(tool, args = null, policy = null) {
  const engine = policy || DEFAULT_POLICY;
  const stepArgs = args || {};
  const elementName = String(stepArgs.expected_name || stepArgs.element_name || "");
  const sensitive = Boolean(stepArgs.sensitive);
  const tabCount = Number.isInteger(stepArgs.tab_count) ? stepArgs.tab_count : 1;
  return engine.classifyAction(tool, { elementName, sensitive, tabCount });
}
