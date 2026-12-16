"""Browser-level read and action tools backed by GraphManager, PolicyEngine, and CommandBridge."""

from __future__ import annotations

from typing import Any

from backend.environment.graph_manager import GraphManager
from backend.tools.bridge import CommandBridge
from backend.tools.policy import PolicyEngine


class BrowserTools:
    """Tools for inspecting and controlling Chrome windows and tabs."""

    def __init__(
        self,
        graph_manager: GraphManager,
        bridge: CommandBridge,
        policy: PolicyEngine,
    ) -> None:
        self.graph_manager = graph_manager
        self.bridge = bridge
        self.policy = policy

    def _has_tab(self, tab_id: int) -> bool:
        return any(tab_id in win.tabs for win in self.graph_manager.graph.windows.values())

    def get_tab_count(self) -> dict[str, int]:
        """Tier 0: Return exact open tab and window counts from memory."""
        return self.graph_manager.get_tab_count()

    def get_all_tabs(self) -> list[dict[str, Any]]:
        """Tier 0: Return compact list of open tabs across windows."""
        return self.graph_manager.get_all_tabs()

    def get_active_tab(self) -> dict[str, Any] | None:
        """Tier 0: Return the currently active tab."""
        return self.graph_manager.get_active_tab()

    async def switch_tab(
        self,
        tab_id: int | None = None,
        query: str | None = None,
    ) -> dict[str, Any]:
        """Tier 1: Activate a tab by tab_id or title/domain query and focus its window."""
        resolved_tab_id = tab_id
        if resolved_tab_id is None and query:
            needle = query.strip().lower()
            match = next(
                (
                    t
                    for t in self.graph_manager.get_all_tabs()
                    if needle in (t.get("title") or "").lower()
                    or needle in (t.get("domain") or "").lower()
                ),
                None,
            )
            if match is None:
                return {
                    "success": False,
                    "error_code": "ERR_TAB_NOT_FOUND",
                    "error_message": f"No open tab matched query '{query}'.",
                }
            resolved_tab_id = match["tab_id"]

        if resolved_tab_id is None or not self._has_tab(resolved_tab_id):
            return {
                "success": False,
                "error_code": "ERR_TAB_NOT_FOUND",
                "error_message": f"Tab {resolved_tab_id} does not exist in EnvironmentGraph.",
            }

        decision = self.policy.authorize("switch_tab", target_key=f"tab:{resolved_tab_id}")
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command("switch_tab", {"tab_id": resolved_tab_id})
        return resp.model_dump()

    async def create_new_tab(
        self,
        url: str | None = None,
        active: bool = True,
    ) -> dict[str, Any]:
        """Tier 1: Open a new browser tab, validating URL scheme if provided."""
        decision = self.policy.authorize(
            "create_new_tab",
            url=url,
            target_key=f"new_tab:{url or ''}",
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        params: dict[str, Any] = {"active": active}
        if url is not None:
            params["url"] = url
        resp = await self.bridge.send_command("create_new_tab", params)
        return resp.model_dump()

    async def navigate_to_url(
        self,
        url: str,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 1: Navigate a tab to an http/https URL."""
        target_tab_id = (
            tab_id if tab_id is not None else self.graph_manager.graph.active_tab_id
        )
        if target_tab_id is None or not self._has_tab(target_tab_id):
            return {
                "success": False,
                "error_code": "ERR_TAB_NOT_FOUND",
                "error_message": f"Tab {target_tab_id} not found.",
            }

        decision = self.policy.authorize(
            "navigate_to_url",
            url=url,
            target_key=f"nav:{target_tab_id}:{url}",
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "navigate_to_url",
            {"tab_id": target_tab_id, "url": url},
        )
        return resp.model_dump()

    async def navigate_history(
        self,
        action: str,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 2: Navigate browser history (back, forward, reload) on a tab."""
        action_norm = action.strip().lower()
        if action_norm not in {"back", "forward", "reload"}:
            return {
                "success": False,
                "error_code": "ERR_PERMISSION_DENIED",
                "error_message": f"Unsupported history action '{action}'. Allowed: ['back', 'forward', 'reload'].",
            }

        target_tab_id = (
            tab_id if tab_id is not None else self.graph_manager.graph.active_tab_id
        )
        if target_tab_id is None or not self._has_tab(target_tab_id):
            return {
                "success": False,
                "error_code": "ERR_TAB_NOT_FOUND",
                "error_message": f"Tab {target_tab_id} not found.",
            }

        decision = self.policy.authorize(
            "navigate_history",
            target_key=f"history:{target_tab_id}:{action_norm}",
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "navigate_history",
            {"tab_id": target_tab_id, "action": action_norm},
        )
        return resp.model_dump()

    async def close_tab(
        self,
        tab_id: int | None = None,
        tab_ids: list[int] | None = None,
        confirmation_id: str | None = None,
    ) -> dict[str, Any]:
        """Tier 2 (1 tab) / Tier 3 (>1 tab): Close one or more tabs."""
        if tab_ids is not None:
            targets = list(dict.fromkeys(tab_ids))
        elif tab_id is not None:
            targets = [tab_id]
        elif self.graph_manager.graph.active_tab_id is not None:
            targets = [self.graph_manager.graph.active_tab_id]
        else:
            targets = []

        if not targets or any(not self._has_tab(tid) for tid in targets):
            return {
                "success": False,
                "error_code": "ERR_TAB_NOT_FOUND",
                "error_message": "One or more target tabs were not found.",
            }

        target_key = "close:" + ",".join(str(tid) for tid in sorted(targets))
        decision = self.policy.authorize(
            "close_tab",
            tab_count=len(targets),
            target_key=target_key,
            confirmation_id=confirmation_id,
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        params = {"tab_ids": targets} if len(targets) > 1 else {"tab_id": targets[0]}
        resp = await self.bridge.send_command("close_tab", params)
        return resp.model_dump()
