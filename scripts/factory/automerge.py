#!/usr/bin/env python3
"""Factory auto-merge decision (DS-132 §4.6 item 2). Pure: data in, (ok, reason) out; no network, no PR text is printed.
Usage: automerge.py <pr.json>   where pr.json holds {pr, files, comments, reviewers, paused, visible} (built by arm.py)."""
import json, re, sys

# 12+ hex: a short prefix is brute-forceable. A pass is the bare line; a fail may carry text and always counts.
MARKER = re.compile(r"^(independent|design)-review: (?:(pass) ([0-9a-f]{12,40})\s*|(fail) ([0-9a-f]{12,40})(?:\s.*)?)$")
# Never auto-merged (DS-132 §4.6): prod flips (RB-062), legal text, secrets and roles, specs going to approved, baseline raises, Delete what-ifs.
NEVER_PATHS = [
    (re.compile(r"(?i)(^|/)release\.json$|prod|RB-062"), "prod flip"),  # any segment containing prod, any extension
    (re.compile(r"(?i)(^|/)(legal|terms|privacy|dpa|consent)([/.\-_]|$)|BIZ-005|70-Business/"), "legal text"),  # any segment, directories too
    (re.compile(r"(?i)secret|roleassignment|(^|/)roles?[./]|rbac"), "secrets or roles"),
    (re.compile(r"(?i)\.bicep(param)?$"), "IaC (what-if with a Delete is not computed yet)"),  # fail closed until CI computes the what-if
    (re.compile(r"^approval/|^scripts/approval\.mjs$|^tests/approval\.test\.mjs$"), "release approval code (owner merges)"),  # ADR-0113 decision 9; its workflows fall under .github/
]
# DS-133 §4.5 item 2: the factory never edits its own rules, gates, lint, coverage or pins, for any auto-merged PR.
NEVER_FACTORY = [
    (re.compile(r"^\.github/"), "workflow files"),
    (re.compile(r"(^|/)scripts/factory/"), "factory code"),
    (re.compile(r"(^|/)quality/(gates|transient|visible-paths)[^/]*\.json$|(^|/)quality/[^/]*(floor|import)[^/]*\.json$"), "gate mode, transient table or floors"),
    (re.compile(r"(^|/)(vitest|vite)\.config\.[a-z]+$|(^|/)eslint[^/]*config[^/]*$|(^|/)\.?eslintrc[^/]*$"), "coverage or lint configuration"),
    (re.compile(r"(^|/)scripts/check-[^/]*$"), "policy check script"),
    (re.compile(r"(^|/)CLAUDE\.md$"), "CLAUDE.md"),
    (re.compile(r"(?i)(^|/)(db/)?migrations?/|(^|/)schema[^/]*\.sql$"), "database or schema migration"),
]
GATES_PIN = re.compile(r"^[+-].*aurum-gates/tar\.gz", re.M)
# Exactly the line web's and api's pr.yml read: the first that starts `regression-test:`, lower case, one space.
TYPE_FIX = re.compile(r"(?m)^type: fix[ \t\r]*$")
REGRESSION = re.compile(r"regression-test: (\S+?)::(.+?)[ \t\r]*")
def regression_test(body):
    """(path, name) of the line CI proves, or None."""
    first = re.search(r"(?m)^regression-test:.*$", body or "")
    m = first and REGRESSION.fullmatch(first.group(0))
    return (m.group(1), m.group(2)) if m else None
THREAD = lambda kind, body: (re.search(r"(?im)^\s*%s-thread:\s*(\S+)\s*$" % kind, body) or [None, None])[1]
TEST_FILE = re.compile(r"(\.(test|spec)\.[a-z]+$)|(^|/)tests?/|\.test\.py$|_test\.py$")
# A shared helper, fixture, snapshot or runner config can neuter every test at once: a fix PR may not touch them (fail closed).
TEST_SUPPORT = re.compile(r"(^|/)(testing|test-utils|test-helpers?|fixtures?|__mocks__|__snapshots__|e2e|playwright|cypress)/|\.snap$|(^|/)(playwright|jest|vitest|karma|cypress)[^/]*config[^/]*$|(^|/)package\.json$|(^|/)conftest\.py$")
# DS-133 §4.5 item 3. Never excused, even by an issue id: skip, only, fixme, sleeps, longer timeouts, retries.
WEAKEN_NEVER = re.compile(r"\.only\(|\.(?:skip|skipIf|fixme|fail|todo|slow)\b|\bx(?:it|test|describe)\(|\bsleep\(|waitForTimeout\(|\btimeout\s*[:=]|testTimeout|setTimeout\(|retries\s*[:=]|retryTimes|setDefaultTimeout|skipTest|unittest\.skip|pytest\.mark\.(?:skip|xfail)")
# Allowed only with a linked issue id (the comments policy): suppressions and unfinished-work notes.
WEAKEN_EXCUSE = re.compile(r"@ts-ignore|@ts-expect-error|eslint-disable|noqa|nolint|\bTODO\b|\bFIXME\b")
ASSERT = re.compile(r"\bexpect\(|\bassert\w*\b|\.should\b|self\.assert\w+\(")
SPEC_APPROVED = re.compile(r"^\+status:\s*\"?approved", re.M)
BASELINE = re.compile(r"(^|/)quality/baselines/[^/]+\.json$")
INTS = re.compile(r"\b\d+\b")

REMOVABLE = re.compile(r"(^docs/.*\.md$)|(\.test\.[a-z]+$)|(^|/)tests?/")  # deletes are refused outside docs and tests

def marker_ok(comments, kind, reviewers, head, author=None):  # author=None: the owner allows self-approval (FACTORY_ALLOW_SELF=1, decision 2026-12-20)
    """The latest `kind` marker a named reviewer posted for the current head sha is a pass: a push voids it, a later fail revokes it."""
    verdict = None
    for c in comments:  # oldest first, as GitHub lists them
        m = MARKER.match((c.get("body") or "").split("\n", 1)[0].strip())
        if m and m.group(1) == kind and c.get("user") in reviewers and c.get("user") != author and head.startswith(m.group(3) or m.group(5)):
            verdict = m.group(2) or m.group(4)
    return verdict == "pass"

def glob_rx(glob):
    """The globs of quality/visible-paths.json (DS-059 §4.8): `**/` any run of directories, `**` any depth, `*` within one, `{a,b}` a choice."""
    parts = re.split(r"(\*\*/|\*\*|\*|\{[^{}]*\})", glob)
    wild = {"**/": "(?:.*/)?", "**": ".*", "*": "[^/]*"}
    return re.compile("".join(wild[p] if p in wild else "(?:%s)" % "|".join(map(re.escape, p[1:-1].split(","))) if p[:1] == "{" and p[-1:] == "}" else re.escape(p) for p in parts))

def baseline_raised(patch):
    up = sum(sum(map(int, INTS.findall(l[1:]))) for l in patch.splitlines() if l.startswith("+") and not l.startswith("+++"))
    down = sum(sum(map(int, INTS.findall(l[1:]))) for l in patch.splitlines() if l.startswith("-") and not l.startswith("---"))
    return up > down

def declares(patch, name):
    """The regression test's name appears in a declaration on an added line, not in a comment or a call argument."""
    n = re.escape(name)
    decl = re.compile(r"(?:\b(?:it|test|describe)(?:\.\w+)*\(\s*|def\s+)[\'\"`]?%s[\'\"`]?\s*(?:,|\()" % n)
    return any(l.startswith("+") and decl.search(l) for l in patch.splitlines())

def fix_refusal(d, body, files):
    """DS-133 §4.5 items 2 and 3: why a `type: fix` PR may not auto-merge, or None. Fail closed on every missing fact.
    Scope (stated in the spec): the checks read test files and test support; production code is the independent reviewer's."""
    if not d.get("regression_enforce"): return "fix PR in a repo where regression-proof is not enforce"
    test = regression_test(body)
    if not test or not TYPE_FIX.search(body): return "fix PR without a regression-test line"
    path, name = test
    if re.search(r"(^|/)e2e/", path): return "an e2e regression test is not proven by regression-proof"
    if not d.get("proof_passed"): return "regression-proof has not proven this test on this head"
    added = [f for f in files if f["path"] == path and f.get("status") in ("added", "modified", "renamed")]
    if not added or not TEST_FILE.search(path): return "regression test is not a test file of this PR"
    patch = added[0].get("patch")
    if patch is None: return "no diff to check"
    if not declares(patch, name): return "regression test is not added in this PR"
    author, reviewer = THREAD("author", body), THREAD("reviewer", body)
    listed = set(d.get("reviewer_threads") or [])
    if not author or not reviewer or author == reviewer or reviewer not in listed or author in listed:
        return "author and reviewer threads are not distinct named threads"
    for f in files:
        if TEST_SUPPORT.search(f["path"]) or TEST_SUPPORT.search(f.get("previous_filename") or ""): return "a shared test helper or configuration changed"
        if not TEST_FILE.search(f["path"]): continue
        if f.get("status") == "removed": return "a test file was deleted"
        patch = f.get("patch")
        if patch is None: return "no diff to check"
        plus = [l[1:] for l in patch.splitlines() if l.startswith("+") and not l.startswith("+++")]
        minus = [l[1:] for l in patch.splitlines() if l.startswith("-") and not l.startswith("---")]
        if any(WEAKEN_NEVER.search(l) for l in plus): return "a test is skipped, delayed or retried"
        if any(WEAKEN_EXCUSE.search(l) and "iso#" not in l for l in plus): return "a suppression or excuse has no issue id"
        kept = {l.strip() for l in plus}
        if any(ASSERT.search(l) and l.strip() not in kept for l in minus): return "an assertion was removed or changed"
    return None

def decide(d):
    pr, files = d["pr"], d["files"]
    body = pr.get("body") or ""
    if d.get("paused"): return False, "factory paused"
    if pr.get("draft"): return False, "draft"
    is_fix = bool(re.search(r"(?im)^\s*type:\s*fix\b", body))
    if re.search(r"(?im)^\s*baseline-raise:", body): return False, "baseline raise"
    if re.search(r"(?im)^\s*what-if:.*\bdelete\b|\bDelete:\s*[1-9]", body): return False, "what-if with a Delete"
    why = fix_refusal(d, body, files) if is_fix else None
    if why: return False, why
    # DS-133 §4.3 W9: the factory's own revert deletes what the reverted PR added.
    revert = pr.get("author") == "aurum-factory[bot]" and (pr.get("head_ref") or "").startswith("revert-")
    for f in files:
        names = [f["path"]] + ([f["previous_filename"]] if f.get("previous_filename") else [])
        for name in names:
            for rx, why in NEVER_PATHS + NEVER_FACTORY:
                if rx.search(name): return False, why
        if GATES_PIN.search(f.get("patch") or ""): return False, "aurum-gates pin"
        if f.get("status") == "removed" and not revert and not REMOVABLE.search(f["path"]): return False, "file deleted"
        patch = f.get("patch")
        needs_patch = any(BASELINE.search(n) or n.startswith("vault/") for n in names)
        if needs_patch and patch is None and f.get("status") != "removed": return False, "no diff to check"  # large or binary: fail closed
        patch = patch or ""
        if BASELINE.search(f["path"]) and baseline_raised(patch): return False, "baseline raise"
        if f["path"].startswith("vault/") and SPEC_APPROVED.search(patch): return False, "spec status to approved"
    review = (set(d["reviewers"]), pr["head_sha"], None if d.get("allow_self") else pr.get("author"))
    if not marker_ok(d["comments"], "independent", *review): return False, "no marker from a named reviewer for this head"
    visible = [glob_rx(g) for g in d.get("visible") or []]
    seen = any(rx.fullmatch(n) for f in files for n in (f["path"], f.get("previous_filename") or "") for rx in visible)
    if seen and not marker_ok(d["comments"], "design", *review): return False, "no design marker from a named reviewer for this head"
    return True, "ok"

if __name__ == "__main__":
    ok, why = decide(json.load(open(sys.argv[1])))
    print(json.dumps({"ok": ok, "reason": why}))
