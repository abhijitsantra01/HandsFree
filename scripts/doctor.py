#!/usr/bin/env python3
"""Cross-platform diagnostic checker for SkyDiveLite.

Automatically re-executes inside .venv when available and checks Python version,
.env configuration (without printing secret keys), dependencies, port availability,
and audio devices.
"""

from __future__ import annotations

import importlib
import os
import socket
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
VENV_DIR = ROOT_DIR / ".venv"


def _venv_python() -> Path:
    if os.name == "nt":
        return VENV_DIR / "Scripts" / "python.exe"
    return VENV_DIR / "bin" / "python"


def _in_venv() -> bool:
    return sys.prefix != sys.base_prefix or os.environ.get("SKYDIVE_VENV_REEXEC") == "1"


def reexec_in_venv_if_available() -> None:
    if _in_venv():
        return
    venv_py = _venv_python()
    if venv_py.exists():
        env = os.environ.copy()
        env["SKYDIVE_VENV_REEXEC"] = "1"
        result = subprocess.run([str(venv_py), *sys.argv], env=env)
        raise SystemExit(result.returncode)


def check_port_available(host: str, port: int) -> bool:
    """Return True if host:port is free to bind (False if already in use)."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex((host, port)) != 0


def check_module(module_name: str) -> bool:
    try:
        importlib.import_module(module_name)
        return True
    except Exception:
        return False


def run_diagnostics(root_dir: Path = ROOT_DIR) -> list[dict[str, Any]]:
    checks: list[dict[str, Any]] = []

    py_ok = sys.version_info >= (3, 11)
    checks.append(
        {
            "name": "Python version",
            "ok": py_ok,
            "detail": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro} ({sys.executable})",
        }
    )

    env_path = root_dir / ".env"
    checks.append(
        {
            "name": ".env file",
            "ok": env_path.exists(),
            "detail": "present" if env_path.exists() else "missing — run: python scripts/setup.py",
        }
    )

    host = "127.0.0.1"
    port = 8765
    if env_path.exists():
        sys.path.insert(0, str(root_dir))
        try:
            from backend.config import get_settings

            cfg = get_settings()
            host = cfg.SKYDIVE_HOST
            port = cfg.SKYDIVE_PORT
            token_ok = bool(
                cfg.SKYDIVE_LOCAL_TOKEN
                and cfg.SKYDIVE_LOCAL_TOKEN != "replace-with-random-hex-token"
            )
            checks.append(
                {
                    "name": "SKYDIVE_LOCAL_TOKEN",
                    "ok": token_ok,
                    "detail": (
                        "configured"
                        if token_ok
                        else "missing or placeholder — run: python scripts/setup.py"
                    ),
                }
            )
            checks.append(
                {
                    "name": "GEMINI_API_KEY (BYOK)",
                    "ok": bool(cfg.GEMINI_API_KEY.strip()),
                    "detail": "configured" if cfg.GEMINI_API_KEY.strip() else "missing (required for voice)",
                }
            )
            checks.append(
                {
                    "name": "ALLOWED_PROFILE_ID",
                    "ok": True,
                    "detail": cfg.ALLOWED_PROFILE_ID or "(any profile allowed)",
                }
            )
        except Exception as exc:
            checks.append({"name": "Config load", "ok": False, "detail": str(exc)})

    for mod, label in [
        ("fastapi", "fastapi (core)"),
        ("uvicorn", "uvicorn (core)"),
        ("pydantic", "pydantic (core)"),
        ("google.genai", "google-genai (voice)"),
        ("sounddevice", "sounddevice (voice)"),
        ("numpy", "numpy (voice)"),
        ("onnxruntime", "onnxruntime (VAD)"),
    ]:
        ok = check_module(mod)
        checks.append(
            {
                "name": f"Module {label}",
                "ok": ok,
                "detail": "installed" if ok else "missing",
            }
        )

    port_free = check_port_available(host, port)
    checks.append(
        {
            "name": f"Port {host}:{port}",
            "ok": port_free,
            "detail": "available" if port_free else "in use (backend may already be running)",
        }
    )

    if check_module("sounddevice"):
        try:
            import sounddevice as sd

            devices = sd.query_devices()
            inputs = [d for d in devices if int(d.get("max_input_channels", 0)) > 0]
            outputs = [d for d in devices if int(d.get("max_output_channels", 0)) > 0]
            checks.append(
                {
                    "name": "Audio devices",
                    "ok": len(inputs) > 0 and len(outputs) > 0,
                    "detail": f"{len(inputs)} input(s), {len(outputs)} output(s)",
                }
            )
        except Exception as exc:
            checks.append({"name": "Audio devices", "ok": False, "detail": str(exc)})

    return checks


def main() -> int:
    reexec_in_venv_if_available()
    checks = run_diagnostics()
    print("SkyDiveLite Doctor Report")
    print("=" * 40)
    failed = 0
    for item in checks:
        status = "PASS" if item["ok"] else "WARN"
        if not item["ok"]:
            failed += 1
        print(f"[{status}] {item['name']}: {item['detail']}")
    print("=" * 40)
    print(f"Summary: {len(checks) - failed}/{len(checks)} checks passed.")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
