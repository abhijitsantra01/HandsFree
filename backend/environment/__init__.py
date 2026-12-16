"""Model-agnostic Environment Intelligence core."""

from backend.environment.event_handler import EventHandler, EventResult
from backend.environment.graph_manager import GraphManager
from backend.environment.models import (
    Bounds,
    BrowserSnapshotPayload,
    ElementNode,
    EnvironmentGraph,
    PageDiffPayload,
    PageSnapshotPayload,
    PageState,
    TabActivatedPayload,
    TabNode,
    TabRemovedPayload,
    WindowFocusChangedPayload,
    WindowNode,
    WindowRemovedPayload,
)

__all__ = [
    "Bounds",
    "BrowserSnapshotPayload",
    "ElementNode",
    "EnvironmentGraph",
    "EventHandler",
    "EventResult",
    "GraphManager",
    "PageDiffPayload",
    "PageSnapshotPayload",
    "PageState",
    "TabActivatedPayload",
    "TabNode",
    "TabRemovedPayload",
    "WindowFocusChangedPayload",
    "WindowNode",
    "WindowRemovedPayload",
]
