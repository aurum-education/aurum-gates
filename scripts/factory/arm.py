#!/usr/bin/env python3
"""Arm or disarm squash auto-merge on one PR (DS-132 §4.6 item 2; RB-064). Runs from the default branch's copy (pull_request_target,
issue_comment): the PR is read as data, no PR code runs. Re-decides on every push and marker, so a push that voids the marker disarms.
Env: GH_TOKEN, REPO (owner/name), PR (digits), REVIEWERS (comma, the named reviewer logins), PAUSED_REPO (optional owner/name holding the scoreboard).
Output: one line, ok or the refusal reason (a fixed phrase, never PR text)."""
import json, os, re, subprocess, sys, time
sys.path.insert(0, os.path.dirname(__file__))
from automerge import decide

def status_of(stderr):
    """The HTTP status gh prints on failure ("gh: ... (HTTP 502)"), or None. Only the three digits are used, never the message."""
    m = re.search(r"HTTP (\d{3})", stderr or ""); return int(m.group(1)) if m else None

def gh(*a, inp=None, sleep=time.sleep):
    for attempt in (0, 1):
        r = subprocess.run(["gh", "api", *a], input=inp, capture_output=True, text=True)
        if not r.returncode: return json.loads(r.stdout) if r.stdout.strip() else None
        code = status_of(r.stderr)
        if attempt == 0 and code is not None and 500 <= code < 600: sleep(5); continue  # a 5xx is retried once, a 4xx never
        raise SystemExit(f"GitHub call failed: {a[-1].split('?')[0]} (HTTP {code if code else 'unknown'})")  # path and status only, never the body

def paged(path):
    out, n = [], 1
    while True:
        page = gh(f"{path}{'&' if '?' in path else '?'}per_page=100&page={n}")
        out += page
        if len(page) < 100: return out
        n += 1

def disarm(repo, n): subprocess.run(["gh", "pr", "merge", n, "--repo", repo, "--disable-auto"], capture_output=True, text=True)  # an unarmed PR is not an error

VISIBLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "quality", "visible-paths.json")

def visible_paths(path=VISIBLE):
    """The default branch's list of paths a person sees (DS-059 §4.8); a repo without the file has no screens."""
    if not os.path.exists(path): return []
    with open(path) as f: return json.load(f)

def regression_enforced(repo, ref, fetch=None):
    """Whether the default branch's gate `regression-proof` is in enforce mode (DS-133 §4.5): read from the API, so the PR cannot flip it for itself; fail closed."""
    fetch = fetch or (lambda: gh(f"repos/{repo}/contents/quality/gates.json?ref={ref}"))
    try:
        import base64
        gates = json.loads(base64.b64decode(fetch()["content"]))
        return gates.get("regression-proof", {}).get("mode") == "enforce"
    except (SystemExit, KeyError, ValueError, TypeError, AttributeError): return False

def main():
    repo, n = os.environ["REPO"], os.environ["PR"]
    if not n.isdigit() or repo.count("/") != 1: raise SystemExit("bad input")
    # Disarm first: a failed API call below must never leave an earlier arming live on a new head.
    disarm(repo, n)
    pr = gh(f"repos/{repo}/pulls/{n}")
    files = [{"path": f["filename"], "patch": f.get("patch"), "status": f["status"], "previous_filename": f.get("previous_filename")} for f in paged(f"repos/{repo}/pulls/{n}/files")]
    comments = [{"user": c["user"]["login"], "body": c["body"]} for c in paged(f"repos/{repo}/issues/{n}/comments")]
    paused = False
    here = os.environ.get("PAUSED_REPO")
    if here: paused = bool(gh(f"repos/{here}/issues?state=open&labels=factory:paused&per_page=1"))
    ok, why = decide({"pr": {"head_sha": pr["head"]["sha"], "body": pr["body"], "draft": pr["draft"], "author": pr["user"]["login"]}, "files": files, "comments": comments,
                      "reviewers": [r for r in os.environ["REVIEWERS"].split(",") if r], "paused": paused, "visible": visible_paths(), "regression_enforce": regression_enforced(repo, pr["base"]["ref"]), "reviewer_threads": [t for t in os.environ.get("REVIEWER_THREADS", "").split(",") if t], "allow_self": os.environ.get("ALLOW_SELF") == "1"})
    # Without a required check, auto-merge would merge at once (RB-051): refuse to arm.
    if ok and not any(r["type"] == "required_status_checks" for r in gh(f"repos/{repo}/rules/branches/{pr['base']['ref']}")): ok, why = False, "no required checks on the base branch"
    if ok:
        r = subprocess.run(["gh", "pr", "merge", n, "--repo", repo, "--auto", "--squash", "--match-head-commit", pr["head"]["sha"]], capture_output=True, text=True)
        if r.returncode: raise SystemExit("arming failed")
    print("armed" if ok else f"not armed: {why}")

if __name__ == "__main__": main()
