// A glob as a matcher, with no RegExp built from it: `*` is within one path part, `**` any depth, `**/` any run of parts
// (or none), `{a,b}` a choice. `beneath` also matches what is under a match (gitignore-like). The match walks the path once
// holding the set of glob positions it can be at, so each brace alternative takes at most (its length x path length) steps; a glob with braces is the sum over its alternatives.
// shortcut: `{a,b}` is expanded up front (2^braces globs); fine for the few globs in repo config, never for input.
// `**/` first (leftmost), then `**` in what is left, then `*`: so `***/` is `*` then `**/`.
const tokens = (glob) =>
  glob
    .split('**/')
    .flatMap((part, i) => [
      ...(i ? [{ t: 'dirs' }] : []),
      ...part
        .split('**')
        .flatMap((p, j) => [
          ...(j ? [{ t: 'any' }] : []),
          ...[...p].map((c) => (c === '*' ? { t: 'seg' } : { t: 'lit', c })),
        ]),
    ]);

/** The globs `{a,b}` stands for; an unmatched `{` or `}` is a plain character. */
export const expandBraces = (glob) => {
  const open = glob.indexOf('{');
  if (open < 0) return [glob];
  let depth = 0;
  const cuts = [];
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === '{') depth++;
    else if (glob[i] === '}' && --depth === 0) {
      const inner = glob.slice(open + 1, i);
      const alts = [];
      let d = 0;
      let from = 0;
      for (let j = 0; j <= inner.length; j++) {
        if (inner[j] === '{') d++;
        else if (inner[j] === '}') d--;
        else if ((inner[j] === ',' && d === 0) || j === inner.length) (alts.push(inner.slice(from, j)), (from = j + 1));
      }
      cuts.push(...alts.flatMap((a) => expandBraces(glob.slice(0, open) + a + glob.slice(i + 1))));
      return cuts;
    }
  }
  return expandBraces(glob.slice(open + 1)).map((r) => `${glob.slice(0, open + 1)}${r}`);
};

const one = (glob, beneath, onStep) => {
  const toks = tokens(glob);
  const end = toks.length;
  const run = end + 1; // state `run + i`: inside the run of parts of the `**/` at i, which must end with a `/`
  const fresh = () => new Uint8Array(2 * end + 2);
  // Adds the positions reachable without reading a character (`**/`, `**` and `*` may match nothing).
  const close = (set) => {
    for (let i = 0; i < end; i++) if (set[i] && toks[i].t !== 'lit') set[i + 1] = 1;
    return set;
  };
  return (s) => {
    let cur = close(Object.assign(fresh(), { 0: 1 }));
    for (let k = 0; ; k++) {
      if (cur[end] && (beneath ? k === s.length || s[k] === '/' : k === s.length)) return true;
      if (k === s.length) return false;
      const c = s[k];
      const next = fresh();
      for (let i = 0; i < end; i++) {
        const { t, c: lit } = toks[i];
        if (cur[i]) {
          onStep?.();
          if (t === 'lit') {
            if (c === lit) next[i + 1] = 1;
          } else if (t === 'seg') {
            if (c !== '/') next[i] = 1;
          } else if (t === 'any') next[i] = 1;
          else {
            next[run + i] = 1;
            if (c === '/') next[i + 1] = 1;
          }
        }
        if (cur[run + i]) {
          onStep?.();
          next[run + i] = 1;
          if (c === '/') next[i + 1] = 1;
        }
      }
      cur = close(next);
    }
  };
};

// `onStep` is called once per glob position tried per path character: the test seam that bounds the work.
export const globMatcher = (glob, { beneath = false, onStep } = {}) => {
  const matchers = expandBraces(glob).map((g) => one(g, beneath, onStep));
  return (s) => matchers.some((m) => m(s));
};
