#!/usr/bin/env node
/**
 * redreceipt — make a bug-fix pull request prove its own claim.
 *
 * For a change that claims a fix, run the tests it adds or changes twice:
 * once against the base commit (they must fail) and once against the head commit
 * (they must pass). A test that passes without the fix proves nothing, and the
 * receipt says so.
 *
 * Security: the pull request's code is untrusted. Runs are sandboxed (docker,
 * no network, memory/cpu/pid limits, read-only root, no secrets in the env) and
 * the gate's own config is read from the base commit, never from the pull request.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const VERSION = '0.1.0';

const HELP = `redreceipt ${VERSION} — make a bug-fix pull request prove its own claim

  node redreceipt.mjs --test-cmd "npm test -- {tests}" [options]

Options
  --repo DIR             Repository to inspect (default: .)
  --base REF             Base ref (default: origin/main, main, origin/master, master, else HEAD~1)
  --head REF             Head ref (default: HEAD)
  --test-cmd CMD         Command that runs the tests; {tests} is replaced with the changed test paths.
                         Defaults to testCmd in .redreceipt.json on the base commit.
  --claim FILE           File holding the pull request description, for the claim/diff check
  --tests GLOBS          Operator override for test file patterns (comma separated)
  --support GLOBS        Operator override for test fixture patterns (comma separated)
  --source GLOBS         Operator override for source file patterns (comma separated)
  --sandbox docker|none  Where the code runs (default: docker)
  --image IMAGE          Container image for the sandbox (or sandbox.image in the config)
  --timeout SECONDS      Per-run timeout (default: 900, or sandbox.timeoutSeconds in the config)
  --allow-unsandboxed    Run without a sandbox. Local use only; never in CI.
  --json FILE            Write the machine-readable result
  --receipt FILE         Write the Markdown receipt
  --print-receipt        Print the receipt to stdout
  --quiet                Only print the verdict line
  --help                 Show this help

Exit codes: 0 verified · 1 not verified · 2 error or inconclusive`;

// ---------------------------------------------------------------------------
// Glob matching
// ---------------------------------------------------------------------------
// Minimal glob matcher: supports **, *, ? and literal segments. No dependencies.
export function globToRegExp(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') { i += 1; out += '(?:.*/)?'; } else { out += '.*'; }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(char)) {
      out += '\\' + char;
    } else {
      out += char;
    }
  }
  return new RegExp('^' + out + '$');
}

export function matchesAny(file, patterns = []) {
  const normalised = file.replace(/^\.\//, '');
  return patterns.some((pattern) => globToRegExp(pattern).test(normalised));
}

// ---------------------------------------------------------------------------
// Configuration (read from the base commit)
// ---------------------------------------------------------------------------
const CONFIG_PATH = '.redreceipt.json';

const DEFAULTS = {
  testCmd: null,
  tests: ['test/**', 'tests/**', '**/*.test.*', '**/*.spec.*', '**/*_test.go', '**/test_*.py'],
  support: ['fixtures/**', '**/fixtures/**', 'testdata/**', '**/testdata/**', '__fixtures__/**'],
  source: ['src/**', 'lib/**', 'app/**', 'pkg/**', 'cmd/**', '*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx', '*.go', '*.py', '*.rs', '*.java', '*.rb', '*.php', '*.c', '*.cc', '*.h'],
  docs: ['docs/**', '*.md', '**/*.md', 'LICENSE', '.github/**'],
  requireTest: true,
  sandbox: { mode: 'docker', image: null, memory: '2g', cpus: '2', pidsLimit: 512, network: 'none', timeoutSeconds: 900 },
};

function merge(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = merge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

// Config is read from the BASE commit only. A pull request cannot loosen its own gate.
export function loadConfig(repoDir, baseRef) {
  let raw = null;
  try {
    raw = execFileSync('git', ['-C', repoDir, 'show', `${baseRef}:${CONFIG_PATH}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    raw = null;
  }
  if (!raw) return { config: merge(DEFAULTS, {}), source: 'defaults', raw: null };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${CONFIG_PATH} on ${baseRef} is not valid JSON: ${error.message}`);
  }
  return { config: merge(DEFAULTS, parsed), source: `${baseRef}:${CONFIG_PATH}`, raw };
}

// True when the pull request itself changes the gate's config (it is ignored, and the run says so).
function headChangesConfig(changedFiles) {
  return changedFiles.some((file) => file.path === CONFIG_PATH);
}

// ---------------------------------------------------------------------------
// Git plumbing
// ---------------------------------------------------------------------------
function git(repoDir, args, options = {}) {
  return execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
}

function revParse(repoDir, ref) {
  return git(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
}

function mergeBase(repoDir, base, head) {
  return git(repoDir, ['merge-base', base, head]).trim();
}

const STATUS = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange' };

function changedFiles(repoDir, from, to) {
  const raw = git(repoDir, ['diff', '--name-status', '-M', from, to]);
  const files = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const code = parts[0][0];
    if (code === 'R' || code === 'C') {
      files.push({ status: STATUS[code], path: parts[2], from: parts[1] });
    } else {
      files.push({ status: STATUS[code] || 'changed', path: parts[1] });
    }
  }
  return files;
}

function fileAt(repoDir, ref, path) {
  return git(repoDir, ['show', `${ref}:${path}`], { stdio: ['ignore', 'pipe', 'ignore'] });
}

function diffOf(repoDir, from, to, paths = []) {
  return git(repoDir, ['diff', '--unified=0', from, to, '--', ...paths]);
}

function addWorktree(repoDir, dir, ref) {
  git(repoDir, ['worktree', 'add', '--detach', '--quiet', dir, ref]);
}

function removeWorktree(repoDir, dir) {
  try { git(repoDir, ['worktree', 'remove', '--force', dir]); } catch { /* best effort */ }
}

function checkoutPathsFrom(repoDir, ref, paths) {
  if (!paths.length) return;
  git(repoDir, ['checkout', ref, '--', ...paths]);
}

// ---------------------------------------------------------------------------
// Running the code under test
// ---------------------------------------------------------------------------
// Environment handed to the code under test: no tokens, no credentials, nothing inherited
// beyond PATH. Anything the runner needs to keep is opt-in via extraEnv.
function cleanEnv(extra = {}) {
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: '/tmp',
    CI: 'true',
    LANG: 'C.UTF-8',
    TZ: 'UTC',
  };
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

function dockerArgs({ image, workdir, command, sandbox }) {
  const args = ['run', '--rm'];
  args.push('--network', sandbox.network || 'none');
  if (sandbox.memory) args.push('--memory', String(sandbox.memory));
  if (sandbox.cpus) args.push('--cpus', String(sandbox.cpus));
  if (sandbox.pidsLimit) args.push('--pids-limit', String(sandbox.pidsLimit));
  args.push('--read-only');
  args.push('--tmpfs', '/tmp:rw,noexec,nosuid,size=512m');
  args.push('-v', `${workdir}:/work`);
  args.push('-w', '/work');
  args.push('--user', sandbox.user || '65534:65534');
  args.push('-e', 'CI=true', '-e', 'HOME=/tmp', '-e', 'LANG=C.UTF-8');
  args.push(image);
  args.push('sh', '-lc', command);
  return args;
}

function hasDocker() {
  const probe = spawnSync('docker', ['--version'], { encoding: 'utf8' });
  return probe.status === 0;
}

function runCommand({ command, cwd, timeoutSeconds, sandbox, image, allowUnsandboxed }) {
  const started = Date.now();
  let argv;
  let usedSandbox = 'none';
  if (sandbox === 'docker') {
    if (!image) throw new Error('sandbox "docker" needs an image (set sandbox.image in .redreceipt.json or pass --image)');
    argv = { cmd: 'docker', args: dockerArgs({ image, workdir: cwd, command, sandbox: sandboxOptions(image, timeoutSeconds) }) };
    usedSandbox = 'docker';
  } else {
    if (!allowUnsandboxed) throw new Error('refusing to run pull-request code outside a sandbox: pass --sandbox docker, or --allow-unsandboxed to accept the risk locally');
    argv = { cmd: 'sh', args: ['-lc', command] };
  }
  const result = spawnSync(argv.cmd, argv.args, {
    cwd: usedSandbox === 'docker' ? process.cwd() : cwd,
    env: cleanEnv(),
    encoding: 'utf8',
    timeout: Math.max(1, timeoutSeconds) * 1000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const timedOut = result.error && result.error.code === 'ETIMEDOUT';
  return {
    exitCode: timedOut ? 124 : (result.status === null ? 125 : result.status),
    timedOut: Boolean(timedOut),
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    durationMs: Date.now() - started,
    sandbox: usedSandbox,
  };
}

function sandboxOptions(image, timeoutSeconds) {
  return { image, network: 'none', memory: '2g', cpus: '2', pidsLimit: 512, timeoutSeconds };
}

// ---------------------------------------------------------------------------
// Deterministic diff checks
// ---------------------------------------------------------------------------
// Two cheap, deterministic checks that run on the diff itself. Neither one guesses authorship:
// they only ask whether the change keeps its promise.

const SKIP_PATTERNS = [
  { re: /^\+\s*(it|test|describe|context)\.(skip|todo)\s*\(/m, code: 'test-skipped', message: 'the change adds a skipped test' },
  { re: /^\+\s*(xit|xdescribe|xtest)\s*\(/m, code: 'test-skipped', message: 'the change adds a disabled test' },
  { re: /^\+.*@pytest\.mark\.skip/m, code: 'test-skipped', message: 'the change adds a pytest skip marker' },
  { re: /^\+.*t\.Skip(\(|f\()/m, code: 'test-skipped', message: 'the change adds a Go skip' },
  { re: /^\+.*#\[ignore\]/m, code: 'test-skipped', message: 'the change adds a Rust ignore attribute' },
  { re: /^\+\s*(it|test|describe)\.only\s*\(/m, code: 'test-focused', message: 'the change adds a focused test, which silences the rest of the suite' },
];

const ASSERTION = /^-.*(\bassert\b|\bassertEqual|\bexpect\s*\(|\bshould\.|\bt\.(Error|Fatal|Fatalf)\b|\brequire\.\w+\()/;

export function inspectTestDiff(diffText) {
  const flags = [];
  for (const { re, code, message } of SKIP_PATTERNS) {
    if (re.test(diffText)) flags.push({ code, message });
  }
  const removedAssertions = diffText.split('\n').filter((line) => ASSERTION.test(line)).length;
  const addedAssertions = diffText.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).filter((line) => /\b(assert|assertEqual|expect\s*\(|should\.|t\.(Error|Fatal|Fatalf)|require\.\w+\()/.test(line)).length;
  if (removedAssertions > addedAssertions && removedAssertions > 0) {
    flags.push({ code: 'assertions-removed', message: `the change removes ${removedAssertions} assertion line(s) and adds ${addedAssertions}` });
  }
  return flags;
}

const FIX_CLAIM = /\b(fix|fixes|fixed|fixing|resolve[sd]?|resolving|close[sd]?|closing|bug|regression|broken|crash(es|ed)?)\b/i;

export function inspectClaim(claimText, { sourceFiles, tests, docs }) {
  if (!claimText) return [];
  if (!FIX_CLAIM.test(claimText)) return [];
  if (sourceFiles.length > 0) return [];
  if (tests.length > 0 || docs.length > 0) {
    return [{ code: 'claim-mismatch', message: 'the description claims a fix, but no source file changed (docs or tests only)' }];
  }
  return [{ code: 'claim-mismatch', message: 'the description claims a fix, but the change touches no source file' }];
}

// ---------------------------------------------------------------------------
// The receipt
// ---------------------------------------------------------------------------
const MAX_LINE = 200;
const MAX_EVIDENCE_LINES = 12;

// Everything that came from the pull request is untrusted text: strip control characters and
// terminal escapes, cap line length, and escape markdown table separators.
export function sanitize(text, maxLines = MAX_EVIDENCE_LINES) {
  const plain = String(text || '')
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  const lines = plain.split('\n').map((line) => line.replace(/\s+$/, '')).filter((line) => line.length > 0);
  return lines.slice(-maxLines).map((line) => (line.length > MAX_LINE ? line.slice(0, MAX_LINE) + '…' : line));
}

const cell = (value) => String(value).replace(/\|/g, '\\|').replace(/\n/g, ' ');

const VERDICT_TITLE = {
  verified: 'Verified: the changed tests fail without the fix and pass with it',
  test_does_not_catch: 'Not verified: the changed tests pass without the fix, so they prove nothing',
  fix_broken: 'Not verified: the fix does not make its own test pass',
  no_test: 'Not verified: the change claims a fix but adds or changes no test',
  inconclusive: 'Inconclusive: the runs did not produce a usable red/green pair',
  skipped: 'Skipped: nothing in this change needs a fix receipt',
};

export function renderReceipt(result) {
  const lines = [];
  lines.push('## RedReceipt check');
  lines.push('');
  lines.push(`**${VERDICT_TITLE[result.verdict] || result.verdict}**`);
  lines.push('');
  lines.push('| Check | Result |');
  lines.push('| --- | --- |');
  lines.push(`| Base commit (without the fix) | ${cell(describeRun(result.baseRun, 'red expected'))} |`);
  lines.push(`| Head commit (with the fix) | ${cell(describeRun(result.headRun, 'green expected'))} |`);
  lines.push(`| Tests changed | ${cell(result.tests.length ? result.tests.join(', ') : 'none')} |`);
  lines.push(`| Source changed | ${cell(result.sourceFiles.length ? result.sourceFiles.slice(0, 6).join(', ') + (result.sourceFiles.length > 6 ? ` +${result.sourceFiles.length - 6} more` : '') : 'none')} |`);
  lines.push(`| Gate config | ${cell(result.configSource)} |`);
  lines.push(`| Sandbox | ${cell(result.sandbox)} |`);
  lines.push('');
  if (result.flags.length) {
    lines.push('**Flags**');
    lines.push('');
    for (const flag of result.flags) lines.push(`- \`${flag.code}\` ${flag.message}`);
    lines.push('');
  }
  for (const [label, run] of [['Base run output (tail)', result.baseRun], ['Head run output (tail)', result.headRun]]) {
    if (!run) continue;
    const evidence = sanitize(run.stderr || run.stdout);
    if (!evidence.length) continue;
    lines.push(`<details><summary>${label}</summary>`);
    lines.push('');
    lines.push('```');
    lines.push(...evidence);
    lines.push('```');
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }
  lines.push(`<sub>redreceipt ${result.version} · ${result.generatedAt} · nothing here was authored by the pull request under test</sub>`);
  return lines.join('\n') + '\n';
}

function describeRun(run, expected) {
  if (!run) return `not run (${expected})`;
  if (run.timedOut) return `timed out after ${Math.round(run.durationMs / 1000)}s`;
  return `exit ${run.exitCode} in ${(run.durationMs / 1000).toFixed(1)}s`;
}

function parseArgs(argv) {
  const options = { repo: '.', sandbox: 'docker', printReceipt: false, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--repo') options.repo = next();
    else if (arg === '--base') options.base = next();
    else if (arg === '--head') options.head = next();
    else if (arg === '--test-cmd') options.testCmd = next();
    else if (arg === '--claim') options.claim = next();
    else if (arg === '--tests') options.tests = next().split(',').map((v) => v.trim()).filter(Boolean);
    else if (arg === '--support') options.support = next().split(',').map((v) => v.trim()).filter(Boolean);
    else if (arg === '--source') options.source = next().split(',').map((v) => v.trim()).filter(Boolean);
    else if (arg === '--sandbox') options.sandbox = next();
    else if (arg === '--image') options.image = next();
    else if (arg === '--timeout') options.timeout = Number(next());
    else if (arg === '--allow-unsandboxed') options.allowUnsandboxed = true;
    else if (arg === '--json') options.json = next();
    else if (arg === '--receipt') options.receipt = next();
    else if (arg === '--print-receipt') options.printReceipt = true;
    else if (arg === '--quiet') options.quiet = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (!['docker', 'none'].includes(options.sandbox)) throw new Error('--sandbox must be docker or none');
  return options;
}

function defaultBase(repoDir) {
  for (const ref of ['origin/main', 'main', 'origin/master', 'master']) {
    try { return revParse(repoDir, ref); } catch { /* try the next one */ }
  }
  return revParse(repoDir, 'HEAD~1');
}

function quoteList(paths) {
  return paths.map((file) => (/\s/.test(file) ? JSON.stringify(file) : file)).join(' ');
}

export function classify(files, config) {
  const live = files.filter((file) => file.status !== 'deleted');
  return {
    tests: live.filter((file) => matchesAny(file.path, config.tests)).map((file) => file.path),
    support: live.filter((file) => !matchesAny(file.path, config.tests) && matchesAny(file.path, config.support)).map((file) => file.path),
    sourceFiles: live.filter((file) => matchesAny(file.path, config.source) && !matchesAny(file.path, config.tests)).map((file) => file.path),
    docs: live.filter((file) => matchesAny(file.path, config.docs) && !matchesAny(file.path, config.source)).map((file) => file.path),
    deletedTests: files.filter((file) => file.status === 'deleted' && matchesAny(file.path, config.tests)).map((file) => file.path),
  };
}

export function decide({ tests, baseRun, headRun }) {
  if (!tests.length) return 'no_test';
  if (!baseRun || !headRun) return 'inconclusive';
  if (baseRun.timedOut || headRun.timedOut) return 'inconclusive';
  const baseRed = baseRun.exitCode !== 0;
  const headGreen = headRun.exitCode === 0;
  if (baseRed && headGreen) return 'verified';
  if (!baseRed && headGreen) return 'test_does_not_catch';
  if (baseRed && !headGreen) return 'fix_broken';
  return 'inconclusive';
}

// Test runners need the repo's installed dependencies, which live outside git.
// Symlinking keeps the base run honest: it fails on the assertion, not on a missing module.
async function linkDependencies(repoDir, treeDir) {
  for (const name of ['node_modules', '.venv', 'vendor']) {
    const from = path.join(repoDir, name);
    const to = path.join(treeDir, name);
    try {
      await stat(from);
      await symlink(from, to, 'dir');
    } catch { /* absent, or already there */ }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); process.exit(0); }
  const repoDir = path.resolve(options.repo);
  const baseRef = options.base ? revParse(repoDir, options.base) : defaultBase(repoDir);
  const headRef = revParse(repoDir, options.head || 'HEAD');
  const base = mergeBase(repoDir, baseRef, headRef);
  const files = changedFiles(repoDir, base, headRef);
  const loaded = loadConfig(repoDir, baseRef);
  const config = loaded.config;
  // Operator-supplied overrides come from the workflow file, never from the pull request.
  if (options.tests) config.tests = options.tests;
  if (options.support) config.support = options.support;
  if (options.source) config.source = options.source;
  const configSource = loaded.source + (options.tests || options.support || options.source ? ' + operator overrides' : '');
  const classified = classify(files, config);
  const claimText = options.claim ? await readFile(options.claim, 'utf8') : '';
  const flags = [];
  if (headChangesConfig(files)) {
    flags.push({ code: 'config-from-pr', message: `${CONFIG_PATH} is changed by this pull request; it was ignored and the base version was used` });
  }
  if (classified.deletedTests.length) {
    flags.push({ code: 'test-removed', message: `the change deletes ${classified.deletedTests.length} test file(s): ${classified.deletedTests.slice(0, 4).join(', ')}` });
  }
  if (classified.tests.length) {
    const testDiff = diffOf(repoDir, base, headRef, classified.tests);
    flags.push(...inspectTestDiff(testDiff));
  }
  flags.push(...inspectClaim(claimText, classified));

  const testCmd = options.testCmd || config.testCmd;
  const sandbox = options.sandbox;
  const image = options.image || config.sandbox.image;
  const timeoutSeconds = options.timeout || config.sandbox.timeoutSeconds || 900;

  const result = {
    tool: 'redreceipt',
    version: VERSION,
    generatedAt: new Date().toISOString(),
    base: { ref: options.base || baseRef, commit: base },
    head: { ref: options.head || 'HEAD', commit: headRef },
    tests: classified.tests,
    support: classified.support,
    sourceFiles: classified.sourceFiles,
    docs: classified.docs,
    flags,
    configSource,
    sandbox: sandbox === 'docker' ? `docker ${image || '(no image)'}` : 'none (unsandboxed)',
    command: testCmd,
    baseRun: null,
    headRun: null,
    verdict: 'inconclusive',
  };

  if (!testCmd) throw new Error(`no test command: pass --test-cmd, or set testCmd in ${CONFIG_PATH} on the base commit`);
  if (sandbox === 'docker' && !hasDocker()) {
    throw new Error('docker is not available; refusing to run pull-request code unsandboxed (pass --sandbox none --allow-unsandboxed only for local experiments)');
  }

  const scratch = await mkdtemp(path.join(tmpdir(), 'redreceipt-'));
  const baseTree = path.join(scratch, 'base');
  const headTree = path.join(scratch, 'head');
  try {
    if (classified.tests.length) {
      addWorktree(repoDir, baseTree, base);
      addWorktree(repoDir, headTree, headRef);
      // The base tree gets the pull request's tests and test fixtures, but none of its source:
      // that is what "without the fix" means.
      checkoutPathsFrom(baseTree, headRef, [...classified.tests, ...classified.support]);
      await linkDependencies(repoDir, baseTree);
      await linkDependencies(repoDir, headTree);
      const command = testCmd.includes('{tests}') ? testCmd.replaceAll('{tests}', quoteList(classified.tests)) : testCmd;
      const runOptions = { command, timeoutSeconds, sandbox, image, allowUnsandboxed: options.allowUnsandboxed };
      result.baseRun = runCommand({ ...runOptions, cwd: baseTree });
      result.headRun = runCommand({ ...runOptions, cwd: headTree });
    }
    result.verdict = decide({ tests: classified.tests, baseRun: result.baseRun, headRun: result.headRun });
  } finally {
    removeWorktree(repoDir, baseTree);
    removeWorktree(repoDir, headTree);
    await rm(scratch, { recursive: true, force: true });
  }

  const receipt = renderReceipt(result);
  if (options.json) await writeFile(options.json, JSON.stringify(result, null, 2) + '\n');
  if (options.receipt) await writeFile(options.receipt, receipt);
  if (options.printReceipt) console.log(receipt);
  if (!options.quiet && !options.printReceipt) {
    console.log(`redreceipt: ${result.verdict}`);
    console.log(`  base ${result.base.commit.slice(0, 10)} → ${result.baseRun ? `exit ${result.baseRun.exitCode}` : 'not run'}`);
    console.log(`  head ${result.head.commit.slice(0, 10)} → ${result.headRun ? `exit ${result.headRun.exitCode}` : 'not run'}`);
    for (const flag of flags) console.log(`  flag ${flag.code}: ${flag.message}`);
  }
  if (result.verdict === 'verified') process.exit(0);
  if (result.verdict === 'inconclusive') process.exit(2);
  process.exit(1);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`redreceipt: ${error.message}`);
    process.exit(2);
  });
}
