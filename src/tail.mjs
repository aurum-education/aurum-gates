// DS-133 §4.4a: the redacted tail of a failed step's log for the `ci-red` issue. Pure. The first control is that CI runs
// synthetic fixtures only and a workflow must be named in `ci-red.tailOn`; this redactor is the second line.
// Order is fixed: strip ANSI, redact the whole log, take the last lines, cut each line, neutralise, fence.
export const TAIL_LINES = 40;
export const TAIL_CUT = 200;
export const TAIL_MAX_BYTES = 1_000_000;
export const TAIL_END = '<!-- tail -->';
// A workflow that touches a deployed environment can never be named in `tailOn`.
export const TAIL_NEVER = /^(synthetics|ops-|diagnostics|journey-|browser-smoke|demo-check)/;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const PEM = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const LINE_PATTERNS = [
  /\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20,}/, // GitHub tokens
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:api[_-]?key|secret|token|password|passwd|authorization)\b\s*[:=]\s*\S+/i,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i, // URL with credentials
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, // email
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/, // JWT
  /\b[0-9a-f]{32,}\b/i, // long hex
  /[A-Za-z0-9+/]{60,}={0,2}/, // long base64
];
const FIELD_LINE =
  /^(Last run|Last red|Red since|Red runs|Head sha|Failed job|Failed steps|Annotations|Status|Signature|Tail):/i;

/** Redacts a whole step log: a PEM block disappears in full, any line matching a pattern becomes `[redacted]`. */
export function redact(log) {
  const text = String(log).replace(ANSI, '').replace(PEM, '[redacted]');
  return text
    .split(/\r?\n/)
    .map((l) => (LINE_PATTERNS.some((rx) => rx.test(l)) ? '[redacted]' : l))
    .join('\n');
}

/** A fenced block, safe in an issue body: no marker, field, mention, image or link survives from the log. */
export function tailOf(log) {
  const raw = Buffer.isBuffer(log) ? log : Buffer.from(String(log ?? ''));
  if (raw.length > TAIL_MAX_BYTES) return '[no tail: log over 1 MB]';
  if (raw.includes(0)) return '[no tail: binary log]';
  const lines = redact(raw.toString('utf8'))
    .split('\n')
    .filter((l, i, all) => !(i === all.length - 1 && l === ''))
    .slice(-TAIL_LINES)
    .map((l) => l.slice(0, TAIL_CUT))
    .map((l) => l.replaceAll('<!--', '<!&#45;-').replaceAll('-->', '-&#45;->'))
    .map((l) => l.replaceAll('@', '@\u200b').replaceAll('![', '!\u200b[').replaceAll('](', ']\u200b('))
    .map((l) => (FIELD_LINE.test(l) ? `\u200b${l}` : l));
  const longest = Math.max(0, ...lines.flatMap((l) => (l.match(/`+/g) ?? []).map((m) => m.length)));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${lines.join('\n')}\n${fence}`;
}

/** The part of an issue body the parsers read: everything before the tail terminator. */
export const head = (body) => String(body ?? '').split(`\n${TAIL_END}`, 1)[0];
