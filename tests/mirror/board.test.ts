import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { GitHub } from '../../src/mirror/github.js';
import { syncBoard } from '../../src/mirror/board.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const BOARD = { owner: 'acme', number: 1, statusField: 'Status' };
type Item = { id: string; updatedAt: string; isArchived: boolean; fieldValueByName: { name: string } | null; content: { __typename: string; number?: number; repository?: { nameWithOwner: string } } };
const item = (id: string, number: number, status: string | null): Item => ({ id, updatedAt: '2026-01-01T00:00:00Z', isArchived: false,
  fieldValueByName: status ? { name: status } : null, content: { __typename: 'Issue', number, repository: { nameWithOwner: 'acme/widgets' } } });

/**
 * A board GitHub serves one item per page; `fieldError` names items whose status read fails. Cursors are
 * `epoch:position`, and `expire()` makes every cursor handed out so far one GitHub rejects.
 */
function fakeBoard(board: { items: Item[]; fieldError: Set<string> }) {
  let epoch = 0;
  const headers = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
  const fetch = (async (_: unknown, init?: RequestInit) => {
    const { variables } = JSON.parse(String(init!.body));
    const list = variables.q ? [] : board.items; // incremental pulls: nothing updated recently
    const [from, position] = variables.after ? String(variables.after).split(':').map(Number) : [epoch, 0];
    if (from !== epoch) return Response.json({ data: null, errors: [{ message: `${variables.after} does not appear to be a valid cursor.` }] }, { headers });
    const node = list[position];
    const errors = node && board.fieldError.has(node.id) ? [{ path: ['organization', 'projectV2', 'items', 'nodes', 0, 'fieldValueByName'], message: 'Something went wrong' }] : undefined;
    const nodes = node ? [errors ? { ...node, fieldValueByName: null } : node] : [];
    return Response.json({ data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: position + 1 < list.length, endCursor: `${epoch}:${position + 1}` }, nodes } } } }, errors }, { headers });
  }) as typeof globalThis.fetch;
  return { gh: new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch }), expire: () => { epoch++; } };
}
const statuses = (m: Mirror) => Object.fromEntries(m.all<{ item_id: string; status: string | null }>('SELECT item_id, status FROM project_item ORDER BY item_id').map(r => [r.item_id, r.status]));

it('resumes a full pull across short passes, removes only unseen items at its end, and keeps a status it could not read', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-board-')); dirs.push(d);
  const m = Mirror.writer(path.join(d, 'github.sqlite'));
  const board = { items: [item('A', 1, 'Alpha'), item('B', 2, 'Beta'), item('C', 3, 'Gamma')], fieldError: new Set<string>() };
  const { gh } = fakeBoard(board);
  await syncBoard(m, gh, BOARD, Date.now() + 60_000);
  expect(statuses(m)).toEqual({ A: 'Alpha', B: 'Beta', C: 'Gamma' });

  // C leaves the board; A's status field errors. The next full pull is due and gets one page per pass.
  board.items = [item('A', 1, 'Beta'), item('B', 2, 'Delta')];
  board.fieldError.add('A');
  // An hour on: the last full pull and every stamp it left are old.
  m.run("UPDATE source SET cursor='2026-01-01T00:00:00Z' WHERE key='board'");
  m.run("UPDATE project_item SET seen_at='2026-01-01T00:00:00Z'");
  let r = await syncBoard(m, gh, BOARD, Date.now() + 60_000, { pageFits: pages(1) });
  expect(r.fullDone).toBe(false);
  expect(statuses(m)).toEqual({ A: 'Alpha', B: 'Beta', C: 'Gamma' });
  r = await syncBoard(m, gh, BOARD, Date.now() + 60_000, { pageFits: pages(1) });
  expect(r).toMatchObject({ fullDone: true, removed: 1 });
  expect(statuses(m)).toEqual({ A: 'Alpha', B: 'Delta' });
  expect(m.get<{ last_error: string }>("SELECT last_error FROM source WHERE key='board'")!.last_error).toMatch(/1 items' status unreadable/);
  m.close();
});

const pages = (n: number) => () => n-- > 0;
const due = (m: Mirror) => m.run("UPDATE source SET cursor='2026-01-01T00:00:00Z' WHERE key='board'");
const cards = (m: Mirror) => m.all<{ item_id: string; repo: string | null; number: number | null }>('SELECT item_id, repo, number FROM project_item ORDER BY item_id');

it('starts a full pull over when a page fails, instead of retrying a saved cursor GitHub no longer takes', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-board-')); dirs.push(d);
  const m = Mirror.writer(path.join(d, 'github.sqlite'));
  const board = { items: [item('A', 1, 'Alpha'), item('B', 2, 'Beta'), item('C', 3, 'Gamma')], fieldError: new Set<string>() };
  const { gh, expire } = fakeBoard(board);
  await syncBoard(m, gh, BOARD, Date.now() + 60_000);
  due(m);
  expect((await syncBoard(m, gh, BOARD, Date.now() + 60_000, { pageFits: pages(1) })).fullDone).toBe(false);
  expire();
  await expect(syncBoard(m, gh, BOARD, Date.now() + 60_000)).rejects.toThrow(/valid cursor/);
  expect((await syncBoard(m, gh, BOARD, Date.now() + 60_000)).fullDone).toBe(true);
  m.close();
});

it('gives a card a new sequence when its board item moves to another card, since the card keeps no board row', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-board-')); dirs.push(d);
  const m = Mirror.writer(path.join(d, 'github.sqlite'));
  for (const n of [1, 4]) {
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES ('acme/widgets',?,?,0,'open','Card','rev-b',?,?,'u',?)`,
      n, n, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', m.next());
  }
  const board = { items: [item('A', 1, 'Alpha')], fieldError: new Set<string>() };
  const { gh } = fakeBoard(board);
  await syncBoard(m, gh, BOARD, Date.now() + 60_000);
  const before = m.sequence();
  board.items = [item('A', 4, 'Alpha')];
  due(m);
  await syncBoard(m, gh, BOARD, Date.now() + 60_000);
  expect(m.all('SELECT number FROM thread WHERE seq > ?', before)).toEqual([{ number: 1 }]);
  m.close();
});

it('keeps a board item pointed at its card when a draft becomes an issue with the same status', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-board-')); dirs.push(d);
  const m = Mirror.writer(path.join(d, 'github.sqlite'));
  const draft: Item = { ...item('A', 0, 'Alpha'), content: { __typename: 'DraftIssue' } };
  const board = { items: [draft], fieldError: new Set<string>() };
  const { gh } = fakeBoard(board);
  await syncBoard(m, gh, BOARD, Date.now() + 60_000);
  expect(cards(m)).toEqual([{ item_id: 'A', repo: null, number: null }]);
  board.items = [item('A', 4, 'Alpha')];
  due(m);
  await syncBoard(m, gh, BOARD, Date.now() + 60_000);
  expect(cards(m)).toEqual([{ item_id: 'A', repo: 'acme/widgets', number: 4 }]);
  m.close();
});
