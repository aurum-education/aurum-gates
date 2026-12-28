// The `aurum-gates` command (DS-059 §4.1). Exit codes: 0 clean (or findings in `report`), 1 findings, 2 the gate could
// not run (a bad command, an unknown gate, a crash, a missing or broken file).
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EXIT_BROKEN, EXIT_FINDINGS, GATES_FILE, countFailures, finish, modeOf, readJson, runGate } from './gate.mjs';
import { GATES } from './gates/index.mjs';
import { run as runEvidence } from './evidence.mjs';
import { IDS_FILE, MAX_BYTES, problemOf, render } from './findings.mjs';
import { flakeRecords, readDir } from './flakes.mjs';
import { githubApi, hunt } from './hunt.mjs';
import { LEDGER_FILE, initLedger, readLedger, verdict } from './ledger.mjs';
import { run as runProbe } from './probe.mjs';
import { run as runProof } from './proof.mjs';
import { run as runGuard } from './guard.mjs';
import { readConfig, readTransient, sweepFailures } from './ci-red.mjs';
import { relay } from './rerun-relay.mjs';
import { nightlyGreen, nightlyIssue } from './nightly.mjs';
import { fileIssues, scan } from './sast.mjs';
import { initBaseline, tighten } from './tighten.mjs';

const USAGE = `usage: aurum-gates run <gate> | tighten <gate> | init <gate> | pr-evidence [--all] | sast-issues | report-failure | rerun-relay | nightly-issue --fingerprint <slug> (--title <text> [--detail <text>] | --green) | flake-hunt --repo <owner/name> [--days <n>] [--workflow <file>] [--dry-run] [--init-ledger] | regression-proof --test <path>::<name> [--base <ref>] [--runner vitest|playwright] | flake-probe [--base <ref>] [--runner vitest|playwright] [--cap <n>] [--grep-invert <re>] | flake-record --repo <r> --sha <s> --run <url> <firstDir> <lastDir> | findings check <file> [--ids <file>] | findings write --in <facts.json> --out <file> [--ids <file>] | baseline-guard [--base <ref>] [--report=<label>] [--config <module>]`;

/** Whether quality/gates.json lists the gate. A missing file or entry is false; an unreadable file still throws. */
const hasEntry = (root, gate) => existsSync(join(root, GATES_FILE)) && Object.hasOwn(readJson(root, GATES_FILE), gate);

const broken = (message) => ({
  code: EXIT_BROKEN,
  summary: `aurum-gates ✗ ${message}`,
  text: `aurum-gates ✗ ${message}\n  ${USAGE}`,
});

/** Runs one command and returns its result without printing or exiting; `gates` is the registry (tests pass their own). */
export async function main(argv, { root = process.cwd(), gates = GATES, hunter, runner } = {}) {
  const [command, name, ...rest] = argv;
  if (command === 'baseline-guard') {
    const args = argv.slice(1);
    const at = args.indexOf('--config');
    if (at < 0) return runGuard(root, args);
    // A repo that watches more files names its config module; a missing module or export is a gate that cannot run.
    try {
      const file = resolve(root, args[at + 1] ?? '');
      const { config } = await import(pathToFileURL(file).href);
      if (!config) throw new Error('the module has no `config` export');
      return runGuard(root, [...args.slice(0, at), ...args.slice(at + 2)], config, relative(root, file));
    } catch (error) {
      return broken(`baseline-guard --config: ${error.message}`);
    }
  }
  if (command === 'flake-record') {
    const args = argv.slice(1);
    const opt = (n) => args[args.indexOf(`--${n}`) + 1];
    const dirs = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
    if (dirs.length !== 2 || !['repo', 'sha', 'run'].every((n) => args.includes(`--${n}`) && opt(n)))
      return broken('flake-record needs --repo, --sha, --run and two report directories');
    const [first, last] = dirs.map(readDir);
    if (!last.files) return broken(`flake-record: no JUnit report under ${dirs[1]}`);
    const records = flakeRecords({ repo: opt('repo'), sha: opt('sha'), run: opt('run'), first, last });
    const summary = `aurum-gates flake-record: ${records.length} record(s)`;
    return { code: 0, summary, text: [...records.map((r) => JSON.stringify(r)), summary].join('\n') };
  }
  if (command === 'findings') {
    const args = argv.slice(2);
    const opt = (n) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
    const files = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
    if (name === 'check' ? files.length !== 1 : name !== 'write' || !opt('in') || !opt('out'))
      return broken('findings needs `check <file>` or `write --in <facts.json> --out <file>`');
    try {
      const at = (f) => relative(root, resolve(root, f)); // an absolute path works too
      const ids = readJson(root, at(opt('ids') ?? IDS_FILE));
      if (name === 'write') {
        const text = render(readJson(root, at(opt('in'))), ids);
        const out = resolve(root, opt('out'));
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, text);
        const summary = `findings: ${text.split('\n').length - 2} finding(s) written`;
        return { code: 0, summary, text: summary };
      }
      const path = resolve(root, files[0]);
      const bad =
        statSync(path).size > MAX_BYTES ? { line: 0, code: 'too-big' } : problemOf(readFileSync(path, 'utf8'), ids);
      const summary = bad ? `findings ✗ line ${bad.line}: ${bad.code}` : 'findings: valid';
      return { code: bad ? EXIT_FINDINGS : 0, summary, text: summary };
    } catch (error) {
      return broken(`findings: ${error.message}`);
    }
  }
  if (command === 'sast-issues') {
    try {
      const repo = process.env.GITHUB_REPOSITORY;
      if (!repo) throw new Error('GITHUB_REPOSITORY is not set');
      const run =
        process.env.GITHUB_RUN_ID &&
        `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`;
      const lines = fileIssues({ findings: scan(root), repo, runUrl: run });
      const summary = `sast-issues: ${lines.filter((l) => l.startsWith('opened')).length} opened, ${lines.filter((l) => l.startsWith('deferred')).length} deferred.`;
      return { code: 0, summary, text: [...lines, summary].join('\n') };
    } catch (error) {
      return broken(`sast-issues: ${error.message}`);
    }
  }
  if (command === 'nightly-issue') {
    const args = argv.slice(1);
    const opt = (n) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
    const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id, GITHUB_SERVER_URL: server } = process.env;
    if (!token || !repo || !id) return broken('nightly-issue needs GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_RUN_ID');
    try {
      const common = {
        gh: hunter ?? githubApi(token),
        repo,
        fp: opt('fingerprint'),
        run: `${server ?? 'https://github.com'}/${repo}/actions/runs/${id}`,
      };
      const line = args.includes('--green')
        ? await nightlyGreen(common)
        : await nightlyIssue({ ...common, title: opt('title'), detail: opt('detail') });
      return { code: 0, summary: `nightly-issue: ${line}`, text: `nightly-issue: ${line}` };
    } catch (error) {
      return broken(`nightly-issue: ${error.message}`);
    }
  }
  if (command === 'report-failure') {
    const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId } = process.env;
    if (!token || !repo || !runId)
      return broken('report-failure needs GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_RUN_ID');
    try {
      // A broken table must not stop the one job that files "CI is red": the filer runs on the built-in set, rerun off.
      let tableError;
      let transient;
      try {
        transient = readTransient(root);
      } catch (error) {
        tableError = error.message;
      }
      const config = readConfig(root);
      const { lines, errors = [] } = await sweepFailures({
        gh: hunter ?? githubApi(token),
        repo,
        runId,
        config: tableError ? { ...config, rerun: false } : { ...config, transient },
      });
      if (tableError)
        // A warning, not a failure: a failed sweep is repeated, and this table does not change until someone edits it.
        lines.push(`::warning::quality/transient.json is invalid, built-in signatures only, rerun off: ${tableError}`);
      // A run that could not be read fails the sweep, so the next one covers this window again.
      lines.push(...errors);
      // A workflow command counts only at the start of its line.
      const text = lines.map((l) => (l.startsWith('::') ? l : `report-failure: ${l}`)).join('\n');
      if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `### report-failure\n${lines.map((l) => `- ${l}`).join('\n')}\n`,
        );
      return { code: errors.length ? 1 : 0, summary: text, text };
    } catch (error) {
      return broken(`report-failure: ${error.message}`);
    }
  }
  if (command === 'rerun-relay') {
    const {
      GITHUB_TOKEN: token,
      RERUN_TOKEN: rerunToken,
      GITHUB_REPOSITORY: repo,
      GITHUB_EVENT_PATH: eventPath,
    } = process.env;
    if (!token || !repo || !eventPath)
      return broken('rerun-relay needs GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_EVENT_PATH');
    try {
      const config = readConfig(root);
      const lines = await relay({
        gh: hunter ?? githubApi(token),
        ghRerun: hunter ?? (rerunToken ? githubApi(rerunToken) : undefined),
        repo,
        event: JSON.parse(readFileSync(eventPath, 'utf8')),
        enabled: config.mode !== 'off' && config.rerun,
      });
      const text = lines.map((l) => `rerun-relay: ${l}`).join('\n');
      return { code: 0, summary: text, text };
    } catch (error) {
      return broken(`rerun-relay: ${error.message}`);
    }
  }
  if (command === 'flake-hunt') {
    const args = argv.slice(1);
    const opt = (n) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
    const token = process.env.GITHUB_TOKEN;
    if (!args.includes('--repo') || !opt('repo') || !token) return broken('flake-hunt needs --repo and GITHUB_TOKEN');
    const gh = hunter ?? githubApi(token);
    const days = Number(opt('days') ?? 3);
    if (!(days > 0)) return broken('flake-hunt --days must be a positive number');
    const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
    const stats = await hunt({
      gh,
      repo: opt('repo'),
      workflow: opt('workflow'),
      since,
      dryRun: args.includes('--dry-run'),
    });
    const summary = `aurum-gates flake-hunt: ${stats.reruns} rerun-passed run(s) of ${stats.runs}, ${stats.tests} flaky test(s), ${stats.filed.length} new issue(s), ${stats.existing} already open, ${stats.infra} infra-only, ${stats.noReport} without reports`;
    const lines = [...stats.filed, ...stats.tooLarge.map((run) => `report over the read limit, not compared: ${run}`)];
    let code = stats.tooLarge.length ? EXIT_FINDINGS : 0;
    try {
      if (args.includes('--init-ledger') && !args.includes('--dry-run')) {
        const n = initLedger({ root, found: stats.found });
        lines.push(n < 0 ? `${LEDGER_FILE} exists: left as it is.` : `${LEDGER_FILE} written with ${n} test(s).`);
      }
      const ledger = readLedger(root);
      if (ledger) {
        // The nightly is red for a flake the ledger lacks and for a ledger test past the SLO (DS-059 §4.4); report mode only says so.
        const v = verdict({ ledger, found: stats.found, open: stats.open, now: new Date().toISOString() });
        const mode = hasEntry(root, 'flake-hunt') ? modeOf(root, 'flake-hunt') : 'report'; // a repo that has not added the gate yet is in report
        lines.push(
          ...v.unlisted.map((t) => `not in the ledger: ${t}`),
          ...v.overdue.map((t) => `past 2 school days: ${t}`),
        );
        if ((v.unlisted.length || v.overdue.length) && mode !== 'report') code = EXIT_FINDINGS;
      }
    } catch (error) {
      return broken(`flake-hunt ledger: ${error.message}`);
    }
    return { code, summary, text: [...lines, summary].join('\n') };
  }
  if (command === 'flake-probe') return runProbe(root, argv.slice(1), { exec: runner });
  if (command === 'regression-proof') return runProof(root, argv.slice(1), { runTest: runner });
  if (command === 'pr-evidence') return runEvidence(root, argv.slice(1));
  if (command !== 'run' && command !== 'tighten' && command !== 'init')
    return broken(command ? `unknown command "${command}"` : 'no command');
  const gate = name && Object.hasOwn(gates, name) ? gates[name] : undefined;
  if (!gate) return broken(`unknown gate "${name ?? ''}" (known: ${Object.keys(gates).join(', ') || 'none yet'})`);
  if (command === 'init')
    return runGate({
      gate: name,
      root,
      rules: gate.rules,
      check: async () => {
        const wrote = initBaseline({ root, baselineFile: gate.baseline, found: await gate.find({ root }) });
        console.log(wrote ? `${gate.baseline} written.` : `${gate.baseline} exists: left as it is (use tighten).`);
        return [];
      },
    });
  if (command === 'tighten')
    return runGate({
      gate: name,
      root,
      rules: gate.rules,
      check: async () => {
        const changed = tighten({ root, baselineFile: gate.baseline, found: await gate.find({ root }) });
        console.log(changed ? `${gate.baseline} lowered.` : `${gate.baseline} is already as low as it can be.`);
        return [];
      },
    });
  const report = rest.includes('--report');
  return runGate({
    gate: name,
    root,
    rules: gate.rules,
    check: async ({ root: r, mode }) => {
      const found = await gate.find({ root: r });
      if (gate.summary && process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${name}\n${gate.summary(found)}\n`);
      const failures = countFailures({ root: r, mode, baselineFile: gate.baseline, found });
      // A rule marked reportOnly (a WARNING) is shown in every mode and never fails.
      return failures.map((f) => (report || gate.rules[f.rule]?.reportOnly ? { ...f, mode: 'report' } : f));
    },
  });
}

export async function cli(argv) {
  finish(await main(argv));
}
