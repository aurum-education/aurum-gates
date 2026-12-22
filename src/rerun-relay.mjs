// DS-133 §4.4a: a fix thread or a person asks for a rerun of a red run by adding the label `rerun-requested` to its
// `ci-red` issue. Every refusal is a fixed phrase; the run, its workflow and its branch come from the API, never from the issue.
import { FAILED, NO_RERUN, base, fingerprint, rerunBounded } from './ci-red.mjs';
import { head } from './tail.mjs';

export const RELAY_LABEL = 'rerun-requested';
const ALLOWED = new Set(['write', 'maintain', 'admin']);
const UA = /^Rerun (?:requested|refused): .*\n?/gm;

class Refused extends Error {}
const refuse = (why) => {
  throw new Refused(why);
};

/** The label event of one issue → the lines it caused. Never throws a refusal: it is written to the issue. */
export async function relay({ gh, ghRerun, repo, event, now = new Date(), sleep, enabled }) {
  if (event.action !== 'labeled' || event.label?.name !== RELAY_LABEL) return ['not a rerun request'];
  const n = event.issue?.number;
  const sender = event.sender ?? {};
  let line;
  try {
    if (!enabled) refuse('rerun is off for this repository');
    if (!ghRerun) refuse('no rerun credential');
    if (sender.type !== 'User') refuse('the labeller is not a person');
    let permission;
    try {
      const p = await gh(`/repos/${repo}/collaborators/${encodeURIComponent(sender.login)}/permission`);
      permission = p.role_name ?? p.permission;
    } catch {
      refuse('the permission of the labeller could not be read');
    }
    if (!ALLOWED.has(permission)) refuse('the labeller needs write permission');
    const issue = await gh(`/repos/${repo}/issues/${n}`);
    const text = head(issue.body);
    const fp = /^<!-- ci-red: (\S+) -->/m.exec(text)?.[1];
    const runId = /^Last run: \S*\/actions\/runs\/(\d+)\s*$/m.exec(text)?.[1];
    if (issue.state !== 'open' || !fp || !runId) refuse('not an open ci-red issue with a run');
    const run = await gh(`/repos/${repo}/actions/runs/${runId}`);
    if (!FAILED.has(run.conclusion)) refuse('the run did not fail');
    const repoInfo = await gh(`/repos/${repo}`);
    if (run.head_branch !== repoInfo.default_branch) refuse('the run is not on the default branch');
    if (NO_RERUN.test(base(run.path))) refuse('this workflow is never rerun');
    if (run.run_attempt > 1) refuse('this run was already rerun');
    const jobs = (await gh(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100&filter=latest`)).jobs ?? [];
    const failed = jobs.filter((j) => FAILED.has(j.conclusion));
    if (!failed.some((j) => fingerprint({ repo, workflow: base(run.path), job: j.name }) === fp))
      refuse('the run does not belong to this issue');
    const r = await rerunBounded({
      gh,
      ghRerun,
      repo,
      o: { run: run.id, workflowId: run.workflow_id, branch: run.head_branch },
      now,
      sleep,
    });
    if (!r.made) refuse(r.why);
    line = `Rerun requested: ${now.toISOString()}`;
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    line = `Rerun refused: ${error.message}`;
  }
  // The label goes either way, so a second label is a second request; the line sits before the tail terminator.
  const issue = await gh(`/repos/${repo}/issues/${n}`);
  const text = String(issue.body ?? '');
  const top = head(text);
  const rest = text.slice(top.length);
  const body = `${top.replace(UA, '').trimEnd()}\n${line}${rest}`;
  await gh(`/repos/${repo}/issues/${n}`, { method: 'PATCH', body: { body } });
  await gh(`/repos/${repo}/issues/${n}/labels/${RELAY_LABEL}`, { method: 'DELETE' });
  return [`#${n}: ${line}`];
}
