"""Unit tests for Phase 8 VADGate, SessionManager, MetricsLogger, and infinite session lifecycle."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from backend.config import Settings
from backend.voice.audio_io import AudioIO
from backend.voice.gemini_live_client import GeminiLiveClient
from backend.voice.metrics import MetricsLogger
from backend.voice.session_manager import SessionManager, SessionState
from backend.voice.tool_registry import ToolDispatcher
from backend.voice.vad_gate import VADGate, int16_pcm_to_float32_bytes


class FakeClock:
    def __init__(self, initial: float = 1000.0) -> None:
        self.now = initial

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _pcm_frame(tag: int) -> bytes:
    arr = np.full(512, tag, dtype=np.int16)
    return arr.tobytes()


def test_int16_to_float32_conversion_and_preroll_order() -> None:
    # Check int16 -> float32 [-1.0, 1.0] normalization
    pcm = np.array([-32768, 0, 16384], dtype=np.int16).tobytes()
    f32 = np.frombuffer(int16_pcm_to_float32_bytes(pcm), dtype=np.float32)
    assert np.allclose(f32, [-1.0, 0.0, 0.5], atol=1e-4)

    clock = FakeClock()
    prob = 0.1
    vad = VADGate(
        threshold=0.5,
        pre_roll_frames=16,
        scorer=lambda _b: prob,
        time_fn=clock,
    )

    # Feed 20 silent frames tagged 1..20 -> circular buffer keeps last 16 (5..20)
    for tag in range(1, 21):
        clock.advance(0.032)
        evt = vad.process_frame(_pcm_frame(tag))
        assert evt.speech_started is False

    # Trigger speech on frame 21
    prob = 0.9
    clock.advance(0.032)
    wake_evt = vad.process_frame(_pcm_frame(21))
    assert wake_evt.speech_started is True
    assert len(wake_evt.pre_roll_frames) == 16
    first_tags = [
        int(np.frombuffer(frame, dtype=np.int16)[0])
        for frame in wake_evt.pre_roll_frames
    ]
    assert first_tags == list(range(5, 21))


def test_silence_survival_and_standby_wake_with_handle(tmp_path: Path) -> None:
    clock = FakeClock()
    prob = 0.1
    vad = VADGate(threshold=0.5, scorer=lambda _b: prob, time_fn=clock)
    metrics = MetricsLogger(log_path=tmp_path / "metrics.jsonl")
    sm = SessionManager(vad_gate=vad, metrics=metrics, standby_timeout_s=90.0, time_fn=clock)

    sm.on_session_connected()
    assert sm.state == SessionState.LISTENING_LIVE

    # Cache handle only when resumable=True
    assert sm.handle_session_resumption_update(SimpleNamespace(resumable=False, new_handle="bad")) is False
    assert sm.last_handle is None
    assert sm.handle_session_resumption_update(SimpleNamespace(resumable=True, new_handle="handle_v1")) is True
    assert sm.last_handle == "handle_v1"

    # Survive 10s and 30s of continuous silence without hibernating
    clock.advance(10.0)
    assert sm.should_hibernate() is False
    clock.advance(20.0)  # 30s total
    assert sm.should_hibernate() is False
    assert sm.state == SessionState.LISTENING_LIVE

    # Exceed 90s -> enter STANDBY_LOCAL while retaining handle
    clock.advance(60.5)
    assert sm.should_hibernate() is True
    sm.enter_standby()
    assert sm.state == SessionState.STANDBY_LOCAL
    assert sm.last_handle == "handle_v1"

    # Feed 2 silent frames in standby, then speech wakes session
    vad.process_frame(_pcm_frame(101))
    vad.process_frame(_pcm_frame(102))
    prob = 0.95
    clock.advance(0.032)
    _, should_wake = sm.process_audio_frame(_pcm_frame(103))
    assert should_wake is True
    assert sm.state == SessionState.RECONNECTING
    assert sm.ws_reconnects == 1

    # Pre-roll + wake frame drained in exact order
    flushed = sm.drain_pre_roll()
    assert [int(np.frombuffer(f, dtype=np.int16)[0]) for f in flushed[-3:]] == [101, 102, 103]
    assert sm.drain_pre_roll() == []

    # LiveConnectConfig uses cached last_handle + compression
    settings = Settings(_env_file=None, GEMINI_API_KEY="k")
    client = GeminiLiveClient(
        settings=settings,
        dispatcher=ToolDispatcher(settings),
        audio_io=AudioIO(),
        session_manager=sm,
    )
    cfg = client.build_live_config()
    assert cfg.context_window_compression is not None
    assert cfg.session_resumption is not None
    assert cfg.session_resumption.handle == "handle_v1"


def test_go_away_stop_wake_and_metrics_jsonl(tmp_path: Path) -> None:
    clock = FakeClock()
    vad = VADGate(threshold=0.5, scorer=lambda _b: 0.1, time_fn=clock)
    log_file = tmp_path / "metrics.jsonl"
    metrics = MetricsLogger(log_path=log_file)
    sm = SessionManager(vad_gate=vad, metrics=metrics, standby_timeout_s=90.0, time_fn=clock)

    sm.on_session_connected()
    sm.handle_session_resumption_update(SimpleNamespace(resumable=True, new_handle="handle_v2"))

    # GoAway triggers proactive RECONNECTING
    sm.handle_go_away(SimpleNamespace(time_left="50s"))
    assert sm.state == SessionState.RECONNECTING
    assert sm.reconnect_requested is True
    assert sm.ws_reconnects == 1

    # Reconnect succeeds, then user says Stop listening -> STOPPED -> manual wake
    clock.advance(0.4)
    sm.on_session_connected()
    assert sm.state == SessionState.LISTENING_LIVE

    sm.stop_listening()
    assert sm.state == SessionState.STOPPED

    sm.wake_from_stopped()
    assert sm.state == SessionState.RECONNECTING
    sm.on_session_connected()
    assert sm.state == SessionState.LISTENING_LIVE

    # Verify JSONL telemetry written cleanly
    metrics.record_tool_exec("get_tab_count", 1.25, success=True)
    lines = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
    events = [entry["event"] for entry in lines]
    assert "state_transition" in events
    assert "standby_resume" in events
    assert "tool_exec" in events
