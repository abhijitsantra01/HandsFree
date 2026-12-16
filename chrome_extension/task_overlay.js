/**
 * SkyDiveLite — Chromatic Background-Task Overlay (task_overlay.js)
 *
 * Renders an isolated Shadow DOM prismatic viewport edge aura and a frosted
 * top-right status pill driven by chrome_extension/assets/thinking_orb.json
 * colors & layer orientations using pure GPU-composited CSS @keyframes
 * (zero requestAnimationFrame loops, zero innerHTML).
 */

(() => {
  "use strict";

  const HOST_ID = "skydive-chromatic-host";
  const SAFETY_TIMEOUT_MS = 12_000;

  const OVERLAY_CSS = `
    @property --sd-angle {
      syntax: "<angle>";
      initial-value: 0deg;
      inherits: false;
    }

    @keyframes sd-rotate {
      to {
        --sd-angle: 360deg;
      }
    }

    @keyframes sd-orb-spin {
      0% {
        transform: rotateX(24deg) rotateY(0deg) rotateZ(0deg);
      }
      50% {
        transform: rotateX(-24deg) rotateY(180deg) rotateZ(-80deg);
      }
      100% {
        transform: rotateX(24deg) rotateY(360deg) rotateZ(-132deg);
      }
    }

    @keyframes sd-orb-breathe {
      0%, 100% {
        opacity: 0.35;
        transform: rotate(0deg) scale(0.68);
      }
      50% {
        opacity: 0.85;
        transform: rotate(180deg) scale(1);
      }
    }

    .sd-frame {
      position: fixed;
      inset: 0;
      pointer-events: none;
      opacity: 0;
      transition: opacity 200ms ease;
      box-shadow:
        inset 0 0 18px rgba(0, 187, 249, 0.34),
        inset 0 0 10px rgba(155, 93, 229, 0.28);
    }

    .sd-frame::before {
      content: "";
      position: absolute;
      inset: 0;
      padding: 3px;
      background: conic-gradient(
        from var(--sd-angle),
        #00f5d4,
        #00bbf9,
        #9b5de5,
        #f15bb5,
        #fee440,
        #00f5d4
      );
      -webkit-mask:
        linear-gradient(#fff 0 0) content-box,
        linear-gradient(#fff 0 0);
      -webkit-mask-composite: xor;
      mask:
        linear-gradient(#fff 0 0) content-box,
        linear-gradient(#fff 0 0);
      mask-composite: exclude;
      animation: sd-rotate 4.5s linear infinite;
      animation-play-state: paused;
    }

    .sd-frame.sd-visible::before {
      animation-play-state: running;
    }

    .sd-pill {
      position: fixed;
      top: 12px;
      right: 18px;
      transform: translateY(-6px);
      display: inline-flex;
      align-items: center;
      gap: 10px;
      padding: 7px 16px 7px 10px;
      border-radius: 999px;
      background: rgba(13, 16, 26, 0.86);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      color: #f4f7ff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12.5px;
      font-weight: 500;
      letter-spacing: 0.01em;
      white-space: nowrap;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.38);
      opacity: 0;
      transition: opacity 200ms ease, transform 200ms ease;
      pointer-events: none;
    }

    .sd-pill::before {
      content: "";
      position: absolute;
      inset: 0;
      padding: 1.5px;
      border-radius: inherit;
      background: conic-gradient(
        from var(--sd-angle),
        #00f5d4,
        #00bbf9,
        #9b5de5,
        #f15bb5,
        #fee440,
        #00f5d4
      );
      -webkit-mask:
        linear-gradient(#fff 0 0) content-box,
        linear-gradient(#fff 0 0);
      -webkit-mask-composite: xor;
      mask:
        linear-gradient(#fff 0 0) content-box,
        linear-gradient(#fff 0 0);
      mask-composite: exclude;
      animation: sd-rotate 3.5s linear infinite;
      animation-play-state: paused;
    }

    .sd-pill.sd-visible::before {
      animation-play-state: running;
    }

    .sd-lottie-orb {
      position: relative;
      width: 28px;
      height: 28px;
      perspective: 120px;
      flex-shrink: 0;
      border-radius: 50%;
      background: radial-gradient(circle at 35% 35%, rgba(255, 84, 56, 0.42), rgba(66, 73, 229, 0.32));
    }

    .sd-orb-stage {
      position: relative;
      width: 100%;
      height: 100%;
      transform-style: preserve-3d;
      animation: sd-orb-spin 7.5s linear infinite;
      animation-play-state: paused;
    }

    .sd-pill.sd-visible .sd-orb-stage {
      animation-play-state: running;
    }

    .sd-orb-layer {
      position: absolute;
      inset: 1px;
      border-radius: 50%;
      mix-blend-mode: screen;
      animation: sd-orb-breathe 3.6s ease-in-out infinite;
      animation-play-state: paused;
    }

    .sd-pill.sd-visible .sd-orb-layer {
      animation-play-state: running;
    }

    .sd-visible {
      opacity: 1;
    }

    .sd-pill.sd-visible {
      transform: translateY(0);
    }

    .sd-hidden {
      display: none !important;
    }
  `;

  const staleHost = document.getElementById(HOST_ID);
  if (staleHost) {
    staleHost.remove();
  }

  let hostEl = null;
  let root = null;
  let frameEl = null;
  let pillEl = null;
  let labelEl = null;
  let orbStageEl = null;
  let safetyTimer = null;
  let isActive = false;
  let isSuspended = false;

  let lottieData = null;
  let lottieLoadPromise = null;
  let layersBuilt = false;

  function rgbCss(rgba, alpha = 1) {
    if (!Array.isArray(rgba) || rgba.length < 3) {
      return `rgba(120, 120, 255, ${alpha})`;
    }
    const r = Math.round(rgba[0] * 255);
    const g = Math.round(rgba[1] * 255);
    const b = Math.round(rgba[2] * 255);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  async function loadLottieOrb() {
    if (lottieData) return lottieData;
    if (lottieLoadPromise) return lottieLoadPromise;

    lottieLoadPromise = (async () => {
      try {
        const url = chrome.runtime.getURL("assets/thinking_orb.json");
        const res = await fetch(url);
        if (!res.ok) return null;
        lottieData = await res.json();
        buildOrbLayers(orbStageEl, lottieData);
        return lottieData;
      } catch {
        return null;
      }
    })();
    return lottieLoadPromise;
  }

  function buildOrbLayers(stageEl, data, { forceRun = false } = {}) {
    if (!stageEl || !data) return;
    if (stageEl === orbStageEl && layersBuilt) return;

    const layers = Array.isArray(data.layers) ? data.layers : [];
    const discLayers = layers.filter(
      (l) => Array.isArray(l.ef) && l.ef.some((e) => e.mn === "ADBE Tint")
    );

    stageEl.replaceChildren();
    discLayers.forEach((layer, idx) => {
      const tint = layer.ef.find((e) => e.mn === "ADBE Tint");
      const c1 = tint?.ef?.[0]?.v?.k || [1, 0.33, 0.22, 1];
      const c2 = tint?.ef?.[1]?.v?.k || [0.26, 0.29, 0.9, 1];
      const el = document.createElement("div");
      el.className = "sd-orb-layer";
      el.style.background = `linear-gradient(${110 + idx * 18}deg, ${rgbCss(c1, 0.9)}, ${rgbCss(c2, 0.9)})`;
      el.style.animationDelay = `${(-idx * 0.35).toFixed(2)}s`;
      if (forceRun) {
        el.style.position = "absolute";
        el.style.inset = "1px";
        el.style.borderRadius = "50%";
        el.style.mixBlendMode = "screen";
        el.style.animation = `sd-orb-breathe 3.6s ease-in-out ${(-idx * 0.35).toFixed(2)}s infinite`;
      }
      stageEl.appendChild(el);
    });

    if (stageEl === orbStageEl) {
      layersBuilt = true;
    }
  }

  function ensureHost() {
    if (hostEl && hostEl.isConnected && root && frameEl && pillEl && labelEl) {
      return true;
    }
    const mountTarget = document.documentElement || document.body;
    if (!mountTarget) {
      return false;
    }

    hostEl = document.getElementById(HOST_ID);
    if (!hostEl) {
      hostEl = document.createElement("div");
      hostEl.id = HOST_ID;
      hostEl.setAttribute("data-skydive-ignore", "true");
      hostEl.style.cssText = [
        "position: fixed",
        "inset: 0",
        "width: 100vw",
        "height: 100vh",
        "pointer-events: none",
        "z-index: 2147483647",
        "margin: 0",
        "padding: 0",
        "border: 0",
        "background: transparent",
      ].join(";");
      mountTarget.appendChild(hostEl);
    }

    root = hostEl.shadowRoot || hostEl.attachShadow({ mode: "open" });
    if (!root.querySelector(".sd-frame")) {
      const styleEl = document.createElement("style");
      styleEl.textContent = OVERLAY_CSS;

      const fEl = document.createElement("div");
      fEl.className = "sd-frame";
      fEl.setAttribute("aria-hidden", "true");

      const pEl = document.createElement("div");
      pEl.className = "sd-pill";
      pEl.setAttribute("aria-hidden", "true");

      const orbWrap = document.createElement("span");
      orbWrap.className = "sd-lottie-orb";

      const stage = document.createElement("span");
      stage.className = "sd-orb-stage";
      orbWrap.appendChild(stage);

      const lbl = document.createElement("span");
      lbl.className = "sd-label";
      lbl.textContent = "SkyDiveLite";

      pEl.appendChild(orbWrap);
      pEl.appendChild(lbl);

      root.replaceChildren(styleEl, fEl, pEl);
    }

    frameEl = root.querySelector(".sd-frame");
    pillEl = root.querySelector(".sd-pill");
    labelEl = root.querySelector(".sd-label");
    orbStageEl = root.querySelector(".sd-orb-stage");
    buildOrbLayers(orbStageEl, lottieData);
    return Boolean(frameEl && pillEl && labelEl);
  }

  function render() {
    if (!frameEl || !pillEl) {
      return;
    }
    const shouldShow = isActive && !isSuspended;
    frameEl.classList.toggle("sd-hidden", isSuspended);
    pillEl.classList.toggle("sd-hidden", isSuspended);
    frameEl.classList.toggle("sd-visible", shouldShow);
    pillEl.classList.toggle("sd-visible", shouldShow);
    if (shouldShow) {
      loadLottieOrb();
    }
  }

  function clearSafetyTimer() {
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
  }

  function show(label = "SkyDiveLite") {
    if (!ensureHost()) {
      return;
    }
    isActive = true;
    if (labelEl && label) {
      labelEl.textContent = String(label);
    }
    clearSafetyTimer();
    safetyTimer = setTimeout(() => {
      hide();
    }, SAFETY_TIMEOUT_MS);
    render();
  }

  function hide() {
    isActive = false;
    clearSafetyTimer();
    render();
  }

  function setSuspended(flag) {
    isSuspended = Boolean(flag);
    render();
  }

  globalThis.SkyDiveOverlay = Object.freeze({
    show,
    hide,
    setSuspended,
  });

  globalThis.SkyDiveLottieOrb = Object.freeze({
    async mount(containerEl) {
      if (!containerEl) return () => {};
      const data = await loadLottieOrb();
      if (!data) return () => {};
      const doc = containerEl.ownerDocument;
      if (doc && !doc.getElementById("skydive-orb-keyframes")) {
        const s = doc.createElement("style");
        s.id = "skydive-orb-keyframes";
        s.textContent = `
          @keyframes sd-orb-spin {
            0% { transform: rotateX(24deg) rotateY(0deg) rotateZ(0deg); }
            50% { transform: rotateX(-24deg) rotateY(180deg) rotateZ(-80deg); }
            100% { transform: rotateX(24deg) rotateY(360deg) rotateZ(-132deg); }
          }
          @keyframes sd-orb-breathe {
            0%, 100% { opacity: 0.35; transform: rotate(0deg) scale(0.68); }
            50% { opacity: 0.85; transform: rotate(180deg) scale(1); }
          }
        `;
        (doc.head || doc.documentElement)?.appendChild(s);
      }
      const stage = document.createElement("div");
      stage.style.cssText =
        "position:relative;width:100%;height:100%;transform-style:preserve-3d;animation:sd-orb-spin 7.5s linear infinite;";
      buildOrbLayers(stage, data, { forceRun: true });
      containerEl.replaceChildren(stage);
      return () => {
        containerEl.replaceChildren();
      };
    },
  });
})();
