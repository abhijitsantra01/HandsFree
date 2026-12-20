import { getConfig } from "./core/config.js";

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
const errorLineEl = document.getElementById("error-line");
const voiceResponseToggle = document.getElementById("voice-response-toggle");
const overlayToggle = document.getElementById("overlay-toggle");
const cdpToggle = document.getElementById("cdp-toggle");
const openSetupLink = document.getElementById("open-setup-link");

let currentVoiceState = "idle";
let pendingConfirmationId = null;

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
    const missingSetup = !String(cfg.geminiApiKey || "").trim() || !cfg.micGranted;
    setupBannerEl.classList.toggle("hidden", !missingSetup);
    voiceResponseToggle.checked = cfg.voiceResponseEnabled !== false;
    overlayToggle.checked = Boolean(cfg.showOverlay);
    cdpToggle.checked = Boolean(cfg.enableCdp);
  } catch {
    // Ignore storage read errors.
  }

  try {
    const vs = await chrome.runtime.sendMessage({ type: "GET_VOICE_STATE" });
    if (vs) {
      currentVoiceState = vs.state || "idle";
      const badgeKey =
        vs.muted && currentVoiceState === "listening" ? "muted" : currentVoiceState;
      statusBadgeEl.textContent = badgeKey.toUpperCase();
      statusBadgeEl.className = `badge ${badgeKey}`;

      standbyBannerEl.classList.toggle("hidden", currentVoiceState !== "standby");
      voiceToggleBtn.textContent = isVoiceActive(currentVoiceState)
        ? "Stop Listening"
        : "Start Listening";
      muteBtn.textContent = vs.muted ? "Unmute" : "Mute";
      muteBtn.disabled = !isVoiceActive(currentVoiceState);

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

voiceResponseToggle.addEventListener("change", async () => {
  const enabled = voiceResponseToggle.checked;
  await chrome.runtime.sendMessage({ type: "SET_VOICE_RESPONSE_ENABLED", enabled });
});

overlayToggle.addEventListener("change", async () => {
  const enabled = overlayToggle.checked;
  await chrome.runtime.sendMessage({ type: "SET_SHOW_OVERLAY", enabled });
});

cdpToggle.addEventListener("change", async () => {
  const enabled = cdpToggle.checked;
  await chrome.runtime.sendMessage({ type: "SET_CDP_ENABLED", enabled });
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

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "OFFSCREEN_STATUS") {
    refreshAll();
  }
});

refreshAll();
