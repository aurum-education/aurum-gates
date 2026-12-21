import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const HEAD = '53113b3cb6957aeebc312919a065b3a825c64ce5';
const decide = (comments) => {
  const file = join(mkdtempSync(join(tmpdir(), 'am-')), 'pr.json');
  writeFileSync(
    file,
    JSON.stringify({
      pr: { head_sha: HEAD, body: 'type: feat', draft: false, author: 'author' },
      files: [{ path: 'src/a.mjs', status: 'modified', patch: '' }],
      comments,
      reviewers: ['rev1', 'rev2'],
      paused: false,
      allow_self: false,
    }),
  );
  return JSON.parse(execFileSync('python3', ['scripts/factory/automerge.py', file], { encoding: 'utf8' }));
};
const note = (user, body) => ({ user, body });

describe('auto-merge marker', () => {
  it('arms on a pass marker of a named reviewer for the current head', () => {
    assert.deepEqual(decide([note('rev1', `independent-review: pass ${HEAD.slice(0, 12)}`)]), {
      ok: true,
      reason: 'ok',
    });
  });
  it('does not arm when a second named reviewer posted a fail for the same head', () => {
    const r = decide([
      note('rev1', `independent-review: pass ${HEAD.slice(0, 12)}`),
      note('rev2', `independent-review: fail ${HEAD.slice(0, 12)}`),
    ]);
    assert.deepEqual(r, { ok: false, reason: 'no marker from a named reviewer for this head' });
  });
  it('a 7-hex fail stops it', () => {
    const r = decide([
      note('rev1', `independent-review: pass ${HEAD.slice(0, 12)}`),
      note('rev2', `independent-review: fail ${HEAD.slice(0, 7)}`),
    ]);
    assert.equal(r.ok, false);
  });
  it('a pass posted after the fail for the same head does not clear it', () => {
    const r = decide([
      note('rev2', `independent-review: fail ${HEAD.slice(0, 7)}`),
      note('rev1', `independent-review: pass ${HEAD.slice(0, 12)}`),
    ]);
    assert.equal(r.ok, false);
  });
  it('a fail posted before the pass still stops it', () => {
    const r = decide([
      note('rev2', `independent-review: fail ${HEAD.slice(0, 12)}`),
      note('rev1', `independent-review: pass ${HEAD.slice(0, 12)}`),
    ]);
    assert.equal(r.ok, false);
  });
  it('a fail for an older head does not stop a pass for this one', () => {
    const r = decide([
      note('rev2', 'independent-review: fail 0123456789abcdef'),
      note('rev1', `independent-review: pass ${HEAD.slice(0, 12)}`),
    ]);
    assert.equal(r.ok, true);
  });
  it('a fail from someone who is not a named reviewer is ignored', () => {
    const r = decide([
      note('stranger', `independent-review: fail ${HEAD.slice(0, 12)}`),
      note('rev1', `independent-review: pass ${HEAD.slice(0, 12)}`),
    ]);
    assert.equal(r.ok, true);
  });
});
