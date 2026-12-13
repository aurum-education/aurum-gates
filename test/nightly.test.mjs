// pipeline audit F2: one issue per fingerprint, edited not commented, sev2 after 48 hours.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nightlyGreen, nightlyIssue } from '../src/nightly.mjs';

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
  body: '<!-- nightly: web-unit -->\nRed since: 2026-12-10T09:17:00.000Z\nLast red: 2026-12-10T09:17:00.000Z\nRed runs: 1\nLast run: https://x/runs/1',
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
    assert.match(
      calls[1].body.body,
      /Red since: 2026-12-10T09:17:00.000Z\nLast red: 2026-12-11T09:17:00.000Z\nRed runs: 2\nLast run: https:\/\/x\/runs\/2/,
    );
  });
  it('counts one run once', async () => {
    const { gh, calls } = fake([existing()]);
    assert.match(await nightlyIssue(args(gh, 'https://x/runs/1', day('11'))), /already counts/);
    assert.equal(calls.length, 1);
  });
  it('adds sev2 after 48 hours of consecutive red nights, once', async () => {
    const red = (d) =>
      existing({ body: existing().body.replace(/Last red: \S+/, `Last red: 2026-12-${d}T09:17:00.000Z`) });
    const { gh, calls } = fake([red('12')]);
    const line = await nightlyIssue(args(gh, 'https://x/runs/3', day('13')));
    assert.match(line, /escalated to sev2/);
    assert.deepEqual(calls.at(-1).body, { labels: ['sev2'] });
    const again = fake([{ ...red('12'), labels: [{ name: 'nightly' }, { name: 'sev2' }] }]);
    await nightlyIssue(args(again.gh, 'https://x/runs/3', day('13')));
    assert.deepEqual(
      again.calls.map((c) => c.method),
      ['GET', 'PATCH'],
    );
  });
  it('restarts the streak after a green night, so an old issue does not escalate', async () => {
    const { gh, calls } = fake([existing()]); // last red on the 10th; a red night on the 13th means green nights between
    const line = await nightlyIssue(args(gh, 'https://x/runs/3', day('13')));
    assert.match(line, /streak restarted/);
    assert.match(
      calls[1].body.body,
      /Red since: 2026-12-13T09:17:00.000Z\nLast red: 2026-12-13T09:17:00.000Z\nRed runs: 1/,
    );
    assert.equal(
      calls.some((c) => c.path.endsWith('/labels')),
      false,
    );
  });
  it('compares the last run exactly, not as a substring', async () => {
    const { gh, calls } = fake([existing({ body: existing().body.replace('runs/1', 'runs/1234') })]);
    assert.doesNotMatch(await nightlyIssue(args(gh, 'https://x/runs/123', day('11'))), /already counts/);
    assert.equal(calls[1].method, 'PATCH');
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

describe('nightlyGreen', () => {
  const green = (gh, run) => nightlyGreen({ gh, repo: REPO, fp: 'web-unit', run });
  it('does nothing when no issue is open', async () => {
    const { gh, calls } = fake([]);
    assert.equal(await green(gh, 'https://x/runs/5'), 'no open issue for web-unit');
    assert.equal(calls.length, 1);
  });
  it('counts a green night on the issue', async () => {
    const { gh, calls } = fake([existing()]);
    assert.match(await green(gh, 'https://x/runs/5'), /green night 1/);
    assert.match(calls[1].body.body, /Green nights: 1\nLast green run: https:\/\/x\/runs\/5$/);
    assert.equal(calls[1].body.state, undefined);
  });
  it('counts one green run once', async () => {
    const body = `${existing().body}\nGreen nights: 1\nLast green run: https://x/runs/5`;
    const { gh, calls } = fake([existing({ body })]);
    assert.match(await green(gh, 'https://x/runs/5'), /already counts/);
    assert.equal(calls.length, 1);
  });
  it('closes the issue on the third green night', async () => {
    const body = `${existing().body}\nGreen nights: 2\nLast green run: https://x/runs/6`;
    const { gh, calls } = fake([existing({ body })]);
    assert.match(await green(gh, 'https://x/runs/7'), /closed #5 after 3 green nights/);
    assert.equal(calls[1].body.state, 'closed');
    assert.equal(calls[1].body.state_reason, 'completed');
  });
  it('a red night after green nights drops the green count', async () => {
    const body = `${existing().body}\nGreen nights: 2\nLast green run: https://x/runs/6`;
    const { gh, calls } = fake([existing({ body })]);
    await nightlyIssue(args(gh, 'https://x/runs/8', day('11')));
    assert.doesNotMatch(calls[1].body.body, /Green nights/);
  });
});
