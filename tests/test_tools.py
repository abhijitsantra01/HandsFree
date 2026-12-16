"""Unit tests for Phase 5 BrowserTools and PageTools with a mock CommandBridge."""

from __future__ import annotations

from typing import Any

from backend.environment import EventHandler, GraphManager
from backend.tools import (
    BrowserTools,
    CommandResponse,
    PageTools,
    PolicyEngine,
)


class MockCommandBridge:
    def __init__(self, next_response: CommandResponse | None = None) -> None:
        self.calls: list[tuple[str, dict[str, Any], int]] = []
        self.next_response = next_response

    async def send_command(
        self,
        action: str,
        params: dict[str, Any],
        timeout_ms: int = 4000,
    ) -> CommandResponse:
        self.calls.append((action, params, timeout_ms))
        if self.next_response is not None:
            return self.next_response
        return CommandResponse(request_id="req_test", success=True, data={"action": action})


def _seed_graph() -> GraphManager:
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
                                "title": "Sample Page",
                                "url": "http://localhost:8000/sample_page.html",
                                "active": True,
                                "status": "complete",
                                "restricted": False,
                                "last_updated_ms": 1000,
                            },
                            "102": {
                                "tab_id": 102,
                                "window_id": 1,
                                "index": 1,
                                "title": "Settings",
                                "url": "chrome://settings",
                                "active": False,
                                "status": "complete",
                                "restricted": True,
                                "last_updated_ms": 1000,
                            },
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
                "url": "http://localhost:8000/sample_page.html",
                "title": "Sample Page",
                "nav_gen": 1,
                "headings": ["Sample Page"],
                "elements": {
                    "sd_1_1": {
                        "uid": "sd_1_1",
                        "nav_gen": 1,
                        "tag": "button",
                        "role": "button",
                        "name": "Learn More",
                        "visible": True,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 1000,
                    },
                    "sd_1_2": {
                        "uid": "sd_1_2",
                        "nav_gen": 1,
                        "tag": "button",
                        "role": "button",
                        "name": "Delete Account",
                        "visible": True,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 1000,
                    },
                    "sd_1_3": {
                        "uid": "sd_1_3",
                        "nav_gen": 1,
                        "tag": "button",
                        "role": "button",
                        "name": "Disabled Action",
                        "visible": True,
                        "enabled": False,
                        "sensitive": False,
                        "last_updated_ms": 1000,
                    },
                    "sd_1_4": {
                        "uid": "sd_1_4",
                        "nav_gen": 1,
                        "tag": "button",
                        "role": "button",
                        "name": "Hidden Action",
                        "visible": False,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 1000,
                    },
                    "sd_1_5": {
                        "uid": "sd_1_5",
                        "nav_gen": 1,
                        "tag": "input",
                        "role": "textbox",
                        "name": "Search Query",
                        "input_type": "search",
                        "visible": True,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 1000,
                    },
                    "sd_1_6": {
                        "uid": "sd_1_6",
                        "nav_gen": 1,
                        "tag": "input",
                        "role": "textbox",
                        "name": "Password",
                        "input_type": "password",
                        "visible": True,
                        "enabled": True,
                        "sensitive": True,
                        "redacted_value": "[REDACTED]",
                        "last_updated_ms": 1000,
                    },
                },
                "last_updated_ms": 1000,
            },
        }
    )
    return gm


async def test_browser_tools_read_and_actions() -> None:
    gm = _seed_graph()
    bridge = MockCommandBridge()
    tools = BrowserTools(gm, bridge, PolicyEngine())

    assert tools.get_tab_count() == {"count": 2, "windows": 1}
    assert len(tools.get_all_tabs()) == 2
    assert tools.get_active_tab()["tab_id"] == 101

    # Missing tab returns ERR_TAB_NOT_FOUND without calling bridge
    missing = await tools.switch_tab(999)
    assert missing["error_code"] == "ERR_TAB_NOT_FOUND"
    assert bridge.calls == []

    # Valid switch_tab dispatches to bridge
    switched = await tools.switch_tab(102)
    assert switched["success"] is True
    assert bridge.calls[-1][0] == "switch_tab"

    # switch_tab by query resolves matching tab_id directly
    switched_q = await tools.switch_tab(query="Sample")
    assert switched_q["success"] is True
    assert bridge.calls[-1][1] == {"tab_id": 101}

    # Blocked URL scheme returns ERR_PERMISSION_DENIED
    blocked_nav = await tools.navigate_to_url("javascript:alert(1)", tab_id=101)
    assert blocked_nav["error_code"] == "ERR_PERMISSION_DENIED"

    # Valid navigation dispatches to bridge
    ok_nav = await tools.navigate_to_url("https://www.google.com", tab_id=101)
    assert ok_nav["success"] is True

    # navigate_history validates action and dispatches to bridge
    for hist_action in ("back", "forward", "reload"):
        hist_res = await tools.navigate_history(hist_action, tab_id=101)
        assert hist_res["success"] is True
        assert bridge.calls[-1][0] == "navigate_history"
        assert bridge.calls[-1][1] == {"tab_id": 101, "action": hist_action}

    hist_bad = await tools.navigate_history("jump", tab_id=101)
    assert hist_bad["error_code"] == "ERR_PERMISSION_DENIED"

    # Closing >1 tab requires Tier-3 confirmation before dispatching
    multi_close = await tools.close_tab(tab_ids=[101, 102])
    assert multi_close["status"] == "confirmation_required"
    assert len(bridge.calls) == 6

    confirmed_close = await tools.close_tab(
        tab_ids=[101, 102],
        confirmation_id=multi_close["confirmation_id"],
    )
    assert confirmed_close["success"] is True
    assert bridge.calls[-1][0] == "close_tab"


async def test_page_tools_validation_and_policy_gates() -> None:
    gm = _seed_graph()
    bridge = MockCommandBridge()
    tools = PageTools(gm, bridge, PolicyEngine())

    # Restricted page blocks actions before hitting bridge
    restricted = await tools.click_element("sd_1_1", tab_id=102)
    assert restricted["error_code"] == "ERR_RESTRICTED_PAGE"

    # Stale/missing element returns ERR_STALE_ELEMENT
    stale = await tools.click_element("sd_1_999", tab_id=101)
    assert stale["error_code"] == "ERR_STALE_ELEMENT"

    # Disabled or hidden element returns ERR_ELEMENT_NOT_INTERACTABLE
    disabled = await tools.click_element("sd_1_3", tab_id=101)
    assert disabled["error_code"] == "ERR_ELEMENT_NOT_INTERACTABLE"
    hidden = await tools.click_element("sd_1_4", tab_id=101)
    assert hidden["error_code"] == "ERR_ELEMENT_NOT_INTERACTABLE"

    # Standard Tier-2 click executes immediately
    safe_click = await tools.click_element("sd_1_1", tab_id=101)
    assert safe_click["success"] is True
    assert bridge.calls[-1][0] == "click_element"

    # Tier-3 keyword click requires confirmation
    danger_click = await tools.click_element("sd_1_2", tab_id=101)
    assert danger_click["status"] == "confirmation_required"

    # Tier-2 type_text executes immediately (including press_enter=True)
    safe_type = await tools.type_text("sd_1_5", "hello", tab_id=101, press_enter=True)
    assert safe_type["success"] is True
    assert bridge.calls[-1][0] == "type_text"
    assert bridge.calls[-1][1]["press_enter"] is True

    # Tier-3 password type_text requires confirmation
    pw_type = await tools.type_text("sd_1_6", "secret", tab_id=101)
    assert pw_type["status"] == "confirmation_required"

    # control_media & press_key validation and dispatch
    for media_action in ("fullscreen", "minimize", "restore", "theater"):
        media_ok = await tools.control_media(media_action, tab_id=101)
        assert media_ok["success"] is True
        assert bridge.calls[-1][0] == "control_media"
        assert bridge.calls[-1][1]["action"] == media_action

    media_bad = await tools.control_media("rewind_forever", tab_id=101)
    assert media_bad["error_code"] == "ERR_PERMISSION_DENIED"

    key_ok = await tools.press_key("Enter", tab_id=101)
    assert key_ok["success"] is True
    assert bridge.calls[-1][0] == "press_key"
    assert bridge.calls[-1][1]["key"] == "Enter"

    key_bad = await tools.press_key("Ctrl+Alt+Del", tab_id=101)
    assert key_bad["error_code"] == "ERR_PERMISSION_DENIED"

    # list_page_items returns 1-based items
    items = tools.list_page_items(kind="all", tab_id=101)
    assert len(items) >= 1
    assert items[0]["index"] == 1

    # refresh_page_state dispatches to bridge and blocks restricted pages
    refreshed = await tools.refresh_page_state(tab_id=101)
    assert refreshed["success"] is True
    assert bridge.calls[-1][0] == "refresh_page_state"
    restricted_refresh = await tools.refresh_page_state(tab_id=102)
    assert restricted_refresh["error_code"] == "ERR_RESTRICTED_PAGE"
