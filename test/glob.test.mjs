import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { expandBraces, globMatcher } from '../src/glob.mjs';

describe('globMatcher', () => {
  it('`*` is one path part, `**` any depth, `**/` any run of parts or none', () => {
    const one = globMatcher('@dnd-kit/*');
    assert.deepEqual([one('@dnd-kit/sortable'), one('@dnd-kit'), one('@dnd-kit/a/b')], [true, false, false]);
    const deep = globMatcher('apps/*/src/**/*.{tsx,css}');
    assert.deepEqual(
      [deep('apps/t/src/a/b.tsx'), deep('apps/t/src/b.css'), deep('apps/t/src/b.ts')],
      [true, true, false],
    );
    assert.equal(globMatcher('**/aurum-api/src/**')('../../aurum-api/src/a'), true);
    assert.equal(globMatcher('x/**/y')('x/y'), true);
  });
  it('beneath also covers what is under a match, and only at a path part', () => {
    const m = globMatcher('packages/ui', { beneath: true });
    assert.deepEqual([m('packages/ui'), m('packages/ui/a/b.ts'), m('packages/uix')], [true, true, false]);
    assert.equal(globMatcher('packages/ui')('packages/ui/a'), false);
  });
  it('treats every other character as literal, and an unmatched brace as one', () => {
    assert.deepEqual(
      [globMatcher('a.b')('a.b'), globMatcher('a.b')('aXb'), globMatcher('(a)+')('(a)+')],
      [true, false, true],
    );
    assert.deepEqual([globMatcher('a{b')('a{b'), globMatcher('a}b')('a}b')], [true, true]);
  });
  it('expands nested braces', () => {
    assert.deepEqual(expandBraces('a{b,c{d,e}}f').sort(), ['abf', 'acdf', 'acef']);
  });
  it('does work in proportion to glob x path on a glob built to blow up a backtracking matcher', () => {
    const glob = `${'*a'.repeat(20)}*b`;
    const path = 'a'.repeat(200);
    let steps = 0;
    assert.equal(globMatcher(glob, { onStep: () => steps++ })(path), false);
    assert.ok(steps <= (glob.length + 1) * (path.length + 1), `${steps} steps`);
  });
});
