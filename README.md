# HandsFree

**HandsFree** is a local-first, open-source voice-controlled browser companion that lets you navigate Chromium browsers, control media, edit Google Workspace docs/sheets, and interact with web apps hands-free using natural speech and **your own Gemini API key (BYOK)**.

---

## Choose Your Edition

| Edition | Folder | Setup | Best For |
| :--- | :--- | :--- | :--- |
| **HandsFree Serverless (Recommended)** | [`serverless_extension/`](serverless_extension/README.md) | Load unpacked + paste API key (0 installs) | Instant 100% in-browser use on **Windows, macOS, Linux, and ChromeOS** |
| **Full Local Python Edition (Legacy)** | `chrome_extension/` + `backend/` | `setup.py` + `start.py` (local FastAPI + Silero VAD + CDP) | Power users wanting a local Python backend |

---

## HandsFree Serverless Highlights (`serverless_extension/`)

- **Zero-Python, Zero-Build MV3 Extension:** Runs entirely inside Chromium 116+ with direct Gemini Live WebSocket audio (`models/gemini-4-live`, fallback `models/gemini-3.8-live`).
- **35 Browser, Page, Media, Workspace & Skill Tools:** Full DOM/AXTree observation, Google Sheets/Docs/Slides precision tools, surgical code edits, and on-demand complex-task worker (`gemini-3.5-flash-lite`).
- **Session-Level Voice Lock (100% Local):** Pure-JS voiceprint & room noise calibration (`setup.html`). Strictly filters noise and other voices during `SLEEPING` standby, buffers audio continuously through wake reconnect with zero dropped syllables, and streams directly during `LISTENING` with zero hold delay.
- **Always-Active `SLEEPING` Standby:** Clicking **Start Listening** keeps the extension armed in zero-token local standby after inactivity instead of dropping to `IDLE`, waking immediately on your voice (or manual `Alt+Shift+S` / Stop to exit).
- **Strict Quiet Mode:** Minimal 2–8 word responses when speaking is needed, silent execution on routine tasks, and spoken safety confirmations on critical actions (like closing tabs).
- **Universal Video & Deterministic Fullscreen Controls:** Smart primary `<video>` picker avoids sidebar ads/feeds; instant zero-CDP play/pause/mute/volume/seek/exit-fullscreen; 4-step deterministic enter-fullscreen (blur focus trap → trusted `"f"` → `requestFullscreen()` fallback → 1.5 s CDP auto-detach).

### Quickstart (HandsFree Serverless)

1. Open `chrome://extensions` (or `brave://extensions` / `edge://extensions`) and enable **Developer mode**.
2. Click **Load unpacked** and select the `serverless_extension/` folder.
3. In **HandsFree Setup**, paste your **Gemini API Key** from [Google AI Studio](https://aistudio.google.com/apikey), save, and grant **Microphone Access**.
4. *(Optional)* Train your voice under **Voice Lock & Noise Control** for owner-only wake protection.

### Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Alt+Shift+S` | Start / Stop listening |
| `Alt+Shift+M` | Mute / Unmute microphone |
| `Alt+Shift+X` | Cancel active task / Flash-Lite worker |

---

## Supported Platforms

| Platform | Browsers | Status |
| :--- | :--- | :--- |
| **Windows 10/11** | Chrome, Brave, Edge, Chromium | Serverless + Full local Python |
| **macOS** (Apple Silicon & Intel) | Chrome, Brave, Edge, Chromium | Serverless + Full local Python |
| **Linux** (Ubuntu/Fedora/Arch) | Chrome, Chromium, Brave, Edge | Serverless + Full local Python (`libportaudio2` required for Python mic) |
| **ChromeOS** | Chrome | Serverless edition |
| **Android / iOS** | Mobile browsers | Not supported (mobile Chrome lacks MV3 desktop extensions) |

---

## Quickstart (Full Local Python Edition)

> **Prerequisites:** Python **3.11+** and a free or paid Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).  
> On Debian/Ubuntu Linux, also install PortAudio once: `sudo apt install portaudio19-dev`

### 1. Clone & Bootstrap
```bash
git clone https://github.com/<your-username>/SkyDiveLite.git
cd SkyDiveLite
python scripts/setup.py
```
This creates `.venv`, installs dependencies (`requirements.txt`), generates `.env` with a random `SKYDIVE_LOCAL_TOKEN`, and securely prompts for your `GEMINI_API_KEY`.

*(Prefer CLI/backend-only without voice packages? Run `python scripts/setup.py --core-only`.)*

### 2. Load the Extension (One-Time)
1. Open `chrome://extensions` (or `brave://extensions` / `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `chrome_extension/` folder.
4. Click the extension toolbar icon → **Backend Config**:
   - Paste the `SKYDIVE_LOCAL_TOKEN` printed by `setup.py` (also stored in `.env`).
   - Keep **Backend Port** at `8765` (unless you changed `SKYDIVE_PORT`).
   - Leave **Profile ID** blank to allow any browser profile.
   - Click **Save & Connect**.
5. *(Optional)* Click **Enable CDP (Debugger)** in the popup only if you want advanced CDP-assisted actions (accessibility tree, screenshots, canvas clicks).

### 3. Start the Local Python Backend
```bash
python scripts/start.py
```
`scripts/start.py` **automatically re-executes inside `.venv`**, starts the local WebSocket bridge (`ws://127.0.0.1:8765/ws`), and launches the voice agent.

Useful flags:
- `python scripts/start.py --launch-browser` — also launches Chrome/Brave/Edge with `--silent-debugger-extension-api` (hides the debugging banner during CDP actions).
- `python scripts/start.py --backend-only` — runs only the local FastAPI bridge without voice.
- `python scripts/doctor.py` — checks Python, `.env`, dependencies, audio devices, and port availability.

---

## Things to Try

- *"Open YouTube, search for indie game dev, and play the third video."*
- *"Increase the video quality to 1080p and set the speed to 1.5x."*
- *"Put the video in fullscreen."* / *"Exit fullscreen."*
- *"Find the search bar on this page and look up Bengaluru."*
- *"How many tabs do I have open?"*
- *"Switch back to my previous tab."*

---

## Privacy & BYOK Notice

- In **HandsFree Serverless**, your `GEMINI_API_KEY`, preferences, and trained voiceprint stay **100% local** in `chrome.storage.local` and never pass through any third-party server.
- In the **Full Local Python Edition**, your `GEMINI_API_KEY` and `SKYDIVE_LOCAL_TOKEN` stay local in `.env` (gitignored). Never commit `.env` or share your token.
- Password inputs, cookies, `localStorage`, and auth headers are never read or sent to any LLM.
- **Free Tier Warning:** Google uses Gemini Live **Free Tier** data to improve its products. Do not use Free Tier keys on sensitive personal tabs (banking, private email, etc.).

---

## License

Released under the [MIT License](LICENSE).
