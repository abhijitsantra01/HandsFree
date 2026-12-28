/**
 * SkyDiveLite Serverless — Offscreen Gemini Live Audio & Tool Bridge Engine
 * Direct browser port of backend/voice/gemini_live_client.py.
 */

import {
  clampSleepTimeoutSec,
  getConfig,
  normalizeMicSensitivity,
  normalizeResponseLanguage,
  normalizeVoiceLockStrictness,
} from "./core/config.js";
import { resolveModelChain, resolveModelConfig } from "./voice/model_catalog.js";
import {
  CONTINUOUS_NOISE_SLEEP_MS,
  ContinuousNoiseWatchdog,
  DEFAULT_WAKE_TRAILING_SILENCE_FRAMES,
  DEFAULT_WAKE_VERIFY_HOLD_MS,
  DEFAULT_WAKE_VERIFY_MAX_WAIT_MS,
  PreLlmVoiceLockGate,
  VadGate,
  WakeStandbyGate,
  applySensitivityGainToInt16,
  getSensitivityGain,
  isMeaningfulUserTranscript,
  prepareWakeFlushFrames,
} from "./voice/vad_gate.js";
import {
  SessionManager,
  SessionState,
  TurnAudioHoldGate,
  computeReconnectDelay,
  computeShouldSuppressTurnAudio,
  resolveWsCloseAction,
} from "./voice/session_manager.js";
import { buildFunctionDeclarations } from "./voice/tool_registry.js";
import {
  OUTPUT_SAMPLE_RATE,
  base64ToBytes,
  buildAudioChunkMessage,
  buildAudioStreamEndMessage,
  buildClientContentMessage,
  buildLiveWsUrl,
  buildSetupMessage,
  buildSystemInstruction,
  buildToolResponseMessage,
  buildVideoFrameMessage,
  bytesToBase64,
  evaluateGoalStartIntent,
  evaluateSearchIntent,
  parsePcmRate,
  pcm16ToFloat32,
} from "./voice/live_protocol.js";

const LOG = "[HandsFree:Offscreen]";

let socket = null;
let sessionEpoch = 0;
let setupComplete = false;
let currentModelConfig = null;
let modelChain = [];
let modelIndex = 0;
let activeContextSummary = "";
let activeSkillsHint = "";

// Mic capture state
let micStream = null;
let captureCtx = null;
let micSource = null;
let workletNode = null;
let workletSinkGain = null;

// Playback state (24 kHz gapless output)
let playbackCtx = null;
let nextPlayTime = 0;
const activeSources = new Set();
let playbackGeneration = 0;
let playbackSafetyTimer = null;

// Tool deduplication, per-turn loop breaker & cancellation
const processedCallIds = new Set();
const cancelledCallIds = new Set();
let pendingToolCalls = 0;
const EXECUTE_TOOL_TIMEOUT_MS = 20_000;
const MAX_MUTATING_CALLS_PER_TURN = 4;
const READ_ONLY_LOOP_EXEMPT_TOOLS = new Set([
  "get_tab_count",
  "get_all_tabs",
  "get_active_tab",
  "get_page_summary",
  "read_page_content",
  "find_elements",
  "list_page_items",
  "refresh_page_state",
  "inspect_ax_tree",
  "capture_viewport",
  "read_code_lines",
  "confirm_action",
  "cancel_active_task",
  "stop_listening",
  "enter_sleep",
]);
const turnActionCounts = new Map();
let turnMutatingCount = 0;
let hasVerifiedUserSpeechInTurn = false;
let turnUserTranscript = "";
let activeOpenTabsSnapshot = "";
let activeGoalSummary = "";
let turnGoalStartCount = 0;
const NOISE_GUARDED_TAB_TOOLS = new Set(["switch_tab", "create_new_tab", "close_tab"]);

function appendTurnTranscript(chunk) {
  const clean = String(chunk || "").replace(/\s+/g, " ").trim();
  if (!clean) return;
  turnUserTranscript = turnUserTranscript
    ? `${turnUserTranscript} ${clean}`.replace(/\s+/g, " ").trim()
    : clean;
}

function resetTurnLoopGuard() {
  turnActionCounts.clear();
  turnMutatingCount = 0;
  turnGoalStartCount = 0;
}

async function fetchTabSnapshotWithTimeout(timeoutMs = 150) {
  let timerId = null;
  try {
    const res = await Promise.race([
      chrome.runtime.sendMessage({ type: "GET_TAB_SNAPSHOT" }),
      new Promise((resolve) => {
        timerId = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    return {
      openTabs: res && typeof res.openTabs === "string" ? res.openTabs : "",
      activeGoalSummary:
        res && typeof res.activeGoalSummary === "string" ? res.activeGoalSummary : "",
    };
  } catch {
    return { openTabs: "", activeGoalSummary: "" };
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

function buildTurnActionSignature(toolName, args = {}) {
  const safeArgs = args && typeof args === "object" ? args : {};
  const keys = Object.keys(safeArgs).sort();
  const normalized = {};
  for (const k of keys) {
    if (k === "confirmation_id") continue;
    normalized[k] = safeArgs[k];
  }
  return `${toolName}:${JSON.stringify(normalized)}`;
}

// Deterministic silent-ack audio suppression & pre-tool/micro-blip hold gate
let voiceResponseEnabled = true;
let responseMode = "quiet";
let activeResponseLanguage = "auto";
let turnToolResults = [];
let shouldSuppressTurnAudio = false;
let silentTurnLogged = false;
let turnHasToolCall = false;
let awaitingConfirmationReply = false;
let turnReplyText = "";
let lastSentReplyText = "";
let lastSocketRecoveryLogAt = 0;
const turnAudioHold = new TurnAudioHoldGate();

function sanitizeReplyText(raw) {
  return String(raw || "")
    .replace(/[\u200B-\u200D\uFEFF\u3000]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function appendStreamingReplyText(prev, rawChunk) {
  const raw = String(rawChunk || "").replace(/[\u200B-\u200D\uFEFF\u3000]+/g, " ");
  if (!raw.trim()) return prev;
  // Preserve Gemini's exact word-piece boundaries (avoid inserting spaces mid-word).
  if (!prev) return raw.trimStart();
  if (/^\s/.test(raw) || /\s$/.test(prev) || /^[.,!?;:)'"\]]/.test(raw)) {
    return `${prev}${raw}`;
  }
  return `${prev}${raw}`;
}

function sendReplyPill(text, { isStreaming = false, turnComplete = false } = {}) {
  const clean = sanitizeReplyText(text);
  if (!clean) return;
  if (!turnComplete && clean === lastSentReplyText) return;
  lastSentReplyText = clean;
  chrome.runtime
    .sendMessage({
      type: "SHOW_REPLY_PILL",
      text: clean,
      isStreaming: Boolean(isStreaming),
      turnComplete: Boolean(turnComplete),
    })
    .catch(() => {});
}

function resetTurnAudioGate() {
  turnToolResults = [];
  shouldSuppressTurnAudio = false;
  silentTurnLogged = false;
  turnHasToolCall = false;
  turnReplyText = "";
  lastSentReplyText = "";
  turnAudioHold.reset();
}

function measurePcmChunk(base64Data, mimeType) {
  const rate = parsePcmRate(mimeType, OUTPUT_SAMPLE_RATE);
  const rawBytes = base64ToBytes(base64Data);
  const floatData = pcm16ToFloat32(rawBytes);
  const durationMs = rate > 0 ? (floatData.length / rate) * 1000 : 0;
  let sumSq = 0;
  for (let i = 0; i < floatData.length; i += 1) {
    sumSq += floatData[i] * floatData[i];
  }
  const rms = floatData.length > 0 ? Math.sqrt(sumSq / floatData.length) : 0;
  return { durationMs, rms };
}

// Sleep, auto-wake & Session-Level Voice Lock state
const SLEEPING_PREROLL_FRAMES = 14; // ~448 ms rolling pre-roll so first syllable is never clipped
const MAX_WAKE_QUEUE_FRAMES = 180; // ~5.76 s max @ 32 ms/frame (full continuous wake-to-command)
const WAKE_VERIFY_HOLD_MS = DEFAULT_WAKE_VERIFY_HOLD_MS; // 320 ms first check
const WAKE_VERIFY_MAX_WAIT_MS = DEFAULT_WAKE_VERIFY_MAX_WAIT_MS; // 950 ms cap
const WAKE_FRAME_MS = 32;
const POST_SLEEP_ECHO_COOLDOWN_MS = 350;
const SPECULATIVE_COOLDOWN_MS = 2000;
const KEEPALIVE_INTERVAL_MS = 20000;
const RETRY_DELAY_MS = 250;
let sleepingPreRoll = [];
let pendingWakeFrames = [];
let wakeSpeechEndedDuringConnect = false;
let usedResumptionHandle = false;
let speculativeActive = false;
let speculativeConnecting = false;
let speculativeEpoch = 0;
let speculativeSetupReady = false;
let speculativeCooldownUntil = 0;
let sleepCheckTimer = null;
let noiseSleepTimer = null;
let keepaliveTimer = null;
let reconnectTimer = null;
let reconnectAttempts = 0;

let voiceLockEnabled = false;
let voiceLockStrictness = "balanced";
let micSensitivity = "standard";
let voiceProfile = null;
let isIntentionalSleepClose = false;
const voiceLockGate = new PreLlmVoiceLockGate();
const vadGate = new VadGate();
const noiseWatchdog = new ContinuousNoiseWatchdog({ timeoutMs: CONTINUOUS_NOISE_SLEEP_MS });
const wakeStandbyGate = new WakeStandbyGate({
  vadGate,
  voiceLockGate,
  holdMs: WAKE_VERIFY_HOLD_MS,
  maxWaitMs: WAKE_VERIFY_MAX_WAIT_MS,
  frameDurationMs: WAKE_FRAME_MS,
  maxQueueFrames: MAX_WAKE_QUEUE_FRAMES,
});

function encodeOutgoingPcm(pcmInt16) {
  return bytesToBase64(applySensitivityGainToInt16(pcmInt16, getSensitivityGain(micSensitivity)));
}

function logVoiceConfig() {
  const gain = getSensitivityGain(micSensitivity);
  const liveFloor = vadGate.liveNoiseFloor !== null ? vadGate.liveNoiseFloor.toFixed(4) : "n/a";
  console.log(
    `[HandsFree Config ${ts()}] voiceLockEnabled=${voiceLockEnabled}, strictness=${voiceLockStrictness}, micSensitivity=${micSensitivity}, gain=${gain.toFixed(1)}x, threshold=${vadGate.threshold.toFixed(4)}, wakeThreshold=${vadGate.wakeThreshold.toFixed(4)}, liveNoiseFloor=${liveFloor}, profile=${voiceProfile ? `${voiceProfile.voicedFrameCount || 0}f` : "none"}`
  );
}

function resetWakeVerification() {
  wakeStandbyGate.reset();
}

function applyVoiceLockConfig(cfg = {}) {
  if (typeof cfg.voiceLockEnabled === "boolean") {
    voiceLockEnabled = cfg.voiceLockEnabled;
  }
  if (typeof cfg.voiceLockStrictness === "string" && cfg.voiceLockStrictness) {
    voiceLockStrictness = normalizeVoiceLockStrictness(cfg.voiceLockStrictness);
  }
  if (typeof cfg.micSensitivity === "string" && cfg.micSensitivity) {
    micSensitivity = normalizeMicSensitivity(cfg.micSensitivity);
  }
  if (Object.prototype.hasOwnProperty.call(cfg, "voiceProfile")) {
    voiceProfile = cfg.voiceProfile && typeof cfg.voiceProfile === "object" ? cfg.voiceProfile : null;
  }
  voiceLockGate.configure({
    enabled: voiceLockEnabled,
    strictness: voiceLockStrictness,
    voiceProfile,
  });
  vadGate.applyVoiceProfile(voiceProfile, {
    voiceLockActive: voiceLockGate.isActive(),
    micSensitivity,
  });
  wakeStandbyGate.reset();
  logVoiceConfig();
}

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function ts() {
  return new Date().toISOString().slice(11, 23);
}

function startKeepalive() {
  stopKeepalive();
  // Keep SW warm while active, in zero-cost SLEEPING standby, or paused in MUTED state.
  keepaliveTimer = setInterval(() => {
    const st = sessionManager.state;
    const isAlive =
      st === SessionState.LISTENING ||
      st === SessionState.CONNECTING ||
      st === SessionState.RECONNECTING ||
      st === SessionState.SLEEPING ||
      (sessionManager.muted && st !== SessionState.IDLE && st !== SessionState.ERROR);
    if (isAlive) {
      chrome.runtime
        .sendMessage({
          type: "OFFSCREEN_KEEPALIVE",
          state: sessionManager.state,
          muted: sessionManager.muted,
        })
        .catch(() => {});
    }
  }, KEEPALIVE_INTERVAL_MS);
}

function stopKeepalive() {
  if (keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

const sessionManager = new SessionManager({
  onStateChange: (info) => {
    console.log(
      `[HandsFree Lifecycle] ${info.prevState} -> ${info.state} (reason=${info.reason}, voiceLock=${voiceLockEnabled}, muted=${info.muted})`
    );
    chrome.runtime
      .sendMessage({
        type: "OFFSCREEN_STATUS",
        state: info.state,
        reason: info.reason,
        error: info.error,
        muted: info.muted,
        model: info.model,
      })
      .catch(() => {});
  },
});

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function clearPlaybackSafetyTimer() {
  if (playbackSafetyTimer !== null) {
    clearTimeout(playbackSafetyTimer);
    playbackSafetyTimer = null;
  }
}

function schedulePlaybackSafetyTimer(gen, delayMs) {
  clearPlaybackSafetyTimer();
  playbackSafetyTimer = setTimeout(() => {
    playbackSafetyTimer = null;
    if (gen !== playbackGeneration) return;
    if (activeSources.size > 0 || vadGate.isModelSpeaking) {
      for (const src of activeSources) {
        try {
          src.stop();
        } catch {}
      }
      activeSources.clear();
      vadGate.setModelSpeaking(false);
    }
  }, Math.max(300, Math.ceil(delayMs) + 300));
}

function stopPlaybackImmediately() {
  playbackGeneration += 1;
  clearPlaybackSafetyTimer();
  for (const src of activeSources) {
    try {
      src.stop();
    } catch {
      // Ignore already-stopped nodes.
    }
  }
  activeSources.clear();
  if (playbackCtx) {
    nextPlayTime = playbackCtx.currentTime;
  }
  vadGate.setModelSpeaking(false);
}

function isSessionCaptureActive() {
  const st = sessionManager.state;
  return (
    st === SessionState.LISTENING ||
    st === SessionState.CONNECTING ||
    st === SessionState.RECONNECTING ||
    st === SessionState.SLEEPING
  );
}

function ensureCaptureContextRunning() {
  if (captureCtx && captureCtx.state === "suspended" && isSessionCaptureActive()) {
    captureCtx.resume().catch(() => {});
  }
}

async function ensurePlaybackContext() {
  if (!playbackCtx) {
    playbackCtx = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE });
    nextPlayTime = playbackCtx.currentTime;
  }
  if (playbackCtx.state === "suspended") {
    try {
      await playbackCtx.resume();
    } catch {
      // Ignore autoplay/resume errors.
    }
  }
  return playbackCtx;
}

async function enqueuePcmAudio(base64Data, mimeType) {
  const gen = playbackGeneration;
  const ctx = await ensurePlaybackContext();
  if (gen !== playbackGeneration || !voiceResponseEnabled || !playbackCtx || playbackCtx.state !== "running") {
    return;
  }
  const rate = parsePcmRate(mimeType, OUTPUT_SAMPLE_RATE);
  const rawBytes = base64ToBytes(base64Data);
  const floatData = pcm16ToFloat32(rawBytes);
  if (floatData.length === 0) return;

  const buffer = ctx.createBuffer(1, floatData.length, rate);
  buffer.getChannelData(0).set(floatData);

  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);

  const startAt = Math.max(ctx.currentTime + 0.01, nextPlayTime);
  const endAt = startAt + buffer.duration;
  nextPlayTime = endAt;
  activeSources.add(source);
  vadGate.setModelSpeaking(true);
  schedulePlaybackSafetyTimer(gen, Math.max(0, (endAt - ctx.currentTime) * 1000));

  source.onended = () => {
    activeSources.delete(source);
    if (gen !== playbackGeneration) return;
    if (activeSources.size === 0) {
      clearPlaybackSafetyTimer();
      vadGate.setModelSpeaking(false);
      // Clear post-playback tail immediately after a confirmation prompt so instant "Yes"/"No" is never clipped.
      if (awaitingConfirmationReply) {
        vadGate.micResumeAt = 0;
        awaitingConfirmationReply = false;
      }
    }
  };
  source.start(startAt);
}

function stopSleepTimer() {
  if (sleepCheckTimer !== null) {
    clearInterval(sleepCheckTimer);
    sleepCheckTimer = null;
  }
}

function stopNoiseSleepTimer() {
  if (noiseSleepTimer !== null) {
    clearTimeout(noiseSleepTimer);
    noiseSleepTimer = null;
  }
}

function scheduleNoiseSleepCheck(delayMs = CONTINUOUS_NOISE_SLEEP_MS) {
  stopNoiseSleepTimer();
  const waitMs = Math.max(250, Math.round(delayMs));
  noiseSleepTimer = setTimeout(() => {
    noiseSleepTimer = null;
    if (sessionManager.state !== SessionState.LISTENING) {
      return;
    }
    const isBusy =
      pendingToolCalls > 0 ||
      vadGate.isModelSpeaking ||
      activeSources.size > 0;
    const verdict = noiseWatchdog.evaluate(Date.now(), { isBusy });
    if (verdict.action === "sleep") {
      console.log(
        `[HandsFree NoiseSleep] Continuous noise / no valid command for 60s — entering sleep mode`
      );
      enterSleepMode("continuous_noise_timeout");
      return;
    }
    if (verdict.action === "defer" || verdict.action === "wait") {
      scheduleNoiseSleepCheck(verdict.remainingMs);
    }
  }, waitMs);
}

function resetNoiseSleepWatchdog(reason = "productive") {
  if (sessionManager.state !== SessionState.LISTENING) return;
  noiseWatchdog.recordProductiveActivity();
  scheduleNoiseSleepCheck(CONTINUOUS_NOISE_SLEEP_MS);
  if (reason !== "start") {
    console.log(`[HandsFree NoiseSleep ${ts()}] Watchdog reset (${reason}).`);
  }
}

function startSleepTimer() {
  stopSleepTimer();
  sleepCheckTimer = setInterval(() => {
    if (
      sessionManager.state === SessionState.LISTENING &&
      pendingToolCalls === 0 &&
      !vadGate.isModelSpeaking &&
      sessionManager.shouldEnterSleep()
    ) {
      console.log(
        `[HandsFree SleepTimer ${ts()}] Idle timeout reached (muted=${sessionManager.muted}) -> SLEEPING.`
      );
      if (sessionManager.muted) {
        enterSleepMode("muted_standby");
      } else {
        enterSleepMode("inactivity_timeout");
      }
    }
  }, 1000);
}

function enterSleepMode(reason = "enter_sleep") {
  isIntentionalSleepClose = true;
  clearReconnectTimer();
  stopSleepTimer();
  stopNoiseSleepTimer();
  noiseWatchdog.reset();
  startKeepalive();
  sessionEpoch = sessionManager.nextEpoch();
  setupComplete = false;
  closeActiveSocket();
  stopPlaybackImmediately();
  if (playbackCtx && playbackCtx.state === "running") {
    playbackCtx.suspend().catch(() => {});
  }
  if (captureCtx && captureCtx.state === "suspended") {
    captureCtx.resume().catch(() => {});
  }
  vadGate.resetAll();
  // Post-sleep echo cooldown: ignore speaker tail / room reverb right after playbackCtx.suspend().
  vadGate.micResumeAt = Date.now() + POST_SLEEP_ECHO_COOLDOWN_MS;
  voiceLockGate.reset();
  resetWakeVerification();
  pendingToolCalls = 0;
  sleepingPreRoll = [];
  pendingWakeFrames = [];
  wakeSpeechEndedDuringConnect = false;
  speculativeActive = false;
  speculativeConnecting = false;
  speculativeEpoch = 0;
  speculativeSetupReady = false;
  awaitingConfirmationReply = false;
  hasVerifiedUserSpeechInTurn = false;
  turnUserTranscript = "";
  sessionManager.enterSleep(reason);
  console.log(
    `[HandsFree Sleep ${ts()}] Entered zero-token SLEEP (${reason}); wakeThreshold=${vadGate.wakeThreshold.toFixed(4)}, voiceLock=${voiceLockGate.isActive()}.`
  );
}

function flushWakeAudioQueue(ws) {
  if (pendingWakeFrames.length === 0) return;
  const rawFrames = pendingWakeFrames.slice();
  const endedDuringConnect = wakeSpeechEndedDuringConnect;
  pendingWakeFrames = [];
  wakeSpeechEndedDuringConnect = false;
  const prepared = prepareWakeFlushFrames(rawFrames, vadGate.threshold, {
    maxTrailingSilenceFrames: 8,
    inspectTailFrames: DEFAULT_WAKE_TRAILING_SILENCE_FRAMES,
  });
  for (const frame of prepared.frames) {
    sendJson(ws, buildAudioChunkMessage(encodeOutgoingPcm(frame)));
  }
  const sendEnd = endedDuringConnect || prepared.shouldSendStreamEnd;
  console.log(
    `[HandsFree FlushedWakeFrames ${ts()}] Flushed ${prepared.frames.length}/${rawFrames.length} frame(s)` +
      (prepared.trimmedCount > 0 ? ` (trimmed ${prepared.trimmedCount} silent tail)` : "") +
      (sendEnd ? " + audioStreamEnd" : " (mid-speech)")
  );
  if (sendEnd) {
    sendJson(ws, buildAudioStreamEndMessage());
    console.log(`[HandsFree AudioStreamEnd ${ts()}] Sent immediately after wake flush.`);
  }
}

async function startMicCapture(epoch) {
  if (micStream && workletNode) return;
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
    },
  });

  const audioTrack = micStream.getAudioTracks?.()[0];
  if (audioTrack && typeof audioTrack.getSettings === "function") {
    const s = audioTrack.getSettings();
    console.log("[HandsFree MicSettings]", {
      echoCancellation: s.echoCancellation,
      noiseSuppression: s.noiseSuppression,
      autoGainControl: s.autoGainControl,
    });
  }

  if (epoch !== sessionEpoch && sessionManager.state === SessionState.IDLE) {
    stopMicCapture();
    return;
  }

  captureCtx = new AudioContext();
  captureCtx.onstatechange = () => {
    if (captureCtx && captureCtx.state === "suspended" && isSessionCaptureActive()) {
      captureCtx.resume().catch(() => {});
    }
  };
  await captureCtx.audioWorklet.addModule(chrome.runtime.getURL("pcm_worklet.js"));
  micSource = captureCtx.createMediaStreamSource(micStream);
  workletNode = new AudioWorkletNode(captureCtx, "pcm-capture-processor");
  workletSinkGain = captureCtx.createGain();
  workletSinkGain.gain.value = 0;

  // IMPORTANT: Never capture `epoch` in this closure — always read live sessionManager.state & setupComplete
  // so waking from sleep never silently drops mic frames due to a stale epoch check.
  workletNode.port.onmessage = (event) => {
    if (sessionManager.muted) {
      return;
    }
    const frameBuf = event.data;
    const pcmInt16 = new Int16Array(frameBuf);

    // Zero-token sleep mode: run local VAD (+ Voice Lock when enabled), zero WebSocket traffic.
    if (sessionManager.state === SessionState.SLEEPING) {
      const wakeOut = wakeStandbyGate.process(pcmInt16, { manualStop: sessionManager.manualStop });
      if (wakeOut.action === "drop") {
        sleepingPreRoll = [];
        if (wakeOut.warnMissingProfile) {
          console.warn(
            `[HandsFree Wake ${ts()}] Voice Lock is ON without a trained voiceprint — refusing auto-wake (reason=${wakeOut.result?.reason || "voice_lock_no_profile"}).`
          );
        }
        return;
      }
      if (wakeOut.action === "idle") {
        sleepingPreRoll.push(pcmInt16);
        if (sleepingPreRoll.length > SLEEPING_PREROLL_FRAMES) {
          sleepingPreRoll.shift();
        }
        return;
      }
      if (wakeOut.onsetStarted && wakeOut.action === "hold") {
        // Snapshot pre-onset rolling pre-roll + onset frames cleanly (deduping overlap via reference identity).
        const seen = new Set(sleepingPreRoll);
        const onsetExtra = [];
        for (const f of wakeStandbyGate.bufferFrames || []) {
          if (!seen.has(f)) onsetExtra.push(f);
        }
        pendingWakeFrames = [...sleepingPreRoll, ...onsetExtra].slice(-MAX_WAKE_QUEUE_FRAMES);
        sleepingPreRoll = [];
        console.log(
          `[HandsFree Wake ${ts()}] mode=SLEEPING onset energy=${Number(wakeOut.energy || 0).toFixed(4)} >= ${vadGate.wakeThreshold.toFixed(4)} -> verifying (${pendingWakeFrames.length} pre-roll+onset frames)...`
        );
        if (
          voiceLockEnabled &&
          voiceProfile &&
          !speculativeActive &&
          Date.now() >= speculativeCooldownUntil
        ) {
          speculativeActive = true;
          speculativeSetupReady = false;
          connectGeminiLive({
            isReconnect: true,
            overrideConfig: lastSessionConfig,
            speculative: true,
          });
        }
        return;
      }
      if (wakeOut.action === "hold") {
        // Continuous zero-gap capture throughout local Voice Lock verification.
        pendingWakeFrames.push(pcmInt16);
        if (pendingWakeFrames.length > MAX_WAKE_QUEUE_FRAMES) {
          pendingWakeFrames.shift();
        }
        return;
      }
      if (wakeOut.action === "reject") {
        sleepingPreRoll = [];
        pendingWakeFrames = [];
        if (speculativeActive) {
          speculativeActive = false;
          speculativeConnecting = false;
          speculativeEpoch = 0;
          speculativeSetupReady = false;
          speculativeCooldownUntil = Date.now() + SPECULATIVE_COOLDOWN_MS;
          isIntentionalSleepClose = true;
          sessionEpoch = sessionManager.nextEpoch();
          setupComplete = false;
          closeActiveSocket();
          console.log(`[HandsFree Wake ${ts()}] Aborted speculative pre-connect (rejected)`);
        }
        const r = wakeOut.result || {};
        console.log(
          `[HandsFree Wake ${ts()}] REJECT`,
          {
            lockActive: Boolean(wakeOut.lockActive),
            reason: r.reason || "rejected",
            voicedFrames: r.voicedFrames ?? 0,
            rms: Number(Number(r.peakRms || wakeOut.energy || 0).toFixed(4)),
            wakeThreshold: Number(vadGate.wakeThreshold.toFixed(4)),
            mfccScore: r.mfccScore ?? 0,
            f0Score: r.f0Score ?? 0,
            score: r.score ?? 0,
            threshold: r.threshold ?? 0,
          }
        );
        return;
      }
      if (wakeOut.action === "wake") {
        resetTurnLoopGuard();
        hasVerifiedUserSpeechInTurn = true;
        turnUserTranscript = "";
        if (pendingWakeFrames.length > 0) {
          // Append this wake-trigger frame without duplicating pre-roll / verifying frames already captured.
          if (pendingWakeFrames[pendingWakeFrames.length - 1] !== pcmInt16) {
            pendingWakeFrames.push(pcmInt16);
          }
          if (pendingWakeFrames.length > MAX_WAKE_QUEUE_FRAMES) {
            pendingWakeFrames = pendingWakeFrames.slice(-MAX_WAKE_QUEUE_FRAMES);
          }
        } else {
          pendingWakeFrames = [...sleepingPreRoll, ...(wakeOut.bufferedFrames || [])].slice(-MAX_WAKE_QUEUE_FRAMES);
        }
        sleepingPreRoll = [];
        wakeSpeechEndedDuringConnect = false;
        const r = wakeOut.result || {};
        console.log(
          `[HandsFree Wake ${ts()}] WAKE`,
          {
            lockActive: Boolean(wakeOut.lockActive),
            reason: r.reason || (wakeOut.lockActive ? "accepted" : "open_vad"),
            voicedFrames: r.voicedFrames ?? wakeOut.verifyFrameCount ?? 0,
            rms: Number(Number(r.peakRms || wakeOut.energy || 0).toFixed(4)),
            wakeThreshold: Number(vadGate.wakeThreshold.toFixed(4)),
            mfccScore: r.mfccScore ?? 0,
            f0Score: r.f0Score ?? 0,
            score: r.score ?? 0,
            threshold: r.threshold ?? 0,
            buffered: pendingWakeFrames.length,
            speculativeReady: Boolean(speculativeActive && speculativeSetupReady),
          }
        );
        isIntentionalSleepClose = false;
        ensureCaptureContextRunning();
        if (speculativeActive && speculativeSetupReady && socket && socket.readyState === WebSocket.OPEN) {
          speculativeActive = false;
          speculativeConnecting = false;
          speculativeEpoch = 0;
          speculativeSetupReady = false;
          setupComplete = true;
          reconnectAttempts = 0;
          clearReconnectTimer();
          sessionManager.wake();
          sessionManager.onSetupComplete(currentModelConfig?.wireModel);
          startSleepTimer();
          noiseWatchdog.start();
          scheduleNoiseSleepCheck(CONTINUOUS_NOISE_SLEEP_MS);
          startKeepalive();
          flushWakeAudioQueue(socket);
          return;
        }
        if (
          speculativeActive &&
          speculativeEpoch === sessionEpoch &&
          (speculativeConnecting ||
            (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)))
        ) {
          // Promote in-flight speculative pre-connect instead of spawning a second parallel connectGeminiLive().
          speculativeActive = false;
          speculativeConnecting = false;
          sessionManager.wake();
          sessionManager.onConnecting(currentModelConfig?.wireModel || modelChain[modelIndex] || "");
          return;
        }
        speculativeActive = false;
        speculativeConnecting = false;
        speculativeEpoch = 0;
        speculativeSetupReady = false;
        sessionManager.wake();
        connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
      }
      return;
    }

    // Zero-drop continuous buffering while CONNECTING / RECONNECTING (awaiting setupComplete).
    if (!setupComplete) {
      if (
        sessionManager.state === SessionState.CONNECTING ||
        sessionManager.state === SessionState.RECONNECTING
      ) {
        pendingWakeFrames.push(pcmInt16);
        if (pendingWakeFrames.length > MAX_WAKE_QUEUE_FRAMES) {
          pendingWakeFrames.shift();
        }
        const vadEvt = vadGate.processFrame(pcmInt16);
        if (vadEvt.speechEnded) {
          wakeSpeechEndedDuringConnect = true;
        }
      }
      return;
    }

    // Session-Level Voice Lock: once awake in LISTENING, stream directly through VadGate
    // with zero 450ms hold delay so follow-ups and 1-word confirmations ("Yes"/"No") are instant.
    const vadEvt = vadGate.processFrame(pcmInt16);

    if (vadEvt.bargeIn) {
      // Instant client-side barge-in: stop playback immediately and stream buffered pre-roll + onset frames.
      stopPlaybackImmediately();
      vadGate.isModelSpeaking = false;
      vadGate.micResumeAt = 0;
      resetTurnAudioGate();
      hasVerifiedUserSpeechInTurn = true;
      sessionManager.touchActivity();
      console.log(`[HandsFree BargeIn ${ts()}] User interrupted playback (${vadEvt.framesToSend.length} frames).`);
      for (const f of vadEvt.framesToSend) {
        sendJson(socket, buildAudioChunkMessage(encodeOutgoingPcm(f)));
      }
      return;
    }
    if (vadEvt.gated) {
      return;
    }

    if (vadEvt.speechStarted) {
      resetTurnAudioGate();
      resetTurnLoopGuard();
      hasVerifiedUserSpeechInTurn = true;
    }
    if (vadEvt.isSpeech || vadEvt.speechStarted) {
      sessionManager.touchActivity();
      noiseWatchdog.recordNoiseActivity();
    }
    if (vadEvt.speechStarted && vadEvt.preRollFrames.length > 0) {
      for (const pre of vadEvt.preRollFrames) {
        sendJson(socket, buildAudioChunkMessage(encodeOutgoingPcm(pre)));
      }
    }
    const sent = sendJson(socket, buildAudioChunkMessage(encodeOutgoingPcm(pcmInt16)));
    if (!sent) {
      // Do NOT replay speech frames across reconnect if a tool call already ran on this turn.
      if (turnMutatingCount === 0) {
        pendingWakeFrames.push(pcmInt16);
        if (pendingWakeFrames.length > MAX_WAKE_QUEUE_FRAMES) {
          pendingWakeFrames.shift();
        }
      }
      const now = Date.now();
      if (now - lastSocketRecoveryLogAt >= 2000) {
        lastSocketRecoveryLogAt = now;
        console.warn(
          `[HandsFree Recovery ${ts()}] Socket unavailable in LISTENING (readyState=${socket?.readyState ?? "none"}); buffering and reconnecting...`
        );
      }
      if (!sessionManager.manualStop && sessionManager.state === SessionState.LISTENING) {
        setupComplete = false;
        connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
      }
      return;
    }

    if (vadEvt.speechEnded) {
      sendJson(socket, buildAudioStreamEndMessage());
      console.log(`[HandsFree AudioStreamEnd ${ts()}] End-of-speech signaled.`);
    }
  };

  micSource.connect(workletNode);
  workletNode.connect(workletSinkGain);
  workletSinkGain.connect(captureCtx.destination);
  if (captureCtx.state === "suspended") {
    await captureCtx.resume().catch(() => {});
  }
}

function stopMicCapture() {
  if (workletSinkGain) {
    try {
      workletSinkGain.disconnect();
    } catch {}
    workletSinkGain = null;
  }
  if (workletNode) {
    try {
      workletNode.disconnect();
    } catch {}
    workletNode = null;
  }
  if (micSource) {
    try {
      micSource.disconnect();
    } catch {}
    micSource = null;
  }
  if (captureCtx) {
    captureCtx.close().catch(() => {});
    captureCtx = null;
  }
  if (micStream) {
    for (const track of micStream.getTracks()) {
      track.stop();
    }
    micStream = null;
  }
}

function closeActiveSocket() {
  if (!socket) return;
  const old = socket;
  socket = null;
  old.onopen = null;
  old.onmessage = null;
  old.onerror = null;
  old.onclose = null;
  try {
    old.close(1000, "Session replaced or stopped");
  } catch {
    // Ignore close errors.
  }
}

function sendExecuteToolWithTimeout(payload, timeoutMs = EXECUTE_TOOL_TIMEOUT_MS) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Tool '${payload?.name || "unknown"}' timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
  });
  return Promise.race([chrome.runtime.sendMessage(payload), timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

async function handleToolCalls(ws, epoch, functionCalls) {
  pendingToolCalls += functionCalls.length;
  vadGate.setPendingToolCalls(pendingToolCalls);

  const responses = [];
  const pendingImages = [];
  let executedUnblockedTool = false;

  try {
    for (const fc of functionCalls) {
      if (epoch !== sessionEpoch) return;
      const callId = fc.id || `${fc.name}_${Date.now()}`;
      if (cancelledCallIds.has(callId) || processedCallIds.has(callId)) {
        continue;
      }
      processedCallIds.add(callId);

      const fcName = fc.name;
      const fcArgs = fc.args || {};

      // Noise-triggered switch guard: block phantom tab-switching/opening/closing with zero verified user speech in this turn.
      if (NOISE_GUARDED_TAB_TOOLS.has(fcName) && !hasVerifiedUserSpeechInTurn && !fcArgs.confirmation_id) {
        console.warn(`[HandsFree NoiseGuard ${ts()}] Blocked ${fcName} (no verified user speech in turn).`);
        responses.push({
          id: fc.id,
          name: fcName,
          response: { ok: false, success: false, blocked: true, reason: "no_user_speech_in_turn" },
        });
        continue;
      }

      // 2-Layer Search Intent Gate: block searches triggered by noise, coughs, single words, or fragments.
      const searchCheck = evaluateSearchIntent(turnUserTranscript, fcName, fcArgs, {
        hasVerifiedUserSpeechInTurn,
        responseLanguage: activeResponseLanguage,
      });
      if (!searchCheck.allowed) {
        console.warn(
          `[HandsFree SearchGuard] Blocked non-genuine search: tool=${fcName}, transcript="${turnUserTranscript}"`
        );
        responses.push({
          id: fc.id,
          name: fcName,
          response: {
            ok: false,
            blocked: true,
            reason: "no_genuine_search_intent",
            message:
              "The audio did not contain a clear question or explicit search request (likely background noise or a fragment). Stay completely silent and do not retry.",
          },
        });
        continue;
      }

      // Phase 4: Goal handoff noise & runaway guards
      const isGoalCall =
        fcName === "delegate_complex_task" &&
        typeof fcArgs.goal_action === "string" &&
        fcArgs.goal_action.trim().length > 0;
      const goalActionNorm = isGoalCall ? fcArgs.goal_action.trim().toLowerCase() : "";
      if (isGoalCall) {
        const goalCheck = evaluateGoalStartIntent(turnUserTranscript, fcName, fcArgs, {
          hasVerifiedUserSpeechInTurn,
          responseLanguage: activeResponseLanguage,
        });
        if (!goalCheck.allowed) {
          console.warn(
            `[HandsFree GoalGuard ${ts()}] Blocked ${fcName}(goal_action=${goalActionNorm}) transcript="${turnUserTranscript}"`
          );
          responses.push({
            id: fc.id,
            name: fcName,
            response: { ok: false, blocked: true, reason: "no_genuine_goal_intent" },
          });
          continue;
        }
        if (goalActionNorm === "start" && turnGoalStartCount >= 1) {
          responses.push({
            id: fc.id,
            name: fcName,
            response: {
              ok: false,
              blocked: true,
              stopRetrying: true,
              reason: "goal_already_started_in_turn",
            },
          });
          continue;
        }
        if (goalActionNorm === "start") {
          turnGoalStartCount += 1;
        }
      }

      // Per-turn loop guard: exempt read-only tools AND emergency goal_action='stop'.
      const isReadOnly =
        READ_ONLY_LOOP_EXEMPT_TOOLS.has(fcName) || (isGoalCall && goalActionNorm === "stop");
      if (!isReadOnly && !fcArgs.confirmation_id) {
        const sig = buildTurnActionSignature(fcName, fcArgs);
        const prevCount = turnActionCounts.get(sig) || 0;
        if (prevCount >= 1 || turnMutatingCount >= MAX_MUTATING_CALLS_PER_TURN) {
          console.warn(
            `[HandsFree LoopGuard ${ts()}] Blocked repeated tool call ${fcName} (same=${prevCount}, totalMutating=${turnMutatingCount}).`
          );
          responses.push({
            id: fc.id,
            name: fcName,
            response: {
              ok: false,
              success: false,
              stopRetrying: true,
              alreadyCompleted: true,
              message: "Action already completed in this turn. Stop calling tools and wait for the user.",
            },
          });
          continue;
        }
        turnActionCounts.set(sig, prevCount + 1);
        turnMutatingCount += 1;
      }

      console.log(`[HandsFree ToolCall] ${fcName}`, fcArgs);

      let result;
      try {
        result = await sendExecuteToolWithTimeout(
          {
            type: "execute_tool",
            name: fcName,
            args: fcArgs,
          },
          EXECUTE_TOOL_TIMEOUT_MS
        );
      } catch (err) {
        result = {
          status: "error",
          success: false,
          retryable: false,
          error_code: "ERR_TIMEOUT",
          error_message: err?.message || "Failed to execute tool in Service Worker.",
        };
      }

      if (epoch !== sessionEpoch || cancelledCallIds.has(callId)) {
        continue;
      }

      executedUnblockedTool = true;

      if (
        fcName === "capture_viewport" &&
        result &&
        result.success &&
        result.data &&
        result.data.image_base64
      ) {
        const b64 = result.data.image_base64;
        const mimeType = result.data.mime_type || "image/jpeg";
        const sanitized = {
          ...result,
          status: "viewport_sent_to_vision",
          data: { ...result.data, status: "viewport_sent_to_vision" },
        };
        delete sanitized.data.image_base64;
        pendingImages.push({ b64, mimeType });
        result = sanitized;
      }

      console.log(`[HandsFree ToolResult] ${fcName}`, result?.status || "ok", `(voiceMode=${result?.voiceMode || "speak"})`);
      turnToolResults.push(result || { status: "ok", voiceMode: "speak" });
      const fr = {
        id: fc.id,
        name: fcName,
        response: result || { status: "ok" },
      };
      responses.push(fr);
    }
  } finally {
    pendingToolCalls = Math.max(0, pendingToolCalls - functionCalls.length);
    vadGate.setPendingToolCalls(pendingToolCalls);
  }

  if (epoch !== sessionEpoch || responses.length === 0) return;

  // Evaluate silent-ack gate deterministically before sending toolResponse back.
  shouldSuppressTurnAudio = computeShouldSuppressTurnAudio(turnToolResults);
  silentTurnLogged = false;
  // Pre-tool filler phase is over once toolResponse is ready.
  turnHasToolCall = false;
  awaitingConfirmationReply = turnToolResults.some(
    (r) => r && (r.requiresConfirmation || r.status === "confirmation_required")
  );
  if (!shouldSuppressTurnAudio) {
    // Allow confirmation prompts, errors, warnings, and Q&A readbacks to speak immediately.
    turnAudioHold.releaseForPostToolSpeech();
  }

  // Send toolResponse FIRST, then any captured viewport JPEG frame via realtimeInput.video.
  sendJson(ws, buildToolResponseMessage(responses));
  sessionManager.touchActivity();
  if (executedUnblockedTool) {
    resetNoiseSleepWatchdog("unblocked_tool");
  }
  for (const img of pendingImages) {
    sessionManager.visionSentInSession = true;
    sendJson(ws, buildVideoFrameMessage(img.b64, img.mimeType));
  }
}

async function handleServerMessage(ws, epoch, rawData) {
  if (epoch !== sessionEpoch) return;
  const text = rawData instanceof Blob ? await rawData.text() : rawData;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch (err) {
    console.warn(`${LOG} Failed to parse WS message:`, err);
    return;
  }

  if (msg.setupComplete !== undefined) {
    if (speculativeActive) {
      // Hold setupComplete silently in SLEEPING until Voice Lock explicitly approves.
      speculativeConnecting = false;
      speculativeSetupReady = true;
      console.log(`[HandsFree SetupComplete ${ts()}] Speculative socket ready (holding in SLEEPING pending Voice Lock)`);
      return;
    }
    speculativeConnecting = false;
    speculativeEpoch = 0;
    setupComplete = true;
    reconnectAttempts = 0;
    turnUserTranscript = "";
    resetTurnLoopGuard();
    clearReconnectTimer();
    ensureCaptureContextRunning();
    sessionManager.onSetupComplete(currentModelConfig?.wireModel);
    startSleepTimer();
    noiseWatchdog.start();
    scheduleNoiseSleepCheck(CONTINUOUS_NOISE_SLEEP_MS);
    startKeepalive();
    console.log(`[HandsFree SetupComplete ${ts()}] Connected on ${currentModelConfig?.wireModel}`);
    flushWakeAudioQueue(ws);
    return;
  }

  if (msg.sessionResumptionUpdate) {
    sessionManager.handleResumptionUpdate(msg.sessionResumptionUpdate);
  }

  if (msg.goAway) {
    console.warn(`${LOG} GoAway received:`, msg.goAway);
    sessionManager.handleGoAway(msg.goAway);
    closeActiveSocket();
    connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
    return;
  }

  if (msg.toolCallCancellation?.ids) {
    for (const id of msg.toolCallCancellation.ids) {
      cancelledCallIds.add(id);
    }
  }

  const sc = msg.serverContent;
  if (sc) {
    if (sc.interrupted === true) {
      stopPlaybackImmediately();
      resetTurnAudioGate();
      console.log(`[HandsFree BargeIn ${ts()}] Server confirmed interruption; flushed playback.`);
    }
    if (sc.inputTranscription?.text) {
      sessionManager.touchActivity();
      if (String(sc.inputTranscription.text).trim()) {
        hasVerifiedUserSpeechInTurn = true;
        appendTurnTranscript(sc.inputTranscription.text);
      }
      console.log(`[HandsFree Heard] ${sc.inputTranscription.text}`);
    }
    if (sc.outputTranscription?.text) {
      sessionManager.touchActivity();
      console.log(`[HandsFree Said] ${sc.outputTranscription.text}`);
      if (!voiceResponseEnabled) {
        const next = appendStreamingReplyText(turnReplyText, sc.outputTranscription.text);
        if (next !== turnReplyText) {
          turnReplyText = next;
          sendReplyPill(turnReplyText, { isStreaming: true, turnComplete: false });
        }
      }
    }
    if (Array.isArray(sc.modelTurn?.parts)) {
      for (const part of sc.modelTurn.parts) {
        if (part.thought) continue;
        if (!voiceResponseEnabled && typeof part.text === "string" && part.text.trim()) {
          const textChunk = sanitizeReplyText(part.text);
          if (textChunk && !sanitizeReplyText(turnReplyText).includes(textChunk)) {
            turnReplyText = appendStreamingReplyText(turnReplyText, part.text);
            sendReplyPill(turnReplyText, { isStreaming: true, turnComplete: false });
          }
        }
        const inline = part.inlineData;
        if (inline?.data && String(inline.mimeType || "").startsWith("audio/")) {
          sessionManager.touchActivity();
          if (!voiceResponseEnabled || shouldSuppressTurnAudio || (responseMode === "quiet" && turnHasToolCall)) {
            if (!silentTurnLogged) {
              silentTurnLogged = true;
              console.log(
                `[HandsFree SilentTurn ${ts()}] Suppressed audio (${!voiceResponseEnabled ? "voice response OFF" : turnHasToolCall ? "pre-tool filler" : "silent tool ack"}).`
              );
            }
            continue;
          }
          if (responseMode === "quiet" && turnAudioHold.holding) {
            const { durationMs, rms } = measurePcmChunk(inline.data, inline.mimeType);
            const gateEvt = turnAudioHold.pushChunk({
              payload: { data: inline.data, mimeType: inline.mimeType },
              durationMs,
              rms,
            });
            if (gateEvt.action === "hold") {
              continue;
            }
            if (gateEvt.action === "release") {
              for (const ch of gateEvt.chunks) {
                enqueuePcmAudio(ch.payload.data, ch.payload.mimeType);
              }
              continue;
            }
            continue;
          }
          enqueuePcmAudio(inline.data, inline.mimeType);
        }
      }
    }
    if (sc.turnComplete === true) {
      sessionManager.touchActivity();
      if (!voiceResponseEnabled && sanitizeReplyText(turnReplyText)) {
        sendReplyPill(turnReplyText, { isStreaming: false, turnComplete: true });
      }
      if (responseMode === "quiet" && voiceResponseEnabled && !shouldSuppressTurnAudio && !turnHasToolCall) {
        const endEvt = turnAudioHold.onTurnComplete();
        if (endEvt.action === "drop_blip") {
          console.log(
            `[HandsFree NoiseGate ${ts()}] Dropped tiny micro-blip (${Math.round(endEvt.droppedDurationMs)}ms, rms=${endEvt.droppedPeakRms.toFixed(4)}).`
          );
        } else if (endEvt.action === "release") {
          for (const ch of endEvt.chunks) {
            enqueuePcmAudio(ch.payload.data, ch.payload.mimeType);
          }
        }
      }
      if (isMeaningfulUserTranscript(turnUserTranscript)) {
        resetNoiseSleepWatchdog("meaningful_turn");
      }
      resetTurnAudioGate();
      hasVerifiedUserSpeechInTurn = false;
      turnUserTranscript = "";
    }
  }

  if (Array.isArray(msg.toolCall?.functionCalls) && msg.toolCall.functionCalls.length > 0) {
    sessionManager.touchActivity();
    const { droppedCount } = turnAudioHold.onToolCall();
    turnHasToolCall = true;
    stopPlaybackImmediately();
    if (droppedCount > 0) {
      console.log(
        `[HandsFree NoiseGate ${ts()}] Flushed ${droppedCount} pre-tool filler chunk(s) on toolCall.`
      );
    }
    handleToolCalls(ws, epoch, msg.toolCall.functionCalls);
  }
}

async function connectGeminiLive({ isReconnect = false, overrideConfig = null, speculative = false } = {}) {
  // Increment sessionEpoch SYNCHRONOUSLY before any await so interleaved calls never orphan sockets.
  const epoch = sessionManager.nextEpoch();
  sessionEpoch = epoch;
  if (speculative) {
    speculativeConnecting = true;
    speculativeEpoch = epoch;
    speculativeSetupReady = false;
  } else {
    isIntentionalSleepClose = false;
    speculativeActive = false;
    speculativeConnecting = false;
    speculativeEpoch = 0;
    speculativeSetupReady = false;
  }

  const cfg = overrideConfig
    ? { ...(await getConfig()), ...overrideConfig }
    : await getConfig();
  if (epoch !== sessionEpoch) return;

  const apiKey = String(cfg.geminiApiKey || "").trim();
  if (!apiKey) {
    if (speculative && speculativeEpoch === epoch) {
      speculativeActive = false;
      speculativeConnecting = false;
      speculativeEpoch = 0;
    }
    sessionManager.transitionTo(
      SessionState.ERROR,
      "missing_api_key",
      "Missing Gemini API key. Open Setup to add your key."
    );
    return;
  }

  const sleepTimeoutSec = clampSleepTimeoutSec(cfg.sleepTimeoutSec);
  sessionManager.setDeepSleepTimeoutMs(sleepTimeoutSec * 1000);
  // Respect live voiceResponseEnabled, responseMode & allowInterruption toggled mid-session
  if (lastSessionConfig && typeof lastSessionConfig.voiceResponseEnabled === "boolean") {
    voiceResponseEnabled = lastSessionConfig.voiceResponseEnabled;
  } else {
    voiceResponseEnabled = cfg.voiceResponseEnabled !== false;
  }
  if (lastSessionConfig && (lastSessionConfig.responseMode === "quiet" || lastSessionConfig.responseMode === "normal")) {
    responseMode = lastSessionConfig.responseMode;
  } else {
    responseMode = cfg.responseMode === "normal" ? "normal" : "quiet";
  }
  if (lastSessionConfig && Object.prototype.hasOwnProperty.call(lastSessionConfig, "responseLanguage")) {
    activeResponseLanguage = normalizeResponseLanguage(lastSessionConfig.responseLanguage);
  } else {
    activeResponseLanguage = normalizeResponseLanguage(cfg.responseLanguage);
  }
  const allowInterruption =
    lastSessionConfig && typeof lastSessionConfig.allowInterruption === "boolean"
      ? lastSessionConfig.allowInterruption
      : cfg.allowInterruption !== false;
  vadGate.setAllowInterruption(allowInterruption);
  applyVoiceLockConfig({
    voiceLockEnabled: cfg.voiceLockEnabled,
    voiceLockStrictness: cfg.voiceLockStrictness,
    micSensitivity: cfg.micSensitivity,
    voiceProfile: cfg.voiceProfile,
  });

  if (!isReconnect) {
    modelChain = resolveModelChain(cfg.primaryModel, cfg.fallbackModel);
    modelIndex = 0;
    reconnectAttempts = 0;
  }

  clearReconnectTimer();

  const wireModel = modelChain[modelIndex] || modelChain[0];
  currentModelConfig = resolveModelConfig(wireModel, { thinkingLevel: cfg.thinkingLevel });

  closeActiveSocket();
  stopPlaybackImmediately();
  if (playbackCtx) {
    nextPlayTime = playbackCtx.currentTime;
  } else {
    nextPlayTime = 0;
  }
  processedCallIds.clear();
  cancelledCallIds.clear();
  pendingToolCalls = 0;
  resetTurnAudioGate();
  vadGate.resetAll();
  setupComplete = false;
  usedResumptionHandle = false;

  if (!speculative) {
    sessionManager.onConnecting(currentModelConfig.wireModel);
  }
  startKeepalive();

  try {
    await startMicCapture(epoch);
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    if (speculative && speculativeEpoch === epoch) {
      speculativeActive = false;
      speculativeConnecting = false;
      speculativeEpoch = 0;
    }
    sessionManager.transitionTo(
      SessionState.ERROR,
      "mic_error",
      err?.message || "Microphone permission denied. Open Setup to grant access."
    );
    return;
  }

  if (epoch !== sessionEpoch) return;

  const snapshotRes = await fetchTabSnapshotWithTimeout(150);
  if (epoch !== sessionEpoch) return;
  const openTabsSnapshot = snapshotRes.openTabs || activeOpenTabsSnapshot || "";
  activeOpenTabsSnapshot = openTabsSnapshot;
  activeGoalSummary = snapshotRes.activeGoalSummary || "";

  const wsUrl = buildLiveWsUrl(apiKey);
  const ws = new WebSocket(wsUrl);
  socket = ws;

  ws.onopen = () => {
    if (epoch !== sessionEpoch || socket !== ws) return;
    const resumptionHandle = sessionManager.consumeHandleForReconnect();
    usedResumptionHandle = Boolean(resumptionHandle);
    const systemInstruction = buildSystemInstruction({
      graphSummary: activeContextSummary,
      activeSkillsHint,
      openTabsSnapshot,
      activeGoalSummary,
      asyncReasoning: currentModelConfig.asyncReasoning,
      responseMode,
      voiceResponseEnabled,
      responseLanguage: activeResponseLanguage,
    });
    const setupMsg = buildSetupMessage({
      model: currentModelConfig.wireModel,
      systemInstruction,
      toolDeclarations: buildFunctionDeclarations(currentModelConfig.toolBehavior),
      thinkingLevel: currentModelConfig.thinkingLevel,
      resumptionHandle,
      languageCode: cfg.languageCode || "en-US",
      voiceName: cfg.voiceName || "",
      allowInterruption,
    });
    sendJson(ws, setupMsg);
  };

  ws.onmessage = (event) => {
    if (epoch !== sessionEpoch || socket !== ws) return;
    handleServerMessage(ws, epoch, event.data);
  };

  ws.onerror = () => {
    if (epoch !== sessionEpoch || socket !== ws) return;
    if (isIntentionalSleepClose || speculativeActive || sessionManager.state === SessionState.SLEEPING) return;
    // Handled in onclose with fallback/classification logic.
  };

  ws.onclose = (event) => {
    if (epoch !== sessionEpoch || socket !== ws) return;
    if (speculativeActive) {
      speculativeActive = false;
      speculativeConnecting = false;
      speculativeEpoch = 0;
      speculativeSetupReady = false;
      socket = null;
      return;
    }
    if (isIntentionalSleepClose || sessionManager.state === SessionState.SLEEPING) return;
    socket = null;

    // Stale resumption handle recovery: small delay before retrying a fresh session.
    if (!setupComplete && usedResumptionHandle) {
      console.warn(
        `[HandsFree Wake ${ts()}] Resumption handle rejected (code=${event.code}); clearing handle and retrying fresh session in ${RETRY_DELAY_MS}ms.`
      );
      sessionManager.lastHandle = null;
      usedResumptionHandle = false;
      clearReconnectTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (epoch === sessionEpoch && !sessionManager.manualStop) {
          connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
        }
      }, RETRY_DELAY_MS);
      return;
    }

    // Retry once on fallbackModel if handshake failed before setupComplete.
    if (!setupComplete && modelIndex + 1 < modelChain.length) {
      console.warn(
        `${LOG} ${currentModelConfig.wireModel} failed before setupComplete (code=${event.code}); falling back to ${modelChain[modelIndex + 1]} in ${RETRY_DELAY_MS}ms`
      );
      modelIndex += 1;
      clearReconnectTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (epoch === sessionEpoch && !sessionManager.manualStop) {
          connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
        }
      }, RETRY_DELAY_MS);
      return;
    }

    const decision = resolveWsCloseAction({
      code: event.code,
      reason: event.reason,
      currentState: sessionManager.state,
      isIntentionalSleepClose,
      manualStop: sessionManager.manualStop,
      muted: sessionManager.muted,
    });
    if (decision.action === "ignore") {
      return;
    }
    if (decision.action === "sleep") {
      enterSleepMode(decision.sleepReason || "unexpected_ws_close");
      return;
    }
    if (decision.action === "reconnect") {
      const delayMs = computeReconnectDelay(reconnectAttempts);
      if (delayMs === null) {
        console.warn(`[HandsFree Reconnect ${ts()}] Max reconnect attempts reached; entering SLEEPING standby.`);
        enterSleepMode("max_reconnects_fallback");
        return;
      }
      reconnectAttempts += 1;
      sessionManager.wsReconnects += 1;
      sessionManager.transitionTo(SessionState.RECONNECTING, decision.info.kind);
      console.log(`[HandsFree Reconnect ${ts()}] Attempt ${reconnectAttempts} in ${delayMs}ms...`);
      clearReconnectTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (epoch === sessionEpoch && !sessionManager.manualStop) {
          connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
        }
      }, delayMs);
      return;
    }
    if (decision.action === "error") {
      clearReconnectTimer();
      stopKeepalive();
      stopSleepTimer();
      stopPlaybackImmediately();
      stopMicCapture();
      sessionManager.transitionTo(SessionState.ERROR, decision.info.kind, decision.info.message);
      return;
    }
    clearReconnectTimer();
    stopKeepalive();
    stopSleepTimer();
    stopPlaybackImmediately();
    stopMicCapture();
    sessionManager.transitionTo(SessionState.IDLE, decision.info?.kind || "ws_close");
  };
}

function stopSession({ sleep = false } = {}) {
  if (sleep) {
    enterSleepMode(sessionManager.muted ? "muted_standby" : "enter_sleep");
    return;
  }
  isIntentionalSleepClose = false;
  clearReconnectTimer();
  reconnectAttempts = 0;
  stopKeepalive();
  stopSleepTimer();
  stopNoiseSleepTimer();
  noiseWatchdog.reset();
  sessionEpoch = sessionManager.nextEpoch();
  setupComplete = false;
  sleepingPreRoll = [];
  pendingWakeFrames = [];
  wakeSpeechEndedDuringConnect = false;
  speculativeActive = false;
  speculativeConnecting = false;
  speculativeEpoch = 0;
  speculativeSetupReady = false;
  awaitingConfirmationReply = false;
  hasVerifiedUserSpeechInTurn = false;
  turnUserTranscript = "";
  resetWakeVerification();
  voiceLockGate.reset();
  closeActiveSocket();
  stopPlaybackImmediately();
  stopMicCapture();
  vadGate.resetAll();
  sessionManager.stopListening();
}

let lastSessionConfig = null;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen") {
    return false;
  }

  if (message.type === "OFFSCREEN_START") {
    if (message.contextSummary) activeContextSummary = message.contextSummary;
    if (message.activeSkillsHint) activeSkillsHint = message.activeSkillsHint;
    if (typeof message.openTabsSnapshot === "string") {
      activeOpenTabsSnapshot = message.openTabsSnapshot;
    }
    if (typeof message.activeGoalSummary === "string") {
      activeGoalSummary = message.activeGoalSummary;
    }
    if (typeof message.browserAudioPlaying === "boolean") {
      vadGate.setBrowserAudioPlaying(message.browserAudioPlaying);
    }
    const apiKey = String(message.config?.geminiApiKey || message.apiKey || "").trim();
    lastSessionConfig = { ...(message.config || {}), geminiApiKey: apiKey };
    console.log(
      `[HandsFree Start ${ts()}] OFFSCREEN_START voiceLockEnabled=${lastSessionConfig.voiceLockEnabled}, profile=${lastSessionConfig.voiceProfile ? `${lastSessionConfig.voiceProfile.voicedFrameCount || 0}f` : "none"}`
    );
    connectGeminiLive({ isReconnect: false, overrideConfig: lastSessionConfig })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "OFFSCREEN_GET_STATE") {
    sendResponse({
      state: sessionManager.state,
      muted: sessionManager.muted,
      model: sessionManager.activeModel,
      error: sessionManager.lastError,
      reason: "",
    });
    return false;
  }

  if (message.type === "OFFSCREEN_STOP") {
    stopSession({ sleep: Boolean(message.sleep) });
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "OFFSCREEN_SET_MUTE") {
    const nextMuted = Boolean(message.muted);
    sessionManager.setMuted(nextMuted);
    if (nextMuted) {
      if (sessionManager.state !== SessionState.IDLE && sessionManager.state !== SessionState.ERROR) {
        startKeepalive();
      }
    } else if (
      !sessionManager.manualStop &&
      sessionManager.state !== SessionState.IDLE &&
      sessionManager.state !== SessionState.ERROR
    ) {
      if (
        sessionManager.state === SessionState.SLEEPING ||
        !socket ||
        socket.readyState !== WebSocket.OPEN
      ) {
        console.log(`[HandsFree Mute ${ts()}] Unmuted from ${sessionManager.state} -> reconnecting...`);
        isIntentionalSleepClose = false;
        sessionManager.wake();
        connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
      } else {
        sessionManager.touchActivity();
      }
    }
    sendResponse({ ok: true, muted: sessionManager.muted });
    return false;
  }

  if (message.type === "OFFSCREEN_SET_VOICE_RESPONSE") {
    voiceResponseEnabled = Boolean(message.enabled);
    if (lastSessionConfig) {
      lastSessionConfig.voiceResponseEnabled = voiceResponseEnabled;
    } else {
      lastSessionConfig = { voiceResponseEnabled };
    }
    if (!voiceResponseEnabled) {
      stopPlaybackImmediately();
    }
    console.log(`[HandsFree VoiceResponse ${ts()}] ${voiceResponseEnabled ? "ON" : "OFF (silent background execution)"}`);
    sendResponse({ ok: true, voiceResponseEnabled });
    return false;
  }

  if (message.type === "OFFSCREEN_UPDATE_CONFIG") {
    const patch = message.config || {};
    lastSessionConfig = { ...(lastSessionConfig || {}), ...patch };
    if (typeof patch.voiceResponseEnabled === "boolean") {
      voiceResponseEnabled = patch.voiceResponseEnabled;
      if (!voiceResponseEnabled) stopPlaybackImmediately();
    }
    if (patch.responseMode === "quiet" || patch.responseMode === "normal") {
      const changed = responseMode !== patch.responseMode;
      responseMode = patch.responseMode;
      resetTurnAudioGate();
      console.log(`[HandsFree QuietMode ${ts()}] responseMode -> ${responseMode}`);
      if (
        changed &&
        socket &&
        socket.readyState === WebSocket.OPEN &&
        !vadGate.isModelSpeaking &&
        pendingToolCalls === 0
      ) {
        closeActiveSocket();
        connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, "responseLanguage")) {
      const nextLang = normalizeResponseLanguage(patch.responseLanguage);
      const changed = activeResponseLanguage !== nextLang;
      activeResponseLanguage = nextLang;
      lastSessionConfig.responseLanguage = nextLang;
      console.log(`[HandsFree Language ${ts()}] responseLanguage -> ${activeResponseLanguage}`);
      if (
        changed &&
        sessionManager.state === SessionState.LISTENING &&
        socket &&
        socket.readyState === WebSocket.OPEN &&
        !vadGate.isModelSpeaking &&
        pendingToolCalls === 0
      ) {
        closeActiveSocket();
        connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
      }
    }
    if (typeof patch.allowInterruption === "boolean") {
      const nextVal = patch.allowInterruption;
      vadGate.setAllowInterruption(nextVal);
      console.log(`[HandsFree BargeIn ${ts()}] allowInterruption -> ${nextVal}`);
      // Smoothly reconnect with saved resumption handle so server-side activityHandling updates.
      if (
        socket &&
        socket.readyState === WebSocket.OPEN &&
        !vadGate.isModelSpeaking &&
        pendingToolCalls === 0
      ) {
        closeActiveSocket();
        connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
      }
    }
    const hasLockChange =
      typeof patch.voiceLockEnabled === "boolean" ||
      typeof patch.voiceLockStrictness === "string" ||
      Object.prototype.hasOwnProperty.call(patch, "voiceProfile");
    const hasSensChange = typeof patch.micSensitivity === "string" && patch.micSensitivity.length > 0;
    if (hasLockChange) {
      applyVoiceLockConfig(patch);
      console.log(
        `[HandsFree VoiceLock ${ts()}] Config updated (lock=${voiceLockEnabled}, strictness=${voiceLockStrictness}, micSensitivity=${micSensitivity}, profile=${voiceProfile ? `${voiceProfile.voicedFrameCount || 0}f` : "none"})`
      );
    } else if (hasSensChange) {
      micSensitivity = normalizeMicSensitivity(patch.micSensitivity);
      vadGate.setSensitivity(micSensitivity);
      logVoiceConfig();
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "GOAL_CHECKPOINT_EVENT") {
    // Do NOT duplicate Reply Pill when voiceResponseEnabled is false (Goal Pill already shows full details)
    // and do NOT force-wake a sleeping WebSocket.
    if (voiceResponseEnabled && sessionManager.state === SessionState.LISTENING) {
      console.log(
        `[HandsFree GoalCheckpoint ${ts()}] status=${message.status} msg="${String(message.question || message.message || "").slice(0, 120)}"`
      );
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "OFFSCREEN_MEDIA_STATE") {
    const playing = Boolean(message.browserAudioPlaying);
    if (vadGate.browserAudioPlaying !== playing) {
      vadGate.setBrowserAudioPlaying(playing);
      console.log(
        `[HandsFree MediaState ${ts()}] browserAudioPlaying=${playing}, playbackActive=${vadGate.isPlaybackActive()}`
      );
    }
    sendResponse({ ok: true, browserAudioPlaying: playing });
    return false;
  }

  if (message.type === "OFFSCREEN_PRODUCTIVE_ACTIVITY") {
    if (sessionManager.state === SessionState.LISTENING) {
      resetNoiseSleepWatchdog(message.reason || "productive_activity");
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "OFFSCREEN_CONTEXT_UPDATE") {
    activeContextSummary = String(message.contextSummary || "");
    activeSkillsHint = String(message.activeSkillsHint || "");
    const contextText = String(message.contextText || "").trim();
    if (
      contextText &&
      setupComplete &&
      !vadGate.isModelSpeaking &&
      pendingToolCalls === 0 &&
      socket &&
      socket.readyState === WebSocket.OPEN
    ) {
      sendJson(socket, buildClientContentMessage(contextText));
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "OFFSCREEN_JOB_COMPLETE") {
    const notice = String(message.text || "").trim();
    if (
      notice &&
      setupComplete &&
      !vadGate.isModelSpeaking &&
      pendingToolCalls === 0 &&
      socket &&
      socket.readyState === WebSocket.OPEN
    ) {
      sendJson(socket, buildClientContentMessage(notice, true));
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
