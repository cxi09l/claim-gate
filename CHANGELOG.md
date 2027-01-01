# Changelog

## 0.2.1 — 2027-01-01

- **A root-level `test.mjs`, `test.js`, `test.cjs` or `test.ts` now counts as a test file.** Node projects that keep one suite at the root instead of `*.test.*` files were being told they had added no test. Found on a real pull request.

## 0.2.0 — 2027-01-01

One file, every language with a test runner, and the receipt where the reviewer already is.

- **One-file install.** `redreceipt.yml` is a copy-paste workflow with no inputs, and `.github/workflows/redreceipt.yml` is the same thing as a reusable workflow (`uses: cxi09l/redreceipt/.github/workflows/redreceipt.yml@main`).
- **Stack presets.** `stack: auto|node|python|go|rust` detects the stack and supplies the container image and the test command, so a first run needs no configuration.
- **`{test-dirs}` placeholder** for runners that take packages instead of files: `go test ./pkg/a ./pkg/b`.
- **`skipped` verdict.** A change that touches no source file, or whose description makes no fix claim, passes. This is what makes the check safe to require: a README typo does not go red.
- **Receipt as a pull request comment**, updated in place on every push (`comment: true`, needs `pull-requests: write`; the step that runs pull request code never sees the token). The comment opens with the proof line: `without the fix` ❌ exit 1 → `with the fix` ✅ exit 0.
- **`setup-command`** for dependency installs in both trees, **`network: bridge`** as an explicit opt-in, and a **`network-blocked`** flag when a run failed because it could not reach the network.
- **`redreceipt init`** writes the workflow for the detected stack and prints the badge.
- **`pr.mjs`** reads the claim from the pull request title and body, and upserts the comment. Both fail soft: a missing token, a fork's read-only token or a plain push never turns a receipt into a second failure.
- **Container `/tmp` is `nosuid,nodev` without `noexec`**, so toolchains that compile and then run a binary (`go test`) work. Still read-only root, non-root user, no secrets, resource limits.
- **21 tests**, including Go and Python end-to-end runs and the generated workflow.

## 0.1.0

First published gate: red on the base commit, green on the head commit, the diff checks, JSON and Markdown receipts, docker sandbox, exit codes.
