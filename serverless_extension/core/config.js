/**
 * SkyDiveLite Serverless — Local Config Store (BYOK + Models + Preferences)
 * Single source of truth for chrome.storage.local settings.
 */

export const ALLOWED_VOICE_LOCK_STRICTNESS = Object.freeze(["relaxed", "balanced", "strict"]);
export const ALLOWED_MIC_SENSITIVITY = Object.freeze(["standard", "high", "max"]);
export const ALLOWED_THEMES = Object.freeze(["dark", "light"]);

export const DEFAULT_CONFIG = Object.freeze({
  geminiApiKey: "",
  primaryModel: "models/gemini-4-live",
  fallbackModel: "models/gemini-3.8-live",
  thinkingLevel: "minimal",
  micGranted: false,
  enableCdp: true,
  showOverlay: true,
  voiceResponseEnabled: true,
  responseMode: "quiet",
  allowInterruption: true,
  sleepTimeoutSec: 15,
  theme: "dark",
  voiceLockEnabled: false,
  voiceLockStrictness: "balanced",
  micSensitivity: "standard",
  autoDuckMedia: true,
  voiceProfile: null,
  workerPrimaryModel: "gemini-3.5-flash-lite",
  workerFallbackModel: "gemini-3.1-flash-lite",
  workerThinkingLevel: "MEDIUM",
  languageCode: "en-US",
  voiceName: "",
});

export function normalizeMicSensitivity(value) {
  const s = String(value || "").toLowerCase();
  return ALLOWED_MIC_SENSITIVITY.includes(s) ? s : DEFAULT_CONFIG.micSensitivity;
}

export function normalizeTheme(value) {
  return String(value || "").toLowerCase() === "light" ? "light" : "dark";
}

export function normalizeVoiceLockStrictness(value) {
  const s = String(value || "").toLowerCase();
  return ALLOWED_VOICE_LOCK_STRICTNESS.includes(s) ? s : DEFAULT_CONFIG.voiceLockStrictness;
}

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
  merged.theme = normalizeTheme(merged.theme);
  merged.voiceLockEnabled = Boolean(merged.voiceLockEnabled);
  merged.voiceLockStrictness = normalizeVoiceLockStrictness(merged.voiceLockStrictness);
  merged.micSensitivity = normalizeMicSensitivity(merged.micSensitivity);
  merged.autoDuckMedia = merged.autoDuckMedia !== false;
  merged.voiceProfile =
    merged.voiceProfile && typeof merged.voiceProfile === "object" ? merged.voiceProfile : null;
  return merged;
}

export async function saveConfig(patch = {}) {
  const next = {};
  for (const key of CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      if (key === "voiceLockStrictness") {
        next[key] = normalizeVoiceLockStrictness(patch[key]);
      } else if (key === "micSensitivity") {
        next[key] = normalizeMicSensitivity(patch[key]);
      } else if (key === "theme") {
        next[key] = normalizeTheme(patch[key]);
      } else if (key === "voiceLockEnabled") {
        next[key] = Boolean(patch[key]);
      } else if (key === "autoDuckMedia") {
        next[key] = Boolean(patch[key]);
      } else {
        next[key] = patch[key];
      }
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
