/**
 * SkyDiveLite Serverless — Pure-JS VAD Gate & Echo-Proof Playback Suppression
 * 1-to-1 JS port of backend/voice/vad_gate.py with speaker-to-mic echo gating.
 */

export const SAMPLE_RATE = 16000;
export const FRAME_SAMPLES = 512; // 32 ms @ 16 kHz
export const PRE_ROLL_FRAMES = 16; // 16 * 32 ms = 512 ms
export const DEFAULT_PLAYBACK_TAIL_MS = 220;
export const DEFAULT_RMS_THRESHOLD = 0.015;
export const DEFAULT_HANGOVER_MS = 380;
export const DEFAULT_WAKE_CONSECUTIVE_FRAMES = 3; // ~96 ms sustained speech prevents click/thump false wakes

export function computeInt16Rms(pcmInt16) {
  const samples =
    pcmInt16 instanceof Int16Array
      ? pcmInt16
      : new Int16Array(pcmInt16.buffer || pcmInt16, pcmInt16.byteOffset || 0, Math.floor((pcmInt16.byteLength || 0) / 2));
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const norm = samples[i] / 32768;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / samples.length);
}

export class VadGate {
  constructor({
    threshold = DEFAULT_RMS_THRESHOLD,
    wakeThreshold = null,
    wakeConsecutiveFrames = DEFAULT_WAKE_CONSECUTIVE_FRAMES,
    hangoverMs = DEFAULT_HANGOVER_MS,
    preRollFrames = PRE_ROLL_FRAMES,
    playbackTailMs = DEFAULT_PLAYBACK_TAIL_MS,
    timeFn = null,
    scorer = null,
  } = {}) {
    this.threshold = threshold;
    this.wakeThreshold = wakeThreshold !== null ? wakeThreshold : threshold;
    this.wakeConsecutiveFrames = Math.max(1, Number(wakeConsecutiveFrames) || DEFAULT_WAKE_CONSECUTIVE_FRAMES);
    this.hangoverMs = hangoverMs;
    this.preRollMax = preRollFrames;
    this.playbackTailMs = playbackTailMs;
    this._timeFn = timeFn || (() => Date.now());
    this._scorer = scorer;

    this._preRoll = [];
    this._wakeOnsetBuffer = [];
    this._wakeConsecutiveCount = 0;
    this.inSpeech = false;
    this.lastSpeechAt = this._timeFn();

    // Echo-safety gates
    this.isModelSpeaking = false;
    this.micResumeAt = 0;
    this.pendingToolCalls = 0;
  }

  setModelSpeaking(speaking, now = null) {
    const current = now !== null ? now : this._timeFn();
    const wasSpeaking = this.isModelSpeaking;
    this.isModelSpeaking = Boolean(speaking);
    if (wasSpeaking && !this.isModelSpeaking) {
      this.micResumeAt = current + this.playbackTailMs;
      this.resetPreRoll();
    }
  }

  setPendingToolCalls(count) {
    this.pendingToolCalls = Math.max(0, Number(count) || 0);
  }

  isMicGated(now = null) {
    const current = now !== null ? now : this._timeFn();
    if (this.isModelSpeaking) return true;
    if (current < this.micResumeAt) return true;
    if (this.pendingToolCalls > 0) return true;
    return false;
  }

  resetPreRoll() {
    this._preRoll = [];
  }

  resetWakeState() {
    this._wakeConsecutiveCount = 0;
    this._wakeOnsetBuffer = [];
  }

  resetAll(now = null) {
    this.isModelSpeaking = false;
    this.micResumeAt = 0;
    this.pendingToolCalls = 0;
    this.inSpeech = false;
    this._preRoll = [];
    this.resetWakeState();
    this.resetSilenceTimer(now);
  }

  /**
   * Local-only wake detector used during zero-token sleep mode.
   * Buffers pre-roll and sustained onset frames; returns { wakeTriggered, frames }
   * when consecutive speech frames meet wakeConsecutiveFrames.
   */
  processWakeFrame(pcmInt16, now = null) {
    const current = now !== null ? now : this._timeFn();
    if (this.isMicGated(current)) {
      this._wakeConsecutiveCount = 0;
      this._wakeOnsetBuffer = [];
      return { wakeTriggered: false, energy: 0, frames: [] };
    }

    const energy = this._scoreFrame(pcmInt16);
    const detected = energy >= this.wakeThreshold;
    if (detected) {
      this._wakeConsecutiveCount += 1;
      this._wakeOnsetBuffer.push(pcmInt16);
      if (this._wakeConsecutiveCount >= this.wakeConsecutiveFrames) {
        const frames = [...this._preRoll, ...this._wakeOnsetBuffer];
        this._preRoll = [];
        this._wakeOnsetBuffer = [];
        this._wakeConsecutiveCount = 0;
        this.inSpeech = true;
        this.lastSpeechAt = current;
        return { wakeTriggered: true, energy, frames };
      }
      return { wakeTriggered: false, energy, frames: [] };
    }

    // Drop brief non-sustained click/thump back into pre-roll ring.
    if (this._wakeOnsetBuffer.length > 0) {
      for (const f of this._wakeOnsetBuffer) {
        this._pushPreRoll(f);
      }
      this._wakeOnsetBuffer = [];
    }
    this._wakeConsecutiveCount = 0;
    this._pushPreRoll(pcmInt16);
    return { wakeTriggered: false, energy, frames: [] };
  }

  resetSilenceTimer(now = null) {
    this.lastSpeechAt = now !== null ? now : this._timeFn();
  }

  silenceDurationMs(now = null) {
    if (this.inSpeech) return 0;
    const current = now !== null ? now : this._timeFn();
    return Math.max(0, current - this.lastSpeechAt);
  }

  _scoreFrame(pcmInt16) {
    if (typeof this._scorer === "function") {
      return Number(this._scorer(pcmInt16));
    }
    return computeInt16Rms(pcmInt16);
  }

  _pushPreRoll(frame) {
    this._preRoll.push(frame);
    if (this._preRoll.length > this.preRollMax) {
      this._preRoll.shift();
    }
  }

  processFrame(pcmInt16, now = null) {
    const current = now !== null ? now : this._timeFn();
    const gated = this.isMicGated(current);

    if (gated) {
      this.inSpeech = false;
      this._preRoll = [];
      return {
        gated: true,
        isSpeech: false,
        speechStarted: false,
        speechEnded: false,
        energy: 0,
        preRollFrames: [],
      };
    }

    const energy = this._scoreFrame(pcmInt16);
    const detected = energy >= this.threshold;
    let speechStarted = false;
    let speechEnded = false;
    let preRollFrames = [];

    if (detected) {
      this.lastSpeechAt = current;
      if (!this.inSpeech) {
        this.inSpeech = true;
        speechStarted = true;
        preRollFrames = this._preRoll.slice();
        this._preRoll = [];
      }
    } else if (this.inSpeech) {
      if (current - this.lastSpeechAt >= this.hangoverMs) {
        this.inSpeech = false;
        speechEnded = true;
        this._pushPreRoll(pcmInt16);
      }
    } else {
      this._pushPreRoll(pcmInt16);
    }

    return {
      gated: false,
      isSpeech: this.inSpeech,
      speechStarted,
      speechEnded,
      energy,
      preRollFrames,
    };
  }
}
