"""Unit tests for cross-platform audio ranking, BYOK setup, and doctor helpers."""

from __future__ import annotations

from pathlib import Path

from backend.config import Settings
from backend.voice.audio_io import _host_api_rank, rank_input_candidates
from scripts.doctor import check_port_available
from scripts.setup import ensure_env_file, get_env_value, read_env_lines


def test_default_settings_are_generic() -> None:
    cfg = Settings(_env_file=None)
    assert cfg.ALLOWED_PROFILE_ID == ""
    assert cfg.AUDIO_PREFERRED_MIC_NAME == ""


def test_host_api_rank_cross_platform() -> None:
    # Preferred native low-latency APIs across Windows, macOS, Linux
    assert _host_api_rank("Windows WASAPI") == 0
    assert _host_api_rank("Core Audio") == 0
    assert _host_api_rank("PipeWire") == 0
    assert _host_api_rank("PulseAudio") == 0

    # Secondary APIs
    assert _host_api_rank("Windows DirectSound") == 1
    assert _host_api_rank("JACK Audio Connection Kit") == 1

    # Fallback APIs
    assert _host_api_rank("MME") == 2
    assert _host_api_rank("ALSA") == 2

    # Raw Windows kernel streaming deprioritized
    assert _host_api_rank("Windows WDM-KS") == 4


def test_rank_input_candidates_uses_system_default_when_no_preferred_name() -> None:
    devices = [
        {"index": 0, "name": "ALSA Mic", "hostapi": 0, "max_input_channels": 1, "default_samplerate": 16000},
        {"index": 1, "name": "Core Audio Default Mic", "hostapi": 1, "max_input_channels": 1, "default_samplerate": 16000},
    ]
    hostapis = [{"name": "ALSA"}, {"name": "Core Audio"}]
    ranked = rank_input_candidates(devices, hostapis, default_input_idx=1)
    assert ranked[0]["name"] == "Core Audio Default Mic"


def test_setup_ensure_env_file_generates_token_and_saves_key(tmp_path: Path) -> None:
    env_example = tmp_path / ".env.example"
    env_file = tmp_path / ".env"
    env_example.write_text(
        "SKYDIVE_LOCAL_TOKEN=replace-with-random-hex-token\nGEMINI_API_KEY=\nALLOWED_PROFILE_ID=\n",
        encoding="utf-8",
    )

    res = ensure_env_file(
        env_path=env_file,
        example_path=env_example,
        gemini_api_key="test-key-123",
        interactive=False,
    )
    assert res["token_created"] == "true"
    assert res["has_gemini_key"] == "true"
    assert len(res["token"]) == 64

    lines = read_env_lines(env_file)
    assert get_env_value(lines, "GEMINI_API_KEY") == "test-key-123"
    assert get_env_value(lines, "SKYDIVE_LOCAL_TOKEN") == res["token"]

    # Second run preserves existing token instead of rotating it
    res2 = ensure_env_file(
        env_path=env_file,
        example_path=env_example,
        gemini_api_key=None,
        interactive=False,
    )
    assert res2["token_created"] == "false"
    assert res2["token"] == res["token"]


def test_doctor_check_port_available_returns_bool() -> None:
    result = check_port_available("127.0.0.1", 59997)
    assert isinstance(result, bool)
