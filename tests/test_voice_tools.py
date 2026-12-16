"""Unit tests for Phase 7 voice tool registry, dispatcher, and GeminiLiveClient."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from backend.config import Settings
from backend.voice.audio_io import AudioIO
from backend.voice.gemini_live_client import GeminiLiveClient, SYSTEM_INSTRUCTION
from backend.voice.tool_registry import (
    ToolDispatcher,
    build_function_declarations,
    build_gemini_tools,
)


def _voice_settings() -> Settings:
    return Settings(
        _env_file=None,
        SKYDIVE_LOCAL_TOKEN="test-token",
        GEMINI_API_KEY="test-gemini-key",
        GEMINI_LIVE_MODEL="gemini-4-live",
        VOICE_LANGUAGE_CODE="en-US",
    )


def test_tool_declarations_and_live_config() -> None:
    decls = build_function_declarations()
    names = {d.name for d in decls}
    expected = {
        "get_tab_count",
        "get_all_tabs",
        "get_active_tab",
        "switch_tab",
        "create_new_tab",
        "navigate_to_url",
        "navigate_history",
        "close_tab",
        "get_page_summary",
        "list_page_items",
        "refresh_page_state",
        "find_elements",
        "click_element",
        "type_text",
        "scroll_page",
        "press_key",
        "control_media",
        "confirm_action",
        "stop_listening",
    }
    assert expected.issubset(names)

    tools = build_gemini_tools()
    assert len(tools) == 1
    assert len(tools[0].function_declarations) == len(decls)
    for decl in decls:
        assert str(decl.behavior).endswith("BLOCKING")

    dispatcher = ToolDispatcher(_voice_settings())
    client = GeminiLiveClient(_voice_settings(), dispatcher, AudioIO())
    config = client.build_live_config()
    assert config.response_modalities == ["AUDIO"]
    assert "untrusted data" in SYSTEM_INSTRUCTION.lower()


async def test_tool_dispatcher_routing_and_tier3_confirmation() -> None:
    calls: list[tuple[str, dict[str, Any]]] = []

    async def mock_api_caller(tool: str, args: dict[str, Any]) -> dict[str, Any]:
        calls.append((tool, dict(args)))
        if tool == "click_element" and "confirmation_id" not in args:
            return {
                "success": False,
                "status": "confirmation_required",
                "confirmation_id": "conf_abc123",
                "prompt": "Confirm high-risk action 'Delete'?",
            }
        return {"success": True, "tool": tool, "args": args}

    stopped = False

    def on_stop() -> None:
        nonlocal stopped
        stopped = True

    dispatcher = ToolDispatcher(
        _voice_settings(),
        api_caller=mock_api_caller,
        on_stop_listening=on_stop,
    )

    # Tier 0 read
    res = await dispatcher.dispatch("get_tab_count", {})
    assert res["success"] is True
    assert calls[-1] == ("get_tab_count", {})

    # Tier 3 click returns confirmation_required
    pending = await dispatcher.dispatch("click_element", {"uid": "sd_1_2"})
    assert pending["status"] == "confirmation_required"
    assert pending["confirmation_id"] == "conf_abc123"

    # confirm_action replays original tool with confirmation_id
    confirmed = await dispatcher.dispatch("confirm_action", {"confirmation_id": "conf_abc123"})
    assert confirmed["success"] is True
    assert calls[-1] == ("click_element", {"uid": "sd_1_2", "confirmation_id": "conf_abc123"})

    # Replaying confirm_action fails cleanly
    replay = await dispatcher.dispatch("confirm_action", {"confirmation_id": "conf_abc123"})
    assert replay["success"] is False
    assert replay["error_code"] == "ERR_PERMISSION_DENIED"

    # Unknown tool fails cleanly
    unknown = await dispatcher.dispatch("drop_database", {})
    assert unknown["success"] is False
    assert unknown["error_code"] == "ERR_PERMISSION_DENIED"

    # stop_listening triggers local callback
    stop_res = await dispatcher.dispatch("stop_listening", {})
    assert stop_res["success"] is True
    assert stopped is True


async def test_gemini_live_client_barge_in_and_tool_call() -> None:
    async def mock_api_caller(tool: str, args: dict[str, Any]) -> dict[str, Any]:
        return {"count": 4, "windows": 1}

    audio_io = AudioIO()
    audio_io.enqueue_output(b"\x01\x02\x03\x04")
    assert audio_io.is_speaking is True

    dispatcher = ToolDispatcher(_voice_settings(), api_caller=mock_api_caller)
    client = GeminiLiveClient(_voice_settings(), dispatcher, audio_io)

    sent_tool_responses: list[Any] = []

    class MockSession:
        async def send_tool_response(self, function_responses: list[Any]) -> None:
            sent_tool_responses.extend(function_responses)

    session = MockSession()

    # 1. Barge-in interrupted clears speaker output buffer
    interrupted_msg = SimpleNamespace(
        server_content=SimpleNamespace(
            interrupted=True,
            input_transcription=None,
            output_transcription=None,
            model_turn=None,
        ),
        tool_call=None,
    )
    await client.handle_server_message(interrupted_msg, session)
    assert audio_io.is_speaking is False

    # 2. Tool call executes dispatcher and sends FunctionResponse back to Gemini
    tool_msg = SimpleNamespace(
        server_content=None,
        tool_call=SimpleNamespace(
            function_calls=[
                SimpleNamespace(id="call_1", name="get_tab_count", args={})
            ]
        ),
    )
    await client.handle_server_message(tool_msg, session)
    assert len(sent_tool_responses) == 1
    assert sent_tool_responses[0].name == "get_tab_count"
    assert sent_tool_responses[0].response == {
        "count": 4,
        "windows": 1,
        "status": "ok",
        "retryable": False,
    }


def test_audio_device_config_parsing_and_forwarding() -> None:
    s_default = Settings(_env_file=None)
    assert s_default.AUDIO_INPUT_DEVICE is None
    assert s_default.AUDIO_OUTPUT_DEVICE is None

    s_blank = Settings(_env_file=None, AUDIO_INPUT_DEVICE="", AUDIO_OUTPUT_DEVICE="   ")
    assert s_blank.AUDIO_INPUT_DEVICE is None
    assert s_blank.AUDIO_OUTPUT_DEVICE is None

    s_num = Settings(_env_file=None, AUDIO_INPUT_DEVICE="14", AUDIO_OUTPUT_DEVICE="4")
    assert s_num.AUDIO_INPUT_DEVICE == 14
    assert isinstance(s_num.AUDIO_INPUT_DEVICE, int)
    assert s_num.AUDIO_OUTPUT_DEVICE == 4
    assert isinstance(s_num.AUDIO_OUTPUT_DEVICE, int)

    s_name = Settings(_env_file=None, AUDIO_INPUT_DEVICE="OPPO Enco", AUDIO_OUTPUT_DEVICE="Headphones")
    assert s_name.AUDIO_INPUT_DEVICE == "OPPO Enco"
    assert s_name.AUDIO_OUTPUT_DEVICE == "Headphones"

    client = GeminiLiveClient(
        settings=s_num,
        dispatcher=ToolDispatcher(s_num),
    )
    assert client.audio_io.input_device == 14
    assert client.audio_io.output_device == 4

    client_override = GeminiLiveClient(
        settings=s_num,
        dispatcher=ToolDispatcher(s_num),
        input_device="USB Mic",
        output_device=10,
    )
    assert client_override.audio_io.input_device == "USB Mic"
    assert client_override.audio_io.output_device == 10


async def test_receiver_loop_survives_multiple_turns_on_single_session() -> None:
    import asyncio

    settings = _voice_settings()
    dispatcher = ToolDispatcher(settings)
    client = GeminiLiveClient(settings, dispatcher, AudioIO())

    turn_count = 0
    seen_transcripts: list[str] = []

    class MultiTurnSession:
        def receive(self):
            nonlocal turn_count
            turn_count += 1
            current = turn_count

            async def _gen():
                if current <= 2:
                    yield SimpleNamespace(
                        server_content=SimpleNamespace(
                            interrupted=False,
                            input_transcription=None,
                            output_transcription=SimpleNamespace(text=f"Turn {current}"),
                            model_turn=None,
                            turn_complete=True,
                        ),
                        tool_call=None,
                    )
                    seen_transcripts.append(f"Turn {current}")
                    if current == 2:
                        client.shutdown()
                # Third call yields 0 items (closed)

            return _gen()

    await asyncio.wait_for(client._receiver_loop(MultiTurnSession()), timeout=2.0)
    assert seen_transcripts == ["Turn 1", "Turn 2"]
    assert turn_count == 2


def test_audio_candidate_ranking_and_stale_index_fallback(monkeypatch) -> None:
    import asyncio
    import numpy as np
    import sounddevice as sd
    from backend.voice.audio_io import adapt_input_pcm, rank_input_candidates

    hostapis = [
        {"name": "MME"},
        {"name": "Windows WASAPI"},
        {"name": "Windows WDM-KS"},
    ]
    devices = [
        {"index": 1, "name": "Microphone Array (MME)", "hostapi": 0, "max_input_channels": 4, "default_samplerate": 44100.0},
        {"index": 4, "name": "Headphones (OPPO Enco Buds2)", "hostapi": 0, "max_input_channels": 0, "max_output_channels": 2, "default_samplerate": 48000.0},
        {"index": 9, "name": "Microphone Array (WASAPI)", "hostapi": 1, "max_input_channels": 2, "default_samplerate": 48000.0},
        {"index": 14, "name": "Headset (OPPO Enco Buds2)", "hostapi": 1, "max_input_channels": 1, "default_samplerate": 16000.0},
        {"index": 34, "name": "@System32\\drivers\\OPPO Enco Buds2", "hostapi": 2, "max_input_channels": 1, "default_samplerate": 16000.0},
    ]

    # 1. OPPO + WASAPI [14] ranked first; @System32 [34] deprioritized; 0-ch [4] excluded
    ranked = rank_input_candidates(devices, hostapis, default_input_idx=1, preferred_name="OPPO")
    assert [d["index"] for d in ranked] == [14, 9, 1, 34]

    # 2. Stale / 0-channel explicit device [4] falls back cleanly when OPPO is disconnected
    no_oppo_devices = [d for d in devices if d["index"] != 14]
    fallback_ranked = rank_input_candidates(no_oppo_devices, hostapis, explicit_device=4, default_input_idx=9, preferred_name="OPPO")
    assert fallback_ranked[0]["index"] == 9

    # 3. Probing opens InputStream cleanly even when explicit device=4 is stale/0-ch
    opened_attempts: list[tuple[int, int, int]] = []

    class FakeStream:
        def __init__(self, device, samplerate, channels, **_kwargs) -> None:
            opened_attempts.append((device, samplerate, channels))
            # Simulate Intel WASAPI rejecting 16000Hz 1ch on device 9, accepting 48000Hz 2ch
            if device == 9 and samplerate == 16000:
                raise sd.PortAudioError(-9998)

        def start(self) -> None:
            pass

        def stop(self) -> None:
            pass

        def close(self) -> None:
            pass

    monkeypatch.setattr(sd, "query_devices", lambda device=None, kind=None: no_oppo_devices[2] if kind == "input" else (no_oppo_devices[1] if kind == "output" else no_oppo_devices))
    monkeypatch.setattr(sd, "query_hostapis", lambda: hostapis)
    monkeypatch.setattr(sd, "InputStream", FakeStream)
    monkeypatch.setattr(sd, "OutputStream", FakeStream)

    audio = AudioIO(input_device=4, preferred_mic_name="MissingHeadset")
    loop = asyncio.new_event_loop()
    try:
        audio.start(loop)
        assert (9, 16000, 1) in opened_attempts
        assert (9, 48000, 2) in opened_attempts
    finally:
        audio.stop()
        loop.close()

    # 4. Stereo 48 kHz -> mono 16 kHz int16 resampling
    stereo_48k = np.column_stack([
        np.full(1536, 10000, dtype=np.int16),
        np.full(1536, 20000, dtype=np.int16),
    ])
    mono_16k_bytes = adapt_input_pcm(stereo_48k, src_rate=48000, target_rate=16000)
    mono_16k = np.frombuffer(mono_16k_bytes, dtype=np.int16)
    assert len(mono_16k) == 512
    assert np.allclose(mono_16k, 15000, atol=2)


def test_model_catalog_resolution_and_tool_behavior() -> None:
    import pytest
    from backend.voice.model_catalog import resolve_model_config

    # Default fast mode: gemini-4-live minimal -> BLOCKING, no thinking_config
    c4_min = resolve_model_config("gemini-4-live", "minimal")
    assert c4_min["model_id"] == "gemini-4-live"
    assert c4_min["tool_behavior"] == "BLOCKING"
    assert c4_min["async_reasoning"] is False
    assert c4_min["allow_response_scheduling"] is True

    # gemini-4-live low/medium/high -> NON_BLOCKING, scheduling disallowed
    c4_low = resolve_model_config("4-live", "low", include_thoughts=True)
    assert c4_low["model_id"] == "gemini-4-live"
    assert c4_low["tool_behavior"] == "NON_BLOCKING"
    assert c4_low["async_reasoning"] is True
    assert c4_low["allow_response_scheduling"] is False
    assert c4_low["include_thoughts"] is True

    # gemini-3.8-live-extended-thinking coerces minimal -> low, NON_BLOCKING only
    c38_think = resolve_model_config("3.8-thinking", "minimal")
    assert c38_think["model_id"] == "gemini-3.8-live-extended-thinking"
    assert c38_think["thinking_level"] == "low"
    assert c38_think["tool_behavior"] == "NON_BLOCKING"
    assert c38_think["allow_response_scheduling"] is False

    # Non-thinking models -> BLOCKING, thinking_level=None
    for alias, expected_id in [
        ("3.8-live", "gemini-3.8-live"),
        ("3.1-live", "gemini-3.1-flash-live-preview"),
        ("2.5-live", "gemini-2.5-flash-native-audio-preview-12-2025"),
    ]:
        cfg = resolve_model_config(alias, "high")
        assert cfg["model_id"] == expected_id
        assert cfg["thinking_level"] is None
        assert cfg["tool_behavior"] == "BLOCKING"

    # Reject transcription/translation-only models
    with pytest.raises(ValueError, match="tool calling"):
        resolve_model_config("gemini-live-transcribe")
    with pytest.raises(ValueError, match="tool calling"):
        resolve_model_config("gemini-translate-live")

    # Verify LiveConnectConfig omits thinking_config on minimal / 3.1-live, sets it on 3.8-thinking
    s = _voice_settings()
    client_min = GeminiLiveClient(s, ToolDispatcher(s), AudioIO(), model_config=c4_min)
    live_min = client_min.build_live_config()
    assert live_min.thinking_config is None
    assert all(str(d.behavior).endswith("BLOCKING") for d in live_min.tools[0].function_declarations)

    client_31 = GeminiLiveClient(s, ToolDispatcher(s), AudioIO(), model_config=resolve_model_config("3.1-live"))
    live_31 = client_31.build_live_config()
    assert live_31.thinking_config is None
    assert all(str(d.behavior).endswith("BLOCKING") for d in live_31.tools[0].function_declarations)

    client_think = GeminiLiveClient(s, ToolDispatcher(s), AudioIO(), model_config=c38_think)
    live_think = client_think.build_live_config()
    assert live_think.thinking_config is not None
    assert all(str(d.behavior).endswith("NON_BLOCKING") for d in live_think.tools[0].function_declarations)


async def test_async_reasoning_interaction_status_and_omitted_scheduling() -> None:
    from backend.voice.model_catalog import resolve_model_config
    from backend.voice.session_manager import SessionState

    settings = _voice_settings()
    cfg = resolve_model_config("3.8-thinking", "low", include_thoughts=True)

    async def mock_api_caller(_tool: str, _args: dict[str, Any]) -> dict[str, Any]:
        return {"count": 2, "windows": 1}

    client = GeminiLiveClient(
        settings,
        ToolDispatcher(settings, api_caller=mock_api_caller),
        AudioIO(),
        model_config=cfg,
    )
    client.session_manager.on_session_connected()

    sent_responses: list[Any] = []

    class MockSession:
        async def send_tool_response(self, function_responses: list[Any]) -> None:
            sent_responses.extend(function_responses)

    session = MockSession()

    # Model audio puts state into SPEAKING; turn_complete with IN_PROGRESS must NOT return to LISTENING_LIVE yet
    await client.handle_server_message(
        SimpleNamespace(
            server_content=SimpleNamespace(
                interrupted=False,
                input_transcription=None,
                output_transcription=None,
                model_turn=SimpleNamespace(
                    parts=[
                        SimpleNamespace(thought=True, text="Thinking about tabs..."),
                        SimpleNamespace(thought=False, inline_data=SimpleNamespace(data=b"\x01\x02")),
                    ]
                ),
                turn_complete=True,
                interaction_status="IN_PROGRESS",
            ),
            tool_call=None,
        ),
        session,
    )
    assert client.session_manager.state == SessionState.SPEAKING

    # IDLE transitions back to LISTENING_LIVE
    await client.handle_server_message(
        SimpleNamespace(
            server_content=SimpleNamespace(
                interrupted=False,
                input_transcription=None,
                output_transcription=None,
                model_turn=None,
                turn_complete=False,
                interaction_status="IDLE",
            ),
            tool_call=None,
        ),
        session,
    )
    assert client.session_manager.state == SessionState.LISTENING_LIVE

    # Tool response omits scheduling when allow_response_scheduling=False
    await client.handle_server_message(
        SimpleNamespace(
            server_content=None,
            tool_call=SimpleNamespace(
                function_calls=[SimpleNamespace(id="tc_1", name="get_tab_count", args={})]
            ),
        ),
        session,
    )
    assert len(sent_responses) == 1
    assert sent_responses[0].scheduling is None
    assert sent_responses[0].response["status"] == "ok"
