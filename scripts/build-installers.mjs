/**
 * Build Windows release deliverables for ANSNEW IDE:
 *   - Native Windows launcher (`ANSNEWIDE.exe`) with embedded multi-res icon
 *   - NSIS installer (`deliverables/ANSNEW-IDE-<ver>-win-x64-setup.exe`)
 *   - Signed MSIX package (`deliverables/ANSNEW-IDE-<ver>-win-x64.msix`)
 *   - Portable ZIP archive (`deliverables/ANSNEW-IDE-<ver>-win-x64-portable.zip`)
 *   - SHA-256 checksums (`deliverables/SHA256SUMS.txt`)
 *
 * Usage:
 *   node scripts/build-installers.mjs [--version 0.2.0] [--target nsis|msix|all] [--skip-build] [--no-zip] [--no-sign]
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
  shouldKeepLlamaEntry,
} from '../server/ai/llama-installer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_ROOT = path.join(ROOT, 'deliverables');
const ASSETS_DIR = path.join(ROOT, 'installer', 'assets');
const MSIX_ASSETS_DIR = path.join(ASSETS_DIR, 'msix');
const LAUNCHER_CS = path.join(ROOT, 'installer', 'launcher', 'Spid3rIDE.cs');
const NSI_SCRIPT = path.join(ROOT, 'installer', 'nsis', 'spid3r-ide.nsi');
const MANIFEST_TMPL = path.join(ROOT, 'installer', 'msix', 'AppxManifest.template.xml');
const STORE_CONFIG_PATH = path.join(ROOT, 'installer', 'msix', 'store-config.json');

function readStoreConfig() {
  try {
    if (fs.existsSync(STORE_CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(STORE_CONFIG_PATH, 'utf8'));
    }
  } catch {
    /* ignore */
  }
  return {
    displayName: 'ANSNEW IDE',
    identityName: 'ANSNEWTECH.ANSNEWIDE',
    publisher: 'CN=087A9974-75CB-44FC-B893-8D3999E5E5E5',
    publisherDisplayName: 'ANSNEW TECH.',
    packageFamilyName: 'ANSNEWTECH.ANSNEWIDE_7gnedkmjvvvj0',
    packageSid: 'S-1-15-2-3530444820-1289321807-3685337911-1260474331-1462988451-2768739580-3567702998',
    storeId: '9N4QWP2205LJ',
  };
}

const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function parseArgs(argv) {
  const opts = {
    version: null,
    target: 'all',
    skipBuild: false,
    skipLlamaDownload: false,
    noZip: false,
    noSign: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--skip-build') opts.skipBuild = true;
    else if (a === '--skip-llama-download') opts.skipLlamaDownload = true;
    else if (a === '--no-zip') opts.noZip = true;
    else if (a === '--no-sign') opts.noSign = true;
    else if (a === '--target' && argv[i + 1]) {
      opts.target = String(argv[++i]).toLowerCase();
    } else if (a.startsWith('--target=')) {
      opts.target = a.slice('--target='.length).toLowerCase();
    } else if (a === '--version' && argv[i + 1]) {
      opts.version = String(argv[++i]);
    } else if (a.startsWith('--version=')) {
      opts.version = a.slice('--version='.length);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!['all', 'nsis', 'msix'].includes(opts.target)) {
    throw new Error(`Invalid --target "${opts.target}" (expected all, nsis, or msix)`);
  }
  return opts;
}

function normalizeVersions(rawVersion) {
  const clean = String(rawVersion || '0.2.0').trim().replace(/^v/i, '');
  const coreMatch = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/.exec(clean);
  if (!coreMatch) {
    throw new Error(`Invalid semantic version "${rawVersion}"`);
  }
  const [, major, minor, patch, rev] = coreMatch;
  return {
    semver: `${major}.${minor}.${patch}`,
    fourPart: `${major}.${minor}.${patch}.${rev ?? '0'}`,
  };
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with code ${res.status}`);
  }
}

function findOnPath(exeName) {
  const res = spawnSync('where.exe', [exeName], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

function findWindowsKitTool(exeName) {
  const onPath = findOnPath(exeName);
  if (onPath) return onPath;

  const kitsBin = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  if (!fs.existsSync(kitsBin)) return null;

  const versions = fs
    .readdirSync(kitsBin, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => {
      const pa = a.split('.').map(Number);
      const pb = b.split('.').map(Number);
      for (let i = 0; i < 4; i += 1) {
        if (pa[i] !== pb[i]) return pb[i] - pa[i];
      }
      return 0;
    });

  for (const ver of versions) {
    for (const arch of ['x64', 'x86']) {
      const candidate = path.join(kitsBin, ver, arch, exeName);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  const fallback = path.join(kitsBin, 'x64', exeName);
  return fs.existsSync(fallback) ? fallback : null;
}

function findMakensis() {
  const onPath = findOnPath('makensis.exe');
  if (onPath) return onPath;
  const candidates = [
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
    'C:\\ProgramData\\chocolatey\\bin\\makensis.exe',
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function findCsc() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) return found;
  return findOnPath('csc.exe');
}

function runtimePackageNames() {
  const json = execFileSync(NPM, ['ls', '--omit=dev', '--json', '--all'], {
    cwd: ROOT,
    shell: process.platform === 'win32',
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

function copyDirFiltered(src, dst, filterFn = () => true) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (!filterFn(srcPath, entry)) continue;
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, dstPath, filterFn);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function ensureIconsReady() {
  const requiredAssets = [
    path.join(ASSETS_DIR, 'spid3r-ide.ico'),
    path.join(ASSETS_DIR, 'tray.ico'),
    path.join(ASSETS_DIR, 'nsis-header.bmp'),
    path.join(ASSETS_DIR, 'nsis-welcome.bmp'),
    path.join(MSIX_ASSETS_DIR, 'StoreLogo.png'),
    path.join(MSIX_ASSETS_DIR, 'Square44x44Logo.png'),
    path.join(MSIX_ASSETS_DIR, 'Square150x150Logo.png'),
    path.join(MSIX_ASSETS_DIR, 'Wide310x150Logo.png'),
    path.join(MSIX_ASSETS_DIR, 'Square310x310Logo.png'),
    path.join(MSIX_ASSETS_DIR, 'SplashScreen.png'),
  ];
  const missing = requiredAssets.filter((f) => !fs.existsSync(f));
  if (missing.length > 0) {
    console.log('· generating missing icon/visual assets via scripts/build-icons.mjs');
    run(process.execPath, [path.join(ROOT, 'scripts', 'build-icons.mjs')], { cwd: ROOT });
  }
}

function compileLauncher(cscExe, versions, outExePath, iconPath, trayIconPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spid3r-csc-'));
  try {
    const asmInfoPath = path.join(tmpDir, 'AssemblyInfo.cs');
    fs.writeFileSync(
      asmInfoPath,
      [
        'using System.Reflection;',
        '[assembly: AssemblyTitle("ANSNEW IDE")]',
        '[assembly: AssemblyDescription("All-in-one IDE for Spid3r Language, AppStudio, and Spid3rWeb")]',
        '[assembly: AssemblyCompany("ANSNEW TECH.")]',
        '[assembly: AssemblyProduct("ANSNEW IDE")]',
        '[assembly: AssemblyCopyright("Copyright (C) ANSNEW TECH.")]',
        `[assembly: AssemblyVersion("${versions.fourPart}")]`,
        `[assembly: AssemblyFileVersion("${versions.fourPart}")]`,
        `[assembly: AssemblyInformationalVersion("${versions.semver}")]`,
        '',
      ].join('\r\n'),
      'utf8'
    );

    run(cscExe, [
      '/nologo',
      '/target:winexe',
      '/platform:x64',
      '/optimize+',
      `/win32icon:${iconPath}`,
      // Compact 4-shape mark used only for the system tray icon (main exe icon stays the company logo).
      `/resource:${trayIconPath},Spid3rIDE.tray.ico`,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      `/out:${outExePath}`,
      LAUNCHER_CS,
      asmInfoPath,
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function stagePayload(stageDir, launcherExePath) {
  console.log(`· staging payload at ${path.relative(ROOT, stageDir)}`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  fs.copyFileSync(launcherExePath, path.join(stageDir, 'ANSNEWIDE.exe'));
  fs.copyFileSync(path.join(ASSETS_DIR, 'spid3r-ide.ico'), path.join(stageDir, 'spid3r-ide.ico'));

  copyDirFiltered(path.join(ROOT, 'dist'), path.join(stageDir, 'dist'));

  copyDirFiltered(path.join(ROOT, 'server'), path.join(stageDir, 'server'), (srcPath, entry) => {
    if (entry.isFile() && srcPath.endsWith(path.join('ai', 'config.local.json'))) return false;
    return true;
  });

  if (fs.existsSync(path.join(ROOT, 'vendor', 'ecosystem'))) {
    copyDirFiltered(path.join(ROOT, 'vendor', 'ecosystem'), path.join(stageDir, 'vendor', 'ecosystem'));
  }
  const llamaSrc = getBundledLlamaDir(ROOT);
  const llamaDst = path.join(stageDir, 'vendor', 'llama');
  if (fs.existsSync(llamaSrc)) {
    copyDirFiltered(llamaSrc, llamaDst, (_srcPath, entry) => {
      if (entry.isDirectory()) return false;
      return shouldKeepLlamaEntry(entry.name, true);
    });
  }
  if (!isLlamaDirValid(llamaDst)) {
    throw new Error(
      `Staged payload is missing required llama.cpp runtime files in ${llamaDst} — run "npm run llama:ensure" first.`
    );
  }
  console.log(`· staged bundled llama.cpp server runtime (${fs.readdirSync(llamaDst).length} files)`);
  if (fs.existsSync(path.join(ROOT, 'ecosystem-index.json'))) {
    fs.copyFileSync(path.join(ROOT, 'ecosystem-index.json'), path.join(stageDir, 'ecosystem-index.json'));
  }
  if (fs.existsSync(path.join(ROOT, 'models', 'manifests'))) {
    copyDirFiltered(path.join(ROOT, 'models', 'manifests'), path.join(stageDir, 'models', 'manifests'));
  }

  copyDirFiltered(path.join(ROOT, 'workspace'), path.join(stageDir, 'workspace'), (_srcPath, entry) => {
    if (entry.name === '.git' || entry.name === '.spid3r-ai' || entry.name === 'node_modules') return false;
    if (entry.name.startsWith('_ai_validate_')) return false;
    return true;
  });

  // Bundled Node.js runtime
  const nodeDir = path.join(stageDir, 'node');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(nodeDir, 'node.exe'));
  for (const candidate of ['LICENSE', 'LICENSE.txt']) {
    const lic = path.join(path.dirname(process.execPath), candidate);
    if (fs.existsSync(lic)) {
      fs.copyFileSync(lic, path.join(nodeDir, 'LICENSE'));
      break;
    }
  }

  // Runtime node_modules only
  const names = runtimePackageNames();
  for (const name of names) {
    const src = path.join(ROOT, 'node_modules', name);
    if (!fs.existsSync(src)) continue;
    copyDirFiltered(src, path.join(stageDir, 'node_modules', name));
  }
  console.log(`· staged ${names.length} runtime packages`);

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
  fs.writeFileSync(path.join(stageDir, 'package.json'), JSON.stringify(shippedPkg, null, 2) + '\n', 'utf8');

  fs.writeFileSync(
    path.join(stageDir, 'README.txt'),
    [
      'ANSNEW IDE — Windows x64',
      '',
      'LAUNCH',
      '  Double-click ANSNEWIDE.exe (or use the Start Menu / Desktop shortcut).',
      '  All user data, models, SDKs, projects, and workspaces live cleanly under',
      '  %LOCALAPPDATA%\\ANSNEWIDE\\ so the application directory stays read-only safe.',
      '',
      'REQUIREMENTS',
      '  Node.js 22 runtime is bundled in node\\node.exe.',
      '  Optional Spid3r language compiler (spid3r.exe) can be installed directly inside the IDE.',
      '',
    ].join('\r\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(stageDir, 'THIRD-PARTY-NOTICES.txt'),
    [
      'ANSNEW IDE — Third-Party Notices',
      '',
      'Node.js — MIT (https://nodejs.org)',
      'Monaco Editor — MIT (https://microsoft.github.io/monaco-editor/)',
      'xterm.js — MIT (https://xtermjs.org/)',
      'Express, ws, node-pty — see node_modules/<pkg> for license files',
      '',
    ].join('\r\n'),
    'utf8'
  );
}

function cleanWinPsEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key];
  }
  return env;
}

function getSigningMaterial(tmpDir, storeConfig) {
  const b64 = String(process.env.WINDOWS_CERT_BASE64 || '').trim();
  const password = String(process.env.WINDOWS_CERT_PASSWORD || '').trim();
  const defaultPublisher = storeConfig.publisher || 'CN=087A9974-75CB-44FC-B893-8D3999E5E5E5';
  if (b64) {
    const pfxPath = path.join(tmpDir, 'release-signing.pfx');
    fs.writeFileSync(pfxPath, Buffer.from(b64, 'base64'));
    const publisher = String(process.env.WINDOWS_CERT_SUBJECT || defaultPublisher).trim();
    return { pfxPath, password, publisher, thumbprint: null, isSelfSigned: false, cerPath: null };
  }

  const publisher = String(process.env.WINDOWS_CERT_SUBJECT || defaultPublisher).trim();
  const pfxPath = path.join(tmpDir, 'selfsigned-signing.pfx');
  const cerPath = path.join(OUT_ROOT, 'ANSNEW-IDE-SelfSigned.cer');
  const genPass = crypto.randomBytes(16).toString('hex');
  const psPath = path.join(tmpDir, 'make-selfsigned.ps1');
  const esc = (s) => s.replace(/'/g, "''");

  fs.writeFileSync(
    psPath,
    '\ufeff' +
      [
        "$ErrorActionPreference = 'Stop'",
        "if (-not (Get-PSDrive -Name Cert -ErrorAction SilentlyContinue)) { New-PSDrive -Name Cert -PSProvider Certificate -Root '' | Out-Null }",
        `$cert = New-SelfSignedCertificate -Type Custom -Subject '${esc(publisher)}' -KeyUsage DigitalSignature -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}') -CertStoreLocation 'Cert:\\CurrentUser\\My' -NotAfter (Get-Date).AddYears(3)`,
        `$pwd = ConvertTo-SecureString -String '${esc(genPass)}' -Force -AsPlainText`,
        `Export-PfxCertificate -Cert $cert -FilePath '${esc(pfxPath)}' -Password $pwd | Out-Null`,
        `Export-Certificate -Cert $cert -FilePath '${esc(cerPath)}' | Out-Null`,
        'Write-Output $cert.Thumbprint',
      ].join('\r\n'),
    'utf8'
  );

  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psPath],
    { encoding: 'utf8', env: cleanWinPsEnv() }
  );
  if (res.status !== 0) {
    throw new Error(`Failed creating self-signed certificate:\n${res.stdout}\n${res.stderr}`);
  }
  const thumbprint = res.stdout.trim().split(/\r?\n/).pop().trim();
  return { pfxPath, password: genPass, publisher, thumbprint, isSelfSigned: true, cerPath };
}

function cleanupTempCert(thumbprint) {
  if (!thumbprint) return;
  spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-Item "Cert:\\CurrentUser\\My\\${thumbprint}" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue`,
    ],
    { stdio: 'ignore', env: cleanWinPsEnv() }
  );
}

function signBinary(signtoolExe, filePath, signing) {
  const args = ['sign', '/fd', 'SHA256', '/f', signing.pfxPath];
  if (signing.password) args.push('/p', signing.password);
  args.push('/d', 'ANSNEW IDE', '/du', 'https://github.com/needyamin/ansnew-ide');
  if (!signing.isSelfSigned) {
    args.push('/tr', 'http://timestamp.digicert.com', '/td', 'SHA256');
  }
  args.push(filePath);
  run(signtoolExe, args);
}

function verifySignature(filePath, expectedPublisher) {
  const esc = (s) => s.replace(/'/g, "''");
  const res = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$sig = Get-AuthenticodeSignature '${esc(filePath)}'; if (-not $sig.SignerCertificate) { throw 'Missing signature' }; if ($sig.Status -eq 'HashMismatch' -or $sig.Status -eq 'NotSigned') { throw ('Invalid signature status: ' + $sig.Status) }; Write-Output ($sig.Status.ToString() + ' | ' + $sig.SignerCertificate.Subject)`,
    ],
    { encoding: 'utf8', env: cleanWinPsEnv() }
  );
  if (res.status !== 0) {
    throw new Error(`Signature check failed for ${filePath}:\n${res.stdout}\n${res.stderr}`);
  }
  const summary = res.stdout.trim();
  if (!summary.includes(expectedPublisher)) {
    throw new Error(`Signer mismatch for ${filePath}: got "${summary}", expected "${expectedPublisher}"`);
  }
  console.log(`  ✓ signature verified (${path.basename(filePath)}): ${summary}`);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('scripts/build-installers.mjs must run on Windows');
  }

  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const storeConfig = readStoreConfig();
  const versions = normalizeVersions(opts.version || pkg.version);

  const cscExe = findCsc();
  if (!cscExe) throw new Error('Could not find csc.exe (.NET Framework 4.x compiler)');

  const needNsis = opts.target === 'all' || opts.target === 'nsis';
  const needMsix = opts.target === 'all' || opts.target === 'msix';

  const makensisExe = needNsis ? findMakensis() : null;
  if (needNsis && !makensisExe) {
    throw new Error('Could not find makensis.exe (install NSIS or add it to PATH)');
  }

  const makeappxExe = needMsix ? findWindowsKitTool('makeappx.exe') : null;
  if (needMsix && !makeappxExe) {
    throw new Error('Could not find makeappx.exe (Windows 10/11 SDK required for MSIX)');
  }

  const signtoolExe = !opts.noSign ? findWindowsKitTool('signtool.exe') : null;
  if (needMsix && !opts.noSign && !signtoolExe) {
    throw new Error('Could not find signtool.exe (Windows 10/11 SDK required to sign MSIX)');
  }

  ensureIconsReady();

  const bundledLlamaDir = getBundledLlamaDir(ROOT);
  if (!isLlamaDirValid(bundledLlamaDir)) {
    if (opts.skipLlamaDownload) {
      throw new Error(
        `vendor/llama is missing required llama.cpp server files (${bundledLlamaDir}) and --skip-llama-download was set.`
      );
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
    run(NPM, ['run', 'build'], { cwd: ROOT, shell: true });
  }
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('dist/index.html is missing — run without --skip-build');
  }

  fs.mkdirSync(OUT_ROOT, { recursive: true });
  const stageDir = path.join(OUT_ROOT, 'stage-win-x64');
  const msixStageDir = path.join(OUT_ROOT, 'msix-stage');
  const tmpSignDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spid3r-sign-'));
  let signing = null;

  try {
    if (!opts.noSign && signtoolExe) {
      console.log('· preparing code signing certificate');
      signing = getSigningMaterial(tmpSignDir, storeConfig);
    }

    const compiledExe = path.join(tmpSignDir, 'ANSNEWIDE.exe');
    console.log(`· compiling native Windows launcher (v${versions.fourPart})`);
    compileLauncher(
      cscExe,
      versions,
      compiledExe,
      path.join(ASSETS_DIR, 'spid3r-ide.ico'),
      path.join(ASSETS_DIR, 'tray.ico')
    );
    if (signing && signtoolExe) {
      signBinary(signtoolExe, compiledExe, signing);
    }

    stagePayload(stageDir, compiledExe);

    // Smoke-check staged launcher CLI health gate
    run(path.join(stageDir, 'ANSNEWIDE.exe'), ['--check'], { cwd: stageDir });
    console.log('  ✓ ANSNEWIDE.exe --check passed');

    const releaseFiles = [];
    if (signing?.cerPath && fs.existsSync(signing.cerPath)) {
      releaseFiles.push(signing.cerPath);
    }

    if (needNsis) {
      const nsisOut = path.join(OUT_ROOT, `ANSNEW-IDE-${versions.semver}-win-x64-setup.exe`);
      fs.rmSync(nsisOut, { force: true });
      console.log(`· building NSIS installer -> ${path.relative(ROOT, nsisOut)}`);
      run(makensisExe, [
        `/DAPP_VERSION=${versions.semver}`,
        `/DAPP_VERSION_4=${versions.fourPart}`,
        `/DSTAGE_DIR=${stageDir}`,
        `/DOUT_FILE=${nsisOut}`,
        `/DASSETS_DIR=${ASSETS_DIR}`,
        NSI_SCRIPT,
      ]);
      if (signing && signtoolExe) {
        signBinary(signtoolExe, nsisOut, signing);
        verifySignature(nsisOut, signing.publisher);
      }
      releaseFiles.push(nsisOut);
    }

    if (needMsix) {
      const msixOut = path.join(OUT_ROOT, `ANSNEW-IDE-${versions.semver}-win-x64.msix`);
      fs.rmSync(msixOut, { force: true });
      fs.rmSync(msixStageDir, { recursive: true, force: true });
      copyDirFiltered(stageDir, msixStageDir);
      copyDirFiltered(MSIX_ASSETS_DIR, path.join(msixStageDir, 'Assets'));

      const publisher = signing?.publisher || storeConfig.publisher || 'CN=087A9974-75CB-44FC-B893-8D3999E5E5E5';
      const tmpl = fs.readFileSync(MANIFEST_TMPL, 'utf8');
      const manifestXml = tmpl
        .replaceAll('{{VERSION_4}}', versions.fourPart)
        .replaceAll('{{PUBLISHER}}', publisher)
        .replaceAll('{{APP_VERSION}}', versions.semver);
      fs.writeFileSync(path.join(msixStageDir, 'AppxManifest.xml'), manifestXml, 'utf8');

      console.log(`· packing MSIX package -> ${path.relative(ROOT, msixOut)}`);
      run(makeappxExe, ['pack', '/d', msixStageDir, '/p', msixOut, '/o']);

      if (signing && signtoolExe) {
        signBinary(signtoolExe, msixOut, signing);
        verifySignature(msixOut, publisher);
      }
      releaseFiles.push(msixOut);
    }

    if (!opts.noZip) {
      const zipOut = path.join(OUT_ROOT, `ANSNEW-IDE-${versions.semver}-win-x64-portable.zip`);
      fs.rmSync(zipOut, { force: true });
      console.log(`· compressing portable ZIP -> ${path.relative(ROOT, zipOut)}`);
      run(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${zipOut}' -CompressionLevel Optimal -Force`,
        ],
        { env: cleanWinPsEnv() }
      );
      releaseFiles.push(zipOut);
    }

    const sumsPath = path.join(OUT_ROOT, 'SHA256SUMS.txt');
    const lines = releaseFiles.map((f) => `${sha256File(f)}  ${path.basename(f)}`);
    fs.writeFileSync(sumsPath, lines.join('\n') + '\n', 'utf8');

    console.log('\nRelease deliverables ready:');
    for (const f of [...releaseFiles, sumsPath]) {
      const sizeMb = (fs.statSync(f).size / 1e6).toFixed(2);
      console.log(`  ✓ ${path.relative(ROOT, f)} (${sizeMb} MB)`);
    }
  } finally {
    if (signing?.thumbprint) {
      cleanupTempCert(signing.thumbprint);
    }
    fs.rmSync(tmpSignDir, { recursive: true, force: true });
  }
}

await main();
