"""CLI entrypoint for running the Phase 8 Gemini 4 Live infinite voice agent."""

from __future__ import annotations

import argparse
import asyncio
import sys

import httpx
import sounddevice as sd

from backend.config import get_settings, parse_audio_device
from backend.voice.audio_io import AudioIO
from backend.voice.gemini_live_client import GeminiLiveClient
from backend.voice.model_catalog import format_model_catalog, resolve_model_config
from backend.voice.session_manager import SessionState
from backend.voice.tool_registry import ToolDispatcher


def print_audio_devices() -> None:
    """Print available input and output audio devices with indices and host APIs."""
    devices = sd.query_devices()
    hostapis = sd.query_hostapis()
    print("Input devices:")
    for idx, dev in enumerate(devices):
        if dev["max_input_channels"] > 0:
            host = hostapis[dev["hostapi"]]["name"]
            print(f"  [{idx}] {dev['name']} ({host})")
    print("\nOutput devices:")
    for idx, dev in enumerate(devices):
        if dev["max_output_channels"] > 0:
            host = hostapis[dev["hostapi"]]["name"]
            print(f"  [{idx}] {dev['name']} ({host})")


async def _check_backend_health(base_url: str) -> dict | None:
    try:
        async with httpx.AsyncClient(base_url=base_url, timeout=3.0) as client:
            resp = await client.get("/health")
            resp.raise_for_status()
            return resp.json()
    except Exception:
        return None


async def _terminal_control_loop(live_client: GeminiLiveClient) -> None:
    """Allow 'wake' / Enter to resume from STOPPED, or 'quit'/'exit' to shut down."""
    loop = asyncio.get_running_loop()
    while not live_client._shutdown_event.is_set():
        try:
            line = await loop.run_in_executor(None, sys.stdin.readline)
        except Exception:
            break
        if not line:
            break
        cmd = line.strip().lower()
        if cmd in {"quit", "exit"}:
            live_client.shutdown()
            break
        if cmd in {"", "wake", "start"} and live_client.session_manager.state == SessionState.STOPPED:
            print("[Voice] Waking from STOPPED state...")
            live_client.wake()


async def async_main(
    half_duplex: bool = False,
    input_device: int | str | None = None,
    output_device: int | str | None = None,
    model_name: str | None = None,
    thinking_level: str | None = None,
    include_thoughts: bool | None = None,
    deep_sleep_sec: float | None = None,
    no_sleep: bool = False,
) -> int:
    settings = get_settings()
    if no_sleep:
        settings = settings.model_copy(
            update={"VOICE_SOFT_SLEEP_SEC": 0.0, "VOICE_DEEP_SLEEP_SEC": 0.0}
        )
    elif deep_sleep_sec is not None:
        settings = settings.model_copy(update={"VOICE_DEEP_SLEEP_SEC": deep_sleep_sec})
    base_url = f"http://{settings.SKYDIVE_HOST}:{settings.SKYDIVE_PORT}"

    try:
        model_cfg = resolve_model_config(
            model_name or settings.GEMINI_MODEL or settings.GEMINI_LIVE_MODEL,
            thinking_level=thinking_level if thinking_level is not None else settings.GEMINI_THINKING_LEVEL,
            include_thoughts=include_thoughts if include_thoughts is not None else settings.GEMINI_INCLUDE_THOUGHTS,
        )
    except ValueError as exc:
        print(f"Model configuration error: {exc}")
        return 1

    print(
        f"[Model] id={model_cfg['model_id']} | "
        f"thinking={model_cfg['thinking_level'] or 'default'} | "
        f"mode={model_cfg['tool_behavior']} | "
        f"thoughts={model_cfg['include_thoughts']}"
    )

    health = await _check_backend_health(base_url)
    if health is None:
        print(
            f"Error: Local backend not reachable at {base_url}. "
            "Start it first with: uvicorn backend.main:app --host 127.0.0.1 --port 8765"
        )
        return 1

    print(
        f"Backend healthy (connected={health.get('connected')}, "
        f"profile={health.get('profile_id')}, tabs={health.get('tab_count')})"
    )
    if not health.get("connected"):
        print("Warning: Chrome extension is not connected yet. Connect via the popup.")

    resolved_in = input_device if input_device is not None else settings.AUDIO_INPUT_DEVICE
    resolved_out = output_device if output_device is not None else settings.AUDIO_OUTPUT_DEVICE
    audio_io = AudioIO(
        half_duplex=half_duplex,
        input_device=resolved_in,
        output_device=resolved_out,
        preferred_mic_name=settings.AUDIO_PREFERRED_MIC_NAME,
        preroll_ms=settings.VOICE_PREROLL_MS,
        wake_vad_threshold=settings.VOICE_WAKE_VAD_THRESHOLD,
        wake_consecutive_frames=settings.VOICE_WAKE_CONSECUTIVE_FRAMES,
    )
    client_holder: list[GeminiLiveClient] = []

    dispatcher = ToolDispatcher(
        settings=settings,
        on_stop_listening=lambda: client_holder[0].request_stop() if client_holder else None,
        on_enter_sleep=lambda: client_holder[0].request_deep_sleep() if client_holder else None,
    )
    live_client = GeminiLiveClient(
        settings=settings,
        dispatcher=dispatcher,
        audio_io=audio_io,
        model_config=model_cfg,
    )
    client_holder.append(live_client)

    control_task = asyncio.create_task(_terminal_control_loop(live_client))
    try:
        await live_client.connect_and_run()
    finally:
        live_client.shutdown()
        control_task.cancel()
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="SkyDiveLite Gemini Live Voice Runner")
    parser.add_argument(
        "--half-duplex",
        action="store_true",
        help="Mute mic while SkyDiveLite is speaking (recommended without headphones).",
    )
    parser.add_argument(
        "--input-device",
        default=None,
        help="Input audio device index or name substring (overrides AUDIO_INPUT_DEVICE).",
    )
    parser.add_argument(
        "--output-device",
        default=None,
        help="Output audio device index or name substring (overrides AUDIO_OUTPUT_DEVICE).",
    )
    parser.add_argument(
        "--list-devices",
        action="store_true",
        help="List available input/output audio devices and exit.",
    )
    parser.add_argument(
        "--model",
        default=None,
        help="Gemini Live model ID or alias (overrides GEMINI_MODEL).",
    )
    parser.add_argument(
        "--thinking-level",
        default=None,
        help="Thinking level: minimal, low, medium, high (overrides GEMINI_THINKING_LEVEL).",
    )
    parser.add_argument(
        "--include-thoughts",
        action="store_true",
        default=None,
        help="Print model thought summaries in terminal when supported.",
    )
    parser.add_argument(
        "--list-models",
        action="store_true",
        help="List supported tool-calling Gemini Live models and exit.",
    )
    parser.add_argument(
        "--deep-sleep-sec",
        type=float,
        default=None,
        help="Override VOICE_DEEP_SLEEP_SEC (seconds before closing Gemini WS on idle).",
    )
    parser.add_argument(
        "--no-sleep",
        action="store_true",
        help="Disable both soft sleep and deep sleep.",
    )
    args = parser.parse_args()

    if args.list_devices:
        print_audio_devices()
        sys.exit(0)
    if args.list_models:
        print(format_model_catalog())
        sys.exit(0)

    try:
        code = asyncio.run(
            async_main(
                half_duplex=args.half_duplex,
                input_device=parse_audio_device(args.input_device),
                output_device=parse_audio_device(args.output_device),
                model_name=args.model,
                thinking_level=args.thinking_level,
                include_thoughts=args.include_thoughts,
                deep_sleep_sec=args.deep_sleep_sec,
                no_sleep=args.no_sleep,
            )
        )
        sys.exit(code)
    except KeyboardInterrupt:
        print("\nVoice session stopped.")


if __name__ == "__main__":
    main()
