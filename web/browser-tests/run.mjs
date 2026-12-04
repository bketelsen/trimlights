// Runs the unsaved-edit (beforeunload) characterization in a real headless Chromium
// and prints one state matrix per editor. It needs no package beyond the repo's own
// devDependencies: vite serves browser-tests/harness.html, and the driver speaks the
// DevTools protocol over Node's built-in WebSocket.
//
//   cd web && node browser-tests/run.mjs
//
// EVIDENCE_DIR sets where the JSON evidence lands (default: a temp directory).
// CHROMIUM sets the browser binary (default: chromium).
// TLBT_FORCE_FAILURE=1 throws once the browser and vite are up, so a test can prove
// the cleanup of a failed run with resources already allocated.
//
// Every temporary path of a run (the browser profile, the browser's own temp entries
// and the vite cache) lives under one temp root that this run owns. Cleanup runs on
// success and on failure: it asks the browser to close, waits for that browser's
// whole process group to exit, closes the vite server, and only then removes the
// owned root. A profile removed while a Chromium child still ran could be recreated
// after removal, so removal never comes before the exit wait. No other profile or
// shared temp entry is read or removed.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { createServer } from 'vite';
import { createOwnedRoot, delay, groupAlive, portRefused, stopBrowser } from './cleanup.mjs';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const chromium = process.env.CHROMIUM ?? 'chromium';
const evidenceDir = process.env.EVIDENCE_DIR ?? join(tmpdir(), 'trimlights-beforeunload');

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

async function until(check, what, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let last = null;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
    await delay(100);
  }
}

class Session {
  constructor(socket) {
    this.socket = socket;
    this.pending = new Map();
    this.next = 0;
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      if (message.error) call.reject(new Error(`${message.error.message} (${message.error.code})`));
      else call.resolve(message.result);
    });
  }
  static async open(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error(`cannot open ${url}`)), {
        once: true,
      });
    });
    return new Session(socket);
  }
  send(method, params = {}) {
    const id = ++this.next;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      throw new Error(`page evaluation failed: ${detail}`);
    }
    return result.result.value;
  }
}

const failures = [];
const check = (passed, what) => {
  if (!passed) failures.push(what);
  return passed;
};
const matrix = {};

async function main() {
  const version = execFileSync(chromium, ['--version'], { encoding: 'utf8' }).trim();
  // Everything this run may create lives under this one directory.
  const ownedRoot = createOwnedRoot();
  const profile = join(ownedRoot, 'profile');
  // Chromium keeps its own temp entries (shared memory, singleton socket) in TMPDIR;
  // point that at the owned root so none of them lands in the shared temp directory.
  const chromiumTmp = ownedRoot;
  const debugPort = await freePort();
  let server = null;
  let vitePort = 0;
  let browser = null;
  let session = null;
  let spawnError = null;
  let runError = null;
  const cleanupProblems = [];

  try {
    server = await createServer({
      root: web,
      configFile: false,
      logLevel: 'error',
      esbuild: { jsx: 'automatic' },
      // Keep the vite cache in the owned root, not in the repository.
      cacheDir: join(ownedRoot, 'vite-cache'),
      server: { host: '127.0.0.1', port: await freePort(), strictPort: true },
    });
    await server.listen();
    vitePort = server.httpServer.address().port;
    const base = server.resolvedUrls.local[0];
    browser = spawn(
      chromium,
      [
        '--headless',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,900',
        'about:blank',
      ],
      // A detached browser leads its own process group, so cleanup can wait for
      // every child it starts, not only the browser process.
      { stdio: 'ignore', detached: true, env: { ...process.env, TMPDIR: chromiumTmp } },
    );
    browser.on('error', (error) => {
      spawnError = error;
    });
    // A browser that cannot start reports it at once, so a bad CHROMIUM path fails
    // fast instead of at the discovery timeout.
    await delay(50);
    if (spawnError) throw spawnError;
    const target = await until(() => {
      if (spawnError) throw spawnError;
      return fetch(`http://127.0.0.1:${debugPort}/json/list`).then((response) =>
        response
          .json()
          .then((targets) => targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)),
      );
    }, 'a Chromium page target');
    session = await Session.open(target.webSocketDebuggerUrl);
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    const url = `${base}browser-tests/harness.html`;
    await session.send('Page.navigate', { url });
    await until(() => session.evaluate('!!window.__harness'), 'the harness page');
    if (process.env.TLBT_FORCE_FAILURE)
      throw new Error('the run failed on request (TLBT_FORCE_FAILURE)');

    for (const editor of ['house', 'patterns', 'schedule']) {
      const labels = await session.evaluate(`window.__harness.labels.${editor}`);
      const marker = await session.evaluate(`window.__harness.mountedMarker.${editor}`);
      const state = {};

      await session.evaluate(`window.__harness.mount('${editor}')`);
      let probe = await session.evaluate('window.__harness.probe()');
      check(probe.text.includes(marker), `${editor}: the mounted editor renders ${marker}`);
      check(!probe.cancelled, `${editor}: a clean editor does not cancel beforeunload`);
      state.clean = { cancelled: probe.cancelled, mounted: probe.text.includes(marker) };

      await session.evaluate(`window.__harness.makeDirty('${editor}')`);
      probe = await session.evaluate('window.__harness.probe()');
      check(probe.text.includes(labels.dirty), `${editor}: the editor shows ${labels.dirty}`);
      check(probe.cancelled, `${editor}: a dirty editor cancels beforeunload`);
      state.dirty = { cancelled: probe.cancelled, label: probe.text.includes(labels.dirty) };

      await session.evaluate(`window.__harness.save('${editor}')`);
      probe = await session.evaluate('window.__harness.probe()');
      check(probe.text.includes(labels.saved), `${editor}: the save shows ${labels.saved}`);
      check(!probe.cancelled, `${editor}: a successful save removes the warning`);
      state.saved = { cancelled: probe.cancelled, notice: probe.text.includes(labels.saved) };

      await session.evaluate(`window.__harness.mount('${editor}')`);
      await session.evaluate(`window.__harness.makeDirty('${editor}')`);
      const beforeUnmount = await session.evaluate('window.__harness.probe()');
      check(beforeUnmount.cancelled, `${editor}: the dirty editor cancels before unmounting`);
      await session.evaluate('window.__harness.unmount()');
      probe = await session.evaluate('window.__harness.probe()');
      check(!probe.text.includes(labels.dirty), `${editor}: unmounting removes the editor`);
      check(!probe.cancelled, `${editor}: unmounting while dirty removes the warning`);
      state.unmounted = {
        cancelledBeforeUnmount: beforeUnmount.cancelled,
        cancelled: probe.cancelled,
        editorGone: !probe.text.includes(labels.dirty),
      };

      const unexpected = await session.evaluate('window.__harness.unexpected');
      const errors = await session.evaluate('window.__harness.errors');
      check(unexpected.length === 0, `${editor}: the harness served every request (${unexpected})`);
      check(errors.length === 0, `${editor}: no editor error callback fired (${errors})`);
      state.unexpected = unexpected;
      state.errors = errors;
      matrix[editor] = state;
    }
  } catch (error) {
    runError = error;
  } finally {
    // Cleanup always runs, including when anything above threw before its try.
    try {
      await stopBrowser(browser, session);
    } catch (error) {
      cleanupProblems.push(error.message);
    }
    session?.socket.close();
    if (server) {
      try {
        await server.close();
      } catch (error) {
        cleanupProblems.push(`closing the vite server: ${error.message}`);
      }
    }
    try {
      rmSync(ownedRoot, { recursive: true, force: true });
    } catch (error) {
      cleanupProblems.push(`removing the owned temp root: ${error.message}`);
    }
    // Prove the ownership really ended instead of trusting the steps above.
    if (existsSync(ownedRoot))
      cleanupProblems.push(`the owned temp root survived cleanup: ${ownedRoot}`);
    if (groupAlive(browser?.pid))
      cleanupProblems.push('a Chromium process of this run is still running');
    if (!(await portRefused(vitePort)))
      cleanupProblems.push('the vite server still accepts connections');
  }

  const cleanup = {
    ownedRoot,
    browserExited: !groupAlive(browser?.pid),
    rootRemoved: !existsSync(ownedRoot),
    vitePortClosed: await portRefused(vitePort),
    problems: cleanupProblems,
  };
  const evidence = {
    chromium: version,
    command: 'node browser-tests/run.mjs',
    matrix,
    cleanup,
  };
  try {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(
      join(evidenceDir, 'beforeunload-matrix.json'),
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
  } catch (error) {
    cleanupProblems.push(`writing the evidence: ${error.message}`);
  }
  console.log(`chromium: ${version}`);
  console.log(`owned temp root: ${ownedRoot} (removed: ${cleanup.rootRemoved})`);
  console.log(JSON.stringify(matrix, null, 2));
  console.log(JSON.stringify({ cleanup }, null, 2));
  if (runError) console.error(`\nthe run failed: ${runError.message}`);
  if (failures.length) {
    console.error(`\nFAILED (${failures.length}):`);
    for (const failure of failures) console.error(`- ${failure}`);
  }
  if (cleanupProblems.length) {
    console.error('\nCLEANUP FAILED:');
    for (const problem of cleanupProblems) console.error(`- ${problem}`);
  }
  if (!runError && !failures.length && !cleanupProblems.length) {
    console.log(`\nPASS: ${Object.keys(matrix).length} editors, 4 states each; cleanup owned`);
  }
  process.exitCode = runError || failures.length || cleanupProblems.length ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
