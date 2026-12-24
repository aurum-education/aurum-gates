// DS-133 §4.4a: the redacted tail of a failed step's log for the `ci-red` issue. Pure. The first control is that CI runs
// synthetic fixtures only and a workflow must be named in `ci-red.tailOn`; this redactor is the second line.
// Order is fixed: strip ANSI, redact the whole log, take the last lines, cut each line, neutralise, fence.
export const TAIL_LINES = 40;
export const TAIL_CUT = 200;
export const TAIL_MAX_BYTES = 1_000_000;
export const TAIL_END = '<!-- tail -->';
// A workflow that touches a deployed environment can never be named in `tailOn`.
export const TAIL_NEVER =
  /^(synthetics|ops-|diagnostics|journey-|browser-smoke|demo-check|release|deploy|spasync|promote|rollback|failover|keymaint)/;
// A workflow with an OIDC token or an environment reaches a deployed system whatever its name.
export const TAIL_NEVER_YAML = /^\s*(id-token|environment)\s*:/m;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const PEM = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
// Names whose value is a secret, with any prefix (`DB_`), suffix (`_value`) or case.
const NAMES = [
  '(?:api|access|account|private|signing|encryption|master|shared)[_-]?key',
  'kek|secret|token|password|passwd|passphrase|pwd|credentials?|authorization|cookie',
  'connection[_-]?string|totp[_-]?seed',
].join('|');
// The bounds on name characters keep a very long line linear.
const NAMED = new RegExp(`(?:${NAMES})[\\w-]{0,40}[\\\\"'\\]]{0,4}\\s*[:=]\\s*\\S`, 'i');
const LINE_PATTERNS = [
  /(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20,}/, // GitHub tokens
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b[Bb]asic\s+(?=[A-Za-z0-9+/]*(?:[a-z][A-Z]|[0-9=]))[A-Za-z0-9+/]{8,}/, // base64, not a word
  // A named value: `NODE_AUTH_TOKEN=x`, `accessToken: x`, `"token": "x"`, and the same inside a JSON string.
  NAMED,
  new RegExp(`--[\\w-]{0,40}(?:${NAMES})[\\w-]{0,40}\\s+\\S`, 'i'), // `--token x` in an echoed command line
  /:\/\/[^\s/:@]*:[^\s/@]+@/, // URL with credentials, the user may be empty
  /[A-Za-z0-9._%+-]@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, // email
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/, // JWT
  /\b[0-9a-f]{32,}\b/i, // long hex
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{10,}/, // API keys with a prefix
  /(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9+/=]{8,}/, // Stripe
  /GOCSPX-[A-Za-z0-9_-]{10,}|AIza[A-Za-z0-9_-]{20,}/, // Google client secret and API key
  /xox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /(?:AKIA|ASIA)[A-Z0-9]{12,}/, // AWS
  /npm_[A-Za-z0-9]{20,}/, // npm
  /\b(?:sig|signature|sv|se)=[A-Za-z0-9%+/=_-]{8,}/i, // signed URL query
];
const FIELD_LINE =
  /^(Last run|Last red|Red since|Red runs|Head sha|Failed job|Failed steps|Annotations|Status|Signature|Tail):/i;

// A long run of base64 or base64url characters that mixes upper, lower and digits and is not mostly path slashes:
// a stack frame or a `FAIL path > name` line is long too, and the tail exists to show those.
const BLOB = /[A-Za-z0-9+/_-]{60,}={0,2}/g;
const looksLikeSecret = (run) =>
  /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run) && (run.match(/\//g) ?? []).length < run.length / 10;
const hasBlob = (line) => (line.match(BLOB) ?? []).some(looksLikeSecret);

/** Redacts a whole step log: a PEM block disappears in full, any line matching a pattern becomes `[redacted]`. */
export function redact(log) {
  const text = String(log).replace(ANSI, '').replace(PEM, '[redacted]');
  return text
    .split(/\r?\n/)
    .map((l) => (LINE_PATTERNS.some((rx) => rx.test(l)) || hasBlob(l) ? '[redacted]' : l))
    .join('\n');
}

/** The log of a job up to and including its first `##[error]` line: the failed step, not the cleanup after it. */
export function failedPart(log) {
  const lines = String(log).split('\n');
  const at = lines.findIndex((l) => l.includes('##[error]'));
  return at < 0 ? String(log) : lines.slice(0, at + 1).join('\n');
}

/** A fenced block, safe in an issue body: no marker, field, mention, image or link survives from the log. */
export function tailOf(log) {
  const raw = Buffer.isBuffer(log) ? log : Buffer.from(String(log ?? ''));
  if (raw.length > TAIL_MAX_BYTES) return '[no tail: log over 1 MB]';
  if (raw.includes(0)) return '[no tail: binary log]';
  const lines = redact(failedPart(raw.toString('utf8')))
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
