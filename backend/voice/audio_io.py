"""Full-duplex local PCM audio I/O with automatic device probing and resampling."""

from __future__ import annotations

import asyncio
import logging
import queue
from collections import deque
from typing import Any, Callable

import numpy as np
import sounddevice as sd

logger = logging.getLogger(__name__)

INPUT_SAMPLE_RATE = 16_000
OUTPUT_SAMPLE_RATE = 24_000
CHANNELS = 1
INPUT_FRAME_SAMPLES = 512  # 32 ms @ 16 kHz (Phase 8 Silero VAD compatible)
INPUT_FRAME_BYTES = INPUT_FRAME_SAMPLES * 2
SILENCE_CHECK_FRAMES = 94  # ~3.0 seconds (94 * 32 ms)
SILENCE_PEAK_THRESHOLD = 0.0005


def _host_api_rank(host_name: str) -> int:
    """Rank audio host APIs across Windows, macOS, and Linux."""
    upper = host_name.upper()
    # Preferred low-latency native APIs
    if any(api in upper for api in ("WASAPI", "CORE AUDIO", "PIPEWIRE", "PULSEAUDIO")):
        return 0
    # Solid secondary APIs
    if any(api in upper for api in ("DIRECTSOUND", "JACK")):
        return 1
    # Legacy / fallback APIs
    if any(api in upper for api in ("MME", "ALSA")):
        return 2
    # Problematic raw kernel streaming API on Windows
    if "WDM-KS" in upper:
        return 4
    return 3


def adapt_input_pcm(
    indata: np.ndarray,
    src_rate: int,
    target_rate: int = INPUT_SAMPLE_RATE,
) -> bytes:
    """Downmix multi-channel int16 input to mono and resample to target_rate."""
    arr = np.asarray(indata)
    if arr.ndim == 2 and arr.shape[1] > 1:
        mono = arr.astype(np.float32).mean(axis=1)
    else:
        mono = arr.reshape(-1).astype(np.float32)

    if len(mono) == 0:
        return b""

    if src_rate != target_rate:
        dst_len = max(1, int(round(len(mono) * target_rate / src_rate)))
        src_x = np.linspace(0.0, 1.0, num=len(mono), endpoint=False)
        dst_x = np.linspace(0.0, 1.0, num=dst_len, endpoint=False)
        mono = np.interp(dst_x, src_x, mono)

    return np.clip(np.round(mono), -32768, 32767).astype(np.int16).tobytes()


def resample_int16_mono(pcm_bytes: bytes, src_rate: int, dst_rate: int) -> bytes:
    """Resample mono int16 PCM bytes from src_rate to dst_rate."""
    if not pcm_bytes or src_rate == dst_rate:
        return pcm_bytes
    samples = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32)
    if len(samples) == 0:
        return b""
    dst_len = max(1, int(round(len(samples) * dst_rate / src_rate)))
    src_x = np.linspace(0.0, 1.0, num=len(samples), endpoint=False)
    dst_x = np.linspace(0.0, 1.0, num=dst_len, endpoint=False)
    resampled = np.interp(dst_x, src_x, samples)
    return np.clip(np.round(resampled), -32768, 32767).astype(np.int16).tobytes()


def rank_input_candidates(
    devices: list[dict[str, Any]],
    hostapis: list[dict[str, Any]],
    explicit_device: int | str | None = None,
    default_input_idx: int | None = None,
    preferred_name: str = "",
) -> list[dict[str, Any]]:
    """Return ordered input device candidates, deprioritizing @System32/WDM-KS."""
    valid: list[dict[str, Any]] = []
    for idx, dev in enumerate(devices):
        if int(dev.get("max_input_channels", 0)) <= 0:
            continue
        host_idx = int(dev.get("hostapi", 0))
        host_name = (
            hostapis[host_idx]["name"]
            if 0 <= host_idx < len(hostapis)
            else "Unknown"
        )
        valid.append(
            {
                "index": int(dev.get("index", idx)),
                "name": str(dev.get("name", "")),
                "hostapi_name": str(host_name),
                "max_input_channels": int(dev["max_input_channels"]),
                "default_samplerate": int(round(float(dev.get("default_samplerate", 16000)))),
            }
        )

    pref_needle = preferred_name.strip().lower()

    def _sort_key(item: dict[str, Any]) -> tuple[int, int, int, int, int]:
        name_lower = item["name"].lower()
        is_system32 = 1 if "@system32" in name_lower else 0
        is_preferred = 0 if (pref_needle and pref_needle in name_lower) else 1
        host_rank = _host_api_rank(item["hostapi_name"])
        native_16k = 0 if item["default_samplerate"] == INPUT_SAMPLE_RATE else 1
        is_default = 0 if item["index"] == default_input_idx else 1
        return (is_system32, is_preferred, host_rank, native_16k, is_default)

    ranked = sorted(valid, key=_sort_key)

    if explicit_device is not None:
        explicit_matches: list[dict[str, Any]] = []
        if isinstance(explicit_device, int):
            explicit_matches = [d for d in ranked if d["index"] == explicit_device]
            if not explicit_matches:
                print(
                    f"[Audio] Warning: Requested input device [{explicit_device}] is "
                    "unavailable or has 0 input channels; falling back to auto-detection."
                )
        else:
            needle = str(explicit_device).strip().lower()
            explicit_matches = [d for d in ranked if needle in d["name"].lower()]
            if not explicit_matches:
                print(
                    f"[Audio] Warning: Requested input device '{explicit_device}' not found; "
                    "falling back to auto-detection."
                )
        if explicit_matches:
            rest = [d for d in ranked if d not in explicit_matches]
            ranked = explicit_matches + rest

    return ranked


def rank_output_candidates(
    devices: list[dict[str, Any]],
    hostapis: list[dict[str, Any]],
    explicit_device: int | str | None = None,
    default_output_idx: int | None = None,
    preferred_name: str = "",
) -> list[dict[str, Any]]:
    """Return ordered output device candidates."""
    valid: list[dict[str, Any]] = []
    for idx, dev in enumerate(devices):
        if int(dev.get("max_output_channels", 0)) <= 0:
            continue
        host_idx = int(dev.get("hostapi", 0))
        host_name = (
            hostapis[host_idx]["name"]
            if 0 <= host_idx < len(hostapis)
            else "Unknown"
        )
        valid.append(
            {
                "index": int(dev.get("index", idx)),
                "name": str(dev.get("name", "")),
                "hostapi_name": str(host_name),
                "max_output_channels": int(dev["max_output_channels"]),
                "default_samplerate": int(round(float(dev.get("default_samplerate", 24000)))),
            }
        )

    pref_needle = preferred_name.strip().lower()

    def _sort_key(item: dict[str, Any]) -> tuple[int, int, int, int]:
        name_lower = item["name"].lower()
        is_system32 = 1 if "@system32" in name_lower else 0
        is_preferred = 0 if (pref_needle and pref_needle in name_lower) else 1
        host_rank = _host_api_rank(item["hostapi_name"])
        is_default = 0 if item["index"] == default_output_idx else 1
        return (is_system32, is_preferred, host_rank, is_default)

    ranked = sorted(valid, key=_sort_key)

    if explicit_device is not None:
        explicit_matches: list[dict[str, Any]] = []
        if isinstance(explicit_device, int):
            explicit_matches = [d for d in ranked if d["index"] == explicit_device]
            if not explicit_matches:
                print(
                    f"[Audio] Warning: Requested output device [{explicit_device}] is "
                    "unavailable or has 0 output channels; falling back to auto-detection."
                )
        else:
            needle = str(explicit_device).strip().lower()
            explicit_matches = [d for d in ranked if needle in d["name"].lower()]
            if not explicit_matches:
                print(
                    f"[Audio] Warning: Requested output device '{explicit_device}' not found; "
                    "falling back to auto-detection."
                )
        if explicit_matches:
            rest = [d for d in ranked if d not in explicit_matches]
            ranked = explicit_matches + rest

    return ranked


class AudioIO:
    """Manages sounddevice InputStream (16 kHz mono output) and OutputStream (24 kHz)."""

    def __init__(
        self,
        half_duplex: bool = False,
        input_device: int | str | None = None,
        output_device: int | str | None = None,
        preferred_mic_name: str = "",
        preroll_ms: int = 1200,
        wake_vad_threshold: float = 0.35,
        wake_consecutive_frames: int = 1,
        on_speech_wake: Callable[[], None] | None = None,
        vad_scorer: Callable[[bytes], float] | None = None,
    ) -> None:
        self.half_duplex = half_duplex
        self.input_device = input_device
        self.output_device = output_device
        self.preferred_mic_name = preferred_mic_name
        self.wake_vad_threshold = wake_vad_threshold
        self.wake_consecutive_frames = max(1, int(wake_consecutive_frames))
        self.on_speech_wake = on_speech_wake
        self._vad_scorer = vad_scorer
        self._vad_model: Any = None
        self._sleep_mode = False
        self._consecutive_speech = 0

        max_preroll_frames = max(1, int(round(preroll_ms / 32.0)))
        self._preroll_ring: deque[bytes] = deque(maxlen=max_preroll_frames)

        self._loop: asyncio.AbstractEventLoop | None = None
        self.input_queue: asyncio.Queue[bytes] = asyncio.Queue(maxsize=100)
        self._output_queue: queue.Queue[bytes] = queue.Queue()
        self._output_remainder = b""
        self._input_resample_buf = bytearray()
        self._is_speaking = False
        self._in_stream: Any = None
        self._out_stream: Any = None
        self._in_rate = INPUT_SAMPLE_RATE
        self._in_channels = CHANNELS
        self._out_rate = OUTPUT_SAMPLE_RATE
        self._frames_captured = 0
        self._peak_max = 0.0
        self._silence_warned = False

    def set_sleep_mode(self, enabled: bool) -> None:
        """Enable or disable local-VAD sleep monitoring and clear stale output audio."""
        self._sleep_mode = enabled
        self._consecutive_speech = 0
        if enabled:
            self.clear_output_buffer()

    def drain_preroll(self) -> list[bytes]:
        """Return and clear buffered pre-roll PCM frames."""
        frames = list(self._preroll_ring)
        self._preroll_ring.clear()
        return frames

    def _score_vad_frame(self, pcm_16k: bytes) -> float:
        float32_bytes = (
            np.frombuffer(pcm_16k, dtype=np.int16).astype(np.float32) / 32768.0
        ).tobytes()
        if self._vad_scorer is not None:
            return float(self._vad_scorer(float32_bytes))
        if self._vad_model is None:
            from silero_vad_lite import SileroVAD

            self._vad_model = SileroVAD(INPUT_SAMPLE_RATE)
        return float(self._vad_model.process(float32_bytes))

    def feed_local_vad_frame(self, pcm_16k: bytes) -> bool:
        """Buffer pre-roll frame and return True when consecutive speech frames trigger wake."""
        self._preroll_ring.append(pcm_16k)
        if not self._sleep_mode:
            return False
        prob = self._score_vad_frame(pcm_16k)
        if prob >= self.wake_vad_threshold:
            self._consecutive_speech += 1
            if self._consecutive_speech >= self.wake_consecutive_frames:
                self._consecutive_speech = 0
                if self.on_speech_wake is not None:
                    self.on_speech_wake()
                return True
        else:
            self._consecutive_speech = 0
        return False

    @property
    def is_speaking(self) -> bool:
        return self._is_speaking

    def _open_input_stream(self) -> tuple[Any, dict[str, Any], int, int]:
        devices = list(sd.query_devices())
        hostapis = list(sd.query_hostapis())
        try:
            default_in_idx = sd.query_devices(kind="input")["index"]
        except Exception:
            default_in_idx = None

        candidates = rank_input_candidates(
            devices,
            hostapis,
            explicit_device=self.input_device,
            default_input_idx=default_in_idx,
            preferred_name=self.preferred_mic_name,
        )

        for cand in candidates:
            attempts = [(INPUT_SAMPLE_RATE, 1)]
            native_rate = cand["default_samplerate"] or 48000
            native_ch = max(1, min(cand["max_input_channels"], 2))
            if (native_rate, native_ch) != (INPUT_SAMPLE_RATE, 1):
                attempts.append((native_rate, native_ch))

            for rate, ch in attempts:
                blocksize = (
                    INPUT_FRAME_SAMPLES
                    if rate == INPUT_SAMPLE_RATE
                    else max(1, int(round(INPUT_FRAME_SAMPLES * rate / INPUT_SAMPLE_RATE)))
                )
                try:
                    stream = sd.InputStream(
                        device=cand["index"],
                        samplerate=rate,
                        channels=ch,
                        dtype="int16",
                        blocksize=blocksize,
                        callback=self._on_audio_in,
                    )
                    stream.start()
                    return stream, cand, rate, ch
                except Exception as exc:
                    logger.debug(
                        "Input probe failed for [%s] %s @ %sHz %sch: %s",
                        cand["index"],
                        cand["name"],
                        rate,
                        ch,
                        exc,
                    )

        raise RuntimeError("No usable audio input device could be opened.")

    def _open_output_stream(self) -> tuple[Any, dict[str, Any], int]:
        devices = list(sd.query_devices())
        hostapis = list(sd.query_hostapis())
        try:
            default_out_idx = sd.query_devices(kind="output")["index"]
        except Exception:
            default_out_idx = None

        candidates = rank_output_candidates(
            devices,
            hostapis,
            explicit_device=self.output_device,
            default_output_idx=default_out_idx,
            preferred_name=self.preferred_mic_name,
        )

        for cand in candidates:
            attempts = [OUTPUT_SAMPLE_RATE]
            native_rate = cand["default_samplerate"] or 48000
            if native_rate != OUTPUT_SAMPLE_RATE:
                attempts.append(native_rate)

            for rate in attempts:
                try:
                    stream = sd.OutputStream(
                        device=cand["index"],
                        samplerate=rate,
                        channels=1,
                        dtype="int16",
                        callback=self._on_audio_out,
                    )
                    stream.start()
                    return stream, cand, rate
                except Exception as exc:
                    logger.debug(
                        "Output probe failed for [%s] %s @ %sHz: %s",
                        cand["index"],
                        cand["name"],
                        rate,
                        exc,
                    )

        raise RuntimeError("No usable audio output device could be opened.")

    def start(self, loop: asyncio.AbstractEventLoop) -> None:
        """Open full-duplex mic and speaker streams with automatic fallback."""
        self._loop = loop
        self._frames_captured = 0
        self._peak_max = 0.0
        self._silence_warned = False
        self._input_resample_buf.clear()

        in_stream, in_cand, in_rate, in_ch = self._open_input_stream()
        self._in_stream = in_stream
        self._in_rate = in_rate
        self._in_channels = in_ch

        pref_note = ""
        if (
            self.preferred_mic_name
            and self.preferred_mic_name.lower() not in in_cand["name"].lower()
            and self.input_device is None
        ):
            pref_note = f" ({self.preferred_mic_name} unavailable; using fallback)"

        adapt_note = (
            ""
            if (in_rate == INPUT_SAMPLE_RATE and in_ch == 1)
            else f" -> {INPUT_SAMPLE_RATE}Hz mono"
        )
        print(
            f"[Audio] Input:  [{in_cand['index']}] {in_cand['name']} "
            f"({in_cand['hostapi_name']}){pref_note} @ {in_rate}Hz {in_ch}ch{adapt_note}"
        )

        try:
            out_stream, out_cand, out_rate = self._open_output_stream()
        except Exception:
            self.stop()
            raise

        self._out_stream = out_stream
        self._out_rate = out_rate
        out_adapt = "" if out_rate == OUTPUT_SAMPLE_RATE else f" (resampled from {OUTPUT_SAMPLE_RATE}Hz)"
        print(
            f"[Audio] Output: [{out_cand['index']}] {out_cand['name']} "
            f"({out_cand['hostapi_name']}) @ {out_rate}Hz 1ch{out_adapt}"
        )

    def stop(self) -> None:
        """Stop and close audio streams cleanly."""
        for stream in (self._in_stream, self._out_stream):
            if stream is not None:
                try:
                    stream.stop()
                    stream.close()
                except Exception:
                    pass
        self._in_stream = None
        self._out_stream = None
        self.clear_output_buffer()

    def enqueue_output(self, pcm_bytes: bytes) -> None:
        """Queue 24 kHz 16-bit PCM bytes for speaker playback (resampling if needed)."""
        if not pcm_bytes:
            return
        adapted = resample_int16_mono(pcm_bytes, OUTPUT_SAMPLE_RATE, self._out_rate)
        self._is_speaking = True
        self._output_queue.put_nowait(adapted)

    def clear_output_buffer(self) -> None:
        """Immediately drain speaker buffer on barge-in interruption."""
        self._output_remainder = b""
        while True:
            try:
                self._output_queue.get_nowait()
            except queue.Empty:
                break
        self._is_speaking = False

    def _on_audio_in(
        self,
        indata: np.ndarray,
        _frames: int,
        _time_info: Any,
        _status: sd.CallbackFlags,
    ) -> None:
        if self.half_duplex and self._is_speaking:
            return
        if self._loop is None or self._loop.is_closed():
            return

        pcm_16k = adapt_input_pcm(indata, self._in_rate, INPUT_SAMPLE_RATE)
        if not pcm_16k:
            return

        if not self._silence_warned:
            samples = np.frombuffer(pcm_16k, dtype=np.int16)
            if len(samples) > 0:
                peak = float(np.max(np.abs(samples))) / 32768.0
                if peak > self._peak_max:
                    self._peak_max = peak
            self._frames_captured += 1
            if self._frames_captured >= SILENCE_CHECK_FRAMES:
                self._silence_warned = True
                if self._peak_max < SILENCE_PEAK_THRESHOLD:
                    print(
                        "[Audio] Warning: Selected microphone is producing silence "
                        f"(peak={self._peak_max:.5f} over ~3s). Check your mic-mute key or "
                        "Windows Sound Input settings."
                    )

        self._input_resample_buf.extend(pcm_16k)
        while len(self._input_resample_buf) >= INPUT_FRAME_BYTES:
            frame = bytes(self._input_resample_buf[:INPUT_FRAME_BYTES])
            del self._input_resample_buf[:INPUT_FRAME_BYTES]
            self._loop.call_soon_threadsafe(self._push_input_nonblocking, frame)

    def _push_input_nonblocking(self, pcm_bytes: bytes) -> None:
        if self._sleep_mode:
            self.feed_local_vad_frame(pcm_bytes)
            return
        self._preroll_ring.append(pcm_bytes)
        if self.input_queue.full():
            try:
                self.input_queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            self.input_queue.put_nowait(pcm_bytes)
        except asyncio.QueueFull:
            pass

    def _on_audio_out(
        self,
        outdata: np.ndarray,
        frames: int,
        _time_info: Any,
        _status: sd.CallbackFlags,
    ) -> None:
        bytes_needed = frames * 2  # int16 mono = 2 bytes per sample
        buf = bytearray()
        if self._output_remainder:
            buf.extend(self._output_remainder)
            self._output_remainder = b""

        while len(buf) < bytes_needed:
            try:
                chunk = self._output_queue.get_nowait()
                buf.extend(chunk)
            except queue.Empty:
                break

        if not buf:
            outdata.fill(0)
            self._is_speaking = False
            return

        if len(buf) > bytes_needed:
            self._output_remainder = bytes(buf[bytes_needed:])
            chunk_bytes = bytes(buf[:bytes_needed])
        else:
            chunk_bytes = bytes(buf).ljust(bytes_needed, b"\x00")
            if self._output_queue.empty():
                self._is_speaking = False

        samples = np.frombuffer(chunk_bytes, dtype=np.int16).reshape(-1, 1)
        outdata[:] = samples
