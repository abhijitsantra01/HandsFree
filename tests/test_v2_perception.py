"""Unit tests for v2.0 universal 3-layer browser perception & decision tools."""

from __future__ import annotations

import base64
from types import SimpleNamespace
from typing import Any

from backend.config import Settings
from backend.environment import EventHandler, GraphManager
from backend.tools import CommandResponse, PageTools, PolicyEngine
from backend.tools.page_tools import (
    parse_seek_value,
    parse_speed_value,
    parse_volume_value,
    resolve_quality_target,
)
from backend.voice.audio_io import AudioIO
from backend.voice.gemini_live_client import GeminiLiveClient
from backend.voice.tool_registry import ToolDispatcher, build_function_declarations


class MockBridge:
    def __init__(self, handler=None) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.handler = handler

    async def send_command(
        self,
        action: str,
        params: dict[str, Any],
        timeout_ms: int = 4000,
    ) -> CommandResponse:
        self.calls.append((action, params))
        if self.handler is not None:
            return self.handler(action, params)
        return CommandResponse(request_id="req_v2", success=True, data={})


def _seed_universal_graph(
    *,
    canvas_heavy: bool = True,
    focused_value: str | None = "Existing Text",
) -> GraphManager:
    gm = GraphManager()
    handler = EventHandler(gm)
    handler.handle_event(
        {
            "event_name": "browser_snapshot",
            "payload": {
                "profile_id": "AgentDev",
                "active_window_id": 1,
                "active_tab_id": 101,
                "windows": {
                    "1": {
                        "window_id": 1,
                        "focused": True,
                        "tabs": {
                            "101": {
                                "tab_id": 101,
                                "window_id": 1,
                                "index": 0,
                                "title": "Workspace App",
                                "url": "https://app.example.com/board",
                                "active": True,
                                "status": "complete",
                                "restricted": False,
                                "last_updated_ms": 1000,
                            }
                        },
                    }
                },
            },
        }
    )
    handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://app.example.com/board",
                "title": "Workspace App",
                "doc_id": "doc_u_1",
                "nav_gen": 1,
                "headings": ["Q4 Summary"],
                "focused_element": {
                    "uid": "sd_1_1",
                    "tag": "input",
                    "role": "textbox",
                    "name": "Formula Bar",
                    "value": focused_value,
                },
                "canvas_heavy": canvas_heavy,
                "text_excerpt": "Main report body text. " * 30,
                "tables": [
                    {
                        "headers": ["Name", "Score"],
                        "rows": [["Alice", "95"], ["Bob", "88"]],
                        "total_rows": 3,
                        "total_cols": 2,
                    }
                ],
                "elements": {
                    "sd_1_1": {
                        "uid": "sd_1_1",
                        "nav_gen": 1,
                        "tag": "input",
                        "role": "textbox",
                        "name": "Formula Bar",
                        "visible": True,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 1000,
                    }
                },
                "last_updated_ms": 1000,
            },
        }
    )
    return gm


def test_layer1_summary_canvas_focused_tables_and_read_page_content() -> None:
    gm = _seed_universal_graph(canvas_heavy=True, focused_value="Existing Text")
    summary = gm.get_page_summary(101)
    assert summary is not None
    assert summary["canvas_heavy"] is True
    assert summary["focused_element"]["value"] == "Existing Text"
    assert summary["tables_count"] == 1
    assert len(summary["text_excerpt"]) <= 400
    assert "sheet_context" not in summary

    tools = PageTools(gm, MockBridge(), PolicyEngine())
    content = tools.read_page_content(max_chars=500, include_tables=True, tab_id=101)
    assert content is not None
    assert len(content["text_excerpt"]) <= 500
    assert len(content["tables"]) == 1
    assert content["tables"][0]["headers"] == ["Name", "Score"]


def test_v2_voice_tool_schemas() -> None:
    decls = build_function_declarations()
    names = {d.name for d in decls}
    expected = {
        "read_page_content",
        "inspect_ax_tree",
        "act_on_ax_node",
        "capture_viewport",
        "click_at",
        "hover_at",
        "type_focused",
        "press_key",
        "control_media",
    }
    assert expected.issubset(names)
    assert "sheets_read" not in names
    assert "click_ax_node" not in names
    for decl in decls:
        assert str(decl.behavior).endswith("BLOCKING")


async def test_layer2_ax_tree_and_layer3_vision_and_modifiers() -> None:
    gm = _seed_universal_graph()
    fake_jpeg = b"\xff\xd8\xff\xe0FAKEJPEG"
    fake_b64 = base64.b64encode(fake_jpeg).decode("ascii")

    def bridge_handler(action: str, params: dict[str, Any]) -> CommandResponse:
        if action == "inspect_ax_tree":
            return CommandResponse(
                success=True,
                data={
                    "nodes": [
                        {
                            "ref": "ax_1",
                            "role": "button",
                            "name": "Insert",
                            "value": None,
                            "focused": False,
                            "disabled": False,
                            "region": "toolbar:Main",
                        }
                    ],
                    "total_matched": 1,
                },
            )
        if action == "capture_viewport":
            return CommandResponse(
                success=True,
                data={
                    "image_base64": fake_b64,
                    "mime_type": "image/jpeg",
                    "width": 1280,
                    "height": 720,
                    "device_pixel_ratio": 1,
                },
            )
        return CommandResponse(success=True, data={"action": action, **params})

    bridge = MockBridge(handler=bridge_handler)
    tools = PageTools(gm, bridge, PolicyEngine())

    # Layer 2 AXTree + unified act_on_ax_node
    ax = await tools.inspect_ax_tree(query="Insert", role="button")
    assert ax["success"] is True
    assert ax["data"]["nodes"][0]["region"] == "toolbar:Main"

    act = await tools.act_on_ax_node("ax_1", action="type", text="hello", clear_first=True, press_enter=True)
    assert act["success"] is True
    assert bridge.calls[-1][0] == "act_on_ax_node"
    assert bridge.calls[-1][1]["clear_first"] is True

    bad_act = await tools.act_on_ax_node("ax_1", action="drag")
    assert bad_act["error_code"] == "ERR_PERMISSION_DENIED"

    # Layer 3 click_at, type_focused, and modifier press_key combos
    click_xy = await tools.click_at(300, 220, double_click=True, button="left")
    assert click_xy["success"] is True
    assert bridge.calls[-1][1]["double_click"] is True

    typed_f = await tools.type_focused("=SUM(A1:A5)", press_enter=True, clear_first=True)
    assert typed_f["success"] is True
    assert bridge.calls[-1][0] == "type_focused"

    # type_focused returns verified_text on success and ERR_INPUT_NOT_ACCEPTED when empty
    def verify_bridge_handler(action: str, params: dict[str, Any]) -> CommandResponse:
        if action == "type_focused" and params.get("text") == "REJECT_ME":
            return CommandResponse(
                success=False,
                error_code="ERR_INPUT_NOT_ACCEPTED",
                error_message="Input text did not register in active element.",
                data={"typed": "REJECT_ME", "verified_text": "", "active_tag": "canvas", "active_role": ""},
            )
        return CommandResponse(
            success=True,
            data={"typed": params.get("text", ""), "verified_text": params.get("text", ""), "active_tag": "div", "active_role": "textbox"},
        )

    verify_tools = PageTools(gm, MockBridge(handler=verify_bridge_handler), PolicyEngine())
    ok_verify = await verify_tools.type_focused("Budget")
    assert ok_verify["success"] is True
    assert ok_verify["data"]["verified_text"] == "Budget"

    fail_verify = await verify_tools.type_focused("REJECT_ME")
    assert fail_verify["success"] is False
    assert fail_verify["error_code"] == "ERR_INPUT_NOT_ACCEPTED"
    assert fail_verify["data"]["verified_text"] == ""

    for combo in ("Control+a", "Shift+Tab", "Alt+ArrowLeft", "PageDown"):
        res = await tools.press_key(combo)
        assert res["success"] is True

    bad_combo = await tools.press_key("Control+InvalidKey")
    assert bad_combo["error_code"] == "ERR_PERMISSION_DENIED"

    # capture_viewport strips base64 from FunctionResponse and streams JPEG via send_realtime_input(media=...)
    settings = Settings(_env_file=None, GEMINI_API_KEY="k")

    async def mock_api_caller(_tool: str, _args: dict[str, Any]) -> dict[str, Any]:
        return await tools.capture_viewport()

    client = GeminiLiveClient(
        settings,
        ToolDispatcher(settings, api_caller=mock_api_caller),
        AudioIO(),
    )
    sent_tool_resps: list[Any] = []
    sent_media: list[Any] = []

    class MockSession:
        async def send_tool_response(self, function_responses: list[Any]) -> None:
            sent_tool_resps.extend(function_responses)

        async def send_realtime_input(self, **kwargs: Any) -> None:
            sent_media.append(kwargs)

    await client.handle_server_message(
        SimpleNamespace(
            server_content=None,
            tool_call=SimpleNamespace(function_calls=[SimpleNamespace(id="v1", name="capture_viewport", args={})]),
        ),
        MockSession(),
    )
    assert len(sent_tool_resps) == 1
    assert "image_base64" not in sent_tool_resps[0].response["data"]
    assert sent_tool_resps[0].response["data"]["status"] == "viewport_sent_to_vision"
    assert len(sent_media) == 1
    assert sent_media[0]["media"].data == fake_jpeg


async def test_hover_and_extended_media_controls() -> None:
    # 1. Quality resolution mapping
    avail = ["hd1080", "hd720", "large", "medium", "auto"]
    assert resolve_quality_target("highest", avail) == "hd1080"
    assert resolve_quality_target("lowest", avail) == "medium"
    assert resolve_quality_target("higher", avail, current="hd720") == "hd1080"
    assert resolve_quality_target("lower", avail, current="hd720") == "large"
    assert resolve_quality_target("auto", avail) == "auto"
    assert resolve_quality_target("1080p", avail) == "hd1080"
    # Closest-available fallback when requested 2160p is unavailable
    assert resolve_quality_target("2160p", avail) == "hd1080"

    # 2. Speed, seek, and volume helpers
    assert parse_speed_value("1.5") == 1.5
    assert parse_speed_value("faster", current=1.25) == 1.5
    assert parse_speed_value("slower", current=0.25) == 0.25
    assert parse_speed_value("9.0") == 4.0

    assert parse_seek_value("+10", current=20.0, duration=120.0) == 30.0
    assert parse_seek_value("-15", current=5.0, duration=120.0) == 0.0
    assert parse_seek_value("1:30", current=0.0, duration=120.0) == 90.0

    assert parse_volume_value("up", current=50) == 65
    assert parse_volume_value("down", current=10) == 0
    assert parse_volume_value("80") == 80

    # 3. Tool dispatch for hover_at, act_on_ax_node(action="hover"), and control_media(..., value=...)
    gm = _seed_universal_graph()
    bridge = MockBridge()
    tools = PageTools(gm, bridge, PolicyEngine())

    hov_xy = await tools.hover_at(450, 120)
    assert hov_xy["success"] is True
    assert bridge.calls[-1][0] == "hover_at"
    assert bridge.calls[-1][1] == {"tab_id": 101, "x": 450, "y": 120}

    hov_ax = await tools.act_on_ax_node("ax_2", action="hover")
    assert hov_ax["success"] is True
    assert bridge.calls[-1][0] == "act_on_ax_node"
    assert bridge.calls[-1][1]["action"] == "hover"

    for m_act, m_val in [
        ("set_quality", "1080p"),
        ("set_speed", "1.5"),
        ("seek", "+10"),
        ("set_volume", "up"),
        ("captions", "on"),
    ]:
        res = await tools.control_media(m_act, value=m_val)
        assert res["success"] is True
        assert bridge.calls[-1][0] == "control_media"
        assert bridge.calls[-1][1] == {"tab_id": 101, "action": m_act, "value": m_val}


async def test_cdp_tools_safe_clear_and_clean_ws_disconnect() -> None:
    from pathlib import Path

    from websockets import exceptions as ws_exceptions
    from websockets.frames import Close

    from backend.voice.gemini_live_client import SYSTEM_INSTRUCTION

    cdp_src = Path("chrome_extension/cdp_tools.js").read_text(encoding="utf-8")
    assert "is_editable_target" in cdp_src
    assert "clearActiveEditableTarget" in cdp_src
    assert "focusInnerEditableForAxNode" in cdp_src
    assert "dispatchTextAsKeystrokes" in cdp_src
    assert "ERR_NOT_EDITABLE" in cdp_src
    assert "ERR_CELL_JUMP_FAILED" in cdp_src
    assert "resolveEditableClickPoint" in cdp_src
    assert "readActiveCellIndicator" in cdp_src
    assert "Math.min(24, rect.width * 0.3)" in cdp_src
    assert "if (shouldSelect && typeof el.select === 'function')" in cdp_src
    assert "if (currentText.trim().length === 0) return false;" in cdp_src
    assert "if (clearFirst && state.is_editable_target && state.verified_text.trim().length > 0)" in cdp_src
    assert "!state.verified_text.includes(textStr)" in cdp_src
    assert "ERR_INPUT_NOT_ACCEPTED" in cdp_src
    assert "const targetW = Math.max(1, Math.round(cssWidth));" in cdp_src

    assert "NEVER a whole column" in SYSTEM_INSTRUCTION
    assert "ERR_INPUT_NOT_ACCEPTED" in SYSTEM_INSTRUCTION
    assert "ERR_CELL_JUMP_FAILED" in SYSTEM_INSTRUCTION
    assert "active_cell" in SYSTEM_INSTRUCTION
    assert "English by default" in SYSTEM_INSTRUCTION

    # act_on_ax_node(action="type") rejects non-editable gridcell with ERR_NOT_EDITABLE
    gm = _seed_universal_graph()

    def gridcell_handler(action: str, _params: dict[str, Any]) -> CommandResponse:
        if action == "act_on_ax_node":
            return CommandResponse(
                success=False,
                error_code="ERR_NOT_EDITABLE",
                error_message="Target node is not a text input.",
                data={},
            )
        return CommandResponse(success=True, data={})

    grid_tools = PageTools(gm, MockBridge(handler=gridcell_handler), PolicyEngine())
    non_edit = await grid_tools.act_on_ax_node("ax_1", action="type", text="Employee Name")
    assert non_edit["success"] is False
    assert non_edit["error_code"] == "ERR_NOT_EDITABLE"

    # Name box cell jump failure returns ERR_CELL_JUMP_FAILED, and success includes active_cell
    def cell_jump_handler(action: str, params: dict[str, Any]) -> CommandResponse:
        if action == "act_on_ax_node" and params.get("text") == "Z99":
            return CommandResponse(
                success=False,
                error_code="ERR_CELL_JUMP_FAILED",
                error_message="Name box did not switch to target cell.",
                data={"target_cell": "Z99", "active_cell": "A1"},
            )
        return CommandResponse(success=True, data={"active_cell": "B1", "verified_text": "B1"})

    jump_tools = PageTools(gm, MockBridge(handler=cell_jump_handler), PolicyEngine())
    jump_fail = await jump_tools.act_on_ax_node("ax_nb", action="type", text="Z99", press_enter=True)
    assert jump_fail["success"] is False
    assert jump_fail["error_code"] == "ERR_CELL_JUMP_FAILED"

    jump_ok = await jump_tools.act_on_ax_node("ax_nb", action="type", text="B1", press_enter=True)
    assert jump_ok["success"] is True
    assert jump_ok["data"]["active_cell"] == "B1"

    # type_focused rejects partial/non-matching verified_text with ERR_INPUT_NOT_ACCEPTED
    def mismatch_handler(action: str, params: dict[str, Any]) -> CommandResponse:
        return CommandResponse(
            success=False,
            error_code="ERR_INPUT_NOT_ACCEPTED",
            error_message="Input text did not register.",
            data={
                "typed": params.get("text", ""),
                "verified_text": "Other",
                "active_tag": "div",
                "active_role": "textbox",
            },
        )

    mismatch_tools = PageTools(gm, MockBridge(handler=mismatch_handler), PolicyEngine())
    fail_res = await mismatch_tools.type_focused("Employee Name", clear_first=True, press_enter=True)
    assert fail_res["success"] is False
    assert fail_res["error_code"] == "ERR_INPUT_NOT_ACCEPTED"

    # GeminiLiveClient.run_session exits cleanly on ConnectionClosedError / APIError with no unretrieved task exceptions
    from google.genai import errors as genai_errors

    settings = Settings(_env_file=None, GEMINI_API_KEY="k")
    client = GeminiLiveClient(
        settings,
        ToolDispatcher(settings, api_caller=lambda *_a, **_kw: None),
        AudioIO(),
    )

    class ClosingSession:
        async def send_realtime_input(self, **_kwargs: Any) -> None:
            raise ws_exceptions.ConnectionClosedError(Close(1006, "abnormal"), None)

        async def receive(self):
            raise genai_errors.APIError(1000, {"error": {"message": "closed"}}, None)
            yield  # pragma: no cover

    await client.run_session(ClosingSession())
    assert client._session_break_event.is_set()


def test_silent_debugger_and_chromatic_overlay_wiring() -> None:
    import json
    from pathlib import Path

    manifest = json.loads(Path("chrome_extension/manifest.json").read_text(encoding="utf-8"))
    cs_files = manifest["content_scripts"][0]["js"]
    assert "task_overlay.js" in cs_files
    assert cs_files.index("task_overlay.js") < cs_files.index("content.js")

    bg_src = Path("chrome_extension/background.js").read_text(encoding="utf-8")
    assert "executeMediaControlInMainWorld" in bg_src
    assert 'world: "MAIN"' in bg_src
    assert "DEBUGGER_DETACH_GRACE_MS = 400" in bg_src
    assert "beginTabOverlay" in bg_src
    assert "endTabOverlay" in bg_src
    assert "SKYDIVE_OVERLAY" in bg_src
    assert "set_ai_status" in bg_src
    assert "syncActionBadgeAndStorage" in bg_src
    assert '"task_overlay.js"' in bg_src
    # control_media should no longer call controlMediaExtended / withDebugger
    assert "controlMediaExtended" not in bg_src

    overlay_src = Path("chrome_extension/task_overlay.js").read_text(encoding="utf-8")
    assert "skydive-chromatic-host" in overlay_src
    assert 'data-skydive-ignore", "true"' in overlay_src
    assert "pointer-events: none" in overlay_src
    assert "backdrop-filter: blur(14px)" in overlay_src
    assert "assets/thinking_orb.json" in overlay_src
    assert "top: 12px;" in overlay_src
    assert "right: 18px;" in overlay_src
    assert "SkyDiveLottieOrb" in overlay_src
    assert "innerHTML =" not in overlay_src

    popup_html = Path("chrome_extension/popup.html").read_text(encoding="utf-8")
    popup_js = Path("chrome_extension/popup.js").read_text(encoding="utf-8")
    assert "popup-orb" in popup_html
    assert "SkyDiveLottieOrb?.mount" in popup_js
    assert "requestAnimationFrame(" not in overlay_src
    assert "animation-play-state: paused" in overlay_src

    content_src = Path("chrome_extension/content.js").read_text(encoding="utf-8")
    assert "SKYDIVE_CONN_STATE" in content_src
    assert "visibilitychange" in content_src
    assert "get_conn_state" in content_src
    assert "observer.disconnect()" in content_src

    ws_src = Path("chrome_extension/ws_client.js").read_text(encoding="utf-8")
    assert "SKYDIVE_CONN_STATE" in ws_src
    assert "isWsConnected" in ws_src

    orb_json = json.loads(Path("chrome_extension/assets/thinking_orb.json").read_text(encoding="utf-8"))
    assert orb_json["fr"] == 30
    assert len(orb_json["layers"]) > 10
    war = manifest.get("web_accessible_resources", [])
    assert any("assets/thinking_orb.json" in entry.get("resources", []) for entry in war)

    walker_src = Path("chrome_extension/dom_walker.js").read_text(encoding="utf-8")
    assert 'data-skydive-ignore="true"' in walker_src

    cdp_src = Path("chrome_extension/cdp_tools.js").read_text(encoding="utf-8")
    assert "setOverlaySuspended?.(tab.id, true)" in cdp_src
    assert "setOverlaySuspended?.(tab.id, false)" in cdp_src

    ps1 = Path("scripts/launch_agent_chrome.ps1").read_text(encoding="utf-8")
    bat = Path("scripts/launch_agent_chrome.bat").read_text(encoding="utf-8")
    assert "--silent-debugger-extension-api" in ps1
    assert "launch_agent_chrome.ps1" in bat


def test_metrics_logger_rotation_and_default_sleep(tmp_path) -> None:
    from backend.voice.metrics import MetricsLogger

    log_file = tmp_path / "metrics.jsonl"
    metrics = MetricsLogger(log_path=log_file, max_bytes=120)
    for i in range(6):
        metrics.record("tool_exec", tool=f"t_{i}", tool_exec_ms=12.5, success=True)

    backup = tmp_path / "metrics.jsonl.1"
    assert backup.exists()
    assert log_file.exists()
    assert log_file.stat().st_size < 250
    assert Settings(_env_file=None).VOICE_DEEP_SLEEP_SEC == 25.0
