// Tests for the G4 reuse gate (step 6.155): the shared-pieces ESLint fragment (AC1, run through ESLint's Linter) and
// the `duplication` gate (AC3), with the baseline guard watching eslint-suppressions.json (AC2's ratchet half).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { Linter } from 'eslint';
import { main } from '../src/cli.mjs';
import { find, summary, workspaceOf } from '../src/gates/duplication.mjs';
import { guard } from '../src/guard.mjs';
import { PIECES, globMatcher, sharedPieces } from '../src/reuse.mjs';

const lint = (config, code, filename) =>
  new Linter({ configType: 'flat' })
    .verify(code, config, filename)
    .map((m) => m.ruleId)
    .filter(Boolean);
const DND = "import { useSortable } from '@dnd-kit/sortable';\n";

describe('sharedPieces', () => {
  const web = sharedPieces({ repo: 'web' });
  it('fails a new @dnd-kit import outside its one home (AC1)', () => {
    assert.deepEqual(lint(web, DND, 'apps/teacher/src/items/Rows.tsx'), ['aurum-reuse/no-shared-piece-import']);
  });
  it('passes the import in its home', () => {
    assert.deepEqual(lint(web, DND, 'packages/content/src/dnd/chunk.tsx'), []);
  });
  it('still fails another row inside the home of the first', () => {
    const code = `${DND}import x from '@aurum-education/aurum-engine/src/x';\n`;
    assert.equal(lint(web, code, 'packages/content/src/dnd/chunk.tsx').length, 1);
  });
  it('fails the cross-deployable rows and passes the published entry points', () => {
    assert.equal(lint(web, "import a from '@aurum-education/aurum-api/src/a';", 'apps/s/a.ts').length, 1);
    assert.equal(lint(web, "import e from '@aurum-education/aurum-engine/src/x';", 'apps/s/a.ts').length, 1);
    assert.deepEqual(lint(web, "import e from '@aurum-education/aurum-engine';", 'apps/s/a.ts'), []);
    const api = sharedPieces({ repo: 'api' });
    assert.equal(lint(api, "import w from '../../aurum-web/src/w';", 'src/a.ts').length, 1);
    assert.deepEqual(lint(api, DND, 'src/a.ts'), []); // the dnd row is web's
  });
  it('is a warning in report mode', () => {
    const config = sharedPieces({ repo: 'web', severity: 'warn' });
    assert.deepEqual(
      new Linter({ configType: 'flat' }).verify(DND, config, 'apps/a.ts').map((m) => m.severity),
      [1],
    );
  });
  it('does not replace the repo own no-restricted-imports, even in a file where the repo turned it off', () => {
    const repoConfig = [
      { rules: { 'no-restricted-imports': ['error', { patterns: ['lodash'] }] } },
      { files: ['packages/data/**'], rules: { 'no-restricted-imports': 'off' } },
    ];
    const config = [...repoConfig, ...sharedPieces({ repo: 'web' })];
    assert.deepEqual(lint(config, "import _ from 'lodash';", 'apps/a.ts'), ['no-restricted-imports']);
    assert.deepEqual(lint(config, "import _ from 'lodash';", 'packages/data/a.ts'), []);
    assert.deepEqual(lint(config, DND, 'packages/data/a.ts'), ['aurum-reuse/no-shared-piece-import']);
  });
  it('covers what is beneath a listed path', () => {
    const web = sharedPieces({ repo: 'web' });
    for (const from of ['@aurum-education/aurum-engine/src/grading/score', '@dnd-kit/sortable/dist/x'])
      assert.deepEqual(
        lint(web, `import x from '${from}';`, 'apps/a.ts'),
        ['aurum-reuse/no-shared-piece-import'],
        from,
      );
  });
  it('sees export-from, dynamic import and require', () => {
    const web = sharedPieces({ repo: 'web' });
    for (const code of ["export * from '@dnd-kit/core';", "import('@dnd-kit/core');", "require('@dnd-kit/core');"])
      assert.deepEqual(lint(web, code, 'apps/a.ts'), ['aurum-reuse/no-shared-piece-import'], code);
  });
  it('turns a row that is not live on only when the repo asks, and rejects an unknown row', () => {
    PIECES.push({ id: 'later', repos: ['web'], imports: ['later-lib'], allow: [], use: 'x', live: false });
    try {
      assert.deepEqual(lint(sharedPieces({ repo: 'web' }), "import l from 'later-lib';", 'apps/a.ts'), []);
      assert.equal(
        lint(sharedPieces({ repo: 'web', live: ['later'] }), "import l from 'later-lib';", 'apps/a.ts').length,
        1,
      );
    } finally {
      PIECES.pop();
    }
    assert.throws(() => sharedPieces({ repo: 'web', live: ['nope'] }), /unknown row/);
    assert.throws(() => sharedPieces({}), /repo/);
  });
});

describe('duplication gate', () => {
  const root = mkdtempSync(join(tmpdir(), 'dup-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const clone = (a, b, lines) => ({ lines, firstFile: { name: a }, secondFile: { name: b } });
  const report = (...duplicates) => put('reports/jscpd/jscpd-report.json', JSON.stringify({ duplicates }));
  const run = (...args) => main(['run', 'duplication', ...args], { root });

  it('names the workspace of a path', () => {
    assert.equal(workspaceOf('apps/teacher/src/a.ts'), 'apps/teacher');
    assert.equal(workspaceOf('src/a.ts'), 'src');
    assert.equal(workspaceOf('a.ts'), '.');
  });
  it('counts a clone for both of its files workspaces and tables them', () => {
    report(clone('apps/a/x.ts', 'packages/b/y.ts', 20), clone(join(root, 'apps/a/z.ts'), 'apps/a/w.ts', 13));
    const found = find({ root });
    assert.deepEqual(found, {
      'apps/a': { 'duplicated-lines': 46 },
      'packages/b': { 'duplicated-lines': 20 },
    });
    assert.match(summary(found), /\| apps\/a \| 46 \|/);
  });
  it('passes at the baseline, fails a rise, and asks to lower a fall', async () => {
    put('quality/gates.json', JSON.stringify({ duplication: { mode: 'ratchet' } }));
    put(
      'quality/baselines/duplication.json',
      JSON.stringify({ 'apps/a': { 'duplicated-lines': 46 }, 'packages/b': { 'duplicated-lines': 20 } }),
    );
    assert.equal((await run()).code, 0);
    report(clone('apps/a/x.ts', 'packages/b/y.ts', 40));
    const rise = await run();
    assert.equal(rise.code, 1);
    assert.match(rise.text, /packages\/b.*Baseline 20, now 40/s);
    report(clone('apps/a/x.ts', 'packages/b/y.ts', 10));
    assert.match((await run()).text, /lower quality\/baselines\/duplication\.json to 10/);
  });
  it('is broken without a report', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'dup-'));
    after(() => rmSync(empty, { recursive: true, force: true }));
    const r = await main(['run', 'duplication'], { root: empty });
    assert.equal(r.code, 2);
  });
  it('writes the per-workspace table to the job summary', async () => {
    const file = join(root, 'summary.md');
    process.env.GITHUB_STEP_SUMMARY = file;
    try {
      report(clone('apps/a/x.ts', 'packages/b/y.ts', 10));
      await run();
    } finally {
      delete process.env.GITHUB_STEP_SUMMARY;
    }
    const { readFileSync } = await import('node:fs');
    assert.match(readFileSync(file, 'utf8'), /### duplication\n\| workspace/);
  });
});

describe('baseline guard and eslint-suppressions.json', () => {
  const file = (n) => JSON.stringify({ 'apps/t/Rows.tsx': { 'no-restricted-imports': { count: n } } });
  const run = (base, head) =>
    guard({ base: new Map([['eslint-suppressions.json', base]]), head: new Map([['eslint-suppressions.json', head]]) });
  it('fails a higher count and passes a lower one', () => {
    assert.equal(run(file(1), file(2))[0].rule, 'raised');
    assert.deepEqual(run(file(2), file(1)), []);
  });
  it('labels the allowance line reuse', () => {
    assert.equal(run(file(1), file(2))[0].label, 'reuse');
  });
});

describe('globMatcher', () => {
  it('`*` is one path part, `**` any depth, and a match covers what is beneath', () => {
    const one = globMatcher('@dnd-kit/*');
    assert.deepEqual(
      [one('@dnd-kit/sortable'), one('@dnd-kit/sortable/x'), one('@dnd-kit'), one('@dnd-kitx/a')],
      [true, true, false, false],
    );
    const deep = globMatcher('**/aurum-api/src/**');
    assert.deepEqual(
      [deep('../../aurum-api/src/a'), deep('aurum-api/src/'), deep('aurum-api/srcx')],
      [true, true, false],
    );
    assert.equal(globMatcher('x/**/y')('x/a/b/y/z'), true);
  });
  it('treats every other character as literal', () => {
    assert.deepEqual(
      [globMatcher('a.b')('a.b'), globMatcher('a.b')('aXb'), globMatcher('(a)+')('(a)+')],
      [true, false, true],
    );
  });
});
