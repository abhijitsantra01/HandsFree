# SkyDiveLite Serverless

**100% Zero-Python Chrome MV3 Voice Agent** — real-time Gemini Live voice control, full Environment Graph, all **28 browser/page/skill/session tools**, and **21 builtin skills** (14 runnable macros + 7 hints) running entirely inside your browser.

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

*(Customize at `chrome://extensions/shortcuts`.)*

Example commands:
- *"How many tabs do I have open?"*
- *"Switch to YouTube and put the video in miniplayer."*
- *"Set playback speed to 1.5x and turn on captions."*
- *"Summarize this page."*
- *"Open GitHub in a new tab."*
- *"Go to sleep."* / *"Stop listening."*

## Privacy & BYOK

- **Primary model:** `models/gemini-4-live` (fallback: `models/gemini-3.8-live`).
- Your API key is stored **strictly inside `chrome.storage.local`** on your machine and sent only over a direct `wss://` connection to Google's Generative Language API.
- Zero external servers, zero telemetry, zero password-field reads (`input[type="password"]` values are always redacted as `[REDACTED]`).

## Troubleshooting

- **Voice logs:** Open `chrome://extensions` → **Inspect views** → `offscreen.html` to view `[SkyDive Heard]`, `[SkyDive Said]`, `[SkyDive ToolCall]`, and `[SkyDive ToolResult]` logs.
- **Shortcuts not firing:** Check `chrome://extensions/shortcuts` for conflicts.
- **Mic denied:** Re-open **Setup / API Key** from the popup and grant microphone permission, or check browser site settings for this extension ID.
- **Standby status (blue):** Gemini Live closes idle sessions after inactivity. Press **Start** or `Alt+Shift+S` to resume.
