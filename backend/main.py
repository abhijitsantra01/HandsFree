"""FastAPI application entrypoint for SkyDiveLite local backend."""

from __future__ import annotations

import hmac
import inspect
from typing import Any

from fastapi import FastAPI, Header, HTTPException, WebSocket
from pydantic import BaseModel, Field

from backend.communication.ws_server import WebSocketBridge
from backend.config import Settings, get_settings
from backend.environment.event_handler import EventHandler
from backend.environment.graph_manager import GraphManager
from backend.tools.browser_tools import BrowserTools
from backend.tools.page_tools import PageTools
from backend.tools.policy import PolicyEngine


class ToolRequest(BaseModel):
    """Payload for POST /api/tool."""

    tool: str
    args: dict[str, Any] = Field(default_factory=dict)


def create_app(settings: Settings | None = None) -> FastAPI:
    """Construct and wire the FastAPI application."""
    cfg = settings or get_settings()
    graph_manager = GraphManager(profile_id=cfg.ALLOWED_PROFILE_ID)
    event_handler = EventHandler(graph_manager)
    policy_engine = PolicyEngine()
    ws_bridge = WebSocketBridge(cfg, graph_manager, event_handler)
    browser_tools = BrowserTools(graph_manager, ws_bridge, policy_engine)
    page_tools = PageTools(graph_manager, ws_bridge, policy_engine)

    async def set_ai_status(active: bool = False, label: str = "SkyDiveLite • Thinking...") -> dict[str, Any]:
        if not ws_bridge.is_connected:
            return {"success": True, "active": active, "skipped": True}
        active_tab = graph_manager.get_active_tab()
        resp = await ws_bridge.send_command(
            "set_ai_status",
            {
                "tab_id": active_tab.tab_id if active_tab else None,
                "active": bool(active),
                "label": label,
            },
            timeout_ms=1500,
        )
        return resp.model_dump()

    tool_registry: dict[str, Any] = {
        "set_ai_status": set_ai_status,
        "get_tab_count": browser_tools.get_tab_count,
        "get_all_tabs": browser_tools.get_all_tabs,
        "get_active_tab": browser_tools.get_active_tab,
        "switch_tab": browser_tools.switch_tab,
        "create_new_tab": browser_tools.create_new_tab,
        "navigate_to_url": browser_tools.navigate_to_url,
        "navigate_history": browser_tools.navigate_history,
        "close_tab": browser_tools.close_tab,
        "get_page_summary": page_tools.get_page_summary,
        "read_page_content": page_tools.read_page_content,
        "list_page_items": page_tools.list_page_items,
        "refresh_page_state": page_tools.refresh_page_state,
        "find_elements": page_tools.find_elements,
        "click_element": page_tools.click_element,
        "type_text": page_tools.type_text,
        "scroll_page": page_tools.scroll_page,
        "press_key": page_tools.press_key,
        "control_media": page_tools.control_media,
        "inspect_ax_tree": page_tools.inspect_ax_tree,
        "act_on_ax_node": page_tools.act_on_ax_node,
        "capture_viewport": page_tools.capture_viewport,
        "click_at": page_tools.click_at,
        "hover_at": page_tools.hover_at,
        "type_focused": page_tools.type_focused,
        "run_skill": page_tools.run_skill,
    }
    page_tools.skill_dispatcher = tool_registry

    app = FastAPI(title="SkyDiveLite Local Backend", version="0.2.0")
    app.state.settings = cfg
    app.state.graph_manager = graph_manager
    app.state.event_handler = event_handler
    app.state.policy_engine = policy_engine
    app.state.ws_bridge = ws_bridge
    app.state.browser_tools = browser_tools
    app.state.page_tools = page_tools

    @app.websocket("/ws")
    async def websocket_endpoint(websocket: WebSocket) -> None:
        await ws_bridge.handle_connection(websocket)

    @app.get("/health")
    async def health() -> dict[str, Any]:
        counts = graph_manager.get_tab_count()
        return {
            "status": "ok",
            "connected": ws_bridge.is_connected,
            "profile_id": graph_manager.graph.profile_id,
            "tab_count": counts["count"],
        }

    @app.get("/debug/graph")
    async def debug_graph() -> dict[str, Any]:
        return graph_manager.graph.model_dump()

    @app.post("/api/tool")
    async def invoke_tool(
        req: ToolRequest,
        x_skydive_token: str | None = Header(default=None),
    ) -> dict[str, Any]:
        expected = cfg.SKYDIVE_LOCAL_TOKEN
        if not expected or not x_skydive_token or not hmac.compare_digest(x_skydive_token, expected):
            raise HTTPException(status_code=401, detail="Invalid or missing X-SkyDive-Token")

        fn = tool_registry.get(req.tool)
        if fn is None:
            raise HTTPException(status_code=404, detail=f"Unknown tool '{req.tool}'")

        try:
            result = fn(**req.args)
            if inspect.isawaitable(result):
                result = await result
            return {"ok": True, "tool": req.tool, "result": result}
        except TypeError as exc:
            raise HTTPException(status_code=400, detail=f"Invalid tool arguments: {exc}") from exc

    return app


app = create_app()
