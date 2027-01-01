# RedReceipt — design

## The problem

The cost of writing a patch collapsed; the cost of reviewing one did not.

- Linux Foundation Research, 20 Oct 2026: 59% of maintainers report rising contribution volume (69% in large projects); 25% of incoming pull requests are estimated to be low-quality "AI slop", 31% in large projects; 64% of large-project maintainers report longer review times; maintainer burnout is now the top concern for large projects (63%). https://www.linuxfoundation.org/press/new-lf-research-survey-shows-generative-ai-cuts-open-source-coding-time-in-half-but-25-of-incoming-pull-requests-are-considered-ai-slop
- GitHub, 12 Feb 2026: "The cost to create has dropped but the cost to review has not." GitHub is exploring criteria-based gating and automated triage; nothing is shipped. https://github.blog/open-source/maintainers/welcome-to-the-eternal-september-of-open-source-heres-what-we-plan-to-do-for-maintainers/
- Kubernetes maintainer blog, 26 Jun 2026: "if you cannot personally explain changes that AI helped generate, your PR will be closed", and the project documents how to bring in AI review tooling and looks for maintainers to test-drive it in kubernetes-sigs repos. https://www.kubernetes.dev/blog/2026/06/26/open-source-maintainership-in-the-age-of-ai/
- Envoy's AI policy states its goal as "save reviewers time"; at CNCF on 2 Dec 2026 its maintainers reported 332 security reports in 2026 against 19 in 2025, with 1–8 hours to debug and answer one. https://github.com/envoyproxy/envoy/blob/main/CONTRIBUTING.md

Projects wrote the rule ("a test that fails without the fix", "the author must own the change") and have no way to enforce it. Reviewers do it by hand, per pull request.

## What it does

For the tests a pull request adds or changes, run them twice:

1. on the **base commit**, with the pull request's tests and fixtures but none of its source — they must fail;
2. on the **head commit** — they must pass.

Verdicts: `verified`, `test_does_not_catch`, `fix_broken`, `no_test`, `skipped`, `inconclusive`. Deterministic diff checks add `test-skipped`, `test-focused`, `assertions-removed`, `test-removed`, `claim-mismatch`, `config-from-pr`. The output is a check status, a Markdown receipt, and a JSON file.

## What it does not do

No authorship judgement, no AI detection, no "slop score". It does not decide whether a pull request merges, and it does not replace review. It answers one question: does the change keep its promise?

That restraint is deliberate. Envoy and Kubernetes both allow AI-assisted contributions and put the burden on ownership and verification. A gate that argues about who wrote the code would fight those policies; a gate that asks for evidence enforces them.

## Security and threat model

**Asset:** the maintainer's CI runner, the repository, and every secret the project's CI can reach.

**Adversary:** anyone who can open a pull request. Their code runs inside the job, so it is untrusted by definition.

**Rule 1 — isolation.** Every run happens in a container: `--network none`, `--read-only` root, tmpfs `/tmp`, non-root uid, `--memory`, `--cpus`, `--pids-limit`, and a wall-clock timeout. The pull request's code never executes on the runner host. For hostile repositories, run the job on a VM-backed runner or under gVisor.

Two deliberate relaxations, both opt-in and both visible in the receipt:

- `/tmp` is mounted `rw,nosuid,nodev` without `noexec`. Toolchains compile a binary and then run it (`go test` does exactly this), so `noexec` breaks the languages the gate is meant to support. The code under test already runs as nobody with a read-only root and an empty environment.
- `network: bridge` allows egress for dependency installs. Without it a container that has no pre-installed modules cannot resolve them, which is the most common first-run failure. The container, the limits, the read-only root and the empty environment all stay. The default is still `none`, and a run that fails because it could not reach the network is flagged `network-blocked` rather than left to the log.

**Rule 2 — no secrets.** The environment is rebuilt from scratch: `PATH`, `HOME`, `CI`, `LANG`, `TZ`. Nothing is inherited. The gate never asks for a token, an API key or a credential, and `pull_request` runs from forks get a read-only token from GitHub regardless. If the project's tests need secrets, they do not belong in this job.

**Rule 3 — a read-only gate.** The gate itself needs `contents: read`. The verdict is the job status plus `$GITHUB_STEP_SUMMARY`, so no write scope is required to be useful. The optional receipt comment runs in a later step of the same job, holds `pull-requests: write`, and touches only the issue-comments API: it never runs, imports or evaluates anything from the change under test, and the step that does run that code never sees the token. On a fork's read-only token the comment fails soft and says so. The stronger shape, for a project that wants it, is a separate `workflow_run` job on the default branch that reads an artifact. Never run this on `pull_request_target` with a write token: that is the configuration that turns a review bot into a remote-code-execution hole.

**Rule 4 — the rules come from the base branch.** `.redreceipt.json` is read with `git show <base>:.redreceipt.json`. A pull request that edits it is ignored and flagged `config-from-pr`. Operator overrides come from the workflow file, not from the change under test.

**Rule 5 — hard limits.** Memory, CPU, PIDs, wall clock, and no network egress. A hanging or fork-bombing test dies on the limits, not on the maintainer's patience.

**Untrusted text.** Test output is data. Terminal escapes and control characters are stripped, lines are capped at 200 characters, the last 12 lines are quoted, and the receipt escapes Markdown table separators. Nothing from the run is executed or interpolated into a command.

### Residual risks, stated plainly

- A container is not a security boundary against a kernel exploit. Projects with hostile contribution traffic should run the job on a VM runner or under gVisor.
- The base run gets the repository's installed dependencies through a symlink so it fails on the assertion rather than on a missing module; inside the container the image must carry them instead.
- A test that references an API introduced by the fix fails on the base commit with a build error. That is red, but it is not proof the test catches the bug; the receipt shows the output tail so a human can tell the difference.
- Cost: two runs of the touched tests per pull request. Scoping to changed tests keeps this small; a monorepo with slow suites needs the project's own caching.
- It cannot see flakiness. A test that fails intermittently will produce unstable verdicts; pairing it with the project's flake history is the next step, not this one.

## How it enters a project's CI

1. **Shadow week.** The workflow runs, the job is allowed to fail, nothing is blocked. Maintainers read the receipts.
2. **Advisory.** The check becomes visible but not required.
3. **Required.** The project makes it a required check for changes that claim a fix.

Entry points, in order of reachability: kubernetes-sigs projects (Kueue, JobSet, Agent-Sandbox), which Kubernetes names as the pilot ground for new AI review tooling; projects that just wrote the rule and cannot enforce it (gptme, Home Assistant, dotnet/maui, which already hand-rolled this check); then larger projects such as Envoy, first on the public-pull-request side.

## Adoption surface (v0.2)

The gate is only worth anything where maintainers already are, so the packaging carries as much weight as the check.

- **One file.** A repository copies `redreceipt.yml` into `.github/workflows/` and is done, or calls the reusable workflow so the revision stays in one place. `redreceipt init --write` writes it and prints the badge.
- **No configuration for the common stacks.** `stack: auto` detects Node, Python, Go and Rust from the repository and supplies the image and the test command. The two placeholders cover the disagreement between runners: `{tests}` for files, `{test-dirs}` for Go's package arguments.
- **A check a maintainer can require.** The job is named `RedReceipt`, so branch protection can require it, and GitHub's own workflow badge is the public signal. This is only safe because of `skipped`: a docs-only change or a change that claims no fix is a pass, so requiring the check does not put a red X on a README typo.
- **The proof where the reviewer already is.** The receipt is posted as a pull request comment, updated in place, with the red-to-green line first: `without the fix` ❌ exit 1 → `with the fix` ✅ exit 0, and both output tails behind a disclosure.

## Limits

One test command per repository. Stacks are presets over that command, not adapters: a framework with unusual invocation needs `test-command` and possibly `setup-command`. No monorepo-aware splitting, no flake history, no cache.

## Open questions

- Should the verdict also fail a pull request that deletes a test without replacing it, or is that a reviewer's call?
- ~~How should a project declare "this change is not a fix" so the gate stays out of the way?~~ Answered in v0.2: a change that touches no source file, or whose description makes no fix claim, is `skipped`. The open half is whether a maintainer wants a label to force a receipt on a change that looks like a feature.
- Does a required claim check make maintainers *more* willing to accept AI-assisted contributions, because the evidence is mechanical? That is testable in a pilot.
