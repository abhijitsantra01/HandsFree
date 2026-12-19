/**
 * SkyDiveLite Serverless — Safe Sequential Macro Runner
 * 1-to-1 JS port of backend/skills/runner.py.
 */

import { PermissionTier, PolicyEngine, getToolTier } from "../core/tools/policy.js";

export const MAX_MACRO_STEPS = 6;
export const DISALLOWED_MACRO_TOOLS = new Set(["run_skill", "save_skill"]);
export const TOOLS_WITH_TAB_ID = new Set([
  "navigate_to_url",
  "navigate_history",
  "close_tab",
  "get_page_summary",
  "read_page_content",
  "list_page_items",
  "refresh_page_state",
  "find_elements",
  "click_element",
  "type_text",
  "scroll_page",
  "press_key",
  "control_media",
  "inspect_ax_tree",
  "act_on_ax_node",
  "capture_viewport",
  "click_at",
  "hover_at",
  "type_focused",
]);

const PLACEHOLDER_RE = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;

function substitutePlaceholders(value, params) {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER_RE, (_, key) => {
      if (!(key in params)) {
        const err = new Error(`Missing parameter '${key}'`);
        err.code = "MISSING_PARAM";
        throw err;
      }
      return String(params[key]);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => substitutePlaceholders(item, params));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substitutePlaceholders(v, params);
    }
    return out;
  }
  return value;
}

function extractFailure(res) {
  if (res && typeof res === "object") {
    if (res.status === "confirmation_required") {
      return [true, "ERR_PERMISSION_DENIED", res.prompt || "Step requires confirmation."];
    }
    if (res.success === false || res.status === "error" || res.error_code) {
      const errCode = String(res.error_code || "ERR_TOOL_EXECUTION");
      const errMsg = String(res.error_message || res.message || errCode);
      return [true, errCode, errMsg];
    }
  }
  return [false, null, null];
}

function errorResponse(
  skillId,
  errorCode,
  errorMessage,
  { completedSteps = 0, failedStep = null, results = [] } = {}
) {
  return {
    success: false,
    error_code: errorCode,
    error_message: errorMessage,
    skill_id: skillId,
    completed_steps: completedSteps,
    failed_step: failedStep,
    results,
  };
}

function prepareSteps(skill, params, tabId) {
  const resolvedParams = { ...(params || {}) };
  const prepared = [];
  for (const step of skill.steps || []) {
    if (DISALLOWED_MACRO_TOOLS.has(step.tool)) {
      return { prepared: [], error: `Recursive or disallowed macro step '${step.tool}' is blocked.` };
    }
    let stepArgs;
    try {
      stepArgs = substitutePlaceholders(step.args || {}, resolvedParams);
    } catch (err) {
      return {
        prepared: [],
        error: `Missing required macro parameter (${err?.message || err}) for skill '${skill.id}'.`,
      };
    }
    if (tabId !== null && tabId !== undefined && TOOLS_WITH_TAB_ID.has(step.tool) && !("tab_id" in stepArgs)) {
      stepArgs.tab_id = tabId;
    }
    prepared.push([step.tool, stepArgs]);
  }
  return { prepared, error: null };
}

async function dispatchStep(dispatcher, tool, stepArgs) {
  if (dispatcher && typeof dispatcher.dispatch === "function") {
    return await dispatcher.dispatch(tool, stepArgs);
  }
  if (typeof dispatcher === "function") {
    return await dispatcher(tool, stepArgs);
  }
  if (dispatcher && typeof dispatcher === "object" && typeof dispatcher[tool] === "function") {
    return await dispatcher[tool](stepArgs);
  }
  return {
    success: false,
    error_code: "ERR_PERMISSION_DENIED",
    error_message: `Unknown tool '${tool}' in macro step.`,
  };
}

export async function executeSkill({
  skillId,
  params = null,
  tabId = null,
  dispatcher = null,
  registry = null,
  policy = null,
  confirmationId = null,
}) {
  if (!registry) {
    return errorResponse(skillId, "ERR_SKILL_NOT_FOUND", "No SkillRegistry configured.");
  }
  const skill = registry.getSkill(skillId);
  if (!skill || !skill.steps || skill.steps.length === 0) {
    return errorResponse(
      skillId,
      "ERR_SKILL_NOT_FOUND",
      `Skill '${skillId}' not found or has no runnable steps.`
    );
  }

  if (skill.steps.length > MAX_MACRO_STEPS) {
    return errorResponse(
      skillId,
      "ERR_PERMISSION_DENIED",
      `Skill '${skillId}' exceeds max ${MAX_MACRO_STEPS} steps.`
    );
  }

  const { prepared, error: prepErr } = prepareSteps(skill, params, tabId);
  if (prepErr) {
    return errorResponse(skillId, "ERR_PERMISSION_DENIED", prepErr);
  }

  const policyEngine = policy || new PolicyEngine();
  let effectiveTier = PermissionTier.TIER_0_READ;
  for (const [tool, stepArgs] of prepared) {
    const tier = getToolTier(tool, stepArgs, policyEngine);
    if (tier > effectiveTier) effectiveTier = tier;
  }

  if (effectiveTier >= PermissionTier.TIER_3_HIGH_RISK) {
    const decision = policyEngine.authorize("run_skill", {
      elementName: `skill '${skillId}'`,
      sensitive: true,
      targetKey: `skill:${skillId}:${tabId !== null && tabId !== undefined ? tabId : "active"}`,
      confirmationId,
    });
    if (!decision.allowed) {
      return policyEngine.toToolDict(decision);
    }
  }

  if (!dispatcher) {
    return errorResponse(
      skillId,
      "ERR_PERMISSION_DENIED",
      "No tool dispatcher configured for skill execution."
    );
  }

  const results = [];
  let completed = 0;

  for (let idx = 0; idx < prepared.length; idx += 1) {
    const [tool, stepArgs] = prepared[idx];
    let res;
    try {
      res = await dispatchStep(dispatcher, tool, stepArgs);
    } catch (err) {
      const errMsg = err?.message || "Macro step raised an exception.";
      const failedStep = {
        index: idx,
        tool,
        args: stepArgs,
        error_code: "ERR_TOOL_EXECUTION",
        error_message: errMsg,
      };
      results.push({
        step: idx,
        tool,
        success: false,
        result: { success: false, error_code: "ERR_TOOL_EXECUTION", error_message: errMsg },
      });
      return errorResponse(skillId, "ERR_TOOL_EXECUTION", errMsg, {
        completedSteps: completed,
        failedStep,
        results,
      });
    }

    const [failed, errCode, errMsg] = extractFailure(res);
    results.push({
      step: idx,
      tool,
      success: !failed,
      result: res,
    });
    if (failed) {
      const failedStep = {
        index: idx,
        tool,
        args: stepArgs,
        error_code: errCode,
        error_message: errMsg,
      };
      return errorResponse(skillId, errCode || "ERR_TOOL_EXECUTION", errMsg || "Macro step failed.", {
        completedSteps: completed,
        failedStep,
        results,
      });
    }
    completed += 1;
  }

  return {
    success: true,
    skill_id: skillId,
    completed_steps: completed,
    failed_step: null,
    results,
  };
}

export class SkillRunner {
  constructor({ registry, policy, dispatcher = null }) {
    this.registry = registry;
    this.policy = policy;
    this.dispatcher = dispatcher;
  }

  setDispatcher(dispatcher) {
    this.dispatcher = dispatcher;
  }

  async run(skillId, { params = null, tabId = null, confirmationId = null } = {}) {
    return executeSkill({
      skillId,
      params,
      tabId,
      dispatcher: this.dispatcher,
      registry: this.registry,
      policy: this.policy,
      confirmationId,
    });
  }
}
