// `aurum-gates report-failure` (PLAN-self-healing-ci, steps A and B2): turns one finished workflow run into the issue
// actions the plan describes. In mode `report` it only returns them, so the caller logs "would file …" and nothing is
// written; in mode `file` it applies them (`applyOps`). Reads run metadata only: never a commit message, PR title, branch name or log text
// (workspace non-negotiable 2). Counts, IDs, job and step names and run links. The one title read is GitHub's own of a
// Dependabot update run (ecosystem, directory, package names).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GATES_FILE, readJson } from './gate.mjs';
import { TAIL_END, TAIL_NEVER, TAIL_NEVER_YAML, head, tailOf } from './tail.mjs';

export const GATE = 'ci-red';
export const CI_MODES = ['off', 'report', 'file'];
export const LABEL = 'ci-red';
export const NIGHTLY = 'nightly';
export const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
export const REPORTER_NAME = 'CI · Report failure'; // the caller and the reusable workflow both start with it
export const DEPENDABOT = 'dependabot[bot]';
export const ESCALATE_AFTER_MS = 48 * 36e5;
export const REOPEN_WINDOW_MS = 7 * 864e5;
export const MASS_AFTER = 5; // more than this many new fingerprints in one hour is one mass failure
export const CAP_PER_HOUR = 10;
const HOUR = 36e5;
// Release, deploy and ops runs are never rerun: a half-applied deploy is not idempotent.
// aurum-infra's one-purpose release files start with their environment (ADR-0040 amendment 2).
const ENV_RELEASE = 'prod-(release|rollback|infra|hold)|test-(release|rollback|gate-drill)|dev-rollback';
export const NO_RERUN = new RegExp(`^(release|deploy|spasync|ops-|promote|rollback|failover|keymaint|${ENV_RELEASE})`);
const DEPLOY = new RegExp(`^(release|deploy|spasync|ops-|${ENV_RELEASE})`);
const SECURITY = /^(scan|osv|sast)/;
/** Runner-infrastructure steps whose failure is transient: `<step name>:<conclusion>` (never message text). */
export const TRANSIENT = new Set(['Set up job:failure', 'Initialize containers:failure']);
const TRANSIENT_FILE = 'quality/transient.json';
const SIGNATURE = new RegExp(`^[^:\\n]{1,80}:(${[...FAILED].join('|')})$`);
export const RERUN_PER_DAY = 2; // reruns of one workflow within 24 hours, then the issue stands
export const RERUN_BACKOFF_MS = [60_000, 300_000]; // wait before the first and the second rerun of a day

const marker = (fp) => `<!-- ci-red: ${fp} -->`;
const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
export const base = (path = '') =>
  path
    .split('/')
    .pop()
    .replace(/\.ya?ml$/, '');
/** A matrix leg is part of the job name in parentheses: `unit (shard 2)` and `unit (shard 3)` are one job. */
export const jobKey = (name) => String(name).replace(/\s*\([^)]*\)\s*$/, '');

/** `<repo>-<workflow>-<job>`, `-pr<n>` for a dependabot PR; at most 64 characters, long names end in a short hash. */
export function fingerprint({ repo, workflow, job, pr }) {
  const full = [repo.split('/').pop(), workflow, jobKey(job)].map(slug).join('-') + (pr ? `-pr${pr}` : '');
  if (full.length <= 64) return full;
  return `${full.slice(0, 53)}-${createHash('sha256').update(full).digest('hex').slice(0, 10)}`;
}

// Every ecosystem of Dependabot's update runs has the same workflow and job name; only the run's title tells them apart.
// "in /. for X" is a security update; "in / for X" refreshes an open PR.
const UPDATE_TITLE = /^(\S+) in (.+?)(?: for (.+))? - Update #\d+$/;
function dependabotUnit(run) {
  if (run.path !== 'dynamic/dependabot/dependabot-updates') return undefined;
  const [, eco, dirs, deps] = UPDATE_TITLE.exec(run.display_title ?? '') ?? [];
  if (!eco) return undefined;
  const dir = dirs.split(', ')[0].replace(/^\/\.$/, '/');
  const security = Boolean(deps) && dirs.split(', ')[0] === '/.';
  return {
    name: `${eco} in ${dir}${security ? ', security' : ''}`,
    key: `${eco} ${dir}${security ? ' security' : ''}`,
    deps,
  };
}

/** The fingerprint of one job of one run. */
export function fingerprintOf({ repo, run, job, pr }) {
  const unit = dependabotUnit(run);
  if (!unit) return fingerprint({ repo, workflow: base(run.path), job, pr });
  const deps = unit.deps ? ` for ${createHash('sha256').update(unit.deps).digest('hex').slice(0, 8)}` : '';
  return fingerprint({ repo, workflow: 'dependabot', job: `${unit.key}${deps}` });
}

/**
 * The transient signatures: the built-in runner-infrastructure two plus the rows of `quality/transient.json`
 * (`{"rows":[{"signature":"<step>:<conclusion>","reason":"..."}]}`). A row with no reason is refused.
 */
export function readTransient(root) {
  const out = new Set(TRANSIENT);
  if (!existsSync(join(root, TRANSIENT_FILE))) return out;
  const rows = readJson(root, TRANSIENT_FILE)?.rows;
  if (!Array.isArray(rows)) throw new Error(`${TRANSIENT_FILE} must hold {"rows": [...]}`);
  for (const r of rows) {
    if (typeof r?.signature !== 'string' || !SIGNATURE.test(r.signature))
      throw new Error(`${TRANSIENT_FILE}: signature must be "<step name>:<conclusion>"`);
    if (typeof r.reason !== 'string' || !r.reason.trim())
      throw new Error(`${TRANSIENT_FILE}: ${r.signature} needs a reason`);
    out.add(r.signature);
  }
  return out;
}

/** The mode and exclude list from `quality/gates.json`. A repo with no `ci-red` entry is in report. */
export function readConfig(root) {
  if (!existsSync(join(root, GATES_FILE)))
    return { mode: 'report', exclude: [], rerun: false, tailOn: [], failOnly: {} };
  const gates = readJson(root, GATES_FILE);
  const entry = gates?.[GATE];
  if (entry === undefined) return { mode: 'report', exclude: [], rerun: false, tailOn: [], failOnly: {} };
  if (!CI_MODES.includes(entry.mode)) throw new Error(`gate "${GATE}" mode must be one of ${CI_MODES.join(', ')}`);
  const exclude = entry.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.some((n) => typeof n !== 'string'))
    throw new Error(`gate "${GATE}" exclude must be a list of workflow file names`);
  if (entry.rerun !== undefined && typeof entry.rerun !== 'boolean')
    throw new Error(`gate "${GATE}" rerun must be true or false`);
  const tailOn = entry.tailOn ?? [];
  if (!Array.isArray(tailOn) || tailOn.some((n) => typeof n !== 'string'))
    throw new Error(`gate "${GATE}" tailOn must be a list of workflow file names`);
  const never = tailOn.find((n) => TAIL_NEVER.test(n));
  if (never) throw new Error(`gate "${GATE}" tailOn cannot name ${never}: it touches a deployed environment`);
  for (const name of tailOn) {
    const file = join(root, '.github/workflows', `${name}.yml`);
    // Fail closed: a name with no readable workflow file, or one with an OIDC token or an environment, is refused.
    if (!/^[a-z0-9._-]+$/i.test(name) || !existsSync(file))
      throw new Error(`gate "${GATE}" tailOn cannot name ${name}: no such workflow file`);
    if (TAIL_NEVER_YAML.test(readFileSync(file, 'utf8')))
      throw new Error(`gate "${GATE}" tailOn cannot name ${name}: it has id-token or an environment`);
  }
  const failOnly = entry.failOnly ?? {};
  const rows = typeof failOnly === 'object' && !Array.isArray(failOnly) ? Object.entries(failOnly) : undefined;
  if (!rows?.every(([k, v]) => /^[^/]+\/./.test(k) && typeof v === 'string' && v))
    throw new Error(`gate "${GATE}" failOnly must map "<workflow>/<job>" to the job that must succeed`);
  return { mode: entry.mode, exclude, rerun: entry.rerun === true, tailOn, failOnly };
}

// `name` of a run is its run-name (it carries the sha), so a workflow is told by its file: `nightly.yml` is `nightly`.
const isReporter = (path, name) => base(path).startsWith('report-failure') || name.startsWith(REPORTER_NAME);
const isPr = (run) => run.event === 'pull_request' || run.event === 'pull_request_target';

/** Whether a finished run is reported, and why not. `green` is a success, which only closes issues. */
export function triage(run, exclude = []) {
  if (isReporter(run.path, run.name)) return { skip: 'loop' };
  if (exclude.includes(base(run.path))) return { skip: 'exclude-list' };
  const pr = isPr(run);
  const bot = run.pr_author === DEPENDABOT;
  if (pr && !bot) return { skip: 'pull-request' };
  // Only main is reported: a failed or green run of a feature branch says nothing about the issue of main.
  if (!pr && run.head_branch !== 'main') return { skip: 'not-main' };
  if (run.conclusion === 'success') return { green: true };
  // A red run that ends after its PR closed would file an issue nothing is left to fix.
  if (FAILED.has(run.conclusion)) return pr && run.pr_state === 'closed' ? { skip: 'pr-closed' } : { green: false };
  return { skip: `conclusion-${run.conclusion}` };
}

/** `sev1`: deploy or release red on main, or the workflow's own previous run on main was red too. */
export function severity({ run, job, prevConclusion, redSince, now }) {
  const file = base(run.path);
  const onMain = run.head_branch === 'main';
  if (onMain && (DEPLOY.test(file) || FAILED.has(prevConclusion))) return 'sev1';
  if (SECURITY.test(file) || SECURITY.test(slug(job)) || (redSince && now - new Date(redSince) > ESCALATE_AFTER_MS))
    return 'sev2';
  return 'sev3';
}

const rank = { sev1: 1, sev2: 2, sev3: 3 };
/** A sha-parent issue takes the highest severity of its members. */
export const highest = (sevs) => sevs.reduce((a, b) => (rank[b] < rank[a] ? b : a));

const field = (text, name) => new RegExp(`^${name}: (.+)$`, 'm').exec(head(text))?.[1];
// A mass failure lists one `- <fingerprint> <updated_at of its latest red run>` line per failure it stands for.
const massLines = (body = '') => [...body.matchAll(/^- (\S+)(?: (\S+))?$/gm)].map(([, fp, at]) => ({ fp, at }));
const openMasses = (issues) =>
  issues.filter((i) => i.state === 'open' && !i.pull_request && (i.body ?? '').startsWith(marker('mass')));
const workflowPrefix = (repo, path) => `${slug(repo.split('/').pop())}-${slug(base(path))}-`;
const labelsOf = (i) => (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));

export function bodyOf({
  fp,
  since,
  last,
  runs,
  run,
  sha,
  job,
  steps,
  annotations,
  status,
  signature,
  counted,
  extra = [],
  tail,
}) {
  const lines = [
    marker(fp),
    `Red since: ${since}`,
    `Last red: ${last}`,
    `Red runs: ${runs}`,
    `Last run: ${run}`,
    `Head sha: ${sha}`,
    `Failed job: ${job}`,
    `Failed steps: ${steps.join(', ') || 'none'}`,
    `Annotations: ${annotations}`,
    ...(signature ? [`<!-- signature: ${signature} -->`] : []),
    ...extra,
    ...(counted ? [`Counted to: ${counted}`] : []),
    `Status: ${status}`,
  ];
  // The tail comes after a terminator every parser stops at (head in tail.mjs).
  if (tail) lines.push(TAIL_END, 'Tail:', tail);
  return lines.join('\n');
}

const failedSteps = (job) => (job.steps ?? []).filter((s) => FAILED.has(s.conclusion)).map((s) => s.name);

/**
 * What one run asks for, as a list of `{ op, ... }`. Pure: everything GitHub knows comes in as arguments.
 *   run      the `workflow_run` of the event
 *   jobs     the jobs of this run attempt (`[]` for a startup failure)
 *   prior    the jobs of the previous attempt, for a run that passed on a rerun
 *   history  { prev } conclusion of the workflow's previous run on main
 *   issues   issues of the labels `ci-red` and `nightly` changed in the last 7 days, open and closed
 *   shaRuns  names of the workflows failing on this head sha
 *   prStates `{ <number>: 'open' | 'closed' }` for the open dependabot issues
 */
export function plan({
  repo,
  run,
  jobs,
  prior = [],
  history = {},
  issues = [],
  shaRuns = [],
  prStates = {},
  exclude = [],
  transient = TRANSIENT,
  tailOn = [],
  failOnly = {},
  now,
}) {
  const verdict = triage(run, exclude);
  const ops = [];
  const pr = isPr(run) ? run.pull_requests?.[0]?.number : undefined;
  const label = run.event === 'schedule' ? NIGHTLY : LABEL;
  const open = (fp) => issues.find((i) => i.state === 'open' && !i.pull_request && (i.body ?? '').includes(marker(fp)));
  const closed = (fp) =>
    issues.find(
      (i) =>
        i.state === 'closed' &&
        !i.pull_request &&
        (i.body ?? '').includes(marker(fp)) &&
        now - new Date(i.closed_at) <= REOPEN_WINDOW_MS,
    );
  const unit = dependabotUnit(run);
  const fpOf = (job) => fingerprintOf({ repo, run, job, pr });
  // A sweep repeats its window after a failure: an issue that already holds a run as late as this one is left alone.
  const counted = (i) => Boolean(run.updated_at) && field(i?.body ?? '', 'Counted to') >= run.updated_at;

  // A dependabot issue closes when its PR is closed or merged, whatever this run was.
  for (const [n, state] of Object.entries(prStates)) {
    const found = issues.find(
      (i) => i.state === 'open' && (i.body ?? '').match(new RegExp(`^<!-- ci-red: \\S+-pr${n} -->`)),
    );
    if (found && state !== 'open') ops.push({ op: 'close', issue: found.number, why: `pr${n}-${state}` });
  }
  const masses = openMasses(issues);
  for (const m of masses) {
    const gone = massLines(m.body).filter(({ fp }) => {
      const state = prStates[/-pr(\d+)$/.exec(fp)?.[1]];
      return state && state !== 'open';
    });
    if (gone.length) ops.push({ op: 'clear', issue: m.number, fps: gone.map((l) => l.fp) });
  }
  // A head-sha parent has no job of its own: it closes when none of its workflows holds an open issue or mass line.
  for (const i of issues) {
    if (i.state !== 'open' || i.pull_request || !(i.body ?? '').startsWith('<!-- ci-red: sha-')) continue;
    const names = [...i.body.matchAll(/^- (.+)$/gm)].map(([, n]) => n);
    if (!verdict.skip && !verdict.green && names.includes(base(run.path))) continue;
    const held = names.some(
      (n) =>
        issues.some((c) => c.state === 'open' && (c.title ?? '').startsWith(`CI red: ${n} / `)) ||
        masses.some((m) => massLines(m.body).some(({ fp }) => fp.startsWith(workflowPrefix(repo, n)))),
    );
    if (!held) ops.push({ op: 'close', issue: i.number, why: 'green' });
  }
  if (verdict.skip) return [...ops, { op: 'skip', why: verdict.skip }];

  if (verdict.green) {
    const flaky = run.run_attempt > 1;
    const flakyFps = new Set(prior.filter((j) => FAILED.has(j.conclusion)).map((j) => fpOf(j.name)));
    // A skipped job (a path decision) is not green. A job listed in `failOnly` exists only to fail the run and can never
    // succeed: its skip is green once the job that decides it has succeeded.
    const passed = jobs.filter((j) => j.conclusion === 'success');
    const cleared = (j) => {
      const decider = failOnly[`${base(run.path)}/${jobKey(j.name)}`];
      return j.conclusion === 'skipped' && passed.some((p) => jobKey(p.name) === decider);
    };
    const done = new Set();
    // An issue named after the workflow (a red run that showed no failed job) has no job to pass: any green run of the
    // workflow clears it. A Dependabot unit's fingerprint already is the same for every job name.
    const whole = unit ? [] : [{ name: 'workflow' }];
    for (const job of [...passed, ...jobs.filter(cleared), ...whole]) {
      const fp = fpOf(job.name);
      if (done.has(fp)) continue; // matrix legs of one job count once
      done.add(fp);
      const found = open(fp);
      if (!found || counted(found)) continue;
      if (flaky && flakyFps.has(fp)) ops.push({ op: 'flaky', issue: found.number, fp });
      ops.push(
        run.event === 'schedule'
          ? { op: 'green', issue: found.number, fp, run: run.html_url, counted: run.updated_at }
          : { op: 'close', issue: found.number, why: 'green' },
      );
    }
    for (const m of masses) {
      const gone = massLines(m.body).filter(
        ({ fp, at }) =>
          // Only a run that ended after the red one clears it: a sweep reads its window again.
          run.updated_at > (at ?? field(m.body, 'Opened')) &&
          (done.has(fp) || (unit && !unit.deps && [...done].some((d) => fp.startsWith(`${d}-for-`)))),
      );
      if (gone.length) ops.push({ op: 'clear', issue: m.number, fps: gone.map((l) => l.fp) });
    }
    // A full update run covers the dependencies of the PR refreshes, which may never run again. It attempts no security update.
    if (unit && !unit.deps)
      for (const fp of done)
        for (const i of issues)
          if (i.state === 'open' && !counted(i) && (i.body ?? '').startsWith(`<!-- ci-red: ${fp}-for-`))
            ops.push({ op: 'close', issue: i.number, why: 'green' });
    return ops.length ? ops : [{ op: 'skip', why: 'green-no-issue' }];
  }

  const failed = jobs.filter((j) => FAILED.has(j.conclusion));
  // A workflow file that never ran a job has no job to name: the workflow is the unit.
  const units = failed.length ? failed : [{ name: 'workflow', steps: [], annotations: 0 }];
  const seen = new Set();
  const adds = [];
  for (const job of units) {
    const fp = fpOf(job.name);
    if (seen.has(fp)) continue; // matrix legs of one job count once
    seen.add(fp);
    const steps = failedSteps(job);
    const found = open(fp);
    const sha = run.head_sha;
    const signature = steps.length ? `${steps[0]}:${job.conclusion}` : undefined;
    const common = {
      fp,
      signature,
      workflow: base(run.path),
      label,
      job: unit?.name ?? jobKey(job.name),
      steps,
      annotations: job.annotations ?? 0,
      run: run.html_url,
      sha,
      counted: run.updated_at,
      tailJob: tailOn.includes(base(run.path)) && job.id ? job.id : undefined,
    };
    const redSince = found ? (field(found.body, 'Red since') ?? run.created_at) : run.created_at;
    const sev =
      run.event === 'schedule'
        ? severity({ run, job: job.name, redSince, now })
        : severity({ run, job: job.name, prevConclusion: history.prev, redSince, now });
    // A replaced attempt is over: GitHub refuses a rerun of a run that is green or running again.
    const rerun =
      !run.superseded &&
      run.run_attempt === 1 &&
      !NO_RERUN.test(base(run.path)) &&
      signature &&
      transient.has(signature);
    const late = found ?? closed(fp);
    if (counted(late)) {
      ops.push({ op: 'noop', issue: late.number, fp, why: 'run-counted' });
      continue;
    }
    if (found) {
      if (field(found.body, 'Last run') === run.html_url) {
        ops.push({ op: 'noop', issue: found.number, fp, why: 'run-counted' });
        continue;
      }
      // Only a runner-infrastructure signature asks for a resilience PR: a real failing step is fixed, never retried.
      const again =
        signature && transient.has(signature) && head(found.body).includes(`<!-- signature: ${signature} -->`);
      ops.push({
        op: 'update',
        issue: found.number,
        ...common,
        sev,
        has: labelsOf(found),
        status: field(found.body, 'Status'),
        runs: Number(field(found.body, 'Red runs') ?? 0) + 1,
        since: redSince,
        ...(again ? { resilience: signature } : {}),
      });
    } else if (closed(fp)) {
      const prev = closed(fp);
      ops.push({
        op: 'reopen',
        issue: prev.number,
        ...common,
        sev,
        has: labelsOf(prev),
        status: field(prev.body, 'Status'),
        runs: Number(field(prev.body, 'Red runs') ?? 0) + 1,
        since: field(prev.body, 'Red since') ?? run.created_at,
        dropLabel: 'fix-queued',
      });
    } else {
      adds.push({ op: 'file', ...common, sev, runs: 1, since: run.created_at });
    }
    if (rerun) ops.push({ op: 'rerun', run: run.id, signature, workflowId: run.workflow_id, branch: run.head_branch });
  }

  // Mass failure: past five new fingerprints within the hour, one issue lists them (a registry or GitHub outage).
  const recent = issues.filter((i) => !i.pull_request && now - new Date(i.created_at) <= HOUR);
  const massOpen = masses[0];
  if (massOpen || recent.length + adds.length > MASS_AFTER) {
    const at = run.updated_at;
    if (adds.length) ops.push({ op: 'mass', issue: massOpen?.number, fps: adds.map((a) => a.fp), ...(at && { at }) });
    return ops;
  }
  const room = Math.max(0, CAP_PER_HOUR - recent.length);
  ops.push(...adds.slice(0, room), ...adds.slice(room).map((a) => ({ op: 'capped', fp: a.fp })));

  // One parent per head sha when several workflows fail on it (pushes only: a schedule's sha is just main's head).
  const names = [...new Set([...shaRuns, base(run.path)])].filter(
    (n) => !n.startsWith('report-failure') && !exclude.includes(n),
  );
  if (run.event === 'push' && names.length > 1)
    ops.push({
      op: 'parent',
      fp: `sha-${run.head_sha.slice(0, 7)}`,
      sha: run.head_sha,
      workflows: names.sort(),
      sev: highest(
        ops
          .filter((o) => o.sev)
          .map((o) => o.sev)
          .concat('sev3'),
      ),
    });
  return ops;
}

export const describe = (o) => {
  const sev = o.sev ? ` ${o.sev}` : '';
  switch (o.op) {
    case 'file':
      return `would file ${o.fp}${sev} [${o.label}] ${o.job}`;
    case 'update':
      return `would update #${o.issue} ${o.fp}${sev} (${o.runs} red runs)${o.resilience ? ', asks for a resilience PR' : ''}`;
    case 'reopen':
      return `would reopen #${o.issue} ${o.fp}${sev} (${o.runs} red runs), drop ${o.dropLabel}`;
    case 'close':
      return `would close #${o.issue} (${o.why})`;
    case 'green':
      return `would count a green night on #${o.issue} ${o.fp}`;
    case 'flaky':
      return `would label #${o.issue} flaky`;
    case 'rerun':
      return `would rerun failed jobs of run ${o.run} once (${o.signature})`;
    case 'mass':
      return `would ${o.issue ? `add to mass failure #${o.issue}` : 'file one mass failure'}: ${o.fps.join(', ')}`;
    case 'clear':
      return `would clear ${o.fps.join(', ')} from mass failure #${o.issue}`;
    case 'parent':
      return `would file parent ${o.fp}${sev} for ${o.workflows.join(', ')}`;
    case 'capped':
      return `over ${CAP_PER_HOUR} issues this hour, would not file ${o.fp}`;
    case 'noop':
      return `#${o.issue} already counts this run`;
    default:
      return `skip: ${o.why}`;
  }
};

export const FLAKY = 'flaky';
export const STATUS_OPEN = 'red, not yet fixed';
const GREEN_TO_CLOSE = 3; // a schedule's issue closes after three green runs in a row, like `nightly-issue`
const SEVS = ['sev1', 'sev2', 'sev3'];
const titleOf = (o) => `CI red: ${o.workflow} / ${o.job}`.slice(0, 120);
const issueBody = (o, extra) =>
  bodyOf({
    tail: o.tail,
    fp: o.fp,
    since: o.since,
    last: o.last,
    runs: o.runs,
    run: o.run,
    sha: o.sha,
    job: o.job,
    steps: o.steps,
    annotations: o.annotations,
    status: o.status ?? STATUS_OPEN,
    signature: o.signature,
    counted: o.counted,
    extra,
  });

/** Moves the severity label: adds the new one and removes the other severities the issue carries. */
async function setSev(gh, repo, o) {
  const has = o.has ?? [];
  if (!has.includes(o.sev))
    await gh(`/repos/${repo}/issues/${o.issue}/labels`, { method: 'POST', body: { labels: [o.sev] } });
  for (const old of SEVS.filter((l) => l !== o.sev && has.includes(l)))
    await gh(`/repos/${repo}/issues/${o.issue}/labels/${old}`, { method: 'DELETE' });
}

/** Every open issue of a label, all pages: an issue untouched for a week is still open. */
async function listOpen(gh, repo, label) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const got = await gh(`/repos/${repo}/issues?labels=${label}&state=open&per_page=100&page=${page}`);
    all.push(...got);
    if (got.length < 100) return all;
  }
}

/**
 * Writes what `plan` asked for (mode `file`) and returns one log line per op. `issues` is what the plan read, for the
 * body of an issue it edits. The one rerun is not made here: it needs `actions: write`, which the caller does not hold.
 */
/**
 * The bounded rerun of one run, shared by the transient rerun and the label relay (DS-133 §4.4, §4.4a): at most two a
 * day per workflow on the run's own branch, counted from the run list's `run_attempt` before and after the wait, 60 s then
 * 300 s. `ghRerun` carries the credential of the POST when it differs from the one that reads.
 */
export const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function rerunBounded({ gh, ghRerun = gh, repo, o, now, sleep = defaultSleep }) {
  const today = async () => {
    const day = new Date(now - 864e5).toISOString();
    const list = await gh(
      `/repos/${repo}/actions/workflows/${o.workflowId}/runs?branch=${encodeURIComponent(o.branch ?? 'main')}&created=>=${day}&per_page=100`,
    );
    return (list.workflow_runs ?? []).filter((r) => r.run_attempt > 1).length;
  };
  const done = await today();
  if (done >= RERUN_PER_DAY) return { made: false, why: `${done} reruns of this workflow today` };
  await sleep(RERUN_BACKOFF_MS[done]);
  const after = await today();
  if (after >= RERUN_PER_DAY) return { made: false, why: `${after} reruns of this workflow today` };
  await ghRerun(`/repos/${repo}/actions/runs/${o.run}/rerun-failed-jobs`, { method: 'POST' });
  return { made: true, n: done + 1 };
}

export async function applyOps({ gh: api, repo, ops, issues = [], now, rerun = false, sleep = defaultSleep, known }) {
  // What was written here stands over a later list: GitHub lists a new or changed issue late.
  const gh = async (path, options) => {
    const got = await api(path, options);
    if (known && options?.method) {
      const labelled = /\/issues\/(\d+)\/labels/.exec(path)?.[1];
      if (got?.number) known.set(got.number, got);
      else if (Array.isArray(got) && known.has(Number(labelled))) known.get(Number(labelled)).labels = got;
    }
    return got;
  };
  const stamp = now.toISOString();
  const lines = [];
  // The tail is read only for an op that carries a tailJob (workflow named in tailOn); no log, no tail, never an error.
  const withTail = async (o) => {
    if (!o.tailJob) return o;
    try {
      return { ...o, tail: tailOf(await gh(`/repos/${repo}/actions/jobs/${o.tailJob}/logs`, { raw: true })) };
    } catch {
      return { ...o, tail: '[no tail: log unavailable]' };
    }
  };
  const bodyOfIssue = (n) => (known?.get(n) ?? issues.find((i) => i.number === n))?.body ?? '';
  for (const op of ops) {
    const o = op.tailJob ? await withTail(op) : op;
    switch (o.op) {
      case 'file': {
        const made = await gh(`/repos/${repo}/issues`, {
          method: 'POST',
          body: { title: titleOf(o), body: issueBody({ ...o, last: stamp }), labels: [o.label, o.sev] },
        });
        // Two runs red at once both saw no issue: the lowest number of the marker stays, the other closes.
        const same = (await listOpen(gh, repo, o.label)).filter((i) => (i.body ?? '').includes(marker(o.fp)));
        const keep = Math.min(...same.map((i) => i.number), made.number);
        if (keep !== made.number) {
          await gh(`/repos/${repo}/issues/${made.number}`, {
            method: 'PATCH',
            body: { state: 'closed', state_reason: 'not_planned' },
          });
          lines.push(`closed #${made.number} ${o.fp} as a duplicate of #${keep}`);
          break;
        }
        lines.push(`filed #${made.number} ${o.fp} ${o.sev}`);
        break;
      }
      case 'update': {
        const extra = o.resilience
          ? [
              `Resilience: same transient signature twice (${o.resilience}); open a PR with a bounded retry that fails loudly`,
            ]
          : [];
        await gh(`/repos/${repo}/issues/${o.issue}`, {
          method: 'PATCH',
          body: { body: issueBody({ ...o, last: stamp }, extra) },
        });
        await setSev(gh, repo, o);
        lines.push(`updated #${o.issue} ${o.fp} (${o.runs} red runs)`);
        break;
      }
      case 'reopen': {
        await gh(`/repos/${repo}/issues/${o.issue}`, {
          method: 'PATCH',
          body: { state: 'open', body: issueBody({ ...o, last: stamp }) },
        });
        await setSev(gh, repo, o);
        // The reopened issue is a new case for the intake: its old lock goes.
        if ((o.has ?? []).includes(o.dropLabel))
          await gh(`/repos/${repo}/issues/${o.issue}/labels/${o.dropLabel}`, { method: 'DELETE' });
        lines.push(`reopened #${o.issue} ${o.fp} (${o.runs} red runs)`);
        break;
      }
      case 'close':
        await gh(`/repos/${repo}/issues/${o.issue}`, {
          method: 'PATCH',
          body: { state: 'closed', state_reason: o.why === 'green' ? 'completed' : 'not_planned' },
        });
        lines.push(`closed #${o.issue} (${o.why})`);
        break;
      case 'green': {
        const text = bodyOfIssue(o.issue);
        if (field(text, 'Last green run') === o.run) {
          lines.push(`#${o.issue} already counts this green run`);
          break;
        }
        const nights = Number(field(text, 'Green nights') ?? 0) + 1;
        const rest = text.slice(head(text).length);
        const body = `${head(text)
          .replace(
            o.counted
              ? /^(Green nights|Last green run|Counted to): .*\n?/gm
              : /^(Green nights|Last green run): .*\n?/gm,
            '',
          )
          .trimEnd()}\nGreen nights: ${nights}\nLast green run: ${o.run}${o.counted ? `\nCounted to: ${o.counted}` : ''}${rest}`;
        const done = nights >= GREEN_TO_CLOSE;
        await gh(`/repos/${repo}/issues/${o.issue}`, {
          method: 'PATCH',
          body: done ? { body, state: 'closed', state_reason: 'completed' } : { body },
        });
        lines.push(done ? `closed #${o.issue} after ${nights} green runs` : `#${o.issue} green run ${nights}`);
        break;
      }
      case 'flaky':
        await gh(`/repos/${repo}/issues/${o.issue}/labels`, { method: 'POST', body: { labels: [FLAKY] } });
        lines.push(`labelled #${o.issue} ${FLAKY}`);
        break;
      case 'mass': {
        const text = o.issue ? bodyOfIssue(o.issue).trimEnd() : '';
        const line = (f) => (o.at ? `- ${f} ${o.at}` : `- ${f}`);
        const listed = o.fps.map(line).join('\n');
        if (o.issue) {
          const kept = text.split('\n').filter((l) => !o.fps.includes(massLines(l)[0]?.fp));
          // `state`: a clear earlier in this report may have closed it.
          const body = { state: 'open', body: `${kept.join('\n')}\n${listed}` };
          await gh(`/repos/${repo}/issues/${o.issue}`, { method: 'PATCH', body });
          lines.push(`added ${o.fps.length} to mass failure #${o.issue}`);
        } else {
          const made = await gh(`/repos/${repo}/issues`, {
            method: 'POST',
            body: {
              title: 'CI red: mass failure',
              body: [
                marker('mass'),
                `Opened: ${stamp}`,
                'Failing fingerprints, not filed one by one (a registry or GitHub outage?):',
                listed,
              ].join('\n'),
              labels: [LABEL, 'sev2'],
            },
          });
          lines.push(`filed mass failure #${made.number}`);
        }
        break;
      }
      case 'clear': {
        const body = bodyOfIssue(o.issue)
          .split('\n')
          .filter((l) => !o.fps.includes(massLines(l)[0]?.fp))
          .join('\n');
        const done = massLines(body).length === 0;
        await gh(`/repos/${repo}/issues/${o.issue}`, {
          method: 'PATCH',
          body: done ? { body, state: 'closed', state_reason: 'completed' } : { body },
        });
        lines.push(`cleared ${o.fps.length} from mass failure #${o.issue}${done ? ', closed it' : ''}`);
        break;
      }
      case 'parent': {
        const body = [
          marker(o.fp),
          `Head sha: ${o.sha}`,
          'Workflows red on this sha:',
          ...o.workflows.map((w) => `- ${w}`),
          `Status: ${STATUS_OPEN}`,
        ].join('\n');
        const found = issues.find(
          (i) => i.state === 'open' && !i.pull_request && (i.body ?? '').includes(marker(o.fp)),
        );
        if (found) {
          // `state`: a close earlier in this report may have closed it.
          await gh(`/repos/${repo}/issues/${found.number}`, { method: 'PATCH', body: { state: 'open', body } });
          await setSev(gh, repo, { issue: found.number, sev: o.sev, has: labelsOf(found) });
          lines.push(`updated parent #${found.number} ${o.fp}`);
        } else {
          const made = await gh(`/repos/${repo}/issues`, {
            method: 'POST',
            body: { title: `CI red: head ${o.sha.slice(0, 7)}`, body, labels: [LABEL, o.sev] },
          });
          lines.push(`filed parent #${made.number} ${o.fp} ${o.sev}`);
        }
        break;
      }
      case 'rerun': {
        if (!rerun) {
          lines.push(`rerun of run ${o.run} not made (${o.signature}): the caller holds no actions: write`);
          break;
        }
        if (!o.workflowId) {
          lines.push(`rerun of run ${o.run} not made (${o.signature}): the op has no workflowId`);
          break;
        }
        const r = await rerunBounded({ gh, repo, o, now, sleep });
        lines.push(
          r.made
            ? `reran failed jobs of run ${o.run} (${o.signature}), rerun ${r.n} of ${RERUN_PER_DAY} today`
            : `rerun of run ${o.run} not made (${o.signature}): ${r.why}`,
        );
        break;
      }
      default:
        lines.push(describe(o));
    }
  }
  return lines;
}

/**
 * The run with its PR's author (`pr_author`), state and number. The event's actor is whoever pushed last, a person after
 * update-branch, and `pull_requests` is empty once the PR is closed, so both come from the API.
 */
async function withPrAuthor(gh, repo, run) {
  if (!isPr(run) || !run.head_branch?.startsWith('dependabot/')) return run;
  const n = run.pull_requests?.[0]?.number;
  const pull = n
    ? await gh(`/repos/${repo}/pulls/${n}`)
    : (
        await gh(
          `/repos/${repo}/pulls?head=${repo.split('/')[0]}:${encodeURIComponent(run.head_branch)}&state=all&per_page=1`,
        )
      )[0];
  if (!pull) return run;
  return { ...run, pr_author: pull.user?.login, pr_state: pull.state, pull_requests: [{ number: pull.number }] };
}

/** Reads what the plan needs and returns `{ mode, lines }`. `gh(path, { method, body })` is the GitHub API. */
export async function reportFailure({ gh, repo, event, config, now = new Date(), known = new Map() }) {
  if (!event.workflow_run) throw new Error('the event is not a workflow_run');
  if (config.mode === 'off') return { lines: ['ci-red is off'] };
  const run = await withPrAuthor(gh, repo, event.workflow_run);
  const verdict = triage(run, config.exclude);
  const since = new Date(now - REOPEN_WINDOW_MS).toISOString();
  const issues = [];
  for (const l of [LABEL, NIGHTLY]) {
    issues.push(...(await listOpen(gh, repo, l)));
    issues.push(...(await gh(`/repos/${repo}/issues?labels=${l}&state=closed&since=${since}&per_page=100`)));
  }
  const current = [...issues.filter((i) => !known.has(i.number)), ...known.values()];
  const prStates = {};
  for (const i of current.filter((x) => x.state === 'open')) {
    for (const [, n] of head(i.body).matchAll(/^(?:<!-- ci-red:|-) \S+-pr(\d+)\b/gm))
      if (!(n in prStates)) prStates[n] = (await gh(`/repos/${repo}/pulls/${n}`)).state;
  }
  let jobs = [];
  let prior = [];
  let history = {};
  let shaRuns = [];
  if (!verdict.skip) {
    const list = async (path) => (await gh(path)).jobs ?? [];
    // The jobs of this attempt, never of the latest: a rerun started since the run was listed shows no failed job.
    const attempt = (n) => list(`/repos/${repo}/actions/runs/${run.id}/attempts/${n}/jobs?per_page=100`);
    jobs = run.conclusion === 'startup_failure' ? [] : await attempt(run.run_attempt);
    for (const j of jobs.filter((x) => FAILED.has(x.conclusion) && x.check_run_url)) {
      j.annotations = (await gh(j.check_run_url.replace('https://api.github.com', ''))).output?.annotations_count ?? 0;
    }
    if (verdict.green && run.run_attempt > 1) prior = await attempt(run.run_attempt - 1);
    if (!verdict.green && run.head_branch === 'main') {
      // The previous run of the same Dependabot unit sits among the runs of the other ecosystems.
      const unitOf = (r) => dependabotUnit(r) && fingerprintOf({ repo, run: r });
      const unit = unitOf(run);
      const size = unit ? 100 : 20;
      const runs =
        (
          await gh(
            `/repos/${repo}/actions/workflows/${run.workflow_id}/runs?branch=main&status=completed&per_page=${size}`,
          )
        ).workflow_runs ?? [];
      // A sweep reads a run after newer ones may have finished: "previous" is older than this run, not just latest.
      const prev = runs.find(
        (r) =>
          r.id !== run.id && !(r.created_at > run.created_at) && (!unit || unitOf({ path: run.path, ...r }) === unit),
      );
      history = { prev: prev?.conclusion };
    }
    if (!verdict.green && run.event === 'push')
      shaRuns = (
        (await gh(`/repos/${repo}/actions/runs?head_sha=${run.head_sha}&status=failure&per_page=100`)).workflow_runs ??
        []
      ).map((r) => base(r.path));
  }
  const ops = plan({
    repo,
    run,
    jobs,
    prior,
    history,
    issues: current,
    shaRuns,
    prStates,
    exclude: config.exclude,
    transient: config.transient,
    failOnly: config.failOnly,
    tailOn: config.tailOn,
    now,
  });
  if (config.mode === 'file')
    return {
      lines: await applyOps({ gh, repo, ops, issues: current, now, rerun: config.rerun, sleep: config.sleep, known }),
      ops,
    };
  return { lines: ops.map(describe), ops };
}

export const SWEEP_SETTLE_MS = 2 * 60_000; // a run that just completed may not be listed as completed yet
export const SWEEP_FIRST_MS = 6 * HOUR; // the window of the first sweep, which has no predecessor
export const SWEEP_LONGEST_RUN_MS = 3 * 864e5; // how long before the window a green run that ends in it may have started
export const SWEEP_OLDEST_RED_MS = 35 * 864e5; // GitHub ends a run, approval waits included, within this

/** Every page of a run list. */
async function pages(gh, repo, query, done = () => false) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const got = (await gh(`/repos/${repo}/actions/${query}per_page=100&page=${page}`)).workflow_runs ?? [];
    all.push(...got);
    if (got.length < 100 || done(got)) return all;
  }
}

/**
 * The runs a window may hold. Every run back to shortly before it (unfiltered: GitHub cuts a filtered list at 1000), and
 * the red ones of `main` and of Dependabot far further back, so a run held for approval or rerun weeks later is not lost.
 */
async function listRuns(gh, repo, since, until) {
  const recent = Math.max(since, until - REOPEN_WINDOW_MS) - SWEEP_LONGEST_RUN_MS;
  const all = await pages(gh, repo, 'runs?', (got) => Date.parse(got.at(-1).created_at) < recent);
  const created = new Date(since - SWEEP_OLDEST_RED_MS).toISOString();
  for (const who of ['branch=main', `actor=${encodeURIComponent(DEPENDABOT)}`])
    for (const status of FAILED)
      all.push(...(await pages(gh, repo, `runs?${who}&status=${status}&created=>=${created}&`)));
  return [...new Map(all.map((r) => [r.id, r])).values()];
}

/**
 * Reports every run that completed since the last successful sweep, oldest first. A window starts a little before the
 * previous sweep began and `Counted to` makes the overlap a no-op, so a late or failed sweep loses nothing.
 */
export async function sweepFailures({ gh, repo, runId, config, now = new Date(), sleep }) {
  if (config.mode === 'off') return { lines: ['ci-red is off'] };
  const self = await gh(`/repos/${repo}/actions/runs/${runId}`);
  const mine = `workflows/${self.workflow_id}/runs?`;
  // A successful run of this caller swept (or, before the switch, reported its own run): only `issues` runs the relay.
  const good = (await gh(`/repos/${repo}/actions/${mine}status=success&per_page=30`)).workflow_runs ?? [];
  const before = good.find((r) => r.id !== self.id && r.event !== 'issues');
  const start = Date.parse(self.run_started_at);
  const until = start; // the failed run that started this sweep is in it; the next window overlaps
  // With no good sweep yet the window is fixed to the first one ever, so failed first sweeps do not slide past anything.
  const since = before
    ? Date.parse(before.run_started_at) - SWEEP_SETTLE_MS
    : Math.min(
        start,
        ...(await pages(gh, repo, mine)).filter((r) => r.event !== 'issues').map((r) => Date.parse(r.run_started_at)),
      ) - SWEEP_FIRST_MS;
  const inWindow = (r) => Date.parse(r.updated_at) >= since && Date.parse(r.updated_at) < until;

  const found = [];
  for (const run of await listRuns(gh, repo, since, until)) {
    if (isReporter(run.path, run.name)) continue;
    if (run.status === 'completed' && inWindow(run)) found.push(run);
    // A rerun replaces the listed run: an attempt that failed inside the window is read on its own.
    for (let n = 1; n < run.run_attempt && Date.parse(run.updated_at) >= since; n += 1) {
      const attempt = await gh(`/repos/${repo}/actions/runs/${run.id}/attempts/${n}`);
      if (FAILED.has(attempt.conclusion) && inWindow(attempt)) found.push({ ...attempt, superseded: true });
    }
  }
  found.sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.run_attempt - b.run_attempt);

  // A green run only matters to an open issue of its workflow (the title names it). The newest run is always read, so
  // the issue of a closed Dependabot PR still closes.
  const open = [];
  for (const l of [LABEL, NIGHTLY]) open.push(...(await listOpen(gh, repo, l)));
  const titles = open.map((i) => i.title ?? '');
  const lines = [];
  const errors = [];
  const known = new Map(); // the issues this sweep wrote
  for (const [i, run] of found.entries()) {
    const red = FAILED.has(run.conclusion);
    const wanted =
      red ||
      i === found.length - 1 ||
      Boolean(dependabotUnit(run)) ||
      titles.some((t) => t.startsWith(`CI red: ${base(run.path)} / `)) ||
      openMasses([...open, ...known.values()]).some((m) =>
        massLines(m.body).some(({ fp }) => fp.startsWith(workflowPrefix(repo, run.path))),
      );
    if (!wanted) continue;
    try {
      const event = { workflow_run: run };
      const got = await reportFailure({ gh, repo, event, config: { ...config, sleep }, now, known });
      lines.push(...got.lines.map((l) => `run ${run.id}: ${l}`));
      // An issue filed in this sweep must be closable by a later green run of the same sweep.
      if (red) titles.push(`CI red: ${base(run.path)} / `);
    } catch (error) {
      errors.push(`run ${run.id}: ${error.message}`);
    }
  }
  const window = `${new Date(since).toISOString()} to ${new Date(until).toISOString()}`;
  return { lines: [`swept ${window}: ${found.length} completed runs`, ...lines], errors };
}
