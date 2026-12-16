"""Infinite voice session lifecycle, standby hibernation, and resumption state machine."""

from __future__ import annotations

import logging
import time
from enum import Enum
from typing import Any, Callable

from backend.voice.metrics import MetricsLogger
from backend.voice.vad_gate import VADEvent, VADGate

logger = logging.getLogger(__name__)


class SessionState(str, Enum):
    """Voice session state machine from docs/04_VOICE_AND_SESSION_DESIGN.md."""

    STOPPED = "STOPPED"
    STANDBY_LOCAL = "STANDBY_LOCAL"
    LISTENING_LIVE = "LISTENING_LIVE"
    EXECUTING_TOOL = "EXECUTING_TOOL"
    SPEAKING = "SPEAKING"
    RECONNECTING = "RECONNECTING"


class SessionManager:
    """Coordinates VAD gating, standby hibernation, GoAway, and SessionResumption handles."""

    def __init__(
        self,
        vad_gate: VADGate,
        metrics: MetricsLogger | None = None,
        standby_timeout_s: float = 90.0,
        time_fn: Callable[[], float] | None = None,
    ) -> None:
        self.vad_gate = vad_gate
        self.metrics = metrics or MetricsLogger()
        self.standby_timeout_s = standby_timeout_s
        self._time_fn = time_fn or time.monotonic

        self.state: SessionState = SessionState.STOPPED
        self.last_handle: str | None = None
        self.ws_reconnects: int = 0
        self.reconnect_requested: bool = False
        self.pending_pre_roll: list[bytes] = []
        self._last_speech_end_at: float | None = None
        self._ttfa_recorded_for_turn: bool = False
        self._resume_started_at: float | None = None

    def transition_to(self, new_state: SessionState, reason: str = "") -> None:
        """Transition state and emit structured telemetry."""
        if self.state == new_state:
            return
        prev = self.state
        self.state = new_state
        logger.info("[Session] %s -> %s (%s)", prev.value, new_state.value, reason)
        self.metrics.record_state_transition(prev.value, new_state.value, reason=reason)

    def on_session_connected(self, now: float | None = None) -> None:
        """Mark upstream Gemini Live session as warm and ready."""
        current = self._time_fn() if now is None else now
        self.reconnect_requested = False
        self.vad_gate.reset_silence_timer(current)

        if self._resume_started_at is not None:
            resume_ms = (current - self._resume_started_at) * 1000.0
            self.metrics.record_standby_resume(resume_ms, self.ws_reconnects)
            self._resume_started_at = None

        self.transition_to(SessionState.LISTENING_LIVE, reason="session_connected")

    def handle_session_resumption_update(self, update: Any) -> bool:
        """Cache new_handle ONLY when update.resumable is True and new_handle is non-empty."""
        resumable = bool(getattr(update, "resumable", False))
        new_handle = getattr(update, "new_handle", None)
        if resumable and isinstance(new_handle, str) and new_handle:
            self.last_handle = new_handle
            return True
        return False

    def handle_go_away(self, go_away: Any) -> None:
        """Log GoAway time_left and request proactive reconnect using last_handle."""
        time_left = getattr(go_away, "time_left", None)
        logger.warning("[Session] GoAway received (time_left=%s); scheduling reconnect.", time_left)
        self.ws_reconnects += 1
        self.reconnect_requested = True
        self._resume_started_at = self._time_fn()
        self.transition_to(SessionState.RECONNECTING, reason=f"go_away:{time_left}")

    def should_hibernate(self, now: float | None = None) -> bool:
        """Return True when continuous silence in LISTENING_LIVE exceeds standby_timeout_s."""
        if self.state != SessionState.LISTENING_LIVE:
            return False
        return self.vad_gate.silence_duration_s(now) >= self.standby_timeout_s

    def enter_standby(self) -> None:
        """Hibernate upstream Gemini WS while keeping mic + local Silero VAD active."""
        self.transition_to(SessionState.STANDBY_LOCAL, reason="idle_standby_timeout")

    def stop_listening(self) -> None:
        """Explicit user stop: close upstream WS and pause mic capture."""
        self.pending_pre_roll.clear()
        self.reconnect_requested = False
        self.transition_to(SessionState.STOPPED, reason="stop_listening")

    def wake_from_stopped(self) -> None:
        """Explicit user wake from STOPPED state."""
        if self.state != SessionState.STOPPED:
            return
        self.ws_reconnects += 1
        self._resume_started_at = self._time_fn()
        self.transition_to(SessionState.RECONNECTING, reason="manual_wake")

    def process_audio_frame(
        self,
        pcm_int16: bytes,
        now: float | None = None,
    ) -> tuple[VADEvent, bool]:
        """
        Process one 32 ms PCM frame through VADGate.

        Returns (vad_event, should_wake_from_standby).
        """
        current = self._time_fn() if now is None else now
        vad_event = self.vad_gate.process_frame(pcm_int16, now=current)

        if vad_event.speech_ended:
            self._last_speech_end_at = current
            self._ttfa_recorded_for_turn = False

        if self.state == SessionState.STANDBY_LOCAL and vad_event.speech_started:
            self.pending_pre_roll = list(vad_event.pre_roll_frames)
            self.pending_pre_roll.append(pcm_int16)
            self.ws_reconnects += 1
            self._resume_started_at = current
            self.transition_to(SessionState.RECONNECTING, reason="vad_wake_from_standby")
            return vad_event, True

        return vad_event, False

    def drain_pre_roll(self) -> list[bytes]:
        """Return and clear buffered pre-roll + wake frames for immediate upstream flush."""
        frames = list(self.pending_pre_roll)
        self.pending_pre_roll.clear()
        return frames

    def on_model_audio_chunk(self, now: float | None = None) -> None:
        """Track SPEAKING state and record voice_ttfa_ms on first audio chunk of a turn."""
        current = self._time_fn() if now is None else now
        if not self._ttfa_recorded_for_turn and self._last_speech_end_at is not None:
            ttfa_ms = (current - self._last_speech_end_at) * 1000.0
            self.metrics.record_ttfa(ttfa_ms)
            self._ttfa_recorded_for_turn = True

        if self.state == SessionState.LISTENING_LIVE:
            self.transition_to(SessionState.SPEAKING, reason="model_audio")

    def on_turn_complete(self) -> None:
        """Return from SPEAKING to LISTENING_LIVE and reset silence timer."""
        self.vad_gate.reset_silence_timer(self._time_fn())
        if self.state == SessionState.SPEAKING:
            self.transition_to(SessionState.LISTENING_LIVE, reason="turn_complete")
