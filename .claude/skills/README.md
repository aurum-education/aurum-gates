# aurum-gates skills

Runbooks for a human or a small model. Each has: When to use, Preconditions, Steps, Verify, Rollback, Pitfalls seen, Escalate.

| Skill                                                                         | Use for                                                         |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| [run-gates-local-checks](run-gates-local-checks/SKILL.md)                     | Pre-push checks in this repo                                    |
| [add-or-change-gate](add-or-change-gate/SKILL.md)                             | New or changed gate, rule or Semgrep rule                       |
| [release-gates-and-roll-consumers](release-gates-and-roll-consumers/SKILL.md) | Tag a release and bump the pin in api, web, engine, infra, site |
| [sync-repo-templates](sync-repo-templates/SKILL.md)                           | `templates/flake-hunt.yml` and its copies                       |
| [bump-semgrep-version](bump-semgrep-version/SKILL.md)                         | Move the pinned Semgrep                                         |

A wrong gate that blocks one repo: vault RB-045 (demote that gate there with `baseline-raise: <gate> mode`, fix it here).
