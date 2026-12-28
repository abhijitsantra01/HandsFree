import {
  DEFAULT_CONFIG,
  clampSleepTimeoutSec,
  getConfig,
  normalizeMicSensitivity,
  normalizeResponseLanguage,
  normalizeTheme,
  normalizeVoiceLockStrictness,
  resetConfig,
  saveConfig,
} from "./core/config.js";
import {
  SAMPLE_RATE as VOICE_SAMPLE_RATE,
  enrollVoiceProfile,
  evaluateRoundSample,
  mergeVoiceProfiles,
  verifyUtterance,
} from "./voice/speaker_verifier.js";

const apiKeyInput = document.getElementById("api-key");
const toggleKeyBtn = document.getElementById("toggle-key-btn");
const primaryModelInput = document.getElementById("primary-model");
const fallbackModelInput = document.getElementById("fallback-model");
const thinkingLevelSelect = document.getElementById("thinking-level");
const sleepTimeoutInput = document.getElementById("sleep-timeout");
const responseModeSelect = document.getElementById("response-mode");
const responseLanguageSelect = document.getElementById("responseLanguageSelect");
const voiceResponseInput = document.getElementById("voice-response-enabled");
const allowInterruptionInput = document.getElementById("allow-interruption");
const showOverlayInput = document.getElementById("show-overlay");
const autoDuckMediaInput = document.getElementById("auto-duck-media");
const lightModeToggle = document.getElementById("light-mode-toggle");
const workerPrimaryInput = document.getElementById("worker-primary-model");
const workerFallbackInput = document.getElementById("worker-fallback-model");
const workerThinkingSelect = document.getElementById("worker-thinking-level");
const saveBtn = document.getElementById("save-btn");
const resetBtn = document.getElementById("reset-btn");
const saveMsg = document.getElementById("save-msg");
const keyPill = document.getElementById("key-pill");

const micPill = document.getElementById("mic-pill");
const micBtn = document.getElementById("mic-btn");

const cdpPill = document.getElementById("cdp-pill");
const cdpBtn = document.getElementById("cdp-btn");

const voiceLockPill = document.getElementById("voice-lock-pill");
const voiceLockEnabledInput = document.getElementById("voice-lock-enabled");
const voiceLockStrictnessSelect = document.getElementById("voice-lock-strictness");
const micSensitivitySelect = document.getElementById("mic-sensitivity");
const trainVoiceBtn = document.getElementById("train-voice-btn");
const retrainVoiceBtn = document.getElementById("retrain-voice-btn");
const cancelTrainBtn = document.getElementById("cancel-train-btn");
const testVoiceBtn = document.getElementById("test-voice-btn");
const clearVoiceBtn = document.getElementById("clear-voice-btn");
const trainerBox = document.getElementById("trainer-box");
const roundStepsEl = document.getElementById("round-steps");
const roundChipEls = [
  document.getElementById("round-chip-0"),
  document.getElementById("round-chip-1"),
  document.getElementById("round-chip-2"),
];
const trainerStepEl = document.getElementById("trainer-step");
const trainerPromptEl = document.getElementById("trainer-prompt");
const trainerMeterFill = document.getElementById("trainer-meter-fill");
const trainerProgressFill = document.getElementById("trainer-progress-fill");
const voiceLockMsg = document.getElementById("voice-lock-msg");
const testResultEl = document.getElementById("test-result");
const testBadgeEl = document.getElementById("test-badge");
const testMetricsEl = document.getElementById("test-metrics");

const MAX_TRAINING_ROUNDS = 3;
let currentVoiceProfile = null;
let trainingInProgress = false;
let trainingCancelled = false;
let activeAbortCapture = null;

function getTrainedRoundCount(profile = currentVoiceProfile) {
  if (!profile) return 0;
  return Math.max(1, Math.min(MAX_TRAINING_ROUNDS, Math.round(Number(profile.rounds) || 1)));
}

function updateRoundChips(activeIdx, failedIdx = -1) {
  const doneCount = getTrainedRoundCount();
  for (let i = 0; i < roundChipEls.length; i += 1) {
    const chip = roundChipEls[i];
    if (!chip) continue;
    chip.classList.remove("active", "done", "err");
    if (i < doneCount) chip.classList.add("done");
    else if (i === failedIdx) chip.classList.add("err");
    else if (i === activeIdx) chip.classList.add("active");
  }
}

function setVoiceMsg(text, isError = false) {
  voiceLockMsg.textContent = text;
  voiceLockMsg.style.color = isError ? "var(--err)" : "var(--ok)";
}

function updateVoiceLockUi(cfg) {
  voiceLockEnabledInput.checked = Boolean(cfg.voiceLockEnabled);
  voiceLockStrictnessSelect.value = normalizeVoiceLockStrictness(cfg.voiceLockStrictness);
  if (micSensitivitySelect) {
    micSensitivitySelect.value = normalizeMicSensitivity(cfg.micSensitivity);
  }
  currentVoiceProfile = cfg.voiceProfile && typeof cfg.voiceProfile === "object" ? cfg.voiceProfile : null;
  if (currentVoiceProfile) {
    const frames = Number(currentVoiceProfile.voicedFrameCount) || 0;
    const floor = Number(currentVoiceProfile.noiseFloorRms || 0).toFixed(4);
    const doneRounds = getTrainedRoundCount(currentVoiceProfile);
    setPill(voiceLockPill, `Trained · ${doneRounds}/${MAX_TRAINING_ROUNDS} · ${frames} frames · Noise ${floor}`, "ok");
    if (doneRounds < MAX_TRAINING_ROUNDS) {
      trainVoiceBtn.textContent = `Improve Accuracy (${doneRounds + 1}/${MAX_TRAINING_ROUNDS})`;
    } else {
      trainVoiceBtn.textContent = "Retrain Voice (3/3)";
    }
    retrainVoiceBtn?.classList.toggle("hidden", doneRounds >= MAX_TRAINING_ROUNDS || trainingInProgress);
    testVoiceBtn.disabled = trainingInProgress;
    clearVoiceBtn.disabled = trainingInProgress;
  } else {
    setPill(voiceLockPill, "Not Trained", "warn");
    trainVoiceBtn.textContent = "Train My Voice";
    retrainVoiceBtn?.classList.add("hidden");
    testVoiceBtn.disabled = true;
    clearVoiceBtn.disabled = true;
  }
}

async function persistVoiceSettings(patch) {
  try {
    const res = await chrome.runtime.sendMessage({ type: "SET_VOICE_SETTINGS", settings: patch });
    if (res?.ok) {
      updateVoiceLockUi(res);
      return res;
    }
  } catch {
    // Fallback to direct config save if SW was asleep.
  }
  const saved = await saveConfig(patch);
  updateVoiceLockUi(saved);
  return saved;
}

function downsampleTo16k(chunks, inputSampleRate) {
  let total = 0;
  for (const c of chunks) total += c.length;
  if (total === 0) return new Float32Array(0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  if (!inputSampleRate || inputSampleRate === VOICE_SAMPLE_RATE) return merged;
  const ratio = inputSampleRate / VOICE_SAMPLE_RATE;
  const outLen = Math.floor(merged.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = merged[idx] ?? 0;
    const b = merged[Math.min(merged.length - 1, idx + 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

async function captureAudioSegments(segments, onProgress) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
    },
  });
  updateMicState("granted");
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const gain = ctx.createGain();
  gain.gain.value = 0;

  let activeChunks = [];
  let latestRms = 0;
  processor.onaudioprocess = (event) => {
    const data = event.inputBuffer.getChannelData(0);
    activeChunks.push(new Float32Array(data));
    let sumSq = 0;
    for (let i = 0; i < data.length; i += 1) sumSq += data[i] * data[i];
    latestRms = Math.sqrt(sumSq / Math.max(1, data.length));
  };

  source.connect(processor);
  processor.connect(gain);
  gain.connect(ctx.destination);
  if (ctx.state === "suspended") {
    await ctx.resume().catch(() => {});
  }

  let cancelled = false;
  activeAbortCapture = () => {
    cancelled = true;
  };
  const results = [];
  try {
    for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
      if (cancelled || trainingCancelled) {
        const err = new Error("TRAINING_CANCELLED");
        err.cancelled = true;
        throw err;
      }
      const seg = segments[sIdx];
      activeChunks = [];
      const started = performance.now();
      while (true) {
        if (cancelled || trainingCancelled) {
          const err = new Error("TRAINING_CANCELLED");
          err.cancelled = true;
          throw err;
        }
        const elapsed = performance.now() - started;
        const pct = Math.min(100, (elapsed / seg.durationMs) * 100);
        const meterPct = Math.min(100, Math.round(latestRms * 1200));
        if (onProgress) onProgress({ seg, segIndex: sIdx, total: segments.length, pct, meterPct });
        if (elapsed >= seg.durationMs) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      results.push(downsampleTo16k(activeChunks, ctx.sampleRate));
    }
  } finally {
    activeAbortCapture = null;
    try { processor.disconnect(); } catch {}
    try { source.disconnect(); } catch {}
    try { gain.disconnect(); } catch {}
    await ctx.close().catch(() => {});
    for (const track of stream.getTracks()) track.stop();
  }
  return results;
}

function applyTheme(theme) {
  const normalized = normalizeTheme(theme);
  document.documentElement.dataset.theme = normalized;
  if (responseLanguageSelect) {
  responseLanguageSelect.addEventListener("change", async () => {
    const responseLanguage = normalizeResponseLanguage(responseLanguageSelect.value);
    await persistVoiceSettings({ responseLanguage });
    saveMsg.textContent = "Language saved!";
    setTimeout(() => {
      if (saveMsg.textContent === "Language saved!") saveMsg.textContent = "";
    }, 1800);
  });
}

if (autoDuckMediaInput) {
  autoDuckMediaInput.addEventListener("change", async () => {
    await persistVoiceSettings({ autoDuckMedia: Boolean(autoDuckMediaInput.checked) });
  });
}

if (lightModeToggle) {
    lightModeToggle.checked = normalized === "light";
  }
}

function setPill(el, text, cls) {
  el.textContent = text;
  el.className = `pill ${cls}`;
}

async function syncConfigUi() {
  const cfg = await getConfig();
  apiKeyInput.value = cfg.geminiApiKey || "";
  primaryModelInput.value = cfg.primaryModel || DEFAULT_CONFIG.primaryModel;
  fallbackModelInput.value = cfg.fallbackModel || DEFAULT_CONFIG.fallbackModel;
  thinkingLevelSelect.value = cfg.thinkingLevel || DEFAULT_CONFIG.thinkingLevel;
  sleepTimeoutInput.value = String(clampSleepTimeoutSec(cfg.sleepTimeoutSec));
  responseModeSelect.value = cfg.responseMode === "normal" ? "normal" : "quiet";
  if (responseLanguageSelect) {
    responseLanguageSelect.value = normalizeResponseLanguage(cfg.responseLanguage);
  }
  voiceResponseInput.checked = cfg.voiceResponseEnabled !== false;
  allowInterruptionInput.checked = cfg.allowInterruption !== false;
  showOverlayInput.checked = cfg.showOverlay !== false;
  if (responseLanguageSelect) {
  responseLanguageSelect.addEventListener("change", async () => {
    const responseLanguage = normalizeResponseLanguage(responseLanguageSelect.value);
    await persistVoiceSettings({ responseLanguage });
    saveMsg.textContent = "Language saved!";
    setTimeout(() => {
      if (saveMsg.textContent === "Language saved!") saveMsg.textContent = "";
    }, 1800);
  });
}

if (autoDuckMediaInput) {
    autoDuckMediaInput.checked = cfg.autoDuckMedia !== false;
  }
  applyTheme(cfg.theme);
  workerPrimaryInput.value = cfg.workerPrimaryModel || DEFAULT_CONFIG.workerPrimaryModel;
  workerFallbackInput.value = cfg.workerFallbackModel || DEFAULT_CONFIG.workerFallbackModel;
  workerThinkingSelect.value = cfg.workerThinkingLevel || DEFAULT_CONFIG.workerThinkingLevel;

  if (cfg.geminiApiKey) {
    setPill(keyPill, "Key Saved", "ok");
  } else {
    setPill(keyPill, "Missing Key", "warn");
  }
  updateVoiceLockUi(cfg);
}

async function syncMicUi() {
  try {
    if (navigator.permissions?.query) {
      const status = await navigator.permissions.query({ name: "microphone" });
      updateMicState(status.state);
      status.onchange = () => updateMicState(status.state);
      return;
    }
  } catch {
    // Fallback to stored state.
  }
  const cfg = await getConfig();
  updateMicState(cfg.micGranted ? "granted" : "prompt");
}

function updateMicState(state) {
  const granted = state === "granted";
  saveConfig({ micGranted: granted }).catch(() => {});
  chrome.runtime.sendMessage({ type: "MIC_PERMISSION_UPDATED", granted }).catch(() => {});

  if (granted) {
    setPill(micPill, "Granted", "ok");
    micBtn.textContent = "Microphone Access Granted";
    micBtn.disabled = true;
  } else if (state === "denied") {
    setPill(micPill, "Denied", "err");
    micBtn.textContent = "Retry Microphone Access";
    micBtn.disabled = false;
  } else {
    setPill(micPill, "Not Granted", "warn");
    micBtn.textContent = "Grant Microphone Access";
    micBtn.disabled = false;
  }
}

async function syncCdpUi() {
  const cfg = await getConfig();
  const enabled = Boolean(cfg.enableCdp);
  if (enabled) {
    setPill(cdpPill, "Enabled", "ok");
    cdpBtn.textContent = "Disable CDP";
  } else {
    setPill(cdpPill, "Disabled", "warn");
    cdpBtn.textContent = "Enable CDP Assist";
  }
}

toggleKeyBtn.addEventListener("click", () => {
  const isHidden = apiKeyInput.type === "password";
  apiKeyInput.type = isHidden ? "text" : "password";
  toggleKeyBtn.textContent = isHidden ? "Hide" : "Show";
});

saveBtn.addEventListener("click", async () => {
  await saveConfig({
    geminiApiKey: apiKeyInput.value.trim(),
    primaryModel: primaryModelInput.value.trim() || DEFAULT_CONFIG.primaryModel,
    fallbackModel: fallbackModelInput.value.trim() || DEFAULT_CONFIG.fallbackModel,
    thinkingLevel: thinkingLevelSelect.value || DEFAULT_CONFIG.thinkingLevel,
    sleepTimeoutSec: clampSleepTimeoutSec(sleepTimeoutInput.value),
    responseMode: responseModeSelect.value === "normal" ? "normal" : "quiet",
    responseLanguage: responseLanguageSelect
      ? normalizeResponseLanguage(responseLanguageSelect.value)
      : DEFAULT_CONFIG.responseLanguage,
    voiceResponseEnabled: Boolean(voiceResponseInput.checked),
    allowInterruption: Boolean(allowInterruptionInput.checked),
    showOverlay: Boolean(showOverlayInput.checked),
    autoDuckMedia: autoDuckMediaInput ? Boolean(autoDuckMediaInput.checked) : true,
    theme: lightModeToggle?.checked ? "light" : "dark",
    workerPrimaryModel: workerPrimaryInput.value.trim() || DEFAULT_CONFIG.workerPrimaryModel,
    workerFallbackModel: workerFallbackInput.value.trim() || DEFAULT_CONFIG.workerFallbackModel,
    workerThinkingLevel: workerThinkingSelect.value || DEFAULT_CONFIG.workerThinkingLevel,
  });
  chrome.runtime
    .sendMessage({
      type: "SET_RESPONSE_MODE",
      mode: responseModeSelect.value === "normal" ? "normal" : "quiet",
    })
    .catch(() => {});
  chrome.runtime
    .sendMessage({
      type: "SET_VOICE_RESPONSE_ENABLED",
      enabled: Boolean(voiceResponseInput.checked),
    })
    .catch(() => {});
  chrome.runtime
    .sendMessage({
      type: "SET_ALLOW_INTERRUPTION",
      enabled: Boolean(allowInterruptionInput.checked),
    })
    .catch(() => {});
  chrome.runtime
    .sendMessage({
      type: "SET_SHOW_OVERLAY",
      enabled: Boolean(showOverlayInput.checked),
    })
    .catch(() => {});
  chrome.runtime.sendMessage({ type: "CONFIG_UPDATED" }).catch(() => {});
  saveMsg.textContent = "Saved!";
  await syncConfigUi();
  setTimeout(() => {
    saveMsg.textContent = "";
  }, 2000);
});

resetBtn.addEventListener("click", async () => {
  await resetConfig();
  saveMsg.textContent = "Reset to defaults.";
  await syncConfigUi();
  setTimeout(() => {
    saveMsg.textContent = "";
  }, 2000);
});

micBtn.addEventListener("click", async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      },
    });
    for (const track of stream.getTracks()) {
      track.stop();
    }
    updateMicState("granted");
  } catch {
    updateMicState("denied");
  }
});

voiceLockEnabledInput.addEventListener("change", async () => {
  await persistVoiceSettings({ voiceLockEnabled: Boolean(voiceLockEnabledInput.checked) });
  if (voiceLockEnabledInput.checked && !currentVoiceProfile) {
    setVoiceMsg("Train your voice first so Voice Lock can verify you.", true);
  } else {
    setVoiceMsg(voiceLockEnabledInput.checked ? "Voice Lock enabled." : "Voice Lock disabled.");
  }
});

voiceLockStrictnessSelect.addEventListener("change", async () => {
  const strictness = normalizeVoiceLockStrictness(voiceLockStrictnessSelect.value);
  await persistVoiceSettings({ voiceLockStrictness: strictness });
  setVoiceMsg(`Strictness set to ${strictness}.`);
});

if (micSensitivitySelect) {
  micSensitivitySelect.addEventListener("change", async () => {
    const micSensitivity = normalizeMicSensitivity(micSensitivitySelect.value);
    await persistVoiceSettings({ micSensitivity });
    const label = micSensitivitySelect.options[micSensitivitySelect.selectedIndex]?.text || micSensitivity;
    setVoiceMsg(`Mic sensitivity set to ${label}.`);
  });
}

const TRAINING_ROUNDS = [
  {
    title: "Round 1 of 3 — Normal Desk Voice",
    segments: [
      {
        key: "noise",
        durationMs: 1500,
        label: "Round 1 / 3 · Quiet Room Calibration (1.5s)",
        prompt: "Stay silent — calibrating your room noise...",
      },
      {
        key: "phrase1",
        durationMs: 3200,
        label: "Round 1 / 3 · Normal Desk Voice (1/2)",
        prompt: "“Open YouTube and scroll down the page”",
      },
      {
        key: "phrase2",
        durationMs: 3200,
        label: "Round 1 / 3 · Normal Desk Voice (2/2)",
        prompt: "“Pause this video and lower the volume”",
      },
    ],
  },
  {
    title: "Round 2 of 3 — Short Crisp Commands",
    segments: [
      {
        key: "phrase1",
        durationMs: 3000,
        label: "Round 2 / 3 · Short Crisp Commands (1/2)",
        prompt: "“Next reel, mute audio, like this post”",
      },
      {
        key: "phrase2",
        durationMs: 3000,
        label: "Round 2 / 3 · Short Crisp Commands (2/2)",
        prompt: "“Close this tab and stop everything”",
      },
    ],
  },
  {
    title: "Round 3 of 3 — Relaxed / Quieter Tone",
    segments: [
      {
        key: "noise",
        durationMs: 1500,
        label: "Round 3 / 3 · Room Noise Check (1.5s)",
        prompt: "Stay silent — verifying background noise...",
      },
      {
        key: "phrase1",
        durationMs: 3200,
        label: "Round 3 / 3 · Relaxed / Quieter Tone (1/2)",
        prompt: "“Unmute the video and turn volume up”",
      },
      {
        key: "phrase2",
        durationMs: 3200,
        label: "Round 3 / 3 · Relaxed / Quieter Tone (2/2)",
        prompt: "“Scroll up and open my settings”",
      },
    ],
  },
];

function finishTrainingUi() {
  trainingInProgress = false;
  activeAbortCapture = null;
  trainVoiceBtn.disabled = false;
  cancelTrainBtn?.classList.add("hidden");
  trainerBox.classList.add("hidden");
  trainerMeterFill.style.width = "0%";
  trainerProgressFill.style.width = "0%";
  const doneRounds = getTrainedRoundCount();
  retrainVoiceBtn?.classList.toggle("hidden", !currentVoiceProfile || doneRounds >= MAX_TRAINING_ROUNDS);
  testVoiceBtn.disabled = !currentVoiceProfile;
  clearVoiceBtn.disabled = !currentVoiceProfile;
}

async function runSingleTrainingRound({ startFresh = false } = {}) {
  const existingRounds = startFresh ? 0 : getTrainedRoundCount(currentVoiceProfile);
  const targetRoundIdx = existingRounds < MAX_TRAINING_ROUNDS ? existingRounds : 0;
  const shouldReplace = startFresh || existingRounds >= MAX_TRAINING_ROUNDS || !currentVoiceProfile;
  const round = TRAINING_ROUNDS[targetRoundIdx];

  trainingInProgress = true;
  trainingCancelled = false;
  trainVoiceBtn.disabled = true;
  retrainVoiceBtn?.classList.add("hidden");
  testVoiceBtn.disabled = true;
  clearVoiceBtn.disabled = true;
  cancelTrainBtn?.classList.remove("hidden");
  roundStepsEl?.classList.remove("hidden");
  trainerBox.classList.remove("hidden");
  testResultEl.classList.add("hidden");
  setVoiceMsg("");
  updateRoundChips(targetRoundIdx);

  try {
    const captured = await captureAudioSegments(round.segments, ({ seg, pct, meterPct }) => {
      trainerStepEl.textContent = seg.label;
      trainerPromptEl.textContent = seg.prompt;
      trainerMeterFill.style.width = `${meterPct}%`;
      trainerProgressFill.style.width = `${pct.toFixed(1)}%`;
    });

    const noiseSamples = [];
    const speechSamples = [];
    for (let i = 0; i < round.segments.length; i += 1) {
      if (round.segments[i].key === "noise") noiseSamples.push(captured[i]);
      else speechSamples.push(captured[i]);
    }

    const fallbackNoise = currentVoiceProfile?.noiseFloorRms
      ? null
      : new Float32Array(1024);
    const check = evaluateRoundSample(
      speechSamples,
      noiseSamples.length > 0 ? noiseSamples : fallbackNoise,
      VOICE_SAMPLE_RATE
    );
    if (!check.ok) {
      updateRoundChips(-1, targetRoundIdx);
      setVoiceMsg(check.error || "Not enough clear speech — click to retry this round.", true);
      finishTrainingUi();
      return;
    }

    const enrolled = enrollVoiceProfile({
      noiseSamples: noiseSamples.length > 0 ? noiseSamples : null,
      speechSamples,
      sampleRate: VOICE_SAMPLE_RATE,
      rounds: 1,
    });
    if (!enrolled.ok) {
      setVoiceMsg(enrolled.error || "Voice enrollment failed.", true);
      finishTrainingUi();
      return;
    }

    // Preserve previous noiseFloorRms when Round 2 has no silence segment.
    const roundProfile =
      noiseSamples.length === 0 && currentVoiceProfile
        ? { ...enrolled.voiceProfile, noiseFloorRms: currentVoiceProfile.noiseFloorRms }
        : enrolled.voiceProfile;
    const nextProfile = shouldReplace
      ? roundProfile
      : mergeVoiceProfiles(currentVoiceProfile, roundProfile, { maxRounds: MAX_TRAINING_ROUNDS });

    await persistVoiceSettings({
      voiceProfile: nextProfile,
      voiceLockEnabled: true,
    });

    const savedRounds = getTrainedRoundCount(nextProfile);
    if (savedRounds < MAX_TRAINING_ROUNDS) {
      setVoiceMsg(
        `Saved (${savedRounds}/${MAX_TRAINING_ROUNDS})! Voice Lock is ready — optionally click "Improve Accuracy" to add another round.`
      );
    } else {
      setVoiceMsg(
        `Max accuracy reached (3/3 rounds · ${nextProfile.voicedFrameCount} voiced frames saved)!`
      );
    }
    finishTrainingUi();
  } catch (err) {
    if (err?.cancelled || trainingCancelled) {
      setVoiceMsg("Voice training cancelled.");
    } else {
      setVoiceMsg(err?.message || "Microphone capture failed during training.", true);
    }
    finishTrainingUi();
  }
}

trainVoiceBtn.addEventListener("click", async () => {
  if (trainingInProgress) return;
  await runSingleTrainingRound({ startFresh: false });
});

retrainVoiceBtn?.addEventListener("click", async () => {
  if (trainingInProgress) return;
  await runSingleTrainingRound({ startFresh: true });
});

cancelTrainBtn?.addEventListener("click", () => {
  trainingCancelled = true;
  if (typeof activeAbortCapture === "function") {
    activeAbortCapture();
  } else {
    finishTrainingUi();
    setVoiceMsg("Voice training cancelled.");
  }
});

testVoiceBtn.addEventListener("click", async () => {
  if (trainingInProgress || !currentVoiceProfile) return;
  trainingInProgress = true;
  trainVoiceBtn.disabled = true;
  testVoiceBtn.disabled = true;
  clearVoiceBtn.disabled = true;
  trainerBox.classList.remove("hidden");
  roundStepsEl?.classList.add("hidden");
  setVoiceMsg("");

  try {
    const [, sample] = await captureAudioSegments(
      [
        { key: "warmup", durationMs: 250, label: "Live Test — Warming up mic...", prompt: "Get ready..." },
        { key: "test", durationMs: 2200, label: "Live Test (2.2s)", prompt: "Speak now (2s)..." },
      ],
      ({ seg, pct, meterPct }) => {
        trainerStepEl.textContent = seg.label;
        trainerPromptEl.textContent = seg.prompt;
        trainerMeterFill.style.width = `${meterPct}%`;
        trainerProgressFill.style.width = `${pct.toFixed(1)}%`;
      }
    );
    const strictness = normalizeVoiceLockStrictness(voiceLockStrictnessSelect.value);
    const micSensitivity = normalizeMicSensitivity(micSensitivitySelect?.value);
    const res = verifyUtterance(sample, currentVoiceProfile, { strictness, micSensitivity });
    testResultEl.classList.remove("hidden");
    setPill(testBadgeEl, res.accepted ? "ACCEPTED" : "REJECTED", res.accepted ? "ok" : "err");
    if (res.accepted) {
      testMetricsEl.textContent =
        `Match ${res.score}% (min ${res.threshold}%) · MFCC ${res.mfccScore}% · Pitch ${res.medianF0 || 0} Hz · ${res.reason}`;
    } else {
      testMetricsEl.textContent =
        `Match ${res.score}% (min ${res.threshold}%) · MFCC ${res.mfccScore}% · Pitch ${res.medianF0 || 0} Hz · voiced=${res.voicedFrames} · peak=${Number(res.peakRms || 0).toFixed(4)} · ${res.reason}`;
    }
  } catch (err) {
    setVoiceMsg(err?.message || "Live test failed.", true);
  } finally {
    trainingInProgress = false;
    trainVoiceBtn.disabled = false;
    trainerBox.classList.add("hidden");
    trainerMeterFill.style.width = "0%";
    trainerProgressFill.style.width = "0%";
    testVoiceBtn.disabled = !currentVoiceProfile;
    clearVoiceBtn.disabled = !currentVoiceProfile;
  }
});

clearVoiceBtn.addEventListener("click", async () => {
  await persistVoiceSettings({ voiceProfile: null, voiceLockEnabled: false });
  testResultEl.classList.add("hidden");
  setVoiceMsg("Voiceprint cleared and Voice Lock disabled.");
});

cdpBtn.addEventListener("click", async () => {
  const cfg = await getConfig();
  const next = !cfg.enableCdp;
  await chrome.runtime.sendMessage({ type: "SET_CDP_ENABLED", enabled: next });
  await syncCdpUi();
});

if (responseLanguageSelect) {
  responseLanguageSelect.addEventListener("change", async () => {
    const responseLanguage = normalizeResponseLanguage(responseLanguageSelect.value);
    await persistVoiceSettings({ responseLanguage });
    saveMsg.textContent = "Language saved!";
    setTimeout(() => {
      if (saveMsg.textContent === "Language saved!") saveMsg.textContent = "";
    }, 1800);
  });
}

if (autoDuckMediaInput) {
  autoDuckMediaInput.addEventListener("change", async () => {
    await persistVoiceSettings({ autoDuckMedia: Boolean(autoDuckMediaInput.checked) });
  });
}

if (lightModeToggle) {
  lightModeToggle.addEventListener("change", async () => {
    const theme = lightModeToggle.checked ? "light" : "dark";
    applyTheme(theme);
    await saveConfig({ theme });
  });
}

if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes.theme) {
      applyTheme(changes.theme.newValue);
    }
    if (changes.voiceResponseEnabled) {
      voiceResponseInput.checked = changes.voiceResponseEnabled.newValue !== false;
    }
    if (changes.responseMode) {
      responseModeSelect.value = changes.responseMode.newValue === "normal" ? "normal" : "quiet";
    }
    if (changes.responseLanguage && responseLanguageSelect) {
      responseLanguageSelect.value = normalizeResponseLanguage(changes.responseLanguage.newValue);
    }
    if (changes.voiceLockEnabled) {
      voiceLockEnabledInput.checked = Boolean(changes.voiceLockEnabled.newValue);
    }
    if (changes.micSensitivity && micSensitivitySelect) {
      micSensitivitySelect.value = normalizeMicSensitivity(changes.micSensitivity.newValue);
    }
    if (changes.autoDuckMedia && autoDuckMediaInput) {
      autoDuckMediaInput.checked = changes.autoDuckMedia.newValue !== false;
    }
  });
}

syncConfigUi();
syncMicUi();
syncCdpUi();
