import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { matchesAny, globToRegExp, classify, decide, inspectTestDiff, inspectClaim, sanitize } from './redreceipt.mjs';

const CLI = path.resolve(import.meta.dirname, 'redreceipt.mjs');

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

async function makeRepo() {
  const dir = await mkdtemp(path.join(tmpdir(), 'redreceipt-fixture-'));
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 'fixture@example.test');
  git(dir, 'config', 'user.name', 'Fixture');
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'src', 'calc.mjs'), 'export function add(a, b) {\n  return a - b;\n}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'base');
  return dir;
}

async function commitFix(dir, { testBody, fix = true, supportFile = null }) {
  if (fix) await writeFile(path.join(dir, 'src', 'calc.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
  await mkdir(path.join(dir, 'test'), { recursive: true });
  if (supportFile) {
    await mkdir(path.join(dir, 'fixtures'), { recursive: true });
    await writeFile(path.join(dir, 'fixtures', 'expected.json'), supportFile);
  }
  await writeFile(path.join(dir, 'test', 'calc.test.mjs'), testBody);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'fix the adder');
}

function runGate(cwd, extra = []) {
  const result = spawnSync(process.execPath, [CLI, '--repo', cwd, '--base', 'HEAD~1', '--head', 'HEAD',
    '--test-cmd', 'node --test {tests}', '--sandbox', 'none', '--allow-unsandboxed', '--json', 'out.json', ...extra],
  { cwd, encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const GOOD_TEST = `import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/calc.mjs';

test('add adds', () => {
  assert.equal(add(2, 3), 5);
});
`;

const WEAK_TEST = `import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/calc.mjs';

test('add exists', () => {
  assert.equal(typeof add, 'function');
});
`;

test('globs cover the paths they are meant to cover', () => {
  assert.ok(matchesAny('test/a.test.mjs', ['test/**']));
  assert.ok(matchesAny('src/deep/a.test.ts', ['**/*.test.*']));
  assert.ok(matchesAny('fixtures/x.html', ['fixtures/**']));
  assert.ok(!matchesAny('src/app.mjs', ['test/**']));
  assert.ok(globToRegExp('a/**/b.js').test('a/b.js'));
  assert.ok(globToRegExp('a/**/b.js').test('a/x/y/b.js'));
});

test('files are classified into tests, support, source and docs', () => {
  const config = { tests: ['test/**'], support: ['fixtures/**'], source: ['src/**'], docs: ['*.md'] };
  const classified = classify([
    { status: 'added', path: 'test/a.test.mjs' },
    { status: 'modified', path: 'src/a.mjs' },
    { status: 'added', path: 'fixtures/a.html' },
    { status: 'modified', path: 'README.md' },
    { status: 'deleted', path: 'test/old.test.mjs' },
  ], config);
  assert.deepEqual(classified.tests, ['test/a.test.mjs']);
  assert.deepEqual(classified.support, ['fixtures/a.html']);
  assert.deepEqual(classified.sourceFiles, ['src/a.mjs']);
  assert.deepEqual(classified.docs, ['README.md']);
  assert.deepEqual(classified.deletedTests, ['test/old.test.mjs']);
});

test('the verdict follows red-then-green, not the author', () => {
  const red = { exitCode: 1, timedOut: false };
  const green = { exitCode: 0, timedOut: false };
  assert.equal(decide({ tests: ['t'], baseRun: red, headRun: green }), 'verified');
  assert.equal(decide({ tests: ['t'], baseRun: green, headRun: green }), 'test_does_not_catch');
  assert.equal(decide({ tests: ['t'], baseRun: red, headRun: red }), 'fix_broken');
  assert.equal(decide({ tests: [], baseRun: null, headRun: null }), 'no_test');
  assert.equal(decide({ tests: ['t'], baseRun: { exitCode: 1, timedOut: true }, headRun: green }), 'inconclusive');
});

test('test weakening and claim mismatches are flagged', () => {
  assert.ok(inspectTestDiff('+test.skip("x", () => {});').some((f) => f.code === 'test-skipped'));
  assert.ok(inspectTestDiff('+  assert.equal(a, 1);').every((f) => f.code !== 'assertions-removed'));
  assert.ok(inspectTestDiff('-  assert.equal(a, 1);\n-  assert.equal(b, 2);\n+  // nothing').some((f) => f.code === 'assertions-removed'));
  assert.deepEqual(inspectClaim('fixes the crash on save', { sourceFiles: ['a.js'], tests: [], docs: [] }), []);
  assert.ok(inspectClaim('fixes the crash on save', { sourceFiles: [], tests: ['t.js'], docs: [] }).some((f) => f.code === 'claim-mismatch'));
  assert.deepEqual(inspectClaim('adds a feature', { sourceFiles: [], tests: [], docs: [] }), []);
});

test('the receipt strips terminal escapes and caps what it quotes', () => {
  const lines = sanitize('\u001b[31mboom\u001b[0m\n' + 'x'.repeat(500));
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'boom');
  assert.ok(lines[1].length <= 201);
  assert.ok(!sanitize('a\u0007b').join('').includes('\u0007'));
});

test('a real fix with a real test is verified', async () => {
  const dir = await makeRepo();
  try {
    await commitFix(dir, { testBody: GOOD_TEST });
    const run = runGate(dir);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /verified/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a test that passes without the fix is rejected', async () => {
  const dir = await makeRepo();
  try {
    await commitFix(dir, { testBody: WEAK_TEST, fix: false });
    const run = runGate(dir);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /test_does_not_catch/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a change with no test is rejected before anything runs', async () => {
  const dir = await makeRepo();
  try {
    await writeFile(path.join(dir, 'src', 'calc.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
    git(dir, 'commit', '--quiet', '-am', 'fix without a test');
    const run = runGate(dir);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /no_test/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('test fixtures travel with the tests, so the base run fails on the assertion', async () => {
  const dir = await makeRepo();
  try {
    const body = `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { add } from '../src/calc.mjs';

test('matches the recorded fixture', () => {
  const expected = JSON.parse(readFileSync(new URL('../fixtures/expected.json', import.meta.url), 'utf8'));
  assert.equal(add(expected.a, expected.b), expected.sum);
});
`;
    await commitFix(dir, { testBody: body, supportFile: JSON.stringify({ a: 2, b: 3, sum: 5 }) });
    const run = runGate(dir);
    assert.equal(run.code, 0, run.stdout + run.stderr);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a pull request cannot loosen the gate through its own config', async () => {
  const dir = await makeRepo();
  try {
    await writeFile(path.join(dir, 'src', 'calc.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
    await writeFile(path.join(dir, '.redreceipt.json'), JSON.stringify({ requireTest: false, testCmd: 'true' }));
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'fix with a helpful config');
    const run = runGate(dir, ['--test-cmd', 'node --test {tests}']);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /config-from-pr/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
