#!/usr/bin/env bash
# ANSNEW IDE launcher for macOS and Linux.
# Set SPID3R_NO_BROWSER=1 to skip opening the browser (useful for scripts and tests).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

PORT="${PORT:-5178}"
APP_URL="http://127.0.0.1:${PORT}"

# ---- 1. pick a Node runtime --------------------------------------
NODE_BIN=""
if [[ -x "${SCRIPT_DIR}/node/node" ]]; then
  NODE_BIN="${SCRIPT_DIR}/node/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
fi

if [[ -z "$NODE_BIN" ]]; then
  echo ""
  echo "  [X] Node.js was not found."
  echo "      Install Node.js 22+ from https://nodejs.org or via your package manager."
  echo ""
  exit 1
fi
echo "  [OK] Node $("$NODE_BIN" -v) - $NODE_BIN"

# ---- 2. dependencies & UI bundle ---------------------------------
if [[ ! -d "node_modules" ]]; then
  if ! command -v npm >/dev/null 2>&1; then
    echo "  [X] node_modules/ is missing and npm was not found."
    exit 1
  fi
  echo "  [..] node_modules/ not found - installing dependencies..."
  npm install
  echo "  [OK] Dependencies installed"
fi

if [[ -f "dist/index.html" ]]; then
  echo "  [OK] UI bundle found (dist/)"
else
  if ! command -v npm >/dev/null 2>&1; then
    echo "  [X] dist/index.html is missing and npm was not found."
    exit 1
  fi
  echo "  [..] UI not built yet - building once..."
  npm run build
  echo "  [OK] UI built"
fi

# ---- 3. quick health checks --------------------------------------
if [[ -n "${SPID3R_BIN:-}" && -x "${SPID3R_BIN:-}" ]]; then
  echo "  [OK] spid3r toolchain configured via SPID3R_BIN (${SPID3R_BIN})"
elif [[ -x ".spid3r-data/toolchain/spid3r" ]]; then
  echo "  [OK] spid3r toolchain found in .spid3r-data/toolchain/"
elif command -v spid3r >/dev/null 2>&1; then
  echo "  [OK] spid3r toolchain found on PATH"
else
  echo "  [!] spid3r toolchain not found (PATH, SPID3R_BIN, or .spid3r-data/toolchain) - install from inside the IDE."
fi

if [[ -n "${SPID3R_LLAMA_SERVER:-}" && -x "${SPID3R_LLAMA_SERVER:-}" ]]; then
  echo "  [OK] llama.cpp engine configured via SPID3R_LLAMA_SERVER"
elif [[ -x "vendor/llama/llama-server" ]]; then
  echo "  [OK] llama.cpp engine found in vendor/llama/"
elif [[ -x ".spid3r-data/runtime/llama/llama-server" ]]; then
  echo "  [OK] llama.cpp engine found in .spid3r-data/runtime/llama/"
elif [[ -f "scripts/ensure-llama.mjs" ]]; then
  echo "  [..] llama.cpp inference engine missing - downloading pinned runtime..."
  if "$NODE_BIN" scripts/ensure-llama.mjs; then
    echo "  [OK] llama.cpp engine ready"
  else
    echo "  [!] Could not download llama.cpp engine right now (offline?). Local AI will retry on first use."
  fi
fi

probe_bridge() {
  "$NODE_BIN" -e "fetch('${APP_URL}/api/info',{signal:AbortSignal.timeout(1500)}).then(r=>r.json()).then(d=>{process.exit(d&&d.ok&&d.pid?0:1)}).catch(()=>process.exit(1))" >/dev/null 2>&1
}

open_browser() {
  if [[ "${SPID3R_NO_BROWSER:-}" == "1" ]]; then
    return 0
  fi
  local profile_dir="${SCRIPT_DIR}/.spid3r-data/browser-profile"
  mkdir -p "$profile_dir"

  if [[ "$(uname -s)" == "Darwin" ]]; then
    local w="1920" h="1080" bounds=""
    if command -v osascript >/dev/null 2>&1; then
      bounds="$(osascript -e 'tell application "Finder" to get bounds of window of desktop' 2>/dev/null || true)"
      if [[ "$bounds" =~ ^[0-9]+,[[:space:]]*[0-9]+,[[:space:]]*([0-9]+),[[:space:]]*([0-9]+)$ ]]; then
        w="${BASH_REMATCH[1]}"
        h="${BASH_REMATCH[2]}"
      fi
    fi
    if [[ "$w" -lt 1024 ]]; then w=1920; fi
    if [[ "$h" -lt 700 ]]; then h=1080; fi
    local dims="${w},${h}"
    local candidates=(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome|Google Chrome"
      "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome|Google Chrome"
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge|Microsoft Edge"
      "$HOME/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge|Microsoft Edge"
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser|Brave Browser"
      "$HOME/Applications/Brave Browser.app/Contents/MacOS/Brave Browser|Brave Browser"
      "/Applications/Chromium.app/Contents/MacOS/Chromium|Chromium"
      "$HOME/Applications/Chromium.app/Contents/MacOS/Chromium|Chromium"
    )
    local entry bin app_name
    for entry in "${candidates[@]}"; do
      bin="${entry%%|*}"
      app_name="${entry##*|}"
      if [[ -x "$bin" ]]; then
        "$bin" \
          --user-data-dir="$profile_dir" \
          --app="$APP_URL" \
          --new-window \
          --start-maximized \
          --window-position=0,0 \
          --window-size="$dims" \
          --no-first-run \
          --no-default-browser-check \
          --disable-background-mode >/dev/null 2>&1 &
        if command -v osascript >/dev/null 2>&1; then
          (
            sleep 1.4
            osascript -e "tell application \"${app_name}\" to set bounds of front window to {0, 25, ${w}, ${h}}" >/dev/null 2>&1 || true
          ) &
        fi
        return 0
      fi
    done
    open "$APP_URL" >/dev/null 2>&1 || true
  else
    local w="1920" h="1080" res=""
    if command -v xrandr >/dev/null 2>&1; then
      res="$(xrandr --current 2>/dev/null | sed -n 's/.* \([0-9][0-9]*\)x\([0-9][0-9]*\)[+0-9]*\*.*/\1,\2/p' | head -n1 || true)"
    fi
    if [[ -z "$res" ]] && command -v xdpyinfo >/dev/null 2>&1; then
      res="$(xdpyinfo 2>/dev/null | sed -n 's/^[[:space:]]*dimensions:[[:space:]]*\([0-9][0-9]*\)x\([0-9][0-9]*\) pixels.*/\1,\2/p' | head -n1 || true)"
    fi
    if [[ "$res" =~ ^([0-9]+),([0-9]+)$ ]]; then
      w="${BASH_REMATCH[1]}"
      h="${BASH_REMATCH[2]}"
    fi
    if [[ "$w" -lt 1024 ]]; then w=1920; fi
    if [[ "$h" -lt 700 ]]; then h=1080; fi
    local dims="${w},${h}"
    local cmd bin
    for cmd in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge microsoft-edge-stable brave-browser; do
      if command -v "$cmd" >/dev/null 2>&1; then
        bin="$(command -v "$cmd")"
        "$bin" \
          --user-data-dir="$profile_dir" \
          --app="$APP_URL" \
          --new-window \
          --start-maximized \
          --window-position=0,0 \
          --window-size="$dims" \
          --no-first-run \
          --no-default-browser-check \
          --disable-background-mode \
          --class=ansnew-ide >/dev/null 2>&1 &
        local bpid=$!
        (
          local i
          for i in $(seq 1 25); do
            if command -v wmctrl >/dev/null 2>&1; then
              if wmctrl -l 2>/dev/null | grep -qi "ANSNEW IDE"; then
                wmctrl -r "ANSNEW IDE" -b add,maximized_vert,maximized_horz >/dev/null 2>&1 || true
                break
              fi
            elif command -v xdotool >/dev/null 2>&1; then
              local wid=""
              wid="$(xdotool search --onlyvisible --pid "$bpid" 2>/dev/null | head -n1 || true)"
              if [[ -z "$wid" ]]; then
                wid="$(xdotool search --onlyvisible --name "ANSNEW IDE" 2>/dev/null | head -n1 || true)"
              fi
              if [[ -n "$wid" ]]; then
                xdotool windowactivate "$wid" >/dev/null 2>&1 || true
                xdotool key --window "$wid" Alt+F10 >/dev/null 2>&1 || true
                break
              fi
            else
              break
            fi
            sleep 0.25
          done
        ) &
        return 0
      fi
    done
    if command -v xdg-open >/dev/null 2>&1; then
      xdg-open "$APP_URL" >/dev/null 2>&1 || true
    fi
  fi
}

# ---- 4. already running? just open browser -----------------------
if probe_bridge; then
  echo "  [OK] ANSNEW IDE bridge already running at $APP_URL"
  open_browser
  exit 0
fi

# ---- 5. start bridge & open browser ------------------------------
export PORT
export SPID3R_NO_BROWSER=1
"$NODE_BIN" server/bridge.js &
BRIDGE_PID=$!

cleanup() {
  if kill -0 "$BRIDGE_PID" 2>/dev/null; then
    kill -TERM "$BRIDGE_PID" 2>/dev/null || true
    wait "$BRIDGE_PID" 2>/dev/null || true
  fi
}
trap cleanup INT TERM

for _ in $(seq 1 40); do
  if probe_bridge; then
    echo "  [OK] ANSNEW IDE ready at $APP_URL"
    open_browser
    wait "$BRIDGE_PID"
    exit $?
  fi
  sleep 0.5
done

echo "  [!] Bridge is still starting in the background at $APP_URL"
open_browser
wait "$BRIDGE_PID"
