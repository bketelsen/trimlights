// Tests for the browser harness teardown. They check the rule that keeps a removed
// profile from reappearing: the run waits for the browser's whole process group to
// exit before it removes the owned temp root, on success and on failure.
//
//   cd web && node --test browser-tests/cleanup.test.mjs
//
// The end-to-end cases run the real harness twice in a fresh, isolated TMPDIR: once
// to success and once with TLBT_FORCE_FAILURE, so a failed run is covered with the
// browser and vite already allocated. TLBT_CLEANUP_MODULE points the unit cases at
// another cleanup module, so a mutated copy without the exit wait shows them failing.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const modulePath = process.env.TLBT_CLEANUP_MODULE ?? './cleanup.mjs';
const cleanup = await import(modulePath);
const realModule = !process.env.TLBT_CLEANUP_MODULE;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const testRoot = () => mkdtempSync(join(tmpdir(), 'tlbt-test-'));

// writerThenExit writes into its profile after a delay and then exits on its own, as
// a browser finishing a shutdown does.
function writerThenExit(profile, writeAfter = 400) {
  const source = `
    const fs = require('node:fs');
    setTimeout(() => {
      fs.mkdirSync(${JSON.stringify(profile)}, { recursive: true });
      fs.writeFileSync(${JSON.stringify(join(profile, 'Preferences'))}, 'late write');
      process.exit(0);
    }, ${writeAfter});
  `;
  return spawn(process.execPath, ['-e', source], { stdio: 'ignore', detached: true });
}

// writerAfterSignal writes into its profile only after it is asked to stop, as a
// browser child flushing its state during shutdown does.
function writerAfterSignal(profile, writeAfter = 300) {
  const source = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => setTimeout(() => {
      fs.mkdirSync(${JSON.stringify(profile)}, { recursive: true });
      fs.writeFileSync(${JSON.stringify(join(profile, 'Preferences'))}, 'late write');
      process.exit(0);
    }, ${writeAfter}));
    setInterval(() => {}, 1000);
  `;
  return spawn(process.execPath, ['-e', source], { stdio: 'ignore', detached: true });
}

const exited = (proc) =>
  new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once('exit', resolve);
  });

const entriesOf = (root) => (existsSync(root) ? readdirSync(root, { recursive: true }) : []);

// processesUsing finds any process that still carries this run's TMPDIR, which is
// how a leaked browser or vite child shows up after the harness exits.
function processesUsing(root) {
  const found = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, 'utf8');
      const environ = readFileSync(`/proc/${entry}/environ`, 'utf8');
      if (cmdline.includes(root) || environ.includes(`TMPDIR=${root}`)) found.push(Number(entry));
    } catch {
      /* the process ended, or its environ is not readable */
    }
  }
  return found;
}

describe('cleanup primitives', () => {
  it('counts the browser group alive until its last child exits', async () => {
    const proc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 400)'], {
      stdio: 'ignore',
      detached: true,
    });
    assert.equal(cleanup.groupAlive(proc.pid), true, 'a running group is alive');
    assert.equal(await cleanup.waitGroupExit(proc.pid, 5000), true, 'the group exit is seen');
    assert.equal(cleanup.groupAlive(proc.pid), false, 'an exited group is not alive');
  });

  it('waits for the browser group before it removes the profile', async () => {
    const root = testRoot();
    const profile = join(root, 'profile');
    mkdirSync(profile, { recursive: true });
    const browser = writerThenExit(profile);
    await delay(150);
    // The browser closes by itself, so only the exit wait can order the late write
    // before the removal. Without that wait this returns first and the write is lost.
    await cleanup.stopBrowser({ pid: browser.pid, kill: () => {} }, null, { exitTimeout: 5000 });
    const stillRunning = cleanup.groupAlive(browser.pid);
    const wroteBeforeReturn = existsSync(join(profile, 'Preferences'));
    await exited(browser);
    rmSync(root, { recursive: true, force: true });
    assert.equal(stillRunning, false, 'stopBrowser returns after the group exited');
    assert.equal(
      wroteBeforeReturn,
      true,
      'stopBrowser returns only after the group finished writing',
    );
  });

  it('recreates a profile removed before the group exit, and keeps one removed after it', async () => {
    const trial = async (order) => {
      const root = testRoot();
      const profile = join(root, 'profile');
      mkdirSync(profile, { recursive: true });
      writeFileSync(join(profile, 'Preferences'), 'saved');
      const browser = writerAfterSignal(profile);
      await delay(200);
      cleanup.killGroup(browser.pid, 'SIGTERM');
      if (order === 'remove-then-wait') {
        rmSync(root, { recursive: true, force: true });
        await exited(browser);
      } else {
        await exited(browser);
        rmSync(root, { recursive: true, force: true });
      }
      await delay(100);
      const reappeared = existsSync(root);
      const entries = entriesOf(root);
      rmSync(root, { recursive: true, force: true });
      return { reappeared, entries };
    };

    const beforeExit = await trial('remove-then-wait');
    const afterExit = await trial('wait-then-remove');
    assert.equal(beforeExit.reappeared, true, 'removing first lets the child recreate the path');
    assert.equal(afterExit.reappeared, false, 'removing after the exit leaves nothing behind');
  });
});

describe(
  'harness runs',
  { skip: !realModule && 'runs the real harness only for its own module' },
  () => {
    const runHarness = (env) => {
      const root = mkdtempSync(join(tmpdir(), 'tlbt-e2e-'));
      const evidence = mkdtempSync(join(tmpdir(), 'tlbt-evidence-'));
      let result;
      try {
        const stdout = execFileSync(process.execPath, [join(here, 'run.mjs')], {
          encoding: 'utf8',
          cwd: join(here, '..'),
          env: { ...process.env, TMPDIR: root, EVIDENCE_DIR: evidence, ...env },
          timeout: 240000,
          stdio: 'pipe',
        });
        result = { status: 0, stdout, stderr: '' };
      } catch (error) {
        result = {
          status: error.status ?? 1,
          stdout: error.stdout ?? '',
          stderr: error.stderr ?? '',
        };
      }
      addCleanup(() => rmSync(evidence, { recursive: true, force: true }));
      addCleanup(() => rmSync(root, { recursive: true, force: true }));
      return { ...result, root };
    };

    const tempDirs = [];
    const addCleanup = (fn) => tempDirs.push(fn);
    after(() => {
      for (const fn of tempDirs) fn();
    });

    it('leaves no owned profile, browser process or vite fixture after a successful run', () => {
      const { status, stdout, root } = runHarness({});
      assert.equal(status, 0, `the harness failed:\n${stdout}`);
      assert.match(stdout, /removed: true/, 'the harness reports the owned root removed');
      assert.deepEqual(entriesOf(root), [], 'the isolated TMPDIR is empty afterwards');
      assert.deepEqual(processesUsing(root), [], 'no process of the run is still running');
    });

    it('does the same when the run fails with the browser and vite already up', () => {
      const { status, stdout, stderr, root } = runHarness({ TLBT_FORCE_FAILURE: '1' });
      assert.equal(status, 1, `the forced failure fails the run:\n${stdout}${stderr}`);
      assert.match(stderr, /the run failed on request/, 'the run failure is reported');
      assert.deepEqual(entriesOf(root), [], 'the failed run leaves its isolated TMPDIR empty');
      assert.deepEqual(processesUsing(root), [], 'no process of the failed run is still running');
    });
  },
);
