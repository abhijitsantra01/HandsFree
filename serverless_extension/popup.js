import { getConfig, normalizeTheme } from "./core/config.js";

function applyTheme(theme) {
  document.documentElement.dataset.theme = normalizeTheme(theme);
}

const statusBadgeEl = document.getElementById("status-badge");
const setupBannerEl = document.getElementById("setup-banner");
const bannerSetupBtn = document.getElementById("banner-setup-btn");
const standbyBannerEl = document.getElementById("standby-banner");
const confirmCardEl = document.getElementById("confirm-card");
const confirmTextEl = document.getElementById("confirm-text");
const confirmYesBtn = document.getElementById("confirm-yes-btn");
const confirmNoBtn = document.getElementById("confirm-no-btn");
const voiceToggleBtn = document.getElementById("voice-toggle-btn");
const muteBtn = document.getElementById("mute-btn");
const muteLabelEl = document.getElementById("mute-label");
const activeJobRowEl = document.getElementById("active-job-row");
const stopJobBtn = document.getElementById("stop-job-btn");
const errorLineEl = document.getElementById("error-line");
const quietModeToggle = document.getElementById("quiet-mode-toggle");
const voiceResponseToggle = document.getElementById("voice-response-toggle");
const voiceLockToggle = document.getElementById("voice-lock-toggle");
const trainVoiceLink = document.getElementById("train-voice-link");
const openSetupLink = document.getElementById("open-setup-link");
const workerBannerEl = document.getElementById("worker-result-banner");
const workerCopyBtn = document.getElementById("worker-copy-btn");
const workerClearBtn = document.getElementById("worker-clear-btn");

let currentVoiceState = "idle";
let pendingConfirmationId = null;
let lastWorkerOutput = "";

function isVoiceActive(state) {
  return (
    state === "listening" ||
    state === "connecting" ||
    state === "reconnecting" ||
    state === "sleeping"
  );
}

async function refreshAll() {
  try {
    const cfg = await getConfig();
    applyTheme(cfg.theme);
    const missingSetup = !String(cfg.geminiApiKey || "").trim() || !cfg.micGranted;
    setupBannerEl.classList.toggle("hidden", !missingSetup);
    quietModeToggle.checked = cfg.responseMode !== "normal";
    voiceResponseToggle.checked = cfg.voiceResponseEnabled !== false;
    voiceLockToggle.checked = Boolean(cfg.voiceLockEnabled);
    trainVoiceLink.classList.toggle("hidden", Boolean(cfg.voiceProfile));
  } catch {
    // Ignore storage read errors.
  }

  try {
    const vs = await chrome.runtime.sendMessage({ type: "GET_VOICE_STATE" });
    if (vs) {
      currentVoiceState = vs.state || "idle";
      const badgeKey =
        vs.muted && (currentVoiceState === "listening" || currentVoiceState === "sleeping")
          ? "muted"
          : currentVoiceState;
      statusBadgeEl.textContent = badgeKey.toUpperCase();
      statusBadgeEl.className = `badge ${badgeKey}`;

      standbyBannerEl.classList.toggle("hidden", currentVoiceState !== "standby");
      const active = isVoiceActive(currentVoiceState);
      voiceToggleBtn.textContent = active ? "Stop" : "Start Listening";
      voiceToggleBtn.dataset.state = badgeKey;
      voiceToggleBtn.dataset.active = active ? "true" : "false";
      if (muteLabelEl) {
        muteLabelEl.textContent = vs.muted ? "Unmute" : "Mute";
      } else {
        muteBtn.textContent = vs.muted ? "Unmute" : "Mute";
      }
      muteBtn.dataset.muted = vs.muted ? "true" : "false";
      muteBtn.disabled = !active;

      if (vs.error && currentVoiceState === "error") {
        errorLineEl.textContent = vs.error;
        errorLineEl.classList.remove("hidden");
      } else {
        errorLineEl.textContent = "";
        errorLineEl.classList.add("hidden");
      }
    }
  } catch {
    // Ignore transient wakeup errors.
  }

  try {
    const conf = await chrome.runtime.sendMessage({ type: "GET_PENDING_CONFIRMATION" });
    if (conf?.pending?.confirmation_id) {
      pendingConfirmationId = conf.pending.confirmation_id;
      confirmTextEl.textContent = `Confirm: ${conf.pending.tool}`;
      confirmCardEl.classList.remove("hidden");
    } else {
      pendingConfirmationId = null;
      confirmCardEl.classList.add("hidden");
    }
  } catch {
    confirmCardEl.classList.add("hidden");
  }

  try {
    const jobRes = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_JOB" });
    if (jobRes?.job?.id) {
      stopJobBtn.textContent = `Stop Active Task`;
      activeJobRowEl.classList.remove("hidden");
    } else {
      activeJobRowEl.classList.add("hidden");
    }
  } catch {
    activeJobRowEl.classList.add("hidden");
  }

  try {
    const wr = await chrome.runtime.sendMessage({ type: "GET_LAST_WORKER_RESULT" });
    if (wr?.result?.output) {
      lastWorkerOutput = String(wr.result.output);
      workerBannerEl.classList.remove("hidden");
    } else {
      lastWorkerOutput = "";
      workerBannerEl.classList.add("hidden");
    }
  } catch {
    workerBannerEl.classList.add("hidden");
  }
}

function openSetup() {
  chrome.runtime.sendMessage({ type: "OPEN_SETUP" }).catch(() => {});
}

voiceToggleBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({
    type: isVoiceActive(currentVoiceState) ? "STOP_LISTENING" : "START_LISTENING",
  });
  await refreshAll();
});

muteBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "TOGGLE_MUTE" });
  await refreshAll();
});

stopJobBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "CANCEL_ACTIVE_TASK", reason: "popup_stop_button" });
  await refreshAll();
});

quietModeToggle.addEventListener("change", async () => {
  const mode = quietModeToggle.checked ? "quiet" : "normal";
  await chrome.runtime.sendMessage({ type: "SET_RESPONSE_MODE", mode });
});

voiceResponseToggle.addEventListener("change", async () => {
  const enabled = voiceResponseToggle.checked;
  await chrome.runtime.sendMessage({ type: "SET_VOICE_RESPONSE_ENABLED", enabled });
});

voiceLockToggle.addEventListener("change", async () => {
  await chrome.runtime.sendMessage({
    type: "SET_VOICE_SETTINGS",
    settings: { voiceLockEnabled: voiceLockToggle.checked },
  });
});

trainVoiceLink.addEventListener("click", (event) => {
  event.preventDefault();
  event.stopPropagation();
  openSetup();
});

confirmYesBtn.addEventListener("click", async () => {
  if (!pendingConfirmationId) return;
  await chrome.runtime.sendMessage({
    type: "RESOLVE_CONFIRMATION",
    confirmation_id: pendingConfirmationId,
    approved: true,
  });
  await refreshAll();
});

confirmNoBtn.addEventListener("click", async () => {
  if (!pendingConfirmationId) return;
  await chrome.runtime.sendMessage({
    type: "RESOLVE_CONFIRMATION",
    confirmation_id: pendingConfirmationId,
    approved: false,
  });
  await refreshAll();
});

bannerSetupBtn.addEventListener("click", openSetup);
openSetupLink.addEventListener("click", openSetup);

workerCopyBtn.addEventListener("click", async () => {
  if (!lastWorkerOutput) return;
  try {
    await navigator.clipboard.writeText(lastWorkerOutput);
    workerCopyBtn.textContent = "Copied!";
  } catch {
    workerCopyBtn.textContent = "Failed";
  }
  setTimeout(() => {
    workerCopyBtn.textContent = "Copy";
  }, 1500);
});

workerClearBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "CLEAR_LAST_WORKER_RESULT" });
  lastWorkerOutput = "";
  workerBannerEl.classList.add("hidden");
});

if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes.theme) {
      applyTheme(changes.theme.newValue);
    }
  });
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "OFFSCREEN_STATUS") {
    refreshAll();
  }
});

refreshAll();
