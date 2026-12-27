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
  "delegate_complex_task",
  "write_code",
  "read_code_lines",
  "edit_code_lines",
  "sheets_write_data",
  "workspace_find_replace",
  "cancel_active_task",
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
        "Activate a Chrome tab by tab_id, 1-based position in the current window (from OPEN_TABS), or title/domain query (e.g. query='YouTube') and focus its window.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          tab_id: {
            type: "INTEGER",
            description: "Target tab_id from OPEN_TABS or get_all_tabs.",
          },
          position: {
            type: "INTEGER",
            description: "1-based tab position in the current window (e.g. 1, 2, 3 from OPEN_TABS).",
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
        "Open ONE new Chrome tab directly to an http/https URL (e.g. https://www.google.com/search?q=... for 'search X in a new tab', or https://www.instagram.com for 'open Instagram in a new tab'). Never open google.com first as a separate step. Automatically switches to an already-open tab for that bare site (unless force_new is true) and reuses the active tab if it is currently a blank newtab.",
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
          force_new: {
            type: "BOOLEAN",
            description:
              "Set true ONLY when the user explicitly asks for a new/another/duplicate tab. Otherwise an already-open tab for that site will be switched to automatically.",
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
      description:
        "Close one or more Chrome tabs in a single call (use tab_ids when closing multiple tabs so one confirmation covers all of them).",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          tab_id: {
            type: "INTEGER",
            description: "Single tab_id to close.",
          },
          tab_ids: {
            type: "ARRAY",
            items: { type: "INTEGER" },
            description: "Array of tab_id integers to close together in one confirmation prompt.",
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
        "Click an interactive element identified by a real sd_* uid from find_elements or get_page_summary. Set dismiss_overlay=true (no uid needed) to automatically close/dismiss any active popup, banner, cookie bar, login modal, or overlay (privacy-first: prefers Close/Reject).",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          uid: {
            type: "STRING",
            description:
              "Real element uid (e.g., sd_1_12) returned by find_elements or get_page_summary. Optional when dismiss_overlay is true.",
          },
          expected_name: {
            type: "STRING",
            description: "Expected accessible name/label of the element.",
          },
          dismiss_overlay: {
            type: "BOOLEAN",
            description:
              "Set true to automatically detect and dismiss the topmost popup, cookie banner, login modal, or overlay in one call.",
          },
          tab_id: {
            type: "INTEGER",
            description: "Optional tab_id; defaults to active tab.",
          },
        },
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
              "Media action: fullscreen, exit_fullscreen, minimize, restore, theater, play, pause, toggle, mute, unmute, volume_up, volume_down, set_quality, set_speed, seek, set_volume, or captions.",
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
      description:
        "Universal smart scroll for webpages, inner scrollable panes (Gmail, Drive, Calendar, chat apps), and canvas apps (Google Docs, Sheets, Slides) via automatic CDP mouseWheel fallback.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          direction: {
            type: "STRING",
            description: "Scroll direction: up, down, next, previous, left, right, top, or bottom.",
          },
          amount: {
            type: "INTEGER",
            description: "Scroll distance in pixels (default 500).",
          },
          target: {
            type: "STRING",
            description: "Optional pane target: 'auto' (default), 'main', 'sidebar', 'active', or 'page'.",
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
    {
      name: "delegate_complex_task",
      description:
        "Delegate heavy coding, debugging, complex spreadsheet/Google Sheets formulas, tabular data transformations, or deep multi-paragraph analysis to the secondary Flash-Lite reasoning worker. For genuine multi-step/multi-page browser goals (booking tickets, multi-page forms, comparing & adding to cart), set goal_action='start' with goal (or 'resume'/'stop'/'status' for an active goal). Returns ONLY a short spoken summary.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          task: {
            type: "STRING",
            description:
              "Full description of the coding, tabular/Sheets, data transformation, or deep analysis task (required when goal_action is omitted).",
          },
          task_type: {
            type: "STRING",
            description: "Task category: 'coding', 'tabular', 'analysis', or 'writing'.",
          },
          include_page_context: {
            type: "BOOLEAN",
            description:
              "Include active tab URL, title, and extracted text/DOM context (default true).",
          },
          delivery_mode: {
            type: "STRING",
            description:
              "Output delivery: 'overlay_card' (default copyable card), 'insert_active' (paste into focused editor/cell with card fallback), or 'summary_only'.",
          },
          thinking_level: {
            type: "STRING",
            description: "Optional reasoning level: 'LOW', 'MEDIUM', or 'HIGH'.",
          },
          target_cell: {
            type: "STRING",
            description:
              "Optional Google Sheets top-left cell (e.g. 'A12', 'A1', 'Sheet2!A1') to pipe generated TSV directly into when finished.",
          },
          include_headers: {
            type: "BOOLEAN",
            description:
              "For tabular tasks, set false when appending rows to an existing table so headers are not duplicated (default true).",
          },
          goal_action: {
            type: "STRING",
            description:
              "Optional autonomous multi-step browser goal control: 'start', 'resume', 'stop', or 'status'. Leave omitted for single-shot Flash-Lite coding/Sheets/analysis tasks.",
          },
          goal: {
            type: "STRING",
            description:
              "Concise multi-step user objective when goal_action='start' (e.g. 'Book 3AC train Bengaluru to Howrah on Dec 30 on IRCTC').",
          },
          constraints: {
            type: "STRING",
            description:
              "Optional constraints for goal_action='start' (class, budget, time window, preferred site).",
          },
          user_reply: {
            type: "STRING",
            description:
              "User's choice or confirmation when goal_action='resume' (e.g. 'Duronto Express' or 'CAPTCHA solved, continue').",
          },
        },
      },
    },
    {
      name: "write_code",
      description:
        "Generate clean, complete, 2-space-indented code or a full self-contained HTML webpage and atomically inject it into an open web code editor (Monaco, CodeMirror, Ace, textarea) or show it in the copyable/downloadable/previewable Result Card. ALWAYS prefer this over type_text when writing or creating code or HTML pages.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          prompt: {
            type: "STRING",
            description:
              "Exact description of the code or HTML page to generate.",
          },
          language: {
            type: "STRING",
            description:
              "Programming/markup language (default 'html'), e.g. 'html', 'javascript', 'python', 'css', 'sql', 'ts'.",
          },
          filename: {
            type: "STRING",
            description: "Optional suggested filename, e.g. 'birthday-wish.html'.",
          },
          target: {
            type: "STRING",
            description:
              "Delivery target: 'auto' (inject into focused editor or show Result Card), 'editor' (force editor injection), 'card' (Result Card only), or 'preview' (Result Card + open live HTML preview tab).",
          },
          replace: {
            type: "BOOLEAN",
            description: "Whether to replace existing editor contents (default true).",
          },
        },
        required: ["prompt"],
      },
    },
    {
      name: "read_code_lines",
      description:
        "Search or read exact 1-based numbered lines from an open web code editor (Monaco, CodeMirror 6/5, Ace, textarea) without dumping the entire file. Automatically scrolls the editor to the match/line.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          query: {
            type: "STRING",
            description: "Keyword, symbol, or function name to search across the whole document.",
          },
          start_line: {
            type: "INTEGER",
            description: "1-based first line to read.",
          },
          end_line: {
            type: "INTEGER",
            description: "1-based last line to read (capped to 80 lines max).",
          },
          scroll_to_match: {
            type: "BOOLEAN",
            description: "Whether to scroll the editor viewport to the match/start_line (default true).",
          },
        },
      },
    },
    {
      name: "edit_code_lines",
      description:
        "Atomically replace (or insert before) an exact 1-based line range in an open web code editor (Monaco, CodeMirror 6/5, Ace, textarea) while preserving undo stack. Always call read_code_lines first and pass expected_snippet.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          start_line: {
            type: "INTEGER",
            description: "1-based first line to replace (or insert before if end_line < start_line).",
          },
          end_line: {
            type: "INTEGER",
            description: "1-based last line to replace (inclusive).",
          },
          new_code: {
            type: "STRING",
            description: "Exact replacement lines.",
          },
          expected_snippet: {
            type: "STRING",
            description: "Optional safety guard verifying existing lines match before editing.",
          },
        },
        required: ["start_line", "end_line", "new_code"],
      },
    },
    {
      name: "sheets_write_data",
      description:
        "Strict typed Google Sheets tool (zero pixel guessing). Modes: 'inspect' (headers, blankHeaderCols, nextEmptyCell), 'update_cell' (cell + value), 'update_row' (match/row + updates), 'fill_column' (column + vertical values array + optional start_row), 'append_rows' (2D rows array), 'clear_range' (range e.g. 'H2:J2', no header check), 'undo' (Ctrl+Z), plus legacy 'write'/'append'. Never send tab-separated strings for vertical columns; pass force=true ONLY after the user confirms overwriting colliding cells.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          mode: {
            type: "STRING",
            enum: [
              "inspect",
              "update_cell",
              "update_row",
              "fill_column",
              "append_rows",
              "clear_range",
              "undo",
              "write",
              "append",
            ],
            description: "Typed Google Sheets operation mode.",
          },
          cell: {
            type: "STRING",
            description: "Target cell in A1 notation for 'update_cell' or legacy 'write' (e.g. 'F2', 'A1').",
          },
          value: {
            type: "STRING",
            description: "Single scalar cell value for mode='update_cell'.",
          },
          range: {
            type: "STRING",
            description: "A1 cell or rectangular range for mode='clear_range' (e.g. 'H2:J2', 'F2:F11').",
          },
          column: {
            type: "STRING",
            description: "Header name (e.g. 'Chemistry') or column letter ('F') for mode='fill_column'.",
          },
          start_row: {
            type: "INTEGER",
            description: "1-based start row for mode='fill_column' (defaults to first data row).",
          },
          values: {
            type: "ARRAY",
            items: { type: "STRING" },
            description: "Ordered vertical values array for mode='fill_column' (never tab-separated strings).",
          },
          rows: {
            type: "ARRAY",
            items: { type: "ARRAY", items: { type: "STRING" } },
            description: "2D array of row arrays for mode='append_rows'.",
          },
          force: {
            type: "BOOLEAN",
            description: "Override collision/duplicate warning ONLY after explicit user confirmation.",
          },
          expected_header: {
            type: "STRING",
            description: "Optional header name to verify before writing a cell in mode='write'.",
          },
          data: {
            type: "STRING",
            description: "Legacy TSV/Markdown/CSV/formula string for 'write'/'append'.",
          },
          format: {
            type: "STRING",
            description: "Optional format hint: 'auto', 'tsv', 'markdown', 'csv', or 'single_cell'.",
          },
          match: {
            type: "STRING",
            description: "Row lookup value for mode='update_row' (e.g. 'Robin', 'Michael Wilson', 'CID105').",
          },
          row: {
            type: "INTEGER",
            description: "1-based row number for mode='update_row' (e.g. 12).",
          },
          updates: {
            type: "OBJECT",
            description: "Map of { 'Header Name or Col Letter': 'new value' } for mode='update_row'.",
          },
        },
      },
    },
    {
      name: "workspace_find_replace",
      description:
        "Deterministically find and replace text inside Google Docs, Google Slides, or Google Sheets using the native Ctrl+H Find & Replace dialog (zero pixel guessing). Best on Sheets for unique text/IDs, emails, typos, or column-scoped exact replacements — for updating a person's salary/field, prefer sheets_write_data({ mode: 'update_row', match, updates }).",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          find_text: {
            type: "STRING",
            description: "Exact phrase to find.",
          },
          replace_text: {
            type: "STRING",
            description: "Replacement phrase.",
          },
          replace_all: {
            type: "BOOLEAN",
            description: "Replace all occurrences instead of the first (default false).",
          },
          match_entire_cell: {
            type: "BOOLEAN",
            description:
              "Google Sheets only: match entire cell contents so '59' never hits '59000' (default true on Sheets).",
          },
          match_case: {
            type: "BOOLEAN",
            description: "Google Sheets only: case-sensitive match (default false).",
          },
          range: {
            type: "STRING",
            description:
              "Optional Google Sheets A1 range to select before Ctrl+H (e.g. 'B2:B50' or 'D2:D50').",
          },
        },
        required: ["find_text", "replace_text"],
      },
    },
    {
      name: "cancel_active_task",
      description:
        "Immediately abort any running Flash-Lite background job or pending action. Call this as top priority whenever the user says 'stop', 'cancel', 'abort', 'never mind', or 'don't do that'.",
      behavior: resolvedBehavior,
      parameters: {
        type: "OBJECT",
        properties: {
          reason: {
            type: "STRING",
            description: "Optional short reason for cancelling.",
          },
        },
      },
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
    onComplexTask = null,
    onWriteCode = null,
    onReadCodeLines = null,
    onEditCodeLines = null,
    onSheetsWriteData = null,
    onWorkspaceFindReplace = null,
    onCancelActiveTask = null,
    getResponseMode = null,
  } = {}) {
    this.browserTools = browserTools;
    this.pageTools = pageTools;
    this._onStopListening = onStopListening;
    this._onEnterSleep = onEnterSleep;
    this._onViewportCaptured = onViewportCaptured;
    this._onComplexTask = onComplexTask;
    this._onWriteCode = onWriteCode;
    this._onReadCodeLines = onReadCodeLines;
    this._onEditCodeLines = onEditCodeLines;
    this._onSheetsWriteData = onSheetsWriteData;
    this._onWorkspaceFindReplace = onWorkspaceFindReplace;
    this._onCancelActiveTask = onCancelActiveTask;
    this._getResponseMode = typeof getResponseMode === "function" ? getResponseMode : () => "quiet";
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

    if (typeof this._onComplexTask === "function") {
      map.delegate_complex_task = (args) => this._onComplexTask(args);
    }

    if (typeof this._onWriteCode === "function") {
      map.write_code = (args) => this._onWriteCode(args);
    }

    if (typeof this._onReadCodeLines === "function") {
      map.read_code_lines = (args) => this._onReadCodeLines(args);
    }

    if (typeof this._onEditCodeLines === "function") {
      map.edit_code_lines = (args) => this._onEditCodeLines(args);
    }

    if (typeof this._onSheetsWriteData === "function") {
      map.sheets_write_data = (args) => this._onSheetsWriteData(args);
    }

    if (typeof this._onWorkspaceFindReplace === "function") {
      map.workspace_find_replace = (args) => this._onWorkspaceFindReplace(args);
    }

    if (typeof this._onCancelActiveTask === "function") {
      map.cancel_active_task = (args) => this._onCancelActiveTask(args);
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
    const mode = this._getResponseMode() === "normal" ? "normal" : "quiet";
    normalized.voiceMode = classifyVoiceMode(tool, args, normalized, mode);
    if (normalized.voiceMode === "silent" && mode === "quiet") {
      // Omit chatty prose strings so Gemini is not nudged to repeat them.
      delete normalized.message;
      delete normalized.summary;
    }
    return normalized;
  }
}
