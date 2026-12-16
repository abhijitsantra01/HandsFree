"""Lightweight structured JSONL telemetry logger for voice & tool latencies."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any


DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024


class MetricsLogger:
    """Appends structured JSON lines to logs/metrics.jsonl with size-based rotation."""

    def __init__(
        self,
        log_path: Path | str = Path("logs") / "metrics.jsonl",
        max_bytes: int = DEFAULT_MAX_LOG_BYTES,
    ) -> None:
        self.log_path = Path(log_path)
        self.max_bytes = max(1, int(max_bytes))
        self.log_path.parent.mkdir(parents=True, exist_ok=True)

    def _rotate_if_needed(self) -> None:
        if self.log_path.exists() and self.log_path.stat().st_size >= self.max_bytes:
            backup_path = self.log_path.with_name(f"{self.log_path.name}.1")
            self.log_path.replace(backup_path)

    def record(self, event: str, **fields: Any) -> dict[str, Any]:
        entry: dict[str, Any] = {
            "ts_ms": int(time.time() * 1000),
            "event": event,
            **fields,
        }
        self._rotate_if_needed()
        with self.log_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
        return entry

    def record_state_transition(
        self,
        from_state: str,
        to_state: str,
        reason: str = "",
    ) -> dict[str, Any]:
        return self.record(
            "state_transition",
            from_state=from_state,
            to_state=to_state,
            reason=reason,
        )

    def record_tool_exec(self, tool: str, tool_exec_ms: float, success: bool) -> dict[str, Any]:
        return self.record(
            "tool_exec",
            tool=tool,
            tool_exec_ms=round(tool_exec_ms, 2),
            success=success,
        )

    def record_ttfa(self, voice_ttfa_ms: float) -> dict[str, Any]:
        return self.record("voice_ttfa", voice_ttfa_ms=round(voice_ttfa_ms, 2))

    def record_standby_resume(self, standby_resume_ms: float, ws_reconnects: int) -> dict[str, Any]:
        return self.record(
            "standby_resume",
            standby_resume_ms=round(standby_resume_ms, 2),
            ws_reconnects=ws_reconnects,
        )
