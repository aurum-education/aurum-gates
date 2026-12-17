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
const COMMENT_START = /(?<![\\]|[A-Za-z]:)(?:\/\/|\/\*)/; // not after `\\` (a regex literal) or `scheme:` (a URL)
const STRING = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\\n]|\\.)*`/g;

const ASSIGN = /^[\w$.]+ [-+*/]?= \S/;
const PUNCT = /^[{}();,\]]+$/;
const looksLikeCode = (t) => CODE_START.test(t) || CALL.test(t) || ASSIGN.test(t) || PUNCT.test(t);

/**
 * Counts one comment (its lines joined): the first rule in table order wins, one finding per comment, and one
 * `iso#NNNN` anywhere in it covers it. Code-shaped lines are counted per line unless `skipCode`.
 */
function classify(lines, add, skipCode) {
  const t = lines.join(' ').trim();
  if (!t) return;
  const cited = ISSUE.test(t);
  const directive = lines.some((l) => DIRECTIVE.test(l.trim()));
  if (MARKER.test(t) && !cited) add('todo-no-issue');
  else if (EXCUSE.test(t) && !cited) add('excuse-phrase');
  else if (directive) {
    if (!cited) add('suppression-no-issue');
  } else if (!skipCode && lines.some((l) => looksLikeCode(l.trim()))) add('commented-out-code');
  else if (SKIPPED.test(t) && !cited) add('skipped-case');
}

/** Lines of code-shaped text inside `@example` and fences are not counted: mark them by blanking them out. */
function withoutDocCode(lines) {
  let example = false;
  let fence = false;
  return lines.map((l) => {
    const t = l.trim();
    if (/^```/.test(t)) fence = !fence;
    else if (/^@example\b/.test(t)) example = true;
    else if (/^@\w/.test(t)) example = false;
    return fence || example ? '' : l;
  });
}

/**
 * The counts of one file's text, `{ rule: count }`. Strings are blanked first (same length), so a `//` in a URL is not a
 * comment. A comment is a run of own-line `//` lines, a `/* *\/` block, or a trailing `//`. The file's first comment
 * block, when it comes before any code (licence, header), is not read for commented-out code.
 */
export function scanText(text) {
  const n = {};
  const add = (rule) => (n[rule] = (n[rule] ?? 0) + 1);
  let seenCode = false;
  let headerOpen = true; // the first comment block is still to come or is being read
  let block = null; // lines of an open /* */ comment
  let run = null; // lines of an open run of own-line // comments
  const isHeader = () => headerOpen && !seenCode;
  const flush = (lines) => {
    classify(withoutDocCode(lines), add, isHeader());
    headerOpen = false;
  };
  const closeRun = () => {
    if (run) flush(run);
    run = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.replace(STRING, (q) => '"'.repeat(q.length)); // same length, so offsets match `raw`
    if (BICEP_DIRECTIVE.test(line.trim())) {
      if (!ISSUE.test(raw)) add('suppression-no-issue');
      seenCode = true;
      continue;
    }
    if (!line.trim()) closeRun();
    let code = ''; // what is left of the line outside comments
    let from = 0;
    if (block) {
      const end = line.indexOf('*/');
      block.push(raw.slice(0, end < 0 ? undefined : end).replace(/^\s*\*?/, ''));
      if (end < 0) continue;
      flush(block);
      block = null;
      from = end + 2;
    }
    while (from < line.length) {
      const m = COMMENT_START.exec(line.slice(from));
      if (!m) {
        code += line.slice(from);
        break;
      }
      const at = from + m.index;
      code += line.slice(from, at);
      if (m[0] === '//') {
        const body = raw.slice(at + 2);
        if (!body.startsWith('/')) {
          // `///` is a type reference, not prose
          if (!code.trim()) (run ??= []).push(body);
          else {
            closeRun();
            seenCode = true;
            flush([body]);
          }
        }
        break;
      }
      closeRun();
      const end = line.indexOf('*/', at + 2);
      if (end < 0) {
        if (code.trim()) seenCode = true;
        block = [raw.slice(at + 2).replace(/^\*/, '')];
        break;
      }
      if (code.trim()) seenCode = true;
      flush([raw.slice(at + 2, end).replace(/^\*/, '')]);
      from = end + 2;
    }
    if (code.trim() && !code.startsWith('#!')) {
      closeRun();
      seenCode = true;
    }
  }
  closeRun();
  if (block) flush(block);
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
