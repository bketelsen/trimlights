// Characterization page for the unsaved-edit (beforeunload) warning of the three
// editors. It mounts the real House, PatternLibrary and Schedule components with a
// stateful in-page mock of the service, so browser-tests/run.mjs can drive real
// editor paths in Chromium. Run it with: node browser-tests/run.mjs (in web/).
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { House } from '../src/House';
import { PatternLibrary } from '../src/PatternLibrary';
import { Schedule, type Plan } from '../src/Schedule';
import type { Layout } from '../src/house';
import type { SavedPattern } from '../src/pattern';

type Editor = 'house' | 'patterns' | 'schedule';
type SavedHouse = { revision: number; layout: Layout; actor: string; updated: string };
type SavedCalendar = { revision: number; plan: Plan; actor: string; updated: string };

const updated = '2026-01-01T00:00:00Z';
const photo = { id: 'photo-1', name: 'house.jpg', width: 640, height: 480, created: updated };
// One 1x1 PNG, so an <img> of the house photo settles instead of hanging.
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

let patterns: SavedPattern[] = [];
let house: SavedHouse = {
  revision: 1,
  layout: { schema: 1, runs: [], views: [] },
  actor: 'harness',
  updated,
};
let calendar: SavedCalendar = {
  revision: 1,
  plan: { schema: 1, timezone: 'America/New_York', rules: [] },
  actor: 'harness',
  updated,
};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const record = (method: string, path: string): { error: string } => {
  unexpected.push(`${method} ${path}`);
  return { error: `harness has no route for ${method} ${path}` };
};
const unexpected: string[] = [];
const errors: string[] = [];

window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const path = new URL(url, location.href).pathname;
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  const savedPattern = /^\/api\/v1\/patterns\/([^/]+)$/.exec(path);
  if (path === '/api/v1/house') {
    if (method === 'GET') return json(house);
    if (method === 'PUT') {
      house = { revision: house.revision + 1, layout: body, actor: 'harness', updated };
      return json(house);
    }
  } else if (path === '/api/v1/photos' && method === 'GET') {
    return json({ photos: [photo] });
  } else if (/^\/api\/v1\/photos\/[^/]+\/(image|thumbnail)$/.test(path)) {
    return new Response(PNG, { headers: { 'Content-Type': 'image/png' } });
  } else if (path === '/api/v1/patterns' && method === 'GET') {
    return json({ patterns });
  } else if (path === '/api/v1/patterns' && method === 'POST') {
    const created: SavedPattern = {
      id: `pattern-${patterns.length + 1}`,
      revision: 1,
      design: body,
      actor: 'harness',
      updated,
      archived: false,
    };
    patterns = [...patterns, created];
    return json(created);
  } else if (savedPattern) {
    const found = patterns.find((p) => p.id === savedPattern[1]);
    if (!found) return json({ error: 'not found' }, 404);
    if (method === 'GET') return json(found);
    if (method === 'PUT') {
      const changed = { ...found, revision: found.revision + 1, design: body };
      patterns = patterns.map((p) => (p.id === found.id ? changed : p));
      return json(changed);
    }
    if (method === 'DELETE') return new Response(null, { status: 204 });
  } else if (/^\/api\/v1\/patterns\/[^/]+\/(schedule-references|revisions)$/.test(path)) {
    return json(path.endsWith('revisions') ? { revisions: [] } : { references: [] });
  } else if (path === '/api/v1/schedule') {
    if (method === 'GET') return json(calendar);
    if (method === 'PUT') {
      calendar = { revision: calendar.revision + 1, plan: body, actor: 'harness', updated };
      return json(calendar);
    }
  }
  return json(record(method, path), 404);
}) as typeof fetch;

const labels: Record<Editor, { dirty: string; saved: string }> = {
  house: { dirty: 'Unsaved changes', saved: 'House saved.' },
  patterns: { dirty: 'Unsaved pattern', saved: 'Saved to your shared library.' },
  schedule: { dirty: 'Unsaved changes', saved: 'Calendar saved.' },
};
const mountedMarker: Record<Editor, string> = {
  house: 'Rooflines',
  patterns: '+ New pattern',
  schedule: 'Save calendar',
};

const text = () => document.body.innerText;
const host = () => {
  const el = document.getElementById('root');
  if (!el) throw new Error('the harness page has no #root');
  return el;
};
const button = (label: string) => {
  const found = [...document.querySelectorAll('button')].find((b) =>
    (b.textContent ?? '').trim().startsWith(label),
  );
  if (!found) throw new Error(`no button starts with "${label}"`);
  return found as HTMLButtonElement;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitForText = async (fragment: string) => {
  for (let i = 0; i < 200; i++) {
    if (text().includes(fragment)) return;
    await sleep(25);
  }
  throw new Error(`the page never showed "${fragment}"; it shows: ${text().slice(0, 400)}`);
};

let root: Root | null = null;
function unmount() {
  if (!root) return;
  root.unmount();
  root = null;
}
async function mount(editor: Editor) {
  unmount();
  errors.length = 0;
  unexpected.length = 0;
  root = createRoot(host());
  root.render(
    createElement(editor === 'house' ? House : editor === 'patterns' ? PatternLibrary : Schedule, {
      csrf: 'harness-token',
      onError: (e: unknown) => errors.push(String(e)),
      onDirty: () => {},
    }),
  );
  await waitForText(mountedMarker[editor]);
}
async function makeDirty(editor: Editor) {
  if (editor === 'house') button('Add roofline').click();
  else if (editor === 'patterns') button('+ New pattern').click();
  else button('+ Add routine').click();
  await waitForText(labels[editor].dirty);
}
async function save(editor: Editor) {
  if (editor === 'house') button('Save house').click();
  else if (editor === 'patterns') button('Save pattern').click();
  else button('Save calendar').click();
  await waitForText(labels[editor].saved);
}
// A cancelable beforeunload event on window is the in-page part of the warning:
// the browser cancels the unload exactly when a listener calls preventDefault.
// No native dialog is shown for an event the page dispatches itself.
async function probe() {
  await sleep(0);
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return { cancelled: event.defaultPrevented, text: text() };
}

const harness = {
  mount,
  unmount,
  makeDirty,
  save,
  probe,
  text,
  errors,
  unexpected,
  labels,
  mountedMarker,
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
