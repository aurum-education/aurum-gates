---
name: sync-repo-templates
description: Change the shared flake-hunt workflow template and copy it to consumer repos. Use for "update flake-hunt workflow", "templates/flake-hunt.yml", "sync CI template to repos".
---

# Sync repo templates

## When to use

`templates/flake-hunt.yml` is the only template (`ls templates`). Its copies live at `.github/workflows/flake-hunt.yml` in aurum-api, aurum-web, aurum-engine, aurum-infra, aurum-site and must stay identical (template header line 7: change TAG only there).

## Preconditions

- The gates tag you want to pin already exists (release skill finished).
- One worktree per consumer repo.

## Steps

1. Edit `templates/flake-hunt.yml`; the tag is `TAG:` at line 27 (used on line 28 by `npx --yes ".../tags/$TAG" flake-hunt ...`).
2. Merge that PR in aurum-gates first (needs a version bump only if the CLI changed; see release skill).
3. In each consumer worktree: `cp <gates worktree>/templates/flake-hunt.yml .github/workflows/flake-hunt.yml`.
4. `git diff` must show only your intended change. Run that repo's `pnpm format:check`.
5. One PR per repo; body names the gates tag.

## Verify

`diff templates/flake-hunt.yml <repo>/.github/workflows/flake-hunt.yml` is empty in all five repos. The nightly run (cron `17 3 * * *`) or a manual `workflow_dispatch` succeeds.

## Rollback

Re-copy the previous template version (git show <old sha>:templates/flake-hunt.yml).

## Pitfalls seen

- Copies drift: on 2026-11-28 api, engine and infra ran TAG v1.7.1 while the template says v1.8.0.
- `flake-hunt` needs `actions: read` and `issues: write` only (template lines 17-19, `permissions: {}` at line 12); never widen.

## Escalate to human when

The template needs a new permission or secret.
