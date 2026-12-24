// DS-133 §4.13.1: the findings record. The cases are shared with the collector in isomorph-workspace, which copies the file.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/cli.mjs';
import { MAX_BYTES, MAX_FINDINGS, idSets, problemOf, render } from '../src/findings.mjs';

const { ids, cases } = JSON.parse(readFileSync(new URL('fixtures/findings-cases.json', import.meta.url), 'utf8'));
const textOf = (lines) => lines.map((l) => `${typeof l === 'string' ? l : JSON.stringify(l)}\n`).join('');
const good = cases.find((c) => c.name === 'one layout finding at two widths').lines;
const named = cases.find((c) => c.name === 'a name in unit').lines;

describe('the shared cases', () => {
  for (const c of cases) it(c.name, () => assert.deepEqual(problemOf(textOf(c.lines), ids), c.problem));
});

describe('limits', () => {
  const many = (n) => textOf([good[0], ...Array(n).fill(good[1])]);
  it('takes 500 findings and refuses 501', () => {
    assert.equal(problemOf(many(MAX_FINDINGS), ids), undefined);
    assert.deepEqual(problemOf(many(MAX_FINDINGS + 1), ids), { line: 0, code: 'too-many' });
  });
  it('refuses a file over 1 MB, counted in bytes', () => {
    // n one-digit seeds take 2n - 1 bytes; a two-digit one makes an even number.
    const sized = (bytes) => {
      const room = bytes - Buffer.byteLength(textOf([good[0]]));
      const seeds = Array(Math.ceil(room / 2)).fill(1);
      if (room % 2 === 0) seeds[0] = 11;
      return textOf([{ ...good[0], seeds }]);
    };
    const exact = sized(MAX_BYTES);
    assert.equal(Buffer.byteLength(exact), MAX_BYTES);
    assert.equal(problemOf(exact, ids), undefined);
    assert.deepEqual(problemOf(sized(MAX_BYTES + 1), ids), { line: 0, code: 'too-big' });
    assert.deepEqual(problemOf('é'.repeat(MAX_BYTES / 2 + 1), ids), { line: 0, code: 'too-big' });
  });
});

describe('the ID list', () => {
  it('refuses a missing kind, an extra kind and an entry outside the pattern, without naming it', () => {
    assert.throws(() => idSets({ units: [], rules: [], actions: [] }), /exactly units/);
    assert.throws(() => idSets({ ...ids, names: [] }), /exactly units/);
    assert.throws(() => idSets({ ...ids, units: ['<b>Maria</b>'] }), {
      message: 'the ID list has a bad entry under units',
    });
  });
});

describe('render', () => {
  const [{ v, ...run }, ...findings] = good;
  it('writes the run with the format number first, then one line per finding', () => {
    assert.equal(v, 1);
    assert.equal(render({ run, findings }, ids), textOf(good));
  });
  it('refuses the whole file for one bad finding', () => {
    assert.throws(() => render({ run, findings: [findings[0], named[1]] }, ids), {
      message: 'refused at line 3: unit',
    });
  });
  it('refuses facts of another shape', () => {
    assert.throws(() => render({ run }, ids), /exactly run and findings/);
  });
});

describe('the command', () => {
  const dir = () => {
    const root = mkdtempSync(join(tmpdir(), 'findings-'));
    writeFileSync(join(root, 'ids.json'), JSON.stringify(ids));
    return root;
  };
  const facts = (lines) => {
    const { v: _v, ...run } = lines[0];
    return JSON.stringify({ run, findings: lines.slice(1) });
  };
  it('writes a file that check accepts', async () => {
    const root = dir();
    writeFileSync(join(root, 'facts.json'), facts(good));
    const wrote = await main(
      ['findings', 'write', '--in', 'facts.json', '--out', 'out/findings.jsonl', '--ids', 'ids.json'],
      { root },
    );
    assert.deepEqual([wrote.code, wrote.text], [0, 'findings: 2 finding(s) written']);
    assert.equal(readFileSync(join(root, 'out/findings.jsonl'), 'utf8'), textOf(good));
    const checked = await main(['findings', 'check', '--ids', join(root, 'ids.json'), 'out/findings.jsonl'], { root });
    assert.deepEqual([checked.code, checked.text], [0, 'findings: valid']);
  });
  it('writes nothing for a bad finding, and neither command prints the name', async () => {
    const root = dir();
    writeFileSync(join(root, 'facts.json'), facts(named));
    writeFileSync(join(root, 'findings.jsonl'), textOf(named));
    const wrote = await main(['findings', 'write', '--in', 'facts.json', '--out', 'out.jsonl', '--ids', 'ids.json'], {
      root,
    });
    assert.equal(wrote.code, 2);
    assert.equal(existsSync(join(root, 'out.jsonl')), false);
    const checked = await main(['findings', 'check', 'findings.jsonl', '--ids', 'ids.json'], { root });
    assert.deepEqual([checked.code, checked.text], [1, 'findings ✗ line 2: unit']);
    assert.doesNotMatch(wrote.text + checked.text, /Maria/);
  });
  it('says how it is used when an argument is missing, and that it cannot run without an ID list', async () => {
    for (const args of [
      ['findings'],
      ['findings', 'check'],
      ['findings', 'check', 'a.jsonl', 'b.jsonl'],
      ['findings', 'write', '--in', 'x'],
    ])
      assert.equal((await main(args, { root: dir() })).code, 2);
    assert.match((await main(['findings', 'check', 'x'], { root: dir() })).text, /finding-ids\.json/);
  });
});
