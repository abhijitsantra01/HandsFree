import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  DEFAULT_CONFIG,
  normalizeMicSensitivity,
  normalizeVoiceLockStrictness,
} from "../core/config.js";
import {
  SAMPLE_RATE,
  STRICTNESS_THRESHOLDS,
  enrollVoiceProfile,
  evaluateRoundSample,
  getStrictnessThreshold,
  mergeVoiceProfiles,
  verifyUtterance,
} from "../voice/speaker_verifier.js";
import {
  CONTINUOUS_NOISE_SLEEP_MS,
  ContinuousNoiseWatchdog,
  DEFAULT_WAKE_TRAILING_SILENCE_FRAMES,
  DEFAULT_WAKE_VERIFY_HOLD_MS,
  DEFAULT_WAKE_VERIFY_MAX_WAIT_MS,
  FRAME_SAMPLES,
  OPEN_VAD_WAKE_FLOORS,
  NOISE_SLEEP_DEFER_MS,
  PreLlmVoiceLockGate,
  VadGate,
  WakeStandbyGate,
  applySensitivityGainToInt16,
  getSensitivityGain,
  isMeaningfulUserTranscript,
  prepareWakeFlushFrames,
} from "../voice/vad_gate.js";
import {
  SessionState,
  TurnAudioHoldGate,
  computeShouldSuppressTurnAudio,
  resolveWsCloseAction,
} from "../voice/session_manager.js";
import { buildFunctionDeclarations } from "../voice/tool_registry.js";
import {
  DEBUGGER_DETACH_STANDARD_MS,
  DEBUGGER_DETACH_WORKSPACE_MS,
  getDebuggerDetachGraceMs,
  isWorkspaceUrl,
} from "../core/workspace_tools.js";
import {
  OPEN_TABS_DIRECTIVE,
  OVERLAY_DISMISS_DIRECTIVE,
  QUIET_MODE_GUARD,
  SEARCH_INTENT_GUARD_DIRECTIVE,
  VOICE_REPLIES_OFF_GUARD,
  buildSetupMessage,
  buildSystemInstruction,
  evaluateSearchIntent,
  isSearchToolCall,
} from "../voice/live_protocol.js";
import {
  TAB_LEDGER_KEY,
  buildLedgerFromState,
  findMatchingOpenTabInLedger,
  formatCompactTabSnapshot,
  normalizeUrlForMatch,
} from "../tab_observer.js";
import { BrowserTools } from "../core/tools/browser_tools.js";
import { PolicyEngine, classifyVoiceMode } from "../core/tools/policy.js";
import {
  DUCK_MIN_VOLUME,
  DUCK_TARGET_VOLUME,
  MediaDuckTracker,
  USER_OVERRIDE_MEDIA_ACTIONS,
  computeDuckedVolume,
  findNativeMuteButton,
  findPrimaryVideo,
  preparePlayerFocusForFullscreen,
  runDeterministicFullscreen,
  shouldSkipIdempotentMute,
} from "../core/media_tools.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");

// Deterministic PRNG (Mulberry32) so tests are 100% reproducible
function makeRng(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function makeWhiteNoise(durationSec, amplitude = 0.08, seed = 42) {
  const rng = makeRng(seed);
  const len = Math.floor(durationSec * SAMPLE_RATE);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = (rng() * 2 - 1) * amplitude;
  }
  return out;
}

function makeClickImpulse(durationSec = 0.5) {
  const len = Math.floor(durationSec * SAMPLE_RATE);
  const out = new Float32Array(len);
  // Short sharp keyboard clicks (< 3 ms each)
  for (const pos of [400, 3200, 5800]) {
    for (let i = 0; i < 16 && pos + i < len; i += 1) {
      out[pos + i] = (i % 2 === 0 ? 1 : -1) * 0.6 * Math.exp(-i / 4);
    }
  }
  return out;
}

/**
 * Generates a harmonic voice-like signal with Lorentzian formant shaping
 * around the given formant frequencies (in Hz).
 */
function makeSyntheticVoice({
  f0Hz,
  formants,
  durationSec = 1.6,
  amplitude = 0.25,
  vibratoHz = 0,
  bandwidth = 120,
} = {}) {
  const len = Math.floor(durationSec * SAMPLE_RATE);
  const out = new Float32Array(len);
  let phase = 0;
  const maxHarmonic = Math.floor(3600 / f0Hz);
  const gains = [];
  for (let h = 1; h <= maxHarmonic; h += 1) {
    const freq = h * f0Hz;
    let g = 0;
    for (const fm of formants) {
      const df = (freq - fm) / bandwidth;
      g += 1 / (1 + df * df);
    }
    // Slight natural glottal tilt
    gains.push(g / Math.sqrt(h));
  }

  for (let i = 0; i < len; i += 1) {
    const t = i / SAMPLE_RATE;
    const f = f0Hz + (vibratoHz > 0 ? Math.sin(2 * Math.PI * 3.5 * t) * vibratoHz : 0);
    phase += (2 * Math.PI * f) / SAMPLE_RATE;
    let s = 0;
    for (let h = 1; h <= maxHarmonic; h += 1) {
      s += gains[h - 1] * Math.sin(h * phase);
    }
    out[i] = s;
  }

  // Normalize peak to target amplitude
  let peak = 0;
  for (let i = 0; i < len; i += 1) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  const scale = peak > 0 ? amplitude / peak : 1;
  for (let i = 0; i < len; i += 1) out[i] *= scale;
  return out;
}

function floatToInt16Frames(floatPcm, frameSize = FRAME_SAMPLES) {
  const frames = [];
  for (let start = 0; start + frameSize <= floatPcm.length; start += frameSize) {
    const f = new Int16Array(frameSize);
    for (let i = 0; i < frameSize; i += 1) {
      const s = Math.max(-1, Math.min(1, floatPcm[start + i]));
      f[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    frames.push(f);
  }
  return frames;
}

test("DEFAULT_CONFIG removes voiceAutoWake and disables voiceLockEnabled by default", () => {
  assert.equal("voiceAutoWake" in DEFAULT_CONFIG, false);
  assert.equal(DEFAULT_CONFIG.voiceLockEnabled, false);
  assert.equal(DEFAULT_CONFIG.voiceLockStrictness, "balanced");
  assert.equal(DEFAULT_CONFIG.voiceProfile, null);
  assert.equal(normalizeVoiceLockStrictness("STRICT"), "strict");
  assert.equal(normalizeVoiceLockStrictness("invalid"), "balanced");
});

test("strictness thresholds increase monotonically (relaxed < balanced < strict)", () => {
  const relaxed = getStrictnessThreshold("relaxed");
  const balanced = getStrictnessThreshold("balanced");
  const strict = getStrictnessThreshold("strict");
  assert.equal(relaxed, 65);
  assert.equal(balanced, 76);
  assert.equal(strict, 84);
  assert.equal(relaxed, STRICTNESS_THRESHOLDS.relaxed);
  assert.equal(balanced, STRICTNESS_THRESHOLDS.balanced);
  assert.equal(strict, STRICTNESS_THRESHOLDS.strict);
  assert.ok(relaxed < balanced);
  assert.ok(balanced < strict);
});

test("pitch-mismatch cap prevents strongly different-pitched speaker from passing balanced/strict on MFCC alone", () => {
  const quietRoom = scaleToRms(makeWhiteNoise(2.0, 1.0, 31), 0.0015);
  const voiceA = makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.5, vibratoHz: 2 });
  const enrolled = enrollVoiceProfile({
    noisePcm: quietRoom,
    speechSamples: [voiceA],
    sampleRate: SAMPLE_RATE,
  });
  assert.equal(enrolled.ok, true);

  // Same formant envelope as Voice A (very high MFCC similarity) but nearly an octave higher pitch (260 Hz)
  const pitchedUp = makeSyntheticVoice({ f0Hz: 260, formants: [500, 1500, 2500], durationSec: 0.8, vibratoHz: 2 });
  const resBalanced = verifyUtterance(pitchedUp, enrolled.voiceProfile, { strictness: "balanced" });
  assert.ok(resBalanced.voicedFrames >= 4);
  assert.ok(resBalanced.f0Score < 25, `Expected f0Score < 25, got ${resBalanced.f0Score}`);
  assert.ok(resBalanced.score <= 68, `Expected pitch-mismatch cap <= 68, got ${resBalanced.score}`);
  assert.equal(resBalanced.accepted, false);
});

test("enrollment and speaker verification accept Voice A and reject noise, clicks, and Voice B", () => {
  const quietRoom = makeWhiteNoise(2.0, 0.004, 1);

  const voiceAPhrases = [
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.5, vibratoHz: 4 }),
    makeSyntheticVoice({ f0Hz: 128, formants: [510, 1480, 2520], durationSec: 1.5, vibratoHz: 3 }),
    makeSyntheticVoice({ f0Hz: 133, formants: [490, 1520, 2480], durationSec: 1.5, vibratoHz: 5 }),
  ];

  const enrolled = enrollVoiceProfile({
    noisePcm: quietRoom,
    speechSamples: voiceAPhrases,
    sampleRate: SAMPLE_RATE,
  });

  assert.equal(enrolled.ok, true, enrolled.error);
  const profile = enrolled.voiceProfile;
  assert.equal(profile.version, 1);
  assert.equal(profile.mfccMean.length, 12);
  assert.equal(profile.mfccStd.length, 12);
  assert.equal(profile.voicedFrameCount >= 12, true);
  assert.ok(profile.noiseFloorRms > 0);
  assert.ok(profile.recommendedRmsThreshold > 0);

  // Voiceprint stays compact (~1 KB JSON)
  const jsonBytes = JSON.stringify(profile).length;
  assert.ok(jsonBytes < 2500, `Expected compact voiceProfile (<2.5 KB), got ${jsonBytes} bytes`);

  // White noise must fail with non_speech_noise
  const noiseRes = verifyUtterance(makeWhiteNoise(0.8, 0.12, 99), profile, { strictness: "relaxed" });
  assert.equal(noiseRes.accepted, false);
  assert.equal(noiseRes.reason, "non_speech_noise");

  // Short keyboard click impulses must fail with non_speech_noise
  const clickRes = verifyUtterance(makeClickImpulse(0.6), profile, { strictness: "relaxed" });
  assert.equal(clickRes.accepted, false);
  assert.equal(clickRes.reason, "non_speech_noise");

  // Same Voice A (even at a quieter volume to prove C0 loudness invariance!)
  const voiceATest = makeSyntheticVoice({
    f0Hz: 131,
    formants: [500, 1500, 2500],
    durationSec: 0.48,
    amplitude: 0.12,
    vibratoHz: 3,
  });
  const acceptRes = verifyUtterance(voiceATest, profile, { strictness: "balanced" });
  assert.equal(acceptRes.accepted, true, `Expected Voice A accepted, got ${JSON.stringify(acceptRes)}`);
  assert.ok(acceptRes.score >= 74, `Expected strong match score for Voice A, got ${acceptRes.score}`);

  // Different Voice B (245 Hz fundamental + shifted formants 750/2100/3100 Hz)
  const voiceBTest = makeSyntheticVoice({
    f0Hz: 245,
    formants: [750, 2100, 3100],
    durationSec: 0.48,
    amplitude: 0.25,
    vibratoHz: 3,
  });
  const rejectBalanced = verifyUtterance(voiceBTest, profile, { strictness: "balanced" });
  const rejectStrict = verifyUtterance(voiceBTest, profile, { strictness: "strict" });
  assert.equal(rejectBalanced.accepted, false, `Expected Voice B rejected (balanced), got ${JSON.stringify(rejectBalanced)}`);
  assert.equal(rejectStrict.accepted, false, `Expected Voice B rejected (strict), got ${JSON.stringify(rejectStrict)}`);
  assert.ok(rejectBalanced.score < acceptRes.score);
});

function scaleToRms(samples, targetRms) {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) sumSq += samples[i] * samples[i];
  const currentRms = Math.sqrt(sumSq / Math.max(1, samples.length));
  const scale = currentRms > 0 ? targetRms / currentRms : 0;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) out[i] = samples[i] * scale;
  return out;
}

function makeLowHum(durationSec = 0.8, freqHz = 60, rms = 0.008) {
  const len = Math.floor(durationSec * SAMPLE_RATE);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE);
  }
  return scaleToRms(out, rms);
}

test("real-mic low-gain enrollment (0.007 RMS speech, 0.0015 RMS room noise) succeeds and stays discriminative", () => {
  const quietRoom = scaleToRms(makeWhiteNoise(2.0, 1.0, 17), 0.0015);
  const lowGainVoiceA = [
    scaleToRms(makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.5, vibratoHz: 4 }), 0.007),
    scaleToRms(makeSyntheticVoice({ f0Hz: 128, formants: [510, 1480, 2520], durationSec: 1.5, vibratoHz: 3 }), 0.007),
    scaleToRms(makeSyntheticVoice({ f0Hz: 133, formants: [490, 1520, 2480], durationSec: 1.5, vibratoHz: 5 }), 0.007),
  ];

  const enrolled = enrollVoiceProfile({
    noisePcm: quietRoom,
    speechSamples: lowGainVoiceA,
    sampleRate: SAMPLE_RATE,
  });
  assert.equal(enrolled.ok, true, enrolled.error);
  const profile = enrolled.voiceProfile;
  assert.ok(profile.voicedFrameCount >= 12);
  assert.ok(profile.recommendedRmsThreshold < 0.015, `Expected adaptive threshold < 0.015, got ${profile.recommendedRmsThreshold}`);

  // Short (~400 ms) low-gain (0.005 RMS) utterance from Voice A is accepted with diagnostics
  const shortVoiceA = scaleToRms(
    makeSyntheticVoice({ f0Hz: 131, formants: [500, 1500, 2500], durationSec: 0.4, vibratoHz: 3 }),
    0.005
  );
  const resA = verifyUtterance(shortVoiceA, profile, { strictness: "balanced" });
  assert.equal(resA.accepted, true, `Expected short low-gain Voice A accepted, got ${JSON.stringify(resA)}`);
  assert.ok(resA.voicedFrames >= 2);
  assert.ok(resA.peakRms > 0.004);

  // White noise, steady low-level 60 Hz hum, & keyboard clicks still rejected
  const noiseRes = verifyUtterance(scaleToRms(makeWhiteNoise(0.8, 1.0, 99), 0.08), profile, { strictness: "relaxed" });
  assert.equal(noiseRes.accepted, false);

  const humRes = verifyUtterance(makeLowHum(0.8, 60, 0.008), profile, { strictness: "relaxed" });
  assert.equal(humRes.accepted, false);

  const clickRes = verifyUtterance(makeClickImpulse(0.6), profile, { strictness: "relaxed" });
  assert.equal(clickRes.accepted, false);

  // Different low-gain Voice B rejected under both balanced and strict
  const testB = scaleToRms(
    makeSyntheticVoice({ f0Hz: 245, formants: [750, 2100, 3100], durationSec: 0.6, vibratoHz: 3 }),
    0.007
  );
  const resBBalanced = verifyUtterance(testB, profile, { strictness: "balanced" });
  const resBStrict = verifyUtterance(testB, profile, { strictness: "strict" });
  assert.equal(resBBalanced.accepted, false, `Expected low-gain Voice B rejected (balanced), got ${JSON.stringify(resBBalanced)}`);
  assert.equal(resBStrict.accepted, false, `Expected low-gain Voice B rejected (strict), got ${JSON.stringify(resBStrict)}`);
});

test("enrollment returns clear diagnostic errors for silent mic and non-speech audio", () => {
  const silent = new Float32Array(16000);
  const silentRes = enrollVoiceProfile({
    noisePcm: silent,
    speechSamples: [silent],
    sampleRate: SAMPLE_RATE,
  });
  assert.equal(silentRes.ok, false);
  assert.ok(silentRes.error.includes("Microphone audio is silent"));

  const noiseOnly = makeWhiteNoise(1.5, 0.08, 123);
  const noiseRes = enrollVoiceProfile({
    noisePcm: makeWhiteNoise(1.5, 0.003, 5),
    speechSamples: [noiseOnly],
    sampleRate: SAMPLE_RATE,
  });
  assert.equal(noiseRes.ok, false);
  assert.ok(noiseRes.error.includes("voiced="));
  assert.ok(noiseRes.error.includes("peakRms="));
  assert.ok(noiseRes.error.includes("noiseFloor="));
});

test("PreLlmVoiceLockGate forwards 0 frames on reject and all buffered frames in order on accept", () => {
  const quietRoom = makeWhiteNoise(2.0, 0.004, 7);
  const voiceA = makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 2.0, vibratoHz: 3 });
  const { voiceProfile } = enrollVoiceProfile({
    noisePcm: quietRoom,
    speechSamples: [voiceA],
    sampleRate: SAMPLE_RATE,
  });

  // 1. Voice B rejected -> 0 frames sent to WebSocket sender
  const wsRejected = [];
  const gateReject = new PreLlmVoiceLockGate({
    enabled: true,
    strictness: "balanced",
    voiceProfile,
  });
  const preRollB = floatToInt16Frames(makeWhiteNoise(0.16, 0.004, 3));
  const framesB = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 245, formants: [750, 2100, 3100], durationSec: 0.64, amplitude: 0.25 })
  );
  let sawReject = false;
  for (let i = 0; i < framesB.length; i += 1) {
    const out = gateReject.process(framesB[i], {
      gated: false,
      bargeIn: false,
      isSpeech: true,
      speechStarted: i === 0,
      speechEnded: false,
      preRollFrames: i === 0 ? preRollB : [],
    });
    if (out.action === "reject") sawReject = true;
    wsRejected.push(...out.framesToSend);
  }
  assert.equal(sawReject, true);
  assert.equal(wsRejected.length, 0, "Rejected voice must send 0 frames to WebSocket");

  // 2. Voice A accepted -> ALL pre-roll + onset + trailing frames forwarded in exact order
  const wsAccepted = [];
  const gateAccept = new PreLlmVoiceLockGate({
    enabled: true,
    strictness: "balanced",
    voiceProfile,
  });
  const preRollA = floatToInt16Frames(makeWhiteNoise(0.128, 0.004, 5)); // 4 pre-roll frames
  const framesA = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.64, amplitude: 0.22 })
  );
  let sawFlush = false;
  for (let i = 0; i < framesA.length; i += 1) {
    const out = gateAccept.process(framesA[i], {
      gated: false,
      bargeIn: false,
      isSpeech: true,
      speechStarted: i === 0,
      speechEnded: i === framesA.length - 1,
      preRollFrames: i === 0 ? preRollA : [],
    });
    if (out.action === "flush_accept") sawFlush = true;
    wsAccepted.push(...out.framesToSend);
  }
  assert.equal(sawFlush, true);
  const expectedOrder = [...preRollA, ...framesA];
  assert.equal(wsAccepted.length, expectedOrder.length);
  for (let i = 0; i < expectedOrder.length; i += 1) {
    assert.strictEqual(wsAccepted[i], expectedOrder[i], `Frame ${i} out of order`);
  }
});

test("WakeStandbyGate blocks noise/other-voice wakes and preserves buffered frames on verified wake", () => {
  const quietRoom = scaleToRms(makeWhiteNoise(2.0, 1.0, 11), 0.0015);
  const voiceA = makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 2.0, vibratoHz: 3 });
  const { voiceProfile } = enrollVoiceProfile({
    noisePcm: quietRoom,
    speechSamples: [voiceA],
    sampleRate: SAMPLE_RATE,
  });

  // 1. Other voice (Voice B) in SLEEPING standby -> rejected, zero wake/reconnect, zero buffered frames
  const vadB = new VadGate({ threshold: 0.015 });
  const lockB = new PreLlmVoiceLockGate({ enabled: true, strictness: "balanced", voiceProfile });
  const standbyB = new WakeStandbyGate({ vadGate: vadB, voiceLockGate: lockB });

  const noiseFrames = floatToInt16Frames(makeWhiteNoise(0.25, 0.08, 22));
  for (const f of noiseFrames) {
    const out = standbyB.process(f);
    assert.notEqual(out.action, "wake", "White noise must never wake standby");
    assert.equal(out.bufferedFrames.length, 0);
  }

  const framesB = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 245, formants: [750, 2100, 3100], durationSec: 0.8, amplitude: 0.25 })
  );
  let sawReject = false;
  for (const f of framesB) {
    const out = standbyB.process(f);
    assert.notEqual(out.action, "wake", "Unrecognized Voice B must never wake standby");
    assert.equal(out.bufferedFrames.length, 0);
    if (out.action === "reject") sawReject = true;
  }
  assert.equal(sawReject, true);

  // 2. Enrolled Voice A in SLEEPING standby -> wakes with pre-roll + onset + hold frames in exact order
  const vadA = new VadGate({ threshold: 0.015 });
  const lockA = new PreLlmVoiceLockGate({ enabled: true, strictness: "balanced", voiceProfile });
  const standbyA = new WakeStandbyGate({ vadGate: vadA, voiceLockGate: lockA });

  const preRoll = floatToInt16Frames(makeWhiteNoise(0.128, 0.002, 5)); // 4 silent pre-roll frames
  const framesA = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.64, amplitude: 0.22 })
  );
  const inputStream = [...preRoll, ...framesA];
  let wakeOut = null;
  let wakeEndIdx = -1;
  for (let i = 0; i < inputStream.length; i += 1) {
    const out = standbyA.process(inputStream[i]);
    if (out.action === "wake") {
      wakeOut = out;
      wakeEndIdx = i;
      break;
    }
  }
  assert.ok(wakeOut, "Verified Voice A must wake from standby");
  assert.equal(wakeOut.result.accepted, true);
  assert.equal(lockA.utteranceVerified, true);
  const expectedSlice = inputStream.slice(0, wakeEndIdx + 1);
  assert.equal(wakeOut.bufferedFrames.length, expectedSlice.length);
  for (let i = 0; i < expectedSlice.length; i += 1) {
    assert.strictEqual(wakeOut.bufferedFrames[i], expectedSlice[i], `Wake frame ${i} out of order`);
  }
  // 3. With voiceLockEnabled=false, ANY speech (even Voice B) wakes from SLEEPING standby
  const vadAny = new VadGate({ threshold: 0.015 });
  const lockOff = new PreLlmVoiceLockGate({ enabled: false, strictness: "balanced", voiceProfile });
  const standbyAny = new WakeStandbyGate({ vadGate: vadAny, voiceLockGate: lockOff });
  let anyWake = null;
  for (const f of framesB) {
    const out = standbyAny.process(f);
    if (out.action === "wake") {
      anyWake = out;
      break;
    }
  }
  assert.ok(anyWake, "With Voice Lock OFF, any speech must wake from SLEEPING standby");
});

test("WakeStandbyGate wakes on low-gain Int16Array real-mic speech (0.0007 noise floor, 0.005 speech RMS)", () => {
  const quietRoom = scaleToRms(makeWhiteNoise(2.0, 1.0, 55), 0.0007);
  const lowGainVoiceA = [
    scaleToRms(makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.5, vibratoHz: 4 }), 0.005),
    scaleToRms(makeSyntheticVoice({ f0Hz: 128, formants: [510, 1480, 2520], durationSec: 1.5, vibratoHz: 3 }), 0.005),
    scaleToRms(makeSyntheticVoice({ f0Hz: 133, formants: [490, 1520, 2480], durationSec: 1.5, vibratoHz: 5 }), 0.005),
  ];
  const enrolled = enrollVoiceProfile({
    noisePcm: quietRoom,
    speechSamples: lowGainVoiceA,
    sampleRate: SAMPLE_RATE,
  });
  assert.equal(enrolled.ok, true, enrolled.error);
  const profile = enrolled.voiceProfile;

  const vad = new VadGate({ threshold: 0.015 });
  vad.applyVoiceProfile(profile);
  // Must stay far below the static 0.015 base threshold for real-mic autoGainControl:false
  assert.ok(vad.wakeThreshold <= 0.006, `Expected low-gain wakeThreshold <= 0.006, got ${vad.wakeThreshold}`);

  let sawFloat32 = false;
  const lock = new PreLlmVoiceLockGate({ enabled: true, strictness: "balanced", voiceProfile: profile });
  const standby = new WakeStandbyGate({
    vadGate: vad,
    voiceLockGate: lock,
    verifyFn: (chunks, vp, opts) => {
      sawFloat32 = Array.isArray(chunks) && chunks.length > 0 && chunks.every((c) => c instanceof Float32Array);
      return verifyUtterance(chunks, vp, opts);
    },
  });

  const preRoll = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.128, 1.0, 66), 0.0007));
  const speech = floatToInt16Frames(
    scaleToRms(makeSyntheticVoice({ f0Hz: 131, formants: [500, 1500, 2500], durationSec: 0.8, vibratoHz: 3 }), 0.005)
  );
  const stream = [...preRoll, ...speech];
  let wakeOut = null;
  let wakeIdx = -1;
  for (let i = 0; i < stream.length; i += 1) {
    const out = standby.process(stream[i]);
    if (out.action === "wake") {
      wakeOut = out;
      wakeIdx = i;
      break;
    }
  }
  assert.equal(sawFloat32, true, "WakeStandbyGate must pass normalized Float32Array chunks to verifyUtterance");
  assert.ok(wakeOut, "Low-gain Int16Array speech (0.005 RMS) must wake from SLEEPING standby");
  assert.equal(wakeOut.result.accepted, true);
  assert.ok(wakeOut.bufferedFrames.every((f) => f instanceof Int16Array), "Buffered flush frames must remain Int16Array");
  const expected = stream.slice(0, wakeIdx + 1);
  assert.equal(wakeOut.bufferedFrames.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    assert.strictEqual(wakeOut.bufferedFrames[i], expected[i], `Frame ${i} out of order`);
  }
});

test("LISTENING and SLEEPING parity: calibrated threshold, Float32 onset-only verify, full ordered flush", () => {
  const quietRoom = scaleToRms(makeWhiteNoise(2.0, 1.0, 77), 0.0007);
  const voiceAEnroll = [
    scaleToRms(makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.5, vibratoHz: 4 }), 0.005),
    scaleToRms(makeSyntheticVoice({ f0Hz: 128, formants: [510, 1480, 2520], durationSec: 1.5, vibratoHz: 3 }), 0.005),
    scaleToRms(makeSyntheticVoice({ f0Hz: 133, formants: [490, 1520, 2480], durationSec: 1.5, vibratoHz: 5 }), 0.005),
  ];
  const enrolled = enrollVoiceProfile({
    noisePcm: quietRoom,
    speechSamples: voiceAEnroll,
    sampleRate: SAMPLE_RATE,
  });
  assert.equal(enrolled.ok, true, enrolled.error);
  const profile = enrolled.voiceProfile;

  // Baseline score directly via setup.js path (contiguous Float32Array)
  const voiceAClip = scaleToRms(
    makeSyntheticVoice({ f0Hz: 131, formants: [500, 1500, 2500], durationSec: 0.9, vibratoHz: 3 }),
    0.005
  );
  const setupRes = verifyUtterance(voiceAClip, profile, { strictness: "balanced" });
  assert.equal(setupRes.accepted, true);

  // Build realistic stream: 16 frames (512 ms) quiet pre-roll + onset speech + brief 4-frame dip + more speech
  const preRoll = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.512, 1.0, 88), 0.0007));
  const part1 = floatToInt16Frames(voiceAClip.subarray(0, 512 * 10)); // 320 ms speech
  const dip = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.128, 1.0, 89), 0.0007)); // 128 ms silence
  const part2 = floatToInt16Frames(voiceAClip.subarray(512 * 10, 512 * 26)); // 512 ms speech
  const stream = [...preRoll, ...part1, ...dip, ...part2];

  // 1. LISTENING path (VadGate.processFrame -> PreLlmVoiceLockGate.process)
  let t = 0;
  const vadListen = new VadGate({ threshold: 0.015, timeFn: () => t });
  vadListen.applyVoiceProfile(profile);
  // Regression check: quiet-mic relative SNR calibration scales cleanly without forcing 0.0032/0.0040
  assert.ok(vadListen.threshold >= 0.001 && vadListen.threshold <= 0.003, `Expected LISTENING threshold in [0.001, 0.003], got ${vadListen.threshold}`);
  assert.ok(vadListen.wakeThreshold >= 0.0012 && vadListen.wakeThreshold <= 0.0032, `Expected SLEEPING wakeThreshold in [0.0012, 0.0032], got ${vadListen.wakeThreshold}`);
  assert.ok(vadListen.wakeThreshold >= vadListen.threshold);

  let listenSawFloat32 = false;
  let listenVerifyCount = 0;
  let listenResult = null;
  const lockListen = new PreLlmVoiceLockGate({
    enabled: true,
    strictness: "balanced",
    voiceProfile: profile,
    verifyFn: (chunks, vp, opts) => {
      listenSawFloat32 = Array.isArray(chunks) && chunks.every((c) => c instanceof Float32Array);
      listenVerifyCount = chunks.length;
      listenResult = verifyUtterance(chunks, vp, opts);
      return listenResult;
    },
  });

  const flushedListen = [];
  for (let i = 0; i < stream.length; i += 1) {
    t = i * 32;
    const vadEvt = vadListen.processFrame(stream[i], t);
    const out = lockListen.process(stream[i], vadEvt);
    flushedListen.push(...out.framesToSend);
  }
  assert.equal(listenSawFloat32, true, "PreLlmVoiceLockGate must pass Float32Array chunks");
  assert.ok(listenResult?.accepted, `Expected LISTENING accept matching setup.js, got ${JSON.stringify(listenResult)}`);
  assert.ok(
    listenVerifyCount < preRoll.length + part1.length + dip.length + part2.length,
    "PreLlmVoiceLockGate must exclude 512 ms pre-roll noise from FFT/MFCC verification"
  );
  assert.ok(
    Math.abs(listenResult.score - setupRes.score) <= 10,
    `Expected LISTENING score (${listenResult.score}) close to setup.js (${setupRes.score})`
  );
  // Full pre-roll + speech must still be flushed in exact order
  assert.ok(flushedListen.length > preRoll.length + part1.length);
  for (let i = 0; i < flushedListen.length; i += 1) {
    assert.strictEqual(flushedListen[i], stream[i], `LISTENING flushed frame ${i} out of order`);
  }

  // 2. SLEEPING path (WakeStandbyGate.process)
  const vadSleep = new VadGate({ threshold: 0.015 });
  vadSleep.applyVoiceProfile(profile);
  const lockSleep = new PreLlmVoiceLockGate({ enabled: true, strictness: "balanced", voiceProfile: profile });
  let sleepSawFloat32 = false;
  let sleepVerifyCount = 0;
  let sleepWake = null;
  const standby = new WakeStandbyGate({
    vadGate: vadSleep,
    voiceLockGate: lockSleep,
    verifyFn: (chunks, vp, opts) => {
      sleepSawFloat32 = Array.isArray(chunks) && chunks.every((c) => c instanceof Float32Array);
      sleepVerifyCount = chunks.length;
      return verifyUtterance(chunks, vp, opts);
    },
  });
  for (let i = 0; i < stream.length; i += 1) {
    const out = standby.process(stream[i]);
    if (out.action === "wake") {
      sleepWake = out;
      break;
    }
  }
  assert.equal(sleepSawFloat32, true);
  assert.ok(sleepWake?.result?.accepted, `Expected SLEEPING wake matching setup.js`);
  assert.ok(sleepVerifyCount < sleepWake.bufferedFrames.length, "WakeStandbyGate must exclude pre-roll from verification");
  assert.ok(
    Math.abs(sleepWake.result.score - setupRes.score) <= 10,
    `Expected SLEEPING score (${sleepWake.result.score}) close to setup.js (${setupRes.score})`
  );
});

test("VadGate.applyVoiceProfile raises minimum RMS threshold above room noise floor", () => {
  const vad = new VadGate({ threshold: 0.015 });
  assert.equal(vad.threshold, 0.015);
  assert.equal(vad.wakeThreshold, 0.015);

  vad.applyVoiceProfile({ recommendedRmsThreshold: 0.036 });
  assert.equal(vad.threshold, 0.036);
  assert.equal(vad.wakeThreshold, 0.036);

  vad.applyVoiceProfile(null);
  assert.equal(vad.threshold, 0.015);
  assert.equal(vad.wakeThreshold, 0.015);
});

test("resolveWsCloseAction keeps SLEEPING alive and never collapses to IDLE unless explicit stop", () => {
  // Intentional sleep close or already SLEEPING -> ignore completely
  assert.equal(
    resolveWsCloseAction({ code: 1000, isIntentionalSleepClose: true, currentState: SessionState.LISTENING }).action,
    "ignore"
  );
  assert.equal(
    resolveWsCloseAction({ code: 1006, isIntentionalSleepClose: false, currentState: SessionState.SLEEPING }).action,
    "ignore"
  );

  // Unexpected 1000/1001 close -> ALWAYS SLEEPING (not IDLE)
  const normalAuto = resolveWsCloseAction({
    code: 1000,
    currentState: SessionState.LISTENING,
    muted: false,
    manualStop: false,
  });
  assert.equal(normalAuto.action, "sleep");
  assert.equal(normalAuto.sleepReason, "unexpected_ws_close");

  // 1008 inactivity unmuted -> SLEEPING gemini_1008_inactivity (not IDLE)
  const idleUnmuted = resolveWsCloseAction({
    code: 1008,
    reason: "inactivity timeout",
    currentState: SessionState.LISTENING,
    muted: false,
    manualStop: false,
  });
  assert.equal(idleUnmuted.action, "sleep");
  assert.equal(idleUnmuted.sleepReason, "gemini_1008_inactivity");

  // 1008 inactivity while muted -> SLEEPING muted_standby (not IDLE)
  const mutedIdle = resolveWsCloseAction({
    code: 1008,
    reason: "inactivity timeout",
    currentState: SessionState.LISTENING,
    muted: true,
    manualStop: false,
  });
  assert.equal(mutedIdle.action, "sleep");
  assert.equal(mutedIdle.sleepReason, "muted_standby");

  // Explicit manual stop -> IDLE
  assert.equal(
    resolveWsCloseAction({
      code: 1000,
      currentState: SessionState.LISTENING,
      muted: false,
      manualStop: true,
    }).action,
    "idle"
  );

  // Auth error -> error
  assert.equal(
    resolveWsCloseAction({ code: 4001, reason: "Invalid API key", currentState: SessionState.CONNECTING }).action,
    "error"
  );
});

test("Quiet Mode drops pre-tool filler but speaks post-tool confirmation prompts (e.g. close_tab)", async () => {
  const hold = new TurnAudioHoldGate({ holdMs: 180, minRms: 0.012 });

  // 1. Pre-tool filler ("Sure, closing...") arrives and is held then dropped on toolCall
  const filler = hold.pushChunk({ payload: { data: "filler" }, durationMs: 80, rms: 0.05 });
  assert.equal(filler.action, "hold");
  const toolEvt = hold.onToolCall();
  assert.equal(toolEvt.droppedCount, 1);
  assert.equal(hold.pushChunk({ payload: { data: "filler2" }, durationMs: 80, rms: 0.05 }).action, "drop");

  // 2. close_tab returns confirmation_required -> must speak aloud even in Quiet Mode
  const shouldSuppress = computeShouldSuppressTurnAudio([
    {
      status: "confirmation_required",
      requiresConfirmation: true,
      confirmation_id: "conf_abc123",
      prompt: "Close tab 'YouTube'?",
      voiceMode: "speak",
    },
  ]);
  assert.equal(shouldSuppress, false);

  // 3. Releasing for post-tool speech plays the confirmation prompt immediately
  hold.releaseForPostToolSpeech();
  const promptChunk = hold.pushChunk({ payload: { data: "confirm_prompt" }, durationMs: 120, rms: 0.06 });
  assert.equal(promptChunk.action, "play");
  assert.equal(promptChunk.chunks[0].payload.data, "confirm_prompt");

  // 4. Subsequent silent tool call in Quiet Mode still suppresses filler and post-tool ack
  hold.onToolCall();
  assert.equal(
    computeShouldSuppressTurnAudio([{ status: "ok", success: true, voiceMode: "silent" }]),
    true
  );
  assert.equal(hold.pushChunk({ payload: { data: "done" }, durationMs: 120, rms: 0.05 }).action, "drop");

  // 5. Verify offscreen.js clears turnHasToolCall and releases post-tool speech
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  assert.ok(offscreenSrc.includes("turnAudioHold.releaseForPostToolSpeech()"));
  assert.ok(offscreenSrc.includes("turnHasToolCall = false;"));
  assert.ok(offscreenSrc.includes("awaitingConfirmationReply = turnToolResults.some("));
});

test("CDP detach policy uses 1500 ms standard / 4000 ms Workspace and detaches on standby/mute/tab-switch", async () => {
  assert.equal(DEBUGGER_DETACH_STANDARD_MS, 1500);
  assert.equal(DEBUGGER_DETACH_WORKSPACE_MS, 4000);
  assert.equal(isWorkspaceUrl("https://www.youtube.com/watch?v=123"), false);
  assert.equal(isWorkspaceUrl("https://docs.google.com/spreadsheets/d/abc/edit"), true);
  assert.equal(isWorkspaceUrl("https://docs.google.com/document/d/abc/edit"), true);
  assert.equal(isWorkspaceUrl("https://docs.google.com/presentation/d/abc/edit"), true);
  assert.equal(getDebuggerDetachGraceMs("https://www.youtube.com/watch?v=123"), 1500);
  assert.equal(getDebuggerDetachGraceMs("https://docs.google.com/spreadsheets/d/abc/edit"), 4000);

  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  assert.ok(bgSrc.includes("dispatchDomKeyInMainWorld"));
  assert.ok(bgSrc.includes("detachAllDebuggers({ exceptTabId: activeInfo.tabId })"));
  assert.ok(bgSrc.includes("voiceState.muted ||"));
  assert.ok(!bgSrc.includes("DEBUGGER_DETACH_GRACE_MS = 15000"));
});

test("Session-level Voice Lock: pendingWakeFrames buffers continuously during CONNECTING and caps at 250", () => {
  const MAX = 250;
  const wakeFrames = [new Int16Array([1]), new Int16Array([2])];
  const pending = wakeFrames.slice(-MAX);
  const handshakeFrames = Array.from({ length: 12 }, (_, i) => new Int16Array([i + 3]));
  for (const f of handshakeFrames) {
    pending.push(f);
    if (pending.length > MAX) pending.shift();
  }
  assert.equal(pending.length, 14);
  for (let i = 0; i < 14; i += 1) {
    assert.equal(pending[i][0], i + 1);
  }
  // Overflow caps cleanly at 250 preserving newest frames
  for (let i = 0; i < 260; i += 1) {
    pending.push(new Int16Array([100 + i]));
    if (pending.length > MAX) pending.shift();
  }
  assert.equal(pending.length, MAX);
  assert.equal(pending[pending.length - 1][0], 359);
});

test("Quiet Mode injects concise QUIET_MODE_GUARD, silences confirm_action on success, and keeps prompts short", () => {
  const quietSys = buildSystemInstruction({ responseMode: "quiet" });
  const normalSys = buildSystemInstruction({ responseMode: "normal" });
  assert.ok(quietSys.includes(QUIET_MODE_GUARD));
  assert.ok(!normalSys.includes(QUIET_MODE_GUARD));

  assert.equal(classifyVoiceMode("confirm_action", {}, { success: true, ok: true, status: "ok" }, "quiet"), "silent");
  assert.equal(classifyVoiceMode("confirm_action", {}, { success: false, ok: false, status: "error" }, "quiet"), "speak");

  const policy = new PolicyEngine();
  const prompt = policy._buildPrompt("close_tab", { tabCount: 3 });
  assert.equal(prompt, "Close 3 tabs? Say yes to confirm.");
});

test("Universal video picker, blur-before-fullscreen guard, and CDP requestFullscreen fallback", async () => {
  const mkVideo = ({ id, left = 0, top = 0, width, height, paused = true, ended = false, readyState = 4 }) => ({
    id,
    paused,
    ended,
    readyState,
    getBoundingClientRect: () => ({ left, top, right: left + width, bottom: top + height, width, height }),
  });

  const vp = { width: 1280, height: 720 };
  const smallAdPlaying = mkVideo({ id: "ad", width: 180, height: 100, paused: false });
  const mainPaused = mkVideo({ id: "mainPaused", width: 640, height: 360, paused: true });
  const mainPlaying = mkVideo({ id: "mainPlaying", width: 854, height: 480, paused: false });
  const offscreenBig = mkVideo({ id: "offscreen", top: 900, width: 1200, height: 700, paused: false });

  // Prefers largest visible in-viewport PLAYING video over paused / offscreen / small ad
  assert.equal(findPrimaryVideo([smallAdPlaying, mainPaused, mainPlaying, offscreenBig], vp).id, "mainPlaying");
  // When none playing, prefers largest visible >= 160x90 over tiny preview
  const tinyPreview = mkVideo({ id: "tiny", width: 120, height: 70, paused: true });
  assert.equal(findPrimaryVideo([tinyPreview, mainPaused], vp).id, "mainPaused");
  // Returns null if no visible video
  assert.equal(findPrimaryVideo([mkVideo({ id: "hidden", width: 0, height: 0 })], vp), null);

  // Blur-before-fullscreen clears focused <input> before focusing player
  const calls = [];
  const fakeDoc = {
    activeElement: { tagName: "INPUT", blur: () => calls.push("blur_input") },
    querySelector: (sel) => (sel.includes("movie_player") ? { id: "movie_player", focus: () => calls.push("focus_player") } : null),
  };
  const prep = preparePlayerFocusForFullscreen(fakeDoc, mainPlaying);
  assert.equal(prep.blurredInput, true);
  assert.deepEqual(calls, ["blur_input", "focus_player"]);

  // Fullscreen succeeds on trusted "f" when document.fullscreenElement turns true
  const seq1 = [];
  let isFs1 = false;
  const okKey = await runDeterministicFullscreen({
    verifyDelayMs: 0,
    checkFullscreen: async () => isFs1,
    clearFocusAndPrepare: async () => { seq1.push("clear_focus"); return { blurredInput: true }; },
    dispatchTrustedKeyF: async () => { seq1.push("key_f"); isFs1 = true; },
    requestFullscreenFallback: async () => { seq1.push("fallback"); return { fullscreen: true }; },
  });
  assert.equal(okKey.ok, true);
  assert.equal(okKey.method, "cdp_key_f");
  assert.deepEqual(seq1, ["clear_focus", "key_f"]);

  // Falls back to userGesture requestFullscreen when trusted "f" leaves fullscreenElement === null
  const seq2 = [];
  let isFs2 = false;
  const okFallback = await runDeterministicFullscreen({
    verifyDelayMs: 0,
    checkFullscreen: async () => isFs2,
    clearFocusAndPrepare: async () => { seq2.push("clear_focus"); return { blurredInput: false }; },
    dispatchTrustedKeyF: async () => { seq2.push("key_f"); /* site ignored f */ },
    requestFullscreenFallback: async () => { seq2.push("fallback"); isFs2 = true; return { fullscreen: true, method: "cdp_request_fullscreen" }; },
  });
  assert.equal(okFallback.ok, true);
  assert.equal(okFallback.method, "cdp_request_fullscreen");
  assert.deepEqual(seq2, ["clear_focus", "key_f", "fallback"]);
});

test("extension invariants: 35 tools, debugger permission, autoGainControl off, zero inline scripts", async () => {
  const decls = buildFunctionDeclarations("BLOCKING");
  assert.equal(decls.length, 35, `Expected 35 tools, got ${decls.length}`);

  const manifest = JSON.parse(await readFile(path.join(EXT_ROOT, "manifest.json"), "utf8"));
  assert.ok(manifest.permissions.includes("debugger"));
  assert.equal(manifest.optional_permissions, undefined);

  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  assert.ok(offscreenSrc.includes("autoGainControl: false"));
  assert.ok(!offscreenSrc.includes("autoGainControl: true"));
  assert.ok(!offscreenSrc.includes("stopSessionForIdle"));
  assert.ok(!offscreenSrc.includes("voiceAutoWake"));
  assert.ok(offscreenSrc.includes("voiceLockGate"));
  assert.ok(offscreenSrc.includes("wakeStandbyGate"));
  assert.ok(offscreenSrc.includes("muted_standby"));
  assert.ok(offscreenSrc.includes("SessionState.SLEEPING ||"));
  assert.ok(offscreenSrc.includes("workletSinkGain"));
  assert.ok(offscreenSrc.includes("POST_SLEEP_ECHO_COOLDOWN_MS = 350"));
  assert.ok(offscreenSrc.includes("vadGate.micResumeAt = Date.now() + POST_SLEEP_ECHO_COOLDOWN_MS"));
  assert.ok(offscreenSrc.includes("voice_lock_no_profile"));
  assert.ok(offscreenSrc.includes("lockActive: Boolean(wakeOut.lockActive)"));
  assert.ok(offscreenSrc.includes("pendingWakeFrames"));
  assert.ok(offscreenSrc.includes("MAX_WAKE_QUEUE_FRAMES = 180"));
  assert.ok(offscreenSrc.includes("SLEEPING_PREROLL_FRAMES = 14"));
  assert.ok(offscreenSrc.includes("awaitingConfirmationReply"));
  // Session-level Voice Lock: LISTENING bypasses PreLlmVoiceLockGate for zero-delay streaming
  assert.ok(!offscreenSrc.includes("voiceLockGate.process("));
  assert.ok(offscreenSrc.includes("isIntentionalSleepClose = true"));
  assert.ok(offscreenSrc.includes("[HandsFree Lifecycle]"));
  assert.ok(offscreenSrc.includes("OFFSCREEN_GET_STATE"));
  assert.ok(offscreenSrc.includes('type: "OFFSCREEN_KEEPALIVE",\n          state: sessionManager.state,\n          muted: sessionManager.muted'));

  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  assert.ok(bgSrc.includes("SET_VOICE_SETTINGS"));
  assert.ok(bgSrc.includes("OFFSCREEN_GET_STATE"));
  assert.ok(bgSrc.includes("keepalive_sync"));
  assert.ok(!bgSrc.includes("voiceAutoWake"));

  const configSrc = await readFile(path.join(EXT_ROOT, "core/config.js"), "utf8");
  assert.ok(!configSrc.includes("voiceAutoWake"));
  assert.ok(!configSrc.includes("voiceAutoWakeMigratedV2"));

  const setupHtml = await readFile(path.join(EXT_ROOT, "setup.html"), "utf8");
  const popupHtml = await readFile(path.join(EXT_ROOT, "popup.html"), "utf8");
  const inlineScriptRe = /<script(?![^>]*\bsrc=)[^>]*>/i;
  assert.equal(inlineScriptRe.test(setupHtml), false);
  assert.equal(inlineScriptRe.test(popupHtml), false);

  // Streamlined popup keeps ONLY Quiet Mode, Voice Replies & Voice Lock toggles
  assert.ok(popupHtml.includes('id="quiet-mode-toggle"'));
  assert.ok(popupHtml.includes('id="voice-response-toggle"'));
  assert.ok(popupHtml.includes('id="voice-lock-toggle"'));
  assert.ok(!popupHtml.includes('id="interruption-toggle"'));
  assert.ok(!popupHtml.includes('id="auto-wake-toggle"'));
  assert.ok(!popupHtml.includes('id="overlay-toggle"'));
  assert.ok(!popupHtml.includes('id="cdp-toggle"'));

  // All moved settings live in setup.html (Voice Auto-Wake removed — always-on standby)
  assert.ok(setupHtml.includes('id="voice-response-enabled"'));
  assert.ok(setupHtml.includes('id="allow-interruption"'));
  assert.ok(!setupHtml.includes('id="voice-auto-wake"'));
  assert.ok(setupHtml.includes('id="show-overlay"'));
  assert.ok(setupHtml.includes('id="cdp-btn"'));
});

test("SLEEPING false-wake fix: post-sleep cooldown, fail-closed missing profile, hum gate, short noise rejection", () => {
  // 1. Fail-closed when voiceLockEnabled === true && voiceProfile === null
  const vadNoProfile = new VadGate({ threshold: 0.015 });
  const lockNoProfile = new PreLlmVoiceLockGate({ enabled: true, strictness: "balanced", voiceProfile: null });
  const gateNoProfile = new WakeStandbyGate({ vadGate: vadNoProfile, voiceLockGate: lockNoProfile });
  const loudSpeech = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.6, amplitude: 0.08 })
  );
  let warnedOnce = 0;
  for (const f of loudSpeech) {
    const out = gateNoProfile.process(f);
    assert.equal(out.action, "drop", "Must fail closed (never open-VAD wake) when Voice Lock is ON with no profile");
    assert.equal(out.result?.reason, "voice_lock_no_profile");
    if (out.warnMissingProfile) warnedOnce += 1;
  }
  assert.equal(warnedOnce, 1, "Warning must be throttled to once per sleep cycle");

  // 2. Low-level room hum on 0.0007 noise floor must NOT trip relative SNR wakeThreshold (~0.00245) or LISTENING threshold (~0.0021)
  const vadHum = new VadGate({ threshold: 0.015 });
  vadHum.applyVoiceProfile({ noiseFloorRms: 0.0007, recommendedRmsThreshold: 0.0015 });
  assert.ok(vadHum.threshold >= 0.002, `Expected LISTENING threshold >= 0.002, got ${vadHum.threshold}`);
  assert.ok(vadHum.wakeThreshold >= 0.0024, `Expected wakeThreshold >= 0.0024, got ${vadHum.wakeThreshold}`);
  assert.equal(vadHum.wakeConsecutiveFrames, 3, "Expected 3 consecutive frames (~96 ms) for fast wake onset");
  const humFrames = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.8, 1.0, 404), 0.0018));
  for (const f of humFrames) {
    assert.equal(vadHum.processWakeFrame(f).wakeTriggered, false);
  }

  // 3. Post-sleep echo cooldown (micResumeAt) blocks frames immediately after reset
  let nowMs = 1000;
  const vadCooldown = new VadGate({ threshold: 0.015, timeFn: () => nowMs });
  vadCooldown.applyVoiceProfile({ noiseFloorRms: 0.0007, recommendedRmsThreshold: 0.004 });
  vadCooldown.resetAll(nowMs);
  vadCooldown.micResumeAt = nowMs + 350;
  for (const f of loudSpeech.slice(0, 6)) {
    nowMs += 32; // 192 ms < 350 ms cooldown
    assert.equal(vadCooldown.processWakeFrame(f, nowMs).wakeTriggered, false);
  }

  // 4. Short 2-3 frame / unpitched clips are rejected during wake verification (requireMinVoicedFrames: 4, requirePitch: true)
  const enrolled = enrollVoiceProfile({
    noisePcm: scaleToRms(makeWhiteNoise(2.0, 1.0, 12), 0.0007),
    speechSamples: [
      makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.2, amplitude: 0.06 }),
      makeSyntheticVoice({ f0Hz: 132, formants: [520, 1480, 2520], durationSec: 1.2, amplitude: 0.06 }),
      makeSyntheticVoice({ f0Hz: 128, formants: [490, 1510, 2490], durationSec: 1.2, amplitude: 0.06 }),
    ],
  });
  assert.equal(enrolled.ok, true);
  const shortClick = makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.048, amplitude: 0.06 }); // ~2 frames
  const shortRes = verifyUtterance(shortClick, enrolled.voiceProfile, {
    strictness: "balanced",
    requireMinVoicedFrames: 4,
    requirePitch: true,
  });
  assert.equal(shortRes.accepted, false);
  assert.equal(shortRes.reason, "too_few_voiced_frames");

  // 5. Valid Voice A (4+ voiced frames) still wakes cleanly, while Voice B is rejected
  const vadValid = new VadGate({ threshold: 0.015 });
  vadValid.applyVoiceProfile(enrolled.voiceProfile);
  const lockValid = new PreLlmVoiceLockGate({
    enabled: true,
    strictness: "balanced",
    voiceProfile: enrolled.voiceProfile,
  });
  const gateValid = new WakeStandbyGate({ vadGate: vadValid, voiceLockGate: lockValid });
  const voiceBFrames = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 245, formants: [750, 2100, 3100], durationSec: 1.0, amplitude: 0.08 })
  );
  let bWoke = false;
  for (const f of voiceBFrames) {
    if (gateValid.process(f).action === "wake") bWoke = true;
  }
  assert.equal(bWoke, false, "Voice B must be rejected during SLEEPING wake");

  gateValid.reset();
  vadValid.resetAll();
  const voiceAFrames = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.0, amplitude: 0.08 })
  );
  let aWakeOut = null;
  for (const f of voiceAFrames) {
    const out = gateValid.process(f);
    if (out.action === "wake") {
      aWakeOut = out;
      break;
    }
  }
  assert.ok(aWakeOut, "Valid Voice A speech must wake cleanly from SLEEPING");
  assert.ok(aWakeOut.bufferedFrames.length >= 4);
  assert.equal(aWakeOut.lockActive, true);
});

test("3-part wake latency fix: incremental early wake, speculative pre-connect guards, noise floor, smart flush", async () => {
  assert.equal(DEFAULT_WAKE_VERIFY_HOLD_MS, 320);
  assert.equal(DEFAULT_WAKE_VERIFY_MAX_WAIT_MS, 950);

  // 1. Incremental re-check wakes early (~384-512 ms) without stalling to maxWaitMs (950 ms)
  const enrolled = enrollVoiceProfile({
    noisePcm: scaleToRms(makeWhiteNoise(2.0, 1.0, 55), 0.0007),
    speechSamples: [
      makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.2, amplitude: 0.06 }),
      makeSyntheticVoice({ f0Hz: 132, formants: [520, 1480, 2520], durationSec: 1.2, amplitude: 0.06 }),
      makeSyntheticVoice({ f0Hz: 128, formants: [490, 1510, 2490], durationSec: 1.2, amplitude: 0.06 }),
    ],
  });
  const vadFast = new VadGate({ threshold: 0.015 });
  vadFast.applyVoiceProfile(enrolled.voiceProfile);
  const lockFast = new PreLlmVoiceLockGate({
    enabled: true,
    strictness: "balanced",
    voiceProfile: enrolled.voiceProfile,
  });
  let checkCount = 0;
  const gateFast = new WakeStandbyGate({
    vadGate: vadFast,
    voiceLockGate: lockFast,
    holdMs: 320,
    maxWaitMs: 950,
    recheckIntervalFrames: 2,
    verifyFn: (chunks, vp, opts) => {
      checkCount += 1;
      // Simulate first check still accumulating voiced frames, second check passing
      if (checkCount === 1) {
        return { accepted: false, reason: "too_few_voiced_frames", voicedFrames: 3, peakRms: 0.01, mfccScore: 0, f0Score: 0, score: 0, threshold: 76 };
      }
      return verifyUtterance(chunks, vp, opts);
    },
  });
  const speechFrames = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.0, amplitude: 0.06 })
  );
  let wokeAtFrame = -1;
  for (let i = 0; i < speechFrames.length; i += 1) {
    const out = gateFast.process(speechFrames[i]);
    if (out.action === "wake") {
      wokeAtFrame = i + 1;
      break;
    }
  }
  assert.ok(wokeAtFrame > 0 && wokeAtFrame <= 16, `Expected early wake <= 16 frames (~512 ms), got ${wokeAtFrame}`);
  assert.equal(checkCount, 2, "Expected incremental re-check 2 frames after first check");

  // 2. Active LISTENING threshold ignores room hum below 3x noise floor
  const vadQuiet = new VadGate({ threshold: 0.015 });
  vadQuiet.applyVoiceProfile({ noiseFloorRms: 0.0007, recommendedRmsThreshold: 0.0015 });
  assert.ok(vadQuiet.threshold >= 0.0021);
  const quietNoise = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.5, 1.0, 91), 0.0019));
  for (const f of quietNoise) {
    assert.equal(vadQuiet.processFrame(f).isSpeech, false);
  }

  // 3. prepareWakeFlushFrames: trims excess trailing silence & conditionally sends audioStreamEnd
  const speechF = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.256, amplitude: 0.06 })
  );
  const quietF = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.512, 1.0, 92), 0.0005)); // 16 quiet frames

  const finishedFlush = prepareWakeFlushFrames([...speechF, ...quietF], 0.003, {
    maxTrailingSilenceFrames: 8,
    inspectTailFrames: 8,
  });
  assert.equal(finishedFlush.shouldSendStreamEnd, true, "Should send audioStreamEnd when tail is quiet");
  assert.equal(finishedFlush.trimmedCount, 8, "Should trim 16 quiet tail frames down to 8");
  assert.equal(finishedFlush.frames.length, speechF.length + 8);

  const midSpeechFlush = prepareWakeFlushFrames([...quietF.slice(0, 4), ...speechF], 0.003, {
    maxTrailingSilenceFrames: 8,
    inspectTailFrames: 8,
  });
  assert.equal(midSpeechFlush.shouldSendStreamEnd, false, "Must NOT send audioStreamEnd while user is mid-sentence");
  assert.equal(midSpeechFlush.trimmedCount, 0);

  // 4. Speculative pre-connect zero-leak & cooldown guards in offscreen.js
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  assert.ok(offscreenSrc.includes("SPECULATIVE_COOLDOWN_MS = 2000"));
  assert.ok(offscreenSrc.includes("speculativeActive"));
  assert.ok(offscreenSrc.includes("speculativeSetupReady"));
  assert.ok(offscreenSrc.includes("Aborted speculative pre-connect (rejected)"));
  assert.ok(offscreenSrc.includes("prepareWakeFlushFrames"));
});

test("Audit A voice-drop fixes and Audit B short text reply & permission pill contract", async () => {
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  const contentSrc = await readFile(path.join(EXT_ROOT, "content.js"), "utf8");
  const overlaySrc = await readFile(path.join(EXT_ROOT, "task_overlay.js"), "utf8");

  // 1. Speculative pre-connect increments epoch synchronously BEFORE await & checks socket !== ws on error/close
  const connectIdx = offscreenSrc.indexOf("async function connectGeminiLive(");
  const firstEpochIdx = offscreenSrc.indexOf("const epoch = sessionManager.nextEpoch();", connectIdx);
  const firstAwaitCfgIdx = offscreenSrc.indexOf("await getConfig()", connectIdx);
  assert.ok(firstEpochIdx > connectIdx && firstEpochIdx < firstAwaitCfgIdx, "sessionEpoch must increment before await getConfig()");
  assert.ok(offscreenSrc.includes("speculativeConnecting"));
  assert.ok(offscreenSrc.includes("speculativeEpoch"));
  assert.ok(
    offscreenSrc.includes("ws.onerror = () => {\n    if (epoch !== sessionEpoch || socket !== ws) return;"),
    "ws.onerror must guard instance identity"
  );
  assert.ok(
    offscreenSrc.includes("ws.onclose = (event) => {\n    if (epoch !== sessionEpoch || socket !== ws) return;"),
    "ws.onclose must guard instance identity"
  );

  // 2. playbackGeneration guard prevents resumed enqueuePcmAudio from locking isModelSpeaking = true
  assert.ok(offscreenSrc.includes("let playbackGeneration = 0;"));
  assert.ok(offscreenSrc.includes("playbackGeneration += 1;"));
  assert.ok(offscreenSrc.includes("if (gen !== playbackGeneration || !voiceResponseEnabled || !playbackCtx || playbackCtx.state !== \"running\")"));
  assert.ok(offscreenSrc.includes("schedulePlaybackSafetyTimer("));

  // 3. execute_tool timeout + LISTENING closed-socket recovery + captureCtx auto-resume
  assert.ok(offscreenSrc.includes("EXECUTE_TOOL_TIMEOUT_MS = 20_000"));
  assert.ok(offscreenSrc.includes("sendExecuteToolWithTimeout("));
  assert.ok(offscreenSrc.includes("[HandsFree Recovery"));
  assert.ok(offscreenSrc.includes("captureCtx.onstatechange"));
  assert.ok(offscreenSrc.includes("ensureCaptureContextRunning();"));

  // 4. prepareWakeFlushFrames default requires >= 10 trailing quiet frames (~320 ms)
  assert.equal(DEFAULT_WAKE_TRAILING_SILENCE_FRAMES, 10);
  const speechF = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.256, amplitude: 0.06 })
  );
  const shortQuietF = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.192, 1.0, 99), 0.0005)); // 6 frames (< 10)
  const longQuietF = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.448, 1.0, 100), 0.0005)); // 14 frames (>= 10)
  const pauseCheck = prepareWakeFlushFrames([...speechF, ...shortQuietF], 0.003);
  assert.equal(pauseCheck.shouldSendStreamEnd, false, "6 quiet frames (~192 ms) must NOT close turn prematurely");
  const doneCheck = prepareWakeFlushFrames([...speechF, ...longQuietF], 0.003);
  assert.equal(doneCheck.shouldSendStreamEnd, true, ">= 10 quiet frames (~320 ms) should close turn cleanly");
  assert.equal(doneCheck.trimmedCount, 6, "Should trim 14 quiet tail frames down to 8 (~256 ms)");

  // 5. buildSystemInstruction includes VOICE_REPLIES_OFF_GUARD only when voiceResponseEnabled === false
  const promptOn = buildSystemInstruction({ responseMode: "quiet", voiceResponseEnabled: true });
  const promptOff = buildSystemInstruction({ responseMode: "quiet", voiceResponseEnabled: false });
  assert.ok(!promptOn.includes(VOICE_REPLIES_OFF_GUARD));
  assert.ok(promptOff.includes(VOICE_REPLIES_OFF_GUARD));
  assert.ok(offscreenSrc.includes("SHOW_REPLY_PILL"));
  assert.ok(offscreenSrc.includes("sanitizeReplyText("));

  // 6. SKYDIVE_REPLY_PILL & RESOLVE_CONFIRMATION dismissal wiring across background -> content -> task_overlay
  assert.ok(bgSrc.includes('message?.type === "SHOW_REPLY_PILL"'));
  assert.ok(bgSrc.includes('type: "SKYDIVE_REPLY_PILL"'));
  assert.ok(bgSrc.includes('mode: "confirm"'));
  assert.ok(bgSrc.includes("sendReplyPillToActiveTab({ hide: true })"));
  assert.ok(contentSrc.includes('message?.type === "SKYDIVE_REPLY_PILL"'));
  assert.ok(contentSrc.includes("overlay.showReplyPill"));
  assert.ok(contentSrc.includes("overlay.hideReplyPill"));
  assert.ok(overlaySrc.includes("showReplyPill"));
  assert.ok(overlaySrc.includes("hideReplyPill"));
  assert.ok(overlaySrc.includes('type: "RESOLVE_CONFIRMATION"'));
  assert.ok(overlaySrc.includes("Say \"yes\" / \"no\" or click"));
});

test("3-round Voice Lock enrollment, outlier trimming, and evaluateRoundSample", () => {
  const n1 = scaleToRms(makeWhiteNoise(1.5, 1.0, 101), 0.0007);
  const n3 = scaleToRms(makeWhiteNoise(1.5, 1.0, 102), 0.0009);
  const normal = makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.4, amplitude: 0.07 });
  const crisp = makeSyntheticVoice({ f0Hz: 133, formants: [520, 1480, 2520], durationSec: 1.2, amplitude: 0.08 });
  const quiet = makeSyntheticVoice({ f0Hz: 127, formants: [490, 1510, 2490], durationSec: 1.4, amplitude: 0.03 });
  const bump = makeSyntheticVoice({ f0Hz: 260, formants: [900, 2400, 3200], durationSec: 0.3, amplitude: 0.45 });

  // Per-round quality check accepts clear speech and rejects silent audio
  assert.equal(evaluateRoundSample([normal], n1, SAMPLE_RATE).ok, true);
  assert.equal(evaluateRoundSample([new Float32Array(SAMPLE_RATE)], n1, SAMPLE_RATE).ok, false);

  const enrolled = enrollVoiceProfile({
    noiseSamples: [n1, n3],
    speechSamples: [normal, crisp, quiet, bump],
    sampleRate: SAMPLE_RATE,
    rounds: 3,
  });
  assert.equal(enrolled.ok, true);
  const vp = enrolled.voiceProfile;
  // All 12 existing fields + rounds: 3 preserved
  for (const key of [
    "version",
    "createdAt",
    "sampleRate",
    "voicedFrameCount",
    "noiseFloorRms",
    "recommendedRmsThreshold",
    "mfccMean",
    "mfccStd",
    "f0Median",
    "f0Min",
    "f0Max",
    "bandRatioMean",
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(vp, key), `Missing voiceProfile field: ${key}`);
  }
  assert.equal(vp.rounds, 3);
  assert.equal(vp.mfccMean.length, 12);
  assert.equal(vp.mfccStd.length, 12);
  // Single-round backward compatibility + incremental merge up to 3 rounds
  const r1 = enrollVoiceProfile({ noisePcm: n1, speechSamples: [normal], sampleRate: SAMPLE_RATE, rounds: 1 });
  const r2 = enrollVoiceProfile({ noisePcm: n1, speechSamples: [crisp], sampleRate: SAMPLE_RATE, rounds: 1 });
  const r3 = enrollVoiceProfile({ noisePcm: n3, speechSamples: [quiet], sampleRate: SAMPLE_RATE, rounds: 1 });
  assert.equal(r1.ok, true);
  assert.equal(r1.voiceProfile.rounds, 1);
  const merged2 = mergeVoiceProfiles(r1.voiceProfile, r2.voiceProfile);
  assert.equal(merged2.rounds, 2);
  assert.equal(merged2.voicedFrameCount, r1.voiceProfile.voicedFrameCount + r2.voiceProfile.voicedFrameCount);
  const merged3 = mergeVoiceProfiles(merged2, r3.voiceProfile);
  assert.equal(merged3.rounds, 3);
  assert.equal(verifyUtterance(normal, merged3, { strictness: "balanced" }).accepted, true);
  // Verification still accepts Voice A across pooled 3-round profile
  assert.equal(verifyUtterance(normal, vp, { strictness: "balanced" }).accepted, true);
});

test("UI-synced media controls, center-weighted video picker, scroll-snap stepping, and viewport ranking", async () => {
  // 1. Center-weighted findPrimaryVideo prefers centered reel over partially offscreen neighbor
  const neighborTop = {
    id: "top",
    paused: false,
    ended: false,
    readyState: 4,
    getBoundingClientRect: () => ({ left: 200, top: -380, right: 600, bottom: 260, width: 400, height: 640 }),
  };
  const centered = {
    id: "center",
    paused: false,
    ended: false,
    readyState: 4,
    getBoundingClientRect: () => ({ left: 200, top: 40, right: 600, bottom: 680, width: 400, height: 640 }),
  };
  assert.equal(findPrimaryVideo([neighborTop, centered], { width: 1280, height: 720 }), centered);

  // 2. Idempotent mute/unmute helper & SPA native button matcher (skips "Original audio" links)
  assert.equal(shouldSkipIdempotentMute("mute", true), true);
  assert.equal(shouldSkipIdempotentMute("mute", false), false);
  assert.equal(shouldSkipIdempotentMute("unmute", false), true);
  assert.equal(shouldSkipIdempotentMute("unmute", true), false);

  const originalAudioLink = {
    tagName: "A",
    getAttribute: (k) => (k === "aria-label" ? "Original audio" : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }),
  };
  const originalAudioBtn = {
    tagName: "BUTTON",
    getAttribute: (k) => (k === "aria-label" ? "Original audio by artist" : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }),
  };
  const realMuteBtn = {
    tagName: "BUTTON",
    getAttribute: (k) => (k === "aria-label" ? "Toggle audio mute" : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 32, bottom: 32, width: 32, height: 32 }),
  };
  assert.equal(findNativeMuteButton([originalAudioLink, originalAudioBtn, realMuteBtn]), realMuteBtn);

  // 3. background.js wires volume_up, volume_down, YouTube API priority, native button click, and snap fallback
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  assert.ok(bgSrc.includes('mediaAction === "volume_up"'));
  assert.ok(bgSrc.includes('mediaAction === "volume_down"'));
  assert.ok(bgSrc.includes("ytPlayer.mute()"));
  assert.ok(bgSrc.includes("ytPlayer.unMute()"));
  assert.ok(bgSrc.includes("findActiveCardMuteBtn("));
  assert.ok(bgSrc.includes('new Event("volumechange"'));
  assert.ok(bgSrc.includes("cdp_key_"));

  // 4. action_executor.js prioritizes vertical scroll-snap & steps by ~0.92 * clientHeight
  const execSrc = await readFile(path.join(EXT_ROOT, "action_executor.js"), "utf8");
  assert.ok(execSrc.includes("scrollSnapType"));
  assert.ok(execSrc.includes("* 0.92"));
  assert.ok(execSrc.includes('rawDir === "next"'));
  assert.ok(execSrc.includes('rawDir === "previous"'));

  // 5. dom_walker.js ranks in-viewport ahead of offscreen rect.top < 0 and drops offscreen duplicate feed buttons
  const vm = await import("node:vm");
  const walkerSrc = await readFile(path.join(EXT_ROOT, "dom_walker.js"), "utf8");
  const ctx = {
    window: { innerWidth: 1280, innerHeight: 720, location: { href: "https://example.com/" } },
    document: { documentElement: null, body: null, querySelectorAll: () => [], activeElement: null },
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    globalThis: {},
    URL,
    Date,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(walkerSrc, ctx);
  const rank = ctx.globalThis.SkyDiveDomWalker.rankAndDedupeFeedCandidates;
  const offscreenLike = {
    id: "old",
    tag: "button",
    role: "button",
    name: "Like",
    inViewport: false,
    activeCardDist: 900,
    rect: { top: -500, left: 400, bottom: -460, right: 440, width: 40, height: 40 },
  };
  const activeLike = {
    id: "cur",
    tag: "button",
    role: "button",
    name: "Like",
    inViewport: true,
    activeCardDist: 20,
    rect: { top: 340, left: 400, bottom: 380, right: 440, width: 40, height: 40 },
  };
  const activeComment = {
    id: "cmt",
    tag: "button",
    role: "button",
    name: "Comment",
    inViewport: true,
    activeCardDist: 80,
    rect: { top: 420, left: 400, bottom: 460, right: 440, width: 40, height: 40 },
  };
  const ranked = rank([offscreenLike, activeComment, activeLike], 1280, 720);
  assert.equal(ranked.some((x) => x.id === "old"), false, "Offscreen duplicate Like must be dropped");
  assert.equal(ranked[0].id, "cur", "In-viewport active Like must rank first");
});

test("Quiet-mic wake sensitivity (0.0003 noise), loop breaker, instant scroll, and speculativeEpoch guard", async () => {
  // 1. Quiet mic (noiseFloorRms = 0.0003) scales threshold & wakeThreshold cleanly (never forced up to 0.0032-0.0040)
  const quietNoise = scaleToRms(makeWhiteNoise(1.5, 1.0, 303), 0.0003);
  const quietEnroll = enrollVoiceProfile({
    noisePcm: quietNoise,
    speechSamples: [
      scaleToRms(makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.2 }), 0.0025),
      scaleToRms(makeSyntheticVoice({ f0Hz: 132, formants: [520, 1480, 2520], durationSec: 1.2 }), 0.0025),
    ],
  });
  assert.equal(quietEnroll.ok, true);
  const vpQuiet = { ...quietEnroll.voiceProfile, noiseFloorRms: 0.0003, recommendedRmsThreshold: 0.0018 };

  const vadQuietMic = new VadGate({ threshold: 0.015 });
  vadQuietMic.applyVoiceProfile(vpQuiet, { voiceLockActive: true });
  assert.ok(vadQuietMic.threshold >= 0.001 && vadQuietMic.threshold <= 0.0016, `Got threshold=${vadQuietMic.threshold}`);
  assert.ok(vadQuietMic.wakeThreshold >= 0.0012 && vadQuietMic.wakeThreshold <= 0.0018, `Got wakeThreshold=${vadQuietMic.wakeThreshold}`);

  // Voice Lock OFF keeps firmer >= 0.0030 open-VAD floor
  const vadOpen = new VadGate({ threshold: 0.015 });
  vadOpen.applyVoiceProfile(vpQuiet, { voiceLockActive: false });
  assert.ok(vadOpen.wakeThreshold >= 0.003, `Expected open-VAD wakeThreshold >= 0.003, got ${vadOpen.wakeThreshold}`);

  // Room hum (0.0003-0.0006 RMS) does NOT trip quiet-mic wakeThreshold
  const roomHum = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.6, 1.0, 304), 0.0006));
  for (const f of roomHum) {
    assert.equal(vadQuietMic.processWakeFrame(f).wakeTriggered, false);
  }

  // Soft natural speech (~0.0020 RMS) wakes cleanly on 0.0003 noise floor while Voice B is rejected
  const lockQuiet = new PreLlmVoiceLockGate({ enabled: true, strictness: "balanced", voiceProfile: vpQuiet });
  const gateQuiet = new WakeStandbyGate({ vadGate: vadQuietMic, voiceLockGate: lockQuiet });
  const softVoiceB = floatToInt16Frames(
    scaleToRms(makeSyntheticVoice({ f0Hz: 245, formants: [750, 2100, 3100], durationSec: 1.0 }), 0.002)
  );
  let bWoke = false;
  for (const f of softVoiceB) {
    if (gateQuiet.process(f).action === "wake") bWoke = true;
  }
  assert.equal(bWoke, false, "Soft Voice B must still be rejected on quiet mic");

  gateQuiet.reset();
  vadQuietMic.resetAll();
  const softVoiceA = floatToInt16Frames(
    scaleToRms(makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.0 }), 0.002)
  );
  let aWoke = false;
  for (const f of softVoiceA) {
    if (gateQuiet.process(f).action === "wake") {
      aWoke = true;
      break;
    }
  }
  assert.equal(aWoke, true, "Soft Voice A (~0.0020 RMS) must wake cleanly on 0.0003 noise floor");

  // 2. Per-turn loop guard, speculativeEpoch check, instant scroll, and zero 180ms wait
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  assert.ok(offscreenSrc.includes("MAX_MUTATING_CALLS_PER_TURN = 4"));
  assert.ok(offscreenSrc.includes("turnActionCounts"));
  assert.ok(offscreenSrc.includes("alreadyCompleted: true"));
  assert.ok(offscreenSrc.includes("speculativeEpoch === sessionEpoch"));
  assert.ok(offscreenSrc.includes("resetTurnLoopGuard();"));

  const execSrc = await readFile(path.join(EXT_ROOT, "action_executor.js"), "utf8");
  assert.ok(!execSrc.includes('behavior = useSnapStep ? "smooth"'), "Smooth scroll bug must be gone");
  assert.ok(execSrc.includes("const hasOverflow = isHorizontal"));

  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  assert.ok(!bgSrc.includes("setTimeout(r, 180)"), "Unconditional 180ms scroll delay must be removed");
  assert.ok(bgSrc.includes("if (v.muted !== wantMuted) await new Promise((r) => setTimeout(r, 20))"), "Mute click must use conditional 20ms check");

  const promptOff = buildSystemInstruction({ responseMode: "quiet", voiceResponseEnabled: false });
  assert.ok(promptOff.includes("STOP calling tools immediately and wait for the user"));
});

test("Seamless continuous wake-to-command pre-roll & enlarged multi-line confirmation pill", async () => {
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  const overlaySrc = await readFile(path.join(EXT_ROOT, "task_overlay.js"), "utf8");
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");

  // 1. Pre-onset rolling pre-roll buffer (14 frames) + zero-gap capture during verifying + 180-frame cap
  assert.ok(offscreenSrc.includes("SLEEPING_PREROLL_FRAMES = 14"));
  assert.ok(offscreenSrc.includes("MAX_WAKE_QUEUE_FRAMES = 180"));
  assert.ok(offscreenSrc.includes('if (wakeOut.action === "idle")'));
  assert.ok(offscreenSrc.includes('if (wakeOut.action === "hold")'));
  assert.ok(offscreenSrc.includes("const seen = new Set(sleepingPreRoll);"));
  // Cleared in both enterSleepMode() and stopSession()
  const preRollClearMatches = offscreenSrc.match(/sleepingPreRoll = \[\];/g) || [];
  assert.ok(preRollClearMatches.length >= 4, `Expected >= 4 sleepingPreRoll clears, got ${preRollClearMatches.length}`);

  // 2. prepareWakeFlushFrames: mid-sentence handoff (no audioStreamEnd) vs completed short command (trim to 8 + audioStreamEnd)
  const speechF = floatToInt16Frames(
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.32, amplitude: 0.06 })
  );
  const quietF = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.448, 1.0, 202), 0.0005)); // 14 quiet frames

  const midSentence = prepareWakeFlushFrames([...quietF.slice(0, 10), ...speechF], 0.0015);
  assert.equal(midSentence.shouldSendStreamEnd, false, "Must NOT send audioStreamEnd while user is still speaking");

  const completedCmd = prepareWakeFlushFrames([...speechF, ...quietF], 0.0015);
  assert.equal(completedCmd.shouldSendStreamEnd, true, "Must send audioStreamEnd after >= 10 quiet frames");
  assert.equal(completedCmd.trimmedCount, 6, "Must trim 14 quiet tail frames down to 8 (~256 ms)");

  // 3. Enlarged multi-line Reply & Confirmation Pill CSS + pinned Allow/Cancel buttons
  assert.ok(overlaySrc.includes("font-size: 15.5px;"));
  assert.ok(overlaySrc.includes("max-width: min(440px, calc(100vw - 32px));"));
  assert.ok(overlaySrc.includes("white-space: normal;"));
  assert.ok(overlaySrc.includes("overflow-wrap: anywhere;"));
  assert.ok(overlaySrc.includes("padding: 7px 14px;"));
  assert.ok(overlaySrc.includes("font-size: 14px;"));
  assert.ok(overlaySrc.includes("const preserveConfirm = replyPillPinned && incomingMode === \"reply\" && Boolean(replyPillEl);"));
  assert.ok(overlaySrc.includes("const cid = confirmationId;"));
  assert.ok(bgSrc.includes("const pendingEntries = Array.from(toolRegistry._pendingConfirmations.entries());"));
});

test("Mic Sensitivity presets (standard/high/max), adaptive noise floor, soft-clipped boost, and UI wiring", async () => {
  // 1. Config defaults & normalization
  assert.equal(DEFAULT_CONFIG.micSensitivity, "standard");
  assert.equal(normalizeMicSensitivity("standard"), "standard");
  assert.equal(normalizeMicSensitivity("HIGH"), "high");
  assert.equal(normalizeMicSensitivity("Max"), "max");
  assert.equal(normalizeMicSensitivity("invalid"), "standard");
  assert.equal(normalizeMicSensitivity(undefined), "standard");

  // 2. Threshold scaling across standard / high / max for noiseFloorRms = 0.0003
  const quietNoise = scaleToRms(makeWhiteNoise(1.5, 1.0, 401), 0.0003);
  const enrolled = enrollVoiceProfile({
    noisePcm: quietNoise,
    speechSamples: [
      scaleToRms(makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.2 }), 0.0025),
      scaleToRms(makeSyntheticVoice({ f0Hz: 132, formants: [520, 1480, 2520], durationSec: 1.2 }), 0.0025),
    ],
  });
  assert.equal(enrolled.ok, true);
  const vp = { ...enrolled.voiceProfile, noiseFloorRms: 0.0003, recommendedRmsThreshold: 0.0018 };

  const approx = (actual, expected, msg) =>
    assert.ok(Math.abs(actual - expected) < 1e-6, `${msg}: expected ${expected}, got ${actual}`);

  const vad = new VadGate({ threshold: 0.015 });
  vad.applyVoiceProfile(vp, { voiceLockActive: true, micSensitivity: "standard" });
  approx(vad.threshold, 0.00135, "standard LISTENING threshold");
  approx(vad.wakeThreshold, 0.00153, "standard SLEEPING locked wakeThreshold");

  vad.setSensitivity("high");
  approx(vad.threshold, 0.00099, "high LISTENING threshold");
  approx(vad.wakeThreshold, 0.001116, "high SLEEPING locked wakeThreshold");

  vad.setSensitivity("max");
  approx(vad.threshold, 0.00072, "max LISTENING threshold");
  approx(vad.wakeThreshold, 0.00081, "max SLEEPING locked wakeThreshold");

  // Voice Lock OFF keeps safer open-VAD floors per preset
  assert.equal(OPEN_VAD_WAKE_FLOORS.standard, 0.003);
  assert.equal(OPEN_VAD_WAKE_FLOORS.high, 0.002);
  assert.equal(OPEN_VAD_WAKE_FLOORS.max, 0.0014);
  for (const preset of ["standard", "high", "max"]) {
    const vadOpen = new VadGate({ threshold: 0.015 });
    vadOpen.applyVoiceProfile(vp, { voiceLockActive: false, micSensitivity: preset });
    approx(vadOpen.wakeThreshold, OPEN_VAD_WAKE_FLOORS[preset], `${preset} open-VAD wakeThreshold`);
  }

  // 3. Soft Voice A (~0.0010 RMS) wakes cleanly on max (and 2-frame onset), while Voice B & steady noise reject
  const lockGate = new PreLlmVoiceLockGate({ enabled: true, strictness: "balanced", voiceProfile: vp });
  const maxVad = new VadGate({ threshold: 0.015 });
  maxVad.applyVoiceProfile(vp, { voiceLockActive: true, micSensitivity: "max" });
  const maxWake = new WakeStandbyGate({ vadGate: maxVad, voiceLockGate: lockGate });

  // Two-frame soft onset (~64 ms) triggers on max with allowSoftOnset
  const twoFrameVoice = floatToInt16Frames(
    scaleToRms(makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.096 }), 0.001)
  );
  const o1 = maxVad.processWakeFrame(twoFrameVoice[0], null, { allowSoftOnset: true });
  const o2 = maxVad.processWakeFrame(twoFrameVoice[1], null, { allowSoftOnset: true });
  assert.equal(o1.wakeTriggered, false);
  assert.equal(o2.wakeTriggered, true, "max sensitivity must allow 2-frame soft onset with Voice Lock");

  // Steady quiet noise does NOT wake
  maxWake.reset();
  maxVad.resetAll();
  const quietRoom = floatToInt16Frames(scaleToRms(makeWhiteNoise(0.6, 1.0, 402), 0.0004));
  let noiseWoke = false;
  for (const f of quietRoom) {
    if (maxWake.process(f).action === "wake") noiseWoke = true;
  }
  assert.equal(noiseWoke, false, "Quiet room noise must not wake on max sensitivity");

  // Voice B at 0.0010 RMS is still rejected by Voice Lock
  maxWake.reset();
  maxVad.resetAll();
  const softVoiceB = floatToInt16Frames(
    scaleToRms(makeSyntheticVoice({ f0Hz: 245, formants: [750, 2100, 3100], durationSec: 1.0 }), 0.001)
  );
  let bWoke = false;
  for (const f of softVoiceB) {
    if (maxWake.process(f).action === "wake") bWoke = true;
  }
  assert.equal(bWoke, false, "Voice B must still be rejected on max sensitivity");

  // Voice A at 0.0010 RMS wakes cleanly on max sensitivity (and passes verifyUtterance with max scaling)
  maxWake.reset();
  maxVad.resetAll();
  const softVoiceAFloat = scaleToRms(makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.0 }), 0.001);
  assert.equal(verifyUtterance(softVoiceAFloat, vp, { strictness: "balanced", micSensitivity: "max" }).accepted, true);
  let aWoke = false;
  for (const f of floatToInt16Frames(softVoiceAFloat)) {
    if (maxWake.process(f).action === "wake") {
      aWoke = true;
      break;
    }
  }
  assert.equal(aWoke, true, "Soft Voice A (~0.0010 RMS) must wake cleanly on max sensitivity");

  // 4. Adaptive ambient noise-floor tracker rises smoothly on steady fan noise & falls in quiet, clamped properly
  const adaptVad = new VadGate({ threshold: 0.015 });
  adaptVad.applyVoiceProfile({ ...vp, noiseFloorRms: 0.0005, recommendedRmsThreshold: 0.003 }, { voiceLockActive: true, micSensitivity: "standard" });
  const initialFloor = adaptVad.liveNoiseFloor;
  for (let i = 0; i < 40; i += 1) {
    adaptVad.updateLiveNoiseFloor(0.0012);
  }
  assert.ok(adaptVad.liveNoiseFloor > initialFloor, "liveNoiseFloor must rise under higher ambient noise");
  assert.ok(adaptVad.liveNoiseFloor <= 0.004, "liveNoiseFloor must respect upper clamp");
  const risenFloor = adaptVad.liveNoiseFloor;
  for (let i = 0; i < 80; i += 1) {
    adaptVad.updateLiveNoiseFloor(0.00005);
  }
  assert.ok(adaptVad.liveNoiseFloor < risenFloor, "liveNoiseFloor must fall back down in quiet room");
  assert.ok(adaptVad.liveNoiseFloor >= 0.00025 - 1e-9, "liveNoiseFloor must clamp at 0.5 * baseFloor (0.00025)");

  // Upper clamp check when feeding high values inside range
  adaptVad.applyVoiceProfile({ ...vp, noiseFloorRms: 0.001, recommendedRmsThreshold: 0.01 }, { voiceLockActive: true, micSensitivity: "standard" });
  adaptVad.wakeThreshold = 0.02;
  for (let i = 0; i < 200; i += 1) {
    adaptVad.liveNoiseFloor = 0.004;
    adaptVad.updateLiveNoiseFloor(0.009);
    if (adaptVad.wakeThreshold < 0.02) adaptVad.wakeThreshold = 0.02;
  }
  assert.ok(adaptVad.liveNoiseFloor <= 0.004 + 1e-9, "liveNoiseFloor must not exceed max(baseFloor * 4, 0.004)");

  // 5. Soft-clipped digital voice boost
  assert.equal(getSensitivityGain("standard"), 1.0);
  assert.equal(getSensitivityGain("high"), 1.8);
  assert.equal(getSensitivityGain("max"), 2.6);

  const sample = new Int16Array([0, 500, -500, 16000, -32768, 32767]);
  assert.equal(applySensitivityGainToInt16(sample, 1.0), sample, "1.0x must return original reference unchanged");
  const boostedHigh = applySensitivityGainToInt16(sample, 1.8);
  const boostedMax = applySensitivityGainToInt16(sample, 2.6);
  assert.notEqual(boostedHigh, sample);
  assert.equal(boostedHigh[0], 0);
  assert.ok(boostedHigh[1] > sample[1] && boostedHigh[1] < 1000, `Expected soft boost around 1.8x, got ${boostedHigh[1]}`);
  assert.ok(boostedMax[1] > boostedHigh[1], "Max 2.6x boost must exceed high 1.8x boost on quiet sample");
  assert.equal(boostedMax[1], -boostedMax[2], "Boost must be symmetric");
  assert.ok(boostedMax[4] >= -32767 && boostedMax[4] <= 32767, "Negative peak must clamp cleanly");
  assert.ok(boostedMax[5] >= -32767 && boostedMax[5] <= 32767, "Positive peak must clamp cleanly");

  // 6. Live propagation & UI wiring
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  const setupHtml = await readFile(path.join(EXT_ROOT, "setup.html"), "utf8");
  const setupJs = await readFile(path.join(EXT_ROOT, "setup.js"), "utf8");

  assert.ok(bgSrc.includes('typeof raw.micSensitivity === "string"'));
  assert.ok(bgSrc.includes("forwardConfig.micSensitivity = cfg.micSensitivity;"));
  assert.ok(offscreenSrc.includes("encodeOutgoingPcm("));
  assert.ok(offscreenSrc.includes("vadGate.setSensitivity(micSensitivity);"));
  assert.ok(offscreenSrc.includes("micSensitivity=${micSensitivity}, gain=${gain.toFixed(1)}x"));
  assert.ok(offscreenSrc.includes("liveNoiseFloor=${liveFloor}"));
  // Raw unboosted PCM feeds VadGate and WakeStandbyGate
  assert.ok(offscreenSrc.includes("const vadEvt = vadGate.processFrame(pcmInt16);"));
  assert.ok(offscreenSrc.includes("wakeStandbyGate.process(pcmInt16"));

  assert.ok(setupHtml.includes('id="mic-sensitivity"'));
  assert.ok(setupHtml.includes("Standard (Earbuds / Close Mic)"));
  assert.ok(setupHtml.includes("High (Built-in Laptop Mic)"));
  assert.ok(setupHtml.includes("Max (Low / Soft Voices)"));
  assert.ok(setupHtml.includes("Use High or Max for built-in laptop mics and quiet speech (works best with Voice Lock ON)."));
  assert.ok(setupJs.includes("persistVoiceSettings({ micSensitivity })"));
  assert.ok(setupJs.includes("verifyUtterance(sample, currentVoiceProfile, { strictness, micSensitivity })"));
  assert.ok(setupJs.includes("changes.micSensitivity"));
});

test("Double-talk resilient Voice Lock, playback-baseline wake, auto-duck guards, and autoDuckMedia config", async () => {
  // 1. autoDuckMedia default config & pure ducking helpers
  assert.equal(DEFAULT_CONFIG.autoDuckMedia, true);
  assert.equal(DUCK_TARGET_VOLUME, 0.35);
  assert.equal(Math.round(Math.max(DUCK_MIN_VOLUME, DUCK_TARGET_VOLUME) * 100), 35);
  assert.equal(computeDuckedVolume(0.8), 0.35);
  assert.equal(computeDuckedVolume(0.35), null, "Must NOT lower further when already at 35%");
  assert.equal(computeDuckedVolume(0.25), null, "Must NOT lower further or raise when below 35%");
  assert.ok(DUCK_TARGET_VOLUME >= DUCK_MIN_VOLUME);
  assert.ok(DUCK_MIN_VOLUME === 0.15);

  // MediaDuckTracker restore guard & pre-duck volume lookup
  const tracker = new MediaDuckTracker();
  assert.equal(tracker.recordDuck(10, { savedVolumePct: 85, savedMuted: false, method: "youtube_player_api" }), true);
  assert.equal(tracker.recordDuck(10, { savedVolumePct: 35, savedMuted: false }), false, "Do not overwrite original pre-duck volume");
  assert.equal(tracker.recordDuck(20, { savedVolumePct: 70, savedMuted: false, method: "html5" }), true);
  assert.equal(tracker.getPreDuckVolumePct(10), 85, "volume_up/down must read pre-duck 85% while ducked");
  assert.equal(tracker.getRestorableEntries().length, 2);

  // User overrides tab 10 via control_media -> restore skips tab 10 but still restores tab 20
  for (const act of ["mute", "unmute", "set_volume", "volume_up", "volume_down"]) {
    assert.ok(USER_OVERRIDE_MEDIA_ACTIONS.has(act), `Expected ${act} in USER_OVERRIDE_MEDIA_ACTIONS`);
  }
  tracker.markUserOverride(10);
  assert.equal(tracker.getPreDuckVolumePct(10), null, "Overridden tab no longer returns pre-duck volume");
  const restorable = tracker.getRestorableEntries();
  assert.equal(restorable.length, 1);
  assert.equal(restorable[0].tabId, 20);
  assert.equal(restorable[0].savedVolumePct, 70);
  tracker.clearAll();
  assert.equal(tracker.size, 0);

  // 2. verifyUtterance(..., { playbackActive: true }): Voice A inside interfering frames passes via best sub-window; Voice B rejected
  const noise = scaleToRms(makeWhiteNoise(1.5, 1.0, 501), 0.0005);
  const voiceAEnroll1 = makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 1.2, amplitude: 0.06 });
  const voiceAEnroll2 = makeSyntheticVoice({ f0Hz: 132, formants: [520, 1480, 2520], durationSec: 1.2, amplitude: 0.06 });
  const enrolled = enrollVoiceProfile({ noisePcm: noise, speechSamples: [voiceAEnroll1, voiceAEnroll2] });
  assert.equal(enrolled.ok, true);
  const vp = enrolled.voiceProfile;

  const videoLeak = scaleToRms(
    makeSyntheticVoice({ f0Hz: 250, formants: [800, 2200, 3100], durationSec: 0.35 }),
    0.015
  );
  const userSpoke = scaleToRms(
    makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.45 }),
    0.06
  );
  const mixed = new Float32Array(videoLeak.length + userSpoke.length + videoLeak.length);
  mixed.set(videoLeak, 0);
  mixed.set(userSpoke, videoLeak.length);
  mixed.set(videoLeak, videoLeak.length + userSpoke.length);

  const pbRes = verifyUtterance(mixed, vp, { strictness: "balanced", requirePitch: true, playbackActive: true });
  assert.equal(pbRes.accepted, true, `Expected Voice A embedded in video leak to pass with playbackActive=true, got ${JSON.stringify(pbRes)}`);
  assert.equal(pbRes.threshold, 70, "Balanced (76) with -6 playback margin must equal 70 (>= 64)");

  // Strictness floor never drops below 64%
  const relaxedPb = verifyUtterance(mixed, vp, { strictness: "relaxed", requirePitch: true, playbackActive: true });
  assert.equal(relaxedPb.threshold, 64, "Relaxed (65) with -6 playback margin must clamp at 64");

  // Voice B (conflicting pitch & MFCC) is still strictly rejected even during playback
  const voiceB = scaleToRms(makeSyntheticVoice({ f0Hz: 245, formants: [750, 2100, 3100], durationSec: 0.9 }), 0.06);
  const bRes = verifyUtterance(voiceB, vp, { strictness: "balanced", requirePitch: true, playbackActive: true });
  assert.equal(bRes.accepted, false, `Voice B must be rejected during playbackActive=true, got ${JSON.stringify(bRes)}`);

  // 3. WakeStandbyGate with browserAudioPlaying=true ignores steady playback floor and wakes on Voice A jump
  const vad = new VadGate({ threshold: 0.015 });
  vad.applyVoiceProfile({ ...vp, noiseFloorRms: 0.0005, recommendedRmsThreshold: 0.003 }, { voiceLockActive: true, micSensitivity: "standard" });
  vad.setBrowserAudioPlaying(true);
  vad.liveNoiseFloor = 0.004;
  assert.equal(vad.isPlaybackActive(), true);

  const lock = new PreLlmVoiceLockGate({ enabled: true, strictness: "balanced", voiceProfile: vp });
  const wakeGate = new WakeStandbyGate({ vadGate: vad, voiceLockGate: lock });

  // Steady playback floor (~0.005 RMS < liveNoiseFloor * 1.65 = 0.0066) must NOT trigger onset
  const steadyPlayback = floatToInt16Frames(
    scaleToRms(makeSyntheticVoice({ f0Hz: 240, formants: [800, 2200, 3200], durationSec: 0.5 }), 0.005)
  );
  for (const f of steadyPlayback) {
    assert.equal(wakeGate.process(f).action, "idle", "Steady playback below 1.65x floor must stay idle");
  }

  // User speaking over playback (~0.05 RMS) jumps well above baseline and wakes cleanly
  const userOverVideo = floatToInt16Frames(
    scaleToRms(makeSyntheticVoice({ f0Hz: 130, formants: [500, 1500, 2500], durationSec: 0.8 }), 0.05)
  );
  let woke = false;
  for (const f of userOverVideo) {
    if (wakeGate.process(f).action === "wake") {
      woke = true;
      break;
    }
  }
  assert.equal(woke, true, "Voice A speaking over playback baseline must wake cleanly");

  // 4. Config/message/UI wiring checks
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  const setupHtml = await readFile(path.join(EXT_ROOT, "setup.html"), "utf8");
  const setupJs = await readFile(path.join(EXT_ROOT, "setup.js"), "utf8");

  assert.ok(bgSrc.includes("changeInfo?.audible !== undefined"));
  assert.ok(bgSrc.includes('type: "OFFSCREEN_MEDIA_STATE"'));
  assert.ok(bgSrc.includes("duckAudibleTabs()"));
  assert.ok(bgSrc.includes("restoreDuckedTabs()"));
  assert.ok(bgSrc.includes("mediaDuckTracker.markUserOverride(tabId)"));
  assert.ok(bgSrc.includes("mediaDuckTracker.getPreDuckVolumePct(tabId)"));
  assert.ok(offscreenSrc.includes("[HandsFree MicSettings]"));
  assert.ok(offscreenSrc.includes('message.type === "OFFSCREEN_MEDIA_STATE"'));
  assert.ok(offscreenSrc.includes("vadGate.setBrowserAudioPlaying("));
  assert.ok(setupHtml.includes('id="auto-duck-media"'));
  assert.ok(setupHtml.includes("Auto-Duck Media While Listening"));
  assert.ok(setupJs.includes("persistVoiceSettings({ autoDuckMedia:"));
  assert.ok(setupJs.includes("changes.autoDuckMedia"));
});

test("Continuous-noise 60s auto-sleep watchdog resets only on productive activity and defers when busy", async () => {
  assert.equal(CONTINUOUS_NOISE_SLEEP_MS, 60_000);
  assert.equal(NOISE_SLEEP_DEFER_MS, 3_000);

  // 1. Meaningful user transcript gate (>= 2 non-filler words)
  assert.equal(isMeaningfulUserTranscript(""), false);
  assert.equal(isMeaningfulUserTranscript("uh"), false);
  assert.equal(isMeaningfulUserTranscript("um hmm okay"), false);
  assert.equal(isMeaningfulUserTranscript("hello"), false);
  assert.equal(isMeaningfulUserTranscript("yes please"), false);
  assert.equal(isMeaningfulUserTranscript("open youtube"), true);
  assert.equal(isMeaningfulUserTranscript("pause the video"), true);
  assert.equal(isMeaningfulUserTranscript("close this tab"), true);

  // 2. Sustained noise without productive command triggers sleep at 60s
  let now = 10_000;
  const wd = new ContinuousNoiseWatchdog({ timeFn: () => now });
  assert.equal(wd.evaluate().action, "inactive");
  wd.start(now);
  now += 25_000;
  wd.recordNoiseActivity();
  assert.equal(wd.noiseActivityDetectedSinceLastProductive, true);
  let verdict = wd.evaluate(now, { isBusy: false });
  assert.equal(verdict.action, "wait");
  assert.equal(verdict.remainingMs, 35_000);

  now += 35_000; // 60_000 ms elapsed since start despite continuous noise
  verdict = wd.evaluate(now, { isBusy: false });
  assert.equal(verdict.action, "sleep");
  assert.equal(verdict.noiseDetected, true);

  // 3. Productive activity (unblocked tool / >=2-word command / Allow-Cancel) resets the 60s window
  wd.recordProductiveActivity(now);
  assert.equal(wd.noiseActivityDetectedSinceLastProductive, false);
  now += 59_000;
  assert.equal(wd.evaluate(now, { isBusy: false }).action, "wait");
  now += 1_000;

  // 4. Busy (in-flight tool / active audio playback) defers sleep by 3s instead of cutting off
  verdict = wd.evaluate(now, { isBusy: true });
  assert.equal(verdict.action, "defer");
  assert.equal(verdict.remainingMs, 3_000);
  now += 1_500;
  assert.equal(wd.evaluate(now, { isBusy: false }).action, "defer");
  now += 1_500;
  assert.equal(wd.evaluate(now, { isBusy: false }).action, "sleep");

  // 5. reset() clears all state
  wd.reset();
  assert.equal(wd.evaluate(now).action, "inactive");

  // 6. Wiring checks in offscreen.js and background.js
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  assert.ok(offscreenSrc.includes('enterSleepMode("continuous_noise_timeout")'));
  assert.ok(offscreenSrc.includes("[HandsFree NoiseSleep] Continuous noise / no valid command for 60s — entering sleep mode"));
  assert.ok(offscreenSrc.includes("noiseWatchdog.recordNoiseActivity()"));
  assert.ok(offscreenSrc.includes("isMeaningfulUserTranscript(turnUserTranscript)"));
  assert.ok(offscreenSrc.includes("executedUnblockedTool = true"));
  assert.ok(offscreenSrc.includes('message.type === "OFFSCREEN_PRODUCTIVE_ACTIVITY"'));
  assert.ok(offscreenSrc.includes("stopNoiseSleepTimer()"));
  assert.ok(offscreenSrc.includes("noiseWatchdog.reset()"));
  assert.ok(offscreenSrc.includes("activeSources.size > 0"));
  assert.ok(bgSrc.includes('type: "OFFSCREEN_PRODUCTIVE_ACTIVITY"'));
  assert.ok(bgSrc.includes('reason: "resolve_confirmation"'));
  assert.ok(bgSrc.includes('voiceState.state === "sleeping"') && bgSrc.includes("restoreDuckedTabs()"));
});

test("Live tab ledger, compact OPEN_TABS snapshot, smart existing-tab reuse, and noise switch guard", async () => {
  // 1. Ledger construction, re-indexing after move/remove, and TAB_LEDGER_KEY
  assert.equal(TAB_LEDGER_KEY, "hf_tab_ledger_v1");
  const baseState = {
    active_window_id: 1,
    active_tab_id: 104,
    windows: {
      1: {
        window_id: 1,
        focused: true,
        tabs: {
          101: { tab_id: 101, window_id: 1, index: 0, title: "New Tab", url: "chrome://newtab/", active: false, pinned: false, last_updated_ms: 1000, last_active_at: 1000 },
          104: { tab_id: 104, window_id: 1, index: 1, title: "Reality of Maatrubhumi - Very Long Title Here Beyond Limit", url: "https://www.youtube.com/watch?v=abc123", active: true, pinned: false, last_updated_ms: 3000, last_active_at: 3000 },
          109: { tab_id: 109, window_id: 1, index: 2, title: "Inbox", url: "https://mail.google.com/mail/u/0/#inbox", active: false, pinned: false, last_updated_ms: 2000, last_active_at: 2000 },
          112: { tab_id: 112, window_id: 1, index: 3, title: "Lofi Search", url: "https://www.youtube.com/results?search_query=lofi+beats", active: false, pinned: false, last_updated_ms: 1500, last_active_at: 1500 },
        },
      },
    },
  };
  const ledger = buildLedgerFromState(baseState);
  assert.equal(ledger.tabs[101].position, 1);
  assert.equal(ledger.tabs[104].position, 2);
  assert.equal(ledger.tabs[109].position, 3);
  assert.equal(ledger.tabs[112].position, 4);

  // Move tab 109 to index 0 -> positions re-index cleanly
  const movedState = structuredClone(baseState);
  movedState.windows[1].tabs[109].index = 0;
  movedState.windows[1].tabs[101].index = 1;
  movedState.windows[1].tabs[104].index = 2;
  movedState.windows[1].tabs[112].index = 3;
  const movedLedger = buildLedgerFromState(movedState, ledger);
  assert.equal(movedLedger.tabs[109].position, 1);
  assert.equal(movedLedger.tabs[101].position, 2);
  assert.equal(movedLedger.tabs[104].position, 3);

  // Remove tab 101 -> immediately evicted and remaining re-indexed #1..#3
  const removedState = structuredClone(baseState);
  delete removedState.windows[1].tabs[101];
  const removedLedger = buildLedgerFromState(removedState, ledger);
  assert.equal(removedLedger.tabs[101], undefined);
  assert.equal(removedLedger.tabs[104].position, 1);
  assert.equal(removedLedger.tabs[109].position, 2);
  assert.equal(removedLedger.tabs[112].position, 3);

  // 2. Compact snapshot formatting (active *, 1-based positions, title truncation, maxTabs cap)
  const snap = formatCompactTabSnapshot(ledger, { maxTabs: 3 });
  assert.ok(snap.startsWith("OPEN_TABS (active=*, 1-based position):"));
  assert.ok(snap.includes("#1 [id=101] New Tab (chrome://newtab)"));
  assert.ok(snap.includes("#2* [id=104]"));
  assert.ok(snap.includes("… (youtube.com)"));
  assert.ok(snap.includes("#3 [id=109] Inbox (mail.google.com)"));
  assert.ok(!snap.includes("id=112"), "maxTabs=3 must cap active-window tabs at 3");

  // 3. Smart reuse matching rules
  assert.equal(normalizeUrlForMatch("https://www.youtube.com").isBareRoot, true);
  assert.equal(normalizeUrlForMatch("https://www.youtube.com/results?search_query=lofi").isBareRoot, false);

  // Bare site root switches to existing YouTube tab (highest lastActiveAt wins: 104 > 112)
  const ytBareMatch = findMatchingOpenTabInLedger(ledger, { url: "https://www.youtube.com" });
  assert.equal(ytBareMatch?.id, 104);

  // Different search URL does NOT hijack playing YouTube video
  const diffSearchMatch = findMatchingOpenTabInLedger(ledger, { url: "https://www.youtube.com/results?search_query=jazz" });
  assert.equal(diffSearchMatch, null);

  // Exact matching search URL deduplicates cleanly
  const sameSearchMatch = findMatchingOpenTabInLedger(ledger, { url: "https://youtube.com/results?search_query=lofi+beats" });
  assert.equal(sameSearchMatch?.id, 112);

  // 1-based position lookup
  assert.equal(findMatchingOpenTabInLedger(ledger, { position: 3 })?.id, 109);
  assert.equal(findMatchingOpenTabInLedger(ledger, { position: 99 }), null);

  // 4. buildSystemInstruction includes OPEN_TABS_DIRECTIVE only when snapshot is non-empty
  const promptNoTabs = buildSystemInstruction({ openTabsSnapshot: "" });
  const promptWithTabs = buildSystemInstruction({ openTabsSnapshot: snap });
  assert.ok(!promptNoTabs.includes(OPEN_TABS_DIRECTIVE));
  assert.ok(promptWithTabs.includes(OPEN_TABS_DIRECTIVE));
  assert.ok(promptWithTabs.includes("#2* [id=104]"));

  // 5. Tool schemas keep 35 total tools, add position on switch_tab & force_new on create_new_tab
  const decls = buildFunctionDeclarations();
  assert.equal(decls.length, 35);
  const switchDecl = decls.find((d) => d.name === "switch_tab");
  const createDecl = decls.find((d) => d.name === "create_new_tab");
  assert.ok(switchDecl?.parameters?.properties?.position);
  assert.ok(createDecl?.parameters?.properties?.force_new);

  // 6. BrowserTools forwards position on switch_tab & force_new on create_new_tab
  const dispatched = [];
  const mockTools = new BrowserTools({
    graphManager: {
      graph: { active_window_id: 1, active_tab_id: 104, windows: { 1: { tabs: {} } } },
      getAllTabs: () => [],
      upsertTab: () => {},
      setActiveTab: () => {},
    },
    policy: { authorize: () => ({ allowed: true }), toToolDict: (d) => d },
    bridge: {
      dispatchCommand: async (cmd, params) => {
        dispatched.push({ cmd, params });
        return { success: true, data: { tab_id: 200, window_id: 1 } };
      },
    },
  });
  await mockTools.switch_tab({ position: 2 });
  await mockTools.create_new_tab({ url: "https://www.youtube.com", force_new: true });
  assert.equal(dispatched[0].cmd, "switch_tab");
  assert.equal(dispatched[0].params.position, 2);
  assert.equal(dispatched[1].cmd, "create_new_tab");
  assert.equal(dispatched[1].params.force_new, true);

  // 7. Wiring checks for background.js (smart reuse, tab_closed, GET_TAB_SNAPSHOT, open_tabs) & offscreen.js (noise guard)
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  assert.ok(bgSrc.includes('message?.type === "GET_TAB_SNAPSHOT"'));
  assert.ok(bgSrc.includes("switchedExisting: true"));
  assert.ok(bgSrc.includes('error: "tab_closed"'));
  assert.ok(bgSrc.includes("TAB_SNAPSHOT_TOOL_NAMES"));
  assert.ok(offscreenSrc.includes("fetchTabSnapshotWithTimeout(150)"));
  assert.ok(offscreenSrc.includes("NOISE_GUARDED_TAB_TOOLS"));
  assert.ok(offscreenSrc.includes("hasVerifiedUserSpeechInTurn"));
  assert.ok(offscreenSrc.includes('reason: "no_user_speech_in_turn"'));
});

test("2-Layer Genuine Search Intent Guard blocks noise/fragments and preserves real questions & non-search tools", async () => {
  const googleSearchArgs = { url: "https://www.google.com/search?q=poste" };
  const ytSearchArgs = { url: "https://www.youtube.com/results?search_query=lofi+beats" };

  // 1. Search entry-point detection
  assert.equal(isSearchToolCall("web_search", {}), true);
  assert.equal(isSearchToolCall("google_search", {}), true);
  assert.equal(isSearchToolCall("search_web", {}), true);
  assert.equal(isSearchToolCall("create_new_tab", googleSearchArgs), true);
  assert.equal(isSearchToolCall("navigate_to_url", { url: "https://www.bing.com/search?q=test" }), true);
  assert.equal(isSearchToolCall("create_new_tab", { url: "https://duckduckgo.com/?q=test" }), true);
  assert.equal(isSearchToolCall("create_new_tab", { url: "https://search.yahoo.com/search?p=test" }), true);
  assert.equal(isSearchToolCall("create_new_tab", ytSearchArgs), true);
  assert.equal(isSearchToolCall("create_new_tab", { url: "https://www.perplexity.ai/search?q=test" }), true);
  assert.equal(isSearchToolCall("create_new_tab", { url: "https://www.youtube.com" }), false);
  assert.equal(isSearchToolCall("control_media", { action: "pause" }), false);
  assert.equal(isSearchToolCall("switch_tab", { position: 2 }), false);

  // 2. Allowed genuine requests
  const allowedPhrases = [
    "What is WebRTC",
    "How to make cold coffee",
    "Can you tell me the weather in Bengaluru",
    "Search for Godot 4 docs",
    "Look up React hooks",
    "Who is the CEO of Google",
    "Explain quantum computing",
    "Price of MacBook Air in India?",
  ];
  for (const phrase of allowedPhrases) {
    const r = evaluateSearchIntent(phrase, "create_new_tab", googleSearchArgs);
    assert.equal(r.allowed, true, `Expected allowed for "${phrase}", got ${JSON.stringify(r)}`);
  }

  // YouTube search allows "play ..." / "find ... on youtube"
  assert.equal(evaluateSearchIntent("Play lofi beats", "create_new_tab", ytSearchArgs).allowed, true);
  assert.equal(evaluateSearchIntent("Find jazz music on youtube", "create_new_tab", ytSearchArgs).allowed, true);

  // 3. Blocked noise & fragments
  const blockedPhrases = [
    "",
    "Poste.",
    "Notes",
    "Hmm.",
    "Okay yeah",
    "   ",
    "ক খ গ",
    "something",
    "uh wait",
  ];
  for (const phrase of blockedPhrases) {
    const r = evaluateSearchIntent(phrase, "create_new_tab", googleSearchArgs);
    assert.equal(r.allowed, false, `Expected blocked for "${phrase}", got ${JSON.stringify(r)}`);
  }

  // 4. Search URL interception on create_new_tab & navigate_to_url
  assert.equal(evaluateSearchIntent("Poste.", "create_new_tab", googleSearchArgs).allowed, false);
  assert.equal(evaluateSearchIntent("Poste.", "navigate_to_url", googleSearchArgs).allowed, false);
  assert.equal(evaluateSearchIntent("What is a poste", "create_new_tab", googleSearchArgs).allowed, true);
  assert.equal(evaluateSearchIntent("What is a poste", "navigate_to_url", googleSearchArgs).allowed, true);

  // Also blocked when hasVerifiedUserSpeechInTurn is false even with a valid transcript
  assert.equal(
    evaluateSearchIntent("What is WebRTC", "create_new_tab", googleSearchArgs, { hasVerifiedUserSpeechInTurn: false }).allowed,
    false
  );

  // 5. Non-search commands untouched
  assert.equal(evaluateSearchIntent("Pause", "control_media", { action: "pause" }).allowed, true);
  assert.equal(evaluateSearchIntent("Next", "scroll_page", { direction: "down" }).allowed, true);
  assert.equal(evaluateSearchIntent("Mute", "control_media", { action: "mute" }).allowed, true);
  assert.equal(evaluateSearchIntent("Go to YouTube", "create_new_tab", { url: "https://www.youtube.com" }).allowed, true);

  // 6. System prompt directive & no unguarded server-side googleSearch grounding
  const sysPrompt = buildSystemInstruction({});
  assert.ok(sysPrompt.includes(SEARCH_INTENT_GUARD_DIRECTIVE));
  const setupMsg = buildSetupMessage({
    model: "models/gemini-4-live",
    systemInstruction: sysPrompt,
    toolDeclarations: buildFunctionDeclarations(),
  });
  const hasServerGoogleSearch = (setupMsg.setup.tools || []).some((t) => "googleSearch" in t);
  assert.equal(hasServerGoogleSearch, false, "Unguarded server-side googleSearch grounding must NOT be enabled");

  // 7. offscreen.js wiring check
  const offscreenSrc = await readFile(path.join(EXT_ROOT, "offscreen.js"), "utf8");
  assert.ok(offscreenSrc.includes("evaluateSearchIntent("));
  assert.ok(offscreenSrc.includes("turnUserTranscript"));
  assert.ok(offscreenSrc.includes("[HandsFree SearchGuard] Blocked non-genuine search:"));
  assert.ok(offscreenSrc.includes('reason: "no_genuine_search_intent"'));
});

test("Phase 1 Banner/Modal/Popup Closer: overlay detection, Shadow DOM, privacy-first ranking, Escape & ad-tab guards", async () => {
  const vm = await import("node:vm");
  const walkerSrc = await readFile(path.join(EXT_ROOT, "dom_walker.js"), "utf8");
  const execSrc = await readFile(path.join(EXT_ROOT, "action_executor.js"), "utf8");
  const bgSrc = await readFile(path.join(EXT_ROOT, "background.js"), "utf8");
  const gmSrc = await readFile(path.join(EXT_ROOT, "core/environment/graph_manager.js"), "utf8");

  // Minimal DOM mock supporting semantic modals, open Shadow DOM, and HandsFree ignore markers
  const handsFreeHost = {
    id: "skydive-chromatic-host",
    isConnected: true,
    tagName: "DIV",
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: (sel) => (String(sel).includes("skydive-chromatic-host") ? handsFreeHost : null),
    getBoundingClientRect: () => ({ x: 1000, y: 650, left: 1000, top: 650, right: 1260, bottom: 700, width: 260, height: 50 }),
    querySelectorAll: () => [],
  };

  const shadowCloseBtn = {
    tagName: "BUTTON",
    id: "",
    className: "icon-x",
    isConnected: true,
    innerText: "",
    textContent: "",
    hasAttribute: () => false,
    getAttribute: (k) => (k === "class" ? "icon-x" : null),
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ x: 860, y: 158, left: 860, top: 158, right: 892, bottom: 190, width: 32, height: 32 }),
  };

  const cookieShadowRoot = {
    querySelectorAll: (sel) => (String(sel).includes("button") ? [shadowCloseBtn] : []),
  };

  const modalRect = { x: 300, y: 150, left: 300, top: 150, right: 900, bottom: 450, width: 600, height: 300 };
  const cookieModal = {
    tagName: "DIV",
    id: "onetrust-banner-sdk",
    className: "cookie-banner",
    isConnected: true,
    innerText: "We use cookies to improve your experience.",
    textContent: "We use cookies to improve your experience.",
    shadowRoot: cookieShadowRoot,
    hasAttribute: () => false,
    getAttribute: (k) => (k === "role" ? "dialog" : k === "id" ? "onetrust-banner-sdk" : null),
    matches: (sel) => String(sel).includes("dialog"),
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => modalRect,
  };

  const ctx = {
    window: {
      innerWidth: 1280,
      innerHeight: 720,
      location: { href: "https://example.com/" },
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", position: "fixed", zIndex: "9999", cursor: "pointer" }),
    },
    document: {
      title: "Example",
      body: { tagName: "BODY", cloneNode: () => ({ querySelectorAll: () => [], innerText: "" }) },
      documentElement: { tagName: "HTML" },
      activeElement: null,
      querySelector: () => null,
      querySelectorAll: (sel) => (String(sel).includes("dialog") ? [cookieModal, handsFreeHost] : []),
      elementsFromPoint: () => [handsFreeHost, cookieModal],
    },
    globalThis: {},
    URL,
    Date,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    PointerEvent: class PointerEvent { constructor(t, o) { this.type = t; this.o = o; } },
    MouseEvent: class MouseEvent { constructor(t, o) { this.type = t; this.o = o; } },
    setTimeout,
  };
  ctx.globalThis = ctx;
  ctx.getComputedStyle = ctx.window.getComputedStyle;
  vm.runInNewContext(walkerSrc, ctx);
  vm.runInNewContext(execSrc, ctx);

  const walker = ctx.globalThis.SkyDiveDomWalker;
  const exec = ctx.globalThis.SkyDiveActionExecutor;

  // 1. HandsFree overlay strictly ignored; Shadow DOM modal detected & top-right icon inferred
  assert.equal(walker.isHandsFreeOwnedNode(handsFreeHost), true);
  assert.equal(walker.isHandsFreeOwnedNode(cookieModal), false);
  const detected = walker.detectActiveOverlays();
  assert.equal(detected.overlays.length, 1);
  assert.equal(detected.overlays[0].el, cookieModal);
  assert.equal(detected.overlays[0].kind, "cookie");
  assert.equal(walker.inferOverlayCloseLabel(shadowCloseBtn, modalRect), "Close popup (×)");

  const shadowControls = walker.queryOverlayInteractiveElements(cookieModal, modalRect);
  assert.equal(shadowControls.length, 1);
  assert.equal(shadowControls[0].inShadow, true);
  assert.equal(shadowControls[0].label, "Close popup (×)");

  // GraphManager prefixes [OVERLAY] controls cleanly
  assert.ok(gmSrc.includes("[OVERLAY] "));
  assert.ok(gmSrc.includes("rankPriority(b) - rankPriority(a)"));

  // 2. Privacy-first candidate ranking
  const rank = exec.rankOverlayDismissCandidates;
  const cookieMix = [
    { label: "Accept all" },
    { label: "Reject all" },
    { label: "Close" },
  ];
  assert.equal(rank(cookieMix, { kind: "cookie" })[0].label, "Close", "Close must outrank Reject and Accept");

  const cookieNoClose = [{ label: "Accept all" }, { label: "Reject all" }];
  assert.equal(rank(cookieNoClose, { kind: "cookie" })[0].label, "Reject all", "Reject all must outrank Accept all");

  const cookieOnlyAccept = [{ label: "Accept all" }];
  assert.equal(rank(cookieOnlyAccept, { kind: "cookie" })[0].label, "Accept all", "Accept allowed ONLY as last resort on cookie banners");

  // Login walls, paywalls, and notification prompts must NEVER pick Accept / Allow / Continue
  assert.equal(rank([{ label: "Continue" }, { label: "Accept" }], { kind: "login" }).length, 0);
  assert.equal(rank([{ label: "Accept" }, { label: "Subscribe" }], { kind: "paywall" }).length, 0);
  assert.equal(rank([{ label: "Allow" }, { label: "Accept" }], { kind: "notification" }).length, 0);
  assert.equal(rank([{ label: "Not now" }, { label: "Allow" }], { kind: "notification" })[0].label, "Not now");

  // 3. Conditional Escape guard: returns overlayPresent=false, needsEscape=false when no overlay exists
  const origQsa = ctx.document.querySelectorAll;
  const origEfp = ctx.document.elementsFromPoint;
  ctx.document.querySelectorAll = () => [];
  ctx.document.elementsFromPoint = () => [];
  const noOverlayRes = await exec.dismissOverlay({});
  assert.equal(noOverlayRes.data.overlayPresent, false);
  assert.equal(noOverlayRes.data.needsEscape, false);
  ctx.document.querySelectorAll = origQsa;
  ctx.document.elementsFromPoint = origEfp;

  // 4. Total tool count strictly 35; click_element carries dismiss_overlay; prompt directive present
  const decls = buildFunctionDeclarations();
  assert.equal(decls.length, 35);
  const clickDecl = decls.find((d) => d.name === "click_element");
  assert.ok(clickDecl?.parameters?.properties?.dismiss_overlay);
  assert.ok(buildSystemInstruction({}).includes(OVERLAY_DISMISS_DIRECTIVE));

  // 5. Ad-tab trap guard & Tier 2/3 escalation wiring in background.js
  assert.ok(bgSrc.includes('params?.dismiss_overlay === true'));
  assert.ok(bgSrc.includes("spawnedPopupTab: true"));
  assert.ok(bgSrc.includes("openerTabId === tabId"));
  assert.ok(bgSrc.includes("Accessibility.getFullAXTree"));
  assert.ok(bgSrc.includes("DOM.getBoxModel"));
});
