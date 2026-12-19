import {
  DEFAULT_CONFIG,
  clampSleepTimeoutSec,
  getConfig,
  resetConfig,
  saveConfig,
} from "./core/config.js";

const apiKeyInput = document.getElementById("api-key");
const toggleKeyBtn = document.getElementById("toggle-key-btn");
const primaryModelInput = document.getElementById("primary-model");
const fallbackModelInput = document.getElementById("fallback-model");
const thinkingLevelSelect = document.getElementById("thinking-level");
const sleepTimeoutInput = document.getElementById("sleep-timeout");
const saveBtn = document.getElementById("save-btn");
const resetBtn = document.getElementById("reset-btn");
const saveMsg = document.getElementById("save-msg");
const keyPill = document.getElementById("key-pill");

const micPill = document.getElementById("mic-pill");
const micBtn = document.getElementById("mic-btn");

const cdpPill = document.getElementById("cdp-pill");
const cdpBtn = document.getElementById("cdp-btn");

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

  if (cfg.geminiApiKey) {
    setPill(keyPill, "Key Saved", "ok");
  } else {
    setPill(keyPill, "Missing Key", "warn");
  }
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
  });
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
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) {
      track.stop();
    }
    updateMicState("granted");
  } catch {
    updateMicState("denied");
  }
});

cdpBtn.addEventListener("click", async () => {
  const cfg = await getConfig();
  const next = !cfg.enableCdp;
  await chrome.runtime.sendMessage({ type: "SET_CDP_ENABLED", enabled: next });
  await syncCdpUi();
});

syncConfigUi();
syncMicUi();
syncCdpUi();
