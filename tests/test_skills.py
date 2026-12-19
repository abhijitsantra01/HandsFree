"""Unit tests for Phase 1 & Phase 2 Skill Engine."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from backend.cli_runner import handle_line
from backend.config import Settings
from backend.environment import EventHandler, GraphManager
from backend.main import create_app
from backend.skills import SkillEntry, SkillRegistry, SkillStep, execute_skill
from backend.tools import CommandResponse, PageTools, PolicyEngine
from backend.voice.gemini_live_client import SYSTEM_INSTRUCTION
from backend.voice.tool_registry import ToolDispatcher, build_function_declarations


class _DummyBridge:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def send_command(
        self,
        action: str,
        params: dict[str, Any],
        timeout_ms: int = 4000,
    ) -> CommandResponse:
        self.calls.append((action, params))
        return CommandResponse(request_id="req_skill", success=True, data={})


def _seed_page(url: str, *, title: str = "Test Page") -> GraphManager:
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
                                "title": title,
                                "url": url,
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
                "url": url,
                "title": title,
                "doc_id": "doc_s1",
                "nav_gen": 1,
                "headings": [title],
                "elements": {
                    "sd_1_1": {
                        "uid": "sd_1_1",
                        "nav_gen": 1,
                        "tag": "input",
                        "role": "searchbox",
                        "name": "Search",
                        "input_type": "search",
                        "placeholder": "Search...",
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
                        "name": "Main Video",
                        "href": "https://www.youtube.com/watch?v=abc",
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
    return gm


def _make_custom_registry(tmp_path: Path, skills: list[dict[str, Any]]) -> SkillRegistry:
    builtin_dir = tmp_path / "builtin"
    builtin_dir.mkdir(exist_ok=True)
    (builtin_dir / "custom.json").write_text(json.dumps(skills), encoding="utf-8")
    return SkillRegistry(builtin_dir=builtin_dir, learned_path=tmp_path / "none.json")


def test_ram_cache_reload_and_learned_skills(tmp_path: Path, monkeypatch) -> None:
    builtin_dir = tmp_path / "builtin"
    builtin_dir.mkdir()
    (builtin_dir / "universal.json").write_text(
        json.dumps(
            [
                {
                    "id": "u_esc",
                    "domain": "universal",
                    "match_patterns": ["*"],
                    "trigger": "close popup",
                    "hint": "press_key('Escape')",
                    "steps": [{"tool": "press_key", "args": {"key": "Escape"}}],
                }
            ]
        ),
        encoding="utf-8",
    )
    learned_path = tmp_path / "learned_skills.json"

    registry = SkillRegistry(builtin_dir=builtin_dir, learned_path=learned_path)
    assert len(registry.skills) == 1
    assert isinstance(registry.skills[0], SkillEntry)
    assert registry.skills[0].steps == [SkillStep(tool="press_key", args={"key": "Escape"})]

    # Zero disk reads per turn after init: block Path.read_text and verify lookups still succeed
    def _fail_read(*_args: Any, **_kwargs: Any) -> str:
        raise AssertionError("Disk read should not occur during per-turn lookups")

    monkeypatch.setattr(Path, "read_text", _fail_read)
    skills = registry.get_skills_for_url("https://example.com")
    assert [s.id for s in skills] == ["u_esc"]
    assert registry.format_compact_hints("https://example.com") == [
        "[u_esc] close popup -> press_key('Escape')"
    ]

    # Restore read_text, add learned_skills.json, and verify reload() refreshes RAM cache
    monkeypatch.undo()
    learned_path.write_text(
        json.dumps(
            [
                {
                    "id": "learned_gh",
                    "domain": "github.com",
                    "match_patterns": ["github.com"],
                    "trigger": "open command palette",
                    "hint": "press_key('Control+k')",
                }
            ]
        ),
        encoding="utf-8",
    )
    registry.reload()
    gh_skills = registry.get_skills_for_url("https://github.com/org/repo")
    assert [s.id for s in gh_skills] == ["learned_gh", "u_esc"]
    assert gh_skills[0].source == "learned"


def test_builtin_domain_matching_and_spoofing_guard() -> None:
    registry = SkillRegistry()

    yt_ids = [s.id for s in registry.get_skills_for_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ")]
    assert yt_ids[:6] == [
        "yt_minimize",
        "yt_fullscreen",
        "yt_theater",
        "yt_next_video",
        "yt_prev_video",
        "yt_media",
    ]
    assert len(yt_ids) == 8
    assert yt_ids[6:] == ["universal_back", "universal_forward"]

    short_yt = [s.id for s in registry.get_skills_for_url("https://youtu.be/dQw4w9WgXcQ")]
    assert short_yt[:6] == [
        "yt_minimize",
        "yt_fullscreen",
        "yt_theater",
        "yt_next_video",
        "yt_prev_video",
        "yt_media",
    ]

    sheets_ids = [
        s.id
        for s in registry.get_skills_for_url("https://docs.google.com/spreadsheets/d/1abc/edit#gid=0")
    ]
    assert sheets_ids[:5] == [
        "sheets_inspect",
        "sheets_cell",
        "sheets_move",
        "sheets_jump_a1",
        "sheets_safe",
    ]
    assert len(sheets_ids) == 8

    # Google Docs must NOT match Google Sheets skills
    docs_ids = [s.id for s in registry.get_skills_for_url("https://docs.google.com/document/d/1abc/edit")]
    assert docs_ids == [
        "universal_back",
        "universal_forward",
        "universal_reload",
        "univ_tabs",
        "univ_search",
        "univ_undo",
        "univ_escape",
    ]

    gh_ids = [s.id for s in registry.get_skills_for_url("https://github.com/user/repo/issues")]
    assert gh_ids[:3] == ["gh_search", "gh_files", "gh_filter"]
    assert len(gh_ids) == 8

    # Unknown site and spoofed host/query receive universal skills only
    for url in (
        "https://example.org/articles",
        "https://evil.com/?q=youtube.com",
        "https://notyoutube.com/watch",
    ):
        matched = [s.id for s in registry.get_skills_for_url(url)]
        assert matched == [
            "universal_back",
            "universal_forward",
            "universal_reload",
            "univ_tabs",
            "univ_search",
            "univ_undo",
            "univ_escape",
        ]

    # Runnable built-in skills include concrete steps
    for skill_id in (
        "yt_minimize",
        "yt_next_video",
        "yt_prev_video",
        "sheets_jump_a1",
        "universal_back",
        "universal_forward",
    ):
        entry = registry.get_skill(skill_id)
        assert entry is not None
        assert len(entry.steps) >= 1


def test_compact_hint_format_and_token_budget(tmp_path: Path) -> None:
    registry = SkillRegistry()
    for url in (
        "https://www.youtube.com/watch?v=123",
        "https://docs.google.com/spreadsheets/d/123/edit",
        "https://github.com/org/repo",
        "https://unknown.example.net/",
    ):
        hints = registry.format_compact_hints(url, max_items=8)
        assert len(hints) >= 7
        for line in hints:
            assert line.startswith("[")
            assert "] " in line
            assert " -> " in line
        total_chars = sum(len(h) for h in hints)
        # ~4 chars per token -> 480 chars <= ~120 tokens
        assert total_chars <= 480

    # Verify max_chars guard caps oversized entries cleanly
    capped_reg = _make_custom_registry(
        tmp_path,
        [
            {
                "id": f"s_{i}",
                "domain": "universal",
                "match_patterns": ["*"],
                "trigger": "long trigger",
                "hint": "x" * 180,
            }
            for i in range(5)
        ],
    )
    capped_hints = capped_reg.format_compact_hints("https://example.com", max_items=8, max_chars=420)
    assert len(capped_hints) == 2
    assert sum(len(h) for h in capped_hints) <= 420


def test_get_page_summary_pushes_site_skills_without_altering_items() -> None:
    gm_yt = _seed_page("https://www.youtube.com/watch?v=abc", title="YouTube")
    summary_yt = gm_yt.get_page_summary(101)
    assert summary_yt is not None
    assert "site_skills" in summary_yt
    assert any(h.startswith("[yt_minimize]") for h in summary_yt["site_skills"])
    assert [i["uid"] for i in summary_yt["search_and_inputs"]] == ["sd_1_1"]
    assert [i["uid"] for i in summary_yt["content_items"]] == ["sd_1_2"]
    assert summary_yt["content_items"][0]["index"] == 1

    gm_sheets = _seed_page("https://docs.google.com/spreadsheets/d/1/edit", title="Budget")
    summary_sheets = gm_sheets.get_page_summary(101)
    assert summary_sheets is not None
    assert any(h.startswith("[sheets_jump_a1]") for h in summary_sheets["site_skills"])


def test_system_instruction_and_cli_skills_command(capsys) -> None:
    assert "site_skills" in SYSTEM_INSTRUCTION
    assert "get_page_summary" in SYSTEM_INSTRUCTION
    assert "run_skill(skill_id=...)" in SYSTEM_INSTRUCTION
    assert len(SYSTEM_INSTRUCTION) < 2600

    class FakeCli:
        def __init__(self) -> None:
            self.calls: list[tuple[str, dict[str, Any] | None]] = []

        def call_tool(self, tool: str, args: dict[str, Any] | None = None) -> Any:
            self.calls.append((tool, args))
            if tool == "get_page_summary":
                return {"url": "https://github.com/owner/repo"}
            if tool == "run_skill":
                return {"success": True, "skill_id": (args or {}).get("skill_id"), "completed_steps": 1}
            return None

    fake_cli = FakeCli()
    assert handle_line(fake_cli, "skills https://www.youtube.com/watch?v=xyz") is True
    out_explicit = json.loads(capsys.readouterr().out)
    assert out_explicit["url"] == "https://www.youtube.com/watch?v=xyz"
    assert any(h.startswith("[yt_minimize]") for h in out_explicit["site_skills"])

    assert handle_line(fake_cli, "skills") is True
    out_active = json.loads(capsys.readouterr().out)
    assert out_active["url"] == "https://github.com/owner/repo"
    assert any(h.startswith("[gh_search]") for h in out_active["site_skills"])

    assert handle_line(fake_cli, "runskill yt_minimize") is True
    out_run = json.loads(capsys.readouterr().out)
    assert out_run["success"] is True
    assert fake_cli.calls[-1] == ("run_skill", {"skill_id": "yt_minimize"})


async def test_youtube_shift_navigation_keys_allowed() -> None:
    gm = _seed_page("https://www.youtube.com/watch?v=abc", title="YouTube")
    bridge = _DummyBridge()
    tools = PageTools(gm, bridge, PolicyEngine())

    for combo in ("Shift+n", "Shift+p"):
        res = await tools.press_key(combo)
        assert res["success"] is True
        assert bridge.calls[-1] == ("press_key", {"tab_id": 101, "key": combo})


async def test_macro_execution_param_substitution_and_step_failure(tmp_path: Path) -> None:
    reg = _make_custom_registry(
        tmp_path,
        [
            {
                "id": "yt_search_play",
                "domain": "youtube.com",
                "match_patterns": ["youtube.com"],
                "trigger": "search video",
                "hint": "press / then type",
                "steps": [
                    {"tool": "press_key", "args": {"key": "/"}},
                    {"tool": "type_focused", "args": {"text": "{query}", "press_enter": True}},
                ],
            },
            {
                "id": "no_steps",
                "domain": "universal",
                "match_patterns": ["*"],
                "trigger": "hint only",
                "hint": "no steps",
                "steps": [],
            },
        ],
    )

    calls: list[tuple[str, dict[str, Any]]] = []

    async def ok_dispatcher(tool: str, args: dict[str, Any]) -> dict[str, Any]:
        calls.append((tool, dict(args)))
        return {"success": True, "tool": tool}

    # 1. Valid multi-step macro with {param} substitution and tab_id injection
    res = await execute_skill(
        "yt_search_play",
        params={"query": "lofi beats"},
        tab_id=42,
        dispatcher=ok_dispatcher,
        registry=reg,
    )
    assert res["success"] is True
    assert res["skill_id"] == "yt_search_play"
    assert res["completed_steps"] == 2
    assert res["failed_step"] is None
    assert len(res["results"]) == 2
    assert calls == [
        ("press_key", {"key": "/", "tab_id": 42}),
        ("type_focused", {"text": "lofi beats", "press_enter": True, "tab_id": 42}),
    ]

    # 2. Missing skill or step-less skill returns ERR_SKILL_NOT_FOUND
    missing = await execute_skill("does_not_exist", dispatcher=ok_dispatcher, registry=reg)
    assert missing["success"] is False
    assert missing["error_code"] == "ERR_SKILL_NOT_FOUND"

    stepless = await execute_skill("no_steps", dispatcher=ok_dispatcher, registry=reg)
    assert stepless["success"] is False
    assert stepless["error_code"] == "ERR_SKILL_NOT_FOUND"

    # 3. Missing required {placeholder} rejects safely before running any step
    calls.clear()
    missing_param = await execute_skill(
        "yt_search_play",
        params={},
        dispatcher=ok_dispatcher,
        registry=reg,
    )
    assert missing_param["success"] is False
    assert missing_param["error_code"] == "ERR_PERMISSION_DENIED"
    assert calls == []

    # 4. Stops cleanly on first failed step and returns exact state
    async def failing_dispatcher(tool: str, args: dict[str, Any]) -> dict[str, Any]:
        calls.append((tool, dict(args)))
        if tool == "type_focused":
            return {
                "success": False,
                "error_code": "ERR_INPUT_NOT_ACCEPTED",
                "error_message": "Focused element is not editable.",
            }
        return {"success": True}

    calls.clear()
    partial = await execute_skill(
        "yt_search_play",
        params={"query": "jazz"},
        dispatcher=failing_dispatcher,
        registry=reg,
    )
    assert partial["success"] is False
    assert partial["skill_id"] == "yt_search_play"
    assert partial["completed_steps"] == 1
    assert partial["failed_step"]["index"] == 1
    assert partial["failed_step"]["tool"] == "type_focused"
    assert partial["failed_step"]["error_code"] == "ERR_INPUT_NOT_ACCEPTED"
    assert len(partial["results"]) == 2
    assert partial["results"][0]["success"] is True
    assert partial["results"][1]["success"] is False


async def test_macro_safety_guardrails_recursion_max_steps_and_tier3(tmp_path: Path) -> None:
    reg = _make_custom_registry(
        tmp_path,
        [
            {
                "id": "recursive_macro",
                "domain": "universal",
                "match_patterns": ["*"],
                "trigger": "loop",
                "hint": "recursive",
                "steps": [{"tool": "run_skill", "args": {"skill_id": "recursive_macro"}}],
            },
            {
                "id": "save_macro",
                "domain": "universal",
                "match_patterns": ["*"],
                "trigger": "save",
                "hint": "disallowed",
                "steps": [{"tool": "save_skill", "args": {}}],
            },
            {
                "id": "too_long",
                "domain": "universal",
                "match_patterns": ["*"],
                "trigger": "long",
                "hint": "7 steps",
                "steps": [{"tool": "press_key", "args": {"key": "Tab"}} for _ in range(7)],
            },
            {
                "id": "destructive_macro",
                "domain": "universal",
                "match_patterns": ["*"],
                "trigger": "delete item",
                "hint": "click Delete",
                "steps": [
                    {"tool": "scroll_page", "args": {"direction": "down"}},
                    {"tool": "click_element", "args": {"uid": "sd_1_9", "expected_name": "Delete"}},
                ],
            },
        ],
    )

    calls: list[tuple[str, dict[str, Any]]] = []

    async def spy_dispatcher(tool: str, args: dict[str, Any]) -> dict[str, Any]:
        calls.append((tool, dict(args)))
        return {"success": True}

    # Block recursive run_skill and save_skill
    for blocked_id in ("recursive_macro", "save_macro", "too_long"):
        res = await execute_skill(blocked_id, dispatcher=spy_dispatcher, registry=reg)
        assert res["success"] is False
        assert res["error_code"] == "ERR_PERMISSION_DENIED"
        assert calls == []

    # Tier-3 escalation pauses BEFORE executing step 0 (scroll_page)
    policy = PolicyEngine()
    paused = await execute_skill(
        "destructive_macro",
        tab_id=7,
        dispatcher=spy_dispatcher,
        registry=reg,
        policy=policy,
    )
    assert paused["success"] is False
    assert paused["status"] == "confirmation_required"
    cid = paused["confirmation_id"]
    assert cid
    assert calls == []

    # Replaying with confirmation_id executes the macro
    confirmed = await execute_skill(
        "destructive_macro",
        tab_id=7,
        dispatcher=spy_dispatcher,
        registry=reg,
        policy=policy,
        confirmation_id=cid,
    )
    assert confirmed["success"] is True
    assert confirmed["completed_steps"] == 2
    assert [c[0] for c in calls] == ["scroll_page", "click_element"]


async def test_run_skill_schema_dispatcher_api_and_extension_fallback() -> None:
    # 1. Tool declarations respect BLOCKING and NON_BLOCKING behavior
    for behavior in ("BLOCKING", "NON_BLOCKING"):
        decls = {d.name: d for d in build_function_declarations(behavior=behavior)}
        assert "run_skill" in decls
        assert str(decls["run_skill"].behavior).endswith(behavior)
        assert list(decls["run_skill"].parameters.required) == ["skill_id"]

    # 2. ToolDispatcher routes run_skill cleanly
    dispatched: list[tuple[str, dict[str, Any]]] = []

    async def mock_api_caller(tool: str, args: dict[str, Any]) -> dict[str, Any]:
        dispatched.append((tool, dict(args)))
        return {"success": True, "skill_id": args["skill_id"], "completed_steps": 1}

    dispatcher = ToolDispatcher(
        Settings(_env_file=None, SKYDIVE_LOCAL_TOKEN="tok", GEMINI_API_KEY="k"),
        api_caller=mock_api_caller,
    )
    resp = await dispatcher.dispatch("run_skill", {"skill_id": "yt_minimize"})
    assert resp["status"] == "ok"
    assert dispatched == [("run_skill", {"skill_id": "yt_minimize"})]

    # 3. FastAPI /api/tool exposes run_skill and runs through PageTools -> SkillRunner
    app = create_app(Settings(_env_file=None, SKYDIVE_LOCAL_TOKEN="tok"))
    client = TestClient(app)
    api_resp = client.post(
        "/api/tool",
        headers={"X-SkyDive-Token": "tok"},
        json={"tool": "run_skill", "args": {"skill_id": "does_not_exist"}},
    )
    assert api_resp.status_code == 200
    assert api_resp.json()["result"]["error_code"] == "ERR_SKILL_NOT_FOUND"

    # 4. Extension background.js contains the self-healing minimize fallback chain & valid manifest
    bg_src = Path("chrome_extension/background.js").read_text(encoding="utf-8")
    assert ".ytp-miniplayer-button" in bg_src
    assert ".ytp-miniplayer-active" in bg_src
    assert 'method: "button"' in bg_src
    assert 'method: "shortcut_i"' in bg_src
    assert 'method: "pip"' in bg_src
    assert "requestPictureInPicture" in bg_src

    manifest = json.loads(Path("chrome_extension/manifest.json").read_text(encoding="utf-8"))
    assert manifest["manifest_version"] == 3
    assert manifest["background"]["service_worker"] == "background.js"
