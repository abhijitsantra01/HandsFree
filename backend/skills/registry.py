"""RAM-cached skill schema and URL-matching registry (model-agnostic)."""

from __future__ import annotations

import fnmatch
import json
import logging
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

from pydantic import BaseModel, Field

logger = logging.getLogger(__name__)

DEFAULT_BUILTIN_DIR = Path(__file__).resolve().parent / "builtin"
DEFAULT_LEARNED_PATH = Path(__file__).resolve().parent / "learned_skills.json"
DEFAULT_MAX_HINT_CHARS = 480


class SkillStep(BaseModel):
    """Single declarative tool step inside a skill recipe."""

    tool: str
    args: dict[str, Any] = Field(default_factory=dict)


class SkillEntry(BaseModel):
    """Compact, human-editable browser skill recipe."""

    id: str
    domain: str
    match_patterns: list[str]
    trigger: str
    hint: str
    steps: list[SkillStep] = Field(default_factory=list)
    source: Literal["builtin", "learned"] = "builtin"
    verified_count: int = 1


def _parse_url_parts(url: str) -> tuple[str, str, str]:
    """Return lowercase (host, path, full_url) without raising on scheme-less URLs."""
    raw = (url or "").strip().lower()
    if not raw:
        return "", "", ""
    candidate = raw if "://" in raw else f"https://{raw}"
    parsed = urlparse(candidate)
    host = (parsed.hostname or "").lower()
    path = (parsed.path or "").lower()
    return host, path, raw


def _is_universal(skill: SkillEntry) -> bool:
    """Return True if a skill applies universally across sites."""
    if skill.domain.strip().lower() == "universal":
        return True
    return any(p.strip() == "*" for p in skill.match_patterns)


def _host_matches(host: str, pattern_host: str) -> bool:
    """Match an exact host or any subdomain of pattern_host."""
    if not host or not pattern_host:
        return False
    return host == pattern_host or host.endswith(f".{pattern_host}")


def _pattern_matches(host: str, path: str, full_url: str, pattern: str) -> bool:
    """Match a single host/substring glob pattern against normalized URL parts."""
    pat = pattern.strip().lower()
    if not pat or pat == "*":
        return pat == "*"
    if not host and not full_url:
        return False

    host_and_path = f"{host}{path}"
    if any(ch in pat for ch in "*?["):
        if pat.startswith("*.") and "/" not in pat:
            return _host_matches(host, pat[2:])
        return (
            fnmatch.fnmatch(host, pat)
            or fnmatch.fnmatch(host_and_path, pat)
            or fnmatch.fnmatch(full_url, pat)
        )

    if "/" in pat:
        pat_host, pat_rest = pat.split("/", 1)
        pat_path = f"/{pat_rest}".rstrip("/")
        if not _host_matches(host, pat_host):
            return False
        if not pat_path or pat_path == "/":
            return True
        return path == pat_path or path.startswith(f"{pat_path}/")

    return _host_matches(host, pat)


def _skill_matches_url(skill: SkillEntry, url: str) -> bool:
    host, path, full_url = _parse_url_parts(url)
    return any(_pattern_matches(host, path, full_url, pat) for pat in skill.match_patterns)


class SkillRegistry:
    """Loads built-in and learned skills once into RAM for zero-disk-I/O lookups."""

    def __init__(
        self,
        builtin_dir: Path | str | None = None,
        learned_path: Path | str | None = None,
    ) -> None:
        self.builtin_dir = Path(builtin_dir) if builtin_dir is not None else DEFAULT_BUILTIN_DIR
        self.learned_path = Path(learned_path) if learned_path is not None else DEFAULT_LEARNED_PATH
        self._skills: list[SkillEntry] = []
        self._by_id: dict[str, SkillEntry] = {}
        self.reload()

    @property
    def skills(self) -> tuple[SkillEntry, ...]:
        """Return an immutable snapshot of all cached skills."""
        return tuple(self._skills)

    def get_skill(self, skill_id: str) -> SkillEntry | None:
        """Return a cached skill by exact ID in O(1) time, or None."""
        return self._by_id.get(skill_id)

    def _load_file(self, path: Path, default_source: Literal["builtin", "learned"]) -> list[SkillEntry]:
        try:
            raw_text = path.read_text(encoding="utf-8")
            payload = json.loads(raw_text)
        except Exception as exc:
            logger.warning("Failed to load skill file %s: %s", path, exc)
            return []

        raw_items = payload.get("skills", []) if isinstance(payload, dict) else payload
        if not isinstance(raw_items, list):
            logger.warning("Skill file %s must contain a JSON array or {'skills': [...]}", path)
            return []

        entries: list[SkillEntry] = []
        for item in raw_items:
            if not isinstance(item, dict):
                continue
            data = dict(item)
            data.setdefault("source", default_source)
            try:
                entries.append(SkillEntry.model_validate(data))
            except Exception as exc:
                logger.warning("Skipping invalid skill entry in %s: %s", path, exc)
        return entries

    def reload(self) -> None:
        """Reload all built-in and learned skill files into RAM."""
        by_id: dict[str, SkillEntry] = {}

        if self.builtin_dir.is_dir():
            for path in sorted(self.builtin_dir.glob("*.json")):
                for entry in self._load_file(path, default_source="builtin"):
                    by_id[entry.id] = entry

        if self.learned_path.is_file():
            for entry in self._load_file(self.learned_path, default_source="learned"):
                by_id[entry.id] = entry

        self._by_id = by_id
        self._skills = list(by_id.values())

    def get_skills_for_url(self, url: str, max_items: int = 8) -> list[SkillEntry]:
        """Return domain-matched skills first, filling remaining slots with universal skills."""
        if max_items <= 0:
            return []

        domain_matches: list[SkillEntry] = []
        universal_items: list[SkillEntry] = []

        for skill in self._skills:
            if _is_universal(skill):
                universal_items.append(skill)
            elif _skill_matches_url(skill, url):
                domain_matches.append(skill)

        ordered = domain_matches + universal_items
        return ordered[:max_items]

    def format_compact_hints(
        self,
        url: str,
        max_items: int = 8,
        max_chars: int = DEFAULT_MAX_HINT_CHARS,
    ) -> list[str]:
        """Format matched skills as compact 1-line strings within the ~120-token budget."""
        selected = self.get_skills_for_url(url, max_items=max_items)
        hints: list[str] = []
        total_chars = 0

        for skill in selected:
            line = f"[{skill.id}] {skill.trigger} -> {skill.hint}"
            if hints and total_chars + len(line) > max_chars:
                break
            hints.append(line)
            total_chars += len(line)

        return hints


_DEFAULT_REGISTRY: SkillRegistry | None = None


def get_skill_registry() -> SkillRegistry:
    """Return the process-wide RAM-cached SkillRegistry singleton."""
    global _DEFAULT_REGISTRY
    if _DEFAULT_REGISTRY is None:
        _DEFAULT_REGISTRY = SkillRegistry()
    return _DEFAULT_REGISTRY
