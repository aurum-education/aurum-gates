// `aurum-gates nightly-issue` (pipeline audit F2): one open issue per nightly failure fingerprint, edited on each red run
// and never commented on (ADR-0106). It carries the first red date and the count of red runs; past 48 hours red it gets
// the `sev2` label, which the fix intake reads (pipeline F3). Counts, IDs and run links only.
export const LABEL = 'nightly';
export const ESCALATE = 'sev2';
export const ESCALATE_AFTER_MS = 48 * 36e5;
const FP = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const marker = (fp) => `<!-- nightly: ${fp} -->`;
export const STREAK_BREAK_MS = 36 * 36e5; // a nightly runs every 24 h: a gap over 36 h means a green night came between
export const bodyOf = ({ fp, since, last, runs, run, detail }) =>
  [
    marker(fp),
    `Red since: ${since}`,
    `Last red: ${last}`,
    `Red runs: ${runs}`,
    `Last run: ${run}`,
    ...(detail ? [detail] : []),
  ].join('\n');

/** Files or updates the one issue of a fingerprint. `gh(path, { method, body })` is the GitHub API; returns a line. */
export async function nightlyIssue({ gh, repo, fp, title, run, detail = '', now = new Date() }) {
  if (!FP.test(fp ?? '')) throw new Error('--fingerprint must be a short slug (a-z, 0-9, . _ -)');
  if (!title) throw new Error('--title is required');
  const stamp = now.toISOString();
  const open = await gh(`/repos/${repo}/issues?labels=${LABEL}&state=open&per_page=100`);
  const found = open.find((i) => !i.pull_request && (i.body ?? '').includes(marker(fp)));
  if (!found) {
    const made = await gh(`/repos/${repo}/issues`, {
      method: 'POST',
      body: { title, body: bodyOf({ fp, since: stamp, last: stamp, runs: 1, run, detail }), labels: [LABEL] },
    });
    return `opened #${made.number} for ${fp}`;
  }
  const text = found.body ?? '';
  const field = (name) => new RegExp(`^${name}: (\\S+)$`, 'm').exec(text)?.[1];
  if (field('Last run') === run) return `#${found.number} already counts this run`;
  const lastRed = field('Last red');
  // A gap over 36 h since the last red night means a green night came between: the streak restarts.
  const fresh = !lastRed || now - new Date(lastRed) > STREAK_BREAK_MS;
  const since = fresh ? stamp : (field('Red since') ?? stamp);
  const runs = fresh ? 1 : Number(field('Red runs') ?? 0) + 1;
  await gh(`/repos/${repo}/issues/${found.number}`, {
    method: 'PATCH',
    body: { body: bodyOf({ fp, since, last: stamp, runs, run, detail }) },
  });
  const labels = (found.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
  if (!fresh && now - new Date(since) > ESCALATE_AFTER_MS && !labels.includes(ESCALATE)) {
    await gh(`/repos/${repo}/issues/${found.number}/labels`, { method: 'POST', body: { labels: [ESCALATE] } });
    return `updated #${found.number} (${runs} red runs), escalated to ${ESCALATE}`;
  }
  return `updated #${found.number} (${runs} red runs${fresh ? ', streak restarted' : ''})`;
}

export const GREEN_TO_CLOSE = 3;

/**
 * A green night for a fingerprint (pipeline audit F3): counts it on the open issue and closes the issue at three in a row.
 * A red night rewrites the body without these lines, so it resets the count. Returns a line; no issue is no work.
 */
export async function nightlyGreen({ gh, repo, fp, run }) {
  if (!FP.test(fp ?? '')) throw new Error('--fingerprint must be a short slug (a-z, 0-9, . _ -)');
  const open = await gh(`/repos/${repo}/issues?labels=${LABEL}&state=open&per_page=100`);
  const found = open.find((i) => !i.pull_request && (i.body ?? '').includes(marker(fp)));
  if (!found) return `no open issue for ${fp}`;
  const text = found.body ?? '';
  const field = (name) => new RegExp(`^${name}: (\\S+)$`, 'm').exec(text)?.[1];
  if (field('Last green run') === run) return `#${found.number} already counts this green run`;
  const nights = Number(field('Green nights') ?? 0) + 1;
  const base = text.replace(/^(Green nights|Last green run): .*\n?/gm, '').trimEnd();
  const body = `${base}\nGreen nights: ${nights}\nLast green run: ${run}`;
  const done = nights >= GREEN_TO_CLOSE;
  await gh(`/repos/${repo}/issues/${found.number}`, {
    method: 'PATCH',
    body: done ? { body, state: 'closed', state_reason: 'completed' } : { body },
  });
  return done ? `closed #${found.number} after ${nights} green nights` : `#${found.number} green night ${nights}`;
}
