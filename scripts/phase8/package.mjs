/**
 * Phase 8 — portable distribution builder (plan §14 Phase 8).
 *
 * Produces `deliverables/spid3r-studio-win-x64/` plus a ZIP containing
 * everything the app needs to run: the prebuilt renderer, the bridge, the
 * bundled CPU `llama-server`, a **bundled node.exe**, the model manifest, a
 * launcher, and the third-party notices.
 *
 * Why a portable folder and not an NSIS installer: this machine has no
 * `makensis`, no `7z` and no `electron-builder`, and an installer script that
 * has never been built is a claim, not a deliverable (plan §18 "do not claim a
 * feature works until it has been built and tested"). The portable package is
 * verified end to end; the installer remains an explicit Phase 8 gap, recorded
 * in plan.md rather than papered over.
 *
 * Usage: node scripts/phase8/package.mjs [--skip-build] [--no-zip]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT_ROOT = path.resolve('deliverables');
const NAME = 'spid3r-studio-win-x64';
const OUT = path.join(OUT_ROOT, NAME);
const argv = process.argv.slice(2);
const skipBuild = argv.includes('--skip-build');
const noZip = argv.includes('--no-zip');

const log = (line) => console.log(line);
const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
// Windows ships `npm.cmd`, which cannot be spawned without a shell.
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const NPM_OPTS = { cwd: ROOT, shell: process.platform === 'win32' };

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${res.status}`);
}

function copyDir(from, to) {
  fs.cpSync(from, to, { recursive: true, dereference: true });
}

/** Every package the bridge needs at runtime, transitively. */
function runtimePackageNames() {
  const json = execFileSync(NPM, ['ls', '--omit=dev', '--json', '--all'], {
    ...NPM_OPTS,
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
    if (!node) throw new Error(`runtime dependency missing from the tree: ${root}`);
    names.add(root);
    walk(node.dependencies);
  }
  return [...names];
}

// ---------------------------------------------------------------- build
if (!skipBuild) {
  log('· building renderer');
  run(NPM, ['run', 'build'], NPM_OPTS);
}
if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
  throw new Error('dist/index.html missing — run without --skip-build');
}

// ---------------------------------------------------------------- assemble
log(`· assembling ${path.relative(ROOT, OUT)}`);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

copyDir(path.join(ROOT, 'dist'), path.join(OUT, 'dist'));
copyDir(path.join(ROOT, 'server'), path.join(OUT, 'server'));
copyDir(path.join(ROOT, 'vendor', 'llama'), path.join(OUT, 'vendor', 'llama'));
copyDir(path.join(ROOT, 'models', 'manifests'), path.join(OUT, 'models', 'manifests'));
copyDir(path.join(ROOT, 'workspace'), path.join(OUT, 'workspace'));

// The Node runtime itself: a user must not need to install Node to run this.
const NODE_DIR = path.join(OUT, 'node');
fs.mkdirSync(NODE_DIR, { recursive: true });
fs.copyFileSync(process.execPath, path.join(NODE_DIR, 'node.exe'));
for (const candidate of ['LICENSE', 'LICENSE.txt']) {
  const src = path.join(path.dirname(process.execPath), candidate);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(NODE_DIR, 'LICENSE'));
    break;
  }
}

// Production dependencies only — monaco/react/vite are build-time.
const names = runtimePackageNames();
for (const name of names) {
  const src = path.join(ROOT, 'node_modules', name);
  if (!fs.existsSync(src)) continue;
  const dest = path.join(OUT, 'node_modules', name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  copyDir(src, dest);
}
log(`· runtime packages: ${names.length}`);

// package.json: the packaged app declares only what it runs.
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const shippedPkg = {
  name: pkg.name,
  version: pkg.version,
  private: true,
  type: 'module',
  description: pkg.description,
  main: 'server/bridge.js',
  scripts: { start: 'node server/bridge.js' },
  dependencies: {
    express: pkg.dependencies.express,
    ws: pkg.dependencies.ws,
    'node-pty': pkg.dependencies['node-pty'],
  },
};
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify(shippedPkg, null, 2) + '\n');

// ---------------------------------------------------------------- launcher
fs.writeFileSync(
  path.join(OUT, 'Spid3r Studio.cmd'),
  [
    '@echo off',
    'setlocal',
    'cd /d "%~dp0"',
    'rem Open the UI once the bridge is listening; the bridge is the foreground process.',
    'start "" /b cmd /c "timeout /t 2 >nul & start "" http://127.0.0.1:5178"',
    'echo Spid3r Studio - bridge on http://127.0.0.1:5178',
    'echo Close this window to stop the IDE.',
    '"%~dp0node\\node.exe" "%~dp0server\\bridge.js"',
    'pause',
    '',
  ].join('\r\n'),
  'utf8'
);

fs.writeFileSync(
  path.join(OUT, 'README.txt'),
  [
    'Spid3r Studio — portable build (Windows x64)',
    '',
    'RUN',
    '  Double-click "Spid3r Studio.cmd".',
    '  The IDE opens at http://127.0.0.1:5178 in your default browser.',
    '  Closing the console window stops the bridge.',
    '',
    'FIRST RUN — AI MODELS',
    '  The assistant needs model weights, which are not bundled (they are',
    '  1.1 GB and 3.0 GB). On first launch the IDE opens the model manager:',
    '  choose a model, press Download. Transfers resume if interrupted and',
    '  are SHA-256 verified before they can be loaded.',
    '  Weights live in %LOCALAPPDATA%\\Spid3rIDE\\models and never in this folder.',
    '',
    'REQUIREMENTS',
    '  Node.js is bundled — do not install it separately.',
    '  The Spid3r language toolchain (spid3r on PATH, or SPID3R_BIN) is',
    '  required for language features, running and building .matrix files.',
    '  AI inference itself needs nothing beyond this folder.',
    '',
    'LICENCES',
    '  Qwen2.5-Coder 1.5B: Apache-2.0 (may be redistributed).',
    '  Gemma 3n E2B: Gemma Terms — download only, not redistributed with this',
    '  build; the manifest points at the upstream source.',
    '  llama.cpp: MIT. Node.js: MIT. See THIRD-PARTY-NOTICES.txt.',
    '',
  ].join('\r\n'),
  'utf8'
);

fs.writeFileSync(
  path.join(OUT, 'THIRD-PARTY-NOTICES.txt'),
  [
    'Spid3r Studio — third-party components',
    '',
    `llama.cpp (llama-server, ggml) — MIT`,
    '  https://github.com/ggml-org/llama.cpp',
    '  Bundled as prebuilt Windows x64 CPU binaries in vendor/llama.',
    '',
    'Node.js — MIT',
    '  https://nodejs.org',
    '  Bundled as node/node.exe; full licence text in node/LICENSE.',
    '',
    'Express, ws, node-pty and their transitive dependencies — MIT/BSD/Apache-2.0',
    '  See each package directory under node_modules for its licence file.',
    '',
    'Qwen2.5-Coder 1.5B Instruct (GGUF) — Apache-2.0',
    '  https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF',
    '  Not bundled; downloaded by the user through the model manager.',
    '',
    'Gemma 3n E2B IT (GGUF) — Gemma Terms of Use',
    '  https://ai.google.dev/gemma/terms',
    '  Not bundled and not redistributed. Downloading it means accepting the',
    '  Gemma Terms; redistribution requires the compliance work in plan §4.',
    '',
  ].join('\r\n'),
  'utf8'
);

// ---------------------------------------------------------------- zip
function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

const size = dirSize(OUT);
log(`· package size: ${mb(size)}`);

let zipPath = null;
if (!noZip) {
  zipPath = path.join(OUT_ROOT, `${NAME}.zip`);
  fs.rmSync(zipPath, { force: true });
  log('· compressing');
  run('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Compress-Archive -Path '${OUT}' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`,
  ]);
  log(`· zip: ${path.relative(ROOT, zipPath)} (${mb(fs.statSync(zipPath).size)})`);
}

// ---------------------------------------------------------------- report
const required = [
  'Spid3r Studio.cmd',
  'node/node.exe',
  'dist/index.html',
  'server/bridge.js',
  'vendor/llama/llama-server.exe',
  'models/manifests/models.json',
  'package.json',
];
const missing = required.filter((f) => !fs.existsSync(path.join(OUT, f)));
if (missing.length) throw new Error(`package is missing: ${missing.join(', ')}`);

log('\npackage contents verified:');
for (const f of required) log(`  ✓ ${f}`);
log(`\nready: ${path.relative(ROOT, OUT)}${zipPath ? `\nzip:   ${path.relative(ROOT, zipPath)}` : ''}`);
