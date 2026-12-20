/**
 * SkyDiveLite Serverless — Local Config Store (BYOK + Models + Preferences)
 * Single source of truth for chrome.storage.local settings.
 */

export const DEFAULT_CONFIG = Object.freeze({
  geminiApiKey: "",
  primaryModel: "models/gemini-4-live",
  fallbackModel: "models/gemini-3.8-live",
  thinkingLevel: "minimal",
  micGranted: false,
  enableCdp: true,
  showOverlay: true,
  voiceResponseEnabled: true,
  sleepTimeoutSec: 15,
  languageCode: "en-US",
  voiceName: "",
});

export function clampSleepTimeoutSec(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_CONFIG.sleepTimeoutSec;
  return Math.max(5, Math.min(300, Math.round(n)));
}

const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG);

export async function getConfig() {
  if (typeof chrome === "undefined" || !chrome.storage?.local) {
    return { ...DEFAULT_CONFIG };
  }
  const stored = await chrome.storage.local.get(CONFIG_KEYS);
  const merged = {
    ...DEFAULT_CONFIG,
    ...stored,
  };
  merged.sleepTimeoutSec = clampSleepTimeoutSec(merged.sleepTimeoutSec);
  return merged;
}

export async function saveConfig(patch = {}) {
  const next = {};
  for (const key of CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      next[key] = patch[key];
    }
  }
  if (typeof chrome !== "undefined" && chrome.storage?.local && Object.keys(next).length > 0) {
    await chrome.storage.local.set(next);
  }
  return await getConfig();
}

export async function resetConfig() {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    await chrome.storage.local.set({ ...DEFAULT_CONFIG });
  }
  return { ...DEFAULT_CONFIG };
}
