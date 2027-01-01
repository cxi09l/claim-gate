import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { matchesAny, globToRegExp, classify, decide, inspectTestDiff, inspectClaim, sanitize,
  expandCommand, detectStack, resolveStack, renderWorkflow, looksNetworkBlocked, proofLine } from './redreceipt.mjs';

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

// ---------------------------------------------------------------------------
// v0.2: stacks, placeholders, the generated workflow, skipped verdicts
// ---------------------------------------------------------------------------

test('{tests} and {test-dirs} expand the way each runner needs', () => {
  assert.equal(expandCommand('node --test {tests}', ['test/a.test.mjs']), 'node --test test/a.test.mjs');
  assert.equal(expandCommand('go test {test-dirs}', ['pkg/a/a_test.go', 'pkg/b/b_test.go']), 'go test ./pkg/a ./pkg/b');
  assert.equal(expandCommand('go test {test-dirs}', ['a_test.go']), 'go test ./');
  assert.equal(expandCommand('go test {test-dirs}', ['pkg/a/x_test.go', 'pkg/a/y_test.go']), 'go test ./pkg/a');
  assert.equal(expandCommand('npm test', ['test/a.test.mjs']), 'npm test');
});

test('the stack is detected from the repository and supplies an image and a command', async () => {
  const goDir = await mkdtemp(path.join(tmpdir(), 'rr-go-'));
  const nodeDir = await mkdtemp(path.join(tmpdir(), 'rr-node-'));
  const bareDir = await mkdtemp(path.join(tmpdir(), 'rr-bare-'));
  try {
    await writeFile(path.join(goDir, 'go.mod'), 'module example.test/x\n');
    await writeFile(path.join(nodeDir, 'package.json'), '{"name":"x"}\n');
    assert.equal(await detectStack(goDir), 'go');
    assert.equal(await detectStack(nodeDir), 'node');
    assert.equal(await detectStack(bareDir), null);
    const go = await resolveStack('auto', goDir);
    assert.equal(go.stack, 'go');
    assert.equal(go.image, 'golang:1.26');
    assert.match(go.testCmd, /go test \{test-dirs\}/);
    assert.equal((await resolveStack('auto', bareDir)).stack, null);
    await assert.rejects(() => resolveStack('cobol', goDir), /unknown stack/);
  } finally {
    for (const dir of [goDir, nodeDir, bareDir]) await rm(dir, { recursive: true, force: true });
  }
});

test('the generated workflow is one file, and asks for a write scope only when it comments', () => {
  const plain = renderWorkflow({ stack: 'go', comment: false });
  assert.match(plain, /^name: RedReceipt$/m);
  assert.match(plain, /uses: cxi09l\/redreceipt@main/);
  assert.match(plain, /stack: go/);
  assert.match(plain, /fetch-depth: 0/);
  assert.match(plain, /contents: read/);
  assert.ok(!plain.includes('pull-requests: write'));
  assert.ok(!plain.includes('comment: true'));
  const commenting = renderWorkflow({ stack: 'python', comment: true });
  assert.match(commenting, /pull-requests: write/);
  assert.match(commenting, /comment: true/);
  assert.match(renderWorkflow({ stack: null, comment: false }), /test-command:/);
});

test('docs-only and non-fix changes are skipped, not failed', () => {
  const green = { exitCode: 0, timedOut: false };
  assert.equal(decide({ tests: [], baseRun: null, headRun: null, sourceFiles: [], claimText: 'fixes the typo' }), 'skipped');
  assert.equal(decide({ tests: [], baseRun: null, headRun: null, sourceFiles: ['src/a.py'], claimText: 'adds a new flag' }), 'skipped');
  assert.equal(decide({ tests: [], baseRun: null, headRun: null, sourceFiles: ['src/a.py'], claimText: 'fixes the crash' }), 'no_test');
  assert.equal(decide({ tests: [], baseRun: null, headRun: null, sourceFiles: ['src/a.py'], claimText: null }), 'no_test');
  assert.equal(decide({ tests: ['t'], baseRun: green, headRun: green, sourceFiles: [], claimText: null }), 'test_does_not_catch');
});

test('a run that could not reach the network is named as such', () => {
  assert.ok(looksNetworkBlocked({ stderr: 'go: dial tcp 142.250.0.1:443: connect: network is unreachable' }));
  assert.ok(looksNetworkBlocked({ stderr: 'npm ERR! code ENOTFOUND' }));
  assert.ok(!looksNetworkBlocked({ stderr: 'AssertionError: 5 != -1' }));
  assert.ok(!looksNetworkBlocked(null));
});

test('init writes a workflow for a Go repository and refuses to overwrite it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rr-init-'));
  try {
    await writeFile(path.join(dir, 'go.mod'), 'module example.test/y\n');
    const first = spawnSync(process.execPath, [CLI, 'init', '--repo', dir, '--write'], { encoding: 'utf8' });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const written = await readFile(path.join(dir, '.github', 'workflows', 'redreceipt.yml'), 'utf8');
    assert.match(written, /stack: go/);
    const second = spawnSync(process.execPath, [CLI, 'init', '--repo', dir, '--write'], { encoding: 'utf8' });
    assert.equal(second.status, 2);
    assert.match(second.stderr, /already exists/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a Go repository gets a real receipt with the default Go command', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rr-gofix-'));
  try {
    git(dir, 'init', '--quiet', '-b', 'main');
    git(dir, 'config', 'user.email', 'fixture@example.test');
    git(dir, 'config', 'user.name', 'Fixture');
    await writeFile(path.join(dir, 'go.mod'), 'module example.test/fix\n\ngo 1.21\n');
    await writeFile(path.join(dir, 'calc.go'), 'package fix\n\nfunc Add(a, b int) int {\n\treturn a - b\n}\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'base');
    await writeFile(path.join(dir, 'calc.go'), 'package fix\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n');
    await writeFile(path.join(dir, 'calc_test.go'), 'package fix\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(2, 3) != 5 {\n\t\tt.Fatalf("Add(2,3) = %d", Add(2, 3))\n\t}\n}\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'fix the adder');
    const run = spawnSync(process.execPath, [CLI, '--repo', dir, '--base', 'HEAD~1', '--head', 'HEAD',
      '--stack', 'go', '--sandbox', 'none', '--allow-unsandboxed', '--quiet'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /verified \(go\)/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a Python repository gets a real receipt', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rr-pyfix-'));
  try {
    git(dir, 'init', '--quiet', '-b', 'main');
    git(dir, 'config', 'user.email', 'fixture@example.test');
    git(dir, 'config', 'user.name', 'Fixture');
    await writeFile(path.join(dir, 'pyproject.toml'), '[project]\nname = "fixture"\nversion = "0"\n');
    await writeFile(path.join(dir, 'calc.py'), 'def add(a, b):\n    return a - b\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'base');
    await writeFile(path.join(dir, 'calc.py'), 'def add(a, b):\n    return a + b\n');
    await writeFile(path.join(dir, 'test_calc.py'), 'import unittest\n\nfrom calc import add\n\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'fix the adder');
    const run = spawnSync(process.execPath, [CLI, '--repo', dir, '--base', 'HEAD~1', '--head', 'HEAD',
      '--test-cmd', 'python3 -m unittest discover -s . -p "test_*.py"', '--sandbox', 'none', '--allow-unsandboxed', '--quiet'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /verified/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a docs-only change does not fail the check', async () => {
  const dir = await makeRepo();
  try {
    await writeFile(path.join(dir, 'README.md'), '# readme\n\nfixes a typo\n');
    await writeFile(path.join(dir, 'claim.txt'), 'This fixes the typo in the readme.');
    git(dir, 'add', '-A');
    git(dir, 'commit', '--quiet', '-m', 'docs');
    const run = runGate(dir, ['--claim', path.join(dir, 'claim.txt')]);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /skipped/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the receipt opens with the red-to-green proof line', () => {
  const line = proofLine({
    baseRun: { exitCode: 1, durationMs: 2100, timedOut: false },
    headRun: { exitCode: 0, durationMs: 2300, timedOut: false },
  });
  assert.match(line, /without the fix.*fail.*exit 1.*with the fix.*pass.*exit 0/);
  assert.equal(proofLine({ baseRun: null, headRun: null }), '');
  const timeout = proofLine({ baseRun: { exitCode: 124, durationMs: 900000, timedOut: true }, headRun: { exitCode: 0, durationMs: 1000 } });
  assert.match(timeout, /timeout/);
});

test('a node repository without a test script gets an explicit runner in the workflow', () => {
  const withRunner = renderWorkflow({ stack: 'node', comment: false, testCmd: 'node --test {tests}' });
  assert.match(withRunner, /stack: node/);
  assert.match(withRunner, /test-command: 'node --test \{tests\}'/);
});

test('a root-level test.mjs counts as a test file', () => {
  const config = {
    tests: ['test/**', 'tests/**', '**/*.test.*', '**/*.spec.*', '**/*_test.go', '**/test_*.py',
      '**/test.js', '**/test.mjs', '**/test.cjs', '**/test.ts'],
    support: ['fixtures/**'],
    source: ['*.mjs', 'src/**'],
    docs: ['*.md'],
  };
  const classified = classify([
    { status: 'modified', path: 'test.mjs' },
    { status: 'modified', path: 'focus-audit.mjs' },
  ], config);
  assert.deepEqual(classified.tests, ['test.mjs']);
  assert.deepEqual(classified.sourceFiles, ['focus-audit.mjs']);
});
