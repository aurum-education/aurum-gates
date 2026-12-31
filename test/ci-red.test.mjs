// PLAN-self-healing-ci step A: what one finished run asks for. Each rule has a case that reports and a case that does not.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/cli.mjs';
import {
  DEPENDABOT,
  applyOps,
  sweepFailures,
  fingerprint,
  plan,
  readConfig,
  readTransient,
  reportFailure,
  severity,
  triage,
  NO_RERUN,
} from '../src/ci-red.mjs';

const NOW = new Date('2026-12-18T10:00:00Z');
const REPO = 'o/web';
const run = (extra = {}) => ({
  id: 100,
  workflow_id: 7,
  name: 'pr',
  path: '.github/workflows/pr.yml',
  event: 'push',
  conclusion: 'failure',
  head_branch: 'main',
  head_sha: 'abcdef1234567',
  run_attempt: 1,
  html_url: 'https://x/runs/100',
  created_at: '2026-12-18T09:00:00Z',
  actor: { login: 'someone' },
  ...extra,
});
const at = (min) => new Date(NOW.getTime() + min * 60_000).toISOString();
/** A GitHub for one sweep that started now: `runs` newest first, `last` the start of the previous good sweep. */
const swept = (runs, { last, start = NOW.toISOString(), attempts = {}, broken, old = [], mine = [] } = {}) => {
  const calls = [];
  const gh = async (path) => {
    const p = path.split('?')[0].replace(`/repos/${REPO}`, '');
    calls.push(p);
    if (broken && p.endsWith(broken)) throw new Error('HTTP 502');
    if (p === '/actions/runs/900') return { id: 900, workflow_id: 50, run_started_at: start };
    if (p === '/actions/workflows/50/runs')
      return { workflow_runs: path.includes('status=success') ? (last ? [{ run_started_at: last }] : []) : mine };
    if (p === '/actions/runs') return { workflow_runs: path.includes('status=') ? old : runs };
    const attempt = /^\/actions\/runs\/\d+\/attempts\/(\d+)$/.exec(p)?.[1];
    if (attempt) return attempts[attempt];
    if (p.endsWith('/jobs')) return { jobs: [job('unit')] };
    if (p.startsWith('/actions/')) return { workflow_runs: [] };
    return [];
  };
  return { gh, calls };
};
const job = (name, conclusion = 'failure', step = 'Run tests') => ({
  name,
  conclusion,
  steps: [{ name: step, conclusion }],
  annotations: 2,
});
const ops = (args) => plan({ repo: REPO, jobs: [job('unit (shard 1)')], issues: [], exclude: [], now: NOW, ...args });
const issue = (fp, extra = {}) => ({
  number: 7,
  state: 'open',
  created_at: '2026-12-17T09:00:00Z',
  labels: [{ name: 'ci-red' }],
  body: `<!-- ci-red: ${fp} -->\nRed since: 2026-12-17T09:00:00Z\nLast red: 2026-12-17T09:00:00Z\nRed runs: 1\nLast run: https://x/runs/1`,
  ...extra,
});
const FP = 'web-pr-unit';

describe('triage: which runs are reported', () => {
  it('reports failure, timed_out and startup_failure; never cancelled', () => {
    for (const c of ['failure', 'timed_out', 'startup_failure'])
      assert.deepEqual(triage(run({ conclusion: c })), { green: false });
    assert.equal(triage(run({ conclusion: 'cancelled' })).skip, 'conclusion-cancelled');
  });
  it('excludes a PR run, but not a dependabot PR run', () => {
    assert.equal(triage(run({ event: 'pull_request' })).skip, 'pull-request');
    assert.deepEqual(triage(run({ event: 'pull_request', pr_author: DEPENDABOT })), { green: false });
    assert.equal(triage(run({ event: 'pull_request', actor: { login: DEPENDABOT } })).skip, 'pull-request');
  });
  it('excludes the reporter itself (loop) and a workflow on the exclude list (double filing)', () => {
    assert.equal(triage(run({ name: 'CI · Report failure caller' })).skip, 'loop');
    assert.equal(triage(run({ path: '.github/workflows/nightly.yml' }), ['nightly']).skip, 'exclude-list');
    assert.deepEqual(triage(run({ path: '.github/workflows/nightly.yml' }), ['other']), { green: false });
  });
});

describe('fingerprint', () => {
  it('is told by the workflow file, not the run-name that carries the sha', () => {
    const r = ops({ run: run({ name: 'Dev · Smoke · abcdef1234567', path: '.github/workflows/smoke.yml' }) });
    assert.equal(r[0].fp, 'web-smoke-unit');
    assert.equal(triage(run({ name: 'x', path: '.github/workflows/report-failure.yml' })).skip, 'loop');
  });
  it('strips the matrix suffix and slugs the names', () => {
    assert.equal(fingerprint({ repo: REPO, workflow: 'PR · Checks', job: 'unit (shard 2/4)' }), 'web-pr-checks-unit');
  });
  it('adds the PR number for dependabot and keeps a long name under 64 with a hash', () => {
    assert.equal(fingerprint({ repo: REPO, workflow: 'pr', job: 'unit', pr: 12 }), 'web-pr-unit-pr12');
    const long = fingerprint({ repo: REPO, workflow: 'w'.repeat(80), job: 'unit' });
    assert.ok(long.length <= 64 && /-[0-9a-f]{10}$/.test(long));
  });
});

describe('plan: file, count and label', () => {
  it('files one issue per failing job, matrix legs once, ci-red on a push', () => {
    const r = ops({ run: run(), jobs: [job('unit (shard 1)'), job('unit (shard 2)')] });
    assert.deepEqual(
      r.map((o) => [o.op, o.fp, o.label]),
      [['file', FP, 'ci-red']],
    );
  });
  it('uses the nightly label on a schedule run', () => {
    assert.equal(ops({ run: run({ event: 'schedule' }) })[0].label, 'nightly');
  });
  it('counts a second red run on the open issue and never counts one run twice', () => {
    const [u] = ops({ run: run({ html_url: 'https://x/runs/2' }), issues: [issue(FP)] });
    assert.equal(u.op, 'update');
    assert.equal(u.runs, 2);
    assert.equal(u.since, '2026-12-17T09:00:00Z');
    assert.equal(ops({ run: run({ html_url: 'https://x/runs/1' }), issues: [issue(FP)] })[0].op, 'noop');
  });
  it('a startup failure has no job: the workflow is the unit', () => {
    const r = ops({ run: run({ conclusion: 'startup_failure' }), jobs: [] });
    assert.equal(r[0].fp, 'web-pr-workflow');
  });
  it('skips a PR run without touching issues', () => {
    assert.deepEqual(ops({ run: run({ event: 'pull_request' }) }), [{ op: 'skip', why: 'pull-request' }]);
  });
});

describe('severity', () => {
  const j = 'unit';
  it('sev1 for a deploy or release workflow red on main, or two red runs in a row on main', () => {
    assert.equal(severity({ run: run({ path: '.github/workflows/release.yml' }), job: j, now: NOW }), 'sev1');
    assert.equal(severity({ run: run(), job: j, prevConclusion: 'failure', now: NOW }), 'sev1');
    assert.equal(severity({ run: run(), job: j, prevConclusion: 'success', now: NOW }), 'sev3');
  });
  it('treats every one-purpose release file as a release: sev1 on main, never rerun', () => {
    for (const f of [
      'prod-release',
      'prod-release-undo',
      'prod-rollback',
      'prod-infra',
      'prod-hold-clear',
      'test-release-rerun',
      'test-gate-drill',
      'test-rollback',
      'dev-rollback',
    ]) {
      assert.equal(severity({ run: run({ path: `.github/workflows/${f}.yml` }), job: j, now: NOW }), 'sev1', f);
      assert.equal(NO_RERUN.test(f), true, f);
    }
    assert.equal(NO_RERUN.test('dev-api-deploy'), false);
  });
  it('a deploy off main is not sev1', () => {
    assert.equal(
      severity({ run: run({ path: '.github/workflows/release.yml', head_branch: 'x' }), job: j, now: NOW }),
      'sev3',
    );
  });
  it('sev2 for red over 48 hours and for scan, osv or sast', () => {
    assert.equal(severity({ run: run(), job: j, redSince: '2026-12-15T09:00:00Z', now: NOW }), 'sev2');
    assert.equal(severity({ run: run(), job: j, redSince: '2026-12-18T01:00:00Z', now: NOW }), 'sev3');
    assert.equal(severity({ run: run({ path: '.github/workflows/sast.yml' }), job: j, now: NOW }), 'sev2');
    assert.equal(severity({ run: run(), job: 'osv scan', now: NOW }), 'sev2');
  });
});

describe('plan: mass and head-sha issues close', () => {
  const mass = (...lines) => ({
    number: 40,
    state: 'open',
    title: 'CI red: mass failure',
    created_at: '2026-12-17T09:00:00Z',
    body: ['<!-- ci-red: mass -->', 'Opened: 2026-12-18T09:00:00Z', ...lines.map((l) => `- ${l}`)].join('\n'),
  });
  const parent = {
    number: 41,
    state: 'open',
    title: 'CI red: head abcdef1',
    created_at: '2026-12-17T09:00:00Z',
    body: '<!-- ci-red: sha-abcdef1 -->\nWorkflows red on this sha:\n- pr\n- release',
  };
  const green = (issues, extra = {}, prStates) =>
    ops({
      run: run({ conclusion: 'success', updated_at: '2026-12-18T09:30:00Z', ...extra }),
      jobs: [job('unit', 'success')],
      issues,
      prStates,
    }).filter((o) => o.op !== 'skip');

  it('a later green run of a listed job clears its line', () => {
    assert.deepEqual(green([mass(`${FP} 2026-12-18T09:10:00Z`, 'web-pr-e2e')]), [
      { op: 'clear', issue: 40, fps: [FP] },
    ]);
    assert.deepEqual(green([mass(FP)]), [{ op: 'clear', issue: 40, fps: [FP] }]);
  });
  it('a green run older than the red one, or of another job, clears nothing', () => {
    assert.deepEqual(green([mass(`${FP} 2026-12-18T09:40:00Z`)]), []);
    assert.deepEqual(green([mass('web-pr-e2e')]), []);
  });
  it('a later green run closes the issue of a run that showed no failed job', () => {
    assert.deepEqual(green([issue('web-pr-workflow')]), [{ op: 'close', issue: 7, why: 'green' }]);
    assert.deepEqual(green([issue('web-release-workflow')]), []);
  });
  it('a later green run of the workflow clears the line of a run that started no job', () => {
    assert.deepEqual(green([mass('web-pr-workflow')]), [{ op: 'clear', issue: 40, fps: ['web-pr-workflow'] }]);
    assert.deepEqual(green([mass('web-release-workflow')]), []);
  });
  it('reopens a parent that an earlier close of the same report closed', async () => {
    const sent = [];
    const gh = async (path, { body }) => sent.push(body);
    const update = { op: 'parent', fp: 'sha-abcdef1', sha: 'abcdef1', workflows: ['pr', 'release'], sev: 'sev1' };
    await applyOps({ gh, repo: REPO, ops: [update], issues: [parent], now: NOW });
    assert.equal(sent[0].state, 'open');
  });
  it('reads no PR number from a log tail', async () => {
    const tailed = issue('web-pr-unit', { body: '<!-- ci-red: web-pr-unit -->\n<!-- tail -->\nTail:\n- x-pr12' });
    const paths = [];
    const gh = async (path) => {
      paths.push(path);
      return path.includes('state=open') ? [tailed] : [];
    };
    const event = { workflow_run: run({ event: 'pull_request', pr_author: 'someone' }) };
    await reportFailure({ gh, repo: REPO, event, config: { mode: 'report', exclude: [] }, now: NOW });
    assert.ok(!paths.some((p) => p.includes('/pulls/12')));
  });
  it('a closed Dependabot PR clears its lines', () => {
    assert.deepEqual(green([mass('web-pr-e2e-pr12')], {}, { 12: 'closed' }), [
      { op: 'clear', issue: 40, fps: ['web-pr-e2e-pr12'] },
    ]);
    assert.deepEqual(green([mass('web-pr-e2e-pr12')], {}, { 12: 'open' }), []);
  });
  it('closes a parent once no workflow of it holds an issue or a mass line', () => {
    assert.deepEqual(green([parent]), [{ op: 'close', issue: 41, why: 'green' }]);
    const child = issue('web-release-unit', { title: 'CI red: release / unit' });
    assert.deepEqual(green([parent, child]), []);
    assert.deepEqual(green([parent, mass('web-release-e2e')]), []);
  });
  it('keeps a parent while a run of one of its workflows is red', () => {
    assert.ok(!ops({ run: run(), issues: [parent] }).some((o) => o.op === 'close'));
  });
  it('clears the lines one by one, then closes the mass issue', async () => {
    const found = mass(`${FP} 2026-12-18T09:10:00Z`, 'web-pr-e2e');
    const sent = [];
    const gh = async (path, { body }) => sent.push(body);
    const clear = (fps) =>
      applyOps({ gh, repo: REPO, ops: [{ op: 'clear', issue: 40, fps }], issues: [found], now: NOW });
    await clear([FP]);
    assert.ok(!sent[0].state && !sent[0].body.includes(FP) && sent[0].body.includes('- web-pr-e2e'));
    await clear([FP, 'web-pr-e2e']);
    assert.equal(sent[1].state, 'closed');
  });
  it('a later red run of a listed job moves its time on', async () => {
    const sent = [];
    const gh = async (path, { body }) => sent.push(body);
    const found = mass(`${FP} 2026-12-18T09:10:00Z`);
    const add = { op: 'mass', issue: 40, fps: [FP], at: '2026-12-18T09:40:00Z' };
    await applyOps({ gh, repo: REPO, ops: [add], issues: [found], now: NOW });
    assert.equal(sent[0].body.match(/^- .*/gm).join(), `- ${FP} 2026-12-18T09:40:00Z`);
  });
  it('a sweep reads the green run that only a mass issue waits for', async () => {
    const done = (id, path, m) =>
      run({ id, path, status: 'completed', conclusion: 'success', updated_at: at(m), created_at: at(-30) });
    const api = swept([done(2, '.github/workflows/other.yml', -5), done(1, '.github/workflows/pr.yml', -10)], {
      last: at(-60),
    });
    const listed = mass('web-pr-unit');
    const gh = async (p) => {
      if (p.includes('/issues')) return p.includes('labels=ci-red&state=open') ? [listed] : [];
      return p.includes('/jobs') ? { jobs: [job('unit', 'success')] } : api.gh(p);
    };
    const { lines } = await sweepFailures({ gh, repo: REPO, runId: '900', config: { mode: 'report' }, now: NOW });
    assert.ok(lines.includes('run 1: would clear web-pr-unit from mass failure #40'));
  });
});

describe('plan: grouping by sha and mass failure', () => {
  it('files a parent per head sha with the highest severity of its members', () => {
    const r = ops({ run: run({ path: '.github/workflows/release.yml', name: 'release' }), shaRuns: ['pr', 'release'] });
    const parent = r.find((o) => o.op === 'parent');
    assert.deepEqual([parent.fp, parent.workflows, parent.sev], ['sha-abcdef1', ['pr', 'release'], 'sev1']);
    assert.equal(
      ops({ run: run(), shaRuns: ['pr'] }).some((o) => o.op === 'parent'),
      false,
    );
  });
  it('a schedule run is not grouped by sha', () => {
    assert.equal(
      ops({ run: run({ event: 'schedule' }), shaRuns: ['pr', 'nightly'] }).some((o) => o.op === 'parent'),
      false,
    );
  });
  it('past five new fingerprints in an hour one mass issue lists them, and later ones join it', () => {
    const recent = Array.from({ length: 5 }, (_, i) =>
      issue(`x${i}`, { number: i + 20, created_at: '2026-12-18T09:30:00Z' }),
    );
    const [m] = ops({ run: run(), issues: recent });
    assert.deepEqual([m.op, m.issue, m.fps], ['mass', undefined, [FP]]);
    const mass = issue('mass', { number: 40, created_at: '2026-12-18T09:31:00Z' });
    assert.deepEqual(ops({ run: run(), issues: [mass] })[0], { op: 'mass', issue: 40, fps: [FP] });
  });
  it('five or fewer in the hour file normally', () => {
    const recent = Array.from({ length: 4 }, (_, i) =>
      issue(`x${i}`, { number: i + 20, created_at: '2026-12-18T09:30:00Z' }),
    );
    assert.equal(ops({ run: run(), issues: recent })[0].op, 'file');
  });
});

describe('plan: close, reopen, flaky', () => {
  const green = (extra = {}) => run({ conclusion: 'success', ...extra });
  it('closes on one green run of the failed job; a skipped job is not green', () => {
    const r = ops({ run: green(), jobs: [job('unit', 'success')], issues: [issue(FP)] });
    assert.deepEqual(r, [{ op: 'close', issue: 7, why: 'green' }]);
    assert.deepEqual(ops({ run: green(), jobs: [job('unit', 'skipped')], issues: [issue(FP)] }), [
      { op: 'skip', why: 'green-no-issue' },
    ]);
  });
  it('reads failOnly from gates.json and refuses another shape', () => {
    const root = mkdtempSync(join(tmpdir(), 'gates-'));
    mkdirSync(join(root, 'quality'));
    const read = (failOnly) => {
      writeFileSync(join(root, 'quality/gates.json'), JSON.stringify({ 'ci-red': { mode: 'file', failOnly } }));
      return readConfig(root).failOnly;
    };
    assert.deepEqual(read({ 'batch/held': 'stacks / apply' }), { 'batch/held': 'stacks / apply' });
    for (const bad of [['batch/held'], { held: 'stacks' }, { 'batch/held': '' }])
      assert.throws(() => read(bad), /failOnly/);
  });
  it('closes a fail-only job on its skip, only once the job that decides it succeeded', () => {
    const failOnly = { 'pr/held': 'stacks / apply' };
    const issues = [issue('web-pr-held')];
    const held = job('held', 'skipped');
    const close = [{ op: 'close', issue: 7, why: 'green' }];
    const none = [{ op: 'skip', why: 'green-no-issue' }];
    const jobs = [job('stacks / apply', 'success'), held];
    assert.deepEqual(ops({ run: green(), jobs, issues, failOnly }), close);
    assert.deepEqual(ops({ run: green(), jobs, issues }), none);
    assert.deepEqual(ops({ run: green(), jobs: [job('stacks / apply', 'skipped'), held], issues, failOnly }), none);
    // Only a skip is green: a listed job that ran and did not succeed keeps its issue.
    for (const c of ['failure', 'cancelled']) {
      const ran = [job('stacks / apply', 'success'), job('held', c)];
      assert.deepEqual(ops({ run: green(), jobs: ran, issues, failOnly }), none, c);
    }
    assert.equal(ops({ run: green({ event: 'schedule' }), jobs, issues, failOnly })[0].op, 'green');
  });
  it('matrix legs of one job close once and count one green night', () => {
    const legs = [job('unit (1/3)', 'success'), job('unit (2/3)', 'success'), job('unit (3/3)', 'success')];
    assert.equal(ops({ run: green(), jobs: legs, issues: [issue(FP)] }).length, 1);
    assert.equal(ops({ run: green({ event: 'schedule' }), jobs: legs, issues: [issue(FP)] }).length, 1);
  });
  it('a schedule run counts a green night instead of closing', () => {
    assert.equal(
      ops({ run: green({ event: 'schedule' }), jobs: [job('unit', 'success')], issues: [issue(FP)] })[0].op,
      'green',
    );
  });
  it('reopens an issue closed within 7 days and drops fix-queued; older files a new one', () => {
    const closed = (at) =>
      issue(FP, { state: 'closed', closed_at: at, labels: [{ name: 'ci-red' }, { name: 'fix-queued' }] });
    const [r] = ops({ run: run(), issues: [closed('2026-12-15T00:00:00Z')] });
    assert.deepEqual([r.op, r.issue, r.runs, r.dropLabel], ['reopen', 7, 2, 'fix-queued']);
    assert.equal(ops({ run: run(), issues: [closed('2026-12-01T00:00:00Z')] })[0].op, 'file');
  });
  it('labels flaky when the run passed on a rerun and the first attempt failed that job', () => {
    const r = ops({
      run: green({ run_attempt: 2 }),
      jobs: [job('unit', 'success')],
      prior: [job('unit')],
      issues: [issue(FP)],
    });
    assert.deepEqual(
      r.map((o) => o.op),
      ['flaky', 'close'],
    );
    assert.deepEqual(
      ops({
        run: green({ run_attempt: 1 }),
        jobs: [job('unit', 'success')],
        prior: [job('unit')],
        issues: [issue(FP)],
      }).map((o) => o.op),
      ['close'],
    );
  });
  it('closes a dependabot issue when its PR is closed or merged', () => {
    const dep = issue('web-pr-unit-pr12');
    const r = ops({
      run: run({ event: 'pull_request', pr_author: DEPENDABOT, pull_requests: [{ number: 13 }] }),
      issues: [dep],
      prStates: { 12: 'closed' },
    });
    assert.deepEqual(r[0], { op: 'close', issue: 7, why: 'pr12-closed' });
    assert.equal(ops({ run: run(), issues: [dep], prStates: { 12: 'open' } })[0].op, 'file');
  });
});

describe('tail in the issue', () => {
  const tailJob = { ...job('unit'), id: 555 };
  const logOf =
    (text) =>
    async (path, o = {}) => {
      if (path.endsWith('/logs')) return Buffer.from(text);
      return o.method === 'POST' ? { number: 9 } : [];
    };
  it('plans a tail job for a workflow named in tailOn and for no other', () => {
    const on = ops({ run: run(), jobs: [tailJob], tailOn: ['pr'] }).find((o) => o.op === 'file');
    assert.equal(on.tailJob, 555);
    assert.equal(ops({ run: run(), jobs: [tailJob], tailOn: [] }).find((o) => o.op === 'file').tailJob, undefined);
    assert.equal(
      ops({ run: run(), jobs: [tailJob], tailOn: ['other'] }).find((o) => o.op === 'file').tailJob,
      undefined,
    );
  });
  it('tailOn cannot name a workflow that touches a deployed environment, or a non-list', () => {
    const cfg = (tailOn, files = { pr: 'on: push\njobs: {}\n' }) => {
      const r = mkdtempSync(join(tmpdir(), 'cired-'));
      mkdirSync(join(r, 'quality'));
      mkdirSync(join(r, '.github/workflows'), { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(r, `.github/workflows/${name}.yml`), text);
      writeFileSync(join(r, 'quality/gates.json'), JSON.stringify({ 'ci-red': { mode: 'file', tailOn } }));
      return r;
    };
    assert.deepEqual(readConfig(cfg(['pr'])).tailOn, ['pr']);
    const names = ['synthetics-journey', 'ops-checks', 'diagnostics', 'journey-check', 'browser-smoke', 'demo-check'];
    for (const bad of [
      ...names,
      'release',
      'deploy-web',
      'spasync',
      'promote',
      'rollback',
      'failover-drill',
      'keymaint',
    ])
      assert.throws(() => readConfig(cfg([bad])), /cannot name/, bad);
    assert.throws(() => readConfig(cfg('pr')), /must be a list/);
    assert.throws(() => readConfig(cfg(['ghost'])), /no such workflow file/);
    assert.throws(
      () => readConfig(cfg(['pr'], { pr: 'jobs:\n  a:\n    permissions:\n      id-token: write\n' })),
      /id-token or an environment/,
    );
    assert.throws(
      () => readConfig(cfg(['pr'], { pr: 'jobs:\n  a:\n    environment: prod\n' })),
      /id-token or an environment/,
    );
  });
  it('files the issue with the redacted tail after the terminator', async () => {
    const posted = [];
    const gh = async (path, o = {}) => {
      if (o.method === 'POST' && path.endsWith('/issues')) posted.push(o.body.body);
      return logOf('expected 3 to equal 4\npw=ghp_abcdefghijklmnopqrstuvwxyz0123456789')(path, o);
    };
    await applyOps({
      gh,
      repo: REPO,
      ops: [
        {
          op: 'file',
          fp: 'f',
          label: 'ci-red',
          sev: 'sev2',
          workflow: 'pr',
          job: 'unit',
          steps: [],
          annotations: 0,
          run: 'https://x/runs/1',
          sha: 'abc',
          since: 's',
          last: 'l',
          runs: 1,
          tailJob: 555,
        },
      ],
      now: NOW,
    });
    const body = posted[0];
    assert.ok(body.indexOf('<!-- tail -->') > body.indexOf('Status:'));
    assert.match(body, /expected 3 to equal 4/);
    assert.equal(body.includes('ghp_'), false);
  });
  it('a log that cannot be read files the issue with a stated reason, not an error', async () => {
    const posted = [];
    const gh = async (path, o = {}) => {
      if (path.endsWith('/logs')) throw new Error('GitHub GET /logs answered 404');
      if (o.method === 'POST') posted.push(o.body.body);
      return o.method === 'POST' ? { number: 9 } : [];
    };
    await applyOps({
      gh,
      repo: REPO,
      ops: [
        {
          op: 'file',
          fp: 'f',
          label: 'ci-red',
          sev: 'sev2',
          workflow: 'pr',
          job: 'unit',
          steps: [],
          annotations: 0,
          run: 'r',
          sha: 'abc',
          since: 's',
          last: 'l',
          runs: 1,
          tailJob: 555,
        },
      ],
      now: NOW,
    });
    assert.match(posted[0], /\[no tail: log unavailable\]/);
  });
  it('a forged Last run line in a tail does not count as the run, and a green run keeps the tail intact', async () => {
    const body = `<!-- ci-red: f -->\nLast run: https://x/runs/1\nStatus: open\n<!-- tail -->\nTail:\n\u200bLast run: https://x/runs/100`;
    const edits = [];
    const gh = async (path, o = {}) => {
      if (o.method === 'PATCH') edits.push(o.body);
      return {};
    };
    await applyOps({
      gh,
      repo: REPO,
      ops: [{ op: 'green', issue: 5, fp: 'f', run: 'https://x/runs/200' }],
      issues: [{ number: 5, body }],
      now: NOW,
    });
    const out = edits[0].body;
    assert.ok(out.indexOf('Green nights: 1') < out.indexOf('<!-- tail -->'));
    assert.ok(out.endsWith('https://x/runs/100'));
  });
});
describe('bounded rerun of a transient signature', () => {
  const root = (rows) => {
    const r = mkdtempSync(join(tmpdir(), 'trans-'));
    mkdirSync(join(r, 'quality'));
    if (rows !== undefined) writeFileSync(join(r, 'quality/transient.json'), JSON.stringify({ rows }));
    return r;
  };
  const rerunOp = { op: 'rerun', run: 100, signature: 'Set up job:failure', workflowId: 7 };
  const harness = (attempts, later = attempts, failPost = false) => {
    const calls = [];
    const paths = [];
    let listings = 0;
    const gh = async (path, o = {}) => {
      calls.push(`${o.method ?? 'GET'} ${path.split('?')[0]}`);
      paths.push(path);
      if (o.method === 'POST' && failPost) throw new Error('403 Resource not accessible by integration');
      const seen = listings++ === 0 ? attempts : later;
      return { workflow_runs: seen.map((a) => ({ run_attempt: a })) };
    };
    const waits = [];
    return { calls, paths, waits, gh, sleep: async (ms) => waits.push(ms) };
  };
  it('reads the built-in signatures alone when there is no file', () => {
    assert.deepEqual([...readTransient(root())].sort(), ['Initialize containers:failure', 'Set up job:failure']);
  });
  it('adds the rows of the file', () => {
    const set = readTransient(root([{ signature: 'Download artifact:failure', reason: 'artifact store 503s' }]));
    assert.equal(set.has('Download artifact:failure'), true);
  });
  it('accepts startup_failure and refuses cancelled, which the plan never classes as failed', () => {
    assert.equal(
      readTransient(root([{ signature: 'Set up job:startup_failure', reason: 'runner never starts' }])).size,
      3,
    );
    assert.throws(() => readTransient(root([{ signature: 'Set up job:cancelled', reason: 'x' }])), /signature must be/);
  });
  it('plans no rerun for a file row on a release, deploy or ops workflow', () => {
    const transient = readTransient(root([{ signature: 'Download artifact:failure', reason: 'artifact store 503s' }]));
    const jobs = [
      { name: 'unit', conclusion: 'failure', steps: [{ name: 'Download artifact', conclusion: 'failure' }] },
    ];
    for (const path of [
      'release',
      'deploy-web',
      'ops-release',
      'spasync',
      'promote',
      'rollback',
      'failover-drill',
      'keymaint',
    ])
      assert.equal(
        ops({ run: run({ path: `.github/workflows/${path}.yml` }), jobs, transient }).some((o) => o.op === 'rerun'),
        false,
        path,
      );
  });
  it('refuses a row with no reason, and a signature that is not step:conclusion', () => {
    assert.throws(() => readTransient(root([{ signature: 'Cache:failure', reason: ' ' }])), /needs a reason/);
    assert.throws(() => readTransient(root([{ signature: 'Cache', reason: 'x' }])), /signature must be/);
  });
  it('plans a rerun for a signature of the file and for no other', () => {
    const jobs = [
      { name: 'unit', conclusion: 'failure', steps: [{ name: 'Download artifact', conclusion: 'failure' }] },
    ];
    const transient = readTransient(root([{ signature: 'Download artifact:failure', reason: 'artifact store 503s' }]));
    assert.equal(
      ops({ run: run(), jobs, transient }).some((o) => o.op === 'rerun'),
      true,
    );
    assert.equal(
      ops({ run: run(), jobs }).some((o) => o.op === 'rerun'),
      false,
    );
  });
  it('reads the rerun flag, and refuses one that is not a boolean', () => {
    const gates = (rerun) => {
      const r = mkdtempSync(join(tmpdir(), 'cired-'));
      mkdirSync(join(r, 'quality'));
      writeFileSync(join(r, 'quality/gates.json'), JSON.stringify({ 'ci-red': { mode: 'file', rerun } }));
      return r;
    };
    assert.equal(readConfig(gates(true)).rerun, true);
    assert.throws(() => readConfig(gates('yes')), /rerun must be true or false/);
  });
  it('with rerun on, posts rerun-failed-jobs after a 60 s wait on the first of the day', async () => {
    const h = harness([1]);
    const lines = await applyOps({ gh: h.gh, repo: REPO, ops: [rerunOp], now: NOW, rerun: true, sleep: h.sleep });
    assert.deepEqual(h.calls, [
      `GET /repos/${REPO}/actions/workflows/7/runs`,
      `GET /repos/${REPO}/actions/workflows/7/runs`,
      `POST /repos/${REPO}/actions/runs/100/rerun-failed-jobs`,
    ]);
    assert.deepEqual(h.waits, [60_000]);
    assert.equal(lines[0], 'reran failed jobs of run 100 (Set up job:failure), rerun 1 of 2 today');
  });
  it('waits 300 s before the second rerun of the day', async () => {
    const h = harness([1, 2]);
    await applyOps({ gh: h.gh, repo: REPO, ops: [rerunOp], now: NOW, rerun: true, sleep: h.sleep });
    assert.deepEqual(h.waits, [300_000]);
  });
  it('counts again after the wait and makes no rerun when another run took the last one', async () => {
    const h = harness([1], [1, 2, 2]);
    const lines = await applyOps({ gh: h.gh, repo: REPO, ops: [rerunOp], now: NOW, rerun: true, sleep: h.sleep });
    assert.equal(
      h.calls.some((c) => c.startsWith('POST')),
      false,
    );
    assert.match(lines[0], /not made .*: 2 reruns of this workflow today/);
  });
  it('refuses an op with no workflowId and goes on to the next op', async () => {
    const h = harness([1]);
    const lines = await applyOps({
      gh: h.gh,
      repo: REPO,
      ops: [
        { ...rerunOp, workflowId: undefined },
        { op: 'noop', issue: 5 },
      ],
      now: NOW,
      rerun: true,
      sleep: h.sleep,
    });
    assert.deepEqual(h.calls, []);
    assert.deepEqual(lines, [
      'rerun of run 100 not made (Set up job:failure): the op has no workflowId',
      '#5 already counts this run',
    ]);
  });
  it('counts the reruns of the run own branch, so a PR branch is bounded too', async () => {
    const h = harness([2, 2]);
    const lines = await applyOps({
      gh: h.gh,
      repo: REPO,
      ops: [{ ...rerunOp, branch: 'dependabot/x' }],
      now: NOW,
      rerun: true,
      sleep: h.sleep,
    });
    assert.equal(h.calls.length, 1);
    assert.match(lines[0], /2 reruns of this workflow today/);
    assert.equal(h.paths[0].includes('branch=dependabot%2Fx'), true);
  });
  it('a refused POST fails loudly', async () => {
    const h = harness([1], [1], true);
    await assert.rejects(
      applyOps({ gh: h.gh, repo: REPO, ops: [rerunOp], now: NOW, rerun: true, sleep: h.sleep }),
      /403 Resource not accessible/,
    );
  });
  it('makes no third rerun in a day', async () => {
    const h = harness([2, 2]);
    const lines = await applyOps({ gh: h.gh, repo: REPO, ops: [rerunOp], now: NOW, rerun: true, sleep: h.sleep });
    assert.deepEqual(h.calls, [`GET /repos/${REPO}/actions/workflows/7/runs`]);
    assert.deepEqual(h.waits, []);
    assert.match(lines[0], /not made .*: 2 reruns of this workflow today/);
  });
});
describe('plan: the one rerun', () => {
  const infra = [{ name: 'unit', conclusion: 'failure', steps: [{ name: 'Set up job', conclusion: 'failure' }] }];
  it('reruns once for an allow-listed runner signature on attempt 1', () => {
    const r = ops({ run: run(), jobs: infra });
    assert.deepEqual(
      r.find((o) => o.op === 'rerun'),
      { op: 'rerun', run: 100, signature: 'Set up job:failure', workflowId: 7, branch: 'main' },
    );
  });
  it('never reruns a deploy, a second attempt, or a signature off the list', () => {
    assert.equal(
      ops({ run: run({ path: '.github/workflows/ops-release.yml' }), jobs: infra }).some((o) => o.op === 'rerun'),
      false,
    );
    assert.equal(
      ops({ run: run({ run_attempt: 2 }), jobs: infra }).some((o) => o.op === 'rerun'),
      false,
    );
    assert.equal(
      ops({ run: run() }).some((o) => o.op === 'rerun'),
      false,
    );
  });
  it('the same signature twice asks for a resilience PR', () => {
    const seen = issue(FP, { body: `${issue(FP).body}\n<!-- signature: Set up job:failure -->` });
    const [u] = ops({ run: run({ html_url: 'https://x/runs/3' }), jobs: infra, issues: [seen] });
    assert.equal(u.resilience, 'Set up job:failure');
  });
});

describe('readConfig and reportFailure', () => {
  const rootWith = (gates) => {
    const root = mkdtempSync(join(tmpdir(), 'cired-'));
    mkdirSync(join(root, 'quality'));
    writeFileSync(join(root, 'quality/gates.json'), JSON.stringify(gates));
    return root;
  };
  it('defaults to report and reads mode and exclude', () => {
    assert.deepEqual(readConfig(rootWith({})), { mode: 'report', exclude: [], rerun: false, tailOn: [], failOnly: {} });
    assert.deepEqual(readConfig(rootWith({ 'ci-red': { mode: 'report', exclude: ['nightly'] } })), {
      mode: 'report',
      exclude: ['nightly'],
      rerun: false,
      tailOn: [],
      failOnly: {},
    });
  });
  it('a repo with no gates file is in report', () => {
    assert.deepEqual(readConfig(mkdtempSync(join(tmpdir(), 'cired-'))), {
      mode: 'report',
      exclude: [],
      rerun: false,
      tailOn: [],
      failOnly: {},
    });
  });
  it('a dependabot pull_request_target run keeps its PR number', () => {
    const r = ops({
      run: run({ event: 'pull_request_target', pr_author: DEPENDABOT, pull_requests: [{ number: 12 }] }),
      exclude: undefined,
    });
    assert.equal(r[0].fp, 'web-pr-unit-pr12');
  });
  it('refuses an unknown mode and a bad exclude list', () => {
    assert.throws(() => readConfig(rootWith({ 'ci-red': { mode: 'enforce' } })), /mode must be one of/);
    assert.throws(() => readConfig(rootWith({ 'ci-red': { mode: 'report', exclude: 'x' } })), /exclude must be a list/);
  });
  const fake =
    (calls = []) =>
    async (path, opts = {}) => {
      calls.push({ method: opts.method ?? 'GET', path: path.split('?')[0] });
      if (path.includes('/issues?')) return [];
      if (path.includes('/jobs')) return { jobs: [job('unit')] };
      if (path.includes('/workflows/')) return { workflow_runs: [{ id: 99, conclusion: 'failure' }] };
      if (path.includes('/actions/runs?')) return { workflow_runs: [{ name: 'pr' }] };
      return {};
    };
  it('in report mode only reads: no POST, PATCH or PUT', async () => {
    const calls = [];
    const { lines } = await reportFailure({
      gh: fake(calls),
      repo: REPO,
      event: { workflow_run: run({ workflow_id: 5 }) },
      config: { mode: 'report', exclude: [], rerun: false, tailOn: [] },
      now: NOW,
    });
    assert.match(lines[0], /^would file web-pr-unit sev1/);
    assert.deepEqual(
      calls.filter((c) => c.method !== 'GET'),
      [],
    );
  });
  it('off logs and reads nothing', async () => {
    const calls = [];
    assert.deepEqual(
      (
        await reportFailure({
          gh: fake(calls),
          repo: REPO,
          event: { workflow_run: run() },
          config: { mode: 'off', exclude: [] },
        })
      ).lines,
      ['ci-red is off'],
    );
    assert.equal(calls.length, 0);
  });
  const withEnv = async (vars, fn) => {
    const keys = ['GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_EVENT_PATH'];
    const keep = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, vars);
    try {
      return await fn();
    } finally {
      for (const k of keys) {
        if (keep[k] === undefined) delete process.env[k];
        else process.env[k] = keep[k];
      }
    }
  };
  const env = { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '900' };
  const red = run({ status: 'completed', created_at: at(-30), updated_at: at(-20) });
  it('the CLI sweeps and prints what it would do', async () => {
    const r = await withEnv(env, () => main(['report-failure'], { root: rootWith({}), hunter: swept([red]).gh }));
    assert.equal(r.code, 0);
    assert.match(r.text, /1 completed runs\nreport-failure: run 100: would file/);
  });
  it('a broken quality/transient.json still files the red run, with rerun off, and the sweep stays green', async () => {
    const root = rootWith({ 'ci-red': { mode: 'report', rerun: true } });
    writeFileSync(join(root, 'quality/transient.json'), '{ not json');
    const r = await withEnv(env, () => main(['report-failure'], { root, hunter: swept([red]).gh }));
    assert.equal(r.code, 0);
    assert.match(r.text, /would file/);
    assert.match(r.text, /^::warning::quality\/transient\.json is invalid, built-in signatures only, rerun off/m);
  });
  it('the CLI needs its environment', async () => {
    const r = await withEnv({}, () => main(['report-failure'], { root: rootWith({}) }));
    assert.equal(r.code, 2);
    assert.match(r.summary, /report-failure needs/);
  });
});

describe('report-failure workflow permissions', () => {
  // A private repo answers 403 to a call whose scope the token lacks, and one 403 stops the whole report.
  // The scope each path needs; `null` is metadata, which every token holds.
  const SCOPES = [
    [/^\/issues(\/|\?|$)/, 'issues'],
    [/^\/actions\//, 'actions'],
    [/^\/pulls[/?]/, 'pull-requests'],
    [/^\/check-runs\//, 'checks'],
    [/^\/collaborators\//, null],
    [/^$/, null],
  ];
  const source = (file) => readFileSync(file, 'utf8');
  const RANK = { read: 1, write: 2 };
  const CALL =
    /^\s*`\/repos\/\$\{repo\}((?:\$\{[^}]*\}|[^`$])*)`\s*(?:,\s*\{\s*(?:method: '(\w+)'|raw: true \})|,?\s*\))/;
  /**
   * The scopes the `gh(...)` and `list(...)` calls of a source text need, `{ scope: 'read' | 'write' }`. A call it cannot
   * read fails the test. `ghRerun(...)` is left out: its POST carries the App token, or needs `ci-red.rerun` (DS-133 §4.4).
   */
  const needs = (text) => {
    const out = {};
    const code = text.replace(/\/\*\*[\s\S]*?\*\//g, '');
    for (const { index, 0: call } of code.matchAll(/\b(?:gh|list)\(/g)) {
      const args = code.slice(index + call.length);
      if (args.startsWith('path)')) continue; // `list` passes on the path of its caller, which is matched too
      const [, path, method = 'GET'] = args.startsWith('j.check_run_url')
        ? [null, '/check-runs/']
        : (CALL.exec(args) ?? []);
      assert.notEqual(path, undefined, `the path of this call can't be read: ${args.slice(0, 80)}`);
      const rule = SCOPES.find(([re]) => re.test(path));
      assert.ok(rule, `no scope is known for ${method} ${path}: add it to SCOPES`);
      const level = method === 'GET' ? 'read' : 'write';
      if (rule[1] && !(RANK[out[rule[1]]] >= RANK[level])) out[rule[1]] = level;
    }
    return out;
  };
  /** The permissions of one job of a workflow file. */
  const granted = (file, name) => {
    const job = new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)*)`, 'm').exec(source(file))[1];
    const block = /^ {4}permissions:\n((?: {6}.*\n?)+)/m.exec(job)[1];
    return Object.fromEntries([...block.matchAll(/^ {6}([\w-]+): (read|write)/gm)].map((m) => [m[1], m[2]]));
  };
  const REUSABLE = '.github/workflows/report-failure.yml';
  const CALLER = 'templates/report-failure-caller.yml';
  const lacks = (have, want) => Object.entries(want).filter(([k, v]) => !(RANK[have[k]] >= RANK[v]));
  const bounded = /export async function rerunBounded[\s\S]*?\n}\n/.exec(source('src/ci-red.mjs'))[0];

  it('the report job holds the scope of every call the report makes', () => {
    const want = needs(source('src/ci-red.mjs'));
    assert.deepEqual(want, { issues: 'write', actions: 'read', 'pull-requests': 'read', checks: 'read' });
    assert.deepEqual(lacks(granted(REUSABLE, 'report'), want), []);
  });
  it('the relay job holds the scope of every call the relay makes', () => {
    const want = needs(source('src/rerun-relay.mjs') + bounded);
    assert.deepEqual(want, { issues: 'write', actions: 'read' });
    assert.deepEqual(lacks(granted(REUSABLE, 'relay'), want), []);
  });
  it('the caller template grants what both jobs ask for: a called workflow never holds more than its caller', () => {
    const caller = granted(CALLER, 'report');
    assert.deepEqual(caller, granted(REUSABLE, 'report'));
    assert.deepEqual(lacks(caller, granted(REUSABLE, 'relay')), []);
  });
  it('a call of an unknown path fails the check', () => {
    assert.throws(() => needs('gh(`/repos/${repo}/deployments`)'), /no scope is known for GET \/deployments/);
    assert.throws(() => needs('gh(someUrl)'), /can't be read: someUrl/);
  });
});

describe('the sweep', () => {
  const config = { mode: 'report', exclude: [] };
  const sweep = (api) => sweepFailures({ gh: api.gh, repo: REPO, runId: '900', config, now: NOW });
  const done = (over) => run({ status: 'completed', created_at: at(-30), updated_at: at(-20), ...over });

  it('the caller runs it on every completed run and on a schedule', () => {
    const caller = readFileSync('templates/report-failure-caller.yml', 'utf8');
    assert.match(caller, /^ {2}schedule:\n {4}- cron: /m);
    assert.match(caller, /^ {2}workflow_run:$/m);
  });
  it('starts a job for a failed run only: a green one is skipped and unbilled', () => {
    const text = readFileSync('.github/workflows/report-failure.yml', 'utf8');
    const cond = text.slice(text.indexOf('  report:\n'), text.indexOf('    concurrency:'));
    assert.ok(cond.includes('["failure","timed_out","startup_failure"]'));
    assert.ok(cond.includes('github.event.workflow_run.conclusion)'));
    assert.ok(cond.includes("!startsWith(github.event.workflow_run.name, 'CI · Report failure')"));
    assert.ok(cond.includes("github.event.workflow_run.head_branch == 'main'"));
  });
  it('the run that started the sweep is in its window, and a run of the relay is no sweep', async () => {
    const api = swept([done({ updated_at: at(-0.1) })], { last: at(-60) });
    assert.match((await sweep(api)).lines[0], /1 completed runs$/);
    const relay = swept([done({ updated_at: at(-90) })], { last: at(-60) });
    const gh = async (p) =>
      p.includes('status=success')
        ? {
            workflow_runs: [
              { event: 'issues', run_started_at: at(-60) },
              { event: 'schedule', run_started_at: at(-120) },
            ],
          }
        : relay.gh(p);
    assert.match((await sweepFailures({ gh, repo: REPO, runId: '900', config, now: NOW })).lines[0], /1 completed/);
  });
  it('reads exactly the runs completed since the last good sweep, oldest first', async () => {
    const api = swept(
      [
        done({ id: 3, updated_at: at(-10) }),
        done({ id: 2, updated_at: at(-40) }),
        done({ id: 1, updated_at: at(-70) }),
        done({ id: 4, updated_at: at(1) }),
        done({ id: 5, status: 'in_progress', conclusion: null }),
        done({ id: 6, path: '.github/workflows/report-failure-caller.yml' }),
      ],
      { last: at(-60) },
    );
    const { lines, errors } = await sweep(api);
    assert.match(lines[0], /2 completed runs$/);
    assert.deepEqual([...new Set(lines.slice(1).map((l) => l.split(':')[0]))], ['run 2', 'run 3']);
    assert.deepEqual(errors, []);
  });
  it('the next window overlaps the end of this one', async () => {
    const boundary = done({ id: 7, updated_at: at(-1) });
    const next = swept([boundary], { last: NOW.toISOString(), start: at(60) });
    const r = await sweepFailures({ gh: next.gh, repo: REPO, runId: '900', config, now: NOW });
    assert.match(r.lines[0], /1 completed runs$/);
  });
  it('reports a failed attempt that a rerun has replaced', async () => {
    const api = swept([done({ id: 1, run_attempt: 2, conclusion: 'success' })], {
      attempts: { 1: done({ run_attempt: 1, updated_at: at(-25) }) },
    });
    const { lines } = await sweep(api);
    assert.match(lines.join('\n'), /would file/);
    assert.ok(api.calls.includes('/actions/runs/1/attempts/1/jobs'));
  });
  it('skips a green run that no open issue waits for, but reads the newest', async () => {
    const green = (id, m) => done({ id, conclusion: 'success', updated_at: at(m) });
    const api = swept([green(1, -30), green(2, -20)]);
    const { lines } = await sweep(api);
    assert.deepEqual(
      lines.slice(1).map((l) => l.split(':')[0]),
      ['run 2'],
    );
  });
  it('finds a red run of weeks ago that only now ended', async () => {
    const held = done({ id: 9, created_at: at(-30 * 1440), updated_at: at(-20) });
    assert.match((await sweep(swept([], { last: at(-60), old: [held] }))).lines[0], /1 completed runs$/);
  });
  it('a failed first sweep does not move the first window', async () => {
    const early = done({ updated_at: at(-10 * 60) });
    const api = swept([early], { mine: [{ run_started_at: at(-5 * 60) }] });
    assert.match((await sweep(api)).lines[0], /1 completed runs$/);
  });
  it('names the failed job of a run that was rerun before its jobs were read', async () => {
    const api = swept([done()]);
    const titles = [];
    const gh = async (path, { method = 'GET', body } = {}) => {
      // The rerun already runs: the latest jobs show no failure, only the listed attempt's do.
      if (path.includes('/jobs?')) return { jobs: [path.includes('/attempts/1/') ? job('unit') : job('unit', null)] };
      if (!path.includes('/issues')) return api.gh(path);
      if (method === 'GET') return [];
      if (body.title) titles.push(body.title);
      return { number: 1, state: 'open', created_at: NOW.toISOString(), labels: [], ...body };
    };
    await sweepFailures({ gh, repo: REPO, runId: '900', config: { mode: 'file', exclude: [] }, now: NOW });
    assert.deepEqual(titles, ['CI red: pr / unit']);
  });
  it('plans no rerun for a replaced attempt', () => {
    const red = done({ superseded: true });
    const jobs = [job('unit', 'failure', 'Set up job')];
    assert.ok(!plan({ repo: REPO, run: red, jobs, now: NOW }).some((o) => o.op === 'rerun'));
  });
  it('a repeated window counts no run twice and reopens nothing', async () => {
    const issues = [];
    const red = (id, m) => done({ id, updated_at: at(m), html_url: `https://x/runs/${id}` });
    const reds = [red(2, -10), red(1, -20)];
    const api = swept([...reds, done({ id: 3, updated_at: at(-5) })], { last: at(-60) });
    const gh = async (path, { method = 'GET', body } = {}) => {
      if (path.endsWith('/runs/3/attempts/1/jobs?per_page=100')) throw new Error('HTTP 502');
      if (!path.includes('/issues')) return api.gh(path);
      if (method === 'GET') return issues.filter((i) => path.includes(`state=${i.state}`)).map((i) => ({ ...i }));
      if (path.endsWith('/issues')) {
        const made = { number: 1, state: 'open', created_at: NOW.toISOString(), ...body, labels: [] };
        issues.push(made);
        return made;
      }
      if (method === 'PATCH') Object.assign(issues[0], body);
      return {};
    };
    const once = () => sweepFailures({ gh, repo: REPO, runId: '900', config: { mode: 'file', exclude: [] }, now: NOW });
    await once();
    Object.assign(issues[0], { state: 'closed', closed_at: NOW.toISOString() });
    assert.equal((await once()).errors.length, 1);
    assert.equal(issues[0].state, 'closed');
    assert.match(issues[0].body, /^Red runs: 2$/m);
  });
  it('closes what it filed itself when a later attempt is green and the list does not show it yet', async () => {
    const api = swept([done({ id: 1, run_attempt: 2, conclusion: 'success' })], {
      attempts: { 1: done({ run_attempt: 1, updated_at: at(-25) }) },
    });
    const closed = [];
    const gh = async (path, { method = 'GET', body } = {}) => {
      if (path.endsWith('/attempts/1/jobs?per_page=100')) return { jobs: [job('unit')] };
      if (path.endsWith('/attempts/2/jobs?per_page=100')) return { jobs: [job('unit', 'success')] };
      if (!path.includes('/issues')) return api.gh(path);
      if (method === 'GET') return [];
      if (method === 'PATCH') closed.push(body.state);
      return { number: 1, state: body.state ?? 'open', created_at: NOW.toISOString(), labels: [], ...body };
    };
    await sweepFailures({ gh, repo: REPO, runId: '900', config: { mode: 'file', exclude: [] }, now: NOW });
    assert.deepEqual(closed, ['closed']);
  });
  it('removes an old severity once when it updates an issue twice and the list lags', async () => {
    const path = '.github/workflows/release.yml';
    const red = (id, m) => done({ id, path, updated_at: at(m), html_url: `https://x/runs/${id}` });
    const api = swept([red(3, -10), red(2, -20)], { last: at(-60) });
    const stale = issue('web-release-unit', { labels: [{ name: 'ci-red' }, { name: 'sev3' }] });
    let labels = stale.labels;
    const deleted = [];
    const gh = async (p, { method = 'GET', body } = {}) => {
      if (!p.includes('/issues')) return api.gh(p);
      if (method === 'GET') return p.includes('labels=ci-red&state=open') ? [structuredClone(stale)] : [];
      if (method === 'PATCH') return { ...stale, ...body, labels: structuredClone(labels) };
      if (method === 'POST') labels = [...labels, ...body.labels.map((name) => ({ name }))];
      else {
        const name = p.split('/').pop();
        if (!labels.some((l) => l.name === name)) throw new Error('HTTP 404');
        deleted.push(name);
        labels = labels.filter((l) => l.name !== name);
      }
      return structuredClone(labels);
    };
    const config = { mode: 'file', exclude: [] };
    const { errors } = await sweepFailures({ gh, repo: REPO, runId: '900', config, now: NOW });
    assert.deepEqual(errors, []);
    assert.deepEqual(deleted, ['sev3']);
  });
  it('a run it cannot read is named and fails the sweep', async () => {
    const api = swept([done({ id: 8 })], { broken: '/jobs' });
    const { errors } = await sweep(api);
    assert.deepEqual(errors, ['run 8: HTTP 502']);
  });
});

describe('file mode: file, dedupe, close on green', () => {
  // A small GitHub: issues live in memory, so the three runs of the plan's acceptance test play out in order.
  const github = () => {
    const issues = [];
    const calls = [];
    let jobs = [job('unit')];
    let onPost;
    const gh = async (path, { method = 'GET', body } = {}) => {
      const p = path.split('?')[0];
      calls.push(`${method} ${p}`);
      const one = /\/issues\/(\d+)(\/labels(?:\/(.+))?)?$/.exec(p);
      if (method === 'GET' && p.endsWith('/issues')) {
        const want = /state=(\w+)/.exec(path)[1];
        return issues.filter((i) => i.state === want).map((i) => ({ ...i }));
      }
      if (method === 'POST' && p.endsWith('/issues')) {
        onPost?.();
        issues.push({
          number: issues.length + 1,
          state: 'open',
          created_at: NOW.toISOString(),
          ...body,
          labels: body.labels.map((name) => ({ name })),
        });
        return { number: issues.length };
      }
      if (one && method === 'PATCH') return Object.assign(issues[one[1] - 1], body);
      if (one && method === 'POST') issues[one[1] - 1].labels.push(...body.labels.map((name) => ({ name })));
      if (one && method === 'DELETE')
        issues[one[1] - 1].labels = issues[one[1] - 1].labels.filter((l) => l.name !== one[3]);
      if (p.includes('/jobs')) return { jobs };
      if (p.endsWith('/pulls/9')) return { number: 9, state: 'open', user: { login: DEPENDABOT } };
      if (p.includes('/workflows/')) return { workflow_runs: [] };
      if (p.includes('/actions/runs')) return { workflow_runs: [] };
      return {};
    };
    return { gh, issues, calls, setJobs: (j) => (jobs = j), beforePost: (f) => (onPost = f) };
  };
  const report = (g, extra, at = NOW) =>
    reportFailure({
      gh: g.gh,
      repo: REPO,
      event: { workflow_run: run({ workflow_id: 5, ...extra }) },
      config: { mode: 'file', exclude: [] },
      now: at,
    });

  it('passes failOnly from the config to the plan: a green run closes the issue of a skipped fail-only job', async () => {
    const g = github();
    g.setJobs([job('held')]);
    await report(g);
    g.setJobs([job('apply', 'success'), job('held', 'skipped')]);
    const done = await reportFailure({
      gh: g.gh,
      repo: REPO,
      event: { workflow_run: run({ workflow_id: 5, id: 101, conclusion: 'success' }) },
      config: { mode: 'file', exclude: [], failOnly: { 'pr/held': 'apply' } },
      now: NOW,
    });
    assert.deepEqual(done.lines, ['closed #1 (green)']);
  });

  it('passes tailOn from the config to the plan: the filed issue carries the failed job log tail', async () => {
    const g = github();
    g.setJobs([{ ...job('unit'), id: 9 }]);
    const gh = (path, opts) => (path.endsWith('/jobs/9/logs') ? Buffer.from('boom in step') : g.gh(path, opts));
    await reportFailure({
      gh,
      repo: REPO,
      event: { workflow_run: run({ workflow_id: 5 }) },
      config: { mode: 'file', exclude: [], tailOn: ['pr'] },
      now: NOW,
    });
    assert.match(g.issues[0].body, /\nTail:\n[\s\S]*boom in step/);
  });

  it('files one issue on a failure, a repeat of the same run dedupes, a later red updates it, green closes it', async () => {
    const g = github();
    assert.match((await report(g)).lines[0], /^filed #1 web-pr-unit sev3/);
    assert.equal(g.issues.length, 1);
    assert.equal(g.issues[0].title, 'CI red: pr / unit');
    assert.deepEqual(
      g.issues[0].labels.map((l) => l.name),
      ['ci-red', 'sev3'],
    );
    assert.match(g.issues[0].body, /^<!-- ci-red: web-pr-unit -->\n/);
    assert.match(g.issues[0].body, /Red runs: 1\n/);

    assert.deepEqual((await report(g)).lines, ['#1 already counts this run']);
    assert.equal(g.issues.length, 1);

    const again = await report(g, { id: 101, html_url: 'https://x/runs/101', created_at: '2026-12-18T09:30:00Z' });
    assert.match(again.lines[0], /^updated #1 web-pr-unit \(2 red runs\)/);
    assert.equal(g.issues.length, 1);
    assert.match(g.issues[0].body, /Red runs: 2\n/);
    assert.match(g.issues[0].body, /Red since: 2026-12-18T09:00:00Z/);

    g.setJobs([job('unit', 'success')]);
    const green = await report(g, { id: 102, conclusion: 'success', html_url: 'https://x/runs/102' });
    assert.deepEqual(green.lines, ['closed #1 (green)']);
    assert.equal(g.issues[0].state, 'closed');
    assert.equal(g.issues[0].state_reason, 'completed');
  });
  it('a red run after a close inside 7 days reopens the issue and drops fix-queued', async () => {
    const g = github();
    await report(g);
    g.issues[0].labels.push({ name: 'fix-queued' });
    g.issues[0].state = 'closed';
    g.issues[0].closed_at = '2026-12-17T10:00:00Z';
    const r = await report(g, { id: 103, html_url: 'https://x/runs/103' });
    assert.match(r.lines[0], /^reopened #1 web-pr-unit \(2 red runs\)/);
    assert.equal(g.issues.length, 1);
    assert.equal(g.issues[0].state, 'open');
    assert.ok(!g.issues[0].labels.some((l) => l.name === 'fix-queued'));
  });
  it('an update keeps the status line a thread wrote and moves the severity label', async () => {
    const g = github();
    await report(g);
    g.issues[0].body = g.issues[0].body.replace(/Status: .*/, 'Status: thread cmsg_1 is fixing it');
    // The next red run is also over 48 hours since the first one, so sev2 replaces sev3.
    const r = await report(g, { id: 104, html_url: 'https://x/runs/104' }, new Date('2026-12-21T10:00:00Z'));
    assert.match(r.lines[0], /^updated #1/);
    assert.match(g.issues[0].body, /Status: thread cmsg_1 is fixing it/);
    assert.deepEqual(
      g.issues[0].labels.map((l) => l.name),
      ['ci-red', 'sev2'],
    );
  });
  it('reports only main: a red or green push on another branch files and closes nothing', async () => {
    const g = github();
    assert.deepEqual((await report(g, { head_branch: 'feature/x' })).lines, ['skip: not-main']);
    assert.equal(g.issues.length, 0);
    await report(g);
    g.setJobs([job('unit', 'success')]);
    const r = await report(g, { head_branch: 'feature/x', conclusion: 'success', id: 400 });
    assert.deepEqual(r.lines, ['skip: not-main']);
    assert.equal(g.issues[0].state, 'open');
  });
  it('finds an open issue however old it is, and one issue only', async () => {
    const g = github();
    await report(g);
    g.issues[0].updated_at = '2026-11-01T00:00:00Z';
    const r = await report(g, { id: 401, html_url: 'https://x/runs/401' });
    assert.match(r.lines[0], /^updated #1 /);
    assert.equal(g.issues.length, 1);
  });
  it('keeps the signature on file and update, and the second time asks for a resilience PR', async () => {
    const g = github();
    g.setJobs([job('unit', 'failure', 'Set up job')]);
    await report(g);
    assert.match(g.issues[0].body, /<!-- signature: Set up job:failure -->/);
    await report(g, { id: 402, html_url: 'https://x/runs/402' });
    assert.match(g.issues[0].body, /<!-- signature: Set up job:failure -->/);
    assert.match(g.issues[0].body, /Resilience: same transient signature twice/);
  });
  it('a real failing step twice never asks for a retry PR', async () => {
    const g = github();
    await report(g);
    await report(g, { id: 405, html_url: 'https://x/runs/405' });
    assert.match(g.issues[0].body, /Red runs: 2\n/);
    assert.doesNotMatch(g.issues[0].body, /Resilience:/);
  });
  it('two runs red at once leave one open issue: the later one closes as a duplicate', async () => {
    const g = github();
    g.beforePost(() => {
      g.beforePost(undefined);
      g.issues.push({
        number: 1,
        state: 'open',
        created_at: NOW.toISOString(),
        labels: [{ name: 'ci-red' }],
        body: '<!-- ci-red: web-pr-unit -->\nRed since: x',
      });
    });
    const r = await report(g);
    assert.deepEqual(r.lines, ['closed #2 web-pr-unit as a duplicate of #1']);
    assert.deepEqual(
      g.issues.map((i) => i.state),
      ['open', 'closed'],
    );
    assert.equal(g.issues[1].state_reason, 'not_planned');
  });
  it('a reopen keeps the status line a thread wrote', async () => {
    const g = github();
    await report(g);
    g.issues[0].body = g.issues[0].body.replace(/Status: .*/, 'Status: waiting on a vendor');
    g.issues[0].state = 'closed';
    g.issues[0].closed_at = '2026-12-17T10:00:00Z';
    await report(g, { id: 403, html_url: 'https://x/runs/403' });
    assert.match(g.issues[0].body, /Status: waiting on a vendor/);
  });
  it('a schedule run files nightly and closes after three green runs', async () => {
    const g = github();
    await report(g, { event: 'schedule' });
    assert.deepEqual(
      g.issues[0].labels.map((l) => l.name),
      ['nightly', 'sev3'],
    );
    g.setJobs([job('unit', 'success')]);
    const lines = [];
    for (const n of [1, 2, 3])
      lines.push(
        ...(
          await report(g, {
            event: 'schedule',
            conclusion: 'success',
            id: 200 + n,
            html_url: `https://x/runs/${200 + n}`,
          })
        ).lines,
      );
    assert.deepEqual(lines, ['#1 green run 1', '#1 green run 2', 'closed #1 after 3 green runs']);
    assert.equal(g.issues[0].state, 'closed');
  });
  it('a closed or merged dependabot PR closes its issue as not planned', async () => {
    const g = github();
    const bot = { event: 'pull_request', head_branch: 'dependabot/npm/x', pull_requests: [{ number: 9 }] };
    await report(g, bot);
    assert.equal(g.issues[0].body.split('\n')[0], '<!-- ci-red: web-pr-unit-pr9 -->');
    const origGet = g.gh;
    const r = await reportFailure({
      gh: (p, o) => (p.includes('/pulls/9') ? { state: 'closed' } : origGet(p, o)),
      repo: REPO,
      event: { workflow_run: run({ id: 300, path: '.github/workflows/other.yml', conclusion: 'success' }) },
      config: { mode: 'file', exclude: [] },
      now: NOW,
    });
    assert.deepEqual(r.lines, ['closed #1 (pr9-closed)']);
    assert.equal(g.issues[0].state_reason, 'not_planned');
  });
  // update-branch by a person makes that person the actor of every later run of the bot's PR.
  it('reports a run of a dependabot PR by its author, whoever the actor is, with or without pull_requests', async () => {
    for (const pull_requests of [[{ number: 9 }], []]) {
      const g = github();
      const pull = { number: 9, state: 'open', user: { login: DEPENDABOT } };
      const gh = (p, o) => (p.includes('/pulls?head=o:dependabot%2Fnpm%2Fx&') ? [pull] : g.gh(p, o));
      await report({ ...g, gh }, { event: 'pull_request', head_branch: 'dependabot/npm/x', pull_requests });
      assert.equal(g.issues[0].body.split('\n')[0], '<!-- ci-red: web-pr-unit-pr9 -->');
    }
  });
  it('files nothing for a red run of a closed dependabot PR', async () => {
    const g = github();
    const pull = { number: 9, state: 'closed', user: { login: DEPENDABOT } };
    const gh = (p, o) => (p.includes('/pulls?head=') ? [pull] : g.gh(p, o));
    const r = await report({ ...g, gh }, { event: 'pull_request', head_branch: 'dependabot/npm/x', pull_requests: [] });
    assert.deepEqual(r.lines, ['skip: pr-closed']);
    assert.equal(g.issues.length, 0);
  });
  it('skips a dependabot-named branch whose PR a person opened', async () => {
    const g = github();
    const gh = (p, o) => (p.endsWith('/pulls/9') ? { number: 9, user: { login: 'a-person' } } : g.gh(p, o));
    const bot = { event: 'pull_request', head_branch: 'dependabot/npm/x', actor: { login: DEPENDABOT } };
    const r = await report({ ...g, gh }, { ...bot, pull_requests: [{ number: 9 }] });
    assert.deepEqual(r.lines, ['skip: pull-request']);
    assert.equal(g.issues.length, 0);
  });
  it('over five fingerprints in an hour files one mass failure, not one issue each', async () => {
    const g = github();
    g.setJobs(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => job(n)));
    const r = await report(g);
    assert.equal(g.issues.length, 1);
    assert.equal(g.issues[0].title, 'CI red: mass failure');
    assert.match(r.lines[0], /^filed mass failure #1/);
    assert.match(g.issues[0].body, /- web-pr-f/);
  });
  it('files one parent per head sha when two workflows fail on a push', async () => {
    const lines = await applyOps({
      gh: async (path, { method } = {}) => (method === 'POST' ? { number: 4 } : {}),
      repo: REPO,
      ops: [{ op: 'parent', fp: 'sha-abcdef1', sha: 'abcdef1234567', workflows: ['pr', 'release'], sev: 'sev1' }],
      now: NOW,
    });
    assert.deepEqual(lines, ['filed parent #4 sha-abcdef1 sev1']);
  });
  it('makes no rerun: the caller holds no actions: write', async () => {
    const calls = [];
    const lines = await applyOps({
      gh: async (path, o = {}) => calls.push(`${o.method ?? 'GET'} ${path}`),
      repo: REPO,
      ops: [{ op: 'rerun', run: 100, signature: 'Set up job:failure' }],
      now: NOW,
    });
    assert.match(lines[0], /not made/);
    assert.deepEqual(calls, []);
  });
});

describe('Dependabot update runs: one workflow and job name for every ecosystem', () => {
  const dep = (title, extra = {}) =>
    run({ path: 'dynamic/dependabot/dependabot-updates', event: 'dynamic', display_title: title, ...extra });
  const NPM = 'npm_and_yarn in /. - Update #1';
  const fpOf = (title) => ops({ run: dep(title), jobs: [job('Dependabot')] })[0].fp;
  const green = (title, ...fps) =>
    ops({
      run: dep(title, { conclusion: 'success' }),
      jobs: [job('Dependabot', 'success')],
      issues: fps.map((fp, i) => issue(fp, { number: i + 1 })),
    })
      .filter((o) => o.op === 'close')
      .map((o) => o.issue);

  it('tells ecosystem and directory apart, whatever the update id', () => {
    assert.equal(fpOf(NPM), 'web-dependabot-npm-and-yarn');
    assert.equal(fpOf('npm_and_yarn in / - Update #2'), 'web-dependabot-npm-and-yarn');
    assert.equal(fpOf('github_actions in /., /.github/actions/* - Update #3'), 'web-dependabot-github-actions');
    assert.equal(fpOf('docker in /ci/deploy-runner - Update #4'), 'web-dependabot-docker-ci-deploy-runner');
    assert.match(
      fpOf('npm_and_yarn in / for @types/node - Update #5'),
      /^web-dependabot-npm-and-yarn-for-[0-9a-f]{8}$/,
    );
  });
  it('names the ecosystem and directory on the issue', () => {
    const [filed] = ops({ run: dep(NPM), jobs: [job('Dependabot')] });
    assert.equal(filed.job, 'npm_and_yarn in /');
  });
  it('a green run of another ecosystem leaves the issue open', () => {
    assert.deepEqual(green('github_actions in / for a/b - Update #9', fpOf(NPM)), []);
    assert.deepEqual(green('npm_and_yarn in / - Update #9', fpOf(NPM)), [1]);
  });
  it('a run for named dependencies closes only its own issue', () => {
    const eslint = 'npm_and_yarn in / for eslint - Update #6';
    const types = 'npm_and_yarn in / for @types/node - Update #7';
    assert.deepEqual(green(eslint, fpOf(NPM), fpOf(types), fpOf(eslint)), [3]);
  });
  it('a full run of the ecosystem also closes the issues of its named dependencies', () => {
    const eslint = 'npm_and_yarn in / for eslint - Update #6';
    assert.deepEqual(green(NPM, fpOf(eslint), fpOf('docker in /. - Update #8'), fpOf(NPM)).sort(), [1, 3]);
  });
  it('a security update closes only on its own green run: no full run or PR refresh attempts it', () => {
    const security = 'npm_and_yarn in /. for vite - Update #1797153827';
    const [filed] = ops({ run: dep(security), jobs: [job('Dependabot')] });
    assert.equal(filed.job, 'npm_and_yarn in /, security');
    assert.deepEqual(green('npm_and_yarn in /. - Update #9', filed.fp), []);
    assert.deepEqual(green('npm_and_yarn in / for vite - Update #9', filed.fp), []);
    assert.deepEqual(green('npm_and_yarn in /. for vite - Update #9', filed.fp), [1]);
  });
  it('counts "two red in a row" per ecosystem', async () => {
    const prior = [
      { id: 99, conclusion: 'failure', display_title: 'docker in /. - Update #8' },
      { id: 98, conclusion: 'success', display_title: 'npm_and_yarn in /. - Update #0' },
    ];
    const gh = async (path) => {
      if (path.includes('/issues?')) return [];
      if (path.includes('/jobs?')) return { jobs: [job('Dependabot')] };
      return { workflow_runs: prior };
    };
    const r = await reportFailure({
      gh,
      repo: REPO,
      event: { workflow_run: dep(NPM) },
      config: { mode: 'report', exclude: [] },
      now: NOW,
    });
    assert.equal(r.ops[0].sev, 'sev3');
  });
});
