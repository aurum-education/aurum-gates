// The findings record (DS-133 §4.13.1): what a detecting lane hands to the factory's collector, as `findings.jsonl`. The
// first line is the run, each further line one finding. Every value is closed (an enum, a number, or an ID that is in
// the ID list of the repository whose things are named), so no text from a screen or a tenant can travel in it. The
// collector (isomorph-workspace scripts/factory/findings.py) has its own validator over the same
// test/fixtures/findings-cases.json. A problem names the line and a fixed code, never the value.
export const MAX_BYTES = 1_000_000;
export const MAX_FINDINGS = 500;
export const IDS_FILE = 'quality/finding-ids.json';

/** Each producer's lane, and the repository whose ID list names its units and rules. */
export const PRODUCERS = {
  'web-chaos': { lane: 'chaos-nightly', idsRepo: 'aurum-web' },
  'api-hostile': { lane: 'chaos-nightly', idsRepo: 'aurum-api' },
  'api-schemathesis': { lane: 'schemathesis', idsRepo: 'aurum-api' },
  'web-layout': { lane: 'layout', idsRepo: 'aurum-web' },
  'web-lab': { lane: 'lab', idsRepo: 'aurum-web' },
  'infra-design': { lane: 'design', idsRepo: 'aurum-web' },
};
const REPOS = ['aurum-web', 'aurum-api', 'aurum-infra', 'aurum-site', 'aurum-engine', 'aurum-gates'];
const RUN_KEYS = ['v', 'lane', 'producer', 'revisions', 'outcome', 'walked', 'seeds'];
const FINDING_KEYS = ['unit', 'rule', 'action', 'band', 'sev', 'replay', 'count', 'file'];
const ID = /^[A-Za-z0-9 _.:/{}@|+-]{1,160}$/;
const SHA = /^[0-9a-f]{40}$/;
const NUMBER = /^\d{1,15}$/;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v, max, min = 1) => Number.isSafeInteger(v) && v >= min && v <= max;
const oneOf =
  (...values) =>
  (v) =>
    values.includes(v);
const hasKeys = (v, required, optional = []) =>
  isObject(v) &&
  required.every((k) => Object.hasOwn(v, k)) &&
  Object.keys(v).every((k) => required.includes(k) || optional.includes(k));

/** The ID list as sets; throws on a list that is not `{ units, rules, actions, cells }` with IDs of the closed pattern. */
export function idSets(list) {
  const kinds = ['units', 'rules', 'actions', 'cells'];
  if (!hasKeys(list, kinds)) throw new Error('the ID list needs exactly units, rules, actions and cells');
  for (const kind of kinds)
    if (!Array.isArray(list[kind]) || !list[kind].every((id) => typeof id === 'string' && ID.test(id)))
      throw new Error(`the ID list has a bad entry under ${kind}`);
  return Object.fromEntries(kinds.map((kind) => [kind, new Set(list[kind])]));
}

/** A number, or an ID from the list, one space and a number (a seed or a width); `none` has no ID. */
function replayOk(replay, ids) {
  if (hasKeys(replay, ['kind']) && replay.kind === 'none') return true;
  if (!hasKeys(replay, ['kind', 'id']) || !oneOf('seed', 'trace', 'cell', 'case', 'screen')(replay.kind)) return false;
  if (typeof replay.id !== 'string' || !ID.test(replay.id)) return false;
  if (NUMBER.test(replay.id)) return true;
  const at = replay.id.lastIndexOf(' ');
  const name = replay.id.slice(0, at);
  return at > 0 && NUMBER.test(replay.id.slice(at + 1)) && (ids.units.has(name) || ids.cells.has(name));
}

function runProblem(run, ids) {
  if (!hasKeys(run, RUN_KEYS)) return 'run-keys';
  if (run.v !== 1) return 'v';
  if (typeof run.producer !== 'string' || !Object.hasOwn(PRODUCERS, run.producer)) return 'producer';
  if (run.lane !== PRODUCERS[run.producer].lane) return 'lane';
  const shas = run.revisions;
  if (!isObject(shas) || !Object.hasOwn(shas, PRODUCERS[run.producer].idsRepo)) return 'revisions';
  if (!Object.entries(shas).every(([repo, sha]) => REPOS.includes(repo) && typeof sha === 'string' && SHA.test(sha)))
    return 'revisions';
  if (!oneOf('complete', 'partial')(run.outcome)) return 'outcome';
  if (!Array.isArray(run.walked) || !run.walked.every((u) => ids.units.has(u))) return 'walked';
  if (!Array.isArray(run.seeds) || !run.seeds.every((s) => isCount(s, Number.MAX_SAFE_INTEGER, 0))) return 'seeds';
  return undefined;
}

function findingProblem(f, ids) {
  if (!hasKeys(f, FINDING_KEYS, ['issue'])) return 'finding-keys';
  if (!ids.units.has(f.unit)) return 'unit';
  if (!ids.rules.has(f.rule)) return 'rule';
  if (f.action !== 'none' && !ids.actions.has(f.action)) return 'action';
  if (!oneOf('phone', 'tablet', 'wide', 'none')(f.band)) return 'band';
  if (!oneOf('sev1', 'sev2', 'sev3')(f.sev)) return 'sev';
  if (!replayOk(f.replay, ids)) return 'replay';
  if (!isCount(f.count, 999_999)) return 'count';
  if (typeof f.file !== 'boolean') return 'file';
  if (Object.hasOwn(f, 'issue') && !isCount(f.issue, 9_999_999)) return 'issue';
  return undefined;
}

/** The first problem of a findings file as `{ line, code }`, or undefined when the whole file is valid. */
export function problemOf(text, list) {
  const ids = idSets(list);
  if (Buffer.byteLength(text) > MAX_BYTES) return { line: 0, code: 'too-big' };
  const lines = text.replace(/\n$/, '').split('\n');
  if (lines.length - 1 > MAX_FINDINGS) return { line: 0, code: 'too-many' };
  for (const [i, line] of lines.entries()) {
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      return { line: i + 1, code: 'json' };
    }
    // Only the line `write` would make: a duplicate key would otherwise carry a text that no check below ever sees.
    if (JSON.stringify(value) !== line) return { line: i + 1, code: 'json' };
    const code = i === 0 ? runProblem(value, ids) : findingProblem(value, ids);
    if (code) return { line: i + 1, code };
  }
  return undefined;
}

/** The file for a run's facts, `{ run, findings }` without `v`; throws the first problem instead of writing half a truth. */
export function render(facts, list) {
  if (!hasKeys(facts, ['run', 'findings']) || !isObject(facts.run) || !Array.isArray(facts.findings))
    throw new Error('the facts need exactly run and findings');
  const text = [{ v: 1, ...facts.run }, ...facts.findings].map((l) => `${JSON.stringify(l)}\n`).join('');
  const bad = problemOf(text, list);
  if (bad) throw new Error(`refused at line ${bad.line}: ${bad.code}`);
  return text;
}
