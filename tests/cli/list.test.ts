import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import type { Config } from '../../src/config.js';
import { list } from '../../src/cli/list.js';
import type { ListOptions } from '../../src/cli/list.js';
import { makeRun } from '../../src/cli/common.js';
import { upsertThread } from '../../src/mirror/ingest.js';
import { issue as issueJson } from '../mirror/fake-github.js';
import type { FakeRow } from '../mirror/fake-github.js';

const REPO = 'acme/widgets';
const T = '2026-06-01T00:00:00Z';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** One repo with a board, every source a list can rest on current or finished. The test token is never set: no sync can run. */
function fixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-list-')); dirs.push(d);
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), project: { owner: 'acme', number: 1, statusField: 'Status' } });
  const m = Mirror.writer(config.store);
  m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', REPO, ago(0));
  m.run('INSERT INTO source (key, caught_up_at) VALUES (?,?)', `issues:${REPO}`, ago(1000));
  m.run("INSERT INTO source (key, cursor, last_success, caught_up_at) VALUES ('board',?,?,?)", ago(1000), ago(1000), ago(1000));
  for (const key of [`open:${REPO}`, `milestones:${REPO}`, `issues-backfill:${REPO}`]) m.run('INSERT INTO source (key, done) VALUES (?,1)', key);
  return { config, m };
}
function card(m: Mirror, n: number, status: string | null, row: Partial<FakeRow> = {}, labels: string[] = []) {
  upsertThread(m, REPO, { ...issueJson({ id: n, number: n, updated_at: T, ...row }), labels: labels.map(name => ({ name })) });
  if (status) m.run('INSERT INTO project_item VALUES (?,?,?,?,0,?,?,?)', `I${n}`, REPO, n, status, T, ago(1000), m.next());
}
async function read(config: Config, options: Partial<ListOptions>) {
  const out: string[] = [];
  const code = await list(config, makeRun(t => { out.push(t); }), { prs: false, issues: false, json: true, noSync: true, ...options });
  const json = options.json === false ? null : JSON.parse(out.join(''));
  return { code, json, text: out.join('\n'), numbers: json?.cards.map((c: any) => c.number) };
}

it('lists the open cards in a column named by any case of part of its name, by assignee or none, label and kind', async () => {
  const { config, m } = fixture();
  card(m, 1, '🔍 In Review', {}, ['ui']);
  card(m, 2, '🔍 In Review', { assignees: ['Dev-A'] });
  card(m, 3, '🔍 In Review', { state: 'closed', closed_at: T });
  card(m, 4, 'Todo');
  card(m, 5, '🔍 In Review', { pr: { merged_at: null } });
  card(m, 6, null);
  m.close();
  const review = await read(config, { status: 'in review', assignee: 'none' });
  expect(review.numbers).toEqual([1, 5]);
  expect(review.json.columns).toEqual(['🔍 In Review']);
  expect(review.code).toBe(0);
  expect((await read(config, { status: 'in review', assignee: 'none', issues: true })).numbers).toEqual([1]);
  expect((await read(config, { status: 'in review', prs: true })).numbers).toEqual([5]);
  expect((await read(config, { assignee: 'dev-a' })).numbers).toEqual([2]);
  expect((await read(config, { label: 'UI' })).numbers).toEqual([1]);
  expect((await read(config, { status: 'review', state: 'all', assignee: 'none' })).numbers).toEqual([1, 3, 5]);
  expect((await read(config, {})).numbers).toEqual([1, 2, 4, 5, 6]);
});

it('says the list is incomplete, and which source, until the sources its filters rest on are whole', async () => {
  const { config, m } = fixture();
  card(m, 7, null, { milestone: { number: 3, title: 'Sprint 3' } });
  card(m, 8, null, { state: 'closed', closed_at: T, milestone: { number: 3, title: 'Sprint 3' } });
  card(m, 9, null);
  m.run('DELETE FROM source WHERE key IN (?, ?)', `milestones:${REPO}`, `issues-backfill:${REPO}`);
  m.close();
  const set = (sql: string, ...p: string[]) => { const w = Mirror.writer(config.store); w.run(sql, ...p); w.close(); };

  // The milestone seed hasn't finished: a card may hold a milestone no read has stored yet.
  const early = await read(config, { milestone: 'sprint 3' });
  expect(early.numbers).toEqual([7]);
  expect(early.json.problems.join('\n')).toMatch(/milestones:acme\/widgets/);
  expect(early.code).toBe(2);
  set('INSERT INTO source (key, done) VALUES (?,1)', `milestones:${REPO}`);
  expect((await read(config, { milestone: '3' }))).toMatchObject({ code: 0, numbers: [7] });
  // Closed cards in a milestone are all in its seed; closed cards in general only once the backfill is done.
  expect((await read(config, { milestone: 'Sprint 3', state: 'closed' }))).toMatchObject({ code: 0, numbers: [8] });
  const closed = await read(config, { state: 'closed' });
  expect(closed.json.problems.join('\n')).toMatch(/issues-backfill:acme\/widgets/);
  expect(closed.code).toBe(2);
  // Open cards rest on the open seed.
  set('UPDATE source SET done=0 WHERE key=?', `open:${REPO}`);
  const unseeded = await read(config, {});
  expect(unseeded.json.problems.join('\n')).toMatch(/open:acme\/widgets/);
  expect(unseeded.code).toBe(2);
  set('UPDATE source SET done=1 WHERE key=?', `open:${REPO}`);
  // A card in the column that the mirror doesn't hold could be open or closed.
  set("INSERT INTO project_item VALUES ('I99', ?, 99, 'Todo', 0, ?, ?, 1)", REPO, T, ago(1000));
  const board = await read(config, { status: 'todo' });
  expect(board.json.problems.join('\n')).toMatch(/not in the mirror: widgets#99/);
  expect(board.code).toBe(2);
});
