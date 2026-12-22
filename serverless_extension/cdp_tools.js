/**
 * SkyDiveLite â€” v2.0 Universal CDP Perception (AXTree + Vision + Input)
 */

const ACTIONABLE_AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "menuitem",
  "tab",
  "checkbox",
  "radio",
  "switch",
  "spinbutton",
  "slider",
  "listbox",
  "option",
  "gridcell",
  "columnheader",
  "rowheader",
]);

const CONTAINER_AX_ROLES = new Set(["heading", "dialog", "toolbar", "region"]);
const TEXT_INPUT_AX_ROLES = new Set(["textbox", "searchbox", "combobox", "input"]);
const EDITABLE_AX_INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

/** Per-tab cache of ax_ref -> backendDOMNodeId */
const axNodeCache = new Map();

function getAxProp(node, propName) {
  const prop = (node.properties || []).find((p) => p.name === propName);
  return prop?.value?.value;
}

function makeErr(errorCode, errorMessage) {
  return {
    success: false,
    error_code: errorCode,
    error_message: errorMessage,
    data: {},
  };
}

function makeOk(data = {}) {
  return {
    success: true,
    error_code: null,
    error_message: null,
    data,
  };
}

function buildAxRegionMap(rawNodes) {
  const byId = new Map();
  const parentById = new Map();
  for (const node of rawNodes) {
    byId.set(node.nodeId, node);
    for (const childId of node.childIds || []) {
      parentById.set(childId, node.nodeId);
    }
  }

  return function findNearestRegion(nodeId) {
    let cur = parentById.get(nodeId);
    let steps = 0;
    while (cur && steps < 12) {
      const parent = byId.get(cur);
      if (!parent) {
        break;
      }
      const pRole = String(parent.role?.value || "").toLowerCase();
      const pName = String(parent.name?.value || "").trim();
      if (CONTAINER_AX_ROLES.has(pRole) && pName) {
        return `${pRole}:${pName.slice(0, 40)}`;
      }
      cur = parentById.get(cur);
      steps += 1;
    }
    return null;
  };
}

export async function inspectAxTree(tab, params, helpers) {
  const { query = "", role = null, limit = 45 } = params || {};
  const maxNodes = Math.max(1, Math.min(Number(limit) || 45, 100));

  const rawNodes = await helpers.withDebugger(tab.id, async (debuggee) => {
    await chrome.debugger.sendCommand(debuggee, "Accessibility.enable");
    const res = await chrome.debugger.sendCommand(debuggee, "Accessibility.getFullAXTree");
    return res?.nodes || [];
  });

  const findNearestRegion = buildAxRegionMap(rawNodes);
  const needle = String(query || "").trim().toLowerCase();
  const tokens = needle ? needle.split(/\s+/).filter((t) => t.length >= 2) : [];
  const roleFilter = role ? String(role).trim().toLowerCase() : null;

  const compacted = [];
  for (const node of rawNodes) {
    if (node.ignored || !node.backendDOMNodeId) {
      continue;
    }
    const axRole = String(node.role?.value || "").toLowerCase();
    const axName = String(node.name?.value || "").trim().slice(0, 120);
    const axValue =
      node.value?.value !== undefined ? String(node.value.value).slice(0, 80) : null;

    const isActionable = ACTIONABLE_AX_ROLES.has(axRole);
    const isNamedContainer = CONTAINER_AX_ROLES.has(axRole) && Boolean(axName);
    if (!isActionable && !isNamedContainer) {
      continue;
    }

    if (roleFilter) {
      if (TEXT_INPUT_AX_ROLES.has(roleFilter)) {
        if (!TEXT_INPUT_AX_ROLES.has(axRole)) {
          continue;
        }
      } else if (axRole !== roleFilter) {
        continue;
      }
    }

    const region = findNearestRegion(node.nodeId);
    if (needle) {
      const hay = `${axName.toLowerCase()} ${(axValue || "").toLowerCase()} ${axRole} ${(region || "").toLowerCase()}`;
      if (!hay.includes(needle) && !(tokens.length && tokens.every((t) => hay.includes(t)))) {
        continue;
      }
    }

    compacted.push({
      backendDOMNodeId: node.backendDOMNodeId,
      role: axRole,
      name: axName,
      value: axValue,
      focused: Boolean(getAxProp(node, "focused")),
      disabled: Boolean(getAxProp(node, "disabled")),
      region,
    });
  }

  const refMap = new Map();
  const sliced = compacted.slice(0, maxNodes).map((item, idx) => {
    const ref = `ax_${idx + 1}`;
    refMap.set(ref, { backendDOMNodeId: item.backendDOMNodeId, role: item.role, name: item.name });
    return {
      ref,
      role: item.role,
      name: item.name,
      value: item.value,
      focused: item.focused,
      disabled: item.disabled,
      region: item.region,
    };
  });

  axNodeCache.set(tab.id, refMap);
  return makeOk({
    nodes: sliced,
    total_matched: compacted.length,
  });
}

async function resolveAxCenter(debuggee, backendDOMNodeId) {
  await chrome.debugger.sendCommand(debuggee, "DOM.enable");
  await chrome.debugger.sendCommand(debuggee, "DOM.scrollIntoViewIfNeeded", {
    backendNodeId: backendDOMNodeId,
  });
  const box = await chrome.debugger.sendCommand(debuggee, "DOM.getBoxModel", {
    backendNodeId: backendDOMNodeId,
  });
  const quad = box?.model?.content;
  if (!quad || quad.length < 8) {
    return null;
  }
  const x = Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4);
  const y = Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4);
  return { x, y };
}

export async function readActiveCellIndicator(debuggee, helpers) {
  try {
    const res = await helpers.cdpEvaluate(
      debuggee,
      `(() => {
        const el = document.querySelector('#t-name-box, [aria-label*="Name box" i]');
        const v = el && typeof el.value === 'string' ? el.value.trim() : '';
        return v || null;
      })()`
    );
    return res?.result?.value || null;
  } catch {
    return null;
  }
}

async function resolveEditableClickPoint(debuggee, backendDOMNodeId) {
  try {
    const resolved = await chrome.debugger.sendCommand(debuggee, "DOM.resolveNode", {
      backendNodeId: backendDOMNodeId,
    });
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      return null;
    }
    const res = await chrome.debugger.sendCommand(debuggee, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function() {
        const isText = (el) => {
          if (!el) return false;
          const tag = (el.tagName || '').toLowerCase();
          if (tag === 'textarea') return true;
          if (tag === 'input') {
            const t = (el.type || 'text').toLowerCase();
            return !['hidden','button','submit','reset','checkbox','radio','file','image','range','color'].includes(t);
          }
          return false;
        };
        const target = isText(this)
          ? this
          : (this.querySelector ? this.querySelector('input:not([type="hidden"]), textarea') : null);
        if (!isText(target)) return null;
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
        const rect = target.getBoundingClientRect();
        if (!rect || rect.width <= 2 || rect.height <= 2) return null;
        const x = Math.round(rect.left + Math.min(24, rect.width * 0.3));
        const y = Math.round(rect.top + rect.height / 2);
        const label = ((target.id || '') + ' ' + (target.getAttribute('aria-label') || '')).trim();
        return {
          x,
          y,
          is_name_box: /name\\s*box|address/i.test(label)
        };
      }`,
      returnByValue: true,
    });
    return res?.result?.value || null;
  } catch {
    return null;
  }
}

async function resolveVerifiedClickPoint(debuggee, backendDOMNodeId, initialPoint) {
  try {
    const resolved = await chrome.debugger.sendCommand(debuggee, "DOM.resolveNode", {
      backendNodeId: backendDOMNodeId,
    });
    const objectId = resolved?.object?.objectId;
    if (!objectId) return initialPoint;

    const checkRes = await chrome.debugger.sendCommand(debuggee, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function(x, y) {
        let rect = this.getBoundingClientRect();
        let cx = Math.round(rect.left + rect.width / 2);
        let cy = Math.round(rect.top + rect.height / 2);
        let hit = document.elementFromPoint(cx, cy);
        if (hit && (this === hit || this.contains(hit) || hit.contains(this))) {
          return { x: cx, y: cy, verified: true };
        }
        if (typeof this.scrollIntoView === 'function') {
          this.scrollIntoView({ block: 'center', inline: 'center' });
        }
        rect = this.getBoundingClientRect();
        cx = Math.round(rect.left + rect.width / 2);
        cy = Math.round(rect.top + rect.height / 2);
        hit = document.elementFromPoint(cx, cy);
        return {
          x: cx,
          y: cy,
          verified: Boolean(hit && (this === hit || this.contains(hit) || hit.contains(this))),
        };
      }`,
      arguments: [{ value: initialPoint.x }, { value: initialPoint.y }],
      returnByValue: true,
    });
    const val = checkRes?.result?.value;
    if (val && Number.isFinite(val.x) && Number.isFinite(val.y)) {
      return { x: val.x, y: val.y, verified: Boolean(val.verified) };
    }
  } catch {
    // Fall back to initialPoint.
  }
  return initialPoint;
}

export async function actOnAxNode(tab, params, helpers) {
  const {
    ref,
    action = "click",
    text = "",
    press_enter: pressEnter = false,
    clear_first: clearFirst = false,
  } = params || {};

  const cached = axNodeCache.get(tab.id)?.get(ref);
  const backendDOMNodeId = cached?.backendDOMNodeId;
  const axRole = String(cached?.role || "").toLowerCase();
  const axName = String(cached?.name || "");
  if (!backendDOMNodeId) {
    return makeErr("ERR_STALE_ELEMENT", `AX ref '${ref}' not found. Call inspect_ax_tree again.`);
  }

  await helpers.focusTabForActivation(tab);
  const result = await helpers.withDebugger(
    tab.id,
    async (debuggee) => {
      if (action === "type" && !EDITABLE_AX_INPUT_ROLES.has(axRole)) {
        const hasEditable = await focusInnerEditableForAxNode(debuggee, backendDOMNodeId);
        if (!hasEditable) {
          return makeErr(
            "ERR_NOT_EDITABLE",
            "Target node is not a text input. To jump to a cell, find role='combobox' name='Name box' first, or click the cell and call type_focused."
          );
        }
      }

      const editablePoint =
        action === "type" ? await resolveEditableClickPoint(debuggee, backendDOMNodeId) : null;
      const rawCenter = editablePoint || (await resolveAxCenter(debuggee, backendDOMNodeId));
      if (!rawCenter) {
        return makeErr("ERR_ELEMENT_NOT_INTERACTABLE", `AX node '${ref}' has no visible box model.`);
      }
      // Re-measure live getBoundingClientRect() and verify with elementFromPoint()
      // so Chrome's debugger infobar resize never causes a mis-click on the wrong row.
      const center =
        action === "type"
          ? rawCenter
          : await resolveVerifiedClickPoint(debuggee, backendDOMNodeId, rawCenter);

      if (action === "focus") {
        await chrome.debugger.sendCommand(debuggee, "DOM.focus", {
          backendNodeId: backendDOMNodeId,
        });
        const activeCell = await readActiveCellIndicator(debuggee, helpers);
        return makeOk({
          ref,
          action,
          focused: true,
          x: center.x,
          y: center.y,
          ...(activeCell ? { active_cell: activeCell } : {}),
        });
      }

      await chrome.debugger.sendCommand(debuggee, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: center.x,
        y: center.y,
      });

      if (action === "hover") {
        await new Promise((r) => setTimeout(r, 200));
        return makeOk({ ref, action, hovered: true, x: center.x, y: center.y });
      }

      await helpers.cdpDispatchClick(debuggee, center.x, center.y, "left", action === "double_click" ? 2 : 1);

      if (action === "type") {
        await focusInnerEditableForAxNode(debuggee, backendDOMNodeId, true);
        let state = await readActiveInputState(debuggee, helpers);
        if (clearFirst && state.is_editable_target && state.verified_text.trim().length > 0 && !state.has_selection) {
          await clearActiveEditableTarget(debuggee, helpers);
        }
        const textStr = String(text ?? "");
        await dispatchTextAsKeystrokes(debuggee, textStr);
        await new Promise((r) => setTimeout(r, 40));
        state = await readActiveInputState(debuggee, helpers);

        if (textStr.length > 0 && !state.verified_text.includes(textStr)) {
          return {
            success: false,
            error_code: "ERR_INPUT_NOT_ACCEPTED",
            error_message: `AX node '${ref}' did not accept typed text (tag=${state.tag}, verified_text='${state.verified_text}').`,
            data: {
              ref,
              action,
              typed: textStr,
              verified_text: state.verified_text,
              active_tag: state.tag,
              active_role: state.role,
            },
          };
        }

        if (pressEnter) {
          if (state.has_selection) {
            await helpers.cdpDispatchKey(debuggee, "Delete");
          }
          await helpers.cdpDispatchKey(debuggee, "Enter");
        }

        const isNameBox = Boolean(editablePoint?.is_name_box) || /name\s*box|address/i.test(axName);
        let activeCell = null;
        if (isNameBox && pressEnter) {
          await new Promise((r) => setTimeout(r, 120));
          activeCell = await readActiveCellIndicator(debuggee, helpers);
          const expectedCell = textStr.trim().toUpperCase();
          if (expectedCell && (activeCell || "").toUpperCase() !== expectedCell) {
            return {
              success: false,
              error_code: "ERR_CELL_JUMP_FAILED",
              error_message:
                "Name box did not switch to target cell; if coordinate text landed in the active cell, undo with Control+z.",
              data: {
                ref,
                action,
                target_cell: expectedCell,
                active_cell: activeCell,
              },
            };
          }
        } else {
          activeCell = await readActiveCellIndicator(debuggee, helpers);
        }

        return makeOk({
          ref,
          action,
          x: center.x,
          y: center.y,
          typed: true,
          verified_text: state.verified_text,
          active_tag: state.tag,
          active_role: state.role,
          press_enter: Boolean(pressEnter),
          ...(activeCell ? { active_cell: activeCell } : {}),
        });
      }

      const activeCell = await readActiveCellIndicator(debuggee, helpers);
      return makeOk({
        ref,
        action,
        x: center.x,
        y: center.y,
        typed: false,
        press_enter: Boolean(pressEnter),
        ...(activeCell ? { active_cell: activeCell } : {}),
      });
    },
    { bringToFront: true }
  );

  if (result.success) {
    await helpers.flushTabSnapshot(tab.id, 150);
  }
  return result;
}

async function normalizeJpegToCssViewport(base64Data, cssWidth, cssHeight) {
  const targetW = Math.max(1, Math.round(cssWidth));
  const targetH = Math.max(1, Math.round(cssHeight));

  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
    return { image_base64: base64Data, width: targetW, height: targetH };
  }
  try {
    const bin = atob(base64Data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: "image/jpeg" });
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width === targetW && bitmap.height === targetH) {
      return { image_base64: base64Data, width: targetW, height: targetH };
    }
    const canvas = new OffscreenCanvas(targetW, targetH);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    const outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 });
    const outBuf = new Uint8Array(await outBlob.arrayBuffer());
    let outBin = "";
    for (let i = 0; i < outBuf.length; i += 1) {
      outBin += String.fromCharCode(outBuf[i]);
    }
    return { image_base64: btoa(outBin), width: targetW, height: targetH };
  } catch {
    return { image_base64: base64Data, width: targetW, height: targetH };
  }
}

export async function captureViewport(tab, _params, helpers) {
  await helpers.focusTabForActivation(tab);
  await helpers.setOverlaySuspended?.(tab.id, true);
  let raw;
  try {
    raw = await helpers.withDebugger(
      tab.id,
      async (debuggee) => {
        const vpRes = await helpers.cdpEvaluate(
          debuggee,
          `({ width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 })`
        );
        const vp = vpRes?.result?.value || { width: 1280, height: 720, devicePixelRatio: 1 };
        const shot = await chrome.debugger.sendCommand(debuggee, "Page.captureScreenshot", {
          format: "jpeg",
          quality: 70,
        });
        return { shotData: shot?.data || "", vp };
      },
      { bringToFront: true }
    );
  } finally {
    await helpers.setOverlaySuspended?.(tab.id, false);
  }

  if (!raw.shotData) {
    return makeErr("ERR_ELEMENT_NOT_INTERACTABLE", "Failed to capture viewport screenshot.");
  }

  const scaled = await normalizeJpegToCssViewport(raw.shotData, raw.vp.width, raw.vp.height);
  return makeOk({
    image_base64: scaled.image_base64,
    mime_type: "image/jpeg",
    width: scaled.width,
    height: scaled.height,
    device_pixel_ratio: raw.vp.devicePixelRatio,
  });
}

export async function clickAt(tab, params, helpers) {
  const rawX = Number(params?.x);
  const rawY = Number(params?.y);
  const doubleClick = Boolean(params?.double_click);
  const button = ["left", "right", "middle"].includes(params?.button) ? params.button : "left";

  await helpers.focusTabForActivation(tab);
  const res = await helpers.withDebugger(
    tab.id,
    async (debuggee) => {
      const vpRes = await helpers.cdpEvaluate(
        debuggee,
        `({ width: window.innerWidth, height: window.innerHeight })`
      );
      const vp = vpRes?.result?.value || { width: 1280, height: 720 };
      const x = Math.max(0, Math.min(Math.round(rawX), Math.max(0, vp.width - 1)));
      const y = Math.max(0, Math.min(Math.round(rawY), Math.max(0, vp.height - 1)));

      await chrome.debugger.sendCommand(debuggee, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
      });
      await helpers.cdpDispatchClick(debuggee, x, y, button, doubleClick ? 2 : 1);
      const activeCell = await readActiveCellIndicator(debuggee, helpers);
      return makeOk({
        clicked: true,
        x,
        y,
        double_click: doubleClick,
        button,
        ...(activeCell ? { active_cell: activeCell } : {}),
      });
    },
    { bringToFront: true }
  );

  if (res.success) {
    await helpers.flushTabSnapshot(tab.id, 150);
  }
  return res;
}

export async function hoverAt(tab, params, helpers) {
  const rawX = Number(params?.x);
  const rawY = Number(params?.y);

  await helpers.focusTabForActivation(tab);
  const res = await helpers.withDebugger(
    tab.id,
    async (debuggee) => {
      const vpRes = await helpers.cdpEvaluate(
        debuggee,
        `({ width: window.innerWidth, height: window.innerHeight })`
      );
      const vp = vpRes?.result?.value || { width: 1280, height: 720 };
      const x = Math.max(0, Math.min(Math.round(rawX), Math.max(0, vp.width - 1)));
      const y = Math.max(0, Math.min(Math.round(rawY), Math.max(0, vp.height - 1)));

      await chrome.debugger.sendCommand(debuggee, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
      });
      await new Promise((r) => setTimeout(r, 200));
      return makeOk({ hovered: true, x, y });
    },
    { bringToFront: true }
  );

  if (res.success) {
    await helpers.flushTabSnapshot(tab.id, 0);
  }
  return res;
}

export async function controlMediaExtended(tab, mediaAction, value, helpers) {
  await helpers.focusTabForActivation(tab);
  const safeVal = JSON.stringify(value == null ? "" : String(value));

  const evalResult = await helpers.withDebugger(
    tab.id,
    async (debuggee) => {
      if (mediaAction === "set_quality") {
        const apiRes = await helpers.cdpEvaluate(
          debuggee,
          `(() => {
            const req = (${safeVal}).trim().toLowerCase();
            const labelMap = {
              '2160p': 'hd2160', '4k': 'hd2160',
              '1440p': 'hd1440', '2k': 'hd1440',
              '1080p': 'hd1080', '720p': 'hd720',
              '480p': 'large', '360p': 'medium',
              '240p': 'small', '144p': 'tiny',
              'auto': 'auto', 'default': 'auto'
            };
            const order = ['hd2160', 'hd1440', 'hd1080', 'hd720', 'large', 'medium', 'small', 'tiny'];
            const player = document.querySelector('.html5-video-player, #movie_player');
            if (!player || typeof player.getAvailableQualityLevels !== 'function' || typeof player.setPlaybackQualityRange !== 'function') {
              return { ok: false, fallback_needed: true, reason: 'Player quality API unavailable' };
            }
            const rawAvail = player.getAvailableQualityLevels() || [];
            const avail = rawAvail.filter(q => q && q !== 'auto');
            const prev = typeof player.getPlaybackQuality === 'function' ? player.getPlaybackQuality() : null;
            if (avail.length === 0) {
              return { ok: false, fallback_needed: true, reason: 'No quality levels returned', previous_quality: prev };
            }

            let target = null;
            if (req === 'auto' || req === 'default') {
              target = 'auto';
            } else if (req === 'highest' || req === 'max' || req === 'best') {
              target = avail[0];
            } else if (req === 'lowest' || req === 'min') {
              target = avail[avail.length - 1];
            } else if (req === 'higher' || req === 'up' || req === 'increase') {
              const curIdx = avail.indexOf(prev);
              target = curIdx > 0 ? avail[curIdx - 1] : avail[0];
            } else if (req === 'lower' || req === 'down' || req === 'decrease') {
              const curIdx = avail.indexOf(prev);
              target = (curIdx >= 0 && curIdx < avail.length - 1) ? avail[curIdx + 1] : avail[avail.length - 1];
            } else {
              const mapped = labelMap[req] || req;
              if (avail.includes(mapped)) {
                target = mapped;
              } else {
                const wantRank = order.indexOf(mapped);
                if (wantRank >= 0) {
                  let best = avail[0];
                  let bestDist = 999;
                  for (const q of avail) {
                    const r = order.indexOf(q);
                    if (r >= 0 && Math.abs(r - wantRank) < bestDist) {
                      bestDist = Math.abs(r - wantRank);
                      best = q;
                    }
                  }
                  target = best;
                } else {
                  target = avail[0];
                }
              }
            }

            if (target === 'auto') {
              player.setPlaybackQualityRange('auto');
              if (typeof player.setPlaybackQuality === 'function') player.setPlaybackQuality('default');
            } else {
              player.setPlaybackQualityRange(target, target);
              if (typeof player.setPlaybackQuality === 'function') player.setPlaybackQuality(target);
            }
            const after = typeof player.getPlaybackQuality === 'function' ? player.getPlaybackQuality() : target;
            return {
              ok: true,
              requested: req || 'highest',
              previous_quality: prev,
              applied_quality: after || target,
              available_qualities: rawAvail,
              method: 'player_api'
            };
          })()`
        );
        const info = apiRes?.result?.value;
        if (info?.ok) {
          return info;
        }

        // Atomic settings-menu fallback inside one CDP session
        const menuRes = await helpers.cdpEvaluate(
          debuggee,
          `(async () => {
            const req = (${safeVal}).trim().toLowerCase();
            const allowPremium = req.includes('premium');
            const player = document.querySelector('.html5-video-player, #movie_player, video');
            if (player) {
              const pr = player.getBoundingClientRect();
              player.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: pr.left + 20, clientY: pr.top + 20 }));
            }
            const settingsBtn = document.querySelector('.ytp-settings-button, [aria-label*="Settings" i], [aria-label*="Quality" i]');
            if (!settingsBtn) return { ok: false, error: 'No player settings/quality button found.' };
            settingsBtn.click();
            await new Promise(r => setTimeout(r, 150));

            const menuItems = Array.from(document.querySelectorAll('.ytp-menuitem, [role="menuitem"], [role="menuitemradio"]'));
            const qItem = menuItems.find(el => /quality/i.test(el.textContent || ''));
            if (qItem) {
              qItem.click();
              await new Promise(r => setTimeout(r, 150));
            }

            const options = Array.from(document.querySelectorAll('.ytp-quality-menu .ytp-menuitem, [role="menuitemradio"], [role="menuitem"]'))
              .filter(el => {
                const t = (el.textContent || '').trim();
                if (!t) return false;
                if (!allowPremium && /premium/i.test(t)) return false;
                return /\\d+p|auto|high|low/i.test(t);
              });
            if (options.length === 0) {
              settingsBtn.click();
              return { ok: false, error: 'No quality options found in settings menu.' };
            }

            let chosen = options[0];
            if (req === 'lowest' || req === 'min') {
              chosen = options[options.length - 1];
            } else if (req === 'auto') {
              chosen = options.find(o => /auto/i.test(o.textContent || '')) || options[options.length - 1];
            } else if (/\\d+p/i.test(req)) {
              const num = req.match(/\\d+/)?.[0];
              chosen = options.find(o => (o.textContent || '').includes(num + 'p')) || options[0];
            }
            const chosenLabel = (chosen.textContent || '').trim();
            chosen.click();
            await new Promise(r => setTimeout(r, 100));
            if (settingsBtn.getAttribute('aria-expanded') === 'true') {
              settingsBtn.click();
            }
            return {
              ok: true,
              requested: req || 'highest',
              applied_quality: chosenLabel,
              available_qualities: options.map(o => (o.textContent || '').trim()),
              method: 'settings_menu'
            };
          })()`
        );
        return menuRes?.result?.value || { ok: false, error: 'Quality menu automation failed.' };
      }

      if (mediaAction === "set_speed") {
        const res = await helpers.cdpEvaluate(
          debuggee,
          `(() => {
            const raw = (${safeVal}).trim().toLowerCase();
            const videos = Array.from(document.querySelectorAll('video')).filter(v => {
              const r = v.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            }).sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
            const v = videos[0];
            if (!v) return { ok: false, error: 'No visible video element found.' };
            const prev = v.playbackRate || 1.0;
            let next = prev;
            if (raw === 'faster' || raw === 'up' || raw === 'increase') next = prev + 0.25;
            else if (raw === 'slower' || raw === 'down' || raw === 'decrease') next = prev - 0.25;
            else if (raw === 'normal' || raw === 'reset') next = 1.0;
            else {
              const parsed = parseFloat(raw.replace('x', ''));
              if (Number.isNaN(parsed)) return { ok: false, error: 'Invalid speed value: ' + raw };
              next = parsed;
            }
            next = Math.max(0.25, Math.min(4.0, Math.round(next * 100) / 100));
            v.playbackRate = next;
            const player = document.querySelector('.html5-video-player, #movie_player');
            if (player && typeof player.setPlaybackRate === 'function') {
              try { player.setPlaybackRate(next); } catch {}
            }
            return { ok: true, previous_speed: prev, playback_rate: v.playbackRate };
          })()`
        );
        return res?.result?.value || { ok: false, error: 'Speed change failed.' };
      }

      if (mediaAction === "seek") {
        const res = await helpers.cdpEvaluate(
          debuggee,
          `(() => {
            const raw = (${safeVal}).trim();
            const videos = Array.from(document.querySelectorAll('video')).filter(v => {
              const r = v.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            }).sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
            const v = videos[0];
            if (!v) return { ok: false, error: 'No visible video element found.' };
            const prev = v.currentTime || 0;
            let target = prev;
            if (/^[+-]\\d+(\\.\\d+)?$/.test(raw)) {
              target = prev + parseFloat(raw);
            } else if (/^\\d+:\\d{1,2}(:\\d{1,2})?$/.test(raw)) {
              const parts = raw.split(':').map(Number);
              target = parts.length === 3
                ? parts[0] * 3600 + parts[1] * 60 + parts[2]
                : parts[0] * 60 + parts[1];
            } else {
              const abs = parseFloat(raw);
              if (Number.isNaN(abs)) return { ok: false, error: 'Invalid seek value: ' + raw };
              target = abs;
            }
            const maxDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : target;
            target = Math.max(0, Math.min(target, maxDur));
            v.currentTime = target;
            return { ok: true, previous_time: Math.round(prev * 10) / 10, current_time: Math.round(v.currentTime * 10) / 10 };
          })()`
        );
        return res?.result?.value || { ok: false, error: 'Seek failed.' };
      }

      if (mediaAction === "set_volume") {
        const res = await helpers.cdpEvaluate(
          debuggee,
          `(() => {
            const raw = (${safeVal}).trim().toLowerCase();
            const videos = Array.from(document.querySelectorAll('video')).filter(v => {
              const r = v.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            }).sort((a, b) => (b.getBoundingClientRect().width * b.getBoundingClientRect().height) - (a.getBoundingClientRect().width * a.getBoundingClientRect().height));
            const v = videos[0];
            if (!v) return { ok: false, error: 'No visible video element found.' };
            const prevPct = Math.round((v.volume ?? 1) * 100);
            let nextPct = prevPct;
            if (raw === 'up' || raw === 'louder' || raw === 'increase') nextPct = prevPct + 15;
            else if (raw === 'down' || raw === 'quieter' || raw === 'decrease') nextPct = prevPct - 15;
            else {
              const parsed = parseFloat(raw.replace('%', ''));
              if (Number.isNaN(parsed)) return { ok: false, error: 'Invalid volume value: ' + raw };
              nextPct = parsed;
            }
            nextPct = Math.max(0, Math.min(100, Math.round(nextPct)));
            v.volume = nextPct / 100;
            if (nextPct > 0) v.muted = false;
            const player = document.querySelector('.html5-video-player, #movie_player');
            if (player && typeof player.setVolume === 'function') {
              try { player.setVolume(nextPct); } catch {}
            }
            return { ok: true, previous_volume: prevPct, volume: nextPct, muted: v.muted };
          })()`
        );
        return res?.result?.value || { ok: false, error: 'Volume change failed.' };
      }

      if (mediaAction === "captions") {
        const res = await helpers.cdpEvaluate(
          debuggee,
          `(() => {
            const raw = (${safeVal}).trim().toLowerCase() || 'toggle';
            const subBtn = document.querySelector('.ytp-subtitles-button, [aria-label*="Subtitles" i], [aria-label*="Captions" i]');
            if (subBtn) {
              const pressed = subBtn.getAttribute('aria-pressed') === 'true';
              const shouldClick =
                raw === 'toggle' ||
                (raw === 'on' && !pressed) ||
                (raw === 'off' && pressed);
              if (shouldClick) subBtn.click();
              const after = subBtn.getAttribute('aria-pressed') === 'true';
              return { ok: true, captions_on: after, method: 'subtitle_button' };
            }
            const videos = Array.from(document.querySelectorAll('video'));
            const v = videos[0];
            if (!v || !v.textTracks || v.textTracks.length === 0) {
              return { ok: false, error: 'No captions or subtitles available on this video.' };
            }
            const tracks = Array.from(v.textTracks);
            const anyShowing = tracks.some(t => t.mode === 'showing');
            const targetMode = raw === 'on' ? 'showing' : raw === 'off' ? 'disabled' : (anyShowing ? 'disabled' : 'showing');
            tracks[0].mode = targetMode;
            return { ok: true, captions_on: targetMode === 'showing', method: 'text_tracks' };
          })()`
        );
        return res?.result?.value || { ok: false, error: 'Captions toggle failed.' };
      }

      return { ok: false, error: 'Unsupported extended media action: ' + mediaAction };
    },
    { bringToFront: true }
  );

  if (!evalResult?.ok) {
    return makeErr("ERR_ELEMENT_NOT_INTERACTABLE", evalResult?.error || "Media control failed.");
  }
  return makeOk({ action: mediaAction, ...evalResult });
}

async function focusInnerEditableForAxNode(debuggee, backendDOMNodeId, selectAll = false) {
  try {
    const resolved = await chrome.debugger.sendCommand(debuggee, "DOM.resolveNode", {
      backendNodeId: backendDOMNodeId,
    });
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      return false;
    }
    const callRes = await chrome.debugger.sendCommand(debuggee, "Runtime.callFunctionOn", {
      objectId,
      arguments: [{ value: Boolean(selectAll) }],
      functionDeclaration: `function(shouldSelect) {
        const isEditable = (el) => {
          if (!el) return false;
          const tag = (el.tagName || '').toLowerCase();
          if (tag === 'canvas' || tag === 'body' || tag === 'html') return false;
          const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
          if (rect.width <= 2 || rect.height <= 2) return false;
          if (tag === 'textarea' || el.isContentEditable) return true;
          if (tag === 'input') {
            const t = (el.type || 'text').toLowerCase();
            return !['hidden','button','submit','reset','checkbox','radio','file','image','range','color'].includes(t);
          }
          return false;
        };
        const focusTarget = (el) => {
          el.focus();
          if (shouldSelect && typeof el.select === 'function') {
            el.select();
          }
          return true;
        };
        if (isEditable(this)) {
          return focusTarget(this);
        }
        const inner = this.querySelector ? this.querySelector('input:not([type="hidden"]), textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]') : null;
        if (isEditable(inner)) {
          return focusTarget(inner);
        }
        return false;
      }`,
      returnByValue: true,
    });
    return Boolean(callRes?.result?.value);
  } catch {
    return false;
  }
}

async function clearActiveEditableTarget(debuggee, helpers) {
  const prepRes = await helpers.cdpEvaluate(
    debuggee,
    `(() => {
      let a = document.activeElement;
      while (a) {
        if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
        if (a.tagName === 'IFRAME') {
          try { if (a.contentDocument && a.contentDocument.activeElement) { a = a.contentDocument.activeElement; continue; } } catch {}
        }
        break;
      }
      if (!a) return false;
      const tag = (a.tagName || '').toLowerCase();
      if (tag === 'canvas' || tag === 'body' || tag === 'html') return false;
      const rect = a.getBoundingClientRect ? a.getBoundingClientRect() : { width: 0, height: 0 };
      if (rect.width <= 2 || rect.height <= 2) return false;
      let currentText = '';
      if (tag === 'input' || tag === 'textarea') currentText = a.value || '';
      else if (a.isContentEditable) currentText = (a.innerText || a.textContent || '');
      else return false;
      if (currentText.trim().length === 0) return false;
      if (tag === 'input' || tag === 'textarea') {
        a.focus();
        if (typeof a.select === 'function') a.select();
        return true;
      }
      return Boolean(a.isContentEditable);
    })()`
  );
  if (!prepRes?.result?.value) {
    return false;
  }
  await helpers.cdpDispatchKey(debuggee, "Control+a");
  await helpers.cdpDispatchKey(debuggee, "Backspace");
  return true;
}

async function readActiveInputState(debuggee, helpers) {
  const res = await helpers.cdpEvaluate(
    debuggee,
    `(() => {
      let a = document.activeElement;
      while (a) {
        if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
        if (a.tagName === 'IFRAME') {
          try { if (a.contentDocument && a.contentDocument.activeElement) { a = a.contentDocument.activeElement; continue; } } catch {}
        }
        break;
      }
      if (!a) return { tag: 'none', role: '', editable: false, is_editable_target: false, verified_text: '', has_selection: false };
      const tag = a.tagName.toLowerCase();
      const role = (a.getAttribute('role') || '').toLowerCase();
      const rect = a.getBoundingClientRect ? a.getBoundingClientRect() : { width: 0, height: 0 };
      const nonTextInput = tag === 'input' && ['hidden','button','submit','reset','checkbox','radio','file','image','range','color'].includes((a.type || 'text').toLowerCase());
      const isTextControl = (tag === 'input' && !nonTextInput) || tag === 'textarea' || Boolean(a.isContentEditable);
      const isEditableTarget = isTextControl && tag !== 'canvas' && tag !== 'body' && tag !== 'html' && rect.width > 2 && rect.height > 2;
      let verifiedText = '';
      if (tag === 'input' || tag === 'textarea') verifiedText = a.value || '';
      else if (a.isContentEditable) verifiedText = (a.innerText || a.textContent || '').replace(/\\n+$/g, '');
      let hasSelection = false;
      try {
        if (tag === 'input' || tag === 'textarea') {
          hasSelection = typeof a.selectionStart === 'number' && typeof a.selectionEnd === 'number' && a.selectionEnd > a.selectionStart;
        } else {
          const sel = window.getSelection();
          hasSelection = Boolean(sel && sel.toString().length > 0);
        }
      } catch {}
      return { tag, role, editable: isEditableTarget, is_editable_target: isEditableTarget, verified_text: verifiedText, has_selection: hasSelection };
    })()`
  );
  return res?.result?.value || { tag: 'none', role: '', editable: false, is_editable_target: false, verified_text: '', has_selection: false };
}

function getKeyDescriptor(ch) {
  if (ch === " ") {
    return { key: " ", code: "Space", windowsVirtualKeyCode: 32 };
  }
  if (/^[a-zA-Z]$/.test(ch)) {
    const upper = ch.toUpperCase();
    return { key: ch, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) };
  }
  if (/^[0-9]$/.test(ch)) {
    return { key: ch, code: `Digit${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0) };
  }
  return { key: ch, code: "", windowsVirtualKeyCode: ch.charCodeAt(0) };
}

async function dispatchTextAsKeystrokes(debuggee, text) {
  for (const ch of String(text)) {
    if ((ch.codePointAt(0) || 0) > 0xffff) {
      await chrome.debugger.sendCommand(debuggee, "Input.insertText", { text: ch });
      continue;
    }
    const desc = getKeyDescriptor(ch);
    await chrome.debugger.sendCommand(debuggee, "Input.dispatchKeyEvent", {
      type: "keyDown",
      text: ch,
      unmodifiedText: ch,
      key: desc.key,
      code: desc.code || undefined,
      windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
    });
    await chrome.debugger.sendCommand(debuggee, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: desc.key,
      code: desc.code || undefined,
      windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
    });
  }
}

export async function typeFocused(tab, params, helpers) {
  const {
    text = "",
    press_enter: pressEnter = false,
    clear_first: clearFirst = false,
  } = params || {};
  const textStr = String(text);

  await helpers.focusTabForActivation(tab);
  const res = await helpers.withDebugger(
    tab.id,
    async (debuggee) => {
      let state = await readActiveInputState(debuggee, helpers);
      if (!state.is_editable_target) {
        await helpers.cdpDispatchKey(debuggee, "Enter");
        await new Promise((r) => setTimeout(r, 120));
        state = await readActiveInputState(debuggee, helpers);
      }

      if (clearFirst && state.is_editable_target && state.verified_text.trim().length > 0) {
        await clearActiveEditableTarget(debuggee, helpers);
      }

      await dispatchTextAsKeystrokes(debuggee, textStr);
      await new Promise((r) => setTimeout(r, 40));
      state = await readActiveInputState(debuggee, helpers);

      if (textStr.length > 0 && !state.verified_text.includes(textStr)) {
        return {
          success: false,
          error_code: "ERR_INPUT_NOT_ACCEPTED",
          error_message: `Input text did not register in active element (tag=${state.tag}, verified_text='${state.verified_text}').`,
          data: {
            typed: textStr,
            verified_text: state.verified_text,
            active_tag: state.tag,
            active_role: state.role,
          },
        };
      }

      if (pressEnter) {
        if (state.has_selection) {
          await helpers.cdpDispatchKey(debuggee, "Delete");
        }
        await helpers.cdpDispatchKey(debuggee, "Enter");
      }

      const activeCell = await readActiveCellIndicator(debuggee, helpers);
      return makeOk({
        typed: textStr,
        verified_text: state.verified_text,
        active_tag: state.tag,
        active_role: state.role,
        clear_first: Boolean(clearFirst),
        press_enter: Boolean(pressEnter),
        ...(activeCell ? { active_cell: activeCell } : {}),
      });
    },
    { bringToFront: true }
  );

  if (res.success) {
    await helpers.flushTabSnapshot(tab.id, 150);
  }
  return res;
}
