#!/usr/bin/env python3
"""Factory auto-merge decision (DS-132 §4.6 item 2). Pure: data in, (ok, reason) out; no network, no PR text is printed.
Usage: automerge.py <pr.json>   where pr.json holds {pr, files, comments, reviewers, paused} (built by factory-automerge.yml)."""
import json, re, sys

MARKER = re.compile(r"^independent-review: pass ([0-9a-f]{12,40})\s*$")  # 12+ hex: a short prefix is brute-forceable
# A fail can only block, so a short prefix is safe (review files use 7 hex); a fail stands until the head changes, a later pass does not clear it.
FAIL_MARKER = re.compile(r"^independent-review: fail ([0-9a-f]{7,40})\s*$")
# Never auto-merged (DS-132 §4.6): prod flips (RB-062), legal text, secrets and roles, specs going to approved, baseline raises, Delete what-ifs.
NEVER_PATHS = [
    (re.compile(r"(?i)(^|/)release\.json$|prod|RB-062"), "prod flip"),  # any segment containing prod, any extension
    (re.compile(r"(?i)(^|/)(legal|terms|privacy|dpa|consent)([/.\-_]|$)|BIZ-005|70-Business/"), "legal text"),  # any segment, directories too
    (re.compile(r"(?i)secret|roleassignment|(^|/)roles?[./]|rbac"), "secrets or roles"),
    (re.compile(r"(?i)\.bicep(param)?$"), "IaC (what-if with a Delete is not computed yet)"),  # fail closed until CI computes the what-if
]
SPEC_APPROVED = re.compile(r"^\+status:\s*\"?approved", re.M)
BASELINE = re.compile(r"(^|/)quality/baselines/[^/]+\.json$")
INTS = re.compile(r"\b\d+\b")

REMOVABLE = re.compile(r"(^docs/.*\.md$)|(\.test\.[a-z]+$)|(^|/)tests?/")  # deletes are refused outside docs and tests

def marker_ok(comments, reviewers, head, author=None):  # author=None: the owner allows self-approval (FACTORY_ALLOW_SELF=1, decision 2026-12-20)
    """The marker counts only from a named reviewer login and only for the current head sha: a push voids it."""
    for c in comments:
        first = (c.get("body") or "").split("\n", 1)[0].strip()
        f = FAIL_MARKER.match(first)
        if f and c.get("user") in reviewers and head.startswith(f.group(1)): return False  # any named reviewer's FAIL on this head stops it
    for c in comments:
        first = (c.get("body") or "").split("\n", 1)[0].strip()
        m = MARKER.match(first)
        if m and c.get("user") in reviewers and c.get("user") != author and head.startswith(m.group(1)):
            return True
    return False

def baseline_raised(patch):
    up = sum(sum(map(int, INTS.findall(l[1:]))) for l in patch.splitlines() if l.startswith("+") and not l.startswith("+++"))
    down = sum(sum(map(int, INTS.findall(l[1:]))) for l in patch.splitlines() if l.startswith("-") and not l.startswith("---"))
    return up > down

def decide(d):
    pr, files = d["pr"], d["files"]
    body = pr.get("body") or ""
    if d.get("paused"): return False, "factory paused"
    if pr.get("draft"): return False, "draft"
    if re.search(r"(?im)^\s*type:\s*fix\b", body): return False, "DS-095 fix PR stays human-merged"
    if re.search(r"(?im)^\s*baseline-raise:", body): return False, "baseline raise"
    if re.search(r"(?im)^\s*what-if:.*\bdelete\b|\bDelete:\s*[1-9]", body): return False, "what-if with a Delete"
    for f in files:
        names = [f["path"]] + ([f["previous_filename"]] if f.get("previous_filename") else [])
        for name in names:
            for rx, why in NEVER_PATHS:
                if rx.search(name): return False, why
        if f.get("status") == "removed" and not REMOVABLE.search(f["path"]): return False, "file deleted"
        patch = f.get("patch")
        needs_patch = any(BASELINE.search(n) or n.startswith("vault/") for n in names)
        if needs_patch and patch is None and f.get("status") != "removed": return False, "no diff to check"  # large or binary: fail closed
        patch = patch or ""
        if BASELINE.search(f["path"]) and baseline_raised(patch): return False, "baseline raise"
        if f["path"].startswith("vault/") and SPEC_APPROVED.search(patch): return False, "spec status to approved"
    if not marker_ok(d["comments"], set(d["reviewers"]), pr["head_sha"], None if d.get("allow_self") else pr.get("author")): return False, "no marker from a named reviewer for this head"
    return True, "ok"

if __name__ == "__main__":
    ok, why = decide(json.load(open(sys.argv[1])))
    print(json.dumps({"ok": ok, "reason": why}))
