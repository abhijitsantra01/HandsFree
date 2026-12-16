"""Unit tests for Phase 4 Environment Graph, Schemas, and EventHandler."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from backend.config import Settings
from backend.environment import (
    ElementNode,
    EventHandler,
    GraphManager,
)


def _make_browser_snapshot_event() -> dict:
    return {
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
                            "title": "GitHub",
                            "url": "https://github.com/user/repo?tab=issues#top",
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
                },
                "2": {
                    "window_id": 2,
                    "focused": False,
                    "tabs": {
                        "201": {
                            "tab_id": 201,
                            "window_id": 2,
                            "index": 0,
                            "title": "Example",
                            "url": "https://example.com/path?q=1",
                            "active": True,
                            "status": "complete",
                            "restricted": False,
                            "last_updated_ms": 1000,
                        }
                    },
                },
            },
        },
    }


def _make_element(
    uid: str,
    nav_gen: int = 1,
    role: str = "button",
    name: str = "Submit",
    visible: bool = True,
    enabled: bool = True,
    input_type: str | None = None,
    sensitive: bool = False,
) -> dict:
    return {
        "uid": uid,
        "nav_gen": nav_gen,
        "tag": "input" if input_type else "button",
        "role": role,
        "name": name,
        "input_type": input_type,
        "placeholder": None,
        "visible": visible,
        "enabled": enabled,
        "sensitive": sensitive,
        "redacted_value": "[REDACTED]" if sensitive else None,
        "bounds": {"x": 10, "y": 20, "width": 100, "height": 32},
        "last_updated_ms": 2000,
    }


def test_settings_defaults() -> None:
    settings = Settings(_env_file=None)
    assert settings.SKYDIVE_HOST == "127.0.0.1"
    assert settings.SKYDIVE_PORT == 8765
    assert settings.ALLOWED_PROFILE_ID == "AgentDev"


def test_browser_snapshot_and_multi_window_isolation() -> None:
    gm = GraphManager()
    handler = EventHandler(gm)

    res = handler.handle_event(_make_browser_snapshot_event())
    assert res.ok is True
    assert gm.get_tab_count() == {"count": 3, "windows": 2}

    active = gm.get_active_tab()
    assert active is not None
    assert active["tab_id"] == 101
    assert active["domain"] == "github.com"

    # Switch focus to window 2; window 1 tab 101 remains active in window 1,
    # while global active_tab_id switches to window 2's active tab 201.
    res = handler.handle_event(
        {"event_name": "window_focus_changed", "payload": {"window_id": 2}}
    )
    assert res.ok is True
    assert gm.graph.active_window_id == 2
    assert gm.graph.active_tab_id == 201
    assert gm.graph.windows[1].tabs[101].active is True

    # WINDOW_ID_NONE (-1) must be ignored without wiping active_window_id
    res = handler.handle_event(
        {"event_name": "window_focus_changed", "payload": {"window_id": -1}}
    )
    assert res.ok is True
    assert gm.graph.active_window_id == 2


def test_tab_removal_cascades_to_pages() -> None:
    gm = GraphManager()
    handler = EventHandler(gm)
    handler.handle_event(_make_browser_snapshot_event())

    snap_res = handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://github.com/",
                "title": "GitHub",
                "nav_gen": 1,
                "headings": ["Repositories"],
                "elements": {"sd_1_1": _make_element("sd_1_1", nav_gen=1, name="New")},
                "last_updated_ms": 2000,
            },
        }
    )
    assert snap_res.ok is True
    assert 101 in gm.graph.pages

    rem_res = handler.handle_event(
        {"event_name": "tab_removed", "payload": {"tab_id": 101, "window_id": 1}}
    )
    assert rem_res.ok is True
    assert 101 not in gm.graph.pages
    assert 101 not in gm.graph.windows[1].tabs
    assert gm.get_tab_count() == {"count": 2, "windows": 2}


def test_page_snapshot_and_incremental_diff() -> None:
    gm = GraphManager()
    handler = EventHandler(gm)
    handler.handle_event(_make_browser_snapshot_event())

    handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://example.com",
                "title": "Example",
                "nav_gen": 1,
                "headings": ["Main"],
                "elements": {
                    "sd_1_1": _make_element("sd_1_1", nav_gen=1, name="Save"),
                    "sd_1_2": _make_element("sd_1_2", nav_gen=1, name="Cancel"),
                },
                "last_updated_ms": 2000,
            },
        }
    )

    diff_res = handler.handle_event(
        {
            "event_name": "page_diff",
            "tab_id": 101,
            "payload": {
                "nav_gen": 1,
                "url": "https://example.com",
                "title": "Example Updated",
                "headings": ["Main", "Section 2"],
                "added": [_make_element("sd_1_3", nav_gen=1, name="Injected Button")],
                "updated": [_make_element("sd_1_1", nav_gen=1, name="Save", enabled=False)],
                "removed": ["sd_1_2"],
                "last_updated_ms": 2500,
            },
        }
    )
    assert diff_res.ok is True
    page = gm.graph.pages[101]
    assert "sd_1_3" in page.elements
    assert "sd_1_2" not in page.elements
    assert page.elements["sd_1_1"].enabled is False
    assert page.headings == ["Main", "Section 2"]


def test_stale_nav_gen_rejection_and_element_validation() -> None:
    gm = GraphManager()
    handler = EventHandler(gm)
    handler.handle_event(_make_browser_snapshot_event())

    # Baseline at nav_gen=2
    handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://example.com/v2",
                "title": "V2",
                "nav_gen": 2,
                "headings": ["V2"],
                "elements": {"sd_2_1": _make_element("sd_2_1", nav_gen=2, name="Continue")},
                "last_updated_ms": 3000,
            },
        }
    )

    # Out-of-order older snapshot (nav_gen=1) must be rejected
    stale_snap = handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://example.com/v1",
                "title": "V1",
                "nav_gen": 1,
                "headings": ["V1"],
                "elements": {"sd_1_1": _make_element("sd_1_1", nav_gen=1, name="Old")},
                "last_updated_ms": 2000,
            },
        }
    )
    assert stale_snap.ok is False
    assert gm.graph.pages[101].nav_gen == 2

    # Stale diff (nav_gen=1) must be rejected
    stale_diff = handler.handle_event(
        {
            "event_name": "page_diff",
            "tab_id": 101,
            "payload": {
                "nav_gen": 1,
                "url": "https://example.com/v1",
                "title": "V1",
                "added": [_make_element("sd_1_9", nav_gen=1, name="Ghost")],
                "updated": [],
                "removed": [],
                "last_updated_ms": 2100,
            },
        }
    )
    assert stale_diff.ok is False
    assert "sd_1_9" not in gm.graph.pages[101].elements

    # Element freshness checks
    assert gm.validate_element(101, "sd_2_1", expected_nav_gen=2) == (True, None)
    assert gm.validate_element(101, "sd_1_1") == (False, "ERR_STALE_ELEMENT")
    assert gm.validate_element(101, "sd_2_1", expected_nav_gen=1) == (False, "ERR_STALE_ELEMENT")
    assert gm.validate_element(999, "sd_2_1") == (False, "ERR_TAB_NOT_FOUND")


def test_sensitive_redaction_and_context_compression() -> None:
    # Password input forces sensitive=True and redacted_value="[REDACTED]"
    pw_node = ElementNode.model_validate(
        {
            "uid": "sd_1_5",
            "nav_gen": 1,
            "tag": "input",
            "role": "textbox",
            "name": "Password",
            "input_type": "password",
            "visible": True,
            "enabled": True,
            "sensitive": False,
            "last_updated_ms": 1000,
        }
    )
    assert pw_node.sensitive is True
    assert pw_node.redacted_value == "[REDACTED]"

    # Reject non-[REDACTED] strings in redacted_value
    with pytest.raises(ValidationError):
        ElementNode.model_validate(
            {
                "uid": "sd_1_6",
                "nav_gen": 1,
                "tag": "input",
                "role": "textbox",
                "name": "Password",
                "input_type": "password",
                "visible": True,
                "enabled": True,
                "sensitive": True,
                "redacted_value": "SuperSecret123!",
                "last_updated_ms": 1000,
            }
        )

    gm = GraphManager()
    handler = EventHandler(gm)
    handler.handle_event(_make_browser_snapshot_event())

    tabs = gm.get_all_tabs()
    assert len(tabs) == 3
    # Query strings & hashes stripped
    assert tabs[0]["domain"] == "github.com"

    # Page summary caps headings at 10 & top_actions at 20; find_elements caps at 5
    many_elements = {
        f"sd_1_{i}": _make_element(f"sd_1_{i}", nav_gen=1, name=f"Login {i}")
        for i in range(1, 30)
    }
    handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://github.com/login?next=/dash#form",
                "title": "Sign in",
                "nav_gen": 1,
                "headings": [f"Heading {i}" for i in range(20)],
                "elements": many_elements,
                "last_updated_ms": 4000,
            },
        }
    )

    summary = gm.get_page_summary(101)
    assert summary is not None
    assert summary["domain"] == "github.com"
    assert len(summary["headings"]) == 10
    assert len(summary["top_actions"]) == 20

    matches = gm.find_elements("login", role="button", tab_id=101)
    assert len(matches) == 5


def test_find_elements_text_role_group_and_fallback() -> None:
    gm = GraphManager()
    handler = EventHandler(gm)
    handler.handle_event(_make_browser_snapshot_event())

    handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://www.youtube.com/",
                "title": "YouTube",
                "nav_gen": 1,
                "headings": ["Home"],
                "elements": {
                    "sd_1_1": {
                        "uid": "sd_1_1",
                        "nav_gen": 1,
                        "tag": "input",
                        "role": "combobox",
                        "name": "Search",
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

    # role="textbox" matches role="combobox" via TEXT_INPUT_ROLES
    matches = gm.find_elements("Search", role="textbox", tab_id=101)
    assert len(matches) == 1
    assert matches[0]["uid"] == "sd_1_1"
    assert matches[0]["role"] == "combobox"

    # Unmatched strict role falls back to query-only match
    fallback = gm.find_elements("Search", role="button", tab_id=101)
    assert len(fallback) == 1
    assert fallback[0]["uid"] == "sd_1_1"


def test_numbered_content_items_and_fuzzy_multiword_find() -> None:
    gm = GraphManager()
    handler = EventHandler(gm)
    handler.handle_event(_make_browser_snapshot_event())

    handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://www.youtube.com/results?search_query=gopal+bhar",
                "title": "YouTube",
                "nav_gen": 1,
                "headings": ["Search Results"],
                "elements": {
                    "sd_1_1": {
                        "uid": "sd_1_1",
                        "nav_gen": 1,
                        "tag": "a",
                        "role": "link",
                        "name": "Guide",
                        "href": "https://www.youtube.com/",
                        "in_main": False,
                        "visible": True,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 1000,
                    },
                    "sd_1_2": {
                        "uid": "sd_1_2",
                        "nav_gen": 1,
                        "tag": "a",
                        "role": "link",
                        "name": "Gopal Bhar Comedy Episode 1",
                        "href": "https://www.youtube.com/watch?v=111",
                        "in_main": True,
                        "visible": True,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 1000,
                    },
                    "sd_1_3": {
                        "uid": "sd_1_3",
                        "nav_gen": 1,
                        "tag": "a",
                        "role": "link",
                        "name": "Gopal Bhar King Maharaja Krishnachandra Full Episode",
                        "href": "https://www.youtube.com/watch?v=222",
                        "in_main": True,
                        "visible": True,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 1000,
                    },
                },
                "last_updated_ms": 1000,
            },
        }
    )

    summary = gm.get_page_summary(101)
    assert summary is not None
    items = summary["content_items"]
    # Navbar 'Guide' (in_main=False) is excluded; remaining items are 1-based
    assert [i["index"] for i in items] == [1, 2]
    assert items[0]["uid"] == "sd_1_2"
    assert items[1]["uid"] == "sd_1_3"

    # Multi-word fuzzy match finds the "king episode" video first
    matches = gm.find_elements("Gopal Bhar king episode", tab_id=101)
    assert len(matches) >= 1
    assert matches[0]["uid"] == "sd_1_3"


def test_doc_id_reset_and_header_search_in_summary_without_shifting_content_items() -> None:
    gm = GraphManager()
    handler = EventHandler(gm)
    handler.handle_event(_make_browser_snapshot_event())

    # 1. Baseline page with doc_id='doc_a' and nav_gen=3
    assert handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://example.com/app",
                "title": "App",
                "doc_id": "doc_a",
                "nav_gen": 3,
                "headings": ["App"],
                "elements": {},
                "last_updated_ms": 1000,
            },
        }
    ).ok is True

    # 2. Same doc_id with lower nav_gen=1 is rejected
    assert handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://example.com/app",
                "title": "App",
                "doc_id": "doc_a",
                "nav_gen": 1,
                "headings": ["Old"],
                "elements": {},
                "last_updated_ms": 900,
            },
        }
    ).ok is False

    # 3. New doc_id='doc_b' (e.g. same-URL reload or MPA navigation) resets nav_gen=1 cleanly
    assert handler.handle_event(
        {
            "event_name": "page_snapshot",
            "tab_id": 101,
            "payload": {
                "url": "https://example.com/app",
                "title": "App Reloaded",
                "doc_id": "doc_b",
                "nav_gen": 1,
                "headings": ["App"],
                "elements": {
                    "sd_1_1": {
                        "uid": "sd_1_1",
                        "nav_gen": 1,
                        "tag": "input",
                        "role": "textbox",
                        "name": "",
                        "input_type": "search",
                        "placeholder": "Ask anything",
                        "in_main": False,
                        "visible": True,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 2000,
                    },
                    "sd_1_2": {
                        "uid": "sd_1_2",
                        "nav_gen": 1,
                        "tag": "a",
                        "role": "link",
                        "name": "First Video",
                        "href": "https://example.com/watch?v=1",
                        "in_main": True,
                        "visible": True,
                        "enabled": True,
                        "sensitive": False,
                        "last_updated_ms": 2000,
                    },
                },
                "last_updated_ms": 2000,
            },
        }
    ).ok is True

    # Diff with old doc_id='doc_a' is rejected
    assert handler.handle_event(
        {
            "event_name": "page_diff",
            "tab_id": 101,
            "payload": {
                "doc_id": "doc_a",
                "nav_gen": 1,
                "url": "https://example.com/app",
                "title": "App",
                "added": [],
                "updated": [],
                "removed": [],
                "last_updated_ms": 2050,
            },
        }
    ).ok is False

    # Header search box appears in search_and_inputs AND list_page_items(kind="inputs"),
    # while 1-based content_items still starts at "First Video"
    summary = gm.get_page_summary(101)
    assert summary is not None
    assert [i["uid"] for i in summary["search_and_inputs"]] == ["sd_1_1"]
    assert [i["uid"] for i in summary["content_items"]] == ["sd_1_2"]
    assert summary["content_items"][0]["index"] == 1

    inputs = gm.list_page_items(kind="inputs", tab_id=101)
    assert [i["uid"] for i in inputs] == ["sd_1_1"]

    # find_elements("search box") matches <input type="search" placeholder="Ask anything">
    search_matches = gm.find_elements("search box", tab_id=101)
    assert len(search_matches) >= 1
    assert search_matches[0]["uid"] == "sd_1_1"


def test_malformed_events_are_handled_gracefully() -> None:
    gm = GraphManager()
    handler = EventHandler(gm)

    assert handler.handle_event("not-a-dict").ok is False
    assert handler.handle_event({}).ok is False
    assert handler.handle_event({"event_name": "tab_created", "payload": "bad"}).ok is False
    assert handler.handle_event({"event_name": "unknown_event", "payload": {}}).ok is False
    assert handler.handle_event({"event_name": "tab_created", "payload": {"tab_id": "bad"}}).ok is False
    assert handler.handle_event({"event_name": "page_snapshot", "payload": {"url": "https://a.com"}}).ok is False
