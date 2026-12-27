/**
 * SkyDiveLite Serverless — Pure-JS VAD Gate & Echo-Proof Playback Suppression
 * 1-to-1 JS port of backend/voice/vad_gate.py with speaker-to-mic echo gating.
 */

import { normalizeMicSensitivity } from "../core/config.js";
import { verifyUtterance } from "./speaker_verifier.js";

export const SENSITIVITY_GAINS = Object.freeze({
  standard: 1.0,
  high: 1.8,
  max: 2.6,
});

export const OPEN_VAD_WAKE_FLOORS = Object.freeze({
  standard: 0.003,
  high: 0.002,
  max: 0.0014,
});

export function getSensitivityGain(micSensitivity = "standard") {
  const key = normalizeMicSensitivity(micSensitivity);
  return SENSITIVITY_GAINS[key] ?? 1.0;
}

/**
 * Soft-clipped digital voice boost for outgoing Gemini Live PCM audio.
 * Returns the original Int16Array untouched when gain <= 1.0 (zero extra work).
 * Raw unboosted PCM should continue feeding VadGate and WakeStandbyGate.
 */
export function applySensitivityGainToInt16(int16Frame, gain = 1.0) {
  const g = Number(gain);
  if (!Number.isFinite(g) || g <= 1.0) {
    return int16Frame;
  }
  const src =
    int16Frame instanceof Int16Array
      ? int16Frame
      : new Int16Array(
          int16Frame.buffer || int16Frame,
          int16Frame.byteOffset || 0,
          Math.floor((int16Frame.byteLength || 0) / 2)
        );
  const out = new Int16Array(src.length);
  for (let i = 0; i < src.length; i += 1) {
    const scaled = Math.tanh((src[i] / 32768) * g) * 32767;
    out[i] = Math.max(-32767, Math.min(32767, Math.round(scaled)));
  }
  return out;
}

export const SAMPLE_RATE = 16000;
export const FRAME_SAMPLES = 512; // 32 ms @ 16 kHz
export const FRAME_DURATION_MS = (FRAME_SAMPLES / SAMPLE_RATE) * 1000; // 32 ms
export const DEFAULT_VERIFY_HOLD_MS = 550;
export const DEFAULT_VERIFY_MAX_WAIT_MS = 1800;
export const DEFAULT_WAKE_VERIFY_HOLD_MS = 320;
export const DEFAULT_WAKE_VERIFY_MAX_WAIT_MS = 950;
export const DEFAULT_WAKE_RECHECK_INTERVAL_FRAMES = 2; // ~64 ms incremental re-check
export const DEFAULT_WAKE_TRAILING_SILENCE_FRAMES = 10; // ~320 ms trailing silence before audioStreamEnd
export const DEFAULT_BARGE_IN_VERIFY_HOLD_MS = 320;
export const PRE_ROLL_FRAMES = 16; // 16 * 32 ms = 512 ms
export const DEFAULT_PLAYBACK_TAIL_MS = 120;
export const DEFAULT_RMS_THRESHOLD = 0.015;
export const DEFAULT_HANGOVER_MS = 380;
export const DEFAULT_WAKE_CONSECUTIVE_FRAMES = 3; // ~96 ms sustained speech for fast wake onset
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
    this._wakeRecentHits = [];
    this._bargeInBuffer = [];
    this._bargeInConsecutiveCount = 0;
    this.inSpeech = false;
    this.lastSpeechAt = this._timeFn();

    // Echo-safety gates
    this.isModelSpeaking = false;
    this.micResumeAt = 0;
    this.pendingToolCalls = 0;

    // Sensitivity preset & adaptive ambient noise-floor state
    this.micSensitivity = "standard";
    this._voiceProfile = null;
    this._voiceLockActive = true;
    this.liveNoiseFloor = null;
    this._baseNoiseFloor = null;
    this.browserAudioPlaying = false;
  }

  setBrowserAudioPlaying(playing) {
    this.browserAudioPlaying = Boolean(playing);
  }

  isPlaybackActive() {
    if (this.browserAudioPlaying) return true;
    const base = this._baseNoiseFloor || 0.0007;
    if (this.liveNoiseFloor !== null && this.liveNoiseFloor > Math.max(base * 2.8, 0.0025)) {
      return true;
    }
    return false;
  }

  setAllowInterruption(enabled) {
    this.allowInterruption = Boolean(enabled);
    this._bargeInBuffer = [];
    this._bargeInConsecutiveCount = 0;
  }

  setSensitivity(micSensitivity) {
    this.micSensitivity = normalizeMicSensitivity(micSensitivity);
    this._recomputeThresholds();
  }

  /**
   * Adapt BOTH speech (LISTENING) and wake (SLEEPING) thresholds to the calibrated
   * (or live EMA-tracked) room noise floor and active micSensitivity preset.
   * Restores base thresholds when no valid voiceProfile is present.
   */
  applyVoiceProfile(voiceProfile, { voiceLockActive = true, micSensitivity = undefined } = {}) {
    this._voiceProfile = voiceProfile && typeof voiceProfile === "object" ? voiceProfile : null;
    this._voiceLockActive = Boolean(voiceLockActive);
    if (micSensitivity !== undefined) {
      this.micSensitivity = normalizeMicSensitivity(micSensitivity);
    }
    const rawFloor = Number(this._voiceProfile?.noiseFloorRms);
    if (Number.isFinite(rawFloor) && rawFloor > 0) {
      this._baseNoiseFloor = Math.max(0.0001, rawFloor);
      this.liveNoiseFloor = this._baseNoiseFloor;
    } else {
      this._baseNoiseFloor = null;
      this.liveNoiseFloor = null;
    }
    this._recomputeThresholds();
  }

  _recomputeThresholds() {
    const voiceProfile = this._voiceProfile;
    const rec = Number(voiceProfile?.recommendedRmsThreshold);
    const hasRec = Number.isFinite(rec) && rec > 0;
    const rawFloor = Number(this.liveNoiseFloor ?? voiceProfile?.noiseFloorRms);
    const hasNoiseFloor = Number.isFinite(rawFloor) && rawFloor > 0;

    if (hasRec || hasNoiseFloor) {
      const effectiveRec = hasRec ? rec : 0.004;
      const noiseFloor = Math.max(0.0001, hasNoiseFloor ? rawFloor : 0.0007);
      const sens = normalizeMicSensitivity(this.micSensitivity);
      const openFloor = OPEN_VAD_WAKE_FLOORS[sens] ?? OPEN_VAD_WAKE_FLOORS.standard;

      let calibrated;
      let wakeLocked;
      if (sens === "max") {
        calibrated =
          !hasNoiseFloor && hasRec && effectiveRec > this.baseThreshold
            ? effectiveRec
            : Math.max(noiseFloor * 1.7, Math.min(effectiveRec * 0.4, 0.0014), 0.00045);
        wakeLocked =
          !hasNoiseFloor && hasRec && effectiveRec > this.baseWakeThreshold
            ? effectiveRec
            : Math.max(noiseFloor * 1.8, Math.min(effectiveRec * 0.45, 0.0016), 0.00045);
      } else if (sens === "high") {
        calibrated =
          !hasNoiseFloor && hasRec && effectiveRec > this.baseThreshold
            ? effectiveRec
            : Math.max(noiseFloor * 2.2, Math.min(effectiveRec * 0.55, 0.002), 0.00065);
        wakeLocked =
          !hasNoiseFloor && hasRec && effectiveRec > this.baseWakeThreshold
            ? effectiveRec
            : Math.max(noiseFloor * 2.4, Math.min(effectiveRec * 0.62, 0.0022), 0.0007);
      } else {
        calibrated =
          !hasNoiseFloor && hasRec && effectiveRec > this.baseThreshold
            ? effectiveRec
            : Math.max(noiseFloor * 3.0, Math.min(effectiveRec * 0.75, 0.003), 0.001);
        wakeLocked =
          !hasNoiseFloor && hasRec && effectiveRec > this.baseWakeThreshold
            ? effectiveRec
            : Math.max(noiseFloor * 3.5, Math.min(effectiveRec * 0.85, 0.0032), 0.0012);
      }
      this.threshold = calibrated;
      this.wakeThreshold = this._voiceLockActive ? wakeLocked : Math.max(wakeLocked, openFloor);
    } else {
      this.threshold = this.baseThreshold;
      this.wakeThreshold = this.baseWakeThreshold;
    }
  }

  /**
   * Slowly adapt liveNoiseFloor on clearly quiet non-onset frames in SLEEPING
   * so switching mics or laptop fan spin-up/down self-adjusts in ~1-2 s.
   */
  updateLiveNoiseFloor(rms, { alpha = 0.05 } = {}) {
    if (!this._baseNoiseFloor || !Number.isFinite(rms) || rms < 0) return false;
    if (this.inSpeech || rms >= this.wakeThreshold * 0.85) return false;
    const minFloor = Math.max(0.0001, this._baseNoiseFloor * 0.5);
    const maxFloor = Math.max(this._baseNoiseFloor * 4.0, 0.004);
    const prev = this.liveNoiseFloor ?? this._baseNoiseFloor;
    const next = prev * (1 - alpha) + rms * alpha;
    this.liveNoiseFloor = Math.min(maxFloor, Math.max(minFloor, next));
    this._recomputeThresholds();
    return true;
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
    this._wakeRecentHits = [];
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
  processWakeFrame(pcmInt16, now = null, { minThreshold = null, allowSoftOnset = false } = {}) {
    const current = now !== null ? now : this._timeFn();
    if (this.isMicGated(current)) {
      this._wakeConsecutiveCount = 0;
      this._wakeOnsetBuffer = [];
      this._wakeRecentHits = [];
      return { wakeTriggered: false, energy: 0, frames: [] };
    }

    const baseEffectiveThreshold =
      minThreshold !== null && Number.isFinite(Number(minThreshold))
        ? Math.max(this.wakeThreshold, Number(minThreshold))
        : this.wakeThreshold;
    const playbackActive = this.isPlaybackActive();
    const effectiveThreshold = playbackActive
      ? Math.max(baseEffectiveThreshold, (this.liveNoiseFloor || 0) * 1.65)
      : baseEffectiveThreshold;
    const energy = this._scoreFrame(pcmInt16);
    const detected = energy >= effectiveThreshold;
    const strongDetected = energy >= effectiveThreshold * 1.5;

    this._wakeRecentHits.push(detected ? 1 : 0);
    if (this._wakeRecentHits.length > 4) {
      this._wakeRecentHits.shift();
    }
    const recentHitCount = this._wakeRecentHits.reduce((acc, v) => acc + v, 0);

    if (detected) {
      this._wakeConsecutiveCount += 1;
      this._wakeOnsetBuffer.push(pcmInt16);
      const consecutiveTrigger = this._wakeConsecutiveCount >= this.wakeConsecutiveFrames;
      const maxSensitivityOnset =
        allowSoftOnset &&
        this.micSensitivity === "max" &&
        (this._wakeConsecutiveCount >= 2 || recentHitCount >= 2);
      const softOnsetTrigger =
        allowSoftOnset &&
        (maxSensitivityOnset ||
          (strongDetected && this._wakeConsecutiveCount >= 2) ||
          recentHitCount >= Math.min(3, this.wakeConsecutiveFrames));
      if (consecutiveTrigger || softOnsetTrigger) {
        const frames = [...this._preRoll, ...this._wakeOnsetBuffer];
        this._preRoll = [];
        this._wakeOnsetBuffer = [];
        this._wakeConsecutiveCount = 0;
        this._wakeRecentHits = [];
        this.inSpeech = true;
        this.lastSpeechAt = current;
        return { wakeTriggered: true, energy, frames };
      }
      return { wakeTriggered: false, energy, frames: [] };
    }

    // Allow a single brief 32 ms dip inside a 4-frame onset window when Voice Lock guards verification.
    if (allowSoftOnset && this._wakeOnsetBuffer.length > 0 && recentHitCount > 0 && this._wakeOnsetBuffer.length < 4) {
      this._wakeConsecutiveCount = 0;
      this._wakeOnsetBuffer.push(pcmInt16);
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
    // Track ambient room floor only on clearly quiet non-onset frames.
    this.updateLiveNoiseFloor(energy);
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

export function prepareWakeFlushFrames(
  frames,
  threshold = DEFAULT_RMS_THRESHOLD,
  {
    maxTrailingSilenceFrames = 8,
    inspectTailFrames = DEFAULT_WAKE_TRAILING_SILENCE_FRAMES,
  } = {}
) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { frames: [], shouldSendStreamEnd: false, trimmedCount: 0 };
  }
  const reqQuietFrames = Math.max(1, inspectTailFrames);
  let trailingQuietCount = 0;
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    if (computeInt16Rms(frames[i]) >= threshold) {
      break;
    }
    trailingQuietCount += 1;
  }
  const hasCompletedSilenceTail = trailingQuietCount >= reqQuietFrames;
  let lastSpeechIdx = -1;
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    if (computeInt16Rms(frames[i]) >= threshold) {
      lastSpeechIdx = i;
      break;
    }
  }
  if (lastSpeechIdx === -1) {
    const keepStart = Math.max(0, frames.length - Math.max(0, maxTrailingSilenceFrames));
    return {
      frames: frames.slice(keepStart),
      shouldSendStreamEnd: hasCompletedSilenceTail,
      trimmedCount: keepStart,
    };
  }
  const keepEnd = Math.min(frames.length, lastSpeechIdx + 1 + Math.max(0, maxTrailingSilenceFrames));
  return {
    frames: frames.slice(0, keepEnd),
    shouldSendStreamEnd: hasCompletedSilenceTail,
    trimmedCount: frames.length - keepEnd,
  };
}

/**
 * Standby wake + optional Voice Lock verifier used while SLEEPING.
 * Runs first check at ~320 ms (10 frames), re-checks incrementally every ~64 ms
 * (2 frames) while speech is accumulating, caps wait at ~950 ms, and guarantees
 * noise / unrecognized voices drop locally with ZERO audio leaked.
 */
export class WakeStandbyGate {
  constructor({
    vadGate,
    voiceLockGate = null,
    holdMs = DEFAULT_WAKE_VERIFY_HOLD_MS,
    maxWaitMs = DEFAULT_WAKE_VERIFY_MAX_WAIT_MS,
    recheckIntervalFrames = DEFAULT_WAKE_RECHECK_INTERVAL_FRAMES,
    frameDurationMs = FRAME_DURATION_MS,
    maxQueueFrames = 160,
    verifyFn = verifyUtterance,
  } = {}) {
    this.vadGate = vadGate;
    this.voiceLockGate = voiceLockGate;
    this.holdMs = holdMs;
    this.maxWaitMs = maxWaitMs;
    this.recheckIntervalFrames = Math.max(1, Number(recheckIntervalFrames) || DEFAULT_WAKE_RECHECK_INTERVAL_FRAMES);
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
    this.framesSinceLastCheck = 0;
    this.hasCheckedOnce = false;
    this._warnedNoProfile = false;
  }

  process(pcmInt16, { manualStop = false } = {}) {
    const frame =
      pcmInt16 instanceof Int16Array
        ? pcmInt16
        : pcmInt16 instanceof ArrayBuffer
          ? new Int16Array(pcmInt16)
          : pcmInt16;

    // Fail-closed: if Voice Lock is explicitly ON without a trained voiceprint,
    // NEVER fall back to open VAD during SLEEPING standby.
    if (this.voiceLockGate && this.voiceLockGate.enabled && !this.voiceLockGate.voiceProfile) {
      const warnMissingProfile = !this._warnedNoProfile;
      this._warnedNoProfile = true;
      return {
        action: "drop",
        bufferedFrames: [],
        result: { accepted: false, reason: "voice_lock_no_profile", voicedFrames: 0, peakRms: 0, mfccScore: 0, f0Score: 0, score: 0, threshold: 0 },
        verifyFrameCount: 0,
        onsetStarted: false,
        energy: 0,
        lockActive: false,
        warnMissingProfile,
      };
    }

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
        this.framesSinceLastCheck += 1;

        const atFirstCheck = !this.hasCheckedOnce && this.elapsedMs >= this.holdMs;
        const atRecheck = this.hasCheckedOnce && this.framesSinceLastCheck >= this.recheckIntervalFrames;
        const atMaxWait = this.elapsedMs >= this.maxWaitMs;

        if (atFirstCheck || atRecheck || atMaxWait) {
          this.hasCheckedOnce = true;
          this.framesSinceLastCheck = 0;
          const playbackActive = this.vadGate.isPlaybackActive();
          let candidateFrames = this.verifyFrames;
          if (playbackActive && candidateFrames.length > 0) {
            const spikeThreshold = Math.max(
              this.vadGate.wakeThreshold,
              (this.vadGate.liveNoiseFloor || 0) * 1.5
            );
            const firstSpikeIdx = candidateFrames.findIndex(
              (f) => computeInt16Rms(f) >= spikeThreshold
            );
            if (firstSpikeIdx > 0) {
              candidateFrames = candidateFrames.slice(firstSpikeIdx);
            } else if (candidateFrames.length > 24) {
              candidateFrames = candidateFrames.slice(-24);
            }
          }
          const normalizedChunks = candidateFrames.map(pcmChunkToFloat32);
          const verifyFrameCount = normalizedChunks.length;
          const res = this._verifyFn(normalizedChunks, this.voiceLockGate.voiceProfile, {
            strictness: this.voiceLockGate.strictness,
            requireMinVoicedFrames: 4,
            requirePitch: true,
            micSensitivity: this.vadGate.micSensitivity,
            playbackActive,
          });
          if (res?.accepted && !manualStop) {
            const bufferedFrames = this.bufferFrames.slice(-this.maxQueueFrames);
            this.reset();
            this.voiceLockGate.reset();
            this.voiceLockGate.utteranceVerified = true;
            return { action: "wake", bufferedFrames, result: res, verifyFrameCount, onsetStarted: false, energy: res.peakRms || 0, lockActive: true };
          }
          if (atMaxWait) {
            this.reset();
            this.vadGate.resetWakeState();
            this.vadGate.inSpeech = false;
            return { action: "reject", bufferedFrames: [], result: res, verifyFrameCount, onsetStarted: false, energy: res?.peakRms || 0, lockActive: true };
          }
          return { action: "hold", bufferedFrames: [], result: null, verifyFrameCount: 0, onsetStarted: false, energy: 0, lockActive: true };
        }
        return { action: "hold", bufferedFrames: [], result: null, verifyFrameCount: 0, onsetStarted: false, energy: 0, lockActive: true };
      }

      const wakeEvt = this.vadGate.processWakeFrame(frame, null, { allowSoftOnset: true });
      if (wakeEvt.wakeTriggered && !manualStop) {
        const onsetCount = Math.max(1, this.vadGate.wakeConsecutiveFrames || DEFAULT_WAKE_CONSECUTIVE_FRAMES);
        this.verifying = true;
        this.bufferFrames = wakeEvt.frames.slice(-this.maxQueueFrames);
        // Verify only speech onset onward (keeps pre-roll out of FFT/MFCC while flushing full pre-roll on wake).
        this.verifyFrames = wakeEvt.frames.slice(-onsetCount);
        this.activeMs = this.frameDurationMs * onsetCount;
        this.elapsedMs = this.frameDurationMs * onsetCount;
        this.framesSinceLastCheck = 0;
        this.hasCheckedOnce = false;
        return { action: "hold", bufferedFrames: [], result: null, verifyFrameCount: 0, onsetStarted: true, energy: wakeEvt.energy, lockActive: true };
      }
      return { action: "idle", bufferedFrames: [], result: null, verifyFrameCount: 0, onsetStarted: false, energy: wakeEvt.energy, lockActive: true };
    }

    // Open-VAD wake (Voice Lock OFF): enforce firmer sensitivity-scaled floor so faint clicks don't trigger.
    const openFloor =
      OPEN_VAD_WAKE_FLOORS[normalizeMicSensitivity(this.vadGate.micSensitivity)] ??
      OPEN_VAD_WAKE_FLOORS.standard;
    const wakeEvt = this.vadGate.processWakeFrame(frame, null, { minThreshold: openFloor });
    if (wakeEvt.wakeTriggered && !manualStop) {
      const bufferedFrames = wakeEvt.frames.slice(-this.maxQueueFrames);
      return { action: "wake", bufferedFrames, result: null, verifyFrameCount: bufferedFrames.length, onsetStarted: true, energy: wakeEvt.energy, lockActive: false };
    }
    return { action: "idle", bufferedFrames: [], result: null, verifyFrameCount: 0, onsetStarted: false, energy: wakeEvt.energy, lockActive: false };
  }
}

export const CONTINUOUS_NOISE_SLEEP_MS = 60_000;
export const NOISE_SLEEP_DEFER_MS = 3_000;

const FILLER_TRANSCRIPT_WORDS = new Set([
  "uh", "um", "umm", "uhh", "hmm", "hm", "hmmm", "ah", "ahh", "eh", "oh",
  "okay", "ok", "k", "yes", "yeah", "yep", "no", "nope", "nah",
  "hey", "hi", "hello", "yo", "wait", "stop", "like", "well", "so",
  "erm", "er", "huh", "mhm", "mm", "the", "a", "an",
]);

export function countMeaningfulWords(text) {
  const tokens = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9'\s]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  let count = 0;
  for (const tok of tokens) {
    if (tok.length <= 1 && tok !== "i") continue;
    if (FILLER_TRANSCRIPT_WORDS.has(tok)) continue;
    count += 1;
  }
  return count;
}

export function isMeaningfulUserTranscript(text, minWords = 2) {
  return countMeaningfulWords(text) >= Math.max(1, Number(minWords) || 2);
}

/**
 * Watchdog that returns LISTENING -> SLEEPING after 60s of continuous noise
 * or inactivity without any productive command (unblocked tool call, >=2-word
 * genuine user turn, or user confirmation click).
 * Never resets on raw VAD spikes, blocked noise tool calls, or filler audio.
 */
export class ContinuousNoiseWatchdog {
  constructor({
    timeoutMs = CONTINUOUS_NOISE_SLEEP_MS,
    deferMs = NOISE_SLEEP_DEFER_MS,
    timeFn = null,
  } = {}) {
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || CONTINUOUS_NOISE_SLEEP_MS);
    this.deferMs = Math.max(250, Number(deferMs) || NOISE_SLEEP_DEFER_MS);
    this._timeFn = timeFn || (() => Date.now());
    this.reset();
  }

  start(now = null) {
    const current = now !== null ? now : this._timeFn();
    this.active = true;
    this.lastProductiveActivityAt = current;
    this.noiseActivityDetectedSinceLastProductive = false;
    this.deferredUntil = 0;
  }

  recordProductiveActivity(now = null) {
    const current = now !== null ? now : this._timeFn();
    if (!this.active) {
      this.start(current);
      return;
    }
    this.lastProductiveActivityAt = current;
    this.noiseActivityDetectedSinceLastProductive = false;
    this.deferredUntil = 0;
  }

  recordNoiseActivity() {
    if (!this.active) return false;
    this.noiseActivityDetectedSinceLastProductive = true;
    return true;
  }

  evaluate(now = null, { isBusy = false } = {}) {
    if (!this.active) {
      return { action: "inactive", remainingMs: 0, elapsedMs: 0, noiseDetected: false };
    }
    const current = now !== null ? now : this._timeFn();
    const elapsedMs = Math.max(0, current - this.lastProductiveActivityAt);
    if (this.deferredUntil > current) {
      return {
        action: "defer",
        remainingMs: this.deferredUntil - current,
        elapsedMs,
        noiseDetected: this.noiseActivityDetectedSinceLastProductive,
      };
    }
    if (elapsedMs < this.timeoutMs) {
      return {
        action: "wait",
        remainingMs: this.timeoutMs - elapsedMs,
        elapsedMs,
        noiseDetected: this.noiseActivityDetectedSinceLastProductive,
      };
    }
    if (isBusy) {
      this.deferredUntil = current + this.deferMs;
      return {
        action: "defer",
        remainingMs: this.deferMs,
        elapsedMs,
        noiseDetected: this.noiseActivityDetectedSinceLastProductive,
      };
    }
    return {
      action: "sleep",
      remainingMs: 0,
      elapsedMs,
      noiseDetected: this.noiseActivityDetectedSinceLastProductive,
    };
  }

  reset() {
    this.active = false;
    this.lastProductiveActivityAt = 0;
    this.noiseActivityDetectedSinceLastProductive = false;
    this.deferredUntil = 0;
  }
}
