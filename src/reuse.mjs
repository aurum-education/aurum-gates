// G4 part A (DS-059 §4.5, step 6.155): the one-way table of shared pieces (`shared-pieces.json`) as an ESLint flat-config
// fragment. A row forbids an import outside its one home. A row is `live` only when the piece it points to has landed;
// a repo switches a row on early with `live: ['<id>']`. Today's violations are recorded by ESLint's bulk suppressions
// (`eslint --suppress-all` writes eslint-suppressions.json, `--prune-suppressions` lowers it); ESLint fails a new
// violation and a suppression that no longer matches. Core rules only, so the package keeps zero dependencies.
import { readFileSync } from 'node:fs';

export const PIECES = JSON.parse(readFileSync(new URL('./shared-pieces.json', import.meta.url), 'utf8')).rows;

const SOURCE = ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'];
const imports = (rows) =>
  rows.flatMap((r) => r.imports.map((group) => ({ group: [group], message: `${r.id}: use ${r.use}. DS-059 §4.5.` })));

/**
 * Flat-config fragment for one repo: `{ repo: 'web'|'api'|'engine'|'site', severity: 'error'|'warn', live: [ids],
 * patterns: [...] }`. `patterns` are the repo's own `no-restricted-imports` patterns: a flat config keeps one option
 * set per rule, so the fragment must carry them or it would replace them. Put the fragment after the repo's own config.
 */
export function sharedPieces({ repo, severity = 'error', live = [], patterns = [] } = {}) {
  if (!repo) throw new Error('sharedPieces: `repo` is required');
  const known = new Set(PIECES.map((r) => r.id));
  for (const id of live) if (!known.has(id)) throw new Error(`sharedPieces: unknown row "${id}"`);
  const rows = PIECES.filter((r) => r.repos.includes(repo) && (r.live || live.includes(r.id)));
  const rule = (rs) => ({ 'no-restricted-imports': [severity, { patterns: [...patterns, ...imports(rs)] }] });
  // shortcut: the homes of two rows must not overlap (a file in both would get only the later block's exemption); today none do.
  return [
    { files: SOURCE, rules: rule(rows) },
    ...rows.filter((r) => r.allow.length).map((r) => ({ files: r.allow, rules: rule(rows.filter((o) => o !== r)) })),
  ];
}
