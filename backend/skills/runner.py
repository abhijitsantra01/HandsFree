"""Safe sequential macro runner for Phase 2 Skill Engine."""

from __future__ import annotations

import inspect
import re
from typing import Any

from backend.skills.registry import SkillEntry, SkillRegistry, get_skill_registry
from backend.tools.policy import PermissionTier, PolicyEngine, get_tool_tier

MAX_MACRO_STEPS = 6
DISALLOWED_MACRO_TOOLS = frozenset({"run_skill", "save_skill"})
TOOLS_WITH_TAB_ID = frozenset(
    {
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
    }
)
_PLACEHOLDER_RE = re.compile(r"\{([a-zA-Z_][a-zA-Z0-9_]*)\}")
_ORIGINAL_GET_TOOL_TIER = get_tool_tier


def _substitute_placeholders(value: Any, params: dict[str, Any]) -> Any:
    """Safely substitute {placeholder} tokens in string args without eval/format."""
    if isinstance(value, str):
        def _replace(match: re.Match[str]) -> str:
            key = match.group(1)
            if key not in params:
                raise KeyError(key)
            return str(params[key])

        return _PLACEHOLDER_RE.sub(_replace, value)
    if isinstance(value, list):
        return [_substitute_placeholders(item, params) for item in value]
    if isinstance(value, dict):
        return {k: _substitute_placeholders(v, params) for k, v in value.items()}
    return value


def _resolve_step_tier(
    tool: str,
    step_args: dict[str, Any],
    policy_engine: PolicyEngine,
) -> PermissionTier:
    if get_tool_tier is _ORIGINAL_GET_TOOL_TIER:
        return get_tool_tier(tool, step_args, policy=policy_engine)
    return get_tool_tier(tool)


async def _dispatch_step(dispatcher: Any, tool: str, step_args: dict[str, Any]) -> Any:
    """Invoke a dispatcher (.dispatch, callable, or tool dict) cleanly."""
    if hasattr(dispatcher, "dispatch") and callable(dispatcher.dispatch):
        res = dispatcher.dispatch(tool, step_args)
    elif isinstance(dispatcher, dict):
        fn = dispatcher.get(tool)
        if fn is None:
            return {
                "success": False,
                "error_code": "ERR_PERMISSION_DENIED",
                "error_message": f"Unknown tool '{tool}' in macro step.",
            }
        res = fn(**step_args)
    elif callable(dispatcher):
        res = dispatcher(tool, step_args)
    else:
        return {
            "success": False,
            "error_code": "ERR_PERMISSION_DENIED",
            "error_message": "Invalid tool dispatcher.",
        }

    if inspect.isawaitable(res):
        res = await res
    return res


def _extract_failure(res: Any) -> tuple[bool, str | None, str | None]:
    if isinstance(res, dict):
        if res.get("status") == "confirmation_required":
            return (
                True,
                "ERR_PERMISSION_DENIED",
                res.get("prompt") or "Step requires confirmation.",
            )
        if res.get("success") is False or res.get("status") == "error" or res.get("error_code"):
            err_code = str(res.get("error_code") or "ERR_TOOL_EXECUTION")
            err_msg = str(res.get("error_message") or res.get("message") or err_code)
            return True, err_code, err_msg
    return False, None, None


def _error_response(
    skill_id: str,
    error_code: str,
    error_message: str,
    *,
    completed_steps: int = 0,
    failed_step: dict[str, Any] | None = None,
    results: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "success": False,
        "error_code": error_code,
        "error_message": error_message,
        "skill_id": skill_id,
        "completed_steps": completed_steps,
        "failed_step": failed_step,
        "results": results or [],
    }


def _prepare_steps(
    skill: SkillEntry,
    params: dict[str, Any] | None,
    tab_id: int | None,
) -> tuple[list[tuple[str, dict[str, Any]]], str | None]:
    resolved_params = dict(params or {})
    prepared: list[tuple[str, dict[str, Any]]] = []
    for step in skill.steps:
        if step.tool in DISALLOWED_MACRO_TOOLS:
            return [], f"Recursive or disallowed macro step '{step.tool}' is blocked."
        try:
            step_args = _substitute_placeholders(step.args, resolved_params)
        except KeyError as exc:
            return [], f"Missing required macro parameter {exc} for skill '{skill.id}'."
        if tab_id is not None and step.tool in TOOLS_WITH_TAB_ID and "tab_id" not in step_args:
            step_args["tab_id"] = tab_id
        prepared.append((step.tool, step_args))
    return prepared, None


async def execute_skill(
    skill_id: str,
    params: dict[str, Any] | None = None,
    tab_id: int | None = None,
    dispatcher: Any = None,
    *,
    registry: SkillRegistry | None = None,
    policy: PolicyEngine | None = None,
    confirmation_id: str | None = None,
) -> dict[str, Any]:
    """Validate and execute a RAM-cached skill macro sequentially."""
    skill_reg = registry or get_skill_registry()
    skill = skill_reg.get_skill(skill_id)
    if skill is None or not skill.steps:
        return _error_response(
            skill_id,
            "ERR_SKILL_NOT_FOUND",
            f"Skill '{skill_id}' not found or has no runnable steps.",
        )

    if len(skill.steps) > MAX_MACRO_STEPS:
        return _error_response(
            skill_id,
            "ERR_PERMISSION_DENIED",
            f"Skill '{skill_id}' exceeds max {MAX_MACRO_STEPS} steps.",
        )

    prepared, prep_err = _prepare_steps(skill, params, tab_id)
    if prep_err is not None:
        return _error_response(skill_id, "ERR_PERMISSION_DENIED", prep_err)

    policy_engine = policy or PolicyEngine()
    effective_tier = max(
        _resolve_step_tier(tool, step_args, policy_engine)
        for tool, step_args in prepared
    )
    if effective_tier >= PermissionTier.TIER_3_HIGH_RISK:
        decision = policy_engine.authorize(
            "run_skill",
            element_name=f"skill '{skill_id}'",
            sensitive=True,
            target_key=f"skill:{skill_id}:{tab_id if tab_id is not None else 'active'}",
            confirmation_id=confirmation_id,
        )
        if not decision.allowed:
            return policy_engine.to_tool_dict(decision)

    if dispatcher is None:
        return _error_response(
            skill_id,
            "ERR_PERMISSION_DENIED",
            "No tool dispatcher configured for skill execution.",
        )

    results: list[dict[str, Any]] = []
    completed = 0

    for idx, (tool, step_args) in enumerate(prepared):
        try:
            res = await _dispatch_step(dispatcher, tool, step_args)
        except Exception as exc:
            err_msg = str(exc) or "Macro step raised an exception."
            failed_info = {
                "index": idx,
                "tool": tool,
                "args": step_args,
                "error_code": "ERR_TOOL_EXECUTION",
                "error_message": err_msg,
            }
            results.append(
                {
                    "step": idx,
                    "tool": tool,
                    "success": False,
                    "result": {
                        "success": False,
                        "error_code": "ERR_TOOL_EXECUTION",
                        "error_message": err_msg,
                    },
                }
            )
            return _error_response(
                skill_id,
                "ERR_TOOL_EXECUTION",
                err_msg,
                completed_steps=completed,
                failed_step=failed_info,
                results=results,
            )

        failed, err_code, err_msg = _extract_failure(res)
        results.append(
            {
                "step": idx,
                "tool": tool,
                "success": not failed,
                "result": res,
            }
        )
        if failed:
            failed_info = {
                "index": idx,
                "tool": tool,
                "args": step_args,
                "error_code": err_code,
                "error_message": err_msg,
            }
            return _error_response(
                skill_id,
                err_code or "ERR_TOOL_EXECUTION",
                err_msg or "Macro step failed.",
                completed_steps=completed,
                failed_step=failed_info,
                results=results,
            )
        completed += 1

    return {
        "success": True,
        "skill_id": skill_id,
        "completed_steps": completed,
        "failed_step": None,
        "results": results,
    }
