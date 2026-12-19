#!/usr/bin/env python3
"""Cross-platform launcher for SkyDiveLite (Windows, macOS, Linux).

Automatically re-executes inside .venv when invoked with a global Python,
starts the FastAPI WebSocket bridge, and optionally starts the voice agent
and/or a detected Chromium browser.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
VENV_DIR = ROOT_DIR / ".venv"


def _venv_python() -> Path:
    if os.name == "nt":
        return VENV_DIR / "Scripts" / "python.exe"
    return VENV_DIR / "bin" / "python"


def _in_venv() -> bool:
    return sys.prefix != sys.base_prefix or os.environ.get("SKYDIVE_VENV_REEXEC") == "1"


def reexec_in_venv_if_available() -> None:
    """Re-exec this script inside .venv if it exists and isn't already active."""
    if _in_venv():
        return
    venv_py = _venv_python()
    if venv_py.exists():
        env = os.environ.copy()
        env["SKYDIVE_VENV_REEXEC"] = "1"
        result = subprocess.run([str(venv_py), *sys.argv], env=env)
        raise SystemExit(result.returncode)


def find_chromium_binary() -> str | None:
    """Locate Chrome, Chromium, Brave, or Edge on Windows, macOS, or Linux."""
    if sys.platform == "win32":
        program_files = os.environ.get("ProgramFiles", r"C:\Program Files")
        program_files_x86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
        local_app = os.environ.get("LocalAppData", "")
        candidates = [
            os.path.join(program_files, r"Google\Chrome\Application\chrome.exe"),
            os.path.join(program_files_x86, r"Google\Chrome\Application\chrome.exe"),
            os.path.join(local_app, r"Google\Chrome\Application\chrome.exe"),
            os.path.join(program_files, r"BraveSoftware\Brave-Browser\Application\brave.exe"),
            os.path.join(program_files_x86, r"Microsoft\Edge\Application\msedge.exe"),
        ]
        for path in candidates:
            if path and Path(path).exists():
                return path
        return None

    if sys.platform == "darwin":
        candidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
        for path in candidates:
            if Path(path).exists():
                return path
        return None

    for name in ("google-chrome", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"):
        found = shutil.which(name)
        if found:
            return found
    return None


def wait_for_health(host: str, port: int, timeout_s: float = 10.0) -> bool:
    url = f"http://{host}:{port}/health"
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return True
        except (urllib.error.URLError, OSError):
            time.sleep(0.25)
    return False


def _terminate_process(proc: subprocess.Popen[bytes] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=4)
    except subprocess.TimeoutExpired:
        proc.kill()


def main() -> int:
    reexec_in_venv_if_available()

    parser = argparse.ArgumentParser(description="Start SkyDiveLite backend and voice agent.")
    parser.add_argument("--backend-only", action="store_true", help="Run only the FastAPI WS backend.")
    parser.add_argument("--launch-browser", action="store_true", help="Also launch a detected Chromium browser with --silent-debugger-extension-api.")
    parser.add_argument("--host", default=None, help="Override SKYDIVE_HOST (default from .env).")
    parser.add_argument("--port", type=int, default=None, help="Override SKYDIVE_PORT (default from .env).")
    args = parser.parse_args()

    sys.path.insert(0, str(ROOT_DIR))

    env_path = ROOT_DIR / ".env"
    if not env_path.exists():
        print("[ERROR] .env file not found. Run: python scripts/setup.py", file=sys.stderr)
        return 1

    from backend.config import get_settings

    settings = get_settings()
    host = args.host or settings.SKYDIVE_HOST
    port = args.port or settings.SKYDIVE_PORT

    if not args.backend_only and not settings.GEMINI_API_KEY.strip():
        print(
            "[ERROR] GEMINI_API_KEY is missing in .env.\n"
            "Get a key at https://aistudio.google.com/apikey and add it to .env,\n"
            "or run with --backend-only for local CLI/graph mode.",
            file=sys.stderr,
        )
        return 1

    if args.launch_browser:
        browser_bin = find_chromium_binary()
        if browser_bin:
            print(f"[Start] Launching browser: {browser_bin}")
            subprocess.Popen(
                [browser_bin, "--silent-debugger-extension-api"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            print("[WARN] No Chromium browser found automatically; please open Chrome manually.")

    print(f"[Start] Starting backend bridge on http://{host}:{port} ...")
    backend_proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "backend.main:app",
            "--host",
            host,
            "--port",
            str(port),
        ],
        cwd=str(ROOT_DIR),
    )

    voice_proc: subprocess.Popen[bytes] | None = None
    try:
        if not wait_for_health(host, port, timeout_s=10.0):
            print("[ERROR] Backend failed to start within 10s.", file=sys.stderr)
            return 1

        print(f"[Start] Backend ready (ws://{host}:{port}/ws)")

        if args.backend_only:
            print("[Start] Running in --backend-only mode. Press Ctrl+C to stop.")
            return backend_proc.wait()

        print("[Start] Starting voice agent (Ctrl+C to stop)...")
        voice_proc = subprocess.Popen(
            [sys.executable, "-m", "backend.voice.run_voice"],
            cwd=str(ROOT_DIR),
        )
        return voice_proc.wait()
    except KeyboardInterrupt:
        print("\n[Start] Shutting down SkyDiveLite...")
        return 0
    finally:
        _terminate_process(voice_proc)
        _terminate_process(backend_proc)


if __name__ == "__main__":
    raise SystemExit(main())
