// pipeline audit F2: one issue per fingerprint, edited not commented, sev2 after 48 hours.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nightlyIssue } from '../src/nightly.mjs';

const REPO = 'o/r';
function fake(issues = []) {
  const calls = [];
  const gh = async (path, { method = 'GET', body } = {}) => {
    calls.push({ method, path: path.split('?')[0], body });
    if (method === 'GET') return issues;
    if (method === 'POST' && path.endsWith('/issues')) return { number: 9 };
    return {};
  };
  return { gh, calls };
}
const day = (d) => new Date(`2026-12-${d}T09:17:00Z`);
const existing = (extra = {}) => ({
  number: 5,
  created_at: day('10').toISOString(),
  labels: [{ name: 'nightly' }],
  body: '<!-- nightly: web-unit -->\nFailing since: 2026-12-10\nRed runs: 1\nLast run: https://x/runs/1',
  ...extra,
});
const args = (gh, run, now) => ({ gh, repo: REPO, fp: 'web-unit', title: 'Nightly web unit failing', run, now });

describe('nightlyIssue', () => {
  it('opens one issue with the nightly label when none is open', async () => {
    const { gh, calls } = fake([]);
    assert.equal(await nightlyIssue(args(gh, 'https://x/runs/1', day('10'))), 'opened #9 for web-unit');
    assert.deepEqual(calls[1].body.labels, ['nightly']);
    assert.match(calls[1].body.body, /Red runs: 1/);
  });
  it('edits the open issue and never comments (one issue for ten red days)', async () => {
    const { gh, calls } = fake([existing()]);
    await nightlyIssue(args(gh, 'https://x/runs/2', day('11')));
    assert.deepEqual(
      calls.map((c) => c.method),
      ['GET', 'PATCH'],
    );
    assert.match(calls[1].body.body, /Failing since: 2026-12-10\nRed runs: 2\nLast run: https:\/\/x\/runs\/2/);
  });
  it('counts one run once', async () => {
    const { gh, calls } = fake([existing()]);
    assert.match(await nightlyIssue(args(gh, 'https://x/runs/1', day('11'))), /already counts/);
    assert.equal(calls.length, 1);
  });
  it('adds sev2 once the issue is over 48 hours old', async () => {
    const { gh, calls } = fake([existing()]);
    const line = await nightlyIssue(args(gh, 'https://x/runs/3', day('13')));
    assert.match(line, /escalated to sev2/);
    assert.deepEqual(calls.at(-1).body, { labels: ['sev2'] });
    const again = fake([existing({ labels: [{ name: 'nightly' }, { name: 'sev2' }] })]);
    await nightlyIssue(args(again.gh, 'https://x/runs/3', day('13')));
    assert.deepEqual(
      again.calls.map((c) => c.method),
      ['GET', 'PATCH'],
    );
  });
  it('does not escalate under 48 hours', async () => {
    const { gh, calls } = fake([existing()]);
    await nightlyIssue(args(gh, 'https://x/runs/2', day('11')));
    assert.equal(
      calls.some((c) => c.path.endsWith('/labels')),
      false,
    );
  });
  it('ignores an open issue of another fingerprint', async () => {
    const { gh } = fake([existing({ body: '<!-- nightly: other -->' })]);
    assert.match(await nightlyIssue(args(gh, 'https://x/runs/2', day('11'))), /^opened/);
  });
  it('refuses a bad fingerprint', async () => {
    await assert.rejects(nightlyIssue({ ...args(fake().gh, 'r', day('11')), fp: 'Bad Fp' }), /fingerprint/);
  });
});
