# HandsFree

**100% Zero-Python Chrome MV3 Voice Agent** — real-time Gemini Live voice control, full Environment Graph, all **35 browser/page/media/Workspace/skill/session tools**, **21 builtin skills** (14 runnable macros + 7 hints), **Session-Level Voice Lock**, always-active `SLEEPING` standby, and universal video/fullscreen controls running entirely inside your browser.

No backend server, no terminal, no build step.

## Supported Platforms

| OS | Chrome | Brave | Edge | Arc | Chromium |
|---|---|---|---|---|---|
| Windows | ✅ | ✅ | ✅ | ✅ | ✅ |
| macOS | ✅ | ✅ | ✅ | ✅ | ✅ |
| Linux | ✅ | ✅ | ✅ | — | ✅ |
| ChromeOS | ✅ | — | — | — | ✅ |

Requires Chromium **116+**.

## 3-Step Quickstart

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this `serverless_extension/` folder.
3. In the **Setup** page that opens automatically:
   - Paste your **Gemini API Key** (from [Google AI Studio](https://aistudio.google.com/apikey)) and click **Save Settings**.
   - Click **Grant Microphone Access**.
   - Keep **CDP Assist** enabled for trusted keypresses (`f`, `m`, `i`), AXTree inspection, canvas clicking, and viewport capture.

## Shortcuts & Voice Examples

| Shortcut | Action |
|---|---|
| `Alt+Shift+S` | Start / Stop listening |
| `Alt+Shift+M` | Mute / Unmute microphone |
| `Alt+Shift+X` | Cancel active task / Flash-Lite worker |

*(Customize at `chrome://extensions/shortcuts`.)*

Example commands:
- *"How many tabs do I have open?"*
- *"Switch to YouTube and put the video in miniplayer."*
- *"Put the video in fullscreen."* / *"Exit fullscreen."*
- *"Set playback speed to 1.5x and turn on captions."*
- *"Summarize this page."*
- *"Open GitHub in a new tab."*
- *"Go to sleep."* / *"Stop listening."*

## Key Features

- **Session-Level Voice Lock (100% Local):** Pure-JS voiceprint and room noise calibration in **HandsFree Setup**. Rejects background noise and other voices during `SLEEPING` standby (zero bytes sent), continuously buffers audio across reconnect so wake commands arrive intact, and streams directly during `LISTENING` with zero hold delay.
- **Always-Active `SLEEPING` Standby:** Clicking **Start Listening** keeps HandsFree armed in zero-token local standby after inactivity instead of dropping to `IDLE`. Only explicit **Stop** or `Alt+Shift+S` releases the mic.
- **Strict Quiet Mode:** Silent execution on routine tasks, 2–8 word max replies when speaking is needed, and spoken safety confirmation prompts for critical actions (e.g., closing tabs).
- **Universal Video & Deterministic Fullscreen Controls:** Smart primary `<video>` picker avoids sidebar ads/feeds; zero-CDP playback/exit-fullscreen; deterministic 4-step enter-fullscreen (blur focus trap → trusted `"f"` → `requestFullscreen()` fallback → `1500 ms` CDP auto-detach).

## Privacy & BYOK

- **Primary model:** `models/gemini-4-live` (fallback: `models/gemini-3.8-live`).
- Your API key is stored **strictly inside `chrome.storage.local`** on your machine and sent only over a direct `wss://` connection to Google's Generative Language API.
- Zero external servers, zero telemetry, zero password-field reads (`input[type="password"]` values are always redacted as `[REDACTED]`).

## Troubleshooting

- **Voice logs:** Open `chrome://extensions` → **Inspect views** → `offscreen.html` to view `[HandsFree Heard]`, `[HandsFree Said]`, `[HandsFree ToolCall]`, and `[HandsFree ToolResult]` logs.
- **Shortcuts not firing:** Check `chrome://extensions/shortcuts` for conflicts.
- **Mic denied:** Re-open **Setup / API Key** from the popup and grant microphone permission, or check browser site settings for this extension ID.
- **Sleeping status (yellow):** Idle timeout closed the WebSocket to save tokens while keeping local standby armed. Speak to wake (verified by Voice Lock if enabled), or press **Stop** / `Alt+Shift+S` to exit.
