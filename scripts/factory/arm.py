#!/usr/bin/env python3
"""Arm or disarm squash auto-merge on one PR (DS-132 §4.6 item 2; RB-064). Runs from the default branch's copy (pull_request_target,
issue_comment): the PR is read as data, no PR code runs. Re-decides on every push and marker, so a push that voids the marker disarms.
Env: GH_TOKEN, REPO (owner/name), PR (digits), REVIEWERS (comma, the named reviewer logins), PAUSED_REPO (optional owner/name holding the scoreboard).
Output: one line, ok or the refusal reason (a fixed phrase, never PR text)."""
import json, os, subprocess, sys
sys.path.insert(0, os.path.dirname(__file__))
from automerge import decide

def gh(*a, inp=None):
    r = subprocess.run(["gh", "api", *a], input=inp, capture_output=True, text=True)
    if r.returncode: raise SystemExit(f"GitHub call failed: {a[-1].split('?')[0]}")  # path only, never the body
    return json.loads(r.stdout) if r.stdout.strip() else None

def paged(path):
    out, n = [], 1
    while True:
        page = gh(f"{path}{'&' if '?' in path else '?'}per_page=100&page={n}")
        out += page
        if len(page) < 100: return out
        n += 1

def disarm(repo, n): subprocess.run(["gh", "pr", "merge", n, "--repo", repo, "--disable-auto"], capture_output=True, text=True)  # an unarmed PR is not an error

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
                      "reviewers": [r for r in os.environ["REVIEWERS"].split(",") if r], "paused": paused, "allow_self": os.environ.get("ALLOW_SELF") == "1"})
    # Without a required check, auto-merge would merge at once (RB-051): refuse to arm.
    if ok and not any(r["type"] == "required_status_checks" for r in gh(f"repos/{repo}/rules/branches/{pr['base']['ref']}")): ok, why = False, "no required checks on the base branch"
    if ok:
        r = subprocess.run(["gh", "pr", "merge", n, "--repo", repo, "--auto", "--squash", "--match-head-commit", pr["head"]["sha"]], capture_output=True, text=True)
        if r.returncode: raise SystemExit("arming failed")
    print("armed" if ok else f"not armed: {why}")

if __name__ == "__main__": main()
