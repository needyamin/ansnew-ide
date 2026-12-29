/**
 * Spid3r Ecosystem Manager — AppStudio + Spid3rWeb + Workspace Switching.
 *
 * Manages:
 *   1. Active workspace switching between default `workspace/` and `projects/<slug>/`
 *   2. 5-mode project scaffolding (mobile, native, web, combined, blank)
 *   3. `SPID3R_PATH` / `APPSTUDIO_HOME` / `SPID3R_DB_DRIVER` env injection
 *   4. AppStudio CLI (`studio.mt`) & Spid3rWeb Magic CLI (`magic`) execution
 *   5. Managed Web (`server.mt`) and Mobile/Web PWA preview servers
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createSdkManager } from './sdk-manager.js';
import { buildManagedPathEnv, resolveSpid3rBin, runSpid3rBuffered } from './spid3r-bin.js';
import { createStorageManager, getInsideIdeDataRoot } from './storage-manager.js';
import { adoptDiscoveredModel, discoverExternalModels } from './ai/model-discovery.js';
import { getModelsDir, loadManifest } from './ai/models.js';

export function createEcosystemManager({ projectRoot, defaultWorkspaceRoot }) {
  const projectsOverride = String(process.env.SPID3R_PROJECTS_DIR || '').trim();
  const PROJECTS_ROOT = projectsOverride ? path.resolve(projectsOverride) : path.join(projectRoot, 'projects');
  const PROJECT_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,48}$/;
  const storageManager = createStorageManager({ projectRoot });
  const sdkManager = createSdkManager({ projectRoot });
  const getAppStudioSdk = () => sdkManager.resolveSdk('appstudio').path;
  const getSpid3rWebSdk = () => sdkManager.resolveSdk('spid3r_web').path;

  let activeWorkspaceRoot = defaultWorkspaceRoot;
  /** External folders opened through the folder picker, most recent first. */
  let recentFolders = [];

  /**
   * The selected workspace used to live only in memory, so every bridge restart
   * silently fell back to the default workspace while the browser still held
   * the previous slug in localStorage. The client then switched the server back
   * after its first render, leaving the file tree, root path and terminal on the
   * old workspace until a manual reload. Persisting the choice here keeps
   * `/api/info`, `/api/ecosystem/status` and every workspace-scoped endpoint in
   * agreement from the very first request after a restart.
   */
  const workspaceStateFile = path.join(getInsideIdeDataRoot(projectRoot), 'workspace-state.json');

  function readPersistedState() {
    try {
      const parsed = JSON.parse(readFileSync(workspaceStateFile, 'utf8'));
      if (Array.isArray(parsed?.recentFolders)) {
        const cleaned = [];
        for (const item of parsed.recentFolders) {
          if (typeof item !== 'string') continue;
          const resolved = resolveOpenableWorkspaceDir(item);
          if (!resolved || cleaned.some((p) => samePath(p, resolved))) continue;
          cleaned.push(resolved);
          if (cleaned.length >= 12) break;
        }
        recentFolders = cleaned;
      }
      const saved = typeof parsed?.activeWorkspace === 'string' ? parsed.activeWorkspace.trim() : '';
      return saved ? resolveOpenableWorkspaceDir(saved) : null;
    } catch {
      return null;
    }
  }

  function persistWorkspaceState(root) {
    try {
      mkdirSync(path.dirname(workspaceStateFile), { recursive: true });
      writeFileSync(
        workspaceStateFile,
        JSON.stringify({ activeWorkspace: root, recentFolders }, null, 2) + '\n',
        'utf8'
      );
    } catch {
      /* best-effort: a read-only data dir must not break workspace switching */
    }
  }

  const restoredWorkspace = readPersistedState();
  if (restoredWorkspace) activeWorkspaceRoot = restoredWorkspace;

  /** Managed background preview/web servers keyed by `'web' | 'mobile-preview'`. */
  const servers = {
    web: null,
    'mobile-preview': null,
  };

  function realpathNearest(target) {
    let current = target;
    const tail = [];
    for (let i = 0; i < 64; i += 1) {
      try {
        const real = realpathSync.native ? realpathSync.native(current) : realpathSync(current);
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return target;
        tail.push(path.basename(current));
        current = parent;
      }
    }
    return target;
  }

  function samePath(a, b) {
    const na = process.platform === 'win32' ? path.resolve(a).toLowerCase() : path.resolve(a);
    const nb = process.platform === 'win32' ? path.resolve(b).toLowerCase() : path.resolve(b);
    return na === nb;
  }

  /** Returns the relative path when `child` is strictly inside `parent`, else null. */
  function relativeInside(parent, child) {
    const p = process.platform === 'win32' ? path.resolve(parent).toLowerCase() : path.resolve(parent);
    const c = process.platform === 'win32' ? path.resolve(child).toLowerCase() : path.resolve(child);
    const rel = path.relative(p, c);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel;
  }

  /**
   * A workspace can be the managed default workspace, a managed project under
   * `projects/`, or any existing folder the user explicitly picks from the
   * Open Folder dialog (normal IDE behaviour, like VS Code). Drive and
   * filesystem roots are never accepted: opening a whole disk would turn file
   * indexing, search and watching into a machine-wide scan.
   */
  function resolveOpenableWorkspaceDir(targetDir) {
    const raw = typeof targetDir === 'string' ? targetDir.trim() : '';
    if (!raw || !path.isAbsolute(raw) || raw.includes('\0')) return null;
    if (/^[a-zA-Z]:(?![\\/])/.test(raw)) return null;
    let resolved;
    try {
      resolved = realpathNearest(path.resolve(raw));
    } catch {
      return null;
    }
    if (samePath(resolved, path.parse(resolved).root)) return null;
    try {
      if (!statSync(resolved).isDirectory()) return null;
    } catch {
      return null;
    }
    return resolved;
  }

  /** True for the default workspace root or a top-level managed project folder. */
  function isManagedWorkspaceDir(resolved) {
    if (samePath(resolved, realpathNearest(defaultWorkspaceRoot))) return true;
    const rel = relativeInside(realpathNearest(PROJECTS_ROOT), resolved);
    if (!rel) return false;
    return rel.split(path.sep).filter(Boolean).length === 1;
  }

  /** Rejects invalid slugs instead of silently coercing them to another project. */
  function requireProjectSlug(raw, actionLabel) {
    const slug = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!slug || !PROJECT_SLUG_PATTERN.test(slug)) {
      throw new Error(`Invalid project folder name for ${actionLabel}: "${String(raw ?? '')}".`);
    }
    return slug;
  }

  function sanitizeSlug(raw) {
    const cleaned = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 48);
    if (!cleaned || !/^[a-z0-9][a-z0-9._-]{0,48}$/.test(cleaned)) {
      return 'my-spid3r-app';
    }
    return cleaned;
  }

  function buildBundleId(slug, fallback = 'spid3rapp') {
    let seg = String(slug || '').toLowerCase().replace(/[^a-z0-9]/g, '') || fallback;
    if (/^[0-9]/.test(seg)) seg = `app${seg}`;
    return `com.spid3r.${seg}`;
  }

  function defaultNameForMode(mode) {
    switch (mode) {
      case 'mobile':
        return 'Mobile App';
      case 'native':
        return 'Native Studio App';
      case 'web':
        return 'Spid3rWeb Site';
      case 'combined':
        return 'Spid3r Full Ecosystem';
      case 'blank':
        return 'Blank Workspace';
      default:
        return 'Spid3r App';
    }
  }

  function assertInsideProjects(targetDir) {
    const realRoot = realpathNearest(PROJECTS_ROOT);
    const realDest = realpathNearest(targetDir);
    const rel = path.relative(realRoot, realDest);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('project path escapes projects directory');
    }
    return realDest;
  }

  function getWorkspaceRoot() {
    return activeWorkspaceRoot;
  }

  function setWorkspaceRoot(absDir) {
    const allowed = resolveOpenableWorkspaceDir(absDir);
    if (!allowed) {
      throw new Error('Refusing to switch workspace to an invalid folder.');
    }
    activeWorkspaceRoot = allowed;
    persistWorkspaceState(allowed);
  }

  function buildSpid3rEnv(wsRoot = activeWorkspaceRoot) {
    const appStudioSdk = getAppStudioSdk();
    const spid3rWebSdk = getSpid3rWebSdk();
    const candidates = [
      wsRoot,
      path.join(wsRoot, 'vendor'),
      path.join(wsRoot, 'app'),
      path.join(wsRoot, 'app', 'vendor'),
      path.join(wsRoot, 'web'),
      path.join(appStudioSdk, 'frameworks'),
      appStudioSdk,
      spid3rWebSdk,
      ...(process.env.SPID3R_PATH ? process.env.SPID3R_PATH.split(path.delimiter) : []),
    ];
    const seen = new Set();
    const resolved = [];
    for (const c of candidates) {
      if (!c) continue;
      const norm = path.resolve(c);
      if (seen.has(norm)) continue;
      if (existsSync(norm)) {
        seen.add(norm);
        resolved.push(norm);
      }
    }
    return {
      ...buildManagedPathEnv(),
      SPID3R_PATH: resolved.join(path.delimiter),
      APPSTUDIO_HOME: process.env.APPSTUDIO_HOME || appStudioSdk,
      SPID3R_DB_DRIVER: process.env.SPID3R_DB_DRIVER || 'sqlite',
    };
  }

  async function readJsonSafe(file) {
    try {
      const txt = await fs.readFile(file, 'utf8');
      return JSON.parse(txt);
    } catch {
      return null;
    }
  }

  async function detectProjectMeta(dir) {
    const resolvedDir = realpathNearest(path.resolve(dir));
    const isDefault = samePath(resolvedDir, realpathNearest(defaultWorkspaceRoot));
    const isManaged = isManagedWorkspaceDir(resolvedDir);
    const isExternal = !isManaged;
    const folderName = path.basename(resolvedDir) || resolvedDir;
    // External folders have no managed slug on disk. A deterministic hash keeps
    // the same folder mapped to the same session/localeStorage key across
    // restarts and avoids colliding with a managed project of the same name.
    const externalSlug = () => {
      const key = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
      return `external-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 10)}`;
    };
    const slug = isDefault ? 'default' : isManaged ? folderName : externalSlug();
    const eco = await readJsonSafe(path.join(resolvedDir, 'ecosystem.json'));
    const studio = await readJsonSafe(path.join(resolvedDir, 'studio.json'));
    const hasStudioRoot = existsSync(path.join(resolvedDir, 'studio.json'));
    const hasStudioSub = existsSync(path.join(resolvedDir, 'app', 'studio.json'));
    const hasWebRoot = existsSync(path.join(resolvedDir, 'server.mt')) && existsSync(path.join(resolvedDir, 'routes'));
    const hasWebSub = existsSync(path.join(resolvedDir, 'web', 'server.mt')) && existsSync(path.join(resolvedDir, 'web', 'routes'));

    const hasAppStudio = Boolean(eco?.appDir || hasStudioRoot || hasStudioSub);
    const hasSpid3rWeb = Boolean(eco?.webDir || hasWebRoot || hasWebSub);

    const validModes = new Set(['mobile', 'native', 'web', 'combined', 'blank', 'workspace']);
    let mode = validModes.has(eco?.mode) ? eco.mode : null;
    if (!mode) {
      if (hasStudioSub && hasWebSub) mode = 'combined';
      else if (hasWebRoot) mode = 'web';
      else if (hasStudioRoot) mode = studio?.targets?.includes('android') || studio?.targets?.includes('ios') ? 'mobile' : 'native';
      else if (isDefault) mode = 'workspace';
      else mode = 'blank';
    }
    if (!isDefault && mode === 'workspace') mode = 'blank';

    const appDir = eco?.appDir ?? (hasStudioSub ? 'app' : hasStudioRoot ? '.' : null);
    const webDir = eco?.webDir ?? (hasWebSub ? 'web' : hasWebRoot ? '.' : null);
    const name = eco?.name || studio?.name || (isDefault ? 'Default Workspace' : folderName);
    const targets = eco?.targets || studio?.targets || [];

    return {
      slug,
      name,
      mode,
      path: resolvedDir,
      hasAppStudio,
      hasSpid3rWeb,
      appDir,
      webDir,
      targets,
      isDefault,
      isExternal,
    };
  }

  async function listProjects() {
    const list = [await detectProjectMeta(defaultWorkspaceRoot)];
    await fs.mkdir(PROJECTS_ROOT, { recursive: true }).catch(() => {});
    try {
      const entries = await fs.readdir(PROJECTS_ROOT, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        list.push(await detectProjectMeta(path.join(PROJECTS_ROOT, e.name)));
      }
    } catch {
      /* empty */
    }
    return list;
  }

  async function copyDirFiltered(src, dst, skipNames = new Set(['.git', 'node_modules', 'build'])) {
    if (!existsSync(src)) return;
    const st = await fs.stat(src);
    if (st.isDirectory()) {
      await fs.mkdir(dst, { recursive: true });
      const entries = await fs.readdir(src);
      for (const entry of entries) {
        if (skipNames.has(entry)) continue;
        await copyDirFiltered(path.join(src, entry), path.join(dst, entry), skipNames);
      }
    } else {
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.copyFile(src, dst);
    }
  }

  function renderVars(tmpl, vars) {
    let out = tmpl;
    for (const [k, v] of Object.entries(vars)) {
      out = out.split(`{{${k}}}`).join(String(v));
    }
    return out;
  }

  async function vendorStudioRuntime(destDir) {
    const appStudioSdk = getAppStudioSdk();
    const studioDest = path.join(destDir, 'vendor', 'studio');
    await copyDirFiltered(path.join(appStudioSdk, 'frameworks', 'studio'), studioDest);
    await fs.mkdir(path.join(destDir, 'targets'), { recursive: true });
    await fs.copyFile(
      path.join(appStudioSdk, 'frameworks', 'targets', 'host.html'),
      path.join(destDir, 'targets', 'host.html')
    );
  }

  async function scaffoldMobile(destDir, { name, slug }) {
    await fs.mkdir(destDir, { recursive: true });
    await fs.mkdir(path.join(destDir, 'storage'), { recursive: true });
    await fs.mkdir(path.join(destDir, 'assets'), { recursive: true });
    await vendorStudioRuntime(destDir);

    const bundleId = buildBundleId(slug, 'mobileapp');
    const vars = {
      APP_NAME: name,
      BUNDLE_ID: bundleId,
      APP_DIR: '.',
    };

    const starterDir = path.join(getAppStudioSdk(), 'frameworks', 'templates', 'starter');
    const mainTmpl = await fs.readFile(path.join(starterDir, 'main.mt.tmpl'), 'utf8');
    const readmeTmpl = await fs.readFile(path.join(starterDir, 'README.md.tmpl'), 'utf8');
    await fs.writeFile(path.join(destDir, 'main.mt'), renderVars(mainTmpl, vars), 'utf8');
    await fs.writeFile(path.join(destDir, 'README.md'), renderVars(readmeTmpl, vars), 'utf8');

    const mvcPairs = [
      ['mvc/app.mt.tmpl', 'app.mt'],
      ['mvc/config/AppConfig.mt.tmpl', 'config/AppConfig.mt'],
      ['mvc/models/Item.mt.tmpl', 'models/Item.mt'],
      ['mvc/repositories/ItemRepository.mt.tmpl', 'repositories/ItemRepository.mt'],
      ['mvc/services/ItemService.mt.tmpl', 'services/ItemService.mt'],
      ['mvc/controllers/ItemController.mt.tmpl', 'controllers/ItemController.mt'],
      ['mvc/views/HomeView.mt.tmpl', 'views/HomeView.mt'],
      ['mvc/components/ItemRow.mt.tmpl', 'components/ItemRow.mt'],
      ['mvc/tests/unit_test.mt.tmpl', 'tests/unit_test.mt'],
    ];

    for (const [srcRel, dstRel] of mvcPairs) {
      const raw = await fs.readFile(path.join(starterDir, srcRel), 'utf8');
      let rendered = renderVars(raw, vars);
      if (dstRel === 'app.mt') {
        rendered = rendered.replace('.data_dir("./storage")', '.data_dir("storage")');
      }
      if (dstRel === 'views/HomeView.mt') {
        rendered = rendered.replace(
          /(ui\.navbar\([^\n]*\n)/,
          '$1        ui.spacer(8),\n        ui.card_text("Mobile App — Android & iOS", "AppStudio Mobile SDK · Gradle & SwiftPM"),\n'
        );
      }
      const outPath = path.join(destDir, dstRel);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, rendered, 'utf8');
    }

    await fs.writeFile(
      path.join(destDir, 'studio.json'),
      JSON.stringify(
        {
          name,
          bundleID: bundleId,
          version: '0.1.0',
          entry: 'main.mt',
          architecture: 'mvc',
          targets: ['android', 'ios'],
        },
        null,
        2
      ) + '\n',
      'utf8'
    );
  }

  async function scaffoldNative(destDir, { name, slug }) {
    const demoSrc = path.join(getAppStudioSdk(), 'examples', 'demo');
    await copyDirFiltered(demoSrc, destDir);
    await fs.mkdir(path.join(destDir, 'storage'), { recursive: true });
    await vendorStudioRuntime(destDir);

    const bundleId = buildBundleId(slug, 'nativeapp');
    const cfgPath = path.join(destDir, 'config', 'AppConfig.mt');
    if (existsSync(cfgPath)) {
      let cfg = await fs.readFile(cfgPath, 'utf8');
      cfg = cfg.replace('"Studio Demo"', JSON.stringify(name));
      cfg = cfg.replace('"sh.appstudio.demo"', JSON.stringify(bundleId));
      cfg = cfg.replace('"workspace/demo/storage"', '"storage"');
      await fs.writeFile(cfgPath, cfg, 'utf8');
    }

    await fs.writeFile(
      path.join(destDir, 'studio.json'),
      JSON.stringify(
        {
          name,
          bundleID: bundleId,
          version: '1.0.0',
          entry: 'main.mt',
          architecture: 'mvc',
          targets: ['desktop', 'web'],
        },
        null,
        2
      ) + '\n',
      'utf8'
    );
  }

  async function scaffoldWeb(destDir, { name }) {
    await copyDirFiltered(getSpid3rWebSdk(), destDir, new Set(['.git', 'node_modules', 'storage']));
    for (const dir of ['storage/app', 'storage/database', 'storage/framework/cache', 'storage/logs']) {
      await fs.mkdir(path.join(destDir, dir), { recursive: true });
    }
    const iniExample = path.join(destDir, 'spid3r.ini.example');
    if (existsSync(iniExample)) {
      await fs.copyFile(iniExample, path.join(destDir, 'spid3r.ini'));
    }
    const envExample = path.join(destDir, '.env.example');
    if (existsSync(envExample)) {
      let envTxt = await fs.readFile(envExample, 'utf8');
      const key = crypto.randomBytes(32).toString('hex');
      envTxt = envTxt.replace(/^APP_NAME=.*$/m, `APP_NAME="${name.replace(/"/g, '')}"`);
      if (/^APP_KEY=.*$/m.test(envTxt)) {
        envTxt = envTxt.replace(/^APP_KEY=.*$/m, `APP_KEY=${key}`);
      } else {
        envTxt += `\nAPP_KEY=${key}\n`;
      }
      await fs.writeFile(path.join(destDir, '.env'), envTxt, 'utf8');
    }
  }

  async function scaffoldProject({ mode, name, overwrite = false }) {
    const validModes = new Set(['mobile', 'native', 'web', 'combined', 'blank']);
    const chosenMode = validModes.has(mode) ? mode : 'blank';
    const displayName = String(name || '').trim() || defaultNameForMode(chosenMode);
    const slug = sanitizeSlug(displayName);
    await fs.mkdir(PROJECTS_ROOT, { recursive: true });
    const dest = path.join(PROJECTS_ROOT, slug);
    assertInsideProjects(dest);

    if (existsSync(dest)) {
      if (!overwrite) {
        const err = new Error(`Project "${slug}" already exists. Choose a different folder name or enable overwrite.`);
        err.statusCode = 409;
        throw err;
      }
      await stopAllEcosystemServers();
      await fs.rm(dest, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } else {
      await stopAllEcosystemServers();
    }
    await fs.mkdir(dest, { recursive: true });

    let openFiles = [];
    let activeFile = null;
    const appSdkInfo = sdkManager.resolveSdk('appstudio');
    const webSdkInfo = sdkManager.resolveSdk('spid3r_web');
    let ecoMeta = {
      name: displayName,
      slug,
      mode: chosenMode,
      sdkVersions: {
        appstudio: appSdkInfo.version,
        spid3r_web: webSdkInfo.version,
      },
    };

    if (chosenMode === 'mobile') {
      await scaffoldMobile(dest, { name: displayName, slug });
      ecoMeta = { ...ecoMeta, appDir: '.', targets: ['android', 'ios'] };
      openFiles = ['app.mt', 'views/HomeView.mt', 'studio.json'];
      activeFile = 'app.mt';
    } else if (chosenMode === 'native') {
      await scaffoldNative(dest, { name: displayName, slug });
      ecoMeta = { ...ecoMeta, appDir: '.', targets: ['desktop', 'web'] };
      openFiles = ['app.mt', 'main.mt', 'views/HomeView.mt'];
      activeFile = 'app.mt';
    } else if (chosenMode === 'web') {
      await scaffoldWeb(dest, { name: displayName });
      ecoMeta = { ...ecoMeta, webDir: '.', webPort: 8000 };
      openFiles = ['routes/web.mt', 'app/Controllers/HomeController.mt', 'examples/task-api/main.mt', 'server.mt'];
      activeFile = 'routes/web.mt';
    } else if (chosenMode === 'combined') {
      const appSub = path.join(dest, 'app');
      const webSub = path.join(dest, 'web');
      await scaffoldNative(appSub, { name: `${displayName} App`, slug: `${slug}-app` });
      await scaffoldWeb(webSub, { name: `${displayName} Web` });
      ecoMeta = {
        ...ecoMeta,
        appDir: 'app',
        webDir: 'web',
        targets: ['android', 'ios', 'desktop', 'web'],
        webPort: 8000,
      };
      await fs.writeFile(
        path.join(dest, 'README.md'),
        `# ${displayName} — Unified Spid3r Ecosystem\n\n` +
          `- \`app/\`: AppStudio cross-platform app (Android APK, iOS IPA, Native Desktop, Web PWA)\n` +
          `- \`web/\`: Spid3rWeb v2.0 full-stack website, REST API, ORM & Magic CLI\n`,
        'utf8'
      );
      openFiles = ['app/app.mt', 'web/routes/web.mt', 'web/server.mt', 'README.md'];
      activeFile = 'app/app.mt';
    } else {
      await fs.writeFile(
        path.join(dest, 'spider.toml'),
        `[package]\nname = "${slug}"\nversion = "0.1.0"\nentry = "main.mt"\n`,
        'utf8'
      );
      await fs.writeFile(
        path.join(dest, 'main.mt'),
        `// main.mt — ${displayName}\n\nfn main() -> int {\n    println("Hello from ${displayName}!");\n    return 0;\n}\n`,
        'utf8'
      );
      openFiles = ['main.mt'];
      activeFile = 'main.mt';
    }

    await fs.writeFile(path.join(dest, 'ecosystem.json'), JSON.stringify(ecoMeta, null, 2) + '\n', 'utf8');
    setWorkspaceRoot(dest);

    return {
      ok: true,
      workspace: dest,
      project: await detectProjectMeta(dest),
      openFiles,
      activeFile,
    };
  }

  async function selectProject(slug) {
    await stopAllEcosystemServers();
    const rawSlug = typeof slug === 'string' ? slug.trim() : '';
    if (!rawSlug || rawSlug.toLowerCase() === 'default') {
      await fs.mkdir(defaultWorkspaceRoot, { recursive: true }).catch(() => {});
      setWorkspaceRoot(defaultWorkspaceRoot);
      const defaultEntry = ['hello.mt', 'hello.matrix'].find((f) => existsSync(path.join(defaultWorkspaceRoot, f)));
      const openFiles = defaultEntry ? [defaultEntry] : [];
      return {
        ok: true,
        workspace: defaultWorkspaceRoot,
        project: await detectProjectMeta(defaultWorkspaceRoot),
        openFiles,
        activeFile: openFiles[0] || null,
      };
    }

    const cleanSlug = requireProjectSlug(rawSlug, 'select');
    const dest = path.join(PROJECTS_ROOT, cleanSlug);
    assertInsideProjects(dest);
    if (!existsSync(dest)) {
      throw new Error(`Project "${cleanSlug}" does not exist.`);
    }
    setWorkspaceRoot(dest);
    const meta = await detectProjectMeta(dest);

    let openFiles = [];
    if (meta.mode === 'combined') openFiles = ['app/app.mt', 'web/routes/web.mt'];
    else if (meta.mode === 'web') openFiles = ['routes/web.mt', 'server.mt'];
    else if (meta.mode === 'mobile' || meta.mode === 'native') openFiles = ['app.mt', 'views/HomeView.mt'];
    else if (existsSync(path.join(dest, 'main.mt'))) openFiles = ['main.mt'];

    openFiles = openFiles.filter((rel) => existsSync(path.join(dest, rel)));
    return {
      ok: true,
      workspace: dest,
      project: meta,
      openFiles,
      activeFile: openFiles[0] || null,
    };
  }

  async function deleteProject(slug) {
    const rawSlug = typeof slug === 'string' ? slug.trim() : '';
    if (!rawSlug || rawSlug.toLowerCase() === 'default') {
      throw new Error('Default workspace cannot be deleted.');
    }
    const cleanSlug = requireProjectSlug(rawSlug, 'delete');
    const targetDir = path.join(PROJECTS_ROOT, cleanSlug);
    assertInsideProjects(targetDir);
    if (!existsSync(targetDir)) {
      throw new Error(`Project "${cleanSlug}" does not exist.`);
    }
    const deletingActive = realpathNearest(activeWorkspaceRoot) === realpathNearest(targetDir);
    if (deletingActive) {
      await stopAllEcosystemServers();
      setWorkspaceRoot(defaultWorkspaceRoot);
    }
    await fs.rm(targetDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    if (deletingActive) {
      return {
        ...(await selectProject('default')),
        deletedSlug: cleanSlug,
        switchedToDefault: true,
      };
    }
    return {
      ok: true,
      deletedSlug: cleanSlug,
      switchedToDefault: false,
      projects: await listProjects(),
    };
  }

  async function renameProject({ slug, newName }) {
    const rawSlug = typeof slug === 'string' ? slug.trim() : '';
    if (!rawSlug || rawSlug.toLowerCase() === 'default') {
      throw new Error('Default workspace cannot be renamed.');
    }
    const cleanSlug = requireProjectSlug(rawSlug, 'rename');
    const displayName = String(newName || '').trim();
    if (!displayName) throw new Error('New project name is required.');
    const nextSlug = sanitizeSlug(displayName);
    const oldDir = path.join(PROJECTS_ROOT, cleanSlug);
    const newDir = path.join(PROJECTS_ROOT, nextSlug);
    assertInsideProjects(oldDir);
    assertInsideProjects(newDir);
    if (!existsSync(oldDir)) {
      throw new Error(`Project "${cleanSlug}" does not exist.`);
    }
    if (nextSlug !== cleanSlug && existsSync(newDir)) {
      const err = new Error(`Project "${nextSlug}" already exists.`);
      err.statusCode = 409;
      throw err;
    }

    const renamingActive = realpathNearest(activeWorkspaceRoot) === realpathNearest(oldDir);
    if (renamingActive && nextSlug !== cleanSlug) {
      await stopAllEcosystemServers();
    }
    if (nextSlug !== cleanSlug) {
      let renamed = false;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          await fs.rename(oldDir, newDir);
          renamed = true;
          break;
        } catch (err) {
          if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 7) {
            await new Promise((r) => setTimeout(r, 120));
            continue;
          }
          throw err;
        }
      }
      if (!renamed) await fs.rename(oldDir, newDir);
    }
    const ecoPath = path.join(newDir, 'ecosystem.json');
    const ecoJson = (await readJsonSafe(ecoPath)) || {};
    ecoJson.name = displayName;
    ecoJson.slug = nextSlug;
    await fs.writeFile(ecoPath, JSON.stringify(ecoJson, null, 2) + '\n', 'utf8');

    if (renamingActive) {
      setWorkspaceRoot(newDir);
    }
    const updatedMeta = await detectProjectMeta(newDir);
    return {
      ok: true,
      renamedActive: renamingActive,
      workspace: newDir,
      project: updatedMeta,
      projects: await listProjects(),
    };
  }

  async function openWorkspaceFolder(folderPath) {
    const raw = String(folderPath || '').trim();
    if (!raw) {
      const err = new Error('A folder path is required.');
      err.statusCode = 400;
      throw err;
    }

    let resolved = null;
    if (path.isAbsolute(raw)) {
      const resolvedInput = path.resolve(raw);
      if (samePath(resolvedInput, path.parse(resolvedInput).root)) {
        const err = new Error('Refusing to open a drive or filesystem root. Pick a project folder instead.');
        err.statusCode = 403;
        throw err;
      }
      resolved = resolveOpenableWorkspaceDir(raw);
      if (!resolved) {
        const err = new Error(`Folder not found or not a directory: ${raw}`);
        err.statusCode = 404;
        throw err;
      }
    } else {
      const normalized = raw.replace(/^projects[\\/]+/i, '');
      const lower = normalized.toLowerCase();
      if (normalized === '.' || lower === 'default' || lower === 'workspace') {
        await fs.mkdir(defaultWorkspaceRoot, { recursive: true }).catch(() => {});
        resolved = resolveOpenableWorkspaceDir(defaultWorkspaceRoot);
      } else {
        resolved = resolveOpenableWorkspaceDir(path.join(PROJECTS_ROOT, normalized));
      }
      // Bare names are still limited to managed workspace projects; arbitrary
      // folders on disk must be passed as an absolute path (folder picker).
      if (resolved && !isManagedWorkspaceDir(resolved)) resolved = null;
      if (!resolved) {
        const err = new Error(`Project folder not found inside the IDE workspace: ${raw}`);
        err.statusCode = 404;
        throw err;
      }
    }
    const st = await fs.stat(resolved).catch(() => null);
    if (!st || !st.isDirectory()) {
      const err = new Error(`Not a directory: ${resolved}`);
      err.statusCode = 400;
      throw err;
    }
    await stopAllEcosystemServers();
    const meta = await detectProjectMeta(resolved);
    if (meta.isExternal) {
      recentFolders = [resolved, ...recentFolders.filter((p) => !samePath(p, resolved))].slice(0, 12);
    }
    setWorkspaceRoot(resolved);
    let openFiles = [];
    if (meta.mode === 'combined') openFiles = ['app/app.mt', 'web/routes/web.mt'];
    else if (meta.mode === 'web') openFiles = ['routes/web.mt', 'server.mt'];
    else if (meta.mode === 'mobile' || meta.mode === 'native') openFiles = ['app.mt', 'views/HomeView.mt'];
    else {
      // Any ordinary folder opened from disk: open a familiar entry file when
      // one exists so the editor is not empty after switching.
      for (const candidate of [
        'main.mt',
        'hello.mt',
        'hello.matrix',
        'src/main.ts',
        'src/index.ts',
        'src/App.tsx',
        'index.js',
        'main.py',
        'package.json',
        'index.html',
        'README.md',
      ]) {
        if (existsSync(path.join(resolved, candidate))) {
          openFiles.push(candidate);
          break;
        }
      }
    }
    openFiles = openFiles.filter((rel) => existsSync(path.join(resolved, rel)));
    return {
      ok: true,
      workspace: resolved,
      project: meta,
      openFiles,
      activeFile: openFiles[0] || null,
    };
  }

  async function resolveDirs() {
    const ws = getWorkspaceRoot();
    const meta = await detectProjectMeta(ws);
    const appAbs = meta.appDir ? path.resolve(ws, meta.appDir) : ws;
    const webAbs = meta.webDir ? path.resolve(ws, meta.webDir) : ws;
    return { ws, meta, appAbs, webAbs };
  }

  async function runEcosystemAction({ action, target, release = false, subcommand, entityName }) {
    const { ws, appAbs, webAbs } = await resolveDirs();
    const appStudioSdk = getAppStudioSdk();
    const studioMt = path.join(appStudioSdk, 'studio.mt');
    const env = buildSpid3rEnv(ws);

    if (action === 'studio-check') {
      const r = await runSpid3rBuffered(['run', studioMt, 'check', appAbs, '--arch'], {
        cwd: appStudioSdk,
        env,
        timeout: 120000,
      });
      return { ok: true, commandOk: r.code === 0, ...r };
    }

    if (action === 'studio-build') {
      const validTargets = new Set(['web', 'desktop', 'android', 'ios']);
      if (!validTargets.has(target)) throw new Error(`Invalid AppStudio target: ${target}`);
      const args = ['run', studioMt, 'build', appAbs, '--target', target];
      if (release) args.push('--release');
      const r = await runSpid3rBuffered(args, { cwd: appStudioSdk, env, timeout: 180000 });
      const candidates = [
        path.join(appAbs, 'build', target),
        path.join(appAbs, 'build'),
        path.join(appAbs, 'dist'),
      ];
      const artifactAbs = candidates.find((p) => existsSync(p)) || candidates[0];
      const rel = path.relative(ws, artifactAbs).split(path.sep).join('/');
      const artifactDir = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : artifactAbs;
      return { ok: true, commandOk: r.code === 0, ...r, artifactDir, artifactAbs };
    }

    if (action === 'studio-run-desktop' || action === 'studio-gui') {
      const { bin } = resolveSpid3rBin();
      if (!bin) throw new Error('spid3r executable not found.');
      const label = action === 'studio-gui' ? 'AppStudio Control Panel' : 'Native Desktop App';
      const args = action === 'studio-gui' ? ['run', studioMt, 'gui', appAbs] : ['run', studioMt, 'run', appAbs];
      const child = spawn(bin, args, {
        cwd: appStudioSdk,
        env: { ...process.env, NO_COLOR: '1', ...env },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: false,
      });
      let outBuf = '';
      let errBuf = '';
      child.stdout?.on('data', (d) => {
        if (outBuf.length < 16384) outBuf += d.toString();
      });
      child.stderr?.on('data', (d) => {
        if (errBuf.length < 16384) errBuf += d.toString();
      });

      const outcome = await new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(res);
        };
        const timer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          finish({
            ok: true,
            commandOk: true,
            code: 0,
            launched: true,
            stdout: outBuf || `Launched ${label} for ${appAbs}`,
            stderr: errBuf,
          });
        }, 1200);
        child.once('error', (err) => {
          finish({
            ok: true,
            commandOk: false,
            code: 1,
            launched: false,
            stdout: outBuf,
            stderr: errBuf || err.message,
          });
        });
        child.once('exit', (code) => {
          const exitCode = typeof code === 'number' ? code : 1;
          finish({
            ok: true,
            commandOk: exitCode === 0,
            code: exitCode,
            launched: exitCode === 0,
            stdout: outBuf || (exitCode === 0 ? `${label} exited cleanly.` : ''),
            stderr: errBuf || (exitCode !== 0 ? `${label} exited with code ${exitCode}.` : ''),
          });
        });
      });
      return outcome;
    }

    if (action === 'studio-doctor') {
      const r = await runSpid3rBuffered(['run', studioMt, 'doctor'], { cwd: appStudioSdk, env, timeout: 60000 });
      return { ok: true, commandOk: r.code === 0, ...r };
    }

    if (action === 'magic-cmd') {
      const allowed = new Set([
        'route:list',
        'migrate',
        'migrate:status',
        'db:seed',
        'doctor',
        'config:check',
        'lint',
        'test',
        'key:generate',
        'build',
      ]);
      if (!allowed.has(subcommand)) throw new Error(`Unsupported magic command: ${subcommand}`);
      const args = ['run', 'magic', subcommand];
      if (subcommand === 'build' && release) args.push('--release');
      const r = await runSpid3rBuffered(args, { cwd: webAbs, env, timeout: 120000 });
      if (subcommand === 'build') {
        const candidates = [path.join(webAbs, 'build'), path.join(webAbs, 'dist')];
        const artifactAbs = candidates.find((p) => existsSync(p)) || candidates[0];
        const rel = path.relative(ws, artifactAbs).split(path.sep).join('/');
        const artifactDir = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : artifactAbs;
        return { ok: true, commandOk: r.code === 0, ...r, artifactDir, artifactAbs };
      }
      return { ok: true, commandOk: r.code === 0, ...r };
    }

    if (action === 'magic-make') {
      const allowed = new Set([
        'make:controller',
        'make:model',
        'make:middleware',
        'make:migration',
        'make:service',
        'make:test',
        'make:provider',
        'make:resource',
      ]);
      if (!allowed.has(subcommand)) throw new Error(`Unsupported generator: ${subcommand}`);
      const cleanName = String(entityName || '').trim();
      if (!/^[A-Za-z][A-Za-z0-9_]{0,48}$/.test(cleanName)) {
        throw new Error('Entity name must start with a letter and contain only letters, digits, or underscores.');
      }
      const args = ['run', 'magic', subcommand, cleanName];
      if (subcommand === 'make:model') args.push('-m');
      const r = await runSpid3rBuffered(args, { cwd: webAbs, env, timeout: 60000 });
      return { ok: true, commandOk: r.code === 0, ...r };
    }

    if (action === 'magic-task-demo') {
      const r = await runSpid3rBuffered(['run', 'examples/task-api/main.mt'], {
        cwd: webAbs,
        env,
        timeout: 60000,
      });
      return { ok: true, commandOk: r.code === 0, ...r };
    }

    throw new Error(`Unknown ecosystem action: ${action}`);
  }

  async function findFreePort(startPort) {
    for (let port = startPort; port < startPort + 40; port += 1) {
      const free = await new Promise((resolve) => {
        const srv = net.createServer();
        srv.once('error', () => resolve(false));
        srv.listen(port, '127.0.0.1', () => {
          srv.close(() => resolve(true));
        });
      });
      if (free) return port;
    }
    throw new Error(`No free port found starting at ${startPort}`);
  }

  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.wasm': 'application/wasm',
    '.ico': 'image/x-icon',
  };

  async function stopEcosystemServer(target) {
    const entry = servers[target];
    if (!entry) return { ok: true, stopped: true };
    servers[target] = null;
    if (entry.child) {
      try {
        entry.child.kill();
      } catch {
        /* ignore */
      }
    }
    if (entry.httpServer) {
      await new Promise((r) => entry.httpServer.close(() => r()));
    }
    return { ok: true, stopped: true };
  }

  async function stopAllEcosystemServers() {
    await stopEcosystemServer('web');
    await stopEcosystemServer('mobile-preview');
  }

  async function startEcosystemServer({ target, port: wantedPort }) {
    if (target !== 'web' && target !== 'mobile-preview') {
      throw new Error(`Unknown server target: ${target}`);
    }
    await stopEcosystemServer(target);
    const { ws, appAbs, webAbs } = await resolveDirs();
    const env = buildSpid3rEnv(ws);
    const { bin } = resolveSpid3rBin();
    if (!bin) throw new Error('spid3r executable not found.');

    if (target === 'web') {
      if (!existsSync(path.join(webAbs, 'server.mt'))) {
        throw new Error('No Spid3rWeb server.mt found in the active project.');
      }
      const port = await findFreePort(Number(wantedPort) || 8000);
      const logs = [];
      const pushLog = (chunk) => {
        logs.push(chunk);
        if (logs.length > 400) logs.shift();
      };
      const child = spawn(bin, ['run', 'server.mt', '--host', '127.0.0.1', '--port', String(port)], {
        cwd: webAbs,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1', ...env },
      });
      child.stdout.on('data', (d) => pushLog(d.toString()));
      child.stderr.on('data', (d) => pushLog(d.toString()));
      let exited = false;
      child.on('error', (err) => {
        pushLog(`spawn error: ${err.message}\n`);
        exited = true;
        if (servers.web?.child === child) servers.web = null;
      });
      child.on('exit', () => {
        exited = true;
        if (servers.web?.child === child) servers.web = null;
      });
      servers.web = { child, port, url: `http://127.0.0.1:${port}`, logs };

      const deadline = Date.now() + 14000;
      let ready = false;
      while (Date.now() < deadline && !exited) {
        try {
          const healthRes = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) });
          if (healthRes.ok) {
            ready = true;
            break;
          }
          // Fall back to GET / if user removed /health route (UX-16)
          if (healthRes.status === 404) {
            const rootRes = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(800) });
            if (rootRes.status < 500) {
              ready = true;
              break;
            }
          }
        } catch {
          /* binding */
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!ready) {
        await stopEcosystemServer('web');
        throw new Error(`Spid3rWeb server failed to start:\n${logs.join('').slice(-600)}`);
      }
      return { ok: true, running: true, target: 'web', port, url: `http://127.0.0.1:${port}`, logs: logs.join('') };
    }

    // mobile-preview: build web PWA target via AppStudio then serve build/web
    const appStudioSdk = getAppStudioSdk();
    const studioMt = path.join(appStudioSdk, 'studio.mt');
    const buildRes = await runSpid3rBuffered(['run', studioMt, 'build', appAbs, '--target', 'web'], {
      cwd: appStudioSdk,
      env,
      timeout: 120000,
    });
    const distDir = path.join(appAbs, 'build', 'web');
    if (buildRes.code !== 0 || !existsSync(path.join(distDir, 'index.html'))) {
      throw new Error(`Mobile/Web preview build failed:\n${(buildRes.stderr || buildRes.stdout).slice(-600)}`);
    }

    const port = await findFreePort(Number(wantedPort) || 8090);
    const realDist = realpathNearest(distDir);
    const logs = [buildRes.stdout || 'Preview server started.'];
    const httpServer = http.createServer(async (req, res) => {
      try {
        const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
        const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
        const abs = realpathNearest(path.resolve(realDist, rel));
        const checkRel = path.relative(realDist, abs);
        if (checkRel.startsWith('..') || path.isAbsolute(checkRel)) {
          res.writeHead(403).end('Forbidden');
          return;
        }
        const existsFile = existsSync(abs) && (await fs.stat(abs)).isFile();
        const reqExt = path.extname(rel).toLowerCase();
        // Missing static assets (.js/.css/.wasm/etc.) must return 404, not index.html
        if (!existsFile && reqExt && reqExt !== '.html') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
          return;
        }
        const targetFile = existsFile ? abs : path.join(realDist, 'index.html');
        const ext = path.extname(targetFile).toLowerCase();
        const data = await fs.readFile(targetFile);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(data);
      } catch {
        res.writeHead(404).end('Not found');
      }
    });

    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(port, '127.0.0.1', resolve);
    });
    const url = `http://127.0.0.1:${port}`;
    servers['mobile-preview'] = { httpServer, port, url, logs };
    return {
      ok: true,
      running: true,
      target: 'mobile-preview',
      port,
      url,
      logs: buildRes.stdout || 'Preview server started.',
    };
  }

  function getServerStatuses() {
    return {
      web: servers.web ? { running: true, port: servers.web.port, url: servers.web.url } : { running: false },
      mobilePreview: servers['mobile-preview']
        ? { running: true, port: servers['mobile-preview'].port, url: servers['mobile-preview'].url }
        : { running: false },
    };
  }

  async function getStatus() {
    const sdkState = sdkManager.getSdkState();
    return {
      ok: true,
      active: await detectProjectMeta(getWorkspaceRoot()),
      projects: await listProjects(),
      workspaceArea: {
        defaultRoot: realpathNearest(defaultWorkspaceRoot),
        projectsRoot: realpathNearest(PROJECTS_ROOT),
      },
      recentFolders: recentFolders
        .filter((p) => {
          try {
            return statSync(p).isDirectory();
          } catch {
            return false;
          }
        })
        .map((p) => ({ path: p, name: path.basename(p) || p })),
      servers: getServerStatuses(),
      sdk: {
        appStudioAvailable: Boolean(sdkState.sdks.appstudio?.available),
        spid3rWebAvailable: Boolean(sdkState.sdks.spid3r_web?.available),
        state: sdkState,
      },
    };
  }

  async function upgradeActiveProjectSdk() {
    const ws = getWorkspaceRoot();
    const meta = await detectProjectMeta(ws);
    return sdkManager.upgradeProjectSdk({ projectDir: ws, meta });
  }

  function getServerLogs(target = 'web') {
    const entry = target === 'mobile-preview' ? servers['mobile-preview'] : servers.web;
    return {
      ok: true,
      target: target === 'mobile-preview' ? 'mobile-preview' : 'web',
      running: Boolean(entry),
      logs: entry?.logs ? entry.logs.join('') : '',
    };
  }

  async function restoreSdkBackup() {
    const { ws, meta, appAbs, webAbs } = await resolveDirs();
    const restored = [];
    const roots = [];
    if (meta.hasAppStudio) roots.push({ kind: 'appstudio', dir: appAbs });
    if (meta.hasSpid3rWeb) roots.push({ kind: 'spid3r_web', dir: webAbs });
    if (roots.length === 0) roots.push({ kind: 'workspace', dir: ws });

    for (const item of roots) {
      const backupBase = path.join(item.dir, '.sdk-backup');
      if (!existsSync(backupBase)) continue;
      const entries = (await fs.readdir(backupBase, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
        .reverse();
      if (entries.length === 0) continue;
      const latest = entries[0];
      const latestDir = path.join(backupBase, latest);

      if (existsSync(path.join(latestDir, 'vendor-studio'))) {
        const dst = path.join(item.dir, 'vendor', 'studio');
        await fs.rm(dst, { recursive: true, force: true });
        await copyDirFiltered(path.join(latestDir, 'vendor-studio'), dst);
        restored.push(`${item.kind}:vendor/studio (${latest})`);
      }
      if (existsSync(path.join(latestDir, 'targets', 'host.html'))) {
        await fs.mkdir(path.join(item.dir, 'targets'), { recursive: true });
        await fs.copyFile(path.join(latestDir, 'targets', 'host.html'), path.join(item.dir, 'targets', 'host.html'));
        restored.push(`${item.kind}:targets/host.html (${latest})`);
      }
      if (existsSync(path.join(latestDir, 'framework'))) {
        const dst = path.join(item.dir, 'framework');
        await fs.rm(dst, { recursive: true, force: true });
        await copyDirFiltered(path.join(latestDir, 'framework'), dst);
        restored.push(`${item.kind}:framework (${latest})`);
      }
      for (const relFile of ['magic', 'server.mt']) {
        const bFile = path.join(latestDir, relFile);
        if (existsSync(bFile)) {
          await fs.copyFile(bFile, path.join(item.dir, relFile));
          restored.push(`${item.kind}:${relFile} (${latest})`);
        }
      }
    }

    if (restored.length === 0) {
      const err = new Error('No .sdk-backup/ snapshot found for the active project.');
      err.statusCode = 404;
      throw err;
    }
    return { ok: true, restored };
  }

  return {
    getWorkspaceRoot,
    setWorkspaceRoot,
    buildSpid3rEnv,
    getStatus,
    scaffoldProject,
    selectProject,
    deleteProject,
    renameProject,
    openWorkspaceFolder,
    runEcosystemAction,
    startEcosystemServer,
    stopEcosystemServer,
    stopAllEcosystemServers,
    getServerStatuses,
    getServerLogs,
    restoreSdkBackup,
    getSdkStatus: () => sdkManager.getSdkState(),
    checkSdkUpdates: (opts) => sdkManager.checkForUpdates(opts),
    installSdkUpdate: (opts) => sdkManager.installUpdate(opts),
    uploadSdkArchive: (opts) => sdkManager.installUploadedArchive(opts),
    linkSdk: (opts) => sdkManager.linkSdk(opts),
    switchSdkVersion: (opts) => sdkManager.switchSdkVersion(opts),
    deleteSdk: (opts) => sdkManager.deleteSdk(opts),
    rollbackSdk: (opts) => sdkManager.rollbackSdk(opts),
    setSdkChannel: (channel) => sdkManager.setChannel(channel),
    upgradeActiveProjectSdk,
    getStorageStatus: () => storageManager.getStorageOverview(),
    relocateStorage: (opts) => storageManager.relocateStorage(opts),
    resetStorageInsideIde: (opts) => storageManager.resetToInsideIde(opts),
    migrateLegacyModels: (opts) => storageManager.migrateLegacyModels(opts),
    discoverExternalModels: async ({ customDir = '' } = {}) => {
      const manifest = await loadManifest().catch(() => ({ models: [] }));
      return discoverExternalModels({
        projectRoot,
        activeModelsDir: getModelsDir(),
        manifestModels: manifest.models ?? [],
        extraDirs: customDir ? [customDir] : [],
      });
    },
    adoptDiscoveredModel: async ({ sourcePath, modelId = null, mode, overwrite = false }) => {
      const manifest = await loadManifest().catch(() => ({ models: [] }));
      return adoptDiscoveredModel({
        sourcePath,
        modelId,
        mode,
        overwrite,
        activeModelsDir: getModelsDir(),
        manifestModels: manifest.models ?? [],
        relocateModelsDir: (dir) => storageManager.relocateStorage({ targetRoot: dir, target: 'models', moveFiles: false }),
      });
    },
    purgeAllIdeData: (opts) => storageManager.purgeAllIdeData(opts),
  };
}
