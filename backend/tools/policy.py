"""Four-tier permission policy gate and 15-second single-use confirmation store."""

from __future__ import annotations

import re
import time
from dataclasses import dataclass
from enum import IntEnum
from typing import Any, Callable
from urllib.parse import urlparse
from uuid import uuid4

CONFIRMATION_TTL_SECONDS = 15.0
ALLOWED_URL_SCHEMES = {"http", "https"}
TIER_3_KEYWORD_RE = re.compile(
    r"\b(submit|send|delete|remove|pay|checkout|buy|transfer|confirm|post)\b",
    re.IGNORECASE,
)


class PermissionTier(IntEnum):
    """Execution risk tiers defined in docs/05_SECURITY_AND_PERMISSIONS.md."""

    TIER_0_READ = 0
    TIER_1_SAFE_NAV = 1
    TIER_2_DOM_MUTATE = 2
    TIER_3_HIGH_RISK = 3


@dataclass(slots=True)
class PendingConfirmation:
    """Single-use confirmation token for Tier-3 actions."""

    confirmation_id: str
    action: str
    target_key: str
    prompt: str
    expires_at: float


@dataclass(slots=True)
class PolicyDecision:
    """Result of evaluating an action against the permission policy."""

    allowed: bool
    tier: PermissionTier
    status: str = "allowed"
    confirmation_id: str | None = None
    prompt: str | None = None
    error_code: str | None = None
    error_message: str | None = None


def validate_navigation_url(url: str) -> tuple[bool, str | None]:
    """Allow only http:// and https:// URLs with a valid host."""
    if not isinstance(url, str) or not url.strip():
        return False, "URL must be a non-empty string."

    parsed = urlparse(url.strip())
    scheme = parsed.scheme.lower()
    if scheme not in ALLOWED_URL_SCHEMES:
        return (
            False,
            f"Blocked URL scheme '{scheme or 'unknown'}://'. Only http:// and https:// are allowed.",
        )
    if not parsed.netloc:
        return False, "URL must include a valid host."
    return True, None


class PolicyEngine:
    """Enforces 4-tier permissions, URL allowlists, and Tier-3 confirmations."""

    def __init__(
        self,
        ttl_seconds: float = CONFIRMATION_TTL_SECONDS,
        time_fn: Callable[[], float] | None = None,
    ) -> None:
        self.ttl_seconds = ttl_seconds
        self._time_fn = time_fn or time.monotonic
        self._pending: dict[str, PendingConfirmation] = {}

    def _purge_expired(self) -> None:
        now = self._time_fn()
        expired = [cid for cid, item in self._pending.items() if now > item.expires_at]
        for cid in expired:
            self._pending.pop(cid, None)

    def classify_action(
        self,
        action: str,
        *,
        element_name: str = "",
        sensitive: bool = False,
        tab_count: int = 1,
        range_a1: str = "",
        delete_mode: str = "clear",
    ) -> PermissionTier:
        """Determine the PermissionTier for an action and its target metadata."""
        if action in {
            "get_tab_count",
            "get_all_tabs",
            "get_active_tab",
            "get_page_summary",
            "read_page_content",
            "find_elements",
            "list_page_items",
            "refresh_page_state",
            "inspect_ax_tree",
            "capture_viewport",
        }:
            return PermissionTier.TIER_0_READ

        if action in {"switch_tab", "create_new_tab", "navigate_to_url", "scroll_page"}:
            return PermissionTier.TIER_1_SAFE_NAV

        if action in {
            "control_media",
            "press_key",
            "navigate_history",
            "act_on_ax_node",
            "click_at",
            "hover_at",
            "type_focused",
        }:
            return PermissionTier.TIER_2_DOM_MUTATE

        if action == "close_tab":
            return (
                PermissionTier.TIER_3_HIGH_RISK
                if tab_count > 1
                else PermissionTier.TIER_2_DOM_MUTATE
            )

        if action == "type_text":
            return (
                PermissionTier.TIER_3_HIGH_RISK
                if sensitive
                else PermissionTier.TIER_2_DOM_MUTATE
            )

        if action == "click_element":
            if sensitive or (element_name and TIER_3_KEYWORD_RE.search(element_name)):
                return PermissionTier.TIER_3_HIGH_RISK
            return PermissionTier.TIER_2_DOM_MUTATE

        if action == "run_skill":
            return (
                PermissionTier.TIER_3_HIGH_RISK
                if sensitive
                else PermissionTier.TIER_2_DOM_MUTATE
            )

        return PermissionTier.TIER_3_HIGH_RISK

    def authorize(
        self,
        action: str,
        *,
        url: str | None = None,
        element_name: str = "",
        sensitive: bool = False,
        tab_count: int = 1,
        range_a1: str = "",
        delete_mode: str = "clear",
        target_key: str = "",
        confirmation_id: str | None = None,
    ) -> PolicyDecision:
        """Evaluate URL safety, tier classification, and Tier-3 confirmation."""
        if url is not None:
            ok, reason = validate_navigation_url(url)
            if not ok:
                return PolicyDecision(
                    allowed=False,
                    tier=PermissionTier.TIER_1_SAFE_NAV,
                    status="denied",
                    error_code="ERR_PERMISSION_DENIED",
                    error_message=reason,
                )

        tier = self.classify_action(
            action,
            element_name=element_name,
            sensitive=sensitive,
            tab_count=tab_count,
            range_a1=range_a1,
            delete_mode=delete_mode,
        )

        if tier < PermissionTier.TIER_3_HIGH_RISK:
            return PolicyDecision(allowed=True, tier=tier, status="allowed")

        self._purge_expired()
        now = self._time_fn()

        if confirmation_id is not None:
            pending = self._pending.pop(confirmation_id, None)
            if pending is None:
                return PolicyDecision(
                    allowed=False,
                    tier=tier,
                    status="denied",
                    error_code="ERR_PERMISSION_DENIED",
                    error_message="Confirmation token is invalid, expired, or already used.",
                )
            if now > pending.expires_at:
                return PolicyDecision(
                    allowed=False,
                    tier=tier,
                    status="denied",
                    error_code="ERR_PERMISSION_DENIED",
                    error_message="Confirmation token has expired.",
                )
            if pending.action != action or pending.target_key != target_key:
                return PolicyDecision(
                    allowed=False,
                    tier=tier,
                    status="denied",
                    error_code="ERR_PERMISSION_DENIED",
                    error_message="Confirmation token does not match the requested action.",
                )
            return PolicyDecision(allowed=True, tier=tier, status="confirmed")

        new_id = f"conf_{uuid4().hex[:10]}"
        prompt = self._build_prompt(action, element_name=element_name, sensitive=sensitive, tab_count=tab_count)
        self._pending[new_id] = PendingConfirmation(
            confirmation_id=new_id,
            action=action,
            target_key=target_key,
            prompt=prompt,
            expires_at=now + self.ttl_seconds,
        )
        return PolicyDecision(
            allowed=False,
            tier=tier,
            status="confirmation_required",
            confirmation_id=new_id,
            prompt=prompt,
        )

    @staticmethod
    def _build_prompt(
        action: str,
        *,
        element_name: str,
        sensitive: bool,
        tab_count: int,
    ) -> str:
        if action == "close_tab":
            return f"Confirm closing {tab_count} tabs? Say 'Yes, confirm' within 15 seconds."
        if action == "type_text" and sensitive:
            label = element_name or "sensitive field"
            return f"Confirm typing into sensitive field '{label}'? Say 'Yes, confirm' within 15 seconds."
        label = element_name or action
        return f"Confirm high-risk action '{label}'? Say 'Yes, confirm' within 15 seconds."

    def to_tool_dict(self, decision: PolicyDecision) -> dict[str, Any]:
        """Convert a blocked/pending PolicyDecision into a compact tool response."""
        if decision.status == "confirmation_required":
            return {
                "success": False,
                "status": "confirmation_required",
                "confirmation_id": decision.confirmation_id,
                "prompt": decision.prompt,
            }
        return {
            "success": False,
            "error_code": decision.error_code or "ERR_PERMISSION_DENIED",
            "error_message": decision.error_message or "Permission denied.",
        }


_DEFAULT_POLICY = PolicyEngine()


def get_tool_tier(
    tool: str,
    args: dict[str, Any] | None = None,
    policy: PolicyEngine | None = None,
) -> PermissionTier:
    """Return the effective PermissionTier for a backend tool call and its args."""
    engine = policy or _DEFAULT_POLICY
    step_args = args or {}
    element_name = str(
        step_args.get("expected_name") or step_args.get("element_name") or ""
    )
    sensitive = bool(step_args.get("sensitive", False))
    raw_tab_count = step_args.get("tab_count", 1)
    tab_count = raw_tab_count if isinstance(raw_tab_count, int) else 1
    return engine.classify_action(
        tool,
        element_name=element_name,
        sensitive=sensitive,
        tab_count=tab_count,
    )
