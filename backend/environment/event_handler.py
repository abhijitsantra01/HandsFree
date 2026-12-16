"""Deterministic event router from Chrome payloads into GraphManager."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from pydantic import ValidationError

from backend.environment.graph_manager import GraphManager
from backend.environment.models import (
    BrowserSnapshotPayload,
    PageDiffPayload,
    PageSnapshotPayload,
    TabActivatedPayload,
    TabNode,
    TabRemovedPayload,
    WindowFocusChangedPayload,
    WindowRemovedPayload,
)

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class EventResult:
    """Outcome of processing a single Chrome environment event."""

    ok: bool
    event_name: str
    error: str | None = None


class EventHandler:
    """Validates and dispatches incoming Chrome events to GraphManager."""

    def __init__(self, graph_manager: GraphManager) -> None:
        self.graph_manager = graph_manager

    def handle_event(self, raw_event: Any) -> EventResult:
        """Route a raw event dictionary into GraphManager safely."""
        if not isinstance(raw_event, dict):
            logger.warning("Ignoring non-dict event: %r", type(raw_event).__name__)
            return EventResult(ok=False, event_name="unknown", error="Event must be a JSON object")

        event_name = raw_event.get("event_name")
        payload = raw_event.get("payload")

        if not isinstance(event_name, str) or not event_name.strip():
            logger.warning("Ignoring event with missing/invalid event_name: %r", raw_event)
            return EventResult(ok=False, event_name="unknown", error="Missing or invalid event_name")

        if not isinstance(payload, dict):
            logger.warning("Ignoring %s with non-dict payload", event_name)
            return EventResult(ok=False, event_name=event_name, error="Payload must be a JSON object")

        try:
            return self._dispatch(event_name, payload, raw_event)
        except ValidationError as exc:
            logger.warning("Validation failed for event %s: %s", event_name, exc)
            return EventResult(ok=False, event_name=event_name, error=f"Validation error: {exc.error_count()} issue(s)")
        except Exception as exc:  # pragma: no cover - defensive guard
            logger.exception("Unexpected error handling event %s", event_name)
            return EventResult(ok=False, event_name=event_name, error=str(exc))

    def _dispatch(
        self,
        event_name: str,
        payload: dict[str, Any],
        raw_event: dict[str, Any],
    ) -> EventResult:
        if event_name == "browser_snapshot":
            model = BrowserSnapshotPayload.model_validate(payload)
            self.graph_manager.apply_browser_snapshot(model)
            return EventResult(ok=True, event_name=event_name)

        if event_name in {"tab_created", "tab_updated"}:
            tab = TabNode.model_validate(payload)
            self.graph_manager.upsert_tab(tab)
            return EventResult(ok=True, event_name=event_name)

        if event_name == "tab_removed":
            removed = TabRemovedPayload.model_validate(payload)
            self.graph_manager.remove_tab(removed.tab_id, removed.window_id)
            return EventResult(ok=True, event_name=event_name)

        if event_name == "tab_activated":
            activated = TabActivatedPayload.model_validate(payload)
            self.graph_manager.set_active_tab(activated.tab_id, activated.window_id)
            return EventResult(ok=True, event_name=event_name)

        if event_name == "window_focus_changed":
            focused = WindowFocusChangedPayload.model_validate(payload)
            self.graph_manager.set_focused_window(focused.window_id)
            return EventResult(ok=True, event_name=event_name)

        if event_name == "window_removed":
            win_removed = WindowRemovedPayload.model_validate(payload)
            self.graph_manager.remove_window(win_removed.window_id)
            return EventResult(ok=True, event_name=event_name)

        if event_name == "page_snapshot":
            snap = PageSnapshotPayload.model_validate(payload)
            tab_id = snap.tab_id if snap.tab_id is not None else raw_event.get("tab_id")
            if not isinstance(tab_id, int):
                return EventResult(ok=False, event_name=event_name, error="Missing integer tab_id for page_snapshot")
            applied = self.graph_manager.apply_page_snapshot(tab_id, snap)
            if not applied:
                return EventResult(ok=False, event_name=event_name, error="Stale nav_gen rejected")
            return EventResult(ok=True, event_name=event_name)

        if event_name == "page_diff":
            diff = PageDiffPayload.model_validate(payload)
            tab_id = diff.tab_id if diff.tab_id is not None else raw_event.get("tab_id")
            if not isinstance(tab_id, int):
                return EventResult(ok=False, event_name=event_name, error="Missing integer tab_id for page_diff")
            applied = self.graph_manager.apply_page_diff(tab_id, diff)
            if not applied:
                return EventResult(ok=False, event_name=event_name, error="Stale nav_gen or missing baseline page")
            return EventResult(ok=True, event_name=event_name)

        logger.warning("Unknown event_name received: %s", event_name)
        return EventResult(ok=False, event_name=event_name, error=f"Unknown event_name: {event_name}")
