// Gate `comments` (DS-059 §4.10): a comment says why, never excuses. Shrink-only counts per file of work markers,
// excuse phrases, commented-out code, suppression directives and skipped-case notes that do not cite a work item
// (`iso#NNNN`). A text scan of comments, no dependencies; test files are left out. Output is file paths, rule names and
// counts, never comment text.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { walk } from './suppressions.mjs';

const SOURCE = /\.(?:[cm]?[jt]sx?|bicep)$/;
const ISSUE = /\biso#\d+\b/;
const FIX_ISSUE = 'do it, or open an issue and cite it as `iso#NNNN` in the comment.';

export const COMMENT_RULES = {
  'todo-no-issue': {
    why: 'a marker with no work item is a promise nobody tracks. DS-059 §4.10.',
    fix: FIX_ISSUE,
    allow: 'cite `iso#NNNN`.',
  },
  'excuse-phrase': {
    why: 'a comment that calls code temporary or a workaround leaves the cause unfixed. DS-059 §4.10.',
    fix: 'fix the cause; if it must wait, cite `iso#NNNN`.',
    allow: 'cite `iso#NNNN`.',
  },
  'commented-out-code': {
    reportOnly: true,
    why: 'switched-off code rots and git already keeps history. DS-059 §4.10.',
    fix: 'delete it.',
    allow: 'none.',
  },
  'suppression-no-issue': {
    why: 'a suppression with no work item is never removed. DS-059 §4.10.',
    fix: 'fix the finding; while it stays, write why and cite `iso#NNNN` in the reason.',
    allow: 'cite `iso#NNNN` in the reason.',
  },
  'skipped-case': {
    reportOnly: true,
    why: 'a note that an error or case is ignored excuses a hard case left undone. DS-059 §4.10.',
    fix: 'handle it or fail loudly; if it must wait, cite `iso#NNNN`.',
    allow: 'cite `iso#NNNN`.',
  },
};

const MARKER = /\b(?:TODO|FIXME|HACK|XXX)\b/;
const EXCUSE = /\b(?:workarounds?|for now|stopgap|quick fix|band-aid|kludge)\b/i;
const SKIPPED = /\b(?:ignored? errors|not handled|unsupported case|swallow(?:ed)?)\b/i;
const DIRECTIVE =
  /^(?:eslint-disable(?:-next-line|-line)?|@ts-(?:ignore|nocheck|expect-error)|nolint|noqa|nosemgrep)\b(.*)$/;
const BICEP_DIRECTIVE = /^#disable-next-line\b/;
const CODE_START = /^(?:(?:const|let|var|import|export|return|await|function|class) |(?:if|for|while) \()/;
const CALL = /^[\w$.]+\(.*\)$/;
const STRING = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\\n]|\\.)*`/g;

const ASSIGN = /^[\w$.]+ [-+*/]?= \S/;
const PUNCT = /^[{}();,\]]+$/;
const looksLikeCode = (t) => CODE_START.test(t) || CALL.test(t) || ASSIGN.test(t) || PUNCT.test(t);

function classify(text, add, skipCode = false) {
  const t = text.trim();
  if (!t) return;
  const directive = DIRECTIVE.exec(t);
  if (directive) {
    if (!ISSUE.test(t)) add('suppression-no-issue');
    return;
  }
  const cited = ISSUE.test(t);
  if (MARKER.test(t) && !cited) add('todo-no-issue');
  else if (EXCUSE.test(t) && !cited) add('excuse-phrase');
  else if (SKIPPED.test(t) && !cited) add('skipped-case');
  else if (!skipCode && looksLikeCode(t)) add('commented-out-code');
}

/**
 * The counts of one file's text, `{ rule: count }`. Strings are blanked first, so a `//` in a URL is not a comment.
 * Code-shaped lines are not counted in the file's leading comment block, after `@example`, or inside a fence.
 */
export function scanText(text) {
  const n = {};
  const add = (rule) => (n[rule] = (n[rule] ?? 0) + 1);
  let inBlock = false;
  let header = true; // still in the leading run of comment and blank lines
  let example = false;
  let fence = false;
  const note = (body) => {
    const t = body.trim();
    if (/^```/.test(t)) fence = !fence;
    if (/^@example\b/.test(t)) example = true;
    else if (/^@\w/.test(t)) example = false;
    classify(body, add, header || example || fence);
  };
  for (const raw of text.split('\n')) {
    let line = raw.replace(STRING, (q) => '"'.repeat(q.length)); // same length, so offsets match `raw`
    if (BICEP_DIRECTIVE.test(line.trim())) {
      add('suppression-no-issue');
      header = false;
      continue;
    }
    if (inBlock) {
      const end = line.indexOf('*/');
      note(end < 0 ? raw.replace(/^\s*\*?/, '') : raw.slice(0, end).replace(/^\s*\*?/, ''));
      if (end < 0) continue;
      line = ' '.repeat(end + 2) + line.slice(end + 2);
      inBlock = false;
    }
    const m = /(?<![\\:/])(?:\/\/|\/\*)/.exec(line); // not after `\` (a regex literal) or `:` (a bare URL)
    if (line.trim() && !(m && !line.slice(0, m.index).trim())) header = false;
    if (!m) continue;
    const rest = raw.slice(m.index + 2);
    if (m[0] === '//') {
      if (!rest.startsWith('/')) note(rest); // `///` is a type reference, not prose
    } else {
      const end = rest.indexOf('*/');
      note((end < 0 ? rest : rest.slice(0, end)).replace(/^\*/, ''));
      inBlock = end < 0;
    }
  }
  return n;
}

export function find({ root }) {
  const found = {};
  for (const file of walk(root, '', SOURCE)) {
    const counts = scanText(readFileSync(join(root, file), 'utf8'));
    if (Object.keys(counts).length) found[file] = counts;
  }
  return found;
}

export const comments = { rules: COMMENT_RULES, baseline: 'quality/baselines/comments.json', find };
