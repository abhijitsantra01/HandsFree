"""Local Silero VAD gate with 500 ms circular pre-roll buffer."""

from __future__ import annotations

import time
from collections import deque
from dataclasses import dataclass, field
from typing import Callable

import numpy as np

SAMPLE_RATE = 16_000
FRAME_SAMPLES = 512  # 32 ms @ 16 kHz
PRE_ROLL_FRAMES = 16  # 16 * 32 ms = 512 ms


def int16_pcm_to_float32_bytes(pcm_int16: bytes) -> bytes:
    """Convert raw 16-bit signed PCM bytes into normalized [-1.0, 1.0] float32 bytes."""
    samples = np.frombuffer(pcm_int16, dtype=np.int16).astype(np.float32) / 32768.0
    return samples.tobytes()


@dataclass(slots=True)
class VADEvent:
    """Result of evaluating a single 32 ms audio frame."""

    is_speech: bool
    speech_started: bool
    speech_ended: bool
    probability: float
    pre_roll_frames: list[bytes] = field(default_factory=list)


class VADGate:
    """Detects speech activity locally and retains a 500 ms pre-roll buffer."""

    def __init__(
        self,
        threshold: float = 0.5,
        hangover_s: float = 0.4,
        pre_roll_frames: int = PRE_ROLL_FRAMES,
        scorer: Callable[[bytes], float] | None = None,
        time_fn: Callable[[], float] | None = None,
    ) -> None:
        self.threshold = threshold
        self.hangover_s = hangover_s
        self._time_fn = time_fn or time.monotonic
        self._scorer = scorer
        self._vad: object | None = None

        self._pre_roll: deque[bytes] = deque(maxlen=pre_roll_frames)
        self.in_speech = False
        self.last_speech_at: float = self._time_fn()

    def _score_frame(self, float32_bytes: bytes) -> float:
        if self._scorer is not None:
            return float(self._scorer(float32_bytes))
        if self._vad is None:
            from silero_vad_lite import SileroVAD

            self._vad = SileroVAD(SAMPLE_RATE)
        return float(self._vad.process(float32_bytes))  # type: ignore[attr-defined]

    def reset_silence_timer(self, now: float | None = None) -> None:
        """Reset continuous silence tracking (e.g. after a tool or model turn)."""
        self.last_speech_at = self._time_fn() if now is None else now

    def silence_duration_s(self, now: float | None = None) -> float:
        """Return seconds elapsed since the last detected speech frame."""
        if self.in_speech:
            return 0.0
        current = self._time_fn() if now is None else now
        return max(0.0, current - self.last_speech_at)

    def process_frame(self, pcm_int16: bytes, now: float | None = None) -> VADEvent:
        """Evaluate a 512-sample int16 PCM frame and update speech/pre-roll state."""
        current = self._time_fn() if now is None else now
        float32_bytes = int16_pcm_to_float32_bytes(pcm_int16)
        prob = self._score_frame(float32_bytes)
        detected = prob >= self.threshold

        speech_started = False
        speech_ended = False
        flushed_pre_roll: list[bytes] = []

        if detected:
            self.last_speech_at = current
            if not self.in_speech:
                self.in_speech = True
                speech_started = True
                flushed_pre_roll = list(self._pre_roll)
                self._pre_roll.clear()
        else:
            if self.in_speech:
                if (current - self.last_speech_at) >= self.hangover_s:
                    self.in_speech = False
                    speech_ended = True
                    self._pre_roll.append(pcm_int16)
            else:
                self._pre_roll.append(pcm_int16)

        return VADEvent(
            is_speech=self.in_speech,
            speech_started=speech_started,
            speech_ended=speech_ended,
            probability=prob,
            pre_roll_frames=flushed_pre_roll,
        )
