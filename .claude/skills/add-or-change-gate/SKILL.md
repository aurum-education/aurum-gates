---
name: add-or-change-gate
description: Add or change an aurum-gates gate, gate rule, or Semgrep SAST rule. Use for "new gate", "new rule", "false positive in a gate", "change honest-tests rule", "add semgrep rule".
---

# Add or change a gate or rule

## When to use

A rule is wrong (false positive or miss), or a new gate/rule is wanted. All gate code lives only here; consumers get it by a new tag (see release-gates-and-roll-consumers).

## Preconditions

- Worktree from origin/main. `pnpm install --frozen-lockfile`.
- A new gate needs a step/spec (DS-059 section). Do not invent one.

## Steps

1. Rule model: every rule is `{ why, fix, allow? }` and needs a FAILING fixture, a PASSING fixture and one per allowance (CLAUDE.md "Repo-specific rules"). Output is IDs, counts, paths; never page or test text.
2. Registered gates are listed at `src/gates/index.mjs:12`: `GATES = { sast, 'honest-tests', 'lint-bans', suppressions, duplication }`.
   - Change a rule: edit its file in `src/gates/` (e.g. `src/gates/honest-tests.mjs`), then its test in `test/` (`test/honest-tests.test.mjs`, `test/lint-gates.test.mjs`, `test/reuse.test.mjs`).
   - New gate: add `src/gates/<name>.mjs` exporting `{ rules, baseline: 'quality/baselines/<name>.json', find({ root }) }` (contract in `src/gates/index.mjs:2-4`), import it and add it to `GATES` at `src/gates/index.mjs:6-12`, add `test/<name>.test.mjs`.
   - CLI-only command (no baseline): add a branch in `src/cli.mjs` next to `flake-probe` (line 112) and a `src/<name>.mjs` + test.
   - Semgrep rule: add the rule to `sast/rules/aurum.yml`, and a `// ruleid:` case and an `// ok:` case to `sast/rules/aurum.tsx`. ERROR blocks in ratchet/enforce; WARNING never blocks.
3. Own mode: add `"<gate>": { "mode": "report" }` to `quality/gates.json` ONLY if this repo runs it (it runs `pr-evidence`, `sast`, `honest-tests`). Modes only move right: report, ratchet, enforce (`src/gate.mjs:11`).
4. Document the gate/command in `README.md` (Use table and its own section) and add a row to "Where things live".
5. Bump `version` in `package.json:3` (minor for a new gate/rule or behaviour change, patch for a fix). Add the version to the PR title as past PRs do ("... (1.12.0)").
6. Run run-gates-local-checks. If `sast/rules/` changed, `pnpm test:rules` too.
7. PR body: `type:`, `step:`, attribution lines. A `type: fix` PR needs `regression-test: <path>::<test name>`.

## Verify

`pnpm test` passes with your new fixtures; the failing fixture fails for the stated rule only. After merge, release.yml tags the version (see release skill).

## Rollback

Revert the PR on main and bump the version again (patch). Never move or delete a tag.

## Pitfalls seen

- Retry/timeouts config in test files only counts on it/test options (honest-tests r2, commit cdbd22e).
- `aurum.child-process-shell` and `aurum.log-request-body` match by receiver name only; a differently named receiver is missed: add the name and a fixture (README SAST section).
- Semgrep OSS does not follow data across files.
- Adding a runtime dependency breaks the zero-dependency rule; consumers list tools like jscpd themselves.
- A baseline can only shrink; there is no command that raises one.

## Escalate to human when

- The change needs a new spec decision (new gate, new default mode, moving a mode left).
- A rule would fail many existing consumer files: ask the coordinator before choosing a mode.
