#!/usr/bin/env python3
"""Cross-platform bootstrap script for SkyDiveLite (Windows, macOS, Linux).

Creates .venv (if missing), installs dependencies, generates .env with a
cryptographically random SKYDIVE_LOCAL_TOKEN, and optionally prompts for
the user's GEMINI_API_KEY (BYOK).
"""

from __future__ import annotations

import argparse
import getpass
import os
import secrets
import subprocess
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
VENV_DIR = ROOT_DIR / ".venv"
ENV_FILE = ROOT_DIR / ".env"
ENV_EXAMPLE = ROOT_DIR / ".env.example"


def venv_python_path(venv_dir: Path = VENV_DIR) -> Path:
    if os.name == "nt":
        return venv_dir / "Scripts" / "python.exe"
    return venv_dir / "bin" / "python"


def read_env_lines(path: Path) -> list[str]:
    return path.read_text(encoding="utf-8").splitlines()


def write_env_lines(path: Path, lines: list[str]) -> None:
    content = "\n".join(lines).rstrip("\n") + "\n"
    path.write_text(content, encoding="utf-8")


def upsert_env_key(lines: list[str], key: str, value: str) -> list[str]:
    prefix = f"{key}="
    updated = False
    out: list[str] = []
    for line in lines:
        if line.startswith(prefix):
            out.append(f"{key}={value}")
            updated = True
        else:
            out.append(line)
    if not updated:
        out.append(f"{key}={value}")
    return out


def get_env_value(lines: list[str], key: str) -> str:
    prefix = f"{key}="
    for line in lines:
        if line.startswith(prefix):
            return line[len(prefix) :].strip()
    return ""


def generate_local_token() -> str:
    """Return a 256-bit cryptographically secure hex token."""
    return secrets.token_hex(32)


def ensure_env_file(
    env_path: Path = ENV_FILE,
    example_path: Path = ENV_EXAMPLE,
    gemini_api_key: str | None = None,
    interactive: bool = True,
) -> dict[str, str]:
    """Create or update .env without ever printing secret API keys."""
    if env_path.exists():
        lines = read_env_lines(env_path)
    elif example_path.exists():
        lines = read_env_lines(example_path)
    else:
        lines = [
            "SKYDIVE_HOST=127.0.0.1",
            "SKYDIVE_PORT=8765",
            "SKYDIVE_LOCAL_TOKEN=",
            "ALLOWED_PROFILE_ID=",
            "ALLOWED_EXTENSION_ID=",
            "GEMINI_API_KEY=",
            "GEMINI_MODEL=gemini-4-live",
            "AUDIO_PREFERRED_MIC_NAME=",
        ]

    token = get_env_value(lines, "SKYDIVE_LOCAL_TOKEN")
    token_created = False
    if not token or token == "replace-with-random-hex-token":
        token = generate_local_token()
        lines = upsert_env_key(lines, "SKYDIVE_LOCAL_TOKEN", token)
        token_created = True

    existing_key = get_env_value(lines, "GEMINI_API_KEY")
    if gemini_api_key is not None:
        lines = upsert_env_key(lines, "GEMINI_API_KEY", gemini_api_key.strip())
    elif interactive and not existing_key:
        print("\nEnter your Gemini API key (BYOK). Get one at https://aistudio.google.com/apikey")
        print("(Input is hidden; press Enter to skip and add it to .env later.)")
        entered = getpass.getpass("GEMINI_API_KEY: ").strip()
        if entered:
            lines = upsert_env_key(lines, "GEMINI_API_KEY", entered)

    write_env_lines(env_path, lines)
    return {
        "token": token,
        "token_created": "true" if token_created else "false",
        "has_gemini_key": "true" if bool(get_env_value(lines, "GEMINI_API_KEY")) else "false",
    }


def check_python_version() -> None:
    if sys.version_info < (3, 11):
        print(
            f"[ERROR] Python 3.11+ is required (found {sys.version_info.major}.{sys.version_info.minor}).",
            file=sys.stderr,
        )
        sys.exit(1)


def ensure_venv() -> Path:
    py = venv_python_path(VENV_DIR)
    if not py.exists():
        print(f"[Setup] Creating virtual environment at {VENV_DIR} ...")
        subprocess.run([sys.executable, "-m", "venv", str(VENV_DIR)], check=True)
    return py


def install_requirements(venv_py: Path, core_only: bool) -> None:
    req_file = ROOT_DIR / ("requirements-core.txt" if core_only else "requirements.txt")
    print(f"[Setup] Installing dependencies from {req_file.name} ...")
    subprocess.run([str(venv_py), "-m", "pip", "install", "--upgrade", "pip"], check=True)
    subprocess.run([str(venv_py), "-m", "pip", "install", "-r", str(req_file)], check=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Bootstrap SkyDiveLite locally.")
    parser.add_argument(
        "--core-only",
        action="store_true",
        help="Install core backend dependencies only (skip voice/audio packages).",
    )
    parser.add_argument(
        "--skip-install",
        action="store_true",
        help="Skip venv creation and pip install (only configure .env).",
    )
    parser.add_argument(
        "--non-interactive",
        action="store_true",
        help="Do not prompt for GEMINI_API_KEY.",
    )
    args = parser.parse_args()

    check_python_version()

    if not args.skip_install:
        venv_py = ensure_venv()
        install_requirements(venv_py, core_only=args.core_only)

    result = ensure_env_file(interactive=not args.non_interactive)

    print("\n" + "=" * 60)
    print("SkyDiveLite setup complete!")
    print("=" * 60)
    print(f"  .env file:      {ENV_FILE}")
    print(f"  GEMINI_API_KEY: {'configured' if result['has_gemini_key'] == 'true' else 'missing (add it to .env)'}")
    print(f"  Local Token:    {result['token']}")
    print("\nNext steps:")
    print("  1. Open Chrome -> chrome://extensions -> Enable 'Developer mode'")
    print(f"  2. Click 'Load unpacked' and select: {ROOT_DIR / 'chrome_extension'}")
    print("  3. Click the SkyDiveLite icon -> Backend Config -> paste the Local Token above")
    print("  4. Start SkyDiveLite:")
    print("       python scripts/start.py")
    print("     (start.py automatically re-execs using .venv!)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
