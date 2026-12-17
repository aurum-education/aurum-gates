// DS-059 §4.10: every rule has a failing fixture, a passing fixture and one for the issue-id allowance.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { COMMENT_RULES, find, scanText } from '../src/gates/comments.mjs';
import { GATES } from '../src/gates/index.mjs';

describe('comments gate', () => {
  it('flags a marker with no issue, allows one that cites it', () => {
    assert.deepEqual(scanText('// TODO later'), { 'todo-no-issue': 1 });
    assert.deepEqual(scanText('// TODO iso#3041 move to the shared helper'), {});
    assert.deepEqual(scanText('const todoList = 1; // the todos'), {});
  });
  it('flags excuse phrases, allows cited ones and ordinary prose', () => {
    assert.deepEqual(scanText('/* workaround for the parser */'), { 'excuse-phrase': 1 });
    assert.deepEqual(scanText('// HACK iso#3041'), {});
    assert.deepEqual(scanText('// HACK around it'), { 'todo-no-issue': 1 });
    assert.deepEqual(scanText('// for now we skip it'), { 'excuse-phrase': 1 });
    assert.deepEqual(scanText('// stopgap until iso#3048 lands'), {});
    assert.deepEqual(scanText('// The student sees the page for nowhere'), {});
  });
  it('flags commented-out code only', () => {
    assert.deepEqual(scanText('x();\n// const a = 1;\n// foo(bar)\n// if (x) {'), { 'commented-out-code': 1 });
    assert.deepEqual(scanText('x();\n// x = 1;\ny();\n// }'), { 'commented-out-code': 2 });
    assert.deepEqual(scanText('// the caller may not act on it, so it answers 404;'), {});
    assert.deepEqual(scanText('// Keep the rows sorted (stable).\n// See DS-001 §4.2'), {});
  });
  it('needs an issue id and a reason on a suppression', () => {
    assert.deepEqual(scanText('// eslint-disable-next-line no-console'), { 'suppression-no-issue': 1 });
    assert.deepEqual(scanText('// @ts-expect-error -- lib types this as never iso#3041'), {});
    assert.deepEqual(scanText('// eslint-disable-next-line x -- iso#3041 the rule misreads this'), {});
    assert.deepEqual(scanText('#disable-next-line no-hardcoded-env-urls'), { 'suppression-no-issue': 1 });
    assert.deepEqual(scanText('x(); // nosemgrep: rule'), { 'suppression-no-issue': 1 });
  });
  it('skips code-shaped lines in the leading header, @example and fences', () => {
    assert.deepEqual(scanText('// const a = 1;\nx();'), {});
    assert.deepEqual(scanText('x();\n/**\n * @example\n * const a = f(1);\n * @returns x\n */'), {});
    assert.deepEqual(scanText('x();\n/**\n * ```\n * f(1)\n * ```\n */'), {});
    assert.deepEqual(scanText('x();\n// temporary directory and temporary file'), {});
  });
  it('reads a comment whole: an id on a later line covers it, and a wrapped comment counts once', () => {
    assert.deepEqual(scanText('x();\n// workaround for X\n// tracked in iso#3041'), {});
    assert.deepEqual(scanText('x();\n// workaround for X\n// and for Y'), { 'excuse-phrase': 1 });
    assert.deepEqual(scanText('x();\n/**\n * TODO later\n * done by iso#3041\n */'), {});
  });
  it('reads every comment on a line, and a block that closes mid-line', () => {
    assert.deepEqual(scanText('x(); /* a */ // TODO z'), { 'todo-no-issue': 1 });
    assert.deepEqual(scanText('switch (a) { case 1:// TODO z\n}'), { 'todo-no-issue': 1 });
    assert.deepEqual(scanText('/* a\n b */ x(); // workaround'), { 'excuse-phrase': 1 });
  });
  it('exempts only the first comment block, and reads bicep', () => {
    assert.deepEqual(scanText('// const a = 1;\n\n// const b = 2;\nx();'), { 'commented-out-code': 1 });
    assert.deepEqual(scanText('// licence\nx();\n// const b = 2;'), { 'commented-out-code': 1 });
    assert.deepEqual(scanText('param a string\n// TODO x\n#disable-next-line no-x\nresource r'), {
      'todo-no-issue': 1,
      'suppression-no-issue': 1,
    });
  });
  it('finds a directive after an explanatory line of the same comment', () => {
    assert.deepEqual(scanText('x();\n// the rule misreads this\n// eslint-disable-next-line no-x'), {
      'suppression-no-issue': 1,
    });
  });
  it('flags a skipped-case note unless it cites an issue', () => {
    assert.deepEqual(scanText('} catch { // swallow the error'), { 'skipped-case': 1 });
    assert.deepEqual(scanText('// not handled iso#3041'), {});
  });
  it('ignores strings, triple-slash lines and block-comment bodies that are prose', () => {
    assert.deepEqual(scanText('const u = "http://x/TODO";\n/// <reference types="x" />'), {});
    assert.deepEqual(scanText('/**\n * TODO fix\n */'), { 'todo-no-issue': 1 });
  });
  it('does not read a regex literal or a bare URL as a comment', () => {
    assert.deepEqual(scanText('x();\nconst r = /^e2e\\//.test(f);\n// ok'), {});
  });
  it('is registered, and its finder skips test files and counts per file', () => {
    assert.equal(GATES.comments.baseline, 'quality/baselines/comments.json');
    assert.ok(Object.values(COMMENT_RULES).every((r) => r.why && r.fix));
    const root = mkdtempSync(join(tmpdir(), 'comments-'));
    after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/a.ts'), '// TODO x\n');
    writeFileSync(join(root, 'src/a.test.ts'), '// TODO x\n');
    mkdirSync(join(root, 'test/fixtures'), { recursive: true });
    writeFileSync(join(root, 'test/fixtures/b.ts'), '// TODO x\n');
    assert.deepEqual(find({ root }), { 'src/a.ts': { 'todo-no-issue': 1 } });
  });
});
