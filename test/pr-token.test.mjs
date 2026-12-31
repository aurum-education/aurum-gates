import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const dir = '.github/workflows';
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({ file: f, text: readFileSync(`${dir}/${f}`, 'utf8').replace(/^\s*#.*$/gm, '') }));

/** The top-level part of a workflow and its jobs, split at the two-space job keys under `jobs:`. */
function parts(text) {
  const [top, body = ''] = text.split(/^jobs:\n/m);
  const jobs = body.split(/^(?= {2}[\w-]+:\n)/m).map((block) => ({ name: /^ {2}([\w-]+):/.exec(block)?.[1], block }));
  return { top, jobs };
}

// `actions: write` can start any workflow on `main` and re-run old ones, and a job's token is open to the code of every
// package the job installs, so on a pull request only a job that runs nothing but its own shell lines may hold it (iso#4799).
describe('a token that can start workflows', () => {
  const writers = workflows.flatMap(({ file, text }) => {
    const { top, jobs } = parts(text);
    if (!/\bpull_request(_target)?\b/.test(top)) return [];
    // A job's own `permissions:` replaces the workflow's; with neither, the token has the repository's default rights.
    const granted = (part, indent) =>
      new RegExp(`^${indent}permissions:.*\\n(${indent} .*\\n|\\s*\\n)*`, 'm').exec(part)?.[0];
    return jobs
      .filter((j) =>
        /write-all|\bactions['"]?:\s*['"]?write/.test(granted(j.block, '    ') ?? granted(top, '') ?? 'write-all'),
      )
      .map((j) => ({ id: `${file}:${j.name}`, block: j.block }));
  });

  it('is held on a pull request only by the job that cancels older runs, which uses no action and installs nothing', () => {
    assert.deepEqual(
      writers.map((j) => j.id),
      ['pr.yml:supersede'],
    );
    assert.doesNotMatch(writers[0].block, /\buses:|\b(pnpm|npm|npx|yarn|corepack|node)\b/);
  });

  it('is in a hosted job with no needs, so the cancel never waits behind the runs it is for', () => {
    assert.match(writers[0].block, /^ {4}runs-on: ubuntu-/m);
    assert.doesNotMatch(writers[0].block, /^ {4}needs:/m);
  });
});
