"""Catalog and capability resolver for tool-calling Gemini Live API models."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class ModelSpec:
    """Capability metadata for a Gemini Live model."""

    model_id: str
    supported_thinking_levels: tuple[str, ...]
    default_thinking_level: str | None
    supports_blocking: bool
    supports_non_blocking: bool
    description: str


MODEL_CATALOG: dict[str, ModelSpec] = {
    "gemini-4-live": ModelSpec(
        model_id="gemini-4-live",
        supported_thinking_levels=("minimal", "low", "medium", "high"),
        default_thinking_level="minimal",
        supports_blocking=True,
        supports_non_blocking=True,
        description="Default fast unified Live model (BLOCKING on minimal; NON_BLOCKING on low/medium/high).",
    ),
    "gemini-3.8-live-extended-thinking": ModelSpec(
        model_id="gemini-3.8-live-extended-thinking",
        supported_thinking_levels=("low", "medium", "high"),
        default_thinking_level="low",
        supports_blocking=False,
        supports_non_blocking=True,
        description="Extended reasoning Live model (NON_BLOCKING only; levels: low, medium, high).",
    ),
    "gemini-3.8-live": ModelSpec(
        model_id="gemini-3.8-live",
        supported_thinking_levels=(),
        default_thinking_level=None,
        supports_blocking=True,
        supports_non_blocking=True,
        description="Standard 3.8 Live model (no thinking_level; BLOCKING default).",
    ),
    "gemini-3.1-flash-live-preview": ModelSpec(
        model_id="gemini-3.1-flash-live-preview",
        supported_thinking_levels=(),
        default_thinking_level=None,
        supports_blocking=True,
        supports_non_blocking=False,
        description="3.1 Flash Live preview (no thinking_level; BLOCKING only).",
    ),
    "gemini-2.5-flash-native-audio-preview-12-2025": ModelSpec(
        model_id="gemini-2.5-flash-native-audio-preview-12-2025",
        supported_thinking_levels=(),
        default_thinking_level=None,
        supports_blocking=True,
        supports_non_blocking=True,
        description="2.5 Flash native audio preview (no thinking_level; BLOCKING default).",
    ),
}

MODEL_ALIASES: dict[str, str] = {
    "4-live": "gemini-4-live",
    "3.8-thinking": "gemini-3.8-live-extended-thinking",
    "3.8-live": "gemini-3.8-live",
    "3.1-live": "gemini-3.1-flash-live-preview",
    "2.5-live": "gemini-2.5-flash-native-audio-preview-12-2025",
}


def resolve_model_config(
    model_name: str,
    thinking_level: str | None = None,
    include_thoughts: bool = False,
) -> dict[str, Any]:
    """Resolve model name/alias and thinking level into capability-safe Live config."""
    raw_name = (model_name or "gemini-4-live").strip()
    lower_name = raw_name.lower()

    if "transcribe" in lower_name or "translate" in lower_name:
        raise ValueError(
            f"Model '{raw_name}' is transcription/translation-only and does not support browser tool calling."
        )

    canonical_id = MODEL_ALIASES.get(lower_name, lower_name)
    spec = MODEL_CATALOG.get(canonical_id)
    if spec is None:
        supported = ", ".join(MODEL_CATALOG.keys())
        raise ValueError(
            f"Unsupported Live model '{raw_name}'. Supported tool-calling models: {supported}"
        )

    raw_level = (thinking_level or "").strip().lower()
    resolved_level: str | None

    if not spec.supported_thinking_levels:
        if raw_level and raw_level != "minimal":
            logger.warning(
                "Model '%s' does not support thinking_level='%s'; ignoring.",
                spec.model_id,
                raw_level,
            )
        resolved_level = None
    elif spec.model_id == "gemini-3.8-live-extended-thinking":
        if not raw_level or raw_level == "minimal":
            if raw_level == "minimal":
                logger.warning(
                    "Model '%s' does not support thinking_level='minimal'; coercing to 'low'.",
                    spec.model_id,
                )
            resolved_level = "low"
        elif raw_level in spec.supported_thinking_levels:
            resolved_level = raw_level
        else:
            raise ValueError(
                f"Invalid thinking_level '{raw_level}' for {spec.model_id}. "
                f"Supported: {spec.supported_thinking_levels}"
            )
    else:
        if not raw_level:
            resolved_level = spec.default_thinking_level
        elif raw_level in spec.supported_thinking_levels:
            resolved_level = raw_level
        else:
            raise ValueError(
                f"Invalid thinking_level '{raw_level}' for {spec.model_id}. "
                f"Supported: {spec.supported_thinking_levels}"
            )

    use_non_blocking = (not spec.supports_blocking) or (
        resolved_level in ("low", "medium", "high")
    )
    tool_behavior = "NON_BLOCKING" if use_non_blocking else "BLOCKING"
    async_reasoning = tool_behavior == "NON_BLOCKING"
    allow_response_scheduling = not async_reasoning

    effective_thoughts = bool(include_thoughts) and (
        resolved_level is not None and resolved_level != "minimal"
    )

    return {
        "model_id": spec.model_id,
        "thinking_level": resolved_level,
        "include_thoughts": effective_thoughts,
        "tool_behavior": tool_behavior,
        "async_reasoning": async_reasoning,
        "allow_response_scheduling": allow_response_scheduling,
    }


def format_model_catalog() -> str:
    """Return a human-readable summary of supported tool-calling Live models."""
    alias_by_id: dict[str, list[str]] = {}
    for alias, mid in MODEL_ALIASES.items():
        alias_by_id.setdefault(mid, []).append(alias)

    lines = ["Supported tool-calling Gemini Live models:"]
    for mid, spec in MODEL_CATALOG.items():
        aliases = ", ".join(alias_by_id.get(mid, []))
        levels = ", ".join(spec.supported_thinking_levels) or "none"
        modes = "/".join(
            m
            for m, ok in (
                ("BLOCKING", spec.supports_blocking),
                ("NON_BLOCKING", spec.supports_non_blocking),
            )
            if ok
        )
        lines.append(
            f"  - {mid} (aliases: {aliases}) | thinking: [{levels}] | modes: {modes}\n"
            f"    {spec.description}"
        )
    return "\n".join(lines)
