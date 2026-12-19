"""Interactive Text CLI for testing all SkyDiveLite MVP commands via HTTP."""

from __future__ import annotations

import json
import shlex
import sys
from typing import Any

import httpx

from backend.config import get_settings
from backend.skills import get_skill_registry

HELP_TEXT = """
SkyDiveLite Text CLI Commands:
  count                      Show open tab and window counts
  tabs                       List open tabs
  active                     Show active tab info
  switch <tab_id | query>    Switch to tab by ID or title/domain substring
  new [url]                  Open a new tab (optional http/https URL)
  goto <url>                 Navigate active tab to URL
  back | forward | reload    Navigate active tab browser history
  summary                    Show active page summary (canvas_heavy, focused_element, inputs, items)
  content                    Read full visible page text & HTML tables
  refresh                    Force fresh DOM re-scan on active tab
  items [kind]               List numbered content items (all|links|videos|inputs)
  find <query>               Find interactive elements on active page
  click <uid> [name]         Click element UID (with optional expected_name)
  type <uid> <text> [--enter] Type text into element UID (optionally press Enter)
  scroll <direction>         Scroll page (up|down|top|bottom)
  key <key>                  Press key or combo (Enter|Control+a|Shift+Tab|Alt+ArrowLeft|...)
  media <action> [value]     Control media (fullscreen|set_quality 1080p|set_speed 1.5|seek +15|set_volume up|captions toggle)
  ax [query]                 Inspect Chrome native Accessibility Tree
  axact <ref> <action> [text] Act on AXTree node (click|double_click|focus|hover|type)
  snap                       Capture active viewport screenshot metadata
  skills [url]               Show matched skills for active tab or given URL
  runskill <skill_id> [k=v]  Execute a runnable skill macro by ID
  clickxy <x> <y>            Click at viewport coordinates (x, y)
  hoverxy <x> <y>            Hover at viewport coordinates (x, y)
  typefocused <text> [--enter] Type directly into currently focused element/canvas
  confirm <confirmation_id>  Confirm pending Tier-3 action
  graph                      Print live EnvironmentGraph JSON
  health                     Check backend & Chrome WS connection health
  help                       Show this help
  quit / exit                Exit CLI
""".strip()


class CliClient:
    """HTTP client driving the live FastAPI server."""

    def __init__(self) -> None:
        settings = get_settings()
        self.base_url = f"http://{settings.SKYDIVE_HOST}:{settings.SKYDIVE_PORT}"
        self.headers = {"X-SkyDive-Token": settings.SKYDIVE_LOCAL_TOKEN}
        self.pending_confirmations: dict[str, tuple[str, dict[str, Any]]] = {}

    def call_tool(self, tool: str, args: dict[str, Any] | None = None) -> Any:
        payload = {"tool": tool, "args": args or {}}
        with httpx.Client(base_url=self.base_url, headers=self.headers, timeout=10.0) as client:
            resp = client.post("/api/tool", json=payload)
            resp.raise_for_status()
            data = resp.json()

        result = data.get("result")
        if isinstance(result, dict) and result.get("status") == "confirmation_required":
            cid = result.get("confirmation_id")
            if cid:
                self.pending_confirmations[cid] = (tool, dict(args or {}))
        return result

    def get_json(self, path: str) -> Any:
        with httpx.Client(base_url=self.base_url, headers=self.headers, timeout=10.0) as client:
            resp = client.get(path)
            resp.raise_for_status()
            return resp.json()


def _print_json(data: Any) -> None:
    print(json.dumps(data, indent=2, ensure_ascii=False))


def handle_line(cli: CliClient, line: str) -> bool:
    """Process one CLI line. Returns False to exit."""
    stripped = line.strip()
    if not stripped:
        return True

    try:
        parts = shlex.split(stripped)
    except ValueError as exc:
        print(f"Parse error: {exc}")
        return True

    cmd = parts[0].lower()
    args = parts[1:]

    if cmd in {"quit", "exit"}:
        return False
    if cmd == "help":
        print(HELP_TEXT)
        return True
    if cmd == "health":
        _print_json(cli.get_json("/health"))
        return True
    if cmd == "graph":
        _print_json(cli.get_json("/debug/graph"))
        return True
    if cmd == "count":
        _print_json(cli.call_tool("get_tab_count"))
        return True
    if cmd == "tabs":
        _print_json(cli.call_tool("get_all_tabs"))
        return True
    if cmd == "active":
        _print_json(cli.call_tool("get_active_tab"))
        return True
    if cmd in {"back", "forward", "reload"}:
        _print_json(cli.call_tool("navigate_history", {"action": cmd}))
        return True
    if cmd == "summary":
        _print_json(cli.call_tool("get_page_summary"))
        return True
    if cmd == "content":
        _print_json(cli.call_tool("read_page_content"))
        return True
    if cmd == "refresh":
        _print_json(cli.call_tool("refresh_page_state"))
        return True
    if cmd == "new":
        url = args[0] if args else None
        tool_args = {"url": url} if url else {}
        _print_json(cli.call_tool("create_new_tab", tool_args))
        return True
    if cmd == "goto":
        if not args:
            print("Usage: goto <url>")
            return True
        _print_json(cli.call_tool("navigate_to_url", {"url": args[0]}))
        return True
    if cmd == "switch":
        if not args:
            print("Usage: switch <tab_id | query>")
            return True
        target = " ".join(args)
        if target.isdigit():
            _print_json(cli.call_tool("switch_tab", {"tab_id": int(target)}))
            return True
        tabs = cli.call_tool("get_all_tabs") or []
        needle = target.lower()
        match = next(
            (
                t
                for t in tabs
                if needle in (t.get("title") or "").lower()
                or needle in (t.get("domain") or "").lower()
            ),
            None,
        )
        if not match:
            print(f"No tab matching '{target}'.")
            return True
        _print_json(cli.call_tool("switch_tab", {"tab_id": match["tab_id"]}))
        return True
    if cmd == "find":
        if not args:
            print("Usage: find <query>")
            return True
        _print_json(cli.call_tool("find_elements", {"query": " ".join(args)}))
        return True
    if cmd == "click":
        if not args:
            print("Usage: click <uid> [expected_name]")
            return True
        tool_args: dict[str, Any] = {"uid": args[0]}
        if len(args) > 1:
            tool_args["expected_name"] = " ".join(args[1:])
        _print_json(cli.call_tool("click_element", tool_args))
        return True
    if cmd == "type":
        if len(args) < 2:
            print("Usage: type <uid> <text> [--enter]")
            return True
        press_enter = "--enter" in args
        text_parts = [a for a in args[1:] if a != "--enter"]
        _print_json(
            cli.call_tool(
                "type_text",
                {"uid": args[0], "text": " ".join(text_parts), "press_enter": press_enter},
            )
        )
        return True
    if cmd == "items":
        kind = args[0] if args else "all"
        _print_json(cli.call_tool("list_page_items", {"kind": kind}))
        return True
    if cmd == "key":
        if not args:
            print("Usage: key <Enter|Escape|Space|Tab|ArrowDown|ArrowUp|f|m>")
            return True
        _print_json(cli.call_tool("press_key", {"key": args[0]}))
        return True
    if cmd == "media":
        if not args:
            print("Usage: media <action> [value]")
            return True
        tool_args: dict[str, Any] = {"action": args[0]}
        if len(args) > 1:
            tool_args["value"] = " ".join(args[1:])
        _print_json(cli.call_tool("control_media", tool_args))
        return True
    if cmd == "ax":
        query = " ".join(args) if args else None
        _print_json(cli.call_tool("inspect_ax_tree", {"query": query} if query else {}))
        return True
    if cmd == "axact":
        if len(args) < 2:
            print("Usage: axact <ref> <click|double_click|focus|type> [text] [--enter]")
            return True
        press_enter = "--enter" in args
        rest = [a for a in args[2:] if a != "--enter"]
        tool_args: dict[str, Any] = {"ref": args[0], "action": args[1], "press_enter": press_enter}
        if rest:
            tool_args["text"] = " ".join(rest)
        _print_json(cli.call_tool("act_on_ax_node", tool_args))
        return True
    if cmd == "snap":
        res = cli.call_tool("capture_viewport")
        if isinstance(res, dict) and isinstance(res.get("data"), dict) and "image_base64" in res["data"]:
            res["data"]["image_base64"] = f"<base64 {len(res['data']['image_base64'])} chars>"
        _print_json(res)
        return True
    if cmd == "skills":
        url = args[0] if args else ""
        if not url:
            summary = cli.call_tool("get_page_summary")
            if isinstance(summary, dict) and summary.get("url"):
                url = str(summary["url"])
            else:
                active = cli.call_tool("get_active_tab")
                if isinstance(active, dict) and active.get("domain"):
                    url = f"https://{active['domain']}"
        if not url:
            print("No active tab available. Pass a URL: skills <url>")
            return True
        registry = get_skill_registry()
        entries = registry.get_skills_for_url(url)
        _print_json(
            {
                "url": url,
                "site_skills": registry.format_compact_hints(url),
                "skills": [
                    {
                        "id": s.id,
                        "domain": s.domain,
                        "trigger": s.trigger,
                        "hint": s.hint,
                        "source": s.source,
                    }
                    for s in entries
                ],
            }
        )
        return True
    if cmd == "runskill":
        if not args:
            print("Usage: runskill <skill_id> [key=value ...]")
            return True
        skill_id = args[0]
        params: dict[str, str] = {}
        for token in args[1:]:
            if "=" in token:
                k, v = token.split("=", 1)
                params[k] = v
        tool_args: dict[str, Any] = {"skill_id": skill_id}
        if params:
            tool_args["params"] = params
        _print_json(cli.call_tool("run_skill", tool_args))
        return True
    if cmd == "clickxy":
        if len(args) < 2:
            print("Usage: clickxy <x> <y>")
            return True
        _print_json(cli.call_tool("click_at", {"x": int(args[0]), "y": int(args[1])}))
        return True
    if cmd == "hoverxy":
        if len(args) < 2:
            print("Usage: hoverxy <x> <y>")
            return True
        _print_json(cli.call_tool("hover_at", {"x": int(args[0]), "y": int(args[1])}))
        return True
    if cmd == "typefocused":
        if not args:
            print("Usage: typefocused <text> [--enter]")
            return True
        press_enter = "--enter" in args
        text_parts = [a for a in args if a != "--enter"]
        _print_json(cli.call_tool("type_focused", {"text": " ".join(text_parts), "press_enter": press_enter}))
        return True
    if cmd == "scroll":
        direction = args[0] if args else "down"
        _print_json(cli.call_tool("scroll_page", {"direction": direction}))
        return True
    if cmd == "confirm":
        if not args:
            print("Usage: confirm <confirmation_id>")
            return True
        cid = args[0]
        pending = cli.pending_confirmations.pop(cid, None)
        if pending is None:
            print(f"Unknown confirmation_id '{cid}' in this CLI session.")
            return True
        tool_name, orig_args = pending
        orig_args["confirmation_id"] = cid
        _print_json(cli.call_tool(tool_name, orig_args))
        return True

    print(f"Unknown command '{cmd}'. Type 'help' for commands.")
    return True


def main() -> None:
    cli = CliClient()
    print(f"SkyDiveLite Text CLI -> {cli.base_url}")
    print("Type 'help' for commands, 'quit' to exit.")

    while True:
        try:
            line = input("skydive> ")
        except (EOFError, KeyboardInterrupt):
            print()
            break
        try:
            if not handle_line(cli, line):
                break
        except httpx.HTTPStatusError as exc:
            print(f"HTTP {exc.response.status_code}: {exc.response.text}")
        except httpx.RequestError as exc:
            print(f"Connection error: {exc}")


if __name__ == "__main__":
    main()
