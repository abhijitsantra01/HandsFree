# SkyDiveLite `serverless_extension/` — Strict Rules & Guardrails

These rules are **mandatory and non-negotiable** for ALL phases (Phase 0 through Phase 4) of building the serverless Chrome extension inside `serverless_extension/`.

## 1. Hard Write Boundary (Zero Main-Project Edits)
- You may **ONLY** create, edit, or delete files inside `serverless_extension/`.
- You must **NEVER** modify, rename, or delete any file in `backend/`, `chrome_extension/`, `scripts/`, `tests/`, `README.md`, `AGENTS.md`, or repo root config files.
- Read-only inspection of `backend/` and `chrome_extension/` is encouraged and required for 1-to-1 porting.

## 2. Port First, Never Reinvent
- Do **NOT** invent ad-hoc simplified tools or synthetic shortcut hacks when `backend/` and `chrome_extension/` already have working implementations.
- Reuse `chrome_extension/`'s proven DOM, CDP, overlay, and tab-observer modules (`dom_walker.js`, `action_executor.js`, `tab_observer.js`, `cdp_tools.js`, `task_overlay.js`, `content.js`, `background.js`) and port `backend/`'s brain (`graph_manager.py`, `event_handler.py`, `skills/`, `tools/`, `policy.py`, `voice/`) 1-to-1 into pure JS modules.

## 3. 100% Serverless / Zero-Backend Guarantee
- Zero references to `127.0.0.1`, `localhost`, `8765`, `SKYDIVE_LOCAL_TOKEN`, or Python servers anywhere inside `serverless_extension/`.
- All intelligence, state, skills, tools, and direct Gemini Live WebSocket audio run inside the MV3 extension.

## 4. Zero-Build MV3 Discipline
- Pure ES modules for extension pages / Service Worker / Offscreen; classic scripts (no ES `import`/`export`) for MV3 `content_scripts`.
- Zero inline `<script>` tags (strict MV3 CSP), zero npm/webpack build steps, and zero external CDN script dependencies.

## 5. Anti-Loop & Echo-Safety Invariants
- Single active WebSocket guarded by a monotonic `sessionEpoch`.
- Mic audio **MUST** be gated off during model audio playback (+ tail) and during active tool execution to prevent speaker-to-mic double triggers.
- Every tab-mutating / destructive tool must respect `policy.py` safety tiers and turn-level deduplication.

## 6. Phase Gate & Verification Rule
- At the end of every phase:
  1. Run `node --check` on all `.js` files in `serverless_extension/`.
  2. Validate all `.json` files in `serverless_extension/`.
  3. Run `node --test serverless_extension/**/*.test.mjs` (once tests exist).
  4. Run `git status --short` to prove zero files outside `serverless_extension/` were modified.
- **STOP** at the end of every phase and wait for explicit user approval before starting the next phase.
