// Runs the unsaved-edit (beforeunload) characterization in a real headless Chromium
// and prints one state matrix per editor. It needs no package beyond the repo's own
// devDependencies: vite serves browser-tests/harness.html, and the driver speaks the
// DevTools protocol over Node's built-in WebSocket.
//
//   cd web && node browser-tests/run.mjs
//
// EVIDENCE_DIR sets where the JSON evidence lands (default: a temp directory).
// CHROMIUM sets the browser binary (default: chromium).
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { createServer } from 'vite';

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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, timeout = 30000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      /* not ready yet */
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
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
  const profile = mkdtempSync(join(tmpdir(), 'trimlights-chromium-'));
  const debugPort = await freePort();
  const server = await createServer({
    root: web,
    configFile: false,
    logLevel: 'error',
    esbuild: { jsx: 'automatic' },
    server: { host: '127.0.0.1', port: await freePort(), strictPort: true },
  });
  let browser;
  let session;
  try {
    await server.listen();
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
      { stdio: 'ignore' },
    );
    const target = await until(async () => {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const targets = await response.json();
      return targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    }, 'a Chromium page target');
    session = await Session.open(target.webSocketDebuggerUrl);
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    const url = `${base}browser-tests/harness.html`;
    await session.send('Page.navigate', { url });
    await until(() => session.evaluate('!!window.__harness'), 'the harness page');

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
  } finally {
    session?.socket.close();
    browser?.kill('SIGKILL');
    await server.close();
    rmSync(profile, { recursive: true, force: true });
  }

  mkdirSync(evidenceDir, { recursive: true });
  const evidence = { chromium: version, command: 'node browser-tests/run.mjs', matrix };
  writeFileSync(
    join(evidenceDir, 'beforeunload-matrix.json'),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
  console.log(`chromium: ${version}`);
  console.log(JSON.stringify(matrix, null, 2));
  if (failures.length) {
    console.error(`\nFAILED (${failures.length}):`);
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: ${Object.keys(matrix).length} editors, 4 states each`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
