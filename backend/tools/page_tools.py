"""Page-level read and validated DOM action tools."""

from __future__ import annotations

import re
from typing import Any

from backend.environment.graph_manager import GraphManager
from backend.environment.models import TabNode
from backend.tools.bridge import CommandBridge
from backend.tools.policy import PolicyEngine

QUALITY_LABEL_MAP: dict[str, str] = {
    "2160p": "hd2160",
    "4k": "hd2160",
    "1440p": "hd1440",
    "2k": "hd1440",
    "1080p": "hd1080",
    "720p": "hd720",
    "480p": "large",
    "360p": "medium",
    "240p": "small",
    "144p": "tiny",
    "auto": "auto",
    "default": "auto",
}
QUALITY_ORDER = ["hd2160", "hd1440", "hd1080", "hd720", "large", "medium", "small", "tiny"]


def resolve_quality_target(
    requested: str | None,
    available: list[str],
    current: str | None = None,
) -> str:
    """Resolve human quality request against available player quality levels."""
    req = (requested or "highest").strip().lower()
    avail = [q for q in available if q and q != "auto"]
    if req in {"auto", "default"}:
        return "auto"
    if not avail:
        return QUALITY_LABEL_MAP.get(req, req)
    if req in {"highest", "max", "best"}:
        return avail[0]
    if req in {"lowest", "min"}:
        return avail[-1]
    if req in {"higher", "up", "increase"}:
        idx = avail.index(current) if current in avail else -1
        return avail[idx - 1] if idx > 0 else avail[0]
    if req in {"lower", "down", "decrease"}:
        idx = avail.index(current) if current in avail else -1
        return avail[idx + 1] if 0 <= idx < len(avail) - 1 else avail[-1]

    mapped = QUALITY_LABEL_MAP.get(req, req)
    if mapped in avail:
        return mapped
    if mapped in QUALITY_ORDER:
        want_rank = QUALITY_ORDER.index(mapped)
        ranked_avail = [q for q in avail if q in QUALITY_ORDER]
        if ranked_avail:
            return min(ranked_avail, key=lambda q: abs(QUALITY_ORDER.index(q) - want_rank))
    return avail[0]


def parse_speed_value(value: str | None, current: float = 1.0) -> float:
    """Parse playback speed ('1.5', 'faster', 'slower') clamped to [0.25, 4.0]."""
    raw = (value or "1.0").strip().lower().rstrip("x")
    if raw in {"faster", "up", "increase"}:
        nxt = current + 0.25
    elif raw in {"slower", "down", "decrease"}:
        nxt = current - 0.25
    elif raw in {"normal", "reset"}:
        nxt = 1.0
    else:
        nxt = float(raw)
    return max(0.25, min(4.0, round(nxt, 2)))


def parse_seek_value(value: str | None, current: float = 0.0, duration: float | None = None) -> float:
    """Parse relative ('+10', '-15') or timestamp ('1:30', '90') seek target."""
    raw = (value or "0").strip()
    if re.match(r"^[+-]\d+(\.\d+)?$", raw):
        target = current + float(raw)
    elif re.match(r"^\d+:\d{1,2}(:\d{1,2})?$", raw):
        parts = [int(p) for p in raw.split(":")]
        target = (
            parts[0] * 3600 + parts[1] * 60 + parts[2]
            if len(parts) == 3
            else parts[0] * 60 + parts[1]
        )
    else:
        target = float(raw)
    if duration is not None and duration > 0:
        return max(0.0, min(target, duration))
    return max(0.0, target)


def parse_volume_value(value: str | None, current: int = 100) -> int:
    """Parse volume ('50', 'up', 'down') clamped to [0, 100]."""
    raw = (value or "100").strip().lower().rstrip("%")
    if raw in {"up", "louder", "increase"}:
        nxt = current + 15
    elif raw in {"down", "quieter", "decrease"}:
        nxt = current - 15
    else:
        nxt = int(round(float(raw)))
    return max(0, min(100, nxt))


class PageTools:
    """Tools for inspecting and interacting with webpage DOM elements."""

    def __init__(
        self,
        graph_manager: GraphManager,
        bridge: CommandBridge,
        policy: PolicyEngine,
        skill_dispatcher: Any = None,
    ) -> None:
        self.graph_manager = graph_manager
        self.bridge = bridge
        self.policy = policy
        self.skill_dispatcher = skill_dispatcher

    def _find_tab(self, tab_id: int) -> TabNode | None:
        for win in self.graph_manager.graph.windows.values():
            if tab_id in win.tabs:
                return win.tabs[tab_id]
        return None

    def _resolve_target_tab(self, tab_id: int | None) -> tuple[int | None, dict[str, Any] | None]:
        target_tab_id = (
            tab_id if tab_id is not None else self.graph_manager.graph.active_tab_id
        )
        if target_tab_id is None:
            return None, {
                "success": False,
                "error_code": "ERR_TAB_NOT_FOUND",
                "error_message": "No active tab available.",
            }

        tab = self._find_tab(target_tab_id)
        if tab is None:
            return None, {
                "success": False,
                "error_code": "ERR_TAB_NOT_FOUND",
                "error_message": f"Tab {target_tab_id} not found.",
            }

        if tab.restricted:
            return None, {
                "success": False,
                "error_code": "ERR_RESTRICTED_PAGE",
                "error_message": f"Tab {target_tab_id} is on a restricted URL.",
            }

        return target_tab_id, None

    def get_page_summary(self, tab_id: int | None = None) -> dict[str, Any] | None:
        """Tier 0: Return pruned headings, search_and_inputs, and content_items for a tab."""
        return self.graph_manager.get_page_summary(tab_id=tab_id)

    def read_page_content(
        self,
        max_chars: int = 4000,
        include_tables: bool = True,
        tab_id: int | None = None,
    ) -> dict[str, Any] | None:
        """Tier 0: Return full visible main-content text excerpt and HTML table summaries."""
        return self.graph_manager.read_page_content(
            max_chars=max_chars,
            include_tables=include_tables,
            tab_id=tab_id,
        )

    def find_elements(
        self,
        query: str,
        role: str | None = None,
        tab_id: int | None = None,
    ) -> list[dict[str, Any]]:
        """Tier 0: Search interactive elements in a tab."""
        return self.graph_manager.find_elements(query=query, role=role, tab_id=tab_id)

    def list_page_items(
        self,
        kind: str = "all",
        limit: int = 20,
        tab_id: int | None = None,
    ) -> list[dict[str, Any]]:
        """Tier 0: Return 1-based ordered content items (excluding header/nav)."""
        return self.graph_manager.list_page_items(kind=kind, limit=limit, tab_id=tab_id)

    async def refresh_page_state(
        self,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 0: Force an immediate fresh DOM extraction on the target tab."""
        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize(
            "refresh_page_state",
            target_key=f"refresh:{target_tab_id}",
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "refresh_page_state",
            {"tab_id": target_tab_id},
        )
        return resp.model_dump()

    async def click_element(
        self,
        uid: str,
        tab_id: int | None = None,
        expected_name: str | None = None,
        confirmation_id: str | None = None,
    ) -> dict[str, Any]:
        """Tier 2 / Tier 3: Validate element freshness & policy, then click."""
        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        valid, err_code = self.graph_manager.validate_element(target_tab_id, uid)
        if not valid:
            return {
                "success": False,
                "error_code": err_code,
                "error_message": f"Element '{uid}' failed freshness validation.",
            }

        page = self.graph_manager.graph.pages[target_tab_id]
        element = page.elements[uid]

        if not element.visible or not element.enabled:
            return {
                "success": False,
                "error_code": "ERR_ELEMENT_NOT_INTERACTABLE",
                "error_message": f"Element '{uid}' is hidden or disabled.",
            }

        effective_name = expected_name or element.name
        decision = self.policy.authorize(
            "click_element",
            element_name=effective_name,
            sensitive=element.sensitive,
            target_key=f"click:{target_tab_id}:{uid}:{page.nav_gen}",
            confirmation_id=confirmation_id,
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "click_element",
            {
                "tab_id": target_tab_id,
                "uid": uid,
                "expected_name": effective_name,
                "expected_nav_gen": page.nav_gen,
            },
        )
        return resp.model_dump()

    async def type_text(
        self,
        uid: str,
        text: str,
        tab_id: int | None = None,
        expected_name: str | None = None,
        clear_first: bool = True,
        press_enter: bool = False,
        confirmation_id: str | None = None,
    ) -> dict[str, Any]:
        """Tier 2 / Tier 3: Validate element freshness & policy, then type text."""
        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        valid, err_code = self.graph_manager.validate_element(target_tab_id, uid)
        if not valid:
            return {
                "success": False,
                "error_code": err_code,
                "error_message": f"Element '{uid}' failed freshness validation.",
            }

        page = self.graph_manager.graph.pages[target_tab_id]
        element = page.elements[uid]

        if not element.visible or not element.enabled:
            return {
                "success": False,
                "error_code": "ERR_ELEMENT_NOT_INTERACTABLE",
                "error_message": f"Element '{uid}' is hidden or disabled.",
            }

        effective_name = expected_name or element.name
        decision = self.policy.authorize(
            "type_text",
            element_name=effective_name,
            sensitive=element.sensitive,
            target_key=f"type:{target_tab_id}:{uid}:{page.nav_gen}",
            confirmation_id=confirmation_id,
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "type_text",
            {
                "tab_id": target_tab_id,
                "uid": uid,
                "text": text,
                "expected_name": effective_name,
                "expected_nav_gen": page.nav_gen,
                "clear_first": clear_first,
                "press_enter": press_enter,
                "sensitive": element.sensitive,
            },
        )
        return resp.model_dump()

    async def press_key(
        self,
        key: str,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 2: Send a trusted CDP key press or modifier combo to the target tab."""
        supported_base_keys = {
            "/",
            "Enter",
            "Escape",
            "Space",
            "Tab",
            "Backspace",
            "Delete",
            "Home",
            "End",
            "PageUp",
            "PageDown",
            "ArrowDown",
            "ArrowUp",
            "ArrowLeft",
            "ArrowRight",
            "F2",
            "f",
            "i",
            "m",
            "n",
            "p",
            "t",
            "a",
            "c",
            "v",
            "z",
        }
        supported_mods = {"control", "ctrl", "shift", "alt", "meta", "cmd", "command"}
        parts = [p.strip() for p in key.split("+") if p.strip()]
        if not parts or parts[-1] not in supported_base_keys or any(
            m.lower() not in supported_mods for m in parts[:-1]
        ):
            return {
                "success": False,
                "error_code": "ERR_PERMISSION_DENIED",
                "error_message": f"Unsupported key '{key}'.",
            }

        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize(
            "press_key",
            target_key=f"key:{target_tab_id}:{key}",
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "press_key",
            {"tab_id": target_tab_id, "key": key},
        )
        return resp.model_dump()

    async def control_media(
        self,
        action: str,
        value: str | None = None,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 2: Control video/media playback, fullscreen, quality, speed, seek, volume, and captions."""
        supported_actions = {
            "fullscreen",
            "exit_fullscreen",
            "minimize",
            "restore",
            "theater",
            "play",
            "pause",
            "mute",
            "unmute",
            "set_quality",
            "set_speed",
            "seek",
            "set_volume",
            "captions",
        }
        action_norm = action.strip().lower()
        if action_norm not in supported_actions:
            return {
                "success": False,
                "error_code": "ERR_PERMISSION_DENIED",
                "error_message": f"Unsupported media action '{action}'. Allowed: {sorted(supported_actions)}",
            }

        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize(
            "control_media",
            target_key=f"media:{target_tab_id}:{action_norm}",
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        params: dict[str, Any] = {"tab_id": target_tab_id, "action": action_norm}
        if value is not None:
            params["value"] = str(value)

        resp = await self.bridge.send_command("control_media", params, timeout_ms=6000)
        return resp.model_dump()

    async def inspect_ax_tree(
        self,
        query: str | None = None,
        role: str | None = None,
        limit: int = 40,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 0: Inspect Chrome's native Accessibility Tree on the target tab."""
        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize("inspect_ax_tree", target_key=f"ax:{target_tab_id}")
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "inspect_ax_tree",
            {
                "tab_id": target_tab_id,
                "query": query or "",
                "role": role,
                "limit": limit,
            },
            timeout_ms=6000,
        )
        return resp.model_dump()

    async def act_on_ax_node(
        self,
        ref: str,
        action: str = "click",
        text: str | None = None,
        press_enter: bool = False,
        clear_first: bool = False,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 2: Act on an AXTree node ('click', 'double_click', 'focus', 'hover', 'type')."""
        action_norm = action.strip().lower()
        if action_norm not in {"click", "double_click", "focus", "hover", "type"}:
            return {
                "success": False,
                "error_code": "ERR_PERMISSION_DENIED",
                "error_message": f"Unsupported AX action '{action}'.",
            }

        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize("act_on_ax_node", target_key=f"ax_act:{target_tab_id}:{ref}:{action_norm}")
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "act_on_ax_node",
            {
                "tab_id": target_tab_id,
                "ref": ref,
                "action": action_norm,
                "text": text or "",
                "press_enter": press_enter,
                "clear_first": clear_first,
            },
        )
        return resp.model_dump()

    async def capture_viewport(
        self,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 0: Capture a compact JPEG viewport screenshot on demand."""
        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize("capture_viewport", target_key=f"shot:{target_tab_id}")
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "capture_viewport",
            {"tab_id": target_tab_id},
            timeout_ms=6000,
        )
        return resp.model_dump()

    async def click_at(
        self,
        x: int,
        y: int,
        double_click: bool = False,
        button: str = "left",
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 2: Click at viewport coordinates (x, y) via trusted CDP mouse events."""
        if button not in {"left", "right", "middle"}:
            return {
                "success": False,
                "error_code": "ERR_PERMISSION_DENIED",
                "error_message": f"Unsupported mouse button '{button}'.",
            }
        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize("click_at", target_key=f"click_at:{target_tab_id}:{x}:{y}")
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "click_at",
            {"tab_id": target_tab_id, "x": x, "y": y, "double_click": double_click, "button": button},
        )
        return resp.model_dump()

    async def hover_at(
        self,
        x: int,
        y: int,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 2: Hover at viewport coordinates (x, y) via trusted CDP mouseMoved."""
        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize("hover_at", target_key=f"hover_at:{target_tab_id}:{x}:{y}")
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "hover_at",
            {"tab_id": target_tab_id, "x": x, "y": y},
        )
        return resp.model_dump()

    async def type_focused(
        self,
        text: str,
        press_enter: bool = False,
        clear_first: bool = False,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 2: Type directly into whatever element or canvas editor currently holds focus."""
        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize("type_focused", target_key=f"type_focused:{target_tab_id}")
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "type_focused",
            {
                "tab_id": target_tab_id,
                "text": text,
                "press_enter": press_enter,
                "clear_first": clear_first,
            },
        )
        return resp.model_dump()

    async def scroll_page(
        self,
        direction: str = "down",
        amount: int = 500,
        tab_id: int | None = None,
    ) -> dict[str, Any]:
        """Tier 1: Scroll the target page."""
        target_tab_id, tab_err = self._resolve_target_tab(tab_id)
        if tab_err is not None or target_tab_id is None:
            return tab_err  # type: ignore[return-value]

        decision = self.policy.authorize(
            "scroll_page",
            target_key=f"scroll:{target_tab_id}:{direction}",
        )
        if not decision.allowed:
            return self.policy.to_tool_dict(decision)

        resp = await self.bridge.send_command(
            "scroll_page",
            {
                "tab_id": target_tab_id,
                "direction": direction,
                "amount": amount,
            },
        )
        return resp.model_dump()

    async def run_skill(
        self,
        skill_id: str,
        params: dict[str, Any] | None = None,
        tab_id: int | None = None,
        confirmation_id: str | None = None,
    ) -> dict[str, Any]:
        """Execute a runnable SkillEntry macro sequentially via the tool dispatcher."""
        from backend.skills.runner import execute_skill

        dispatcher = self.skill_dispatcher
        if dispatcher is None:
            dispatcher = {
                "get_page_summary": self.get_page_summary,
                "read_page_content": self.read_page_content,
                "find_elements": self.find_elements,
                "list_page_items": self.list_page_items,
                "refresh_page_state": self.refresh_page_state,
                "click_element": self.click_element,
                "type_text": self.type_text,
                "press_key": self.press_key,
                "control_media": self.control_media,
                "inspect_ax_tree": self.inspect_ax_tree,
                "act_on_ax_node": self.act_on_ax_node,
                "capture_viewport": self.capture_viewport,
                "click_at": self.click_at,
                "hover_at": self.hover_at,
                "type_focused": self.type_focused,
                "scroll_page": self.scroll_page,
            }

        return await execute_skill(
            skill_id=skill_id,
            params=params,
            tab_id=tab_id,
            dispatcher=dispatcher,
            registry=self.graph_manager.skill_registry,
            policy=self.policy,
            confirmation_id=confirmation_id,
        )
