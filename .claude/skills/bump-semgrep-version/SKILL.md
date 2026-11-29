---
name: bump-semgrep-version
description: Move the pinned Semgrep version used by the sast gate in aurum-gates and its consumers. Use for "bump semgrep", "semgrep version", "sast CI install fails".
---

# Bump the pinned Semgrep version

## When to use

Moving Semgrep is its own PR (README "SAST"). Only when a Semgrep fix or CVE needs it, or `semgrep --test` fails on the pinned one.

## Preconditions

- Semgrep installable locally (WSL or Linux): `pip install "semgrep==<new>"`.
- Current pin: `SEMGREP_VERSION` at `.github/workflows/sast.yml:25` (1.187.0 on 2026-11-28; same value in every consumer, where it is line 24).

## Steps

1. Change `SEMGREP_VERSION` at `.github/workflows/sast.yml:25`. Both jobs read it through the `pip install` lines (`sast.yml:41` and `sast.yml:66`).
2. `semgrep --test --config sast/rules sast/rules` must pass on the new version. Edit a rule or fixture only if a rule really changed meaning.
3. `node bin/aurum-gates.mjs run sast`.
4. Run run-gates-local-checks; one PR. Bump `package.json:3` only if rule behaviour changed.
5. Consumers: `git grep -n SEMGREP_VERSION` in api, engine, infra, site, web; set the same value at `.github/workflows/sast.yml:24` (pip lines 41 and 70 there). One small PR each, together with a gates roll if a tag is also bumped.

## Verify

`sast` workflow green in each repo; `quality/baselines/sast.json` counts unchanged (a fall: `pnpm exec aurum-gates tighten sast`).

## Rollback

Restore the previous version string.

## Pitfalls seen

- PyPI blips: the install keeps `--retries 10 --timeout 60`; do not remove them.
- A newer Semgrep can add findings: never raise the baseline; fix, or `// nosemgrep: <rule id> -- <reason>` on the line above.

## Escalate to human when

New findings sit in code you cannot judge, or `semgrep --test` expectations change for a rule.
