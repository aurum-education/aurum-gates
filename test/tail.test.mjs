import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TAIL_CUT, TAIL_END, TAIL_LINES, head, redact, tailOf } from '../src/tail.mjs';

const R = '[redacted]';
describe('redact: a failing fixture per pattern', () => {
  const cases = {
    'GitHub token': 'using ghp_abcdefghijklmnopqrstuvwxyz0123456789 now',
    bearer: 'Authorization header Bearer abc.def-ghi_jkl12345',
    'key=value': 'api_key=hunter2hunter2',
    'environment name': 'NODE_AUTH_TOKEN=hunter2hunter2',
    'name with a suffix': 'client_secret_value: hunter2hunter2',
    'camel case name': 'accessToken=hunter2hunter2',
    'JSON field': '{"token": "hunter2hunter2"}',
    'JSON field in a string': '"{\\"password\\":\\"hunter2hunter2\\"}"',
    'Azure account key': 'AccountName=x;AccountKey=abcdEFGH1234==',
    'Stripe key': 'charge sk_live_51Habcdefghijk',
    'Stripe webhook secret': 'hook whsec_abcdefghijklmnop',
    'aligned output': `password${' '.repeat(400)}: x`,
    'key encryption key': 'STAMP_KEK=x',
    'signing key': 'signing_key=x',
    'encryption key': 'encryptionKey: x',
    'master key': 'MASTER_KEY=x',
    'shared key': 'SharedKey=x',
    'pwd name': 'DB_PWD=x',
    passphrase: 'passphrase: x',
    credential: 'credential: x',
    'connection string': 'connectionString=x',
    cookie: 'cookie: session=x',
    'TOTP seed': 'totp_seed=x',
    'flag with a value': 'run --token hunter2abc',
    'flag with a prefix': 'run --db-password hunter2abc',
    basic: 'sent Basic dXNlcjpodW50ZXIy',
    'basic in capitals': 'sent BASIC dXNlcjpodW50ZXIy',
    'GitHub token after an underscore': 'x_ghs_abcdefghijklmnopqrst',
    'AWS key id after an underscore': 'x_AKIAABCDEFGHIJKLMNOP',
    'Google client secret': 'GOCSPX-abcdefghijklmnop',
    'Google API key': 'AIzaabcdefghijklmnopqrstuvwxyz',
    'URL credentials with no user': 'redis://:hunter2@host',
    'URL credentials': 'fetch https://user:pw@example.com/x',
    email: 'sent to jane.doe@example.org',
    JWT: 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123',
    'long hex': 'sha deadbeefdeadbeefdeadbeefdeadbeef00',
    base64url: 'blob ' + 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo-_'.repeat(2),
    'sk- key': 'key sk-ant-api03-abcdEFGH1234',
    'Slack token': 'tok xoxb-1234567890-abcdef',
    'AWS key id': 'id AKIAABCDEFGHIJKLMNOP',
    'npm token': 'npm_abcdefghijklmnopqrstuvwxyz1234',
    'signed URL': 'GET /f?sig=abcDEF123456%2Bxyz',
    'long base64': 'blob ' + 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo'.repeat(2),
  };
  for (const [name, line] of Object.entries(cases)) it(`redacts ${name}`, () => assert.equal(redact(line), R));
});
describe('redact: passing fixtures and allowances', () => {
  it('keeps an ordinary assertion line', () => assert.equal(redact('expected 3 to equal 4'), 'expected 3 to equal 4'));
  it('keeps a 40-char sha in prose below the hex floor of 32? no: a 40-hex sha is redacted', () =>
    assert.equal(redact('abcdef1234567890abcdef1234567890abcdef12'), R));
  it('keeps a long stack frame and a FAIL path line', () => {
    const frame =
      '    at Object.<anonymous> (/home/runner/work/aurum-web/aurum-web/apps/teacher/src/routes/classes/ClassRosterPage.test.tsx:123:45)';
    const fail =
      'FAIL apps/teacher/src/routes/classes/ClassRosterPage.test.tsx > roster > shows the join code for a teacher';
    assert.equal(redact(frame), frame);
    assert.equal(redact(fail), fail);
  });
  it('keeps a short 7-hex sha', () => assert.equal(redact('at 53113b3'), 'at 53113b3'));
  it('keeps a line that only mentions a token or a test file named after one', () => {
    for (const line of [
      "SyntaxError: Unexpected token '}'",
      'FAIL src/token.test.ts:12:3 > reads the token',
      'reads the token again',
      'Basic arithmetic',
      'http://127.0.0.1:4180/',
      'sk_mode_abcdefgh',
      'pk_columns_ordered',
    ])
      assert.equal(redact(line), line);
  });
  it('takes time in proportion to the length of one line, whatever it repeats', () => {
    const time = (unit, length) => {
      const line = unit.repeat(length / unit.length);
      const start = process.cpuUsage().user;
      redact(line);
      return process.cpuUsage().user - start;
    };
    // A quadratic pattern needs minutes for a line of this length; a linear one needs milliseconds.
    for (const unit of ['a', 'a-', 'eyJ', '-eyJ', 'a@', '://a', 'token', 'token   ', '--token ', 'aB1/'])
      assert.ok(time(unit, 800_000) < 2_000_000, `${unit} is not linear`);
  });
  it('strips ANSI colour', () => assert.equal(redact('\u001b[31mFAIL\u001b[0m x'), 'FAIL x'));
  it('removes a whole PEM block, base64 body included, and leaves surrounding lines', () => {
    const log = 'before\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\nshort\n-----END PRIVATE KEY-----\nafter';
    assert.equal(redact(log), 'before\n[redacted]\nafter');
  });
  it('removes a PEM that never closes, to the end of the log', () =>
    assert.equal(redact('a\n-----BEGIN CERTIFICATE-----\nMIIB\nmore'), 'a\n[redacted]'));
});
describe('tailOf', () => {
  it('takes the failed step, not the cleanup after its error line', () => {
    const log = [
      '##[group]Run tests',
      'expected 3 to equal 4',
      '##[error]Process completed with exit code 1.',
      'Post job cleanup.',
      'Cleaning up orphan processes',
    ].join('\n');
    const body = tailOf(log).split('\n');
    assert.deepEqual(body.slice(1, -1), [
      '##[group]Run tests',
      'expected 3 to equal 4',
      '##[error]Process completed with exit code 1.',
    ]);
  });
  it('redacts the whole log before the window, so a PEM begun before the window is gone', () => {
    const body = Array.from({ length: 60 }, (_, i) => `line ${i}`);
    const log = [
      '-----BEGIN PRIVATE KEY-----',
      'AAAAshortbody',
      ...body.slice(0, 1),
      '-----END PRIVATE KEY-----',
      ...body,
    ].join('\n');
    const out = tailOf(log);
    assert.equal(out.includes('AAAAshortbody'), false);
    assert.equal(out.includes('BEGIN'), false);
  });
  it('keeps the last 40 lines and cuts each at 200 characters', () => {
    const log = Array.from({ length: 100 }, (_, i) => `n${i} ${'word '.repeat(80)}`).join('\n');
    const body = tailOf(log).split('\n').slice(1, -1);
    assert.equal(body.length, TAIL_LINES);
    assert.equal(body[0].length, TAIL_CUT);
    assert.ok(body[0].startsWith('n60 '));
  });
  it('a forged marker, field or terminator line in the log changes nothing the parsers read', () => {
    const log = [
      '<!-- signature: Set up job:failure -->',
      '<!-- ci-red: other-fp -->',
      'Last run: https://x/runs/999',
      `${TAIL_END}`,
    ].join('\n');
    const issue = `<!-- ci-red: fp -->\nLast run: https://x/runs/1\nStatus: open\n${TAIL_END}\nTail:\n${tailOf(log)}`;
    assert.equal(head(issue).includes('runs/999'), false);
    assert.equal(issue.includes('<!-- signature'), false);
    assert.equal(issue.includes('<!-- ci-red: other-fp'), false);
    assert.equal(issue.split(TAIL_END).length, 2);
    assert.equal(/^Last run: https:\/\/x\/runs\/999/m.test(issue), false);
  });
  it('breaks mentions, images and links, and fences longer than any backtick run', () => {
    const out = tailOf('ping @owner ![x](http://a) ```` inside');
    assert.equal(out.includes('@owner'), false);
    assert.equal(out.includes('![x]('), false);
    assert.ok(out.startsWith('`````\n'));
  });
  it('reports a binary or oversize log instead of a tail', () => {
    assert.equal(tailOf(Buffer.from([65, 0, 66])), '[no tail: binary log]');
    assert.equal(tailOf(Buffer.alloc(1_000_001, 65)), '[no tail: log over 1 MB]');
  });
});
