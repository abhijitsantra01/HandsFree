/**
 * SkyDiveLite Serverless — Static Gemini Live 28-Tool Registry & Dispatcher
 * 1-to-1 JS port of backend/voice/tool_registry.py.
 */

import { classifyVoiceMode } from "../core/tools/policy.js";

export const SUPPORTED_BACKEND_TOOLS = new Set([
  "get_tab_count",
  "get_all_tabs",
  "get_active_tab",
  "switch_tab",
  "create_new_tab",
  "navigate_to_url",
  "navigate_history",
  "close_tab",
  "get_page_summary",
  "read_page_content",
  "list_page_items",
  "refresh_page_state",
  "find_elements",
  "click_element",
  "type_text",
  "scroll_page",
  "press_key",
  "control_media",
  "inspect_ax_tree",
  "act_on_ax_node",
  "capture_viewport",
  "click_at",
  "hover_at",
  "type_focused",
  "run_skill",
]);

const RETRYABLE_ERRORS = new Set([
  "ERR_TIMEOUT",
  "ERR_STALE_ELEMENT",
  "ERR_ELEMENT_NOT_INTERACTABLE",
]);

/**
 * Return all 28 Gemini Live FunctionDeclarations (25 backend + 3 session control).
 * @param {string} [behavior="BLOCKING"] "BLOCKING" or "NON_BLOCKING"
 */
export function buildFunctionDeclarations(behavior = "BLOCKING") {
  const resolvedBehavior =
    String(behavior).toUpperCase() === "NON_BLOCKING" ? "NON_BLOCKING" : "BLOCKING";

  return [
    {
      name: "get_tab_count",
      description: "Return the exact number of open tabs and windows in Chrome.",
      behavior: resolvedBehavior,
      parameters: { type: "OBJECT", properties: {} },
    },
    {
      name: "get_all_tabs",
      description:
        "List open Chrome tabs with tab_id, window_id, title, domain, and active flag.",
      behavior: resolvedBehavior,
      parameters: { type: "OBJECT", properties: {} },
    },
    {
      name: "get_active_tab",
      description: "Get metadata for the currently active Chrome tab.",
      behavior: resolvedBehavior,
      parameters: { type: "OBJECT", properties: {} },
    },
    {
      name: "switch_tab",
      description:
        "Activate a Chrome tab by tab_id or title/domain query (e.g. query='YouTube') and focus its window.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          tab_id: {
            type: "INTEGER",
            description: "Target tab_id from get_all_tabs.",
          },
          query: {
            type: "STRING",
            description: "Tab title or domain substring (e.g. 'YouTube', 'GitHub').",
          },
        },
      },
    },
    {
      name: "create_new_tab",
      description:
        "Open ONE new Chrome tab directly to an http/https URL (e.g. https://www.google.com/search?q=... for 'search X in a new tab', or https://www.instagram.com for 'open Instagram in a new tab'). Never open google.com first as a separate step. Automatically reuses the active tab if it is currently a blank newtab.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          url: {
            type: "STRING",
            description: "Optional http:// or https:// URL to open.",
          },
          active: {
            type: "BOOLEAN",
            description: "Whether to focus the newly created tab.",
          },
        },
      },
    },
    {
      name: "navigate_to_url",
      description:
        "Navigate the SAME active tab (preserving back/forward history) to an http:// or https:// URL. Prefer this over create_new_tab when already on a blank tab or when opening a search result so go_back returns cleanly.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          url: {
            type: "STRING",
            description: "Destination http:// or https:// URL.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["url"],
      },
    },
    {
      name: "navigate_history",
      description: "Navigate browser history on the active tab: go back, forward, or reload.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          action: {
            type: "STRING",
            description: "History action: back, forward, or reload.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["action"],
      },
    },
    {
      name: "close_tab",
      description: "Close one or more Chrome tabs.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          tab_id: {
            type: "INTEGER",
            description: "Single tab_id to close.",
          },
        },
      },
    },
    {
      name: "get_page_summary",
      description:
        "Get compact page summary: url, title, canvas_heavy, focused_element, headings, search_and_inputs, content_items, tables_count, site_skills, and short text_excerpt.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
      },
    },
    {
      name: "read_page_content",
      description:
        "Read full visible main-content text excerpt and HTML table summaries on the active tab.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          max_chars: {
            type: "INTEGER",
            description: "Max characters of text_excerpt (default 4000).",
          },
          include_tables: {
            type: "BOOLEAN",
            description: "Whether to include HTML table summaries (default true).",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
      },
    },
    {
      name: "refresh_page_state",
      description:
        "Force an immediate fresh DOM re-scan on the active tab (use after opening a modal/drawer or if elements look stale).",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
      },
    },
    {
      name: "list_page_items",
      description:
        "List 1-based numbered main content items (index, uid, title, role, href) excluding navbar/header chrome.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          kind: {
            type: "STRING",
            description: "Filter kind: all, links, videos, or inputs.",
          },
          limit: {
            type: "INTEGER",
            description: "Max items to return (default 20).",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
      },
    },
    {
      name: "find_elements",
      description:
        "Search interactive elements on the page by text/name and optional role. Always call this before click_element or type_text to get a real sd_* uid.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          query: {
            type: "STRING",
            description: "Search query matching button/link/input name.",
          },
          role: {
            type: "STRING",
            description: "Optional ARIA role filter (e.g., button, link, textbox, combobox).",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "click_element",
      description:
        "Click an interactive element identified by a real sd_* uid from find_elements or get_page_summary.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          uid: {
            type: "STRING",
            description:
              "Real element uid (e.g., sd_1_12) returned by find_elements or get_page_summary.",
          },
          expected_name: {
            type: "STRING",
            description: "Expected accessible name/label of the element.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["uid"],
      },
    },
    {
      name: "type_text",
      description:
        "Type text into an input, textarea, combobox, or contenteditable element using a real sd_* uid.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          uid: {
            type: "STRING",
            description: "Real target input element uid (e.g., sd_1_5) from find_elements.",
          },
          text: {
            type: "STRING",
            description: "Text to enter.",
          },
          expected_name: {
            type: "STRING",
            description: "Expected accessible name/label of the input.",
          },
          clear_first: {
            type: "BOOLEAN",
            description: "Whether to clear existing value first (default true).",
          },
          press_enter: {
            type: "BOOLEAN",
            description: "Whether to press Enter / submit the search form after typing.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["uid", "text"],
      },
    },
    {
      name: "press_key",
      description:
        "Send a trusted keyboard key or modifier combo (e.g. 'Enter', 'Escape', 'Tab', 'Shift+Tab', 'Control+a', 'Control+c', 'Control+v', 'Control+z', 'Alt+ArrowLeft', 'PageDown', 'Home', 'End', '/').",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          key: {
            type: "STRING",
            description:
              "Key or modifier combo such as 'Enter', 'Control+a', 'Shift+Tab', 'Alt+ArrowLeft', 'PageDown', '/'.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["key"],
      },
    },
    {
      name: "control_media",
      description:
        "Control video playback, fullscreen, minimize, restore, theater, quality/resolution, speed, seek, volume, and captions on the active tab.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          action: {
            type: "STRING",
            description:
              "Media action: fullscreen, exit_fullscreen, minimize, restore, theater, play, pause, mute, unmute, set_quality, set_speed, seek, set_volume, or captions.",
          },
          value: {
            type: "STRING",
            description:
              "Optional value for set_quality ('highest'|'higher'|'lower'|'lowest'|'auto'|'1080p'|'720p'...), set_speed ('1.5'|'faster'|'slower'), seek ('+10'|'-15'|'1:30'), set_volume ('up'|'down'|'50'), or captions ('on'|'off'|'toggle').",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["action"],
      },
    },
    {
      name: "scroll_page",
      description: "Scroll the active webpage up, down, to top, or to bottom.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          direction: {
            type: "STRING",
            description: "Scroll direction: up, down, top, or bottom.",
          },
          amount: {
            type: "INTEGER",
            description: "Scroll distance in pixels (default 500).",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
      },
    },
    {
      name: "inspect_ax_tree",
      description:
        "Inspect Chrome's native Accessibility Tree for buttons, inputs, menus, gridcells, or dialogs missed by DOM walker.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          query: {
            type: "STRING",
            description: "Optional search text matching name, value, role, or region.",
          },
          role: {
            type: "STRING",
            description:
              "Optional AX role filter (e.g., button, textbox, searchbox, combobox, menuitem, gridcell).",
          },
          limit: {
            type: "INTEGER",
            description: "Max nodes to return (default 45).",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
      },
    },
    {
      name: "act_on_ax_node",
      description:
        "Act on an Accessibility Tree node by ref ('ax_1', ...) with action 'click', 'double_click', 'focus', 'hover', or 'type'.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          ref: {
            type: "STRING",
            description: "AX node ref returned by inspect_ax_tree (e.g., 'ax_1').",
          },
          action: {
            type: "STRING",
            description: "Action: 'click', 'double_click', 'focus', 'hover', or 'type'.",
          },
          text: {
            type: "STRING",
            description: "Text to enter when action='type'.",
          },
          press_enter: {
            type: "BOOLEAN",
            description: "Whether to press Enter after typing.",
          },
          clear_first: {
            type: "BOOLEAN",
            description: "Whether to select-all and clear existing text before typing.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["ref"],
      },
    },
    {
      name: "capture_viewport",
      description:
        "Capture a screenshot of the active Chrome viewport to visually inspect canvas apps, unlabeled icons, or occupied vs. empty fields.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
      },
    },
    {
      name: "click_at",
      description: "Click at CSS viewport coordinates (x, y) identified from capture_viewport.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          x: {
            type: "INTEGER",
            description: "Viewport X coordinate in CSS pixels.",
          },
          y: {
            type: "INTEGER",
            description: "Viewport Y coordinate in CSS pixels.",
          },
          double_click: {
            type: "BOOLEAN",
            description: "Whether to double-click.",
          },
          button: {
            type: "STRING",
            description: "Mouse button: 'left', 'right', or 'middle'.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["x", "y"],
      },
    },
    {
      name: "hover_at",
      description:
        "Hover the mouse at CSS viewport coordinates (x, y) to reveal hover-hidden menus or toolbars.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          x: {
            type: "INTEGER",
            description: "Viewport X coordinate in CSS pixels.",
          },
          y: {
            type: "INTEGER",
            description: "Viewport Y coordinate in CSS pixels.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["x", "y"],
      },
    },
    {
      name: "type_focused",
      description:
        "Type directly into whatever element or canvas editor currently holds focus via trusted CDP input.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          text: {
            type: "STRING",
            description: "Text to type.",
          },
          press_enter: {
            type: "BOOLEAN",
            description: "Whether to press Enter after typing.",
          },
          clear_first: {
            type: "BOOLEAN",
            description:
              "Whether to clear existing content (Control+a + Backspace) before typing.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["text"],
      },
    },
    {
      name: "run_skill",
      description: "Execute a runnable skill macro from site_skills in one step by skill_id.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          skill_id: {
            type: "STRING",
            description:
              "Exact skill_id from site_skills (e.g., 'yt_minimize', 'yt_next_video', 'sheets_jump_a1').",
          },
          params: {
            type: "OBJECT",
            description:
              "Optional key/value parameters to substitute into {placeholder} step args.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
        required: ["skill_id"],
      },
    },
    {
      name: "confirm_action",
      description:
        "Execute a pending Tier-3 high-risk action after the user explicitly says 'Yes, confirm'.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          confirmation_id: {
            type: "STRING",
            description:
              "The confirmation_id returned by a confirmation_required response.",
          },
        },
        required: ["confirmation_id"],
      },
    },
    {
      name: "stop_listening",
      description: "Pause/stop voice listening when the user says 'Stop listening'.",
      behavior: resolvedBehavior,
      parameters: { type: "OBJECT", properties: {} },
    },
    {
      name: "enter_sleep",
      description:
        "Enter deep sleep immediately (closing the Gemini Live socket while listening locally) when the user says 'go to sleep' or 'standby'.",
      behavior: resolvedBehavior,
      parameters: { type: "OBJECT", properties: {} },
    },
  ];
}

export function buildGeminiTools(behavior = "BLOCKING") {
  return [{ functionDeclarations: buildFunctionDeclarations(behavior) }];
}

export function normalizeToolResponse(result) {
  if (result === null || result === undefined) {
    return {
      status: "no_results",
      retryable: false,
      message: "No results returned.",
    };
  }
  if (Array.isArray(result)) {
    if (result.length === 0) {
      return {
        status: "no_results",
        retryable: true,
        items: [],
        message: "No matching items found.",
      };
    }
    return { status: "ok", retryable: false, items: result };
  }
  if (typeof result === "object") {
    if (result.status === "confirmation_required") {
      return {
        ...result,
        retryable: false,
        message: result.prompt || "Confirmation required.",
      };
    }
    if (result.success === false || result.error_code) {
      const errCode = result.error_code || "ERROR";
      return {
        ...result,
        status: "error",
        retryable: RETRYABLE_ERRORS.has(errCode),
        message: result.error_message || String(errCode),
      };
    }
    if (Object.keys(result).length === 0) {
      return {
        status: "no_results",
        retryable: false,
        message: "Empty response.",
      };
    }
    return {
      ...result,
      status: result.status || "ok",
      retryable: false,
    };
  }
  return { status: "ok", retryable: false, result };
}

export class ToolRegistry {
  constructor({
    browserTools = null,
    pageTools = null,
    onStopListening = null,
    onEnterSleep = null,
    onViewportCaptured = null,
  } = {}) {
    this.browserTools = browserTools;
    this.pageTools = pageTools;
    this._onStopListening = onStopListening;
    this._onEnterSleep = onEnterSleep;
    this._onViewportCaptured = onViewportCaptured;
    this._pendingConfirmations = new Map();

    this._handlers = this._buildHandlerMap();
  }

  _buildHandlerMap() {
    const map = {};
    const b = this.browserTools;
    const p = this.pageTools;

    if (b) {
      map.get_tab_count = () => b.get_tab_count();
      map.get_all_tabs = () => b.get_all_tabs();
      map.get_active_tab = () => b.get_active_tab();
      map.switch_tab = (args) => b.switch_tab(args);
      map.create_new_tab = (args) => b.create_new_tab(args);
      map.navigate_to_url = (args) => b.navigate_to_url(args);
      map.navigate_history = (args) => b.navigate_history(args);
      map.close_tab = (args) => b.close_tab(args);
    }

    if (p) {
      map.get_page_summary = (args) => p.get_page_summary(args);
      map.read_page_content = (args) => p.read_page_content(args);
      map.list_page_items = (args) => p.list_page_items(args);
      map.refresh_page_state = (args) => p.refresh_page_state(args);
      map.find_elements = (args) => p.find_elements(args);
      map.click_element = (args) => p.click_element(args);
      map.type_text = (args) => p.type_text(args);
      map.scroll_page = (args) => p.scroll_page(args);
      map.press_key = (args) => p.press_key(args);
      map.control_media = (args) => p.control_media(args);
      map.inspect_ax_tree = (args) => p.inspect_ax_tree(args);
      map.act_on_ax_node = (args) => p.act_on_ax_node(args);
      map.capture_viewport = (args) => p.capture_viewport(args);
      map.click_at = (args) => p.click_at(args);
      map.hover_at = (args) => p.hover_at(args);
      map.type_focused = (args) => p.type_focused(args);
      map.run_skill = (args) => p.run_skill(args);
    }

    return map;
  }

  getDeclarations(behavior = "BLOCKING") {
    return buildFunctionDeclarations(behavior);
  }

  getGeminiTools(behavior = "BLOCKING") {
    return buildGeminiTools(behavior);
  }

  async dispatch(name, args = {}) {
    const callArgs = args && typeof args === "object" ? { ...args } : {};

    if (name === "stop_listening") {
      if (typeof this._onStopListening === "function") {
        this._onStopListening();
      }
      return normalizeToolResponse({ success: true, status: "listening_stopped" });
    }

    if (name === "enter_sleep") {
      if (typeof this._onEnterSleep === "function") {
        this._onEnterSleep();
      }
      return normalizeToolResponse({ success: true, status: "entering_deep_sleep" });
    }

    if (name === "confirm_action") {
      const cid = callArgs.confirmation_id;
      if (typeof cid !== "string" || !this._pendingConfirmations.has(cid)) {
        return normalizeToolResponse({
          success: false,
          error_code: "ERR_PERMISSION_DENIED",
          error_message: `Unknown or expired confirmation_id '${cid}'.`,
        });
      }
      const { tool, origArgs } = this._pendingConfirmations.get(cid);
      this._pendingConfirmations.delete(cid);
      return await this._invoke(tool, { ...origArgs, confirmation_id: cid });
    }

    if (!SUPPORTED_BACKEND_TOOLS.has(name)) {
      return normalizeToolResponse({
        success: false,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: `Unknown tool '${name}'.`,
      });
    }

    return await this._invoke(name, callArgs);
  }

  async _invoke(tool, args) {
    const handler = this._handlers[tool];
    if (typeof handler !== "function") {
      return normalizeToolResponse({
        success: false,
        error_code: "ERR_PERMISSION_DENIED",
        error_message: `Handler for tool '${tool}' is not registered.`,
      });
    }

    let result;
    try {
      result = await handler(args);
    } catch (err) {
      return normalizeToolResponse({
        success: false,
        error_code: "ERR_TIMEOUT",
        error_message: err?.message || `Tool '${tool}' threw an exception.`,
      });
    }

    if (result && typeof result === "object" && result.status === "confirmation_required") {
      const cid = result.confirmation_id;
      if (typeof cid === "string") {
        this._pendingConfirmations.set(cid, { tool, origArgs: { ...args } });
      }
    }

    if (
      tool === "capture_viewport" &&
      result &&
      result.success &&
      result.data &&
      result.data.image_base64 &&
      typeof this._onViewportCaptured === "function"
    ) {
      this._onViewportCaptured(result.data);
    }

    const normalized = normalizeToolResponse(result);
    normalized.voiceMode = classifyVoiceMode(tool, args, normalized);
    return normalized;
  }
}
