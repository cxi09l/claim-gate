# RedReceipt

A pull request says "this fixes the bug". RedReceipt makes it prove that, before a maintainer spends an hour on it.

**Status: v0.1.0, early.** One test command per repository, no flake history yet, no comment posting. It is in use on its author's own repositories first.

For the tests a pull request adds or changes, it runs them twice:

1. against the **base commit**, with the pull request's tests and fixtures but none of its source. They must **fail**.
2. against the **head commit**. They must **pass**.

A test that passes without the fix proves nothing, and the receipt says exactly that. Nothing here judges who wrote the code or how. It only asks whether the claim holds.

```
$ node redreceipt.mjs --repo . --base origin/main --test-cmd "npm test -- {tests}"
redreceipt: verified
  base 4d063b29 → exit 1
  head 236c65ee → exit 0
```

## What a receipt looks like

**Verified: the changed tests fail without the fix and pass with it**

| Check | Result |
| --- | --- |
| Base commit (without the fix) | exit 1 in 8.4s |
| Head commit (with the fix) | exit 0 in 8.4s |
| Tests changed | test.mjs |
| Source changed | focus-audit.mjs |
| Gate config | defaults + operator overrides |
| Sandbox | none (unsandboxed) |

<details><summary>Base run output (tail)</summary>

```
  duration_ms: 26.854567
  type: 'test'
  ...
1..10
# tests 10
# suites 0
# pass 9
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 8354.950965
```

</details>

<details><summary>Head

A test that passes without the fix produces the opposite verdict:

```
**Not verified: the changed tests pass without the fix, so they prove nothing**

| Base commit (without the fix) | exit 0 |
| Head commit (with the fix)    | exit 0 |
```

## Verdicts

| Verdict | Meaning | Exit |
| --- | --- | --- |
| `verified` | the changed tests fail without the fix and pass with it | 0 |
| `test_does_not_catch` | they pass without the fix, so they prove nothing | 1 |
| `fix_broken` | they fail with the fix too | 1 |
| `no_test` | the change claims a fix and adds no test | 1 |
| `inconclusive` | the runs did not produce a usable red/green pair (timeout, runner error) | 2 |

## Flags

- `test-skipped`, `test-focused`: the change adds a skipped or focused test.
- `assertions-removed`: the change removes more assertion lines than it adds.
- `test-removed`: the change deletes test files.
- `claim-mismatch`: the description claims a fix and no source file changed.
- `config-from-pr`: the pull request edits `.redreceipt.json`; it was ignored and the base version was used.

## Configuration

`.redreceipt.json` on the **base branch** (never from the pull request):

```json
{
  "testCmd": "npm test -- {tests}",
  "tests": ["test/**", "**/*.test.*"],
  "support": ["fixtures/**", "testdata/**"],
  "source": ["src/**", "*.mjs"],
  "sandbox": { "mode": "docker", "image": "node:22", "memory": "2g", "cpus": "2", "timeoutSeconds": 900 }
}
```

## Security

The pull request's code is untrusted and the gate treats it that way:

- every run happens in a container: no network, read-only root, tmpfs `/tmp`, non-root user, memory, CPU and PID limits, wall-clock timeout;
- the environment is rebuilt from scratch (`PATH`, `HOME`, `CI`, `LANG`, `TZ`). No token, no API key, no credential of any kind reaches the code under test;
- the workflow needs `contents: read` and nothing else. The verdict is the job status plus the job summary, so no write scope is required;
- the gate's own rules come from the base commit; a pull request cannot loosen them;
- test output is untrusted text: control characters and terminal escapes are stripped, lines are capped, and it is never executed.

Never run this on `pull_request_target` with a write token. See [DESIGN.md](DESIGN.md) for the full threat model and the residual risks.

## Use as a GitHub Action

```yaml
name: redreceipt
on: pull_request
permissions:
  contents: read
jobs:
  claim:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: cxi09l/redreceipt@main
        with:
          test-command: 'npm test -- {tests}'
          image: 'node:22'
```

`sandbox` defaults to `docker`: the tests run in a container with no network. Set `sandbox: none` only when the tests need something the container cannot give them (a browser, a database, a service), and only on ephemeral runners with `permissions: contents: read` and no secrets. The job is then the boundary instead of the container, which is weaker: say so in your own docs.

Start it in shadow mode (the job may fail, nothing is blocked), watch the receipts for a week, then make it a required check.

## Tests

```
node --test redreceipt.test.mjs
```

Ten tests: glob matching, classification, the verdict table, the diff checks, receipt sanitisation, and four end-to-end runs against throwaway git repositories (a real fix, a test that proves nothing, a fix with no test, and a pull request that tries to loosen the gate through its own config).

## Limits

- The container image has to carry the toolchain and the project's dependencies; the action does not install anything.
- Tests that need a database, a browser or network access will not run under `--network none` until the project adds a service image.
- The base run uses the pull request's tests against the base source. A test that only compiles against a new API fails with a build error, which is red but is not the same as catching the bug: the receipt shows the tail of the output so a human can tell the difference.

MIT.
