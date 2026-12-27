/**
 * SkyDiveLite Serverless — Pure Universal Video Control & Fullscreen Helpers
 * Zero browser-extension dependencies; directly unit-testable in Node.
 */

export const MIN_FALLBACK_VIDEO_WIDTH = 160;
export const MIN_FALLBACK_VIDEO_HEIGHT = 90;

export function isEditableElement(el) {
  if (!el) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  if (el.isContentEditable === true) return true;
  return String(el.contentEditable || "").toLowerCase() === "true";
}

function getRect(el) {
  if (!el || typeof el.getBoundingClientRect !== "function") {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  const r = el.getBoundingClientRect() || {};
  const left = Number(r.left) || 0;
  const top = Number(r.top) || 0;
  const width = Number(r.width) || 0;
  const height = Number(r.height) || 0;
  const right = Number.isFinite(r.right) ? Number(r.right) : left + width;
  const bottom = Number.isFinite(r.bottom) ? Number(r.bottom) : top + height;
  return { left, top, right, bottom, width, height };
}

function isInViewport(rect, viewport) {
  if (rect.width <= 0 || rect.height <= 0) return false;
  const vpW = Number(viewport?.width) || 1280;
  const vpH = Number(viewport?.height) || 720;
  return rect.right > 0 && rect.bottom > 0 && rect.left < vpW && rect.top < vpH;
}

function getIntersectionArea(rect, viewport) {
  const vpW = Number(viewport?.width) || 1280;
  const vpH = Number(viewport?.height) || 720;
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(vpW, rect.right);
  const bottom = Math.min(vpH, rect.bottom);
  return Math.max(0, right - left) * Math.max(0, bottom - top);
}

function getCenterProximityScore(rect, viewport) {
  const vpH = Number(viewport?.height) || 720;
  const centerY = rect.top + rect.height / 2;
  const distNorm = Math.min(1.5, Math.abs(centerY - vpH / 2) / Math.max(1, vpH / 2));
  return Math.max(0.15, 1.15 - distNorm * 0.75);
}

/**
 * Smart center-weighted primary <video> picker (avoids sidebar ads & snap neighbors):
 * Scores visible in-viewport videos by intersection area * vertical-center proximity,
 * preferring currently playing videos (!paused && !ended && readyState >= 2).
 */
export function findPrimaryVideo(videos = [], viewport = { width: 1280, height: 720 }) {
  const list = Array.from(videos || []);
  const measured = list
    .map((video) => {
      const rect = getRect(video);
      const area = rect.width * rect.height;
      const visible = rect.width > 0 && rect.height > 0;
      const inVp = isInViewport(rect, viewport);
      const intersectArea = getIntersectionArea(rect, viewport);
      const centerWeight = getCenterProximityScore(rect, viewport);
      const score = intersectArea * centerWeight;
      const playing =
        Boolean(video) &&
        !video.paused &&
        !video.ended &&
        (Number(video.readyState) || 0) >= 2;
      return { video, rect, area, visible, inVp, playing, score };
    })
    .filter((item) => item.visible);

  if (measured.length === 0) return null;

  const playingInVp = measured
    .filter((item) => item.inVp && item.playing)
    .sort((a, b) => b.score - a.score);
  if (playingInVp.length > 0) return playingInVp[0].video;

  const largeInVp = measured
    .filter(
      (item) =>
        item.inVp &&
        item.rect.width >= MIN_FALLBACK_VIDEO_WIDTH &&
        item.rect.height >= MIN_FALLBACK_VIDEO_HEIGHT
    )
    .sort((a, b) => b.score - a.score);
  if (largeInVp.length > 0) return largeInVp[0].video;

  measured.sort((a, b) => b.area - a.area);
  return measured[0].video;
}

const MUTE_LABEL_RE = /\b(mute|unmute|audio|sound|volume)\b/i;
const MUTE_EXCLUDE_RE = /\b(original audio|audio page|use audio|soundtrack|audio clip)\b/i;

export function getControlLabel(el) {
  if (!el) return "";
  const parts = [];
  if (typeof el.getAttribute === "function") {
    const aria = el.getAttribute("aria-label");
    const title = el.getAttribute("title");
    if (aria) parts.push(aria);
    if (title) parts.push(title);
  }
  if (typeof el.querySelector === "function") {
    const svgTitle = el.querySelector("svg title");
    const svgAria = el.querySelector("svg[aria-label]");
    if (svgTitle?.textContent) parts.push(svgTitle.textContent);
    if (svgAria?.getAttribute) {
      const sa = svgAria.getAttribute("aria-label");
      if (sa) parts.push(sa);
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

export function isMuteControlCandidate(el) {
  if (!el) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "A") return false;
  const role = typeof el.getAttribute === "function" ? String(el.getAttribute("role") || "").toLowerCase() : "";
  if (tag !== "BUTTON" && role !== "button") return false;
  const label = getControlLabel(el);
  if (!label) return false;
  if (MUTE_EXCLUDE_RE.test(label)) return false;
  if (!MUTE_LABEL_RE.test(label)) return false;
  const rect = getRect(el);
  return rect.width > 0 && rect.height > 0;
}

export function findNativeMuteButton(candidates = []) {
  for (const el of candidates) {
    if (isMuteControlCandidate(el)) return el;
  }
  return null;
}

export function shouldSkipIdempotentMute(action, isCurrentlyMuted) {
  if (action === "mute" && isCurrentlyMuted === true) return true;
  if (action === "unmute" && isCurrentlyMuted === false) return true;
  return false;
}

/**
 * Clear editable focus trap (input/textarea/contentEditable) before sending "f",
 * then focus the player wrapper or primary <video> element.
 */
export function preparePlayerFocusForFullscreen(doc, video) {
  let blurredInput = false;
  const active = doc?.activeElement || null;
  if (isEditableElement(active)) {
    if (typeof active.blur === "function") active.blur();
    blurredInput = true;
  }
  const player =
    (doc && typeof doc.querySelector === "function" && doc.querySelector("#movie_player, .html5-video-player")) ||
    video?.parentElement ||
    video ||
    null;
  if (player && typeof player.focus === "function") {
    player.focus();
  }
  return {
    blurredInput,
    focusedTarget: player?.id || player?.tagName || null,
  };
}

/**
 * Deterministic 4-step enter-fullscreen orchestration (runs inside withDebugger):
 * 1. Clear editable focus trap and focus player container / primary <video>.
 * 2. Dispatch trusted "f" keypress via CDP.
 * 3. Verify document.fullscreenElement after ~100 ms.
 * 4. If still not fullscreen, call .requestFullscreen() via Runtime.evaluate (userGesture: true)
 *    on the primary <video> or immediate player wrapper and re-verify.
 */
export async function runDeterministicFullscreen({
  clearFocusAndPrepare,
  dispatchTrustedKeyF,
  checkFullscreen,
  requestFullscreenFallback,
  verifyDelayMs = 100,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const already = await checkFullscreen();
  if (already) {
    return { ok: true, fullscreen: true, method: "already_fullscreen", blurredInput: false };
  }

  const prep = (await clearFocusAndPrepare()) || { blurredInput: false };
  await dispatchTrustedKeyF();
  if (verifyDelayMs > 0) {
    await sleepFn(verifyDelayMs);
  }

  const afterKey = await checkFullscreen();
  if (afterKey) {
    return {
      ok: true,
      fullscreen: true,
      method: "cdp_key_f",
      blurredInput: Boolean(prep.blurredInput),
    };
  }

  const fallbackRes = (await requestFullscreenFallback()) || {};
  const afterFallback = Boolean(fallbackRes.fullscreen) || (await checkFullscreen());
  if (afterFallback) {
    return {
      ok: true,
      fullscreen: true,
      method: fallbackRes.method || "cdp_request_fullscreen",
      blurredInput: Boolean(prep.blurredInput),
    };
  }

  return {
    ok: false,
    fullscreen: false,
    error: fallbackRes.error || "Fullscreen verification failed (document.fullscreenElement is null).",
    blurredInput: Boolean(prep.blurredInput),
  };
}

// ---------------------------------------------------------------------------
// Auto-Ducking Media State Helpers (pure, unit-testable)
// ---------------------------------------------------------------------------

export const DUCK_TARGET_VOLUME = 0.35;
export const DUCK_MIN_VOLUME = 0.15;
export const USER_OVERRIDE_MEDIA_ACTIONS = new Set([
  "mute",
  "unmute",
  "set_volume",
  "volume_up",
  "volume_down",
]);

/**
 * Compute temporary ducked volume (0..1 scale).
 * Returns null if current volume is already at or below DUCK_TARGET_VOLUME
 * (never lower further or mute).
 */
export function computeDuckedVolume(currentVolume, targetVolume = DUCK_TARGET_VOLUME) {
  const cur = Number(currentVolume);
  if (!Number.isFinite(cur) || cur <= targetVolume) return null;
  return Math.max(DUCK_MIN_VOLUME, Math.min(cur, targetVolume));
}

/**
 * Tracks pre-duck volume per tab for one wake session and guards restores
 * against overwriting user-requested mute/volume changes.
 */
export class MediaDuckTracker {
  constructor() {
    this._tabs = new Map();
  }

  get size() {
    return this._tabs.size;
  }

  has(tabId) {
    return this._tabs.has(tabId);
  }

  recordDuck(tabId, { savedVolumePct, savedMuted = false, method = "html5" } = {}) {
    if (typeof tabId !== "number" || this._tabs.has(tabId)) return false;
    const pct = Number(savedVolumePct);
    if (!Number.isFinite(pct) || pct <= 0) return false;
    this._tabs.set(tabId, {
      savedVolumePct: Math.max(0, Math.min(100, Math.round(pct))),
      savedMuted: Boolean(savedMuted),
      method: String(method || "html5"),
      userOverridden: false,
      duckedAt: Date.now(),
    });
    return true;
  }

  markUserOverride(tabId) {
    const entry = this._tabs.get(tabId);
    if (!entry) return false;
    entry.userOverridden = true;
    return true;
  }

  getPreDuckVolumePct(tabId) {
    const entry = this._tabs.get(tabId);
    if (!entry || entry.userOverridden) return null;
    return entry.savedVolumePct;
  }

  getRestorableEntries() {
    const out = [];
    for (const [tabId, entry] of this._tabs.entries()) {
      if (!entry.userOverridden) {
        out.push({
          tabId,
          savedVolumePct: entry.savedVolumePct,
          savedMuted: entry.savedMuted,
          method: entry.method,
        });
      }
    }
    return out;
  }

  clearTab(tabId) {
    return this._tabs.delete(tabId);
  }

  clearAll() {
    this._tabs.clear();
  }
}
