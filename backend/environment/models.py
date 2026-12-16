"""Strict Pydantic v2 schemas for the Environment Graph and Chrome events."""

from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

MAX_TEXT_LEN = 120
MAX_HEADINGS = 15
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]+")


def _sanitize_text(value: str, max_len: int = MAX_TEXT_LEN) -> str:
    cleaned = _CONTROL_CHARS_RE.sub(" ", value)
    return " ".join(cleaned.split())[:max_len]


class Bounds(BaseModel):
    """Bounding box coordinates of a rendered DOM element."""

    x: float
    y: float
    width: float
    height: float


class ElementNode(BaseModel):
    """Compact representation of an interactive DOM element."""

    model_config = ConfigDict(extra="ignore")

    uid: str
    tab_id: int = 0
    nav_gen: int = Field(ge=1)
    tag: str
    role: str
    name: str = ""
    input_type: str | None = None
    placeholder: str | None = None
    href: str | None = None
    in_main: bool = True
    visible: bool
    enabled: bool
    sensitive: bool = False
    redacted_value: Literal["[REDACTED]"] | None = None
    bounds: Bounds | None = None
    last_updated_ms: int

    @field_validator("name", mode="before")
    @classmethod
    def sanitize_name(cls, v: object) -> str:
        if v is None:
            return ""
        return _sanitize_text(str(v), MAX_TEXT_LEN)

    @field_validator("placeholder", mode="before")
    @classmethod
    def sanitize_placeholder(cls, v: object) -> str | None:
        if v is None:
            return None
        return _sanitize_text(str(v), MAX_TEXT_LEN)

    @model_validator(mode="after")
    def enforce_sensitive_redaction(self) -> ElementNode:
        if self.input_type == "password":
            self.sensitive = True
        if self.sensitive:
            self.redacted_value = "[REDACTED]"
        return self


class FocusedElementInfo(BaseModel):
    """Currently focused element in the page (including Shadow DOM / iframes)."""

    model_config = ConfigDict(extra="ignore")

    uid: str = ""
    tag: str = ""
    role: str = ""
    name: str = ""
    value: str | None = None


class TableSummary(BaseModel):
    """Lightweight summary of a visible HTML <table>."""

    model_config = ConfigDict(extra="ignore")

    headers: list[str] = Field(default_factory=list)
    rows: list[list[str]] = Field(default_factory=list)
    total_rows: int = 0
    total_cols: int = 0


class PageState(BaseModel):
    """Pruned semantic state of a single browser tab."""

    tab_id: int
    url: str
    title: str = ""
    doc_id: str = ""
    nav_gen: int = Field(ge=1)
    headings: list[str] = Field(default_factory=list)
    focused_element: FocusedElementInfo | None = None
    canvas_heavy: bool = False
    text_excerpt: str = ""
    tables: list[TableSummary] = Field(default_factory=list)
    elements: dict[str, ElementNode] = Field(default_factory=dict)
    last_updated_ms: int

    @field_validator("title", mode="before")
    @classmethod
    def sanitize_title(cls, v: object) -> str:
        if v is None:
            return ""
        return _sanitize_text(str(v), MAX_TEXT_LEN)

    @field_validator("headings", mode="before")
    @classmethod
    def cap_headings(cls, v: object) -> list[str]:
        if not isinstance(v, list):
            return []
        return [_sanitize_text(str(item), MAX_TEXT_LEN) for item in v[:MAX_HEADINGS] if str(item).strip()]


class TabNode(BaseModel):
    """Normalized state of a Chrome tab."""

    model_config = ConfigDict(extra="ignore")

    tab_id: int
    window_id: int
    index: int = Field(ge=0)
    title: str = ""
    url: str = ""
    active: bool = False
    status: Literal["loading", "complete", "unloaded"] = "complete"
    restricted: bool = False
    last_updated_ms: int

    @field_validator("title", mode="before")
    @classmethod
    def sanitize_tab_title(cls, v: object) -> str:
        if v is None:
            return ""
        return _sanitize_text(str(v), MAX_TEXT_LEN)


class WindowNode(BaseModel):
    """Normalized state of a Chrome window."""

    model_config = ConfigDict(extra="ignore")

    window_id: int
    focused: bool = False
    tabs: dict[int, TabNode] = Field(default_factory=dict)


class EnvironmentGraph(BaseModel):
    """Root in-memory graph of Chrome windows, tabs, and page states."""

    profile_id: str = "unknown"
    connected: bool = False
    active_window_id: int | None = None
    active_tab_id: int | None = None
    windows: dict[int, WindowNode] = Field(default_factory=dict)
    pages: dict[int, PageState] = Field(default_factory=dict)


class BrowserSnapshotPayload(BaseModel):
    """Full multi-window snapshot emitted by tab_observer.js."""

    model_config = ConfigDict(extra="ignore")

    profile_id: str | None = None
    active_window_id: int | None = None
    active_tab_id: int | None = None
    windows: dict[int, WindowNode] = Field(default_factory=dict)


class TabRemovedPayload(BaseModel):
    """Payload for tab_removed event."""

    model_config = ConfigDict(extra="ignore")

    tab_id: int
    window_id: int | None = None
    is_window_closing: bool = False


class TabActivatedPayload(BaseModel):
    """Payload for tab_activated event."""

    model_config = ConfigDict(extra="ignore")

    tab_id: int
    window_id: int


class WindowFocusChangedPayload(BaseModel):
    """Payload for window_focus_changed event."""

    model_config = ConfigDict(extra="ignore")

    window_id: int


class WindowRemovedPayload(BaseModel):
    """Payload for window_removed event."""

    model_config = ConfigDict(extra="ignore")

    window_id: int


class PageSnapshotPayload(BaseModel):
    """Full page DOM snapshot emitted by content.js / dom_walker.js."""

    model_config = ConfigDict(extra="ignore")

    tab_id: int | None = None
    url: str
    title: str = ""
    doc_id: str = ""
    nav_gen: int = Field(ge=1)
    headings: list[str] = Field(default_factory=list)
    focused_element: FocusedElementInfo | None = None
    canvas_heavy: bool = False
    text_excerpt: str = ""
    tables: list[TableSummary] = Field(default_factory=list)
    elements: dict[str, ElementNode] = Field(default_factory=dict)
    last_updated_ms: int


class PageDiffPayload(BaseModel):
    """Incremental DOM diff emitted by content.js / dom_walker.js."""

    model_config = ConfigDict(extra="ignore")

    tab_id: int | None = None
    hasChanges: bool = True
    doc_id: str = ""
    nav_gen: int = Field(ge=1)
    url: str
    title: str = ""
    headings: list[str] | None = None
    added: list[ElementNode] = Field(default_factory=list)
    updated: list[ElementNode] = Field(default_factory=list)
    removed: list[str] = Field(default_factory=list)
    element_count: int | None = None
    heading_count: int | None = None
    last_updated_ms: int
