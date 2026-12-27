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

    .sd-stop-btn {
      pointer-events: auto;
      margin-left: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid rgba(255, 107, 107, 0.55);
      background: rgba(231, 76, 60, 0.25);
      color: #fecaca;
      font-size: 11px;
      font-weight: 700;
      cursor: pointer;
    }
    .sd-stop-btn:hover {
      background: rgba(231, 76, 60, 0.45);
      color: #fff;
    }

    .sd-result-card {
      position: fixed;
      top: 56px;
      right: 18px;
      width: min(420px, calc(100vw - 36px));
      max-height: min(68vh, 520px);
      display: flex;
      flex-direction: column;
      border-radius: 12px;
      background: rgba(15, 17, 23, 0.96);
      border: 1px solid rgba(124, 92, 255, 0.45);
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.52);
      color: #eef2f9;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12.5px;
      pointer-events: auto;
      overflow: hidden;
    }

    .sd-rc-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      background: rgba(23, 27, 36, 0.9);
    }

    .sd-rc-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .sd-rc-title {
      font-weight: 600;
      font-size: 12.5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .sd-rc-badge {
      font-size: 10px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 999px;
      background: rgba(124, 92, 255, 0.22);
      color: #c4b5fd;
      border: 1px solid rgba(124, 92, 255, 0.45);
      flex-shrink: 0;
    }

    .sd-rc-close {
      background: none;
      border: none;
      color: #93a0b8;
      font-size: 16px;
      line-height: 1;
      cursor: pointer;
      padding: 2px 6px;
      border-radius: 6px;
    }

    .sd-rc-close:hover {
      background: rgba(255, 255, 255, 0.08);
      color: #fff;
    }

    .sd-rc-body {
      margin: 0;
      padding: 12px;
      overflow: auto;
      flex: 1;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      line-height: 1.5;
      white-space: pre;
      tab-size: 2;
      color: #e2e8f0;
      background: rgba(10, 12, 18, 0.92);
    }

    .sd-rc-footer {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      padding: 9px 12px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      background: rgba(23, 27, 36, 0.9);
    }

    .sd-rc-btn {
      padding: 6px 12px;
      border-radius: 7px;
      border: 1px solid #334155;
      background: #1e2433;
      color: #e2e8f0;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }

    .sd-rc-btn:hover {
      background: #283044;
    }

    .sd-rc-btn.primary {
      background: #7c5cff;
      border-color: #7c5cff;
      color: #fff;
    }

    .sd-rc-btn.primary:hover {
      background: #8f72ff;
    }

    /* Short Text Reply & Permission Pill (matches HandsFree matte charcoal / warm cream light themes) */
    .sd-reply-pill {
      position: fixed;
      bottom: 20px;
      right: 20px;
      display: flex;
      flex-direction: column;
      max-width: min(440px, calc(100vw - 32px));
      min-width: 260px;
      padding: 14px 16px;
      border-radius: 12px;
      background: #1f1f22;
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #f2f2f3;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.38);
      font-family: "Helvetica Neue", Arial, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 15.5px;
      font-weight: 450;
      line-height: 1.45;
      pointer-events: auto;
      opacity: 0;
      transform: translateY(8px);
      transition: opacity 150ms cubic-bezier(0.2, 0, 0, 1), transform 150ms cubic-bezier(0.2, 0, 0, 1);
      z-index: 2;
      box-sizing: border-box;
    }

    .sd-reply-pill.sd-rp-visible {
      opacity: 1;
      transform: translateY(0);
    }

    .sd-reply-pill[data-theme="light"] {
      background: #faf8f5;
      border-color: rgba(39, 34, 28, 0.16);
      color: #211e1a;
      box-shadow: 0 14px 36px rgba(33, 30, 26, 0.16);
    }

    .sd-rp-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }

    .sd-rp-text {
      margin: 0;
      flex: 1;
      min-width: 0;
      font-size: 15.5px;
      font-weight: 450;
      line-height: 1.45;
      white-space: normal;
      overflow-wrap: anywhere;
      word-break: break-word;
      color: inherit;
    }

    .sd-rp-close {
      background: transparent;
      border: none;
      color: #8a8a93;
      font-size: 18px;
      line-height: 1;
      padding: 2px 6px;
      margin: -2px -4px 0 0;
      border-radius: 6px;
      cursor: pointer;
      flex-shrink: 0;
      align-self: flex-start;
    }

    .sd-rp-close:hover {
      background: rgba(255, 255, 255, 0.08);
      color: #f2f2f3;
    }

    .sd-reply-pill[data-theme="light"] .sd-rp-close {
      color: #7b746a;
    }

    .sd-reply-pill[data-theme="light"] .sd-rp-close:hover {
      background: rgba(39, 34, 28, 0.08);
      color: #211e1a;
    }

    .sd-rp-meta {
      margin-top: 8px;
      font-size: 12px;
      color: #8a8a93;
      font-family: "Cascadia Mono", ui-monospace, Consolas, monospace;
      letter-spacing: 0.02em;
    }

    .sd-reply-pill[data-theme="light"] .sd-rp-meta {
      color: #7b746a;
    }

    .sd-rp-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 12px;
    }

    .sd-rp-btn {
      padding: 7px 14px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: #28282c;
      color: #f2f2f3;
      font-size: 14px;
      font-weight: 500;
      line-height: 1.2;
      cursor: pointer;
    }

    .sd-rp-btn:focus-visible {
      outline: 2px solid rgba(244, 244, 245, 0.45);
      outline-offset: 2px;
    }

    .sd-rp-btn:hover {
      background: #323237;
    }

    .sd-rp-btn.primary {
      background: #f2f2f3;
      border-color: #f2f2f3;
      color: #1f1f22;
    }

    .sd-rp-btn.primary:hover {
      background: #e2e2e5;
    }

    .sd-reply-pill[data-theme="light"] .sd-rp-btn {
      background: #fffdf8;
      border-color: rgba(39, 34, 28, 0.18);
      color: #211e1a;
    }

    .sd-reply-pill[data-theme="light"] .sd-rp-btn:focus-visible {
      outline-color: rgba(39, 34, 28, 0.45);
    }

    .sd-reply-pill[data-theme="light"] .sd-rp-btn:hover {
      background: #efe9dd;
    }

    .sd-reply-pill[data-theme="light"] .sd-rp-btn.primary {
      background: #211e1a;
      border-color: #211e1a;
      color: #f8f4ec;
    }

    .sd-reply-pill[data-theme="light"] .sd-rp-btn.primary:hover {
      background: #35302a;
    }

    .sd-rp-header {
      font-size: 11.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #fcd34d;
      margin-bottom: 6px;
    }

    .sd-reply-pill[data-theme="light"] .sd-rp-header {
      color: #b45309;
    }

    .sd-goal-pill {
      position: fixed;
      bottom: 18px;
      left: 18px;
      max-width: min(440px, calc(100vw - 36px));
      padding: 13px 16px;
      border-radius: 12px;
      background: rgba(31, 31, 34, 0.96);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
      color: #f2f2f3;
      font-family: "Helvetica Neue", Arial, sans-serif;
      font-size: 14.5px;
      line-height: 1.45;
      pointer-events: auto;
      z-index: 2147483647;
    }

    .sd-goal-pill[data-theme="light"] {
      background: rgba(248, 244, 236, 0.97);
      border-color: rgba(39, 34, 28, 0.16);
      box-shadow: 0 10px 28px rgba(39, 34, 28, 0.18);
      color: #211e1a;
    }

    .sd-gp-top {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;
      font-size: 12.5px;
    }

    .sd-gp-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #22c55e;
      flex-shrink: 0;
    }

    .sd-gp-dot.running {
      animation: sd-orb-breathe 1.6s ease-in-out infinite;
    }

    .sd-gp-dot.paused {
      background: #f59e0b;
    }

    .sd-gp-dot.stopped,
    .sd-gp-dot.failed {
      background: #ef4444;
    }

    .sd-gp-step {
      font-family: "Cascadia Mono", ui-monospace, Consolas, monospace;
      color: #b4b4bc;
    }

    .sd-goal-pill[data-theme="light"] .sd-gp-step {
      color: #575148;
    }

    .sd-gp-model {
      margin-left: auto;
      padding: 2px 7px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      color: #d4d4d8;
      font-size: 11px;
      font-weight: 500;
    }

    .sd-goal-pill[data-theme="light"] .sd-gp-model {
      background: rgba(39, 34, 28, 0.08);
      color: #35302a;
    }

    .sd-gp-msg {
      margin: 0;
      font-size: 14.5px;
      white-space: normal;
      overflow-wrap: anywhere;
    }

    .sd-gp-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-top: 10px;
    }

    .sd-gp-btn {
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: #28282c;
      color: #f2f2f3;
      font-size: 13.5px;
      font-weight: 500;
      cursor: pointer;
    }

    .sd-gp-btn:hover {
      background: #323237;
    }

    .sd-gp-btn.primary {
      background: #f2f2f3;
      border-color: #f2f2f3;
      color: #1f1f22;
    }

    .sd-gp-btn.danger {
      color: #fca5a5;
      border-color: rgba(239, 68, 68, 0.35);
      margin-left: auto;
    }

    .sd-goal-pill[data-theme="light"] .sd-gp-btn {
      background: #fffdf8;
      border-color: rgba(39, 34, 28, 0.18);
      color: #211e1a;
    }

    .sd-goal-pill[data-theme="light"] .sd-gp-btn.primary {
      background: #211e1a;
      border-color: #211e1a;
      color: #f8f4ec;
    }

    .sd-goal-pill[data-theme="light"] .sd-gp-btn.danger {
      color: #b91c1c;
      border-color: rgba(220, 38, 38, 0.3);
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
      lbl.textContent = "HandsFree";

      const stopBtn = document.createElement("button");
      stopBtn.className = "sd-stop-btn sd-hidden";
      stopBtn.type = "button";
      stopBtn.textContent = "✕ Stop";
      stopBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        chrome.runtime.sendMessage({ type: "CANCEL_ACTIVE_TASK", reason: "overlay_stop_button" }).catch(() => {});
      });

      pEl.appendChild(orbWrap);
      pEl.appendChild(lbl);
      pEl.appendChild(stopBtn);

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

  function show(label = "HandsFree") {
    if (!ensureHost()) {
      return;
    }
    isActive = true;
    const text = String(label || "HandsFree");
    if (labelEl) {
      labelEl.textContent = text;
    }
    const stopBtn = root?.querySelector(".sd-stop-btn");
    if (stopBtn) {
      stopBtn.classList.toggle("sd-hidden", !/solving|writing/i.test(text));
    }
    clearSafetyTimer();
    safetyTimer = setTimeout(() => {
      hide();
    }, /solving|writing/i.test(text) ? 50_000 : SAFETY_TIMEOUT_MS);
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

  let resultCardEl = null;

  function hideResultCard() {
    if (resultCardEl) {
      resultCardEl.remove();
      resultCardEl = null;
    }
  }

  function insertTextIntoActiveElement(text, { replace = false } = {}) {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) {
      return false;
    }
    const tag = (active.tagName || "").toLowerCase();
    if (tag === "textarea" || (tag === "input" && /^(text|search|url|email|tel|)$/i.test(active.type || ""))) {
      if (active.disabled || active.readOnly) return false;
      const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      let next;
      if (replace) {
        next = text;
      } else {
        const start = typeof active.selectionStart === "number" ? active.selectionStart : active.value.length;
        const end = typeof active.selectionEnd === "number" ? active.selectionEnd : active.value.length;
        next = active.value.slice(0, start) + text + active.value.slice(end);
      }
      if (setter) {
        setter.call(active, next);
      } else {
        active.value = next;
      }
      active.dispatchEvent(new Event("input", { bubbles: true }));
      active.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    if (active.isContentEditable) {
      try {
        if (replace) {
          document.execCommand("selectAll", false, null);
        }
        const ok = document.execCommand("insertText", false, text);
        if (ok) return true;
      } catch {
        // Fallback to selection range insertion below.
      }
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        if (replace) {
          active.textContent = text;
        } else {
          range.deleteContents();
          range.insertNode(document.createTextNode(text));
          range.collapse(false);
        }
        active.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }
    }
    return false;
  }

  function showResultCard({
    title = "Result",
    modelUsed = "3.5 Flash-Lite",
    output = "",
    language = "",
    filename = "",
    targetCell = "",
  } = {}) {
    if (!ensureHost()) return;
    hideResultCard();

    const textOutput = String(output || "");
    const langLower = String(language || "").toLowerCase();
    const resolvedFilename = String(filename || "").trim() || (langLower === "html" ? "output.html" : "output.txt");
    const isHtml = langLower === "html" || langLower === "htm" || /\.html?$/i.test(resolvedFilename);

    const card = document.createElement("div");
    card.className = "sd-result-card";

    const header = document.createElement("div");
    header.className = "sd-rc-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "sd-rc-title-wrap";

    const titleEl = document.createElement("span");
    titleEl.className = "sd-rc-title";
    titleEl.textContent = String(title || "Result");

    const badgeEl = document.createElement("span");
    badgeEl.className = "sd-rc-badge";
    badgeEl.textContent = language ? `${modelUsed} • ${language}` : String(modelUsed);

    titleWrap.append(titleEl, badgeEl);

    const closeBtn = document.createElement("button");
    closeBtn.className = "sd-rc-close";
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Close result card");
    closeBtn.addEventListener("click", hideResultCard);

    header.append(titleWrap, closeBtn);

    const pre = document.createElement("pre");
    pre.className = "sd-rc-body";
    const code = document.createElement("code");
    code.textContent = textOutput;
    pre.appendChild(code);

    const footer = document.createElement("div");
    footer.className = "sd-rc-footer";

    if (isHtml) {
      const previewBtn = document.createElement("button");
      previewBtn.className = "sd-rc-btn";
      previewBtn.type = "button";
      previewBtn.textContent = "Preview";
      previewBtn.addEventListener("click", () => {
        const blob = new Blob([textOutput], { type: "text/html;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        window.open(url, "_blank", "noopener,noreferrer");
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      });
      footer.appendChild(previewBtn);
    }

    const downloadBtn = document.createElement("button");
    downloadBtn.className = "sd-rc-btn";
    downloadBtn.type = "button";
    downloadBtn.textContent = "Download";
    downloadBtn.addEventListener("click", () => {
      const blob = new Blob([textOutput], { type: isHtml ? "text/html;charset=utf-8" : "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = resolvedFilename;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    });

    const insertBtn = document.createElement("button");
    insertBtn.className = "sd-rc-btn";
    insertBtn.type = "button";
    insertBtn.textContent = "Insert";
    insertBtn.addEventListener("click", async () => {
      insertBtn.disabled = true;
      insertBtn.textContent = "Inserting...";
      try {
        const res = await chrome.runtime.sendMessage({
          type: "INSERT_LAST_WORKER_RESULT",
          targetCell: targetCell || "",
        });
        if (res?.ok) {
          insertBtn.textContent = res.cell ? `Inserted at ${res.cell}` : "Inserted!";
        } else {
          const fallbackOk = insertTextIntoActiveElement(textOutput);
          insertBtn.textContent = fallbackOk
            ? "Inserted!"
            : `Failed: ${(res?.error || "No editor focused").slice(0, 24)}`;
        }
      } catch {
        const fallbackOk = insertTextIntoActiveElement(textOutput);
        insertBtn.textContent = fallbackOk ? "Inserted!" : "No input focused";
      }
      setTimeout(() => {
        insertBtn.disabled = false;
        insertBtn.textContent = "Insert";
      }, 2200);
    });

    const copyBtn = document.createElement("button");
    copyBtn.className = "sd-rc-btn primary";
    copyBtn.type = "button";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(textOutput);
        copyBtn.textContent = "Copied!";
      } catch {
        copyBtn.textContent = "Copy failed";
      }
      setTimeout(() => {
        copyBtn.textContent = "Copy";
      }, 1500);
    });

    footer.append(downloadBtn, insertBtn, copyBtn);
    card.append(header, pre, footer);
    root.appendChild(card);
    resultCardEl = card;
  }

  let replyPillEl = null;
  let replyPillTimer = null;
  let replyPillPinned = false;
  let replyPillHovered = false;
  let replyPillTheme = "dark";

  function clearReplyPillTimer() {
    if (replyPillTimer !== null) {
      clearTimeout(replyPillTimer);
      replyPillTimer = null;
    }
  }

  function scheduleReplyPillAutoHide(ms = 6500) {
    clearReplyPillTimer();
    if (replyPillPinned || replyPillHovered) return;
    replyPillTimer = setTimeout(() => {
      replyPillTimer = null;
      if (!replyPillPinned && !replyPillHovered) {
        hideReplyPill();
      }
    }, ms);
  }

  function hideReplyPill() {
    clearReplyPillTimer();
    replyPillPinned = false;
    replyPillHovered = false;
    if (replyPillEl) {
      replyPillEl.classList.remove("sd-rp-visible");
      const toRemove = replyPillEl;
      replyPillEl = null;
      setTimeout(() => {
        try {
          toRemove.remove();
        } catch {}
      }, 160);
    }
  }

  function showReplyPill(payload = {}) {
    if (!ensureHost() || !root) return;
    const incomingMode = payload.mode === "confirm" ? "confirm" : "reply";
    const text = String(payload.text || "").trim();
    if (!text) return;
    // Never let a streaming reply unpin or strip Allow/Cancel buttons from an active confirmation pill.
    const preserveConfirm = replyPillPinned && incomingMode === "reply" && Boolean(replyPillEl);
    const mode = preserveConfirm ? "confirm" : incomingMode;
    const confirmationId = preserveConfirm
      ? replyPillEl?.dataset?.confirmationId || ""
      : payload.confirmationId || "";
    replyPillTheme = payload.theme === "light" ? "light" : "dark";
    replyPillPinned = mode === "confirm";
    clearReplyPillTimer();

    if (!replyPillEl) {
      replyPillEl = document.createElement("div");
      replyPillEl.className = "sd-reply-pill";
      replyPillEl.setAttribute("role", mode === "confirm" ? "alertdialog" : "status");
      replyPillEl.setAttribute("aria-live", "polite");
      replyPillEl.addEventListener("mouseenter", () => {
        replyPillHovered = true;
        clearReplyPillTimer();
      });
      replyPillEl.addEventListener("mouseleave", () => {
        replyPillHovered = false;
        if (!replyPillPinned) {
          scheduleReplyPillAutoHide(2500);
        }
      });
      root.appendChild(replyPillEl);
      requestAnimationFrame(() => {
        replyPillEl?.classList.add("sd-rp-visible");
      });
    } else {
      replyPillEl.setAttribute("role", mode === "confirm" ? "alertdialog" : "status");
      replyPillEl.classList.add("sd-rp-visible");
    }
    replyPillEl.dataset.theme = replyPillTheme;
    replyPillEl.dataset.mode = mode;
    if (mode === "confirm" && confirmationId) {
      replyPillEl.dataset.confirmationId = confirmationId;
    } else {
      delete replyPillEl.dataset.confirmationId;
    }

    const children = [];
    if (mode === "confirm") {
      const hdr = document.createElement("div");
      hdr.className = "sd-rp-header";
      hdr.textContent = "Permission Required";
      children.push(hdr);
    }

    const top = document.createElement("div");
    top.className = "sd-rp-top";

    const msgEl = document.createElement("p");
    msgEl.className = "sd-rp-text";
    msgEl.textContent = text;
    top.appendChild(msgEl);

    if (mode !== "confirm") {
      const closeBtn = document.createElement("button");
      closeBtn.className = "sd-rp-close";
      closeBtn.type = "button";
      closeBtn.setAttribute("aria-label", "Dismiss");
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hideReplyPill();
      });
      top.appendChild(closeBtn);
    }
    children.push(top);

    if (mode === "confirm") {
      const cid = confirmationId;
      const meta = document.createElement("div");
      meta.className = "sd-rp-meta";
      meta.textContent = 'Say "yes" / "no" or click';
      children.push(meta);

      const actions = document.createElement("div");
      actions.className = "sd-rp-actions";

      const cancelBtn = document.createElement("button");
      cancelBtn.className = "sd-rp-btn";
      cancelBtn.type = "button";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hideReplyPill();
        if (cid) {
          chrome.runtime
            .sendMessage({ type: "RESOLVE_CONFIRMATION", confirmation_id: cid, approved: false })
            .catch(() => {});
        }
      });

      const allowBtn = document.createElement("button");
      allowBtn.className = "sd-rp-btn primary";
      allowBtn.type = "button";
      allowBtn.textContent = "Allow";
      allowBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hideReplyPill();
        if (cid) {
          chrome.runtime
            .sendMessage({ type: "RESOLVE_CONFIRMATION", confirmation_id: cid, approved: true })
            .catch(() => {});
        }
      });

      actions.append(cancelBtn, allowBtn);
      children.push(actions);
    } else if (payload.turnComplete) {
      scheduleReplyPillAutoHide(6500);
    }

    replyPillEl.replaceChildren(...children);
  }

  let goalPillEl = null;

  function hideGoalPill() {
    if (goalPillEl) {
      goalPillEl.remove();
      goalPillEl = null;
    }
  }

  function showGoalPill(state = {}) {
    if (!state || !state.status || state.status === "idle") {
      hideGoalPill();
      return;
    }
    ensureHost();
    if (!goalPillEl) {
      goalPillEl = document.createElement("div");
      goalPillEl.className = "sd-goal-pill";
      goalPillEl.setAttribute("data-skydive-ignore", "true");
      root.appendChild(goalPillEl);
    }
    goalPillEl.setAttribute("data-theme", state.theme === "light" ? "light" : "dark");

    const top = document.createElement("div");
    top.className = "sd-gp-top";

    const dot = document.createElement("span");
    const isPaused = String(state.status).startsWith("paused_");
    dot.className = `sd-gp-dot ${isPaused ? "paused" : state.status}`;
    top.appendChild(dot);

    const step = document.createElement("span");
    step.className = "sd-gp-step";
    step.textContent =
      state.status === "completed"
        ? "Done"
        : state.status === "stopped"
          ? "Stopped"
          : state.status === "failed"
            ? "Failed"
            : `Step ${state.step || 1} / ${state.maxSteps || 18}`;
    top.appendChild(step);

    if (state.modelLabel) {
      const chip = document.createElement("span");
      chip.className = "sd-gp-model";
      chip.textContent = String(state.modelLabel);
      top.appendChild(chip);
    }

    const msg = document.createElement("p");
    msg.className = "sd-gp-msg";
    msg.textContent = String(
      state.checkpoint?.question || state.checkpoint?.message || state.statusLine || state.goal || ""
    );

    const actions = document.createElement("div");
    actions.className = "sd-gp-actions";

    if (state.status === "paused_choice" && Array.isArray(state.checkpoint?.options)) {
      for (const opt of state.checkpoint.options.slice(0, 6)) {
        const normOpt = String(opt || "").trim().toLowerCase();
        // Never duplicate the hardcoded red Stop button or send RESUME("Stop")
        if (!normOpt || normOpt === "stop" || normOpt === "cancel") continue;
        const optBtn = document.createElement("button");
        optBtn.className = "sd-gp-btn";
        optBtn.type = "button";
        optBtn.textContent = String(opt);
        optBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          chrome.runtime
            .sendMessage({ type: "RESUME_GOAL_TASK", userReply: String(opt) })
            .catch(() => {});
        });
        actions.appendChild(optBtn);
      }
    }

    if (state.status === "paused_user_action") {
      const contBtn = document.createElement("button");
      contBtn.className = "sd-gp-btn primary";
      contBtn.type = "button";
      contBtn.textContent = "Continue";
      contBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        chrome.runtime
          .sendMessage({ type: "RESUME_GOAL_TASK", userReply: "Completed by user, continuing." })
          .catch(() => {});
      });
      actions.appendChild(contBtn);
    }

    if (state.status === "running" || isPaused) {
      const stopBtn = document.createElement("button");
      stopBtn.className = "sd-gp-btn danger";
      stopBtn.type = "button";
      stopBtn.textContent = "Stop";
      stopBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        chrome.runtime.sendMessage({ type: "STOP_GOAL_TASK" }).catch(() => {});
      });
      actions.appendChild(stopBtn);
    } else {
      const closeBtn = document.createElement("button");
      closeBtn.className = "sd-gp-btn";
      closeBtn.type = "button";
      closeBtn.textContent = "Close";
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        hideGoalPill();
      });
      actions.appendChild(closeBtn);
    }

    goalPillEl.replaceChildren(top, msg, actions);
  }

  globalThis.SkyDiveOverlay = Object.freeze({
    show,
    hide,
    setSuspended,
    showResultCard,
    hideResultCard,
    showReplyPill,
    hideReplyPill,
    showGoalPill,
    hideGoalPill,
    insertTextIntoActiveElement,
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
