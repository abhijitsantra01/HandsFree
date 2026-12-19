#!/usr/bin/env bash
set -euo pipefail

# Cross-platform macOS / Linux Chrome launcher with --silent-debugger-extension-api
find_chrome() {
  if [[ "$OSTYPE" == "darwin"* ]]; then
    for app in \
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
      "/Applications/Chromium.app/Contents/MacOS/Chromium"; do
      if [[ -x "$app" ]]; then
        echo "$app"
        return 0
      fi
    done
  else
    for bin in google-chrome chromium chromium-browser brave-browser microsoft-edge; do
      if command -v "$bin" >/dev/null 2>&1; then
        command -v "$bin"
        return 0
      fi
    done
  fi
  return 1
}

CHROME_BIN="$(find_chrome)" || {
  echo "Error: Could not locate Google Chrome / Chromium / Brave." >&2
  exit 1
}

echo "Launching $CHROME_BIN with --silent-debugger-extension-api ..."
exec "$CHROME_BIN" --silent-debugger-extension-api "$@"
