# RedReceipt

A pull request says "this fixes the bug". RedReceipt makes it prove that, before a maintainer spends an hour on it.

**Status: v0.2.0, early.** In use on its author's own repositories first.

For the tests a pull request adds or changes, it runs them twice:

1. against the **base commit**, with the pull request's tests and fixtures but none of its source. They must **fail**.
2. against the **head commit**. They must **pass**.

A test that passes without the fix proves nothing, and the receipt says exactly that. Nothing here judges who wrote the code or how. It only asks whether the claim holds.

```
$ npx redreceipt --stack go
redreceipt: verified (go)
  base 4d063b29 → exit 1
  head 236c65ee → exit 0
```

## Add it to a repository

Copy [redreceipt.yml](redreceipt.yml) to `.github/workflows/redreceipt.yml`. That is the whole setup: the stack is detected, and every pull request gets the check.

```yaml
name: RedReceipt
on: pull_request
permissions: { contents: read, pull-requests: write }
jobs:
  redreceipt:
    name: RedReceipt
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: cxi09l/redreceipt@v0.2.1
        with: { comment: true }
```

Or call the [reusable workflow](.github/workflows/redreceipt.yml) so the revision stays in one place:

```yaml
jobs:
  redreceipt:
    uses: cxi09l/redreceipt/.github/workflows/redreceipt.yml@v0.2.1
```

`redreceipt init --write` writes the file for you, picks the stack, and prints the badge.

Pin the tag you audited (`@v0.2.0`); `@main` follows development and is not what a required check should run.

Start it in shadow mode (the job may fail, nothing is blocked), watch the receipts for a week, then require the check.

## Stacks

The stack supplies the container image and a default test command, so most repositories need no inputs.

| `stack` | Detected from | Image | Default command |
| --- | --- | --- | --- |
| `node` | `package.json` | `node:22` | `npm test -- {tests}` |
| `python` | `pyproject.toml`, `setup.py`, `requirements.txt`, … | `python:3.12` | `python -m pytest -q {tests}` |
| `go` | `go.mod` | `golang:1.26` | `go test {test-dirs}` |
| `rust` | `Cargo.toml` | `rust:1` | `cargo test` |

Two placeholders, because runners disagree about what they take: `{tests}` is the changed test files (pytest, node, jest), `{test-dirs}` is the directories that hold them (`go test ./pkg/a ./pkg/b`).

Dependencies are the one thing a container cannot guess. Either use an image that already has them, or add a setup step that runs in both trees:

```yaml
with:
  setup-command: 'npm ci'          # or: pip install -e .
  network: bridge                  # only if that install needs egress
```

`network: bridge` keeps the container, its limits, its read-only root and its empty environment; it only allows outbound traffic. The default is `none`. If a run fails because it could not reach the network, the receipt carries a `network-blocked` flag saying so.

## The receipt

Posted as a pull request comment (updated in place on each push), in the job summary, and as a file:

```
**Verified: the changed tests fail without the fix and pass with it**

`without the fix` ❌ fail (exit 1, 2.1s) → `with the fix` ✅ pass (exit 0, 2.3s)

| Check | Result |
| --- | --- |
| Base commit (without the fix) | exit 1 in 2.1s |
| Head commit (with the fix) | exit 0 in 2.3s |
| Tests changed | calc_test.go |
| Source changed | calc.go |
| Sandbox | docker golang:1.26 (network none) |
```

with the tail of both runs in collapsible blocks, so a human can tell "the test caught the bug" from "the test did not compile".

## Verdicts

| Verdict | Meaning | Exit |
| --- | --- | --- |
| `verified` | the changed tests fail without the fix and pass with it | 0 |
| `test_does_not_catch` | they pass without the fix, so they prove nothing | 1 |
| `fix_broken` | they fail with the fix too | 1 |
| `no_test` | the change claims a fix and adds or changes no test | 1 |
| `skipped` | nothing to prove: docs-only change, or no fix claimed | 0 |
| `inconclusive` | the runs did not produce a usable red/green pair (timeout, runner error) | 2 |

`skipped` is why a required check is safe: a README typo or a feature pull request does not go red just for having no test.

## Where prow runs the tests

Some projects run pull request tests on prow presubmits rather than GitHub Actions. A shadow workflow there is a second CI surface, so scope it to what it can actually judge and say in the file what the container needs.

```yaml
on:
  pull_request:
    paths:
      - '**/*_test.go'      # start with the unit tests
      - 'pkg/**'
jobs:
  redreceipt:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: cxi09l/redreceipt@v0.2.1   # pin by SHA if your project requires it
        with:
          stack: go
          tests: '**/*_test.go'          # operator setting, never read from the pull request
          image: ghcr.io/OWNER/go-test:1.26  # Go plus gotestsum, with a warm module cache
          network: bridge                # only if modules are not vendored or cached
          comment: true
```

Two things decide whether this works on a given repository:

- **the image.** The container carries the toolchain and the dependencies. A repository that does not vendor needs either a warm module cache in the image or `network: bridge`.
- **the scope.** One test command per repository, so point it at the shard you want judged (unit tests first). Receipts across every suite are noise on one screen.

## Requiring the check

The job is named `RedReceipt`, so it appears as that check on every pull request.

1. Settings → Branches → your protected branch → Require status checks to pass → add **RedReceipt**.
2. Badge for the README:

```markdown
[![RedReceipt](https://github.com/OWNER/REPO/actions/workflows/redreceipt.yml/badge.svg)](https://github.com/OWNER/REPO/actions/workflows/redreceipt.yml)
```

## Flags

- `test-skipped`, `test-focused`: the change adds a skipped or focused test.
- `assertions-removed`: the change removes more assertion lines than it adds.
- `test-removed`: the change deletes test files.
- `claim-mismatch`: the description claims a fix and no source file changed.
- `config-from-pr`: the pull request edits `.redreceipt.json`; it was ignored and the base version was used.
- `network-blocked`: a run could not reach the network, so dependencies could not be installed.

## Configuration

`.redreceipt.json` on the **base branch** (never from the pull request):

```json
{
  "testCmd": "npm test -- {tests}",
  "setupCmd": "npm ci",
  "tests": ["test/**", "**/*.test.*"],
  "support": ["fixtures/**", "testdata/**"],
  "source": ["src/**", "*.mjs"],
  "sandbox": { "mode": "docker", "image": "node:22", "network": "none", "memory": "2g", "cpus": "2", "timeoutSeconds": 900 }
}
```

## Security

The pull request's code is untrusted and the gate treats it that way:

- every run happens in a container: read-only root, non-root user, memory, CPU and PID limits, wall-clock timeout, no network unless you ask for `bridge`;
- the environment is rebuilt from scratch (`PATH`, `HOME`, `CI`, `LANG`, `TZ`). No token, no API key, no credential of any kind reaches the code under test;
- the gate needs `contents: read`. The comment step needs `pull-requests: write` and gets it in a separate step that never touches the code under test; on a fork's read-only token it posts nothing and says so;
- the gate's own rules come from the base commit; a pull request cannot loosen them;
- test output is untrusted text: control characters and terminal escapes are stripped, lines are capped, and it is never executed.

Never run this on `pull_request_target` with a write token. See [DESIGN.md](DESIGN.md) for the threat model and the residual risks.

## Use it locally

```bash
node redreceipt.mjs --stack go --sandbox docker
node redreceipt.mjs init --write
```

Exit codes: `0` verified or skipped · `1` not verified · `2` error or inconclusive.

## Tests

```
node --test redreceipt.test.mjs
```

Twenty-one tests: glob matching, classification, the verdict table, the diff checks, receipt sanitisation, stack detection, placeholder expansion, the generated workflow, and end-to-end runs against throwaway git repositories (Node, Go and Python; a real fix, a test that proves nothing, a fix with no test, a docs-only change, and a pull request that tries to loosen the gate through its own config).

## Limits

- The container image has to carry the toolchain and the project's dependencies; the action installs nothing unless you give it a `setup-command`.
- Tests that need a database, a browser or a service will not run under `--network none` until the project adds a service image, or until the job itself is the boundary (`sandbox: none` on an ephemeral runner).
- The base run uses the pull request's tests against the base source. A test that only compiles against a new API fails with a build error: red, but not the same as catching the bug. The receipt shows the tail of the output so a human can tell the difference.
- One test command per repository.

MIT, see [LICENSE](LICENSE).
