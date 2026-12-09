/**
 * Minimal test harness for the Phase 11 AI-editing suite.
 *
 * No framework on purpose: this suite has to run on a machine that already has
 * enough moving parts (a model server, a compiler, a 2 GB weight file), and a
 * dependency that fails to install would hide the thing being tested.
 */

let passed = 0;
const failures = [];

export function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      throw new Error('use testAsync for an async test');
    }
    passed += 1;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL  ${name}`);
    console.log(`        ${String(err.message).split('\n')[0]}`);
  }
}

export async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok    ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL  ${name}`);
    console.log(`        ${String(err.message).split('\n')[0]}`);
  }
}

export function ok(value, message = 'expected a truthy value') {
  if (!value) throw new Error(message);
}

export function eq(actual, expected, message = '') {
  if (actual !== expected) {
    throw new Error(`${message || 'not equal'}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
  }
}

export function includes(haystack, needle, message = '') {
  if (!String(haystack).includes(needle)) {
    throw new Error(`${message || `expected to contain ${JSON.stringify(needle)}`}`);
  }
}

export function notIncludes(haystack, needle, message = '') {
  if (String(haystack).includes(needle)) {
    throw new Error(`${message || `expected NOT to contain ${JSON.stringify(needle)}`}`);
  }
}

export function summary(label) {
  console.log('');
  if (failures.length) {
    console.log(`${label}: ${passed} passed, ${failures.length} failed`);
    for (const f of failures) {
      console.log(`  - ${f.name}: ${String(f.err.message).split('\n')[0]}`);
    }
    return false;
  }
  console.log(`${label}: ${passed} passed`);
  return true;
}
