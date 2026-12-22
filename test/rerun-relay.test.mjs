import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fingerprint } from '../src/ci-red.mjs';
import { relay } from '../src/rerun-relay.mjs';

const REPO = 'aurum-education/x';
const NOW = new Date('2026-12-22T01:00:00Z');
const FP = fingerprint({ repo: REPO, workflow: 'pr', job: 'unit' });
const sleep = async () => {};

function world(over = {}) {
  const w = {
    permission: { role_name: 'write' },
    issue: {
      number: 5,
      state: 'open',
      body: `<!-- ci-red: ${FP} -->\nLast run: https://github.com/${REPO}/actions/runs/100\nStatus: red\n<!-- tail -->\nTail:\nLast run: https://github.com/${REPO}/actions/runs/999`,
    },
    run: { id: 100, conclusion: 'failure', head_branch: 'main', path: '.github/workflows/pr.yml', workflow_id: 7 },
    jobs: [{ name: 'unit', conclusion: 'failure' }],
    attempts: [1],
    calls: [],
    posts: [],
    ...over,
  };
  w.gh = async (path, o = {}) => {
    w.calls.push(`${o.method ?? 'GET'} ${path.split('?')[0]}`);
    if (path.includes('/collaborators/')) {
      if (w.permission instanceof Error) throw w.permission;
      return w.permission;
    }
    if (o.method === 'PATCH') {
      w.issue = { ...w.issue, body: o.body.body };
      return {};
    }
    if (o.method === 'DELETE') return {};
    if (/\/issues\/5$/.test(path)) return w.issue;
    if (path.endsWith(`/repos/${REPO}`)) return { default_branch: 'main' };
    if (/\/actions\/runs\/\d+$/.test(path)) return w.run;
    if (path.includes('/jobs')) return { jobs: w.jobs };
    if (path.includes('/workflows/')) return { workflow_runs: w.attempts.map((a) => ({ run_attempt: a })) };
    throw new Error(`unexpected ${path}`);
  };
  w.ghRerun = async (path, o) => {
    w.posts.push(`${o.method} ${path}`);
    return {};
  };
  return w;
}
const event = (sender = { login: 'dev', type: 'User' }, label = 'rerun-requested') => ({
  action: 'labeled',
  label: { name: label },
  issue: { number: 5 },
  sender,
});
const go = (w, ev = event(), extra = {}) =>
  relay({ gh: w.gh, ghRerun: w.ghRerun, repo: REPO, event: ev, now: NOW, sleep, enabled: true, ...extra });
const refused = (w, why) => {
  assert.match(w.issue.body, new RegExp(`^Rerun refused: ${why}$`, 'm'));
  assert.deepEqual(w.posts, []);
  assert.ok(w.calls.includes(`DELETE /repos/${REPO}/issues/5/labels/rerun-requested`));
};

describe('rerun relay', () => {
  it('reruns once for a labeller with write, binds the run to the issue, removes the label and writes the line before the tail', async () => {
    const w = world();
    const lines = await go(w);
    assert.deepEqual(w.posts, [`POST /repos/${REPO}/actions/runs/100/rerun-failed-jobs`]);
    assert.match(lines[0], /Rerun requested: 2026-12-22T01:00:00.000Z/);
    assert.ok(w.issue.body.indexOf('Rerun requested:') < w.issue.body.indexOf('<!-- tail -->'));
    assert.ok(w.calls.includes(`DELETE /repos/${REPO}/issues/5/labels/rerun-requested`));
  });
  it('ignores a forged Last run line in the tail: the run is the one before the terminator', async () => {
    const w = world();
    await go(w);
    assert.equal(
      w.calls.some((c) => c.endsWith('/runs/999')),
      false,
    );
  });
  it('another label is not a request', async () => {
    const w = world();
    assert.deepEqual(await go(w, event(undefined, 'sev1')), ['not a rerun request']);
    assert.deepEqual(w.calls, []);
  });
  it('refuses a triage-only labeller', async () => {
    const w = world({ permission: { role_name: 'triage', permission: 'read' } });
    await go(w);
    refused(w, 'the labeller needs write permission');
  });
  it('refuses a bot sender', async () => {
    const w = world();
    await go(w, event({ login: 'x[bot]', type: 'Bot' }));
    refused(w, 'the labeller is not a person');
  });
  it('refuses when the permission cannot be read', async () => {
    const w = world({ permission: new Error('GitHub GET answered 500') });
    await go(w);
    refused(w, 'the permission of the labeller could not be read');
  });
  it('refuses a run of another workflow than the issue names', async () => {
    const w = world({
      run: { id: 100, conclusion: 'failure', head_branch: 'main', path: '.github/workflows/lint.yml', workflow_id: 8 },
    });
    await go(w);
    refused(w, 'the run does not belong to this issue');
  });
  it('refuses a run that is not on the default branch, one that passed, and a never-rerun workflow', async () => {
    const off = world({
      run: { id: 100, conclusion: 'failure', head_branch: 'feature', path: '.github/workflows/pr.yml', workflow_id: 7 },
    });
    await go(off);
    refused(off, 'the run is not on the default branch');
    const ok = world({
      run: { id: 100, conclusion: 'success', head_branch: 'main', path: '.github/workflows/pr.yml', workflow_id: 7 },
    });
    await go(ok);
    refused(ok, 'the run did not fail');
    const rel = world({
      run: {
        id: 100,
        conclusion: 'failure',
        head_branch: 'main',
        path: '.github/workflows/release.yml',
        workflow_id: 9,
      },
    });
    await go(rel);
    refused(rel, 'this workflow is never rerun');
  });
  it('refuses a run that was already rerun', async () => {
    const w = world({
      run: {
        id: 100,
        conclusion: 'failure',
        head_branch: 'main',
        path: '.github/workflows/pr.yml',
        workflow_id: 7,
        run_attempt: 2,
      },
    });
    await go(w);
    refused(w, 'this run was already rerun');
  });
  it('waits with the real default sleep when none is injected', async () => {
    const w = world({ attempts: [] });
    const real = globalThis.setTimeout;
    const waits = [];
    globalThis.setTimeout = (fn, ms) => real(fn, (waits.push(ms), 0));
    try {
      await relay({ gh: w.gh, ghRerun: w.ghRerun, repo: REPO, event: event(), now: NOW, enabled: true });
    } finally {
      globalThis.setTimeout = real;
    }
    assert.deepEqual(waits, [60_000]);
    assert.equal(w.posts.length, 1);
  });
  it('refuses the third request of a day', async () => {
    const w = world({ attempts: [2, 2] });
    await go(w);
    refused(w, '2 reruns of this workflow today');
  });
  it('refuses when rerun is off or the credential is missing', async () => {
    const off = world();
    await go(off, event(), { enabled: false });
    refused(off, 'rerun is off for this repository');
    const none = world();
    await go(none, event(), { ghRerun: undefined });
    refused(none, 'no rerun credential');
  });
  it('a second request replaces the earlier line instead of piling up', async () => {
    const w = world();
    await go(w);
    await go(w);
    assert.equal((w.issue.body.match(/^Rerun (requested|refused):/gm) ?? []).length, 1);
  });
});
