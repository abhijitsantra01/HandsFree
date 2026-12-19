# SkyDiveLite

**SkyDiveLite** is a local-first, open-source voice-controlled browser companion that lets you navigate Chromium browsers, control media, and interact with web apps hands-free using natural speech and **your own Gemini API key (BYOK)**.

---

## Choose Your Edition

| Edition | Folder | Setup | Best For |
| :--- | :--- | :--- | :--- |
| **Zero-Python Extension** | [`extension_lite/`](extension_lite/README.md) | Load unpacked + paste API key (0 installs) | Instant use on **Windows, macOS, Linux, and ChromeOS** |
| **Full Local Python Edition** | `chrome_extension/` + `backend/` | `setup.py` + `start.py` (local FastAPI + Silero VAD + CDP) | Power users wanting local VAD, CLI tools, and optional CDP automation |

---

## Supported Platforms (Full Local Python Edition)

| Platform | Browsers | Status |
| :--- | :--- | :--- |
| **Windows 10/11** | Chrome, Brave, Edge, Chromium | Full local voice + extension |
| **macOS** (Apple Silicon & Intel) | Chrome, Brave, Edge, Chromium | Full local voice + extension |
| **Linux** (Ubuntu/Fedora/Arch) | Chrome, Chromium, Brave, Edge | Full local voice + extension (`libportaudio2` required for mic) |
| **Android / iOS** | Mobile browsers | Not supported (mobile Chrome lacks MV3 desktop extensions) |

---

## Quickstart (3 Steps, BYOK)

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
4. Click the **SkyDiveLite** toolbar icon → **Backend Config**:
   - Paste the `SKYDIVE_LOCAL_TOKEN` printed by `setup.py` (also stored in `.env`).
   - Keep **Backend Port** at `8765` (unless you changed `SKYDIVE_PORT`).
   - Leave **Profile ID** blank to allow any browser profile.
   - Click **Save & Connect**.
5. *(Optional)* Click **Enable CDP (Debugger)** in the popup only if you want advanced CDP-assisted actions (accessibility tree, screenshots, canvas clicks).

### 3. Start SkyDiveLite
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
- *"Find the search bar on this page and look up Bengaluru."*
- *"How many tabs do I have open?"*
- *"Switch back to my previous tab."*

---

## Privacy & BYOK Notice

- Your `GEMINI_API_KEY` and `SKYDIVE_LOCAL_TOKEN` stay **100% local** in `.env` (gitignored). Never commit `.env` or share your token.
- Password inputs, cookies, `localStorage`, and auth headers are never read or sent to any LLM.
- **Free Tier Warning:** Google uses Gemini Live **Free Tier** data to improve its products. Do not use Free Tier keys on sensitive personal tabs (banking, private email, etc.).

---

## License

Released under the [MIT License](LICENSE).
