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

/**
 * Smart primary <video> picker (avoids sidebar ads and tiny feed previews):
 * 1. Prefer visible, in-viewport videos currently playing (!paused && !ended && readyState >= 2),
 *    choosing largest rendered area if multiple are playing.
 * 2. Otherwise pick the largest visible, in-viewport video with width >= 160 && height >= 90.
 * 3. Fallback: largest visible video with width > 0 && height > 0.
 */
export function findPrimaryVideo(videos = [], viewport = { width: 1280, height: 720 }) {
  const list = Array.from(videos || []);
  const measured = list
    .map((video) => {
      const rect = getRect(video);
      const area = rect.width * rect.height;
      const visible = rect.width > 0 && rect.height > 0;
      const inVp = isInViewport(rect, viewport);
      const playing =
        Boolean(video) &&
        !video.paused &&
        !video.ended &&
        (Number(video.readyState) || 0) >= 2;
      return { video, rect, area, visible, inVp, playing };
    })
    .filter((item) => item.visible);

  if (measured.length === 0) return null;

  const playingInVp = measured
    .filter((item) => item.inVp && item.playing)
    .sort((a, b) => b.area - a.area);
  if (playingInVp.length > 0) return playingInVp[0].video;

  const largeInVp = measured
    .filter(
      (item) =>
        item.inVp &&
        item.rect.width >= MIN_FALLBACK_VIDEO_WIDTH &&
        item.rect.height >= MIN_FALLBACK_VIDEO_HEIGHT
    )
    .sort((a, b) => b.area - a.area);
  if (largeInVp.length > 0) return largeInVp[0].video;

  measured.sort((a, b) => b.area - a.area);
  return measured[0].video;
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
