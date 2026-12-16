"""Unit tests for Phase 5 PolicyEngine (4-tier permissions, URL checks, 15s TTL confirmations)."""

from __future__ import annotations

import pytest

from backend.tools.policy import (
    PermissionTier,
    PolicyEngine,
    validate_navigation_url,
)


class FakeClock:
    def __init__(self, initial: float = 100.0) -> None:
        self.now = initial

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


@pytest.mark.parametrize(
    "url,expected",
    [
        ("https://www.google.com", True),
        ("http://localhost:8000/sample_page.html", True),
        ("http://127.0.0.1:8765/debug/graph", True),
        ("file:///C:/Windows/System32/drivers/etc/hosts", False),
        ("javascript:alert(1)", False),
        ("data:text/html,<script>alert(1)</script>", False),
        ("chrome://settings", False),
        ("chrome-extension://abcdef/popup.html", False),
        ("", False),
    ],
)
def test_validate_navigation_url(url: str, expected: bool) -> None:
    ok, _ = validate_navigation_url(url)
    assert ok is expected


def test_tier_classification() -> None:
    policy = PolicyEngine()

    assert policy.classify_action("get_tab_count") == PermissionTier.TIER_0_READ
    assert policy.classify_action("find_elements") == PermissionTier.TIER_0_READ
    assert policy.classify_action("list_page_items") == PermissionTier.TIER_0_READ
    assert policy.classify_action("refresh_page_state") == PermissionTier.TIER_0_READ

    assert policy.classify_action("switch_tab") == PermissionTier.TIER_1_SAFE_NAV
    assert policy.classify_action("navigate_to_url") == PermissionTier.TIER_1_SAFE_NAV
    assert policy.classify_action("scroll_page") == PermissionTier.TIER_1_SAFE_NAV

    assert policy.classify_action("control_media") == PermissionTier.TIER_2_DOM_MUTATE
    assert policy.classify_action("press_key") == PermissionTier.TIER_2_DOM_MUTATE
    assert policy.classify_action("navigate_history") == PermissionTier.TIER_2_DOM_MUTATE

    assert (
        policy.classify_action("click_element", element_name="Next Page")
        == PermissionTier.TIER_2_DOM_MUTATE
    )
    assert (
        policy.classify_action("type_text", element_name="Search", sensitive=False)
        == PermissionTier.TIER_2_DOM_MUTATE
    )
    assert policy.classify_action("close_tab", tab_count=1) == PermissionTier.TIER_2_DOM_MUTATE

    for kw in ["Submit", "Send", "Delete Account", "Remove Item", "Pay Now", "Checkout", "Buy", "Transfer", "Confirm", "Post"]:
        assert (
            policy.classify_action("click_element", element_name=kw)
            == PermissionTier.TIER_3_HIGH_RISK
        )
    assert (
        policy.classify_action("type_text", element_name="Password", sensitive=True)
        == PermissionTier.TIER_3_HIGH_RISK
    )
    assert policy.classify_action("close_tab", tab_count=2) == PermissionTier.TIER_3_HIGH_RISK


def test_tier_3_confirmation_flow_single_use_and_ttl() -> None:
    clock = FakeClock()
    policy = PolicyEngine(ttl_seconds=15.0, time_fn=clock)

    # 1. Initial Tier-3 request requires confirmation
    first = policy.authorize(
        "click_element",
        element_name="Delete Account",
        target_key="click:101:sd_1_4:1",
    )
    assert first.allowed is False
    assert first.status == "confirmation_required"
    assert first.confirmation_id is not None

    # 2. Confirming within 15s succeeds
    clock.advance(5.0)
    second = policy.authorize(
        "click_element",
        element_name="Delete Account",
        target_key="click:101:sd_1_4:1",
        confirmation_id=first.confirmation_id,
    )
    assert second.allowed is True
    assert second.status == "confirmed"

    # 3. Replaying the same confirmation_id is rejected
    replay = policy.authorize(
        "click_element",
        element_name="Delete Account",
        target_key="click:101:sd_1_4:1",
        confirmation_id=first.confirmation_id,
    )
    assert replay.allowed is False
    assert replay.error_code == "ERR_PERMISSION_DENIED"

    # 4. Expired confirmation (>15s) is rejected
    pending = policy.authorize(
        "close_tab",
        tab_count=3,
        target_key="close:1,2,3",
    )
    assert pending.confirmation_id is not None
    clock.advance(15.1)
    expired = policy.authorize(
        "close_tab",
        tab_count=3,
        target_key="close:1,2,3",
        confirmation_id=pending.confirmation_id,
    )
    assert expired.allowed is False
    assert expired.error_code == "ERR_PERMISSION_DENIED"
