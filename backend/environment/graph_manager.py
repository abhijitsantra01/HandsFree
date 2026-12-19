"""In-memory Environment Graph manager with O(1) reads and nav_gen validation."""

from __future__ import annotations

import logging
import re
from typing import Any
from urllib.parse import urlparse

from backend.environment.models import (
    BrowserSnapshotPayload,
    EnvironmentGraph,
    MAX_HEADINGS,
    PageDiffPayload,
    PageSnapshotPayload,
    PageState,
    TabNode,
    WindowNode,
)
from backend.skills.registry import SkillRegistry, get_skill_registry

logger = logging.getLogger(__name__)

MAX_TABS_SUMMARY = 50
MAX_SUMMARY_HEADINGS = 10
MAX_SUMMARY_ACTIONS = 20
MAX_FIND_MATCHES = 5
WINDOW_ID_NONE = -1
TEXT_INPUT_ROLES = {"textbox", "searchbox", "combobox", "input"}


def _extract_domain(url: str) -> str:
    """Return domain/origin without query strings or URL hashes."""
    if not url:
        return ""
    parsed = urlparse(url)
    if parsed.scheme in {"http", "https"} and parsed.netloc:
        return parsed.netloc
    if parsed.scheme:
        return f"{parsed.scheme}://{parsed.netloc or parsed.path.split('/')[0]}"
    return url.split("?", 1)[0].split("#", 1)[0]


class GraphManager:
    """Maintains the live EnvironmentGraph and serves token-compressed reads."""

    def __init__(
        self,
        profile_id: str = "unknown",
        skill_registry: SkillRegistry | None = None,
    ) -> None:
        self.graph = EnvironmentGraph(profile_id=profile_id)
        self.skill_registry = skill_registry or get_skill_registry()

    def apply_browser_snapshot(self, snapshot: BrowserSnapshotPayload) -> None:
        """Replace window/tab state from a full Chrome snapshot and prune stale pages."""
        if snapshot.profile_id:
            self.graph.profile_id = snapshot.profile_id

        self.graph.windows = snapshot.windows
        self.graph.active_window_id = snapshot.active_window_id
        self.graph.active_tab_id = snapshot.active_tab_id

        live_tab_ids = {
            tab_id
            for win in self.graph.windows.values()
            for tab_id in win.tabs
        }
        stale_page_ids = [tid for tid in self.graph.pages if tid not in live_tab_ids]
        for tid in stale_page_ids:
            self.graph.pages.pop(tid, None)

    def upsert_tab(self, tab: TabNode) -> None:
        """Insert or update a TabNode within its WindowNode."""
        win = self.graph.windows.get(tab.window_id)
        if win is None:
            win = WindowNode(window_id=tab.window_id, focused=False, tabs={})
            self.graph.windows[tab.window_id] = win

        if tab.active:
            for existing in win.tabs.values():
                existing.active = False
            if self.graph.active_window_id == tab.window_id:
                self.graph.active_tab_id = tab.tab_id

        win.tabs[tab.tab_id] = tab

    def remove_tab(self, tab_id: int, window_id: int | None = None) -> bool:
        """Remove a tab and cascade cleanup to its cached PageState."""
        removed = False
        target_windows = (
            [self.graph.windows[window_id]]
            if window_id is not None and window_id in self.graph.windows
            else list(self.graph.windows.values())
        )

        for win in target_windows:
            if tab_id in win.tabs:
                win.tabs.pop(tab_id)
                removed = True

        # Always cascade cleanup to pages
        self.graph.pages.pop(tab_id, None)

        if self.graph.active_tab_id == tab_id:
            self._recompute_active_tab()

        return removed

    def set_active_tab(self, tab_id: int, window_id: int) -> bool:
        """Mark a tab as active within its window and update active_tab_id if focused."""
        win = self.graph.windows.get(window_id)
        if win is None:
            return False

        found = tab_id in win.tabs
        for tid, tab in win.tabs.items():
            tab.active = tid == tab_id

        if self.graph.active_window_id is None or self.graph.active_window_id == window_id:
            self.graph.active_window_id = window_id
            self.graph.active_tab_id = tab_id

        return found

    def set_focused_window(self, window_id: int) -> bool:
        """Update focused window; ignores Chrome's WINDOW_ID_NONE (-1)."""
        if window_id == WINDOW_ID_NONE or window_id not in self.graph.windows:
            return False

        for wid, win in self.graph.windows.items():
            win.focused = wid == window_id

        self.graph.active_window_id = window_id
        self._recompute_active_tab()
        return True

    def remove_window(self, window_id: int) -> bool:
        """Remove a window and cascade cleanup to all its tabs' PageStates."""
        win = self.graph.windows.pop(window_id, None)
        if win is None:
            return False

        for tab_id in win.tabs:
            self.graph.pages.pop(tab_id, None)

        if self.graph.active_window_id == window_id:
            focused = next((w for w in self.graph.windows.values() if w.focused), None)
            fallback = focused or next(iter(self.graph.windows.values()), None)
            self.graph.active_window_id = fallback.window_id if fallback else None
            self._recompute_active_tab()

        return True

    def _recompute_active_tab(self) -> None:
        if self.graph.active_window_id is not None:
            active_win = self.graph.windows.get(self.graph.active_window_id)
            if active_win:
                active_tab = next((t for t in active_win.tabs.values() if t.active), None)
                self.graph.active_tab_id = active_tab.tab_id if active_tab else None
                return
        self.graph.active_tab_id = None

    def apply_page_snapshot(self, tab_id: int, snapshot: PageSnapshotPayload) -> bool:
        """Store a full PageState snapshot, accepting doc_id resets and rejecting stale nav_gen."""
        existing = self.graph.pages.get(tab_id)
        if existing is not None:
            same_doc = (
                not snapshot.doc_id
                or not existing.doc_id
                or snapshot.doc_id == existing.doc_id
            )
            if same_doc and snapshot.nav_gen < existing.nav_gen:
                logger.warning(
                    "Rejected stale page_snapshot for tab=%s (incoming nav_gen=%s < current=%s)",
                    tab_id,
                    snapshot.nav_gen,
                    existing.nav_gen,
                )
                return False

        elements = {}
        for uid, node in snapshot.elements.items():
            elements[uid] = node.model_copy(update={"tab_id": tab_id})

        self.graph.pages[tab_id] = PageState(
            tab_id=tab_id,
            url=snapshot.url,
            title=snapshot.title,
            doc_id=snapshot.doc_id,
            nav_gen=snapshot.nav_gen,
            headings=snapshot.headings[:MAX_HEADINGS],
            focused_element=snapshot.focused_element,
            canvas_heavy=snapshot.canvas_heavy,
            text_excerpt=snapshot.text_excerpt[:4000],
            tables=snapshot.tables[:3],
            elements=elements,
            last_updated_ms=snapshot.last_updated_ms,
        )
        return True

    def apply_page_diff(self, tab_id: int, diff: PageDiffPayload) -> bool:
        """Apply an incremental DOM diff, validating doc_id and nav_gen."""
        existing = self.graph.pages.get(tab_id)
        if existing is None:
            logger.warning("Rejected page_diff for tab=%s: no baseline PageState", tab_id)
            return False

        if diff.doc_id and existing.doc_id and diff.doc_id != existing.doc_id:
            logger.warning(
                "Rejected page_diff for tab=%s (diff doc_id=%s != current=%s)",
                tab_id,
                diff.doc_id,
                existing.doc_id,
            )
            return False

        if diff.nav_gen != existing.nav_gen:
            logger.warning(
                "Rejected page_diff for tab=%s (diff nav_gen=%s != current=%s)",
                tab_id,
                diff.nav_gen,
                existing.nav_gen,
            )
            return False

        for uid in diff.removed:
            existing.elements.pop(uid, None)

        for node in diff.added:
            existing.elements[node.uid] = node.model_copy(update={"tab_id": tab_id})

        for node in diff.updated:
            existing.elements[node.uid] = node.model_copy(update={"tab_id": tab_id})

        existing.url = diff.url
        existing.title = diff.title
        existing.last_updated_ms = diff.last_updated_ms
        if diff.headings is not None:
            existing.headings = diff.headings[:MAX_HEADINGS]

        return True

    def validate_element(
        self,
        tab_id: int,
        uid: str,
        expected_nav_gen: int | None = None,
    ) -> tuple[bool, str | None]:
        """Verify element existence and nav_gen freshness before execution."""
        page = self.graph.pages.get(tab_id)
        if page is None:
            return False, "ERR_TAB_NOT_FOUND"

        if expected_nav_gen is not None and page.nav_gen != expected_nav_gen:
            return False, "ERR_STALE_ELEMENT"

        element = page.elements.get(uid)
        if element is None or element.nav_gen != page.nav_gen:
            return False, "ERR_STALE_ELEMENT"

        return True, None

    # ------------------------------------------------------------------
    # Token-Compressed Read Helpers (docs/03_PROTOCOL_AND_SCHEMAS.md)
    # ------------------------------------------------------------------

    def get_tab_count(self) -> dict[str, int]:
        """Return total tab and window counts."""
        total = sum(len(win.tabs) for win in self.graph.windows.values())
        return {"count": total, "windows": len(self.graph.windows)}

    def get_all_tabs(self) -> list[dict[str, Any]]:
        """Return compact tab list (query strings/hashes stripped, max 50 tabs)."""
        result: list[dict[str, Any]] = []
        for win in self.graph.windows.values():
            for tab in sorted(win.tabs.values(), key=lambda t: t.index):
                result.append(
                    {
                        "tab_id": tab.tab_id,
                        "window_id": tab.window_id,
                        "title": tab.title,
                        "domain": _extract_domain(tab.url),
                        "active": tab.active,
                    }
                )
                if len(result) >= MAX_TABS_SUMMARY:
                    return result
        return result

    def get_active_tab(self) -> dict[str, Any] | None:
        """Return compact info for the currently active tab, or None."""
        if self.graph.active_window_id is None or self.graph.active_tab_id is None:
            return None
        win = self.graph.windows.get(self.graph.active_window_id)
        if win is None:
            return None
        tab = win.tabs.get(self.graph.active_tab_id)
        if tab is None:
            return None
        return {
            "tab_id": tab.tab_id,
            "window_id": tab.window_id,
            "title": tab.title,
            "domain": _extract_domain(tab.url),
            "active": tab.active,
            "status": tab.status,
            "restricted": tab.restricted,
        }

    def get_page_summary(self, tab_id: int | None = None) -> dict[str, Any] | None:
        """Return pruned semantic summary of a tab's PageState."""
        target_tab_id = tab_id if tab_id is not None else self.graph.active_tab_id
        if target_tab_id is None:
            return None
        page = self.graph.pages.get(target_tab_id)
        if page is None:
            return None

        top_actions = [
            {
                "uid": el.uid,
                "role": el.role,
                "name": el.name,
                "sensitive": el.sensitive,
            }
            for el in page.elements.values()
            if el.visible and el.enabled
        ][:MAX_SUMMARY_ACTIONS]

        content_items = self.list_page_items(kind="all", limit=MAX_SUMMARY_ACTIONS, tab_id=target_tab_id)

        search_and_inputs = [
            {
                "uid": el.uid,
                "role": el.role,
                "name": el.name,
                "placeholder": el.placeholder,
                "input_type": el.input_type,
                "in_main": el.in_main,
            }
            for el in page.elements.values()
            if el.visible
            and el.enabled
            and (
                el.role.lower() in TEXT_INPUT_ROLES
                or el.input_type == "search"
                or el.tag in {"input", "textarea"}
                or "search" in el.name.lower()
            )
        ][:8]

        tab_url = page.url
        if not tab_url:
            for win in self.graph.windows.values():
                if target_tab_id in win.tabs:
                    tab_url = win.tabs[target_tab_id].url
                    break

        return {
            "tab_id": page.tab_id,
            "url": page.url,
            "title": page.title,
            "domain": _extract_domain(page.url),
            "nav_gen": page.nav_gen,
            "canvas_heavy": page.canvas_heavy,
            "focused_element": page.focused_element.model_dump() if page.focused_element else None,
            "headings": page.headings[:MAX_SUMMARY_HEADINGS],
            "search_and_inputs": search_and_inputs,
            "top_actions": top_actions,
            "content_items": content_items,
            "tables_count": len(page.tables),
            "text_excerpt": page.text_excerpt[:400],
            "site_skills": self.skill_registry.format_compact_hints(tab_url),
        }

    def read_page_content(
        self,
        max_chars: int = 4000,
        include_tables: bool = True,
        tab_id: int | None = None,
    ) -> dict[str, Any] | None:
        """Return full visible main-content text excerpt and HTML table summaries."""
        target_tab_id = tab_id if tab_id is not None else self.graph.active_tab_id
        if target_tab_id is None:
            return None
        page = self.graph.pages.get(target_tab_id)
        if page is None:
            return None

        capped = max(100, min(max_chars, 8000))
        result: dict[str, Any] = {
            "tab_id": page.tab_id,
            "url": page.url,
            "title": page.title,
            "text_excerpt": page.text_excerpt[:capped],
        }
        if include_tables:
            result["tables"] = [t.model_dump() for t in page.tables]
        return result

    def list_page_items(
        self,
        kind: str = "all",
        limit: int = MAX_SUMMARY_ACTIONS,
        tab_id: int | None = None,
    ) -> list[dict[str, Any]]:
        """Return 1-based ordered content items from main content (excluding header/nav chrome)."""
        target_tab_id = tab_id if tab_id is not None else self.graph.active_tab_id
        if target_tab_id is None:
            return []
        page = self.graph.pages.get(target_tab_id)
        if page is None:
            return []

        kind_norm = (kind or "all").strip().lower()
        capped_limit = max(1, min(limit, 50))
        items: list[dict[str, Any]] = []

        for el in page.elements.values():
            if not (el.visible and el.enabled):
                continue

            if kind_norm == "inputs":
                if el.role.lower() not in TEXT_INPUT_ROLES and el.tag not in {"input", "textarea"}:
                    continue
            else:
                if not el.in_main:
                    continue
                if not el.name:
                    continue
                if kind_norm == "links" and el.role.lower() != "link" and el.tag != "a":
                    continue
                if kind_norm == "videos":
                    href_val = (el.href or "").lower()
                    is_video_link = "/watch" in href_val or "/shorts" in href_val
                    if not is_video_link and el.role.lower() != "link":
                        continue

            items.append(
                {
                    "index": len(items) + 1,
                    "uid": el.uid,
                    "title": el.name or el.placeholder or "",
                    "role": el.role,
                    "href": el.href,
                }
            )
            if len(items) >= capped_limit:
                break

        return items

    def find_elements(
        self,
        query: str,
        role: str | None = None,
        tab_id: int | None = None,
    ) -> list[dict[str, Any]]:
        """Search interactive elements in a tab, returning top 5 ranked matches."""
        target_tab_id = tab_id if tab_id is not None else self.graph.active_tab_id
        if target_tab_id is None:
            return []
        page = self.graph.pages.get(target_tab_id)
        if page is None:
            return []

        needle = query.strip().lower()
        tokens = [t for t in re.split(r"[\s,._\-:/]+", needle) if len(t) >= 2] if needle else []
        role_filter = role.strip().lower() if role else None
        is_search_intent = any(
            kw in needle for kw in ("search box", "search bar", "search input", "search")
        )
        is_input_intent = is_search_intent or any(
            kw in needle for kw in ("input", "textbox", "text box", "type here")
        )

        def _search(active_role_filter: str | None) -> list[dict[str, Any]]:
            scored: list[tuple[int, dict[str, Any]]] = []
            for el in page.elements.values():
                el_role = el.role.lower()
                if active_role_filter:
                    if active_role_filter in TEXT_INPUT_ROLES:
                        if el_role not in TEXT_INPUT_ROLES:
                            continue
                    elif el_role != active_role_filter:
                        continue

                name_lower = el.name.lower()
                placeholder_lower = (el.placeholder or "").lower()
                href_lower = (el.href or "").lower()
                type_lower = (el.input_type or "").lower()
                haystack = (
                    f"{name_lower} {placeholder_lower} {href_lower} "
                    f"{el.tag.lower()} {el_role} {type_lower}"
                )

                if not needle:
                    score = 1
                elif name_lower == needle:
                    score = 100
                elif name_lower.startswith(needle):
                    score = 80
                elif needle in name_lower:
                    score = 60
                elif needle in placeholder_lower:
                    score = 45
                elif tokens and any(tok in haystack for tok in tokens):
                    matched = sum(1 for tok in tokens if tok in haystack)
                    score = int((matched / len(tokens)) * 50)
                elif is_search_intent and (
                    type_lower == "search"
                    or el_role == "searchbox"
                    or (el_role in TEXT_INPUT_ROLES and "search" in haystack)
                ):
                    score = 52
                elif is_input_intent and (
                    el_role in TEXT_INPUT_ROLES or el.tag in {"input", "textarea"}
                ):
                    score = 42
                else:
                    continue

                if el.visible and el.enabled:
                    score += 10
                if el.in_main:
                    score += 5

                scored.append(
                    (
                        score,
                        {
                            "uid": el.uid,
                            "role": el.role,
                            "name": el.name,
                            "enabled": el.enabled,
                            "sensitive": el.sensitive,
                        },
                    )
                )

            scored.sort(key=lambda item: item[0], reverse=True)
            return [item[1] for item in scored[:MAX_FIND_MATCHES]]

        matches = _search(role_filter)
        if not matches and role_filter and needle:
            matches = _search(None)
        return matches
