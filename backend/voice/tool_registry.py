"""Static Gemini Live tool declarations and async HTTP ToolDispatcher."""

from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable

import httpx
from google.genai import types

from backend.config import Settings

logger = logging.getLogger(__name__)

ApiCaller = Callable[[str, dict[str, Any]], Awaitable[Any]]

SUPPORTED_BACKEND_TOOLS = {
    "get_tab_count",
    "get_all_tabs",
    "get_active_tab",
    "switch_tab",
    "create_new_tab",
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
    "run_skill",
}


def build_function_declarations(
    behavior: str = "BLOCKING",
) -> list[types.FunctionDeclaration]:
    """Return static Gemini Live FunctionDeclarations with BLOCKING or NON_BLOCKING behavior."""
    resolved_behavior = (
        types.Behavior.NON_BLOCKING
        if str(behavior).upper() == "NON_BLOCKING"
        else types.Behavior.BLOCKING
    )
    return [
        types.FunctionDeclaration(
            name="get_tab_count",
            description="Return the exact number of open tabs and windows in Chrome.",
            behavior=resolved_behavior,
            parameters=types.Schema(type=types.Type.OBJECT, properties={}),
        ),
        types.FunctionDeclaration(
            name="get_all_tabs",
            description="List open Chrome tabs with tab_id, window_id, title, domain, and active flag.",
            behavior=resolved_behavior,
            parameters=types.Schema(type=types.Type.OBJECT, properties={}),
        ),
        types.FunctionDeclaration(
            name="get_active_tab",
            description="Get metadata for the currently active Chrome tab.",
            behavior=resolved_behavior,
            parameters=types.Schema(type=types.Type.OBJECT, properties={}),
        ),
        types.FunctionDeclaration(
            name="switch_tab",
            description="Activate a Chrome tab by tab_id or title/domain query (e.g. query='YouTube') and focus its window.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Target tab_id from get_all_tabs.",
                    ),
                    "query": types.Schema(
                        type=types.Type.STRING,
                        description="Tab title or domain substring (e.g. 'YouTube', 'GitHub').",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="create_new_tab",
            description="Open a new Chrome tab, optionally navigating to an http/https URL.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "url": types.Schema(
                        type=types.Type.STRING,
                        description="Optional http:// or https:// URL to open.",
                    ),
                    "active": types.Schema(
                        type=types.Type.BOOLEAN,
                        description="Whether to focus the newly created tab.",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="navigate_to_url",
            description="Navigate a tab (defaults to active tab) to an http:// or https:// URL.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "url": types.Schema(
                        type=types.Type.STRING,
                        description="Destination http:// or https:// URL.",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
                required=["url"],
            ),
        ),
        types.FunctionDeclaration(
            name="navigate_history",
            description="Navigate browser history on the active tab: go back, forward, or reload.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "action": types.Schema(
                        type=types.Type.STRING,
                        description="History action: back, forward, or reload.",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
                required=["action"],
            ),
        ),
        types.FunctionDeclaration(
            name="close_tab",
            description="Close one or more Chrome tabs.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Single tab_id to close.",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="get_page_summary",
            description="Get compact page summary: url, title, canvas_heavy, focused_element, headings, search_and_inputs, content_items, tables_count, site_skills, and short text_excerpt.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="read_page_content",
            description="Read full visible main-content text excerpt and HTML table summaries on the active tab.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "max_chars": types.Schema(
                        type=types.Type.INTEGER,
                        description="Max characters of text_excerpt (default 4000).",
                    ),
                    "include_tables": types.Schema(
                        type=types.Type.BOOLEAN,
                        description="Whether to include HTML table summaries (default true).",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="refresh_page_state",
            description="Force an immediate fresh DOM re-scan on the active tab (use after opening a modal/drawer or if elements look stale).",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="list_page_items",
            description="List 1-based numbered main content items (index, uid, title, role, href) excluding navbar/header chrome.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "kind": types.Schema(
                        type=types.Type.STRING,
                        description="Filter kind: all, links, videos, or inputs.",
                    ),
                    "limit": types.Schema(
                        type=types.Type.INTEGER,
                        description="Max items to return (default 20).",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="find_elements",
            description="Search interactive elements on the page by text/name and optional role. Always call this before click_element or type_text to get a real sd_* uid.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "query": types.Schema(
                        type=types.Type.STRING,
                        description="Search query matching button/link/input name.",
                    ),
                    "role": types.Schema(
                        type=types.Type.STRING,
                        description="Optional ARIA role filter (e.g., button, link, textbox, combobox).",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
                required=["query"],
            ),
        ),
        types.FunctionDeclaration(
            name="click_element",
            description="Click an interactive element identified by a real sd_* uid from find_elements or get_page_summary.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "uid": types.Schema(
                        type=types.Type.STRING,
                        description="Real element uid (e.g., sd_1_12) returned by find_elements or get_page_summary.",
                    ),
                    "expected_name": types.Schema(
                        type=types.Type.STRING,
                        description="Expected accessible name/label of the element.",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
                required=["uid"],
            ),
        ),
        types.FunctionDeclaration(
            name="type_text",
            description="Type text into an input, textarea, combobox, or contenteditable element using a real sd_* uid.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "uid": types.Schema(
                        type=types.Type.STRING,
                        description="Real target input element uid (e.g., sd_1_5) from find_elements.",
                    ),
                    "text": types.Schema(
                        type=types.Type.STRING,
                        description="Text to enter.",
                    ),
                    "expected_name": types.Schema(
                        type=types.Type.STRING,
                        description="Expected accessible name/label of the input.",
                    ),
                    "clear_first": types.Schema(
                        type=types.Type.BOOLEAN,
                        description="Whether to clear existing value first (default true).",
                    ),
                    "press_enter": types.Schema(
                        type=types.Type.BOOLEAN,
                        description="Whether to press Enter / submit the search form after typing.",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
                required=["uid", "text"],
            ),
        ),
        types.FunctionDeclaration(
            name="press_key",
            description="Send a trusted keyboard key or modifier combo (e.g. 'Enter', 'Escape', 'Tab', 'Shift+Tab', 'Control+a', 'Control+c', 'Control+v', 'Control+z', 'Alt+ArrowLeft', 'PageDown', 'Home', 'End', '/').",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "key": types.Schema(
                        type=types.Type.STRING,
                        description="Key or modifier combo such as 'Enter', 'Control+a', 'Shift+Tab', 'Alt+ArrowLeft', 'PageDown', '/'.",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
                required=["key"],
            ),
        ),
        types.FunctionDeclaration(
            name="control_media",
            description="Control video playback, fullscreen, minimize, restore, theater, quality/resolution, speed, seek, volume, and captions on the active tab.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "action": types.Schema(
                        type=types.Type.STRING,
                        description="Media action: fullscreen, exit_fullscreen, minimize, restore, theater, play, pause, mute, unmute, set_quality, set_speed, seek, set_volume, or captions.",
                    ),
                    "value": types.Schema(
                        type=types.Type.STRING,
                        description="Optional value for set_quality ('highest'|'higher'|'lower'|'lowest'|'auto'|'1080p'|'720p'...), set_speed ('1.5'|'faster'|'slower'), seek ('+10'|'-15'|'1:30'), set_volume ('up'|'down'|'50'), or captions ('on'|'off'|'toggle').",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
                required=["action"],
            ),
        ),
        types.FunctionDeclaration(
            name="scroll_page",
            description="Scroll the active webpage up, down, to top, or to bottom.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "direction": types.Schema(
                        type=types.Type.STRING,
                        description="Scroll direction: up, down, top, or bottom.",
                    ),
                    "amount": types.Schema(
                        type=types.Type.INTEGER,
                        description="Scroll distance in pixels (default 500).",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="inspect_ax_tree",
            description="Inspect Chrome's native Accessibility Tree for buttons, inputs, menus, gridcells, or dialogs missed by DOM walker.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "query": types.Schema(
                        type=types.Type.STRING,
                        description="Optional search text matching name, value, role, or region.",
                    ),
                    "role": types.Schema(
                        type=types.Type.STRING,
                        description="Optional AX role filter (e.g., button, textbox, searchbox, combobox, menuitem, gridcell).",
                    ),
                    "limit": types.Schema(
                        type=types.Type.INTEGER,
                        description="Max nodes to return (default 45).",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="act_on_ax_node",
            description="Act on an Accessibility Tree node by ref ('ax_1', ...) with action 'click', 'double_click', 'focus', 'hover', or 'type'.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "ref": types.Schema(
                        type=types.Type.STRING,
                        description="AX node ref returned by inspect_ax_tree (e.g., 'ax_1').",
                    ),
                    "action": types.Schema(
                        type=types.Type.STRING,
                        description="Action: 'click', 'double_click', 'focus', 'hover', or 'type'.",
                    ),
                    "text": types.Schema(
                        type=types.Type.STRING,
                        description="Text to enter when action='type'.",
                    ),
                    "press_enter": types.Schema(
                        type=types.Type.BOOLEAN,
                        description="Whether to press Enter after typing.",
                    ),
                    "clear_first": types.Schema(
                        type=types.Type.BOOLEAN,
                        description="Whether to select-all and clear existing text before typing.",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
                required=["ref"],
            ),
        ),
        types.FunctionDeclaration(
            name="capture_viewport",
            description="Capture a screenshot of the active Chrome viewport to visually inspect canvas apps, unlabeled icons, or occupied vs. empty fields.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="click_at",
            description="Click at CSS viewport coordinates (x, y) identified from capture_viewport.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "x": types.Schema(type=types.Type.INTEGER, description="Viewport X coordinate in CSS pixels."),
                    "y": types.Schema(type=types.Type.INTEGER, description="Viewport Y coordinate in CSS pixels."),
                    "double_click": types.Schema(type=types.Type.BOOLEAN, description="Whether to double-click."),
                    "button": types.Schema(type=types.Type.STRING, description="Mouse button: 'left', 'right', or 'middle'."),
                    "tab_id": types.Schema(type=types.Type.INTEGER, description="Optional tab_id; defaults to active tab."),
                },
                required=["x", "y"],
            ),
        ),
        types.FunctionDeclaration(
            name="hover_at",
            description="Hover the mouse at CSS viewport coordinates (x, y) to reveal hover-hidden menus or toolbars.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "x": types.Schema(type=types.Type.INTEGER, description="Viewport X coordinate in CSS pixels."),
                    "y": types.Schema(type=types.Type.INTEGER, description="Viewport Y coordinate in CSS pixels."),
                    "tab_id": types.Schema(type=types.Type.INTEGER, description="Optional tab_id; defaults to active tab."),
                },
                required=["x", "y"],
            ),
        ),
        types.FunctionDeclaration(
            name="type_focused",
            description="Type directly into whatever element or canvas editor currently holds focus via trusted CDP input.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "text": types.Schema(type=types.Type.STRING, description="Text to type."),
                    "press_enter": types.Schema(type=types.Type.BOOLEAN, description="Whether to press Enter after typing."),
                    "clear_first": types.Schema(type=types.Type.BOOLEAN, description="Whether to clear existing content (Control+a + Backspace) before typing."),
                    "tab_id": types.Schema(type=types.Type.INTEGER, description="Optional tab_id; defaults to active tab."),
                },
                required=["text"],
            ),
        ),
        types.FunctionDeclaration(
            name="run_skill",
            description="Execute a runnable skill macro from site_skills in one step by skill_id.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "skill_id": types.Schema(
                        type=types.Type.STRING,
                        description="Exact skill_id from site_skills (e.g., 'yt_minimize', 'yt_next_video', 'sheets_jump_a1').",
                    ),
                    "params": types.Schema(
                        type=types.Type.OBJECT,
                        description="Optional key/value parameters to substitute into {placeholder} step args.",
                    ),
                    "tab_id": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional tab_id; defaults to active tab.",
                    ),
                },
                required=["skill_id"],
            ),
        ),
        types.FunctionDeclaration(
            name="confirm_action",
            description="Execute a pending Tier-3 high-risk action after the user explicitly says 'Yes, confirm'.",
            behavior=resolved_behavior,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "confirmation_id": types.Schema(
                        type=types.Type.STRING,
                        description="The confirmation_id returned by a confirmation_required response.",
                    ),
                },
                required=["confirmation_id"],
            ),
        ),
        types.FunctionDeclaration(
            name="stop_listening",
            description="Pause/stop voice listening when the user says 'Stop listening'.",
            behavior=resolved_behavior,
            parameters=types.Schema(type=types.Type.OBJECT, properties={}),
        ),
        types.FunctionDeclaration(
            name="enter_sleep",
            description="Enter deep sleep immediately (closing the Gemini Live socket while listening locally) when the user says 'go to sleep' or 'standby'.",
            behavior=resolved_behavior,
            parameters=types.Schema(type=types.Type.OBJECT, properties={}),
        ),
    ]


def build_gemini_tools(behavior: str = "BLOCKING") -> list[types.Tool]:
    """Build static Tool list for LiveConnectConfig."""
    return [types.Tool(function_declarations=build_function_declarations(behavior=behavior))]


def normalize_tool_response(result: Any) -> dict[str, Any]:
    """Ensure every FunctionResponse payload has status, retryable, and non-empty data."""
    if result is None:
        return {
            "status": "no_results",
            "retryable": False,
            "message": "No results returned.",
        }
    if isinstance(result, list):
        if not result:
            return {
                "status": "no_results",
                "retryable": True,
                "items": [],
                "message": "No matching items found.",
            }
        return {"status": "ok", "retryable": False, "items": result}
    if isinstance(result, dict):
        if result.get("status") == "confirmation_required":
            return {
                **result,
                "retryable": False,
                "message": result.get("prompt") or "Confirmation required.",
            }
        if result.get("success") is False or result.get("error_code"):
            err_code = result.get("error_code") or "ERROR"
            retryable = err_code in {
                "ERR_TIMEOUT",
                "ERR_STALE_ELEMENT",
                "ERR_ELEMENT_NOT_INTERACTABLE",
            }
            return {
                **result,
                "status": "error",
                "retryable": retryable,
                "message": result.get("error_message") or str(err_code),
            }
        if not result:
            return {
                "status": "no_results",
                "retryable": False,
                "message": "Empty response.",
            }
        return {**result, "status": result.get("status") or "ok", "retryable": False}
    return {"status": "ok", "retryable": False, "result": result}


class ToolDispatcher:
    """Dispatches Gemini Live function calls to the local FastAPI /api/tool endpoint."""

    def __init__(
        self,
        settings: Settings,
        api_caller: ApiCaller | None = None,
        on_stop_listening: Callable[[], None] | None = None,
        on_enter_sleep: Callable[[], None] | None = None,
    ) -> None:
        self.settings = settings
        self._api_caller = api_caller
        self._on_stop_listening = on_stop_listening
        self._on_enter_sleep = on_enter_sleep
        self._pending_confirmations: dict[str, tuple[str, dict[str, Any]]] = {}

    async def _default_api_call(self, tool: str, args: dict[str, Any]) -> Any:
        base_url = f"http://{self.settings.SKYDIVE_HOST}:{self.settings.SKYDIVE_PORT}"
        headers = {"X-SkyDive-Token": self.settings.SKYDIVE_LOCAL_TOKEN}
        async with httpx.AsyncClient(base_url=base_url, headers=headers, timeout=10.0) as client:
            resp = await client.post("/api/tool", json={"tool": tool, "args": args})
            resp.raise_for_status()
            return resp.json().get("result")

    async def dispatch(self, name: str, args: dict[str, Any] | None = None) -> dict[str, Any]:
        """Execute a tool call by name and return a JSON-serializable response dict."""
        call_args = dict(args or {})

        if name == "stop_listening":
            if self._on_stop_listening is not None:
                self._on_stop_listening()
            return normalize_tool_response({"success": True, "status": "listening_stopped"})

        if name == "enter_sleep":
            if self._on_enter_sleep is not None:
                self._on_enter_sleep()
            return normalize_tool_response({"success": True, "status": "entering_deep_sleep"})

        if name == "confirm_action":
            cid = call_args.get("confirmation_id")
            if not isinstance(cid, str) or cid not in self._pending_confirmations:
                return normalize_tool_response({
                    "success": False,
                    "error_code": "ERR_PERMISSION_DENIED",
                    "error_message": f"Unknown or expired confirmation_id '{cid}'.",
                })
            orig_tool, orig_args = self._pending_confirmations.pop(cid)
            orig_args["confirmation_id"] = cid
            return await self._invoke_backend(orig_tool, orig_args)

        if name not in SUPPORTED_BACKEND_TOOLS:
            return normalize_tool_response({
                "success": False,
                "error_code": "ERR_PERMISSION_DENIED",
                "error_message": f"Unknown tool '{name}'.",
            })

        return await self._invoke_backend(name, call_args)

    async def _invoke_backend(self, tool: str, args: dict[str, Any]) -> dict[str, Any]:
        caller = self._api_caller or self._default_api_call
        try:
            result = await caller(tool, args)
        except httpx.HTTPStatusError as exc:
            return normalize_tool_response({
                "success": False,
                "error_code": "ERR_PERMISSION_DENIED",
                "error_message": f"Backend HTTP {exc.response.status_code}: {exc.response.text}",
            })
        except Exception as exc:
            logger.warning("Tool dispatch error for %s: %s", tool, exc)
            return normalize_tool_response({
                "success": False,
                "error_code": "ERR_TIMEOUT",
                "error_message": f"Failed to reach local backend: {exc}",
            })

        if isinstance(result, dict) and result.get("status") == "confirmation_required":
            cid = result.get("confirmation_id")
            if isinstance(cid, str):
                self._pending_confirmations[cid] = (tool, dict(args))

        return normalize_tool_response(result)
