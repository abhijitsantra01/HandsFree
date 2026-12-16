"""Pydantic v2 wire protocol frames for Chrome <-> Python WebSocket communication."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from backend.tools.bridge import ErrorCode


class HelloFrame(BaseModel):
    """Handshake frame sent by Chrome immediately after connecting."""

    type: Literal["hello"] = "hello"
    protocol_version: str = "1.0"
    token: str
    profile_id: str
    extension_version: str = "0.1.0"


class EventFrame(BaseModel):
    """Fire-and-forget incremental or snapshot event from Chrome."""

    type: Literal["event"] = "event"
    event_name: str
    timestamp_ms: int = 0
    tab_id: int | None = None
    payload: dict[str, Any] = Field(default_factory=dict)


class CommandFrame(BaseModel):
    """Action command sent from Python to Chrome, correlated via request_id."""

    type: Literal["command"] = "command"
    request_id: str
    action: str
    timeout_ms: int = 4000
    params: dict[str, Any] = Field(default_factory=dict)


class ResponseFrame(BaseModel):
    """Action execution response returned by Chrome."""

    type: Literal["response"] = "response"
    request_id: str
    success: bool
    error_code: ErrorCode | None = None
    error_message: str | None = None
    data: dict[str, Any] = Field(default_factory=dict)


class PingFrame(BaseModel):
    """Keepalive ping frame."""

    type: Literal["ping"] = "ping"
    timestamp_ms: int | None = None


class PongFrame(BaseModel):
    """Keepalive pong reply."""

    type: Literal["pong"] = "pong"
    timestamp_ms: int | None = None
