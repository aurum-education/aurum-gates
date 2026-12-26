---
name: run-gates-local-checks
description: Run every aurum-gates check locally before a push. Use when asked to "run the checks", "test aurum-gates", "pre-push checks", "CI is red in aurum-gates".
---

# Run aurum-gates local checks

## When to use

Before every push in aurum-gates. CI (`.github/workflows/pr.yml:33-38`) runs the same list.

## Preconditions

- Node >= 22.12 (`package.json` engines; `.nvmrc` says 24), pnpm 10.28.0. No token needed (zero runtime deps).
- Work in a worktree, never the main checkout (workspace CLAUDE.md "Worktrees").
- `semgrep` on PATH only if you touched `sast/rules/` (WSL or Linux; not installed on the Windows host).

## Steps

1. `pnpm install --frozen-lockfile`
2. `pnpm format:check` (fix with `pnpm exec prettier --write <file>`, then re-check)
3. `pnpm check:honest-tests` and `pnpm check:comments` (expect `0 finding(s), 0 failing`)
4. `pnpm test` (node:test; writes `reports/junit.xml`; about 11 s, 209 tests on 2026-11-28)
5. `pnpm check:no-skips` (must run AFTER `pnpm test`; reads the JUnit report)
6. Only if `sast/rules/` changed: `pnpm test:rules` (`semgrep --test --config sast/rules sast/rules`)
7. Only for a PR: `node bin/aurum-gates.mjs baseline-guard --base HEAD^1` (proves the guard runs; the `quality/baselines/sast.json` count must not rise)

## Verify

All commands exit 0. `pnpm test` ends `fail 0`, `skipped 0`.

## Rollback

Nothing changes state. `reports/` is untracked output.

## Pitfalls seen

- `check:no-skips` before `test` fails: no report yet.
- Prettier fails on long README table rows if you reflow them by hand: run `prettier --write README.md`.
- Windows bash: `pnpm test` uses `mkdir -p`; run it in Git Bash or WSL, not cmd.
- Never use `--no-verify` or skip a check; fix it (CLAUDE.md standing rule).

## Escalate to human when

- A test fails that you did not touch and fails twice (flake: ask the coordinator, do not rerun in a loop).
- `semgrep --test` fails on a rule you did not change.
