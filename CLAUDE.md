# aurum-gates

`@jmal1/aurum-gates`, the shared quality-gate mechanics of Isomorph (public name Aurum): gate modes, shrink-only baselines, the failure message and the baseline guard. This repo is **public** and holds gate code only: no tenant content, no secrets. Owning specs: DS-059 (§4.1), DS-060 §4.8, DS-013.

Specs, requirements and decisions live in the vault of `isomorph-workspace` (`../isomorph-workspace/vault/` side by side, `../../vault/` inside the workspace). Link by ID, never copy.

## Commands

Before a push, run the list in the `run-gates-local-checks` skill. No token is needed.

## Engineering standards (DS-059)

The workspace `CLAUDE.md` applies to every change here: the non-negotiables and the working rules. The DS-059 gates fail the build; do not work around them.

- Baselines (`quality/baselines/*.json`) only shrink. Fix the finding, or add `baseline-raise: <gate> — <reason>` to the PR body for the reviewer to read.
- Comments say why, never excuse: no TODO, workaround, suppression or commented-out code without `iso#NNNN`.
- Search our shared packages before writing a helper, polling loop, fetch wrapper, timer or dialog; a second copy is a lint error.
- PR body: `type:`, `step:`, and for a bug fix `regression-test: <path>::<name>` (it must fail without the fix). Before merge, the independent review's marker comment: `independent-review: pass <sha>`, plus `design-review: pass <sha>` if a person sees the change.

## Repo-specific rules

- One step per PR into `main`; the PR links the step file and lists AC evidence.
- **Zero runtime dependencies**, plain ESM JavaScript (Node ≥ 22.12), no build step: the tag's files are what consumers run. A gate that needs a tool lists it as a dev dependency of the consuming repo.
- **A tag is never moved or deleted.** A release is the `version` in `package.json` on `main`: `release.yml` tags `vX.Y.Z`, and consumers pin that tag's tarball (`release-gates-and-roll-consumers` skill).
- Every rule has a failing fixture, a passing fixture and one per allowance (DS-059 §4.1).
- Output is IDs, rule names, counts, file paths and timings. Never page text or test content.
