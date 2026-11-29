---
name: release-gates-and-roll-consumers
description: Release a new aurum-gates version and bump the gates tarball pin in aurum-api, aurum-web, aurum-engine, aurum-infra and aurum-site. Use for "release gates", "new gates tag", "bump aurum-gates", "roll gates to consumers".
---

# Release aurum-gates and roll consumers

## When to use

After a merged gates change that consumers need (new gate, rule fix, CLI fix). A release = the `version` in `package.json` on main (README "Release").

## Preconditions

- Gates change merged to main; `package.json:3` `version` was bumped in that PR and no tag `v<version>` exists: `git ls-remote --tags origin "v<version>"` prints nothing.
- Never move or delete a tag. A wrong release is fixed by a NEW patch version.
- One worktree per consumer repo (workspace CLAUDE.md "Worktrees"). Consumers install with no token (public tarball).

## Steps

Part A: release (aurum-gates)

1. The push to main runs `.github/workflows/release.yml`: format, honest-tests, test, no-skips, then it tags `vX.Y.Z` (lines 35-50). Watch ONE run: `gh run watch <id> --interval 60`.
2. Confirm: `git ls-remote --tags origin "vX.Y.Z"` prints a ref, and `curl -sI https://codeload.github.com/aurum-education/aurum-gates/tar.gz/refs/tags/vX.Y.Z | head -1` shows `200`.

Part B: roll, one PR per consumer (api, web, engine, infra, site), fresh worktree from origin/main

3. Find every pin: `git grep -n "aurum-gates/tar.gz" -- . ':!pnpm-lock.yaml'` and `git grep -n "GATES_TAG"`. Expect in every repo:

- `package.json`: dependency `@jmal1/aurum-gates` (the one `pnpm install` uses)
- `.github/workflows/sast.yml`: env `GATES_TAG` (line 25; used at lines 45 and 74)
- `.github/workflows/pr-evidence.yml:48`: hard-coded `.../tags/vX.Y.Z"` in the install step
- `.github/workflows/flake-hunt.yml:27`: `TAG:` (a copy of `templates/flake-hunt.yml`; see sync-repo-templates)

4. Replace the old `vA.B.C` with `vX.Y.Z` in all of them. Pin stays an exact tag URL, never a range. Example: `sed -i 's#aurum-gates/tar.gz/refs/tags/vA.B.C#aurum-gates/tar.gz/refs/tags/vX.Y.Z#' package.json`; edit the workflow values the same way.
5. `export NODE_AUTH_TOKEN=$(gh auth token)` (never write it to a file), then `pnpm install` (NOT `--frozen-lockfile`; it rewrites the three `@jmal1/aurum-gates@https://...` entries in `pnpm-lock.yaml`).
6. `git diff --stat` must show only `package.json`, `pnpm-lock.yaml` and the workflow files above. Anything else: stop.
7. Run that repo's checks (workspace CLAUDE.md "Testing" table): `pnpm lint`, `pnpm format:check`, `pnpm check:honest-tests`, `pnpm lint:bans`, `pnpm check:suppressions`, `pnpm test`, `pnpm check:no-skips`, and `pnpm exec aurum-gates baseline-guard --base HEAD^1` (web: `pnpm check:baseline-guard --base HEAD^1`).
8. If a gate reports a count FALL ("lower the baseline"): `pnpm exec aurum-gates tighten <gate>` and commit the lower baseline. If a count RISES: do not raise the baseline; escalate.
9. PR body: attribution lines, summary "bump aurum-gates vA.B.C to vX.Y.Z", step file, "Work: aurum-education/isomorph-workspace#<issue>". Assign jmal1, request review separately. Merge one repo at a time.

## Verify

- `pnpm exec aurum-gates run honest-tests` passes in each repo on the PR.
- After merge: `git grep -n "aurum-gates/tar.gz" origin/main -- . ':!pnpm-lock.yaml'` shows only `vX.Y.Z` in each repo.
- The next PR in each repo gets a `pr-evidence` status from the new tag.

## Rollback

Re-pin the previous exact tag in the same files via a new PR in that repo. Old tags stay. If the release itself is bad: ship `vX.Y.(Z+1)` and roll again.

## Pitfalls seen

- Pins drift (2026-11-28): `package.json` pinned v1.11.0 in api, engine, infra, site and v1.10.0 in web; `pr-evidence.yml` pinned v1.5.1 in api, engine, infra, site; `sast.yml` GATES_TAG was v1.4.0 in api, engine, infra, site. Update all four places each roll, not just `package.json`.
- A URL dependency has no integrity hash in the lockfile; that is why tags are never moved (README "Install").
- `install-probe` in `.github/workflows/pr.yml:45-64` and `packageManager` use the same pnpm version; change both together (README "Install").
- aurum-gates pins are never auto-merged by Dependabot (RB-051 "Normal" class).
- `baseline-guard --base HEAD^1` needs `fetch-depth: 2` in the workflow.

## Escalate to human when

- `release.yml` fails twice or no tag appears (a ruleset on `refs/tags/v*` is an owner setting).
- A consumer's gate result changes in a way `tighten` does not explain.
- A published tag has a bug and a consumer already merged it.
