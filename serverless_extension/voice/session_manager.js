/**
 * SkyDiveLite Serverless — Voice Session State Machine
 * 1-to-1 JS port of backend/voice/session_manager.py.
 */

export const SessionState = Object.freeze({
  IDLE: "idle",
  CONNECTING: "connecting",
  LISTENING: "listening",
  SLEEPING: "sleeping",
  RECONNECTING: "reconnecting",
  STANDBY: "standby",
  ERROR: "error",
});

export const DEFAULT_DEEP_SLEEP_TIMEOUT_MS = 15000; // Default 15s inactivity auto-sleep
export const BACKOFF_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000, 15000]);
export const MAX_RECONNECT_ATTEMPTS = BACKOFF_DELAYS_MS.length;

/**
 * Exponential backoff delay for reconnect attempt (0-indexed).
 * Returns null once MAX_RECONNECT_ATTEMPTS is exceeded.
 */
export function computeReconnectDelay(attempt) {
  const idx = Math.max(0, Number(attempt) || 0);
  if (idx >= MAX_RECONNECT_ATTEMPTS) return null;
  return BACKOFF_DELAYS_MS[idx];
}

/**
 * Pure helper: suppress Gemini's post-tool spoken ack ONLY when the turn executed
 * >= 1 tool call, EVERY tool call succeeded without confirmation, AND every tool
 * had voiceMode === "silent".
 */
export function computeShouldSuppressTurnAudio(turnToolResults) {
  if (!Array.isArray(turnToolResults) || turnToolResults.length === 0) {
    return false;
  }
  return turnToolResults.every((res) => {
    if (!res || typeof res !== "object") return false;
    if (res.requiresConfirmation || res.status === "confirmation_required") return false;
    if (res.status === "error" || res.success === false || res.error_code) return false;
    return res.voiceMode === "silent";
  });
}

/**
 * Classify a WebSocket CloseEvent into a clean recovery action.
 */
export function classifyCloseEvent(code, reason = "") {
  const msg = String(reason || "");
  const lower = msg.toLowerCase();

  if (code === 1000 || code === 1001) {
    return { kind: "normal", nextState: SessionState.IDLE, shouldReconnect: false, message: msg || "Closed cleanly." };
  }
  if (code === 1008 && (lower.includes("inactiv") || lower.includes("timeout") || lower.includes("idle") || !msg)) {
    return {
      kind: "inactivity_timeout",
      nextState: SessionState.STANDBY,
      shouldReconnect: false,
      message: "Paused due to inactivity. Click Start to resume.",
    };
  }
  if (
    code === 4001 ||
    lower.includes("api key") ||
    lower.includes("api_key") ||
    lower.includes("unauthenticated") ||
    lower.includes("permission") ||
    lower.includes("invalid key")
  ) {
    return {
      kind: "auth_error",
      nextState: SessionState.ERROR,
      shouldReconnect: false,
      message: msg || "Invalid Gemini API key or permission denied.",
    };
  }
  return {
    kind: "transient",
    nextState: SessionState.RECONNECTING,
    shouldReconnect: true,
    message: msg || `Disconnected (code ${code}).`,
  };
}

/**
 * Pure close-policy guard used by offscreen.js ws.onclose:
 * - Never collapses to IDLE during SLEEPING or intentional sleep close.
 * - Always falls back to SLEEPING on inactivity/unexpected/non-auth closes
 *   unless the user explicitly clicked Stop (manualStop).
 */
export function resolveWsCloseAction({
  code,
  reason = "",
  currentState = SessionState.LISTENING,
  isIntentionalSleepClose = false,
  manualStop = false,
  muted = false,
} = {}) {
  if (isIntentionalSleepClose || currentState === SessionState.SLEEPING) {
    return { action: "ignore", info: null, sleepReason: null };
  }
  const info = classifyCloseEvent(code, reason);
  if (manualStop) {
    return { action: "idle", info, sleepReason: null };
  }
  if (info.kind === "inactivity_timeout") {
    return { action: "sleep", info, sleepReason: muted ? "muted_standby" : "gemini_1008_inactivity" };
  }
  if (info.kind === "normal") {
    return { action: "sleep", info, sleepReason: muted ? "muted_standby" : "unexpected_ws_close" };
  }
  if (info.shouldReconnect) {
    return { action: "reconnect", info, sleepReason: null };
  }
  if (info.kind === "auth_error") {
    return { action: "error", info, sleepReason: null };
  }
  return { action: "sleep", info, sleepReason: muted ? "muted_standby" : "unexpected_ws_close" };
}

export class SessionManager {
  constructor({
    timeFn = null,
    onStateChange = null,
    deepSleepTimeoutMs = DEFAULT_DEEP_SLEEP_TIMEOUT_MS,
  } = {}) {
    this._timeFn = timeFn || (() => Date.now());
    this._onStateChange = onStateChange;
    this.deepSleepTimeoutMs = deepSleepTimeoutMs;

    this.state = SessionState.IDLE;
    this.lastHandle = null;
    this.wsReconnects = 0;
    this.muted = false;
    this.activeModel = null;
    this.lastError = null;
    this.visionSentInSession = false;
    this.sessionEpoch = 0;
    this.manualStop = false;
    this.lastActivityAt = this._timeFn();
  }

  setDeepSleepTimeoutMs(ms) {
    const n = Number(ms);
    if (Number.isFinite(n) && n >= 0) {
      this.deepSleepTimeoutMs = n;
    }
  }

  touchActivity(now = null) {
    this.lastActivityAt = now !== null ? now : this._timeFn();
  }

  shouldEnterSleep(now = null) {
    if (this.deepSleepTimeoutMs <= 0 || this.state !== SessionState.LISTENING) {
      return false;
    }
    const current = now !== null ? now : this._timeFn();
    return current - this.lastActivityAt >= this.deepSleepTimeoutMs;
  }

  nextEpoch() {
    this.sessionEpoch += 1;
    return this.sessionEpoch;
  }

  transitionTo(nextState, reason = "", error = null) {
    const prev = this.state;
    this.state = nextState;
    if (error !== null) {
      this.lastError = error;
    } else if (nextState === SessionState.LISTENING || nextState === SessionState.IDLE) {
      this.lastError = null;
    }
    if (typeof this._onStateChange === "function" && (prev !== nextState || error !== null)) {
      this._onStateChange({
        prevState: prev,
        state: nextState,
        reason,
        error: this.lastError,
        muted: this.muted,
        model: this.activeModel,
      });
    }
  }

  onConnecting(model = null) {
    this.manualStop = false;
    this.activeModel = model;
    this.transitionTo(SessionState.CONNECTING, "connecting");
  }

  onSetupComplete(model = null) {
    if (model) this.activeModel = model;
    this.touchActivity();
    this.transitionTo(SessionState.LISTENING, "setup_complete");
  }

  stopListening() {
    this.manualStop = true;
    this.transitionTo(SessionState.IDLE, "stop_listening");
  }

  enterSleep(reason = "enter_sleep") {
    this.manualStop = false;
    this.transitionTo(SessionState.SLEEPING, reason);
  }

  enterStandby(reason = "inactivity_timeout") {
    this.transitionTo(SessionState.STANDBY, reason);
  }

  wake() {
    this.wsReconnects += 1;
    this.transitionTo(SessionState.CONNECTING, "wake");
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (typeof this._onStateChange === "function") {
      this._onStateChange({
        prevState: this.state,
        state: this.state,
        reason: this.muted ? "muted" : "unmuted",
        error: this.lastError,
        muted: this.muted,
        model: this.activeModel,
      });
    }
  }

  handleResumptionUpdate(update) {
    if (update && update.resumable && typeof update.newHandle === "string" && update.newHandle) {
      this.lastHandle = update.newHandle;
      return true;
    }
    return false;
  }

  consumeHandleForReconnect() {
    if (this.visionSentInSession) {
      this.lastHandle = null;
      this.visionSentInSession = false;
      return null;
    }
    return this.lastHandle;
  }

  handleGoAway(goAway) {
    this.wsReconnects += 1;
    this.transitionTo(SessionState.RECONNECTING, `go_away:${goAway?.timeLeft || ""}`);
  }

  handleClose(code, reason = "") {
    const info = classifyCloseEvent(code, reason);
    if (info.kind === "transient") {
      this.wsReconnects += 1;
    }
    this.transitionTo(info.nextState, info.kind, info.nextState === SessionState.ERROR ? info.message : null);
    return info;
  }
}

export const TURN_AUDIO_HOLD_MS = 180;
export const TURN_AUDIO_MIN_RMS = 0.012;

/**
 * Pure turn-start hold buffer & micro-blip noise gate (quiet mode):
 * - Holds initial model audio chunks up to ~180 ms before playback begins.
 * - If a toolCall arrives while holding, discards all held filler audio silently.
 * - If turnComplete arrives with < 180 ms held OR peak RMS < 0.012, discards tiny blips/pops.
 * - Once held audio reaches >= 180 ms (and isn't suppressed), releases all chunks in order
 *   and streams the rest of the turn live with zero extra latency.
 */
export class TurnAudioHoldGate {
  constructor({ holdMs = TURN_AUDIO_HOLD_MS, minRms = TURN_AUDIO_MIN_RMS } = {}) {
    this.holdMs = holdMs;
    this.minRms = minRms;
    this.reset();
  }

  reset() {
    this.holding = true;
    this.released = false;
    this.droppedForTool = false;
    this.heldChunks = [];
    this.heldDurationMs = 0;
    this.peakRms = 0;
  }

  pushChunk({ payload, durationMs = 0, rms = 0 } = {}) {
    if (this.droppedForTool) {
      return { action: "drop", reason: "tool_call", chunks: [] };
    }
    if (this.released) {
      return { action: "play", chunks: [{ payload, durationMs, rms }] };
    }
    this.heldChunks.push({ payload, durationMs, rms });
    this.heldDurationMs += Math.max(0, Number(durationMs) || 0);
    if (rms > this.peakRms) this.peakRms = rms;

    if (this.heldDurationMs >= this.holdMs) {
      this.holding = false;
      this.released = true;
      const chunks = this.heldChunks;
      this.heldChunks = [];
      return { action: "release", chunks };
    }
    return { action: "hold", chunks: [] };
  }

  onToolCall() {
    const droppedCount = this.heldChunks.length;
    this.heldChunks = [];
    this.heldDurationMs = 0;
    this.peakRms = 0;
    this.holding = false;
    this.released = false;
    this.droppedForTool = true;
    return { droppedCount };
  }

  /**
   * Called after toolResponse is evaluated when shouldSuppressTurnAudio is false
   * (e.g. confirmation_required, errors, warnings, or read/Q&A tools) so Gemini's
   * spoken prompt plays immediately instead of being dropped as pre-tool filler.
   */
  releaseForPostToolSpeech() {
    this.holding = false;
    this.released = true;
    this.droppedForTool = false;
    this.heldChunks = [];
    this.heldDurationMs = 0;
    this.peakRms = 0;
  }

  onTurnComplete() {
    if (this.released || this.droppedForTool || this.heldChunks.length === 0) {
      const result = { action: "noop", chunks: [] };
      this.reset();
      return result;
    }
    const isTinyBlip = this.heldDurationMs < this.holdMs || this.peakRms < this.minRms;
    if (isTinyBlip) {
      const droppedDurationMs = this.heldDurationMs;
      const droppedPeakRms = this.peakRms;
      this.reset();
      return { action: "drop_blip", droppedDurationMs, droppedPeakRms, chunks: [] };
    }
    const chunks = this.heldChunks;
    this.reset();
    return { action: "release", chunks };
  }
}
