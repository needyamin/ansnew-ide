#!/usr/bin/env node
/**
 * Tests the live-synced Spid3r reference module against a local mock of the
 * GitHub commit feed + tarball, so the suite is deterministic and offline.
 *
 * Covers:
 *   - sync from tarball: docs/examples extracted, non-reference paths ignored
 *     (docs/html, docs/diagrams, src, README) and traversal entries rejected
 *   - second sync with same commit skips the download (updated:false)
 *   - new upstream commit updates the mirror and the primer picks it up
 *   - offline failure keeps the previous mirror intact and records lastError
 *   - referencePrimer() selects query-relevant doc sections + examples within
 *     its character budget and reports the synced commit
 *   - searchReference() returns matching docs/examples
 *   - grounding.ecosystemPrimer() includes the live reference alongside guides
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'spid3r-ref-test-'));
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

// ---------------------------------------------------------------- mock upstream
function tarHeader(name, size) {
  const buf = Buffer.alloc(512);
  buf.write(name, 0, 100, 'utf8');
  buf.write('0000644\0', 100, 8);
  buf.write('0000000\0', 108, 8);
  buf.write('0000000\0', 116, 8);
  buf.write(size.toString(8).padStart(11, '0') + '\0', 124, 12);
  buf.write('00000000000\0', 136, 12);
  buf.write('        ', 148, 8);
  buf.write('0', 156, 1);
  buf.write('ustar\0', 257, 6);
  buf.write('00', 263, 2);
  let sum = 0;
  for (const b of buf) sum += b;
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return buf;
}
function buildTarball(entries) {
  const parts = [];
  for (const { name, content } of entries) {
    const data = Buffer.from(content, 'utf8');
    parts.push(tarHeader(name, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const atomFor = (sha, date) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Recent Commits to spid3r:main</title>
  <updated>${date}</updated>
  <entry>
    <id>tag:github.com,2008:Grit::Commit/${sha}</id>
    <link type="text/html" rel="alternate" href="https://github.com/needyamin/spid3r/commit/${sha}"/>
    <title>test commit ${sha.slice(0, 7)}</title>
    <updated>${date}</updated>
  </entry>
</feed>`;

const docsSpecA = `# Spid3r Formal Language Specification

## 1. Type System
Primitives are int, float, bool, string, any, null. Nullable types use T?.

## 2. Classes and Interfaces
Classes are declared with class Name extends Base implements Iface. Members are private by default; mark public fn name(self) to expose them. Constructors use fn new(...) and new ClassName().

## 3. Control Flow
Use if / elif / else, for x in 0..10, while cond, and match(value) with exhaustive arms.
`;
const docsStdlibA = `# Spid3r Standard Library

## Console & output
Use println(value) to print a line. print(value) writes without newline.

## Lists and Maps
list(1, 2) builds a list<T>; map() builds a map<K, V>. Access maps with m["key"].
`;
const exampleHelloA = `// examples/hello.matrix - minimal program
fn main() {
    println("Hello, world!");
    return 0;
}
`;
const exampleClassA = `// examples/class.matrix - classes and interfaces
interface Named {
    fn name(self) -> string;
}

class User implements Named {
    public let label;
    fn new(label) { self.label = label; }
    public fn name(self) -> string { return self.label; }
}

fn main() {
    let u = new User("Ada");
    println(u.name());
    return 0;
}
`;

let upstream = {
  atom: atomFor(SHA_A, '2026-12-15T04:15:41Z'),
  tarball: buildTarball([
    { name: 'spid3r-main/README.md', content: '# repo readme (must be ignored)\n' },
    { name: 'spid3r-main/src/main.rs', content: 'fn main() {}\n' },
    { name: 'spid3r-main/docs/LANGUAGE_SPEC.md', content: docsSpecA },
    { name: 'spid3r-main/docs/STANDARD_LIBRARY.md', content: docsStdlibA },
    { name: 'spid3r-main/docs/html/ignored.md', content: '# html site asset (must be ignored)\n' },
    { name: 'spid3r-main/docs/diagrams/pipeline.svg', content: '<svg/>' },
    { name: 'spid3r-main/docs/../evil.md', content: '# traversal (must be rejected)\n' },
    { name: 'spid3r-main/examples/hello.matrix', content: exampleHelloA },
    { name: 'spid3r-main/examples/class.matrix', content: exampleClassA },
    { name: 'spid3r-main/examples/README.md', content: '# Examples\n\nRunnable samples for Spid3r.\n' },
  ]),
};
let tarballHits = 0;
let atomFails = false;

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/commits/main.atom')) {
    if (atomFails) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('offline');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
    res.end(upstream.atom);
    return;
  }
  if (req.url.startsWith('/tarball.tgz')) {
    tarballHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/gzip' });
    res.end(upstream.tarball);
    return;
  }
  res.writeHead(404);
  res.end('nope');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

process.env.SPID3R_DATA_DIR = path.join(TMP, 'data');
process.env.SPID3R_REFERENCE_ATOM_URL = `http://127.0.0.1:${port}/commits/main.atom`;
process.env.SPID3R_REFERENCE_TARBALL_URL = `http://127.0.0.1:${port}/tarball.tgz`;
process.env.SPID3R_REFERENCE_SYNC_MS = '0';

const ref = await import(`../server/spid3r-reference.js?test=${Date.now()}`);
const refRoot = ref.referenceRoot();
console.log(`[1] sync from mock upstream (data dir ${process.env.SPID3R_DATA_DIR})`);
const first = await ref.syncReference();
check('first sync reports updated', first.updated === true, JSON.stringify({ updated: first.updated, error: first.lastError }));
check('sync responses report syncing:false once done', first.syncing === false && (await ref.syncReference()).syncing === false, JSON.stringify({ first: first.syncing }));
check('status installed with commit A', first.installed === true && first.commit === SHA_A && first.shortCommit === 'aaaaaaa');
check('docs extracted (2) and examples extracted (3)', first.docsCount === 2 && first.examplesCount === 3, JSON.stringify({ d: first.docsCount, e: first.examplesCount }));
check('non-reference paths ignored', !fs.existsSync(path.join(refRoot, 'docs/html')) && !fs.existsSync(path.join(refRoot, 'src')) && !fs.existsSync(path.join(refRoot, 'README.md')));
check('docs/LANGUAGE_SPEC.md mirrored on disk', fs.readFileSync(path.join(refRoot, 'docs/LANGUAGE_SPEC.md'), 'utf8').includes('Classes and Interfaces'));
check('examples/hello.matrix mirrored on disk', fs.readFileSync(path.join(refRoot, 'examples/hello.matrix'), 'utf8').includes('println("Hello, world!")'));
check('traversal entry rejected', !fs.existsSync(path.join(refRoot, 'evil.md')) && !fs.existsSync(path.join(refRoot, 'docs/../evil.md')) && !fs.existsSync(path.join(path.dirname(refRoot), 'evil.md')));
const manifest = JSON.parse(fs.readFileSync(path.join(refRoot, 'manifest.json'), 'utf8'));
check('manifest records commit + sha256 per file', manifest.commit === SHA_A && manifest.docs.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)) && manifest.examples.length === 3);
check('tarball downloaded once', tarballHits === 1, String(tarballHits));

console.log('[2] second sync with unchanged commit skips download');
const second = await ref.syncReference();
check('unchanged commit -> updated:false and no new download', second.updated === false && tarballHits === 1, JSON.stringify({ updated: second.updated, hits: tarballHits }));

console.log('[3] upstream update refreshes mirror');
upstream = {
  atom: atomFor(SHA_B, '2026-12-16T09:00:00Z'),
  tarball: buildTarball([
    { name: 'spid3r-main/docs/LANGUAGE_SPEC.md', content: docsSpecA },
    { name: 'spid3r-main/docs/STANDARD_LIBRARY.md', content: docsStdlibA },
    { name: 'spid3r-main/docs/CONCURRENCY.md', content: '# Concurrency\n\n## Tasks\nSpawn concurrent work with tasks and channels.\n' },
    { name: 'spid3r-main/examples/hello.matrix', content: exampleHelloA },
    { name: 'spid3r-main/examples/class.matrix', content: exampleClassA },
  ]),
};
const third = await ref.syncReference();
check('new commit -> updated:true, commit B, 3 docs', third.updated === true && third.commit === SHA_B && third.docsCount === 3, JSON.stringify({ u: third.updated, c: third.commit, d: third.docsCount }));
check('new doc on disk', fs.existsSync(path.join(refRoot, 'docs/CONCURRENCY.md')));
check('tarball downloaded again', tarballHits === 2, String(tarballHits));

console.log('[4] primer selects relevant docs/examples within budget');
const classPrimer = await ref.referencePrimer({ instruction: 'how do I declare a class that implements an interface?', maxChars: 2600 });
check('primer header names repo + commit', classPrimer.includes('OFFICIAL SPID3R REFERENCE') && classPrimer.includes('github.com/needyamin/spid3r @ bbbbbbb'));
check('class/interface query selects LANGUAGE_SPEC section', /Classes and Interfaces|class\.mt/.test(classPrimer), classPrimer.slice(0, 400));
check('class query pulls in the official class example', classPrimer.includes('examples/class.mt') && classPrimer.includes('implements Named'), classPrimer.slice(-400));
check('primer rewrites legacy .matrix mentions to .mt', !classPrimer.includes('.matrix'), classPrimer.slice(0, 400));
check('primer respects character budget', classPrimer.length <= 2600 + 220, String(classPrimer.length));

const consolePrimer = await ref.referencePrimer({ instruction: 'how do I print text to the console with println?', maxChars: 2200 });
check('println query selects stdlib console section or hello example', /Console & output|hello\.mt/.test(consolePrimer), consolePrimer.slice(0, 300));

const broadPrimer = await ref.referencePrimer({ instruction: 'explain the language', includeAll: true, maxChars: 14000 });
check('includeAll covers multiple docs and examples', broadPrimer.includes('docs/LANGUAGE_SPEC.md') && broadPrimer.includes('docs/STANDARD_LIBRARY.md') && broadPrimer.includes('examples/hello.mt'), broadPrimer.slice(0, 300));
check('includeAll respects its larger budget', broadPrimer.length <= 14000 + 260, String(broadPrimer.length));

console.log('[5] search endpoint helper');
const hits = await ref.searchReference('map key console hello println', { limit: 5 });
check('search finds docs and examples', hits.installed === true && hits.docs.length > 0 && hits.examples.length > 0, JSON.stringify({ d: hits.docs.length, e: hits.examples.length }));
check('search snippet mentions maps or console', hits.docs.some((d) => /map|console/i.test(`${d.heading} ${d.snippet}`)));

console.log('[6] offline failure keeps the cached mirror');
atomFails = true;
let threw = false;
try {
  await ref.syncReference({ force: true });
} catch {
  threw = true;
}
const afterFail = ref.referenceStatus();
check('offline sync throws', threw);
check('status records lastError but keeps commit B and files', afterFail.installed === true && afterFail.commit === SHA_B && Boolean(afterFail.lastError), JSON.stringify({ c: afterFail.commit, e: afterFail.lastError }));
const offlinePrimer = await ref.referencePrimer({ instruction: 'class interface', maxChars: 2200 });
check('primer still works offline from cached mirror', offlinePrimer.includes('OFFICIAL SPID3R REFERENCE') && offlinePrimer.includes('Classes and Interfaces'));
atomFails = false;

console.log('[7] grounding.ecosystemPrimer injects the live reference');
const grounding = await import('../server/ai/grounding.js');
const eco = await grounding.ecosystemPrimer('workspace', {
  instruction: 'how do I define a class with an interface?',
  includeAll: false,
  maxChars: 5000,
});
check('ecosystemPrimer carries static guides', eco.includes('SPID3R DATA TYPES, OOP & COMPILER PRECISION'));
check('ecosystemPrimer appends official live reference', eco.includes('OFFICIAL SPID3R REFERENCE') && eco.includes('github.com/needyamin/spid3r @ bbbbbbb'));
check('ecosystemPrimer keeps Spid3rWeb/AppStudio isolation', !eco.includes('SPID3RWEB v2.0') && !eco.includes('APPSTUDIO v1.5.0'));
const ecoAll = await grounding.ecosystemPrimer('workspace', { instruction: 'hello', includeAll: true });
check('includeAll ecosystemPrimer includes broad reference', ecoAll.includes('APPSTUDIO v1.5.0') && ecoAll.includes('OFFICIAL SPID3R REFERENCE'));

server.close();
await fsp.rm(TMP, { recursive: true, force: true });
console.log(`\nSpid3r reference verification: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
