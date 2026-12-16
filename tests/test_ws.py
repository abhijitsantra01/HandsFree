"""Integration tests for Phase 6 WebSocketBridge, FastAPI endpoints, and /api/tool."""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.config import Settings
from backend.main import create_app


def _test_settings(allowed_ext_id: str = "") -> Settings:
    return Settings(
        _env_file=None,
        SKYDIVE_HOST="127.0.0.1",
        SKYDIVE_PORT=8765,
        SKYDIVE_LOCAL_TOKEN="test-secret-token-256bit",
        ALLOWED_PROFILE_ID="AgentDev",
        ALLOWED_EXTENSION_ID=allowed_ext_id,
    )


def _sample_browser_snapshot() -> dict:
    return {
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
                    }
                },
            }
        },
    }


def test_ws_valid_hello_ping_and_snapshot() -> None:
    app = create_app(_test_settings())
    client = TestClient(app)

    headers = {"Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop"}
    with client.websocket_connect("/ws", headers=headers) as ws:
        ws.send_json(
            {
                "type": "hello",
                "protocol_version": "1.0",
                "token": "test-secret-token-256bit",
                "profile_id": "AgentDev",
                "extension_version": "0.1.0",
            }
        )

        # Keepalive ping -> pong
        ws.send_json({"type": "ping", "timestamp_ms": 12345})
        pong = ws.receive_json()
        assert pong["type"] == "pong"
        assert pong["timestamp_ms"] == 12345

        # Push browser_snapshot
        ws.send_json(
            {
                "type": "event",
                "event_name": "browser_snapshot",
                "timestamp_ms": 12346,
                "payload": _sample_browser_snapshot(),
            }
        )

        health = client.get("/health")
        assert health.status_code == 200
        assert health.json()["connected"] is True
        assert health.json()["tab_count"] == 1

        graph = client.get("/debug/graph")
        assert graph.status_code == 200
        assert graph.json()["active_tab_id"] == 101


def test_ws_rejects_bad_token_origin_and_profile() -> None:
    app = create_app(_test_settings(allowed_ext_id="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"))
    client = TestClient(app)

    # 1. Disallowed Origin
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/ws", headers={"Origin": "https://evil.com"}):
            pass
    assert exc_info.value.code == 4001

    # 2. Wrong token
    valid_headers = {"Origin": "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
    with client.websocket_connect("/ws", headers=valid_headers) as ws:
        ws.send_json(
            {
                "type": "hello",
                "token": "wrong-token",
                "profile_id": "AgentDev",
            }
        )
        with pytest.raises(WebSocketDisconnect) as exc_info:
            ws.receive_json()
        assert exc_info.value.code == 4001

    # 3. Wrong profile_id
    with client.websocket_connect("/ws", headers=valid_headers) as ws:
        ws.send_json(
            {
                "type": "hello",
                "token": "test-secret-token-256bit",
                "profile_id": "PersonalProfile",
            }
        )
        with pytest.raises(WebSocketDisconnect) as exc_info:
            ws.receive_json()
        assert exc_info.value.code == 4001


def test_api_tool_auth_multiplexing_and_tier3_confirmation() -> None:
    app = create_app(_test_settings())
    client = TestClient(app)

    # Unauthorized /api/tool returns 401
    unauth = client.post("/api/tool", json={"tool": "get_tab_count", "args": {}})
    assert unauth.status_code == 401

    api_headers = {"X-SkyDive-Token": "test-secret-token-256bit"}
    ws_headers = {"Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop"}

    with client.websocket_connect("/ws", headers=ws_headers) as ws:
        ws.send_json(
            {
                "type": "hello",
                "token": "test-secret-token-256bit",
                "profile_id": "AgentDev",
            }
        )
        ws.send_json(
            {
                "type": "event",
                "event_name": "browser_snapshot",
                "payload": _sample_browser_snapshot(),
            }
        )
        ws.send_json(
            {
                "type": "event",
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
                            "name": "Delete Account",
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

        # Tier 0 read via /api/tool
        count_resp = client.post(
            "/api/tool",
            headers=api_headers,
            json={"tool": "get_tab_count", "args": {}},
        )
        assert count_resp.status_code == 200
        assert count_resp.json()["result"] == {"count": 1, "windows": 1}

        # Tier 3 click requires confirmation before hitting WS
        tier3 = client.post(
            "/api/tool",
            headers=api_headers,
            json={"tool": "click_element", "args": {"uid": "sd_1_1"}},
        )
        assert tier3.status_code == 200
        assert tier3.json()["result"]["status"] == "confirmation_required"
        conf_id = tier3.json()["result"]["confirmation_id"]
        assert conf_id.startswith("conf_")


async def test_ws_concurrent_request_id_multiplexing() -> None:
    app = create_app(_test_settings())
    bridge = app.state.ws_bridge
    sent_frames: list[dict] = []

    class MultiplexWebSocket:
        async def send_json(self, data: dict) -> None:
            sent_frames.append(data)

    bridge._websocket = MultiplexWebSocket()  # type: ignore[assignment]

    task1 = asyncio.create_task(
        bridge.send_command("create_new_tab", {"url": "https://example.com"})
    )
    task2 = asyncio.create_task(
        bridge.send_command("click_element", {"uid": "sd_1_1"})
    )
    await asyncio.sleep(0)

    assert len(sent_frames) == 2
    cmd_a, cmd_b = sent_frames[0], sent_frames[1]

    # Reply out-of-order (cmd_b first, then cmd_a)
    await bridge._handle_frame(
        bridge._websocket,  # type: ignore[arg-type]
        {
            "type": "response",
            "request_id": cmd_b["request_id"],
            "success": True,
            "data": {"reply_for": cmd_b["action"]},
        },
    )
    await bridge._handle_frame(
        bridge._websocket,  # type: ignore[arg-type]
        {
            "type": "response",
            "request_id": cmd_a["request_id"],
            "success": True,
            "data": {"reply_for": cmd_a["action"]},
        },
    )

    res1, res2 = await asyncio.gather(task1, task2)
    assert res1.success is True
    assert res1.data["reply_for"] == "create_new_tab"
    assert res2.success is True
    assert res2.data["reply_for"] == "click_element"


async def test_ws_command_timeout_returns_err_timeout() -> None:
    app = create_app(_test_settings())
    bridge = app.state.ws_bridge

    class SilentWebSocket:
        async def send_json(self, _data: dict) -> None:
            return None

    bridge._websocket = SilentWebSocket()  # type: ignore[assignment]
    resp = await bridge.send_command("click_element", {"uid": "sd_1_1"}, timeout_ms=50)
    assert resp.success is False
    assert resp.error_code == "ERR_TIMEOUT"
    assert len(bridge._pending) == 0
