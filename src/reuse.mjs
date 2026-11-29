// G4 part A (DS-059 §4.5, step 6.155): the one-way table of shared pieces (`shared-pieces.json`) as an ESLint flat-config
// fragment. A row forbids an import outside its one home. A row is `live` only when the piece it points to has landed;
// a repo switches a row on early with `live: ['<id>']`. The check is a rule of its own (`aurum-reuse/no-shared-piece-import`),
// so it never replaces a repo's own `no-restricted-imports` settings, whatever per-file variants those have. Today's
// violations are recorded by ESLint's bulk suppressions (`eslint --suppress-all` writes eslint-suppressions.json,
// `--prune-suppressions` lowers it); ESLint fails a new violation and a suppression that no longer matches. No dependency.
import { readFileSync } from 'node:fs';

export const PIECES = JSON.parse(readFileSync(new URL('./shared-pieces.json', import.meta.url), 'utf8')).rows;

const SOURCE = ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'];
// A glob of `*` (one path part) and `**` (any depth) as a regexp, e.g. `@dnd-kit/*` or `**/aurum-api/src/**`.
const globToRegExp = (glob) =>
  // nosemgrep: aurum.non-literal-regexp -- every literal character of the glob is escaped below
  new RegExp(
    `^${glob
      .split('**/')
      .map((part) =>
        part
          .split('**')
          .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
          .join('.*'),
      )
      .join('(?:.*/)?')}(?:/.*)?$`, // gitignore-like: a pattern also covers what is beneath it
  );

const rule = {
  meta: { type: 'problem', schema: [{ type: 'object' }], messages: { piece: '{{ id }}: use {{ use }}. DS-059 §4.5.' } },
  create(context) {
    const rows = (context.options[0]?.rows ?? []).map((r) => ({ ...r, matchers: r.imports.map(globToRegExp) }));
    const check = (node, source) => {
      if (typeof source !== 'string') return;
      for (const r of rows)
        if (r.matchers.some((m) => m.test(source))) context.report({ node, messageId: 'piece', data: r });
    };
    return {
      ImportDeclaration: (n) => check(n, n.source.value),
      ExportNamedDeclaration: (n) => n.source && check(n, n.source.value),
      ExportAllDeclaration: (n) => check(n, n.source.value),
      ImportExpression: (n) => check(n, n.source.value),
      CallExpression: (n) => n.callee.name === 'require' && check(n, n.arguments[0]?.value),
    };
  },
};
export const plugin = { rules: { 'no-shared-piece-import': rule } };
const RULE = 'aurum-reuse/no-shared-piece-import';

/**
 * Flat-config fragment for one repo: `{ repo: 'web'|'api'|'engine'|'site', severity: 'error'|'warn', live: [ids] }`.
 * Add it to the repo's config; it uses its own rule, so nothing in the repo's config can override or be overridden.
 */
export function sharedPieces({ repo, severity = 'error', live = [] } = {}) {
  if (!repo) throw new Error('sharedPieces: `repo` is required');
  const known = new Set(PIECES.map((r) => r.id));
  for (const id of live) if (!known.has(id)) throw new Error(`sharedPieces: unknown row "${id}"`);
  const rows = PIECES.filter((r) => r.repos.includes(repo) && (r.live || live.includes(r.id)));
  const rules = (rs) => ({ [RULE]: [severity, { rows: rs }] });
  // shortcut: the homes of two rows must not overlap (a file in both would get only the later block's exemption); today none do.
  return [
    { files: SOURCE, plugins: { 'aurum-reuse': plugin }, rules: rules(rows) },
    ...rows.filter((r) => r.allow.length).map((r) => ({ files: r.allow, rules: rules(rows.filter((o) => o !== r)) })),
  ];
}
