// Gate `duplication` (G4 part B, DS-059 §4.5, step 6.155): duplicated lines per top-level workspace, from the JSON report
// of the repo's own `jscpd` run (`reports/jscpd/jscpd-report.json`). jscpd is a dev dependency of the consuming repo; its
// settings are `JSCPD` below. Each clone counts its lines once for each of its two files' workspaces. A missing report is
// a broken gate, never "no duplicates". Output is workspace paths and counts.
import { relative, resolve } from 'node:path';
import { readJson } from '../gate.mjs';

export const REPORT = 'reports/jscpd/jscpd-report.json';
/** What the repo's `.jscpd.json` holds; it adds its own generated code and copies by design (web: src/ui/) to `ignore`. */
export const JSCPD = {
  minLines: 12,
  minTokens: 120,
  format: ['typescript', 'tsx', 'javascript'],
  reporters: ['json'],
  output: 'reports/jscpd',
  ignore: ['**/*.test.*', '**/*.spec.*', '**/*.d.ts', '**/contract/**', '**/node_modules/**', '**/dist/**'],
};
const GROUPS = new Set(['apps', 'packages', 'services']);

export const workspaceOf = (path) => {
  const [first, second] = path.split('/');
  return second === undefined ? '.' : GROUPS.has(first) ? `${first}/${second}` : first;
};

export function find({ root }) {
  const report = readJson(root, REPORT);
  if (!Array.isArray(report.duplicates)) throw new Error(`${REPORT} is not a jscpd JSON report`);
  const found = {};
  for (const clone of report.duplicates) {
    if (!Number.isInteger(clone.lines)) throw new Error(`${REPORT}: a clone has no line count`);
    for (const file of [clone.firstFile, clone.secondFile]) {
      const where = workspaceOf(relative(root, resolve(root, file.name)).split('\\').join('/'));
      (found[where] ??= { 'duplicated-lines': 0 })['duplicated-lines'] += clone.lines;
    }
  }
  return found;
}

/** The job-summary table: duplicated lines per workspace (AC3). */
export const summary = (found) =>
  ['| workspace | duplicated lines |', '| --- | ---: |']
    .concat(Object.entries(found).map(([w, r]) => `| ${w} | ${r['duplicated-lines']} |`))
    .join('\n');

export const duplication = {
  rules: {
    'duplicated-lines': {
      why: 'a repeated block is a second place to fix every bug; the count only shrinks. DS-059 §4.5.',
      fix: 'move the repeated block to the shared piece, or, if the two are parallel by design, say so in the PR and list the path in the ignore list.',
      allow: 'the ignore list of .jscpd.json, with the reason in the PR.',
    },
  },
  baseline: 'quality/baselines/duplication.json',
  find,
  summary,
};
