/**
 * SkyDiveLite Serverless — Offscreen Gemini Live Audio & Tool Bridge Engine
 * Direct browser port of backend/voice/gemini_live_client.py.
 */

import { clampSleepTimeoutSec, getConfig } from "./core/config.js";
import { resolveModelChain, resolveModelConfig } from "./voice/model_catalog.js";
import { VadGate } from "./voice/vad_gate.js";
import {
  SessionManager,
  SessionState,
  computeReconnectDelay,
  computeShouldSuppressTurnAudio,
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
  parsePcmRate,
  pcm16ToFloat32,
} from "./voice/live_protocol.js";

const LOG = "[SkyDiveLite:Offscreen]";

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

// Playback state (24 kHz gapless output)
let playbackCtx = null;
let nextPlayTime = 0;
const activeSources = new Set();

// Tool deduplication & cancellation
const processedCallIds = new Set();
const cancelledCallIds = new Set();
let pendingToolCalls = 0;

// Deterministic silent-ack audio suppression for routine micro-action turns
let voiceResponseEnabled = true;
let turnToolResults = [];
let shouldSuppressTurnAudio = false;
let silentTurnLogged = false;

function resetTurnAudioGate() {
  turnToolResults = [];
  shouldSuppressTurnAudio = false;
  silentTurnLogged = false;
}

// Sleep & auto-wake state (keeps mic + local VAD running with zero WS traffic)
const MAX_WAKE_QUEUE_FRAMES = 160; // ~5 seconds @ 32 ms/frame
const KEEPALIVE_INTERVAL_MS = 20000;
const RETRY_DELAY_MS = 250;
let wakeAudioQueue = [];
let wakeSpeechEndedDuringConnect = false;
let usedResumptionHandle = false;
let sleepCheckTimer = null;
let keepaliveTimer = null;
let reconnectTimer = null;
let reconnectAttempts = 0;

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
  // Only keep SW warm while actively listening/connecting/reconnecting (NOT while sleeping or idle).
  keepaliveTimer = setInterval(() => {
    const st = sessionManager.state;
    if (
      st === SessionState.LISTENING ||
      st === SessionState.CONNECTING ||
      st === SessionState.RECONNECTING
    ) {
      chrome.runtime.sendMessage({ type: "OFFSCREEN_KEEPALIVE" }).catch(() => {});
    }
  }, KEEPALIVE_INTERVAL_MS);
}

function stopKeepalive() {
  if (keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

const vadGate = new VadGate();
const sessionManager = new SessionManager({
  onStateChange: (info) => {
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

function stopPlaybackImmediately() {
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
  const ctx = await ensurePlaybackContext();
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
  nextPlayTime = startAt + buffer.duration;
  activeSources.add(source);
  vadGate.setModelSpeaking(true);

  source.onended = () => {
    activeSources.delete(source);
    if (activeSources.size === 0) {
      vadGate.setModelSpeaking(false);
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

function startSleepTimer() {
  stopSleepTimer();
  sleepCheckTimer = setInterval(() => {
    if (
      sessionManager.state === SessionState.LISTENING &&
      pendingToolCalls === 0 &&
      !vadGate.isModelSpeaking &&
      sessionManager.shouldEnterSleep()
    ) {
      enterSleepMode("inactivity_timeout");
    }
  }, 1000);
}

function enterSleepMode(reason = "enter_sleep") {
  clearReconnectTimer();
  stopSleepTimer();
  stopKeepalive();
  sessionEpoch = sessionManager.nextEpoch();
  setupComplete = false;
  closeActiveSocket();
  stopPlaybackImmediately();
  if (playbackCtx && playbackCtx.state === "running") {
    playbackCtx.suspend().catch(() => {});
  }
  vadGate.resetAll();
  pendingToolCalls = 0;
  wakeAudioQueue = [];
  wakeSpeechEndedDuringConnect = false;
  sessionManager.enterSleep(reason);
  console.log(`[SkyDive Sleep ${ts()}] Entered zero-token SLEEP (${reason}); listening locally for wake speech.`);
}

function flushWakeAudioQueue(ws) {
  if (wakeAudioQueue.length === 0) return;
  const frames = wakeAudioQueue.slice();
  const endedDuringConnect = wakeSpeechEndedDuringConnect;
  wakeAudioQueue = [];
  wakeSpeechEndedDuringConnect = false;
  for (const frame of frames) {
    sendJson(ws, buildAudioChunkMessage(bytesToBase64(frame)));
  }
  console.log(
    `[SkyDive FlushedWakeFrames ${ts()}] Flushed ${frames.length} frame(s)` +
      (endedDuringConnect ? " + audioStreamEnd" : "")
  );
  if (endedDuringConnect) {
    sendJson(ws, buildAudioStreamEndMessage());
    console.log(`[SkyDive AudioStreamEnd ${ts()}] Sent immediately after wake flush.`);
  }
}

async function startMicCapture(epoch) {
  if (micStream && workletNode) return;
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  if (epoch !== sessionEpoch && sessionManager.state === SessionState.IDLE) {
    stopMicCapture();
    return;
  }

  captureCtx = new AudioContext();
  await captureCtx.audioWorklet.addModule(chrome.runtime.getURL("pcm_worklet.js"));
  micSource = captureCtx.createMediaStreamSource(micStream);
  workletNode = new AudioWorkletNode(captureCtx, "pcm-capture-processor");

  // IMPORTANT: Never capture `epoch` in this closure — always read live sessionManager.state & setupComplete
  // so waking from sleep never silently drops mic frames due to a stale epoch check.
  workletNode.port.onmessage = (event) => {
    if (sessionManager.muted) {
      return;
    }
    const frameBuf = event.data;
    const pcmInt16 = new Int16Array(frameBuf);

    // Zero-token sleep mode: run local VAD only, zero WebSocket traffic.
    if (sessionManager.state === SessionState.SLEEPING) {
      const wakeEvt = vadGate.processWakeFrame(pcmInt16);
      if (wakeEvt.wakeTriggered && !sessionManager.manualStop) {
        wakeAudioQueue = wakeEvt.frames.slice(-MAX_WAKE_QUEUE_FRAMES);
        wakeSpeechEndedDuringConnect = false;
        console.log(
          `[SkyDive Wake ${ts()}] Speech detected (${wakeEvt.frames.length} onset+preroll frames) -> reconnecting...`
        );
        sessionManager.wake();
        connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
      }
      return;
    }

    // While reconnecting / awaiting setupComplete, buffer wake speech so nothing is clipped.
    if (!setupComplete) {
      if (
        sessionManager.state === SessionState.CONNECTING ||
        sessionManager.state === SessionState.RECONNECTING
      ) {
        const vadEvt = vadGate.processFrame(pcmInt16);
        if (!vadEvt.gated) {
          wakeAudioQueue.push(pcmInt16);
          if (wakeAudioQueue.length > MAX_WAKE_QUEUE_FRAMES) {
            wakeAudioQueue.shift();
          }
          if (vadEvt.speechEnded) {
            wakeSpeechEndedDuringConnect = true;
          }
        }
      }
      return;
    }

    const vadEvt = vadGate.processFrame(pcmInt16);
    if (vadEvt.gated) {
      return;
    }

    if (vadEvt.speechStarted) {
      resetTurnAudioGate();
    }
    if (vadEvt.isSpeech || vadEvt.speechStarted) {
      sessionManager.touchActivity();
    }
    if (vadEvt.speechStarted && vadEvt.preRollFrames.length > 0) {
      for (const pre of vadEvt.preRollFrames) {
        sendJson(socket, buildAudioChunkMessage(bytesToBase64(pre)));
      }
    }
    sendJson(socket, buildAudioChunkMessage(bytesToBase64(pcmInt16)));

    if (vadEvt.speechEnded) {
      sendJson(socket, buildAudioStreamEndMessage());
      console.log(`[SkyDive AudioStreamEnd ${ts()}] End-of-speech signaled.`);
    }
  };

  micSource.connect(workletNode);
}

function stopMicCapture() {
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

async function handleToolCalls(ws, epoch, functionCalls) {
  pendingToolCalls += functionCalls.length;
  vadGate.setPendingToolCalls(pendingToolCalls);

  const responses = [];
  const pendingImages = [];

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
      console.log(`[SkyDive ToolCall] ${fcName}`, fcArgs);

      let result;
      try {
        result = await chrome.runtime.sendMessage({
          type: "execute_tool",
          name: fcName,
          args: fcArgs,
        });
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

      console.log(`[SkyDive ToolResult] ${fcName}`, result?.status || "ok", `(voiceMode=${result?.voiceMode || "speak"})`);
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

  // Send toolResponse FIRST, then any captured viewport JPEG frame via realtimeInput.video.
  sendJson(ws, buildToolResponseMessage(responses));
  sessionManager.touchActivity();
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
    setupComplete = true;
    reconnectAttempts = 0;
    clearReconnectTimer();
    sessionManager.onSetupComplete(currentModelConfig?.wireModel);
    startSleepTimer();
    startKeepalive();
    console.log(`[SkyDive SetupComplete ${ts()}] Connected on ${currentModelConfig?.wireModel}`);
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
    }
    if (sc.inputTranscription?.text) {
      sessionManager.touchActivity();
      console.log(`[SkyDive Heard] ${sc.inputTranscription.text}`);
    }
    if (sc.outputTranscription?.text) {
      sessionManager.touchActivity();
      console.log(`[SkyDive Said] ${sc.outputTranscription.text}`);
    }
    if (Array.isArray(sc.modelTurn?.parts)) {
      for (const part of sc.modelTurn.parts) {
        if (part.thought) continue;
        const inline = part.inlineData;
        if (inline?.data && String(inline.mimeType || "").startsWith("audio/")) {
          sessionManager.touchActivity();
          if (!voiceResponseEnabled || shouldSuppressTurnAudio) {
            if (!silentTurnLogged) {
              silentTurnLogged = true;
              console.log(
                `[SkyDive SilentTurn ${ts()}] Suppressed audio (${!voiceResponseEnabled ? "voice response OFF" : "routine tool ack"}).`
              );
            }
            continue;
          }
          enqueuePcmAudio(inline.data, inline.mimeType);
        }
      }
    }
    if (sc.turnComplete === true) {
      sessionManager.touchActivity();
      resetTurnAudioGate();
    }
  }

  if (Array.isArray(msg.toolCall?.functionCalls) && msg.toolCall.functionCalls.length > 0) {
    sessionManager.touchActivity();
    handleToolCalls(ws, epoch, msg.toolCall.functionCalls);
  }
}

async function connectGeminiLive({ isReconnect = false, overrideConfig = null } = {}) {
  const cfg = overrideConfig
    ? { ...(await getConfig()), ...overrideConfig }
    : await getConfig();
  const apiKey = String(cfg.geminiApiKey || "").trim();
  if (!apiKey) {
    sessionManager.transitionTo(
      SessionState.ERROR,
      "missing_api_key",
      "Missing Gemini API key. Open Setup to add your key."
    );
    return;
  }

  const sleepTimeoutSec = clampSleepTimeoutSec(cfg.sleepTimeoutSec);
  sessionManager.setDeepSleepTimeoutMs(sleepTimeoutSec * 1000);
  // Respect live voiceResponseEnabled toggled via OFFSCREEN_SET_VOICE_RESPONSE
  if (lastSessionConfig && typeof lastSessionConfig.voiceResponseEnabled === "boolean") {
    voiceResponseEnabled = lastSessionConfig.voiceResponseEnabled;
  } else {
    voiceResponseEnabled = cfg.voiceResponseEnabled !== false;
  }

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

  const epoch = sessionManager.nextEpoch();
  sessionEpoch = epoch;
  sessionManager.onConnecting(currentModelConfig.wireModel);
  startKeepalive();

  try {
    await startMicCapture(epoch);
  } catch (err) {
    sessionManager.transitionTo(
      SessionState.ERROR,
      "mic_error",
      err?.message || "Microphone permission denied. Open Setup to grant access."
    );
    return;
  }

  if (epoch !== sessionEpoch) return;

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
      asyncReasoning: currentModelConfig.asyncReasoning,
    });
    const setupMsg = buildSetupMessage({
      model: currentModelConfig.wireModel,
      systemInstruction,
      toolDeclarations: buildFunctionDeclarations(currentModelConfig.toolBehavior),
      thinkingLevel: currentModelConfig.thinkingLevel,
      resumptionHandle,
      languageCode: cfg.languageCode || "en-US",
      voiceName: cfg.voiceName || "",
    });
    sendJson(ws, setupMsg);
  };

  ws.onmessage = (event) => {
    if (epoch !== sessionEpoch || socket !== ws) return;
    handleServerMessage(ws, epoch, event.data);
  };

  ws.onerror = () => {
    // Handled in onclose with fallback/classification logic.
  };

  ws.onclose = (event) => {
    if (epoch !== sessionEpoch) return;
    socket = null;

    // Stale resumption handle recovery: small delay before retrying a fresh session.
    if (!setupComplete && usedResumptionHandle) {
      console.warn(
        `[SkyDive Wake ${ts()}] Resumption handle rejected (code=${event.code}); clearing handle and retrying fresh session in ${RETRY_DELAY_MS}ms.`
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

    const info = sessionManager.handleClose(event.code, event.reason);
    if (info.kind === "inactivity_timeout" && !sessionManager.manualStop) {
      enterSleepMode("gemini_1008_inactivity");
      return;
    }
    if (info.shouldReconnect && !sessionManager.manualStop) {
      const delayMs = computeReconnectDelay(reconnectAttempts);
      if (delayMs === null) {
        console.warn(`[SkyDive Reconnect ${ts()}] Max reconnect attempts reached; entering error state.`);
        stopKeepalive();
        stopSleepTimer();
        stopPlaybackImmediately();
        stopMicCapture();
        sessionManager.transitionTo(
          SessionState.ERROR,
          "max_reconnects_exceeded",
          "Connection lost after multiple retries. Click Start to reconnect."
        );
        return;
      }
      reconnectAttempts += 1;
      console.log(`[SkyDive Reconnect ${ts()}] Attempt ${reconnectAttempts} in ${delayMs}ms...`);
      clearReconnectTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (epoch === sessionEpoch && !sessionManager.manualStop) {
          connectGeminiLive({ isReconnect: true, overrideConfig: lastSessionConfig });
        }
      }, delayMs);
    } else {
      clearReconnectTimer();
      stopKeepalive();
      stopSleepTimer();
      stopPlaybackImmediately();
      stopMicCapture();
    }
  };
}

function stopSession({ sleep = false } = {}) {
  if (sleep) {
    enterSleepMode("enter_sleep");
    return;
  }
  clearReconnectTimer();
  reconnectAttempts = 0;
  stopKeepalive();
  stopSleepTimer();
  sessionEpoch = sessionManager.nextEpoch();
  setupComplete = false;
  wakeAudioQueue = [];
  wakeSpeechEndedDuringConnect = false;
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
    const apiKey = String(message.config?.geminiApiKey || message.apiKey || "").trim();
    lastSessionConfig = { ...(message.config || {}), geminiApiKey: apiKey };
    connectGeminiLive({ isReconnect: false, overrideConfig: lastSessionConfig })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "OFFSCREEN_STOP") {
    stopSession({ sleep: Boolean(message.sleep) });
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "OFFSCREEN_SET_MUTE") {
    sessionManager.setMuted(Boolean(message.muted));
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
    console.log(`[SkyDive VoiceResponse ${ts()}] ${voiceResponseEnabled ? "ON" : "OFF (silent background execution)"}`);
    sendResponse({ ok: true, voiceResponseEnabled });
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

  return false;
});
