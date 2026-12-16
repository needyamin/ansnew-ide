/**
 * Build Linux (.AppImage) and macOS (.dmg) release deliverables for ANSNEW IDE:
 *   - Linux AppImage (`deliverables/ANSNEW-IDE-<ver>-linux-x64.AppImage`)
 *   - macOS DMG (`deliverables/ANSNEW-IDE-<ver>-macos-<arch>.dmg`)
 *
 * Stages the built Vite UI, server bridge, runtime-only node_modules (preserving
 * executable bits on node-pty helpers), ecosystem SDKs, bundled Node.js binary,
 * verified llama.cpp server + shared libs, and app icon (`public/company_logo.png`).
 *
 * Usage:
 *   node scripts/build-unix-installers.mjs --target appimage [--version 0.2.0] [--skip-build] [--skip-llama-download]
 *   node scripts/build-unix-installers.mjs --target dmg      [--version 0.2.0] [--skip-build] [--skip-llama-download]
 */
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureLlamaEngine,
  getBundledLlamaDir,
  isLlamaDirValid,
  LLAMA_BIN_NAME,
  shouldKeepLlamaEntry,
} from '../server/ai/llama-installer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_ROOT = path.join(ROOT, 'deliverables');
const LOGO_PNG = path.join(ROOT, 'public', 'company_logo.png');

function parseArgs(argv) {
  const opts = {
    version: null,
    target: null,
    skipBuild: false,
    skipLlamaDownload: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--skip-build') opts.skipBuild = true;
    else if (a === '--skip-llama-download') opts.skipLlamaDownload = true;
    else if (a === '--target' && argv[i + 1]) opts.target = String(argv[++i]).toLowerCase();
    else if (a.startsWith('--target=')) opts.target = a.slice('--target='.length).toLowerCase();
    else if (a === '--version' && argv[i + 1]) opts.version = String(argv[++i]);
    else if (a.startsWith('--version=')) opts.version = a.slice('--version='.length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!['appimage', 'dmg'].includes(opts.target)) {
    throw new Error(`Invalid or missing --target "${opts.target}" (expected appimage or dmg)`);
  }
  return opts;
}

function normalizeVersions(rawVersion) {
  const clean = String(rawVersion || '0.2.0').trim().replace(/^v/i, '');
  const coreMatch = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/.exec(clean);
  if (!coreMatch) throw new Error(`Invalid semantic version "${rawVersion}"`);
  const [, major, minor, patch] = coreMatch;
  return { semver: `${major}.${minor}.${patch}` };
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with code ${res.status}`);
  }
}

function findExecutable(name) {
  const res = spawnSync('which', [name], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

function runtimePackageNames() {
  const json = execFileSync('npm', ['ls', '--omit=dev', '--json', '--all'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const tree = JSON.parse(json);
  const roots = ['express', 'ws', 'node-pty'];
  const names = new Set();
  const walk = (deps) => {
    for (const [name, node] of Object.entries(deps ?? {})) {
      names.add(name);
      walk(node?.dependencies);
    }
  };
  for (const root of roots) {
    const node = tree.dependencies?.[root];
    if (!node) throw new Error(`Runtime dependency missing from node_modules: ${root}`);
    names.add(root);
    walk(node.dependencies);
  }
  return [...names];
}

function copyTreePreserving(src, dst, filterFn = () => true) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (!filterFn(srcPath, entry)) continue;
    const lst = fs.lstatSync(srcPath);
    if (lst.isSymbolicLink()) {
      const target = fs.readlinkSync(srcPath);
      fs.rmSync(dstPath, { force: true });
      fs.symlinkSync(target, dstPath);
    } else if (lst.isDirectory()) {
      copyTreePreserving(srcPath, dstPath, filterFn);
    } else if (lst.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      fs.chmodSync(dstPath, lst.mode & 0o777);
    }
  }
}

function stageUnixApp(stageDir, versions) {
  console.log(`· staging Unix payload at ${path.relative(ROOT, stageDir)}`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  copyTreePreserving(path.join(ROOT, 'dist'), path.join(stageDir, 'dist'));
  copyTreePreserving(path.join(ROOT, 'server'), path.join(stageDir, 'server'), (srcPath, entry) => {
    if (entry.isFile() && srcPath.endsWith(path.join('ai', 'config.local.json'))) return false;
    return true;
  });

  if (fs.existsSync(path.join(ROOT, 'vendor', 'ecosystem'))) {
    copyTreePreserving(path.join(ROOT, 'vendor', 'ecosystem'), path.join(stageDir, 'vendor', 'ecosystem'));
  }
  if (fs.existsSync(path.join(ROOT, 'ecosystem-index.json'))) {
    fs.copyFileSync(path.join(ROOT, 'ecosystem-index.json'), path.join(stageDir, 'ecosystem-index.json'));
  }
  if (fs.existsSync(path.join(ROOT, 'models', 'manifests'))) {
    copyTreePreserving(path.join(ROOT, 'models', 'manifests'), path.join(stageDir, 'models', 'manifests'));
  }

  const llamaSrc = getBundledLlamaDir(ROOT);
  const llamaDst = path.join(stageDir, 'vendor', 'llama');
  if (fs.existsSync(llamaSrc)) {
    copyTreePreserving(llamaSrc, llamaDst, (_srcPath, entry) => {
      if (entry.isDirectory()) return false;
      return shouldKeepLlamaEntry(entry.name, true);
    });
  }
  if (!isLlamaDirValid(llamaDst)) {
    throw new Error(`Staged payload is missing llama-server runtime in ${llamaDst}`);
  }
  fs.chmodSync(path.join(llamaDst, LLAMA_BIN_NAME), 0o755);
  console.log(`· staged bundled llama.cpp runtime (${fs.readdirSync(llamaDst).length} files)`);

  copyTreePreserving(path.join(ROOT, 'workspace'), path.join(stageDir, 'workspace'), (_srcPath, entry) => {
    if (entry.name === '.git' || entry.name === '.spid3r-ai' || entry.name === 'node_modules') return false;
    if (entry.name.startsWith('_ai_validate_')) return false;
    return true;
  });

  // Bundled Node.js binary
  const nodeDir = path.join(stageDir, 'node');
  fs.mkdirSync(nodeDir, { recursive: true });
  const nodeDst = path.join(nodeDir, 'node');
  fs.copyFileSync(process.execPath, nodeDst);
  fs.chmodSync(nodeDst, 0o755);

  // Runtime node_modules only
  const names = runtimePackageNames();
  for (const name of names) {
    const src = path.join(ROOT, 'node_modules', name);
    if (!fs.existsSync(src)) continue;
    copyTreePreserving(src, path.join(stageDir, 'node_modules', name));
  }
  console.log(`· staged ${names.length} runtime packages`);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const shippedPkg = {
    name: pkg.name,
    version: versions.semver,
    private: true,
    type: 'module',
    description: pkg.description,
    main: 'server/bridge.js',
    scripts: { start: 'node server/bridge.js' },
  };
  fs.writeFileSync(path.join(stageDir, 'package.json'), JSON.stringify(shippedPkg, null, 2) + '\n', 'utf8');
}

function buildAppRunScript({ appRootExpr, defaultDataExpr, openCmd, version }) {
  const platformHelpers = openCmd === 'open'
    ? [
        'get_screen_size() {',
        '  local bounds="" w="1920" h="1080"',
        '  if command -v osascript >/dev/null 2>&1; then',
        '    bounds="$(osascript -e \'tell application "Finder" to get bounds of window of desktop\' 2>/dev/null || true)"',
        '    if [[ "$bounds" =~ ^[0-9]+,[[:space:]]*[0-9]+,[[:space:]]*([0-9]+),[[:space:]]*([0-9]+)$ ]]; then',
        '      w="${BASH_REMATCH[1]}"',
        '      h="${BASH_REMATCH[2]}"',
        '    fi',
        '  fi',
        '  if [[ "$w" -lt 1024 ]]; then w=1920; fi',
        '  if [[ "$h" -lt 700 ]]; then h=1080; fi',
        '  echo "${w},${h}"',
        '}',
        'maximize_mac_app() {',
        '  local proc_name="$1" dims="$2"',
        '  local w="${dims%%,*}" h="${dims##*,}"',
        '  if ! command -v osascript >/dev/null 2>&1; then return 0; fi',
        '  (',
        '    sleep 1.4',
        '    osascript -e "tell application \\"${proc_name}\\" to set bounds of front window to {0, 25, ${w}, ${h}}" >/dev/null 2>&1 || true',
        '  ) &',
        '}',
        'open_url() {',
        '  if [[ "${SPID3R_NO_BROWSER:-}" == "1" ]]; then return 0; fi',
        '  mkdir -p "$PROFILE_DIR"',
        '  local dims',
        '  dims="$(get_screen_size)"',
        '  local candidates=(',
        '    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome|Google Chrome"',
        '    "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome|Google Chrome"',
        '    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge|Microsoft Edge"',
        '    "$HOME/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge|Microsoft Edge"',
        '    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser|Brave Browser"',
        '    "$HOME/Applications/Brave Browser.app/Contents/MacOS/Brave Browser|Brave Browser"',
        '    "/Applications/Chromium.app/Contents/MacOS/Chromium|Chromium"',
        '    "$HOME/Applications/Chromium.app/Contents/MacOS/Chromium|Chromium"',
        '  )',
        '  local entry bin app_name',
        '  for entry in "${candidates[@]}"; do',
        '    bin="${entry%%|*}"',
        '    app_name="${entry##*|}"',
        '    if [[ -x "$bin" ]]; then',
        '      "$bin" \\',
        '        --user-data-dir="$PROFILE_DIR" \\',
        '        --app="$1" \\',
        '        --new-window \\',
        '        --start-maximized \\',
        '        --window-position=0,0 \\',
        '        --window-size="$dims" \\',
        '        --no-first-run \\',
        '        --no-default-browser-check \\',
        '        --disable-background-mode >/dev/null 2>&1 &',
        '      maximize_mac_app "$app_name" "$dims"',
        '      return 0',
        '    fi',
        '  done',
        '  open "$1" >/dev/null 2>&1 || true',
        '}',
      ]
    : [
        'get_screen_size() {',
        '  local w="1920" h="1080" res=""',
        '  if command -v xrandr >/dev/null 2>&1; then',
        '    res="$(xrandr --current 2>/dev/null | sed -n \'s/.* \\([0-9][0-9]*\\)x\\([0-9][0-9]*\\)[+0-9]*\\*.*/\\1,\\2/p\' | head -n1 || true)"',
        '  fi',
        '  if [[ -z "$res" ]] && command -v xdpyinfo >/dev/null 2>&1; then',
        '    res="$(xdpyinfo 2>/dev/null | sed -n \'s/^[[:space:]]*dimensions:[[:space:]]*\\([0-9][0-9]*\\)x\\([0-9][0-9]*\\) pixels.*/\\1,\\2/p\' | head -n1 || true)"',
        '  fi',
        '  if [[ "$res" =~ ^([0-9]+),([0-9]+)$ ]]; then',
        '    w="${BASH_REMATCH[1]}"',
        '    h="${BASH_REMATCH[2]}"',
        '  fi',
        '  if [[ "$w" -lt 1024 ]]; then w=1920; fi',
        '  if [[ "$h" -lt 700 ]]; then h=1080; fi',
        '  echo "${w},${h}"',
        '}',
        'maximize_linux_window() {',
        '  local pid="$1"',
        '  (',
        '    local i',
        '    for i in $(seq 1 25); do',
        '      if command -v wmctrl >/dev/null 2>&1; then',
        '        if wmctrl -l 2>/dev/null | grep -qi "ANSNEW IDE"; then',
        '          wmctrl -r "ANSNEW IDE" -b add,maximized_vert,maximized_horz >/dev/null 2>&1 || true',
        '          break',
        '        fi',
        '      elif command -v xdotool >/dev/null 2>&1; then',
        '        local wid=""',
        '        wid="$(xdotool search --onlyvisible --pid "$pid" 2>/dev/null | head -n1 || true)"',
        '        if [[ -z "$wid" ]]; then',
        '          wid="$(xdotool search --onlyvisible --name "ANSNEW IDE" 2>/dev/null | head -n1 || true)"',
        '        fi',
        '        if [[ -n "$wid" ]]; then',
        '          xdotool windowactivate "$wid" >/dev/null 2>&1 || true',
        '          xdotool key --window "$wid" Alt+F10 >/dev/null 2>&1 || true',
        '          break',
        '        fi',
        '      else',
        '        break',
        '      fi',
        '      sleep 0.25',
        '    done',
        '  ) &',
        '}',
        'open_url() {',
        '  if [[ "${SPID3R_NO_BROWSER:-}" == "1" ]]; then return 0; fi',
        '  mkdir -p "$PROFILE_DIR"',
        '  local dims',
        '  dims="$(get_screen_size)"',
        '  local cmd bin',
        '  for cmd in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge microsoft-edge-stable brave-browser; do',
        '    if command -v "$cmd" >/dev/null 2>&1; then',
        '      bin="$(command -v "$cmd")"',
        '      "$bin" \\',
        '        --user-data-dir="$PROFILE_DIR" \\',
        '        --app="$1" \\',
        '        --new-window \\',
        '        --start-maximized \\',
        '        --window-position=0,0 \\',
        '        --window-size="$dims" \\',
        '        --no-first-run \\',
        '        --no-default-browser-check \\',
        '        --disable-background-mode \\',
        '        --class=ansnew-ide >/dev/null 2>&1 &',
        '      maximize_linux_window "$!"',
        '      return 0',
        '    fi',
        '  done',
        '  if command -v xdg-open >/dev/null 2>&1; then',
        '    xdg-open "$1" >/dev/null 2>&1 || true',
        '  fi',
        '}',
      ];

  const legacyDataExpr = openCmd === 'open'
    ? '"$HOME/Library/Application Support/Spid3rIDE"'
    : '"${XDG_DATA_HOME:-$HOME/.local/share}/spid3r-ide"';

  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `APP_VERSION="${version}"`,
    `APP_ROOT=${appRootExpr}`,
    `DATA_ROOT=${defaultDataExpr}`,
    `LEGACY_DATA_ROOT=${legacyDataExpr}`,
    'NODE_BIN="$APP_ROOT/node/node"',
    'BRIDGE_JS="$APP_ROOT/server/bridge.js"',
    'DIST_HTML="$APP_ROOT/dist/index.html"',
    'LLAMA_BIN="$APP_ROOT/vendor/llama/llama-server"',
    '',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    --version|-v) echo "ANSNEW IDE $APP_VERSION"; exit 0 ;;',
    '    --check)',
    '      for req in "$NODE_BIN" "$BRIDGE_JS" "$DIST_HTML" "$LLAMA_BIN"; do',
    '        if [[ ! -e "$req" ]]; then echo "CHECK FAILED: missing $req" >&2; exit 1; fi',
    '      done',
    '      echo "OK: $APP_ROOT"',
    '      exit 0',
    '      ;;',
    '    --uninstall)',
    '      if command -v pkill >/dev/null 2>&1; then',
    '        pkill -f "$DATA_ROOT/browser-profile" >/dev/null 2>&1 || true',
    '        pkill -f "$APP_ROOT/server/bridge.js" >/dev/null 2>&1 || true',
    '        pkill -f "$DATA_ROOT/runtime/llama" >/dev/null 2>&1 || true',
    '      fi',
    '      sleep 0.3',
    '      if [[ -x "$NODE_BIN" && -f "$APP_ROOT/server/uninstall-cleanup.js" ]]; then',
    '        "$NODE_BIN" "$APP_ROOT/server/uninstall-cleanup.js" --app-root "$APP_ROOT" --data-root "$DATA_ROOT" >/dev/null 2>&1 || true',
    '      fi',
    '      rm -rf -- "$DATA_ROOT" "$LEGACY_DATA_ROOT" "/tmp/spid3r-uploads"',
    ...(openCmd === 'open'
      ? [
          '      echo "Removed ANSNEW IDE local data and downloaded models ($DATA_ROOT)."',
          '      echo "Move ANSNEW IDE.app to Trash to remove the application bundle."',
        ]
      : [
          '      rm -f -- "${XDG_DATA_HOME:-$HOME/.local/share}/applications/ansnew-ide.desktop"',
          '      echo "Removed ANSNEW IDE local data and downloaded models ($DATA_ROOT)."',
          '      if [[ -n "${APPIMAGE:-}" ]]; then echo "Delete $APPIMAGE to remove the AppImage file."; fi',
        ]),
    '      exit 0',
    '      ;;',
    '  esac',
    'done',
    '',
    'DATA_DIR="$DATA_ROOT/data"',
    'PROJECTS_DIR="$DATA_ROOT/projects"',
    'WORKSPACE_DIR="$DATA_ROOT/workspace"',
    'PROFILE_DIR="$DATA_ROOT/browser-profile"',
    'AI_CONFIG="$DATA_ROOT/ai-config.json"',
    'LOG_FILE="$DATA_ROOT/bridge.log"',
    'mkdir -p "$DATA_DIR" "$PROJECTS_DIR" "$WORKSPACE_DIR" "$PROFILE_DIR"',
    '',
    'if [[ -z "$(ls -A "$WORKSPACE_DIR" 2>/dev/null || true)" && -d "$APP_ROOT/workspace" ]]; then',
    '  cp -a "$APP_ROOT/workspace/." "$WORKSPACE_DIR/" 2>/dev/null || true',
    'fi',
    '',
    'DEFAULT_PORT="${PORT:-5178}"',
    'probe_bridge() {',
    '  "$NODE_BIN" -e "fetch(\\"http://127.0.0.1:$1/api/info\\",{signal:AbortSignal.timeout(1200)}).then(r=>r.json()).then(d=>{process.exit(d&&d.ok&&d.pid?0:1)}).catch(()=>process.exit(1))" >/dev/null 2>&1',
    '}',
    ...platformHelpers,
    '',
    'if probe_bridge "$DEFAULT_PORT"; then',
    '  open_url "http://127.0.0.1:$DEFAULT_PORT"',
    '  exit 0',
    'fi',
    '',
    'CHOSEN_PORT="$("$NODE_BIN" - "$DEFAULT_PORT" <<\'NODE_PORT_EOF\'\n' +
    "const net = require('node:net');\n" +
    'const pref = Number(process.argv[1] || 5178);\n' +
    "const tryPort = (p) => new Promise((res) => {\n" +
    '  const s = net.createServer();\n' +
    "  s.once('error', () => res(0));\n" +
    "  s.listen(p, '127.0.0.1', () => { const a = s.address().port; s.close(() => res(a)); });\n" +
    '});\n' +
    '(async () => { let p = await tryPort(pref); if (!p) p = await tryPort(0); console.log(p || pref); })();\n' +
    'NODE_PORT_EOF\n)"',
    'APP_URL="http://127.0.0.1:$CHOSEN_PORT"',
    '',
    'cd "$APP_ROOT"',
    'export PORT="$CHOSEN_PORT"',
    'export HOST="127.0.0.1"',
    'export SPID3R_NO_OPEN="1"',
    'export SPID3R_DATA_DIR="$DATA_DIR"',
    'export SPID3R_PROJECTS_DIR="$PROJECTS_DIR"',
    'export SPID3R_WORKSPACE="$WORKSPACE_DIR"',
    'export SPID3R_AI_CONFIG="$AI_CONFIG"',
    '',
    '"$NODE_BIN" "$BRIDGE_JS" >>"$LOG_FILE" 2>&1 &',
    'BRIDGE_PID=$!',
    'cleanup() {',
    '  if kill -0 "$BRIDGE_PID" 2>/dev/null; then',
    '    kill -TERM "$BRIDGE_PID" 2>/dev/null || true',
    '    wait "$BRIDGE_PID" 2>/dev/null || true',
    '  fi',
    '}',
    'trap cleanup INT TERM EXIT',
    '',
    'for _ in $(seq 1 50); do',
    '  if ! kill -0 "$BRIDGE_PID" 2>/dev/null; then',
    '    echo "ANSNEW IDE bridge exited unexpectedly. See log: $LOG_FILE" >&2',
    '    exit 1',
    '  fi',
    '  if probe_bridge "$CHOSEN_PORT"; then',
    '    open_url "$APP_URL"',
    '    wait "$BRIDGE_PID"',
    '    exit $?',
    '  fi',
    '  sleep 0.5',
    'done',
    '',
    'open_url "$APP_URL"',
    'wait "$BRIDGE_PID"',
    '',
  ].join('\n');
}

function buildLinuxAppImage(versions) {
  if (process.platform !== 'linux') {
    throw new Error('--target appimage must run on Linux');
  }
  const appimagetool = process.env.APPIMAGETOOL || findExecutable('appimagetool') || findExecutable('appimagetool-x86_64.AppImage');
  if (!appimagetool || !fs.existsSync(appimagetool)) {
    throw new Error('Could not find appimagetool (set APPIMAGETOOL or add appimagetool to PATH)');
  }
  if (!fs.existsSync(LOGO_PNG)) {
    throw new Error(`Logo asset missing: ${LOGO_PNG}`);
  }

  const appDirRoot = path.join(OUT_ROOT, 'ANSNEW-IDE.AppDir');
  fs.rmSync(appDirRoot, { recursive: true, force: true });
  const payloadDir = path.join(appDirRoot, 'usr', 'lib', 'ansnew-ide');
  stageUnixApp(payloadDir, versions);

  // Icons & desktop entry
  const hicolorIconDir = path.join(appDirRoot, 'usr', 'share', 'icons', 'hicolor', '256x256', 'apps');
  fs.mkdirSync(hicolorIconDir, { recursive: true });
  fs.copyFileSync(LOGO_PNG, path.join(appDirRoot, 'ansnew-ide.png'));
  fs.copyFileSync(LOGO_PNG, path.join(appDirRoot, '.DirIcon'));
  fs.copyFileSync(LOGO_PNG, path.join(hicolorIconDir, 'ansnew-ide.png'));

  const desktopEntry = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=ANSNEW IDE',
    'GenericName=Spid3r Language IDE',
    'Comment=Cross-platform IDE for the Spid3r language, AppStudio, and Spid3rWeb',
    'Exec=AppRun',
    'Icon=ansnew-ide',
    'Categories=Development;IDE;',
    'Terminal=false',
    'StartupNotify=true',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(appDirRoot, 'ansnew-ide.desktop'), desktopEntry, 'utf8');

  const appRunPath = path.join(appDirRoot, 'AppRun');
  const appRun = buildAppRunScript({
    appRootExpr: '"$(dirname "$(readlink -f "$0")")/usr/lib/ansnew-ide"',
    defaultDataExpr: '"${XDG_DATA_HOME:-$HOME/.local/share}/ansnew-ide"',
    openCmd: 'xdg-open',
    version: versions.semver,
  });
  fs.writeFileSync(appRunPath, appRun, 'utf8');
  fs.chmodSync(appRunPath, 0o755);

  const archTag = process.arch === 'arm64' ? 'arm64' : 'x64';
  const appImageArch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const outAppImage = path.join(OUT_ROOT, `ANSNEW-IDE-${versions.semver}-linux-${archTag}.AppImage`);
  fs.rmSync(outAppImage, { force: true });

  console.log(`· packing Linux AppImage -> ${path.relative(ROOT, outAppImage)}`);
  run(appimagetool, [appDirRoot, outAppImage], {
    env: {
      ...process.env,
      ARCH: appImageArch,
      APPIMAGE_EXTRACT_AND_RUN: '1',
    },
  });
  fs.chmodSync(outAppImage, 0o755);

  run(outAppImage, ['--check'], { env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' } });
  run(outAppImage, ['--version'], { env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' } });
  console.log('  ✓ AppImage --check & --version passed');
  return outAppImage;
}

function buildMacIcon(resourcesDir) {
  if (!fs.existsSync(LOGO_PNG)) {
    throw new Error(`Logo asset missing: ${LOGO_PNG}`);
  }
  const icnsOut = path.join(resourcesDir, 'AppIcon.icns');
  const tmpIconDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ansnew-icns-'));
  try {
    const iconsetDir = path.join(tmpIconDir, 'AppIcon.iconset');
    fs.mkdirSync(iconsetDir, { recursive: true });
    const specs = [
      ['icon_16x16.png', 16],
      ['icon_16x16@2x.png', 32],
      ['icon_32x32.png', 32],
      ['icon_32x32@2x.png', 64],
      ['icon_128x128.png', 128],
      ['icon_128x128@2x.png', 256],
      ['icon_256x256.png', 256],
      ['icon_256x256@2x.png', 512],
      ['icon_512x512.png', 512],
      ['icon_512x512@2x.png', 1024],
    ];
    for (const [name, size] of specs) {
      execFileSync('sips', ['-z', String(size), String(size), '-s', 'format', 'png', LOGO_PNG, '--out', path.join(iconsetDir, name)], {
        stdio: 'ignore',
      });
    }
    execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsOut], { stdio: 'inherit' });
  } finally {
    fs.rmSync(tmpIconDir, { recursive: true, force: true });
  }
}

function buildMacDmg(versions) {
  if (process.platform !== 'darwin') {
    throw new Error('--target dmg must run on macOS');
  }
  const appName = 'ANSNEW IDE.app';
  const appBundle = path.join(OUT_ROOT, appName);
  fs.rmSync(appBundle, { recursive: true, force: true });

  const contentsDir = path.join(appBundle, 'Contents');
  const macOsDir = path.join(contentsDir, 'MacOS');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const appResourcesPayload = path.join(resourcesDir, 'app');
  fs.mkdirSync(macOsDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  stageUnixApp(appResourcesPayload, versions);
  buildMacIcon(resourcesDir);

  const infoPlist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>en</string>',
    '  <key>CFBundleDisplayName</key>',
    '  <string>ANSNEW IDE</string>',
    '  <key>CFBundleExecutable</key>',
    '  <string>ansnew-ide</string>',
    '  <key>CFBundleIconFile</key>',
    '  <string>AppIcon</string>',
    '  <key>CFBundleIdentifier</key>',
    '  <string>com.ansnewtech.ansnewide</string>',
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    '  <string>ANSNEW IDE</string>',
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    `  <key>CFBundleShortVersionString</key>`,
    `  <string>${versions.semver}</string>`,
    `  <key>CFBundleVersion</key>`,
    `  <string>${versions.semver}</string>`,
    '  <key>LSMinimumSystemVersion</key>',
    '  <string>12.0</string>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), infoPlist, 'utf8');

  const launcherPath = path.join(macOsDir, 'ansnew-ide');
  const launcherScript = buildAppRunScript({
    appRootExpr: '"$(cd "$(dirname "$0")/../Resources/app" && pwd)"',
    defaultDataExpr: '"$HOME/Library/Application Support/ANSNEWIDE"',
    openCmd: 'open',
    version: versions.semver,
  });
  fs.writeFileSync(launcherPath, launcherScript, 'utf8');
  fs.chmodSync(launcherPath, 0o755);

  run(launcherPath, ['--check']);
  run(launcherPath, ['--version']);
  console.log('  ✓ macOS app bundle --check & --version passed');

  // Ad-hoc signature so macOS accepts the bundle structure cleanly
  run('codesign', ['--force', '--deep', '--sign', '-', appBundle]);

  const dmgStageDir = path.join(OUT_ROOT, 'dmg-stage');
  fs.rmSync(dmgStageDir, { recursive: true, force: true });
  fs.mkdirSync(dmgStageDir, { recursive: true });
  run('ditto', [appBundle, path.join(dmgStageDir, appName)]);
  fs.symlinkSync('/Applications', path.join(dmgStageDir, 'Applications'));

  const archTag = process.arch === 'arm64' ? 'arm64' : 'x64';
  const outDmg = path.join(OUT_ROOT, `ANSNEW-IDE-${versions.semver}-macos-${archTag}.dmg`);
  fs.rmSync(outDmg, { force: true });

  console.log(`· packing macOS DMG -> ${path.relative(ROOT, outDmg)}`);
  let hdiErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = spawnSync(
      'hdiutil',
      ['create', '-volname', 'ANSNEW IDE', '-srcfolder', dmgStageDir, '-ov', '-format', 'UDZO', outDmg],
      { stdio: 'inherit' }
    );
    if (res.status === 0) {
      hdiErr = null;
      break;
    }
    hdiErr = new Error(`hdiutil create exited with code ${res.status}`);
    if (attempt < 3) {
      console.log(`  · hdiutil busy (attempt ${attempt}/3), retrying in 2s...`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
  }
  if (hdiErr) throw hdiErr;

  fs.rmSync(dmgStageDir, { recursive: true, force: true });
  return outDmg;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const versions = normalizeVersions(opts.version || pkg.version);

  const bundledLlamaDir = getBundledLlamaDir(ROOT);
  if (!isLlamaDirValid(bundledLlamaDir)) {
    if (opts.skipLlamaDownload) {
      throw new Error(`vendor/llama is missing runtime files (${bundledLlamaDir}) and --skip-llama-download was set.`);
    }
    console.log('· provisioning bundled llama.cpp inference engine into vendor/llama');
    await ensureLlamaEngine({
      projectRoot: ROOT,
      targetDir: bundledLlamaDir,
      serverOnly: true,
      onLog: (line) => console.log(`  ${line}`),
    });
  }

  if (!opts.skipBuild) {
    console.log('· building production Vite bundle');
    run('npm', ['run', 'build'], { cwd: ROOT });
  }
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('dist/index.html is missing — run without --skip-build');
  }

  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const outFile = opts.target === 'appimage' ? buildLinuxAppImage(versions) : buildMacDmg(versions);
  const digest = sha256File(outFile);
  const sizeMb = (fs.statSync(outFile).size / 1e6).toFixed(2);
  console.log(`\nUnix release deliverable ready:\n  ✓ ${path.relative(ROOT, outFile)} (${sizeMb} MB, sha256=${digest})`);
}

await main();
