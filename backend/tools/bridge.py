"""Command bridge contract and standardized response schemas."""

from __future__ import annotations

from typing import Any, Literal, Protocol

from pydantic import BaseModel, Field

ErrorCode = Literal[
    "ERR_TAB_NOT_FOUND",
    "ERR_RESTRICTED_PAGE",
    "ERR_STALE_ELEMENT",
    "ERR_ELEMENT_NOT_INTERACTABLE",
    "ERR_NAME_MISMATCH",
    "ERR_PERMISSION_DENIED",
    "ERR_NO_HISTORY",
    "ERR_INPUT_NOT_ACCEPTED",
    "ERR_NOT_EDITABLE",
    "ERR_CELL_JUMP_FAILED",
    "ERR_TIMEOUT",
]


class CommandResponse(BaseModel):
    """Standardized response returned by Chrome or local policy/validation gates."""

    request_id: str = ""
    success: bool
    error_code: ErrorCode | None = None
    error_message: str | None = None
    data: dict[str, Any] = Field(default_factory=dict)


class CommandBridge(Protocol):
    """Async transport interface for dispatching action commands to Chrome."""

    async def send_command(
        self,
        action: str,
        params: dict[str, Any],
        timeout_ms: int = 4000,
    ) -> CommandResponse: ...
