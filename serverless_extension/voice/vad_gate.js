/**
 * SkyDiveLite Serverless — Pure-JS VAD Gate & Echo-Proof Playback Suppression
 * 1-to-1 JS port of backend/voice/vad_gate.py with speaker-to-mic echo gating.
 */

import { verifyUtterance } from "./speaker_verifier.js";

export const SAMPLE_RATE = 16000;
export const FRAME_SAMPLES = 512; // 32 ms @ 16 kHz
export const FRAME_DURATION_MS = (FRAME_SAMPLES / SAMPLE_RATE) * 1000; // 32 ms
export const DEFAULT_VERIFY_HOLD_MS = 550;
export const DEFAULT_VERIFY_MAX_WAIT_MS = 1800;
export const DEFAULT_BARGE_IN_VERIFY_HOLD_MS = 320;
export const PRE_ROLL_FRAMES = 16; // 16 * 32 ms = 512 ms
export const DEFAULT_PLAYBACK_TAIL_MS = 120;
export const DEFAULT_RMS_THRESHOLD = 0.015;
export const DEFAULT_HANGOVER_MS = 380;
export const DEFAULT_WAKE_CONSECUTIVE_FRAMES = 3; // ~96 ms sustained speech prevents click/thump false wakes
export const DEFAULT_BARGE_IN_MULTIPLIER = 2.1;
export const DEFAULT_BARGE_IN_CONSECUTIVE_FRAMES = 3; // ~96 ms sustained loud speech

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
    allowInterruption = true,
    bargeInMultiplier = DEFAULT_BARGE_IN_MULTIPLIER,
    bargeInConsecutiveFrames = DEFAULT_BARGE_IN_CONSECUTIVE_FRAMES,
    hangoverMs = DEFAULT_HANGOVER_MS,
    preRollFrames = PRE_ROLL_FRAMES,
    playbackTailMs = DEFAULT_PLAYBACK_TAIL_MS,
    timeFn = null,
    scorer = null,
  } = {}) {
    this.baseThreshold = threshold;
    this.baseWakeThreshold = wakeThreshold !== null ? wakeThreshold : threshold;
    this.threshold = this.baseThreshold;
    this.wakeThreshold = this.baseWakeThreshold;
    this.wakeConsecutiveFrames = Math.max(1, Number(wakeConsecutiveFrames) || DEFAULT_WAKE_CONSECUTIVE_FRAMES);
    this.allowInterruption = Boolean(allowInterruption);
    this.bargeInMultiplier = Number(bargeInMultiplier) || DEFAULT_BARGE_IN_MULTIPLIER;
    this.bargeInConsecutiveFrames = Math.max(
      1,
      Number(bargeInConsecutiveFrames) || DEFAULT_BARGE_IN_CONSECUTIVE_FRAMES
    );
    this.hangoverMs = hangoverMs;
    this.preRollMax = preRollFrames;
    this.playbackTailMs = playbackTailMs;
    this._timeFn = timeFn || (() => Date.now());
    this._scorer = scorer;

    this._preRoll = [];
    this._wakeOnsetBuffer = [];
    this._wakeConsecutiveCount = 0;
    this._bargeInBuffer = [];
    this._bargeInConsecutiveCount = 0;
    this.inSpeech = false;
    this.lastSpeechAt = this._timeFn();

    // Echo-safety gates
    this.isModelSpeaking = false;
    this.micResumeAt = 0;
    this.pendingToolCalls = 0;
  }

  setAllowInterruption(enabled) {
    this.allowInterruption = Boolean(enabled);
    this._bargeInBuffer = [];
    this._bargeInConsecutiveCount = 0;
  }

  /**
   * Adapt BOTH speech (LISTENING) and wake (SLEEPING) thresholds to the calibrated
   * room noise floor so real-mic autoGainControl:false levels (0.002-0.006 RMS)
   * work identically in LISTENING and SLEEPING instead of clamping to 0.015.
   * Restores base thresholds when no valid voiceProfile is present.
   */
  applyVoiceProfile(voiceProfile) {
    const rec = Number(voiceProfile?.recommendedRmsThreshold);
    const hasRec = Number.isFinite(rec) && rec > 0;
    const rawFloor = Number(voiceProfile?.noiseFloorRms);
    const hasNoiseFloor = Number.isFinite(rawFloor) && rawFloor > 0;

    if (hasRec || hasNoiseFloor) {
      const effectiveRec = hasRec ? rec : 0.004;
      const noiseFloor = hasNoiseFloor ? rawFloor : 0.0007;
      const calibrated =
        !hasNoiseFloor && hasRec && effectiveRec > this.baseThreshold
          ? effectiveRec
          : Math.max(noiseFloor * 2.2, Math.min(effectiveRec, 0.006));
      this.threshold = calibrated;
      this.wakeThreshold = calibrated;
    } else {
      this.threshold = this.baseThreshold;
      this.wakeThreshold = this.baseWakeThreshold;
    }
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
    this._bargeInBuffer = [];
    this._bargeInConsecutiveCount = 0;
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

    // Always gate mic OFF while browser tool calls are actively executing.
    if (this.pendingToolCalls > 0) {
      this.inSpeech = false;
      this._preRoll = [];
      this._bargeInBuffer = [];
      this._bargeInConsecutiveCount = 0;
      return {
        gated: true,
        bargeIn: false,
        isSpeech: false,
        speechStarted: false,
        speechEnded: false,
        energy: 0,
        preRollFrames: [],
        framesToSend: [],
      };
    }

    const inPlaybackOrTail = this.isModelSpeaking || current < this.micResumeAt;
    if (inPlaybackOrTail) {
      if (!this.allowInterruption) {
        this.inSpeech = false;
        this._preRoll = [];
        this._bargeInBuffer = [];
        this._bargeInConsecutiveCount = 0;
        return {
          gated: true,
          bargeIn: false,
          isSpeech: false,
          speechStarted: false,
          speechEnded: false,
          energy: 0,
          preRollFrames: [],
          framesToSend: [],
        };
      }

      // Smart barge-in detector: elevated RMS threshold + sustained consecutive frames
      const energy = this._scoreFrame(pcmInt16);
      const bargeInThreshold = this.threshold * this.bargeInMultiplier;
      if (energy >= bargeInThreshold) {
        this._bargeInConsecutiveCount += 1;
        this._bargeInBuffer.push(pcmInt16);
        if (this._bargeInConsecutiveCount >= this.bargeInConsecutiveFrames) {
          const framesToSend = [...this._preRoll, ...this._bargeInBuffer];
          this._preRoll = [];
          this._bargeInBuffer = [];
          this._bargeInConsecutiveCount = 0;
          this.isModelSpeaking = false;
          this.micResumeAt = 0;
          this.inSpeech = true;
          this.lastSpeechAt = current;
          return {
            gated: false,
            bargeIn: true,
            isSpeech: true,
            speechStarted: true,
            speechEnded: false,
            energy,
            preRollFrames: [],
            framesToSend,
          };
        }
      } else {
        if (this._bargeInBuffer.length > 0) {
          for (const f of this._bargeInBuffer) {
            this._pushPreRoll(f);
          }
          this._bargeInBuffer = [];
        }
        this._bargeInConsecutiveCount = 0;
        this._pushPreRoll(pcmInt16);
      }

      return {
        gated: true,
        bargeIn: false,
        isSpeech: false,
        speechStarted: false,
        speechEnded: false,
        energy,
        preRollFrames: [],
        framesToSend: [],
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
      bargeIn: false,
      isSpeech: this.inSpeech,
      speechStarted,
      speechEnded,
      energy,
      preRollFrames,
      framesToSend: [],
    };
  }
}

/**
 * Pre-LLM Voice Lock hold buffer:
 * Holds incoming mic frames locally in RAM until ~550 ms of active speech
 * (~320 ms for barge-in), safety timeout, or speech end; passes normalized
 * Float32Array onset audio (no pre-roll noise pollution) to verifyUtterance();
 * and guarantees ZERO bytes reach Gemini Live on rejected noise/speakers.
 */
export class PreLlmVoiceLockGate {
  constructor({
    enabled = false,
    strictness = "balanced",
    voiceProfile = null,
    holdMs = DEFAULT_VERIFY_HOLD_MS,
    maxWaitMs = DEFAULT_VERIFY_MAX_WAIT_MS,
    bargeInHoldMs = DEFAULT_BARGE_IN_VERIFY_HOLD_MS,
    verifyFn = verifyUtterance,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.strictness = strictness || "balanced";
    this.voiceProfile = voiceProfile || null;
    this.holdMs = holdMs;
    this.maxWaitMs = maxWaitMs;
    this.bargeInHoldMs = bargeInHoldMs;
    this._verifyFn = verifyFn;
    this._warnedMissingProfile = false;
    this.reset();
  }

  configure({ enabled, strictness, voiceProfile } = {}) {
    if (typeof enabled === "boolean") this.enabled = enabled;
    if (typeof strictness === "string" && strictness) this.strictness = strictness;
    if (voiceProfile !== undefined) {
      this.voiceProfile = voiceProfile || null;
      if (this.voiceProfile) this._warnedMissingProfile = false;
    }
    if (!this.isActive()) this.reset();
  }

  isActive() {
    return Boolean(this.enabled && this.voiceProfile);
  }

  reset() {
    this.utteranceVerified = false;
    this.utteranceRejected = false;
    this.verifyingBargeIn = false;
    this.holdFrames = [];
    this.verifyFrames = [];
    this.activeMs = 0;
    this.elapsedMs = 0;
    this.targetHoldMs = this.holdMs;
  }

  _activeFloor() {
    const nf = Number(this.voiceProfile?.noiseFloorRms);
    const floor = Number.isFinite(nf) && nf > 0 ? nf : 0.0007;
    return Math.max(floor * 1.8, 0.002);
  }

  process(pcmInt16, vadEvt, { frameDurationMs = FRAME_DURATION_MS } = {}) {
    if (!this.enabled) {
      return { action: "passthrough", framesToSend: [], sendStreamEnd: false, bargeInAccepted: false, bargeInRejected: false, result: null, verifyFrameCount: 0, warnMissingProfile: false };
    }
    if (!this.voiceProfile) {
      const warnMissingProfile = !this._warnedMissingProfile;
      this._warnedMissingProfile = true;
      return { action: "passthrough", framesToSend: [], sendStreamEnd: false, bargeInAccepted: false, bargeInRejected: false, result: null, verifyFrameCount: 0, warnMissingProfile };
    }

    const activeFloor = this._activeFloor();

    if (vadEvt.bargeIn) {
      this.utteranceVerified = false;
      this.utteranceRejected = false;
      this.verifyingBargeIn = true;
      this.holdFrames = [...(vadEvt.framesToSend || [])];
      this.verifyFrames = [...(vadEvt.framesToSend || []).slice(-3)];
      this.activeMs = frameDurationMs * 3;
      this.elapsedMs = frameDurationMs * 3;
      this.targetHoldMs = this.bargeInHoldMs;
      return { action: "hold", framesToSend: [], sendStreamEnd: false, bargeInAccepted: false, bargeInRejected: false, result: null, verifyFrameCount: 0, warnMissingProfile: false };
    }

    if (vadEvt.gated) {
      return { action: "drop", framesToSend: [], sendStreamEnd: false, bargeInAccepted: false, bargeInRejected: false, result: null, verifyFrameCount: 0, warnMissingProfile: false };
    }

    if (vadEvt.speechStarted) {
      this.utteranceVerified = false;
      this.utteranceRejected = false;
      this.verifyingBargeIn = false;
      this.holdFrames = [...(vadEvt.preRollFrames || []), pcmInt16];
      this.verifyFrames = [pcmInt16];
      const energy = Number.isFinite(vadEvt.energy) ? vadEvt.energy : computeInt16Rms(pcmInt16);
      this.activeMs = energy >= activeFloor ? frameDurationMs : 0;
      this.elapsedMs = frameDurationMs;
      this.targetHoldMs = this.holdMs;
      if (!vadEvt.speechEnded) {
        return { action: "hold", framesToSend: [], sendStreamEnd: false, bargeInAccepted: false, bargeInRejected: false, result: null, verifyFrameCount: 0, warnMissingProfile: false };
      }
    } else if (this.utteranceRejected) {
      if (vadEvt.speechEnded) this.reset();
      return { action: "drop", framesToSend: [], sendStreamEnd: false, bargeInAccepted: false, bargeInRejected: false, result: null, verifyFrameCount: 0, warnMissingProfile: false };
    } else if (this.utteranceVerified) {
      const ended = Boolean(vadEvt.speechEnded);
      if (ended) this.reset();
      return { action: "stream", framesToSend: [pcmInt16], sendStreamEnd: ended, bargeInAccepted: false, bargeInRejected: false, result: null, verifyFrameCount: 0, warnMissingProfile: false };
    } else {
      if (this.holdFrames.length === 0 && !vadEvt.isSpeech && !vadEvt.speechEnded) {
        return { action: "drop", framesToSend: [], sendStreamEnd: false, bargeInAccepted: false, bargeInRejected: false, result: null, verifyFrameCount: 0, warnMissingProfile: false };
      }
      this.holdFrames.push(pcmInt16);
      this.verifyFrames.push(pcmInt16);
      const energy = Number.isFinite(vadEvt.energy) ? vadEvt.energy : computeInt16Rms(pcmInt16);
      if (energy >= activeFloor) this.activeMs += frameDurationMs;
      this.elapsedMs += frameDurationMs;
    }

    if (this.activeMs >= this.targetHoldMs || this.elapsedMs >= this.maxWaitMs || vadEvt.speechEnded) {
      const normalizedChunks = this.verifyFrames.map(pcmChunkToFloat32);
      const verifyFrameCount = normalizedChunks.length;
      const res = this._verifyFn(normalizedChunks, this.voiceProfile, { strictness: this.strictness });
      const wasBargeIn = this.verifyingBargeIn;
      const ended = Boolean(vadEvt.speechEnded);
      if (res?.accepted) {
        const framesToSend = this.holdFrames.slice();
        this.holdFrames = [];
        this.verifyFrames = [];
        this.activeMs = 0;
        this.elapsedMs = 0;
        this.verifyingBargeIn = false;
        this.utteranceVerified = !ended;
        return { action: "flush_accept", framesToSend, sendStreamEnd: ended, bargeInAccepted: wasBargeIn, bargeInRejected: false, result: res, verifyFrameCount, warnMissingProfile: false };
      }
      this.holdFrames = [];
      this.verifyFrames = [];
      this.activeMs = 0;
      this.elapsedMs = 0;
      this.verifyingBargeIn = false;
      this.utteranceVerified = false;
      this.utteranceRejected = !ended;
      return { action: "reject", framesToSend: [], sendStreamEnd: false, bargeInAccepted: false, bargeInRejected: wasBargeIn, result: res, verifyFrameCount, warnMissingProfile: false };
    }

    return { action: "hold", framesToSend: [], sendStreamEnd: false, bargeInAccepted: false, bargeInRejected: false, result: null, verifyFrameCount: 0, warnMissingProfile: false };
  }
}

function pcmChunkToFloat32(chunk) {
  if (chunk instanceof Float32Array) return chunk;
  const int16 =
    chunk instanceof Int16Array
      ? chunk
      : chunk instanceof ArrayBuffer
        ? new Int16Array(chunk)
        : ArrayBuffer.isView(chunk)
          ? new Int16Array(chunk.buffer, chunk.byteOffset, Math.floor(chunk.byteLength / 2))
          : new Int16Array(0);
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i += 1) {
    out[i] = int16[i] / 32768;
  }
  return out;
}

/**
 * Standby wake + optional Voice Lock verifier used while SLEEPING.
 * Guarantees noise / unrecognized voices drop locally with ZERO reconnects,
 * converts Int16/ArrayBuffer frames to normalized Float32 for verifyUtterance(),
 * and preserves original Int16 frames to flush to Gemini Live upon verified wake.
 */
export class WakeStandbyGate {
  constructor({
    vadGate,
    voiceLockGate = null,
    holdMs = DEFAULT_VERIFY_HOLD_MS,
    maxWaitMs = DEFAULT_VERIFY_MAX_WAIT_MS,
    frameDurationMs = FRAME_DURATION_MS,
    maxQueueFrames = 160,
    verifyFn = verifyUtterance,
  } = {}) {
    this.vadGate = vadGate;
    this.voiceLockGate = voiceLockGate;
    this.holdMs = holdMs;
    this.maxWaitMs = maxWaitMs;
    this.frameDurationMs = frameDurationMs;
    this.maxQueueFrames = maxQueueFrames;
    this._verifyFn = verifyFn;
    this.reset();
  }

  reset() {
    this.verifying = false;
    this.bufferFrames = [];
    this.verifyFrames = [];
    this.activeMs = 0;
    this.elapsedMs = 0;
  }

  process(pcmInt16, { manualStop = false } = {}) {
    const frame =
      pcmInt16 instanceof Int16Array
        ? pcmInt16
        : pcmInt16 instanceof ArrayBuffer
          ? new Int16Array(pcmInt16)
          : pcmInt16;
    const lockActive = Boolean(this.voiceLockGate && this.voiceLockGate.isActive());
    if (lockActive) {
      if (this.verifying) {
        this.bufferFrames.push(frame);
        this.verifyFrames.push(frame);
        const rms = computeInt16Rms(frame);
        if (rms >= this.vadGate.wakeThreshold) {
          this.activeMs += this.frameDurationMs;
        }
        this.elapsedMs += this.frameDurationMs;
        if (this.activeMs >= this.holdMs || this.elapsedMs >= this.maxWaitMs) {
          const normalizedChunks = this.verifyFrames.map(pcmChunkToFloat32);
          const verifyFrameCount = normalizedChunks.length;
          const res = this._verifyFn(normalizedChunks, this.voiceLockGate.voiceProfile, {
            strictness: this.voiceLockGate.strictness,
          });
          if (res?.accepted && !manualStop) {
            const bufferedFrames = this.bufferFrames.slice(-this.maxQueueFrames);
            this.reset();
            this.voiceLockGate.reset();
            this.voiceLockGate.utteranceVerified = true;
            return { action: "wake", bufferedFrames, result: res, verifyFrameCount, onsetStarted: false, energy: 0 };
          }
          this.reset();
          this.vadGate.resetWakeState();
          this.vadGate.inSpeech = false;
          return { action: "reject", bufferedFrames: [], result: res, verifyFrameCount, onsetStarted: false, energy: 0 };
        }
        return { action: "hold", bufferedFrames: [], result: null, verifyFrameCount: 0, onsetStarted: false, energy: 0 };
      }

      const wakeEvt = this.vadGate.processWakeFrame(frame);
      if (wakeEvt.wakeTriggered && !manualStop) {
        const onsetCount = Math.max(1, this.vadGate.wakeConsecutiveFrames || 3);
        this.verifying = true;
        this.bufferFrames = wakeEvt.frames.slice(-this.maxQueueFrames);
        // Verify only speech onset onward (keeps pre-roll out of FFT/MFCC while flushing full pre-roll on wake).
        this.verifyFrames = wakeEvt.frames.slice(-onsetCount);
        this.activeMs = this.frameDurationMs * onsetCount;
        this.elapsedMs = this.frameDurationMs * onsetCount;
        return { action: "hold", bufferedFrames: [], result: null, verifyFrameCount: 0, onsetStarted: true, energy: wakeEvt.energy };
      }
      return { action: "idle", bufferedFrames: [], result: null, verifyFrameCount: 0, onsetStarted: false, energy: wakeEvt.energy };
    }

    const wakeEvt = this.vadGate.processWakeFrame(frame);
    if (wakeEvt.wakeTriggered && !manualStop) {
      const bufferedFrames = wakeEvt.frames.slice(-this.maxQueueFrames);
      return { action: "wake", bufferedFrames, result: null, verifyFrameCount: bufferedFrames.length, onsetStarted: true, energy: wakeEvt.energy };
    }
    return { action: "idle", bufferedFrames: [], result: null, verifyFrameCount: 0, onsetStarted: false, energy: wakeEvt.energy };
  }
}
