"""FastAPI WebSocket bridge implementing CommandBridge with auth & request multiplexing."""

from __future__ import annotations

import asyncio
import hmac
import logging
from typing import Any
from uuid import uuid4

from fastapi import WebSocket, WebSocketDisconnect
from pydantic import ValidationError

from backend.communication.protocol import (
    CommandFrame,
    EventFrame,
    HelloFrame,
    PingFrame,
    PongFrame,
    ResponseFrame,
)
from backend.config import Settings
from backend.environment.event_handler import EventHandler
from backend.environment.graph_manager import GraphManager
from backend.tools.bridge import CommandResponse

logger = logging.getLogger(__name__)

HANDSHAKE_TIMEOUT_SECONDS = 3.0
AUTH_CLOSE_CODE = 4001


class WebSocketBridge:
    """Manages the authenticated Chrome extension WebSocket connection."""

    def __init__(
        self,
        settings: Settings,
        graph_manager: GraphManager,
        event_handler: EventHandler,
    ) -> None:
        self.settings = settings
        self.graph_manager = graph_manager
        self.event_handler = event_handler
        self._websocket: WebSocket | None = None
        self._pending: dict[str, asyncio.Future[CommandResponse]] = {}
        self._send_lock = asyncio.Lock()

    @property
    def is_connected(self) -> bool:
        return self._websocket is not None

    def validate_origin(self, origin: str | None) -> bool:
        """Enforce chrome-extension:// origin allowlist."""
        if not origin:
            return False
        allowed_id = self.settings.ALLOWED_EXTENSION_ID.strip()
        if allowed_id:
            return origin == f"chrome-extension://{allowed_id}"
        return origin.startswith("chrome-extension://")

    async def handle_connection(self, websocket: WebSocket) -> None:
        """Accept, authenticate, and process frames for a Chrome extension WS client."""
        origin = websocket.headers.get("origin")
        if not self.validate_origin(origin):
            logger.warning("Rejected WebSocket from disallowed Origin: %r", origin)
            await websocket.close(code=AUTH_CLOSE_CODE, reason="Disallowed origin")
            return

        await websocket.accept()

        try:
            raw_hello = await asyncio.wait_for(
                websocket.receive_json(),
                timeout=HANDSHAKE_TIMEOUT_SECONDS,
            )
            hello = HelloFrame.model_validate(raw_hello)
        except (asyncio.TimeoutError, ValidationError, WebSocketDisconnect, Exception) as exc:
            logger.warning("WebSocket handshake failed: %s", exc)
            await self._safe_close(websocket, AUTH_CLOSE_CODE, "Handshake failed")
            return

        expected_token = self.settings.SKYDIVE_LOCAL_TOKEN
        if not expected_token or not hmac.compare_digest(hello.token, expected_token):
            logger.warning("WebSocket rejected: invalid SKYDIVE_LOCAL_TOKEN")
            await self._safe_close(websocket, AUTH_CLOSE_CODE, "Invalid token")
            return

        allowed_profile = self.settings.ALLOWED_PROFILE_ID.strip()
        if allowed_profile and allowed_profile != "*" and hello.profile_id != allowed_profile:
            logger.warning(
                "WebSocket rejected: profile_id=%r != %r",
                hello.profile_id,
                allowed_profile,
            )
            await self._safe_close(websocket, AUTH_CLOSE_CODE, "Profile mismatch")
            return

        # Replace any stale socket cleanly
        if self._websocket is not None and self._websocket is not websocket:
            await self._safe_close(self._websocket, 1000, "Replaced by new connection")

        self._websocket = websocket
        self.graph_manager.graph.connected = True
        self.graph_manager.graph.profile_id = hello.profile_id
        logger.info(
            "Chrome extension connected (profile=%s, version=%s)",
            hello.profile_id,
            hello.extension_version,
        )

        try:
            while True:
                raw_msg = await websocket.receive_json()
                await self._handle_frame(websocket, raw_msg)
        except WebSocketDisconnect:
            logger.info("Chrome extension disconnected.")
        except Exception as exc:
            logger.warning("WebSocket receive loop error: %s", exc)
        finally:
            if self._websocket is websocket:
                self._websocket = None
                self.graph_manager.graph.connected = False
                self._fail_all_pending("Chrome extension disconnected.")

    async def _handle_frame(self, websocket: WebSocket, raw_msg: Any) -> None:
        if not isinstance(raw_msg, dict):
            return

        frame_type = raw_msg.get("type")

        if frame_type == "ping":
            ping = PingFrame.model_validate(raw_msg)
            pong = PongFrame(timestamp_ms=ping.timestamp_ms)
            async with self._send_lock:
                await websocket.send_json(pong.model_dump())
            return

        if frame_type == "event":
            event = EventFrame.model_validate(raw_msg)
            self.event_handler.handle_event(
                {
                    "event_name": event.event_name,
                    "tab_id": event.tab_id,
                    "payload": event.payload,
                }
            )
            return

        if frame_type == "response":
            resp = ResponseFrame.model_validate(raw_msg)
            fut = self._pending.pop(resp.request_id, None)
            if fut is not None and not fut.done():
                fut.set_result(
                    CommandResponse(
                        request_id=resp.request_id,
                        success=resp.success,
                        error_code=resp.error_code,
                        error_message=resp.error_message,
                        data=resp.data,
                    )
                )
            return

        logger.warning("Ignoring unknown WebSocket frame type: %r", frame_type)

    async def send_command(
        self,
        action: str,
        params: dict[str, Any],
        timeout_ms: int = 4000,
    ) -> CommandResponse:
        """Send a command frame to Chrome and await its correlated response."""
        request_id = f"req_{uuid4().hex[:8]}"
        websocket = self._websocket
        if websocket is None:
            return CommandResponse(
                request_id=request_id,
                success=False,
                error_code="ERR_TIMEOUT",
                error_message="Chrome extension is not connected.",
            )

        loop = asyncio.get_running_loop()
        fut: asyncio.Future[CommandResponse] = loop.create_future()
        self._pending[request_id] = fut

        frame = CommandFrame(
            request_id=request_id,
            action=action,
            timeout_ms=timeout_ms,
            params=params,
        )

        try:
            async with self._send_lock:
                await websocket.send_json(frame.model_dump())
            return await asyncio.wait_for(fut, timeout=timeout_ms / 1000.0)
        except asyncio.TimeoutError:
            self._pending.pop(request_id, None)
            return CommandResponse(
                request_id=request_id,
                success=False,
                error_code="ERR_TIMEOUT",
                error_message=f"Chrome did not respond to '{action}' within {timeout_ms}ms.",
            )
        except Exception as exc:
            self._pending.pop(request_id, None)
            return CommandResponse(
                request_id=request_id,
                success=False,
                error_code="ERR_TIMEOUT",
                error_message=f"Failed to send '{action}': {exc}",
            )

    def _fail_all_pending(self, reason: str) -> None:
        for req_id, fut in list(self._pending.items()):
            self._pending.pop(req_id, None)
            if not fut.done():
                fut.set_result(
                    CommandResponse(
                        request_id=req_id,
                        success=False,
                        error_code="ERR_TIMEOUT",
                        error_message=reason,
                    )
                )

    @staticmethod
    async def _safe_close(websocket: WebSocket, code: int, reason: str) -> None:
        try:
            await websocket.close(code=code, reason=reason)
        except Exception:
            pass
