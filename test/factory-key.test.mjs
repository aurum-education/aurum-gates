import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

describe('the factory App key (RB-064)', () => {
  it('is read only by jobs of the main-only `factory` environment, never by a pull_request workflow', () => {
    const dir = '.github/workflows';
    for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && f !== 'report-failure.yml')) {
      const text = readFileSync(`${dir}/${file}`, 'utf8');
      for (const job of text.split(/^(?= {2}[\w-]+:\n)/m).filter((j) => j.includes('secrets.FACTORY_APP_KEY'))) {
        assert.match(job, /^ {4}environment: factory\b/m, file);
        assert.doesNotMatch(text, /^ {2}pull_request:/m, file);
      }
    }
  });
});
