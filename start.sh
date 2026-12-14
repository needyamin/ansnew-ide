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
  if [[ "$(uname -s)" == "Darwin" ]]; then
    open "$APP_URL" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$APP_URL" >/dev/null 2>&1 || true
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
