// Cleanup primitives for the browser harness, in their own module so the teardown
// order can be tested without a browser.
//
// The rule they implement: never remove a path a browser child may still write into.
// A browser is spawned detached, so it leads its own process group and a group check
// covers its children too. Teardown asks the browser to close, waits for that group
// to exit, and only then removes the run's owned temp root.
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// createOwnedRoot makes the one directory a run owns; everything the run creates
// (browser profile, browser temp entries, vite cache) lives under it. The name stays
// short: Chromium's singleton socket sits under TMPDIR and a Unix socket path is
// limited to 108 bytes.
export const createOwnedRoot = () => mkdtempSync(join(tmpdir(), 'tlbt-'));

// groupAlive is true while any process of the group runs, which covers the browser's
// own children.
export const groupAlive = (group) => {
  if (!group) return false;
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

export const killGroup = (group, signal) => {
  try {
    process.kill(-group, signal);
  } catch {
    /* the group is already gone */
  }
};

// portRefused is true when nothing accepts a connection on the vite port.
export const portRefused = async (port) => {
  if (!port) return true;
  const socket = net.connect({ host: '127.0.0.1', port });
  socket.setTimeout(1000);
  return new Promise((resolve) => {
    const done = (refused) => {
      socket.destroy();
      resolve(refused);
    };
    socket.once('connect', () => done(false));
    socket.once('timeout', () => done(false));
    socket.once('error', (error) => done(error.code === 'ECONNREFUSED'));
  });
};

// waitGroupExit waits until no process of the group runs, and is false at the timeout.
export async function waitGroupExit(group, timeout) {
  const deadline = Date.now() + timeout;
  while (groupAlive(group)) {
    if (Date.now() > deadline) return false;
    await delay(25);
  }
  return true;
}

// stopBrowser closes the browser and waits for its whole process group to exit, so
// no browser child can write into the owned root after this returns.
export async function stopBrowser(
  browser,
  session,
  { closeTimeout = 2000, exitTimeout = 5000 } = {},
) {
  if (!browser?.pid) return;
  const group = browser.pid;
  if (session) {
    try {
      await Promise.race([session.send('Browser.close'), delay(closeTimeout)]);
    } catch {
      /* the browser had already closed the session */
    }
  }
  if (await waitGroupExit(group, exitTimeout)) return;
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    killGroup(group, signal);
    try {
      browser.kill(signal);
    } catch {
      /* the browser is already gone */
    }
    if (await waitGroupExit(group, exitTimeout)) return;
  }
  throw new Error('the browser process group of this run did not exit');
}
