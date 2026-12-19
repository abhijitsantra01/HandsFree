"""Model-agnostic Skill Engine package."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from backend.skills.registry import (
    SkillEntry,
    SkillRegistry,
    SkillStep,
    get_skill_registry,
)

if TYPE_CHECKING:
    from backend.skills.runner import (
        DISALLOWED_MACRO_TOOLS,
        MAX_MACRO_STEPS,
        execute_skill,
    )

__all__ = [
    "DISALLOWED_MACRO_TOOLS",
    "MAX_MACRO_STEPS",
    "SkillEntry",
    "SkillRegistry",
    "SkillStep",
    "execute_skill",
    "get_skill_registry",
]


def __getattr__(name: str) -> Any:
    if name in {"DISALLOWED_MACRO_TOOLS", "MAX_MACRO_STEPS", "execute_skill"}:
        from backend.skills import runner

        return getattr(runner, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
