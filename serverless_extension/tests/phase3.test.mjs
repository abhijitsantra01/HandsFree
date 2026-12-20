import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { getConfig, saveConfig } from "../core/config.js";
import {
  resolveModelChain,
  resolveModelConfig,
  toWireModelName,
} from "../voice/model_catalog.js";
import {
  FRAME_SAMPLES,
  PRE_ROLL_FRAMES,
  VadGate,
} from "../voice/vad_gate.js";
import {
  BACKOFF_DELAYS_MS,
  DEFAULT_DEEP_SLEEP_TIMEOUT_MS,
  MAX_RECONNECT_ATTEMPTS,
  SessionManager,
  SessionState,
  classifyCloseEvent,
  computeReconnectDelay,
  computeShouldSuppressTurnAudio,
} from "../voice/session_manager.js";
import {
  buildAudioChunkMessage,
  buildAudioStreamEndMessage,
  buildLiveWsUrl,
  buildSetupMessage,
  buildSystemInstruction,
  buildToolResponseMessage,
  buildVideoFrameMessage,
  downsampleFloat32,
  float32ToPcm16,
  parsePcmRate,
  pcm16ToFloat32,
} from "../voice/live_protocol.js";
import { buildFunctionDeclarations } from "../voice/tool_registry.js";

test("model_catalog resolves primary/fallback chain and thinkingLevel behavior", () => {
  assert.deepEqual(resolveModelChain(), ["models/gemini-4-live", "models/gemini-3.8-live"]);
  assert.equal(toWireModelName("4-live"), "models/gemini-4-live");
  assert.equal(toWireModelName("models/gemini-3.8-live"), "models/gemini-3.8-live");

  const fast = resolveModelConfig("models/gemini-4-live", { thinkingLevel: "minimal" });
  assert.equal(fast.toolBehavior, "BLOCKING");
  assert.equal(fast.asyncReasoning, false);
  assert.equal(fast.thinkingLevel, "minimal");

  const thinking = resolveModelConfig("models/gemini-4-live", { thinkingLevel: "low" });
  assert.equal(thinking.toolBehavior, "NON_BLOCKING");
  assert.equal(thinking.asyncReasoning, true);

  const fallback = resolveModelConfig("models/gemini-3.8-live", { thinkingLevel: "high" });
  assert.equal(fallback.thinkingLevel, null);
  assert.equal(fallback.toolBehavior, "BLOCKING");
});

test("live_protocol builds valid setup, audio, video, toolResponse, and PCM conversions", () => {
  const url = buildLiveWsUrl("AIzaTest+Key");
  assert.ok(url.startsWith("wss://generativelanguage.googleapis.com/ws/"));
  assert.ok(url.includes("key=AIzaTest%2BKey"));

  const decls = buildFunctionDeclarations("BLOCKING");
  const setup = buildSetupMessage({
    model: "models/gemini-4-live",
    systemInstruction: buildSystemInstruction({
      graphSummary: "2 tabs",
      activeSkillsHint: "[yt_minimize]",
    }),
    toolDeclarations: decls,
    thinkingLevel: "minimal",
    resumptionHandle: "handle_abc",
  });

  assert.equal(setup.setup.model, "models/gemini-4-live");
  assert.deepEqual(setup.setup.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(setup.setup.generationConfig.thinkingConfig, undefined);
  assert.equal(setup.setup.enableAffectiveDialog, undefined);
  assert.equal(setup.setup.proactiveAudio, undefined);
  assert.equal(setup.setup.tools[0].functionDeclarations.length, 28);
  assert.deepEqual(setup.setup.contextWindowCompression, { slidingWindow: {} });
  assert.deepEqual(setup.setup.sessionResumption, { handle: "handle_abc" });
  assert.deepEqual(setup.setup.inputAudioTranscription, {});
  assert.deepEqual(setup.setup.outputAudioTranscription, {});

  assert.deepEqual(buildAudioChunkMessage("AAAA"), {
    realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AAAA" } },
  });
  assert.deepEqual(buildVideoFrameMessage("BBBB"), {
    realtimeInput: { video: { mimeType: "image/jpeg", data: "BBBB" } },
  });
  assert.deepEqual(buildToolResponseMessage([{ id: "1", name: "get_tab_count", response: { ok: true } }]), {
    toolResponse: {
      functionResponses: [{ id: "1", name: "get_tab_count", response: { ok: true } }],
    },
  });

  assert.equal(parsePcmRate("audio/pcm;rate=24000"), 24000);
  const f48k = new Float32Array(48000).fill(0.5);
  const f16k = downsampleFloat32(f48k, 48000, 16000);
  assert.equal(f16k.length, 16000);

  const pcm = float32ToPcm16(new Float32Array([-1, 0, 0.5, 1]));
  const roundTrip = pcm16ToFloat32(pcm);
  assert.ok(Math.abs(roundTrip[0] - -1) < 0.001);
  assert.ok(Math.abs(roundTrip[1]) < 0.001);
  assert.ok(Math.abs(roundTrip[2] - 0.5) < 0.001);
  assert.ok(Math.abs(roundTrip[3] - 1) < 0.001);
});

test("VadGate buffers 16 pre-roll frames and gates mic during playback, 600ms tail, and tool calls", () => {
  let now = 1000;
  const silent = new Int16Array(FRAME_SAMPLES);
  const loud = new Int16Array(FRAME_SAMPLES).fill(8000);

  const vad = new VadGate({
    threshold: 0.05,
    hangoverMs: 400,
    preRollFrames: PRE_ROLL_FRAMES,
    playbackTailMs: 220,
    timeFn: () => now,
  });

  // Push 20 silent frames; pre-roll must cap at 16
  for (let i = 0; i < 20; i += 1) {
    now += 32;
    const ev = vad.processFrame(silent);
    assert.equal(ev.gated, false);
    assert.equal(ev.isSpeech, false);
  }
  now += 32;
  const startEv = vad.processFrame(loud);
  assert.equal(startEv.speechStarted, true);
  assert.equal(startEv.preRollFrames.length, 16);

  // Echo gate while model is speaking
  vad.setModelSpeaking(true, now);
  assert.equal(vad.processFrame(loud, now).gated, true);

  // Echo gate during 220ms post-playback tail
  vad.setModelSpeaking(false, now);
  assert.equal(vad.processFrame(loud, now + 100).gated, true);
  assert.equal(vad.processFrame(loud, now + 219).gated, true);
  assert.equal(vad.processFrame(loud, now + 221).gated, false);

  // Echo gate while tool call is in flight
  vad.setPendingToolCalls(1);
  assert.equal(vad.processFrame(loud, now + 700).gated, true);
  vad.setPendingToolCalls(0);
  assert.equal(vad.processFrame(loud, now + 700).gated, false);

  // resetAll clears speaking, tail, pendingToolCalls, and speech flags cleanly
  vad.setModelSpeaking(true, now + 700);
  vad.setPendingToolCalls(2);
  vad.resetAll(now + 700);
  assert.equal(vad.isModelSpeaking, false);
  assert.equal(vad.micResumeAt, 0);
  assert.equal(vad.pendingToolCalls, 0);
  assert.equal(vad.inSpeech, false);
});

test("VadGate emits speechEnded for audioStreamEnd signaling", () => {
  let now = 1000;
  const silent = new Int16Array(FRAME_SAMPLES);
  const loud = new Int16Array(FRAME_SAMPLES).fill(8000);
  const vad = new VadGate({
    threshold: 0.05,
    hangoverMs: 380,
    timeFn: () => now,
  });

  assert.equal(vad.processFrame(loud, (now += 32)).speechStarted, true);
  assert.equal(vad.processFrame(silent, (now += 200)).speechEnded, false);
  const endEvt = vad.processFrame(silent, (now += 200));
  assert.equal(endEvt.speechEnded, true);
  assert.deepEqual(buildAudioStreamEndMessage(), {
    realtimeInput: { audioStreamEnd: true },
  });
});

test("SessionManager transitions and classifyCloseEvent handle 1000, 1008, auth, and transient closes", () => {
  const states = [];
  const sm = new SessionManager({ onStateChange: (s) => states.push(s.state) });

  assert.equal(sm.state, SessionState.IDLE);
  sm.onConnecting("models/gemini-4-live");
  assert.equal(sm.state, SessionState.CONNECTING);
  sm.onSetupComplete("models/gemini-4-live");
  assert.equal(sm.state, SessionState.LISTENING);
  sm.enterSleep();
  assert.equal(sm.state, SessionState.SLEEPING);
  sm.enterStandby();
  assert.equal(sm.state, SessionState.STANDBY);

  assert.equal(classifyCloseEvent(1000).nextState, SessionState.IDLE);
  assert.equal(classifyCloseEvent(1008, "Session idle timeout").nextState, SessionState.STANDBY);
  assert.equal(classifyCloseEvent(1008, "Session idle timeout").shouldReconnect, false);
  assert.equal(classifyCloseEvent(4001, "Invalid API key").nextState, SessionState.ERROR);
  assert.equal(classifyCloseEvent(1006, "Abnormal closure").nextState, SessionState.RECONNECTING);
  assert.equal(classifyCloseEvent(1006, "Abnormal closure").shouldReconnect, true);
  assert.ok(states.length >= 4);
});

test("manifest.json declares debugger in permissions (not optional_permissions)", async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const manifestPath = path.resolve(__dirname, "../manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.ok(Array.isArray(manifest.permissions));
  assert.ok(manifest.permissions.includes("debugger"));
  assert.equal(manifest.optional_permissions, undefined);
});

test("saveConfig -> getConfig -> OFFSCREEN_START key resolution clears stale error state", async () => {
  const store = {};
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of keys) {
            if (k in store) out[k] = store[k];
          }
          return out;
        },
        async set(patch) {
          Object.assign(store, patch);
        },
      },
    },
  };

  try {
    await saveConfig({ geminiApiKey: "  AIzaTestKey123  " });
    const cfg = await getConfig();
    const apiKey = String(cfg.geminiApiKey || "").trim();
    assert.equal(apiKey, "AIzaTestKey123");

    // Simulate OFFSCREEN_START payload built by background.js and consumed by offscreen.js
    const msg = {
      target: "offscreen",
      type: "OFFSCREEN_START",
      config: { ...cfg, geminiApiKey: apiKey },
      apiKey,
    };
    const resolvedKey = String(msg.config?.geminiApiKey || msg.apiKey || "").trim();
    assert.equal(resolvedKey, "AIzaTestKey123");

    // Simulate error state clearing once non-empty key is saved
    const sm = new SessionManager();
    sm.transitionTo(SessionState.ERROR, "missing_api_key", "Missing Gemini API key.");
    assert.equal(sm.state, SessionState.ERROR);
    if (resolvedKey && sm.state === SessionState.ERROR) {
      sm.transitionTo(SessionState.IDLE, "api_key_saved");
    }
    assert.equal(sm.state, SessionState.IDLE);
    assert.equal(sm.lastError, null);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("inactivity timeout (15s) and enter_sleep transition listening -> sleeping; manual stop blocks auto-wake", () => {
  assert.equal(DEFAULT_DEEP_SLEEP_TIMEOUT_MS, 15000);
  let now = 10000;
  const sm = new SessionManager({
    timeFn: () => now,
  });

  sm.onConnecting("models/gemini-4-live");
  sm.onSetupComplete("models/gemini-4-live");
  assert.equal(sm.state, SessionState.LISTENING);
  assert.equal(sm.shouldEnterSleep(now + 14999), false);
  assert.equal(sm.shouldEnterSleep(now + 15000), true);

  // Activity resets the 15s countdown
  sm.touchActivity(now + 10000);
  assert.equal(sm.shouldEnterSleep(now + 24999), false);
  assert.equal(sm.shouldEnterSleep(now + 25000), true);

  sm.enterSleep("inactivity_timeout");
  assert.equal(sm.state, SessionState.SLEEPING);
  assert.equal(sm.manualStop, false);

  // Manual stop sets manualStop = true and transitions to idle
  sm.stopListening();
  assert.equal(sm.state, SessionState.IDLE);
  assert.equal(sm.manualStop, true);
  assert.equal(sm.shouldEnterSleep(now + 60000), false);
});

test("computeShouldSuppressTurnAudio suppresses only pure successful silent turns", () => {
  assert.equal(computeShouldSuppressTurnAudio([]), false);
  assert.equal(
    computeShouldSuppressTurnAudio([{ status: "ok", voiceMode: "silent" }]),
    true
  );
  assert.equal(
    computeShouldSuppressTurnAudio([
      { status: "ok", voiceMode: "silent" },
      { status: "ok", voiceMode: "silent" },
    ]),
    true
  );
  assert.equal(
    computeShouldSuppressTurnAudio([
      { status: "ok", voiceMode: "silent" },
      { status: "ok", voiceMode: "speak" },
    ]),
    false
  );
  assert.equal(
    computeShouldSuppressTurnAudio([{ status: "ok", voiceMode: "brief" }]),
    false
  );
  assert.equal(
    computeShouldSuppressTurnAudio([
      { status: "error", success: false, voiceMode: "silent" },
    ]),
    false
  );
  assert.equal(
    computeShouldSuppressTurnAudio([
      { status: "confirmation_required", requiresConfirmation: true, voiceMode: "silent" },
    ]),
    false
  );
});

test("VadGate.processWakeFrame ignores brief clicks and wakes on sustained speech with pre-roll + onset frames", () => {
  let now = 1000;
  const silent = new Int16Array(FRAME_SAMPLES);
  const loud = new Int16Array(FRAME_SAMPLES).fill(8000);

  const vad = new VadGate({
    threshold: 0.05,
    wakeConsecutiveFrames: 3,
    preRollFrames: PRE_ROLL_FRAMES,
    timeFn: () => now,
  });

  // Fill 16-frame pre-roll ring with silence
  for (let i = 0; i < 18; i += 1) {
    now += 32;
    assert.equal(vad.processWakeFrame(silent, now).wakeTriggered, false);
  }

  // Brief 2-frame click followed by silence must NOT wake
  assert.equal(vad.processWakeFrame(loud, (now += 32)).wakeTriggered, false);
  assert.equal(vad.processWakeFrame(loud, (now += 32)).wakeTriggered, false);
  assert.equal(vad.processWakeFrame(silent, (now += 32)).wakeTriggered, false);

  // Sustained 3-frame speech MUST wake with 16 pre-roll + 3 onset = 19 frames
  assert.equal(vad.processWakeFrame(loud, (now += 32)).wakeTriggered, false);
  assert.equal(vad.processWakeFrame(loud, (now += 32)).wakeTriggered, false);
  const wakeEvt = vad.processWakeFrame(loud, (now += 32));
  assert.equal(wakeEvt.wakeTriggered, true);
  assert.equal(wakeEvt.frames.length, 19);
});

test("computeReconnectDelay applies exponential backoff and caps at 5 attempts", () => {
  assert.deepEqual(BACKOFF_DELAYS_MS, [1000, 2000, 4000, 8000, 15000]);
  assert.equal(MAX_RECONNECT_ATTEMPTS, 5);
  assert.equal(computeReconnectDelay(0), 1000);
  assert.equal(computeReconnectDelay(1), 2000);
  assert.equal(computeReconnectDelay(2), 4000);
  assert.equal(computeReconnectDelay(3), 8000);
  assert.equal(computeReconnectDelay(4), 15000);
  assert.equal(computeReconnectDelay(5), null);
  assert.equal(computeReconnectDelay(99), null);
});
