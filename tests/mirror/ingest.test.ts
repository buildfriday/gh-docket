import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { upsertThread, upsertComment, upsertReviewComment } from '../../src/mirror/ingest.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const store = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-ingest-')); dirs.push(d); return Mirror.writer(path.join(d, 'github.sqlite')); };
const REPO = 'acme/widgets';
const T = '2026-06-01T10:00:00Z';
const user = { login: 'dev-a', type: 'User' };

const kinds = [
  { name: 'thread', upsert: upsertThread, table: 'thread', key: 'number', id: 5,
    row: (body: string, updated: string, extra = {}) => ({ id: 905, number: 5, title: 'Card', body, state: 'open', user, created_at: T, updated_at: updated, html_url: 'u', labels: [{ name: 'bug' }], assignees: [], ...extra }) },
  { name: 'comment', upsert: upsertComment, table: 'comment', key: 'id', id: 77,
    row: (body: string, updated: string, extra = {}) => ({ id: 77, issue_url: `https://api.github.com/repos/${REPO}/issues/5`, body, user, created_at: T, updated_at: updated, html_url: 'u', ...extra }) },
  { name: 'review comment', upsert: upsertReviewComment, table: 'review_comment', key: 'id', id: 88,
    row: (body: string, updated: string, extra = {}) => ({ id: 88, pull_request_url: `https://api.github.com/repos/${REPO}/pulls/5`, body, path: 'a.ts', line: 3, user, created_at: T, updated_at: updated, html_url: 'u', ...extra }) },
];

it.each(kinds)('$name: a second edit in the same second is kept; a reaction count or an older read changes nothing', k => {
  const m = store();
  const body = () => m.get<{ body: string }>(`SELECT body FROM ${k.table} WHERE ${k.key}=?`, k.id)!.body;
  expect(k.upsert(m, REPO, k.row('first draft', T))).toBe(true);
  const seq = m.sequence();
  expect(k.upsert(m, REPO, k.row('first draft, fixed', T))).toBe(true);
  expect(body()).toBe('first draft, fixed');
  expect(k.upsert(m, REPO, k.row('first draft, fixed', T, { reactions: { total_count: 3 } }))).toBe(false);
  expect(k.upsert(m, REPO, k.row('what a lagging list endpoint served', '2026-06-01T09:59:59Z'))).toBe(false);
  expect(body()).toBe('first draft, fixed');
  expect(m.sequence()).toBe(seq + 1);
  m.close();
});

it('thread: a milestone or issue type in the payload is stored, and a change to either in the same second is a new sequence', () => {
  const m = store();
  const row = (milestone: unknown, type: unknown) => kinds[0].row('b', T, { milestone, type });
  const stored = () => m.get('SELECT milestone_number, milestone_title, issue_type FROM thread WHERE number=5');
  upsertThread(m, REPO, row({ number: 3, title: 'Sprint 3', state: 'open' }, { id: 7, name: 'Bug' }));
  expect(stored()).toEqual({ milestone_number: 3, milestone_title: 'Sprint 3', issue_type: 'Bug' });
  const seq = m.sequence();
  expect(upsertThread(m, REPO, row({ number: 3, title: 'Sprint 3', state: 'open' }, { id: 7, name: 'Bug' }))).toBe(false);
  expect(upsertThread(m, REPO, row(null, { id: 7, name: 'Bug' }))).toBe(true);
  expect(upsertThread(m, REPO, row(null, { id: 8, name: 'Task' }))).toBe(true);
  expect(stored()).toEqual({ milestone_number: null, milestone_title: null, issue_type: 'Task' });
  expect(m.sequence()).toBe(seq + 2);
  m.close();
});

it('thread: a label added in the same second is kept', () => {
  const m = store();
  const row = kinds[0].row;
  upsertThread(m, REPO, row('b', T));
  expect(upsertThread(m, REPO, row('b', T, { labels: [{ name: 'bug' }, { name: 'qa' }] }))).toBe(true);
  expect(m.all<{ name: string }>('SELECT name FROM thread_label WHERE number=5 ORDER BY name').map(r => r.name)).toEqual(['bug', 'qa']);
  expect(upsertThread(m, REPO, row('b', T, { labels: [{ name: 'qa' }, { name: 'bug' }] }))).toBe(false);
  m.close();
});
