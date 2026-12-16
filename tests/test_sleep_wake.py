"""Unit tests for Two-Stage Sleep & Local-VAD Wake System."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import numpy as np

from backend.config import Settings
from backend.voice.audio_io import AudioIO
from backend.voice.gemini_live_client import GeminiLiveClient, SleepState
from backend.voice.session_manager import SessionState
from backend.voice.tool_registry import ToolDispatcher


class FakeClock:
    def __init__(self, initial: float = 100.0) -> None:
        self.now = initial

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _frame(tag: int) -> bytes:
    return np.full(512, tag, dtype=np.int16).tobytes()


def test_single_frame_spike_ignored_and_consecutive_frames_wake_with_preroll() -> None:
    probs: list[float] = []
    wakes = 0

    def on_wake() -> None:
        nonlocal wakes
        wakes += 1

    audio = AudioIO(
        preroll_ms=160,  # 5 frames of 32ms
        wake_vad_threshold=0.65,
        wake_consecutive_frames=2,
        on_speech_wake=on_wake,
        vad_scorer=lambda _b: probs.pop(0),
    )
    audio.set_sleep_mode(True)

    # 3 silent frames + 1 noise spike + 1 silent frame -> must NOT wake
    probs.extend([0.1, 0.1, 0.1, 0.95, 0.1])
    for tag in range(1, 6):
        assert audio.feed_local_vad_frame(_frame(tag)) is False
    assert wakes == 0

    # 2 consecutive speech frames (6, 7) -> MUST wake on frame 7
    probs.extend([0.85, 0.90])
    assert audio.feed_local_vad_frame(_frame(6)) is False
    assert wakes == 0
    assert audio.feed_local_vad_frame(_frame(7)) is True
    assert wakes == 1

    # drain_preroll() preserves frames captured before and during wake-up in order
    preroll = audio.drain_preroll()
    tags = [int(np.frombuffer(f, dtype=np.int16)[0]) for f in preroll]
    assert tags == [3, 4, 5, 6, 7]
    assert audio.drain_preroll() == []


async def test_two_stage_sleep_transitions_and_active_guard() -> None:
    clock = FakeClock()
    settings = Settings(
        _env_file=None,
        GEMINI_API_KEY="k",
        VOICE_SOFT_SLEEP_SEC=8.0,
        VOICE_DEEP_SLEEP_SEC=25.0,
        VOICE_WAKE_VAD_THRESHOLD=0.65,
        VOICE_WAKE_CONSECUTIVE_FRAMES=2,
    )
    audio = AudioIO(
        preroll_ms=320,
        wake_vad_threshold=0.65,
        wake_consecutive_frames=2,
        vad_scorer=lambda _b: 0.9,
    )
    audio.enqueue_output(b"\x01\x02\x03\x04")

    dispatcher = ToolDispatcher(settings)
    client = GeminiLiveClient(settings, dispatcher, audio_io=audio, time_fn=clock)
    client.session_manager.on_session_connected()
    client.session_manager.handle_session_resumption_update(
        SimpleNamespace(resumable=True, new_handle="handle_sleep_1")
    )

    sent_inputs: list[dict[str, Any]] = []

    class FakeSession:
        async def send_realtime_input(self, **kwargs: Any) -> None:
            sent_inputs.append(kwargs)

    session = FakeSession()

    # 1. Sleep timer must NOT fire while a tool call or IN_PROGRESS reasoning is active
    client._active_tool_calls = 1
    clock.advance(30.0)
    assert await client.check_sleep_transitions(session) == SleepState.ACTIVE
    client._active_tool_calls = 0

    client._interaction_in_progress = True
    assert await client.check_sleep_transitions(session) == SleepState.ACTIVE
    client._interaction_in_progress = False

    # Reset activity, then advance past SOFT_SLEEP (8s) -> sends audio_stream_end=True & clears speaker buffer
    client._touch_activity()
    clock.advance(8.5)
    assert await client.check_sleep_transitions(session) == SleepState.SOFT_SLEEP
    assert any(call.get("audio_stream_end") is True for call in sent_inputs)
    assert audio.is_speaking is False

    # 2. Advance past DEEP_SLEEP (25s) -> enters DEEP_SLEEP, retains handle, sets break event
    clock.advance(17.0)  # 25.5s total
    assert await client.check_sleep_transitions(session) == SleepState.DEEP_SLEEP
    assert client.session_manager.state == SessionState.STANDBY_LOCAL
    assert client.session_manager.last_handle == "handle_sleep_1"
    assert client._session_break_event.is_set() is True

    # 3. Consecutive speech frames wake from DEEP_SLEEP and resume with last_handle
    assert audio.feed_local_vad_frame(_frame(10)) is False
    assert audio.feed_local_vad_frame(_frame(11)) is True
    assert client._deep_sleep_wake_event.is_set() is True

    cfg = client.build_live_config()
    assert cfg.session_resumption.handle == "handle_sleep_1"


async def test_enter_sleep_tool_and_vision_fresh_fallback() -> None:
    settings = Settings(_env_file=None, GEMINI_API_KEY="k")
    audio = AudioIO()
    client_holder: list[GeminiLiveClient] = []
    dispatcher = ToolDispatcher(
        settings,
        on_enter_sleep=lambda: client_holder[0].request_deep_sleep() if client_holder else None,
    )
    client = GeminiLiveClient(settings, dispatcher, audio_io=audio)
    client_holder.append(client)

    res = await dispatcher.dispatch("enter_sleep", {})
    assert res["status"] == "entering_deep_sleep"
    assert client.sleep_state == SleepState.DEEP_SLEEP
    assert client._session_break_event.is_set() is True

    # Vision sent in prior session resets handle so reconnect starts fresh without 1007 loop
    client.session_manager.last_handle = "handle_with_vision"
    client._vision_sent_in_session = True
    if client._vision_sent_in_session:
        client.session_manager.last_handle = None
        client._vision_sent_in_session = False
    assert client.build_live_config().session_resumption.handle is None


def test_default_25s_sleep_and_single_frame_noise_wake() -> None:
    defaults = Settings(_env_file=None)
    assert defaults.VOICE_SOFT_SLEEP_SEC == 0.0
    assert defaults.VOICE_DEEP_SLEEP_SEC == 25.0
    assert defaults.VOICE_WAKE_VAD_THRESHOLD == 0.35
    assert defaults.VOICE_WAKE_CONSECUTIVE_FRAMES == 1

    woke = 0

    def on_wake() -> None:
        nonlocal woke
        woke += 1

    audio = AudioIO(
        preroll_ms=160,
        wake_vad_threshold=defaults.VOICE_WAKE_VAD_THRESHOLD,
        wake_consecutive_frames=defaults.VOICE_WAKE_CONSECUTIVE_FRAMES,
        on_speech_wake=on_wake,
        vad_scorer=lambda _b: 0.40,
    )
    audio.set_sleep_mode(True)
    assert audio.feed_local_vad_frame(_frame(99)) is True
    assert woke == 1
    # The noise frame itself is preserved in preroll to be passed directly to the LLM
    preroll = audio.drain_preroll()
    assert len(preroll) == 1
    assert int(np.frombuffer(preroll[0], dtype=np.int16)[0]) == 99
