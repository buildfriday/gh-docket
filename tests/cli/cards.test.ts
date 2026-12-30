import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import type { Config } from '../../src/config.js';
import { cards } from '../../src/cli/cards.js';
import type { CardsOptions, Clock } from '../../src/cli/cards.js';
import { makeRun } from '../../src/cli/common.js';
import { upsertThread, upsertComment } from '../../src/mirror/ingest.js';
import { GitHub } from '../../src/mirror/github.js';
import { syncBoard } from '../../src/mirror/board.js';
import { issue as issueJson } from '../mirror/fake-github.js';

const REPO = 'acme/widgets';
const BOARD = { owner: 'acme', number: 1, statusField: 'Status' };
const T = '2026-06-01T00:00:00Z';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const limits = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };

/**
 * A store for one repo with a board. Fresh: its feeds, board, PR scan and detail caught up a second ago (the last full
 * board pull two hours ago, so the next pull is a full one). The test config's token is never set, so a read that
 * tried to sync would fail before any request.
 */
function fixture(options: { fresh?: boolean } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-cards-')); dirs.push(d);
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), project: BOARD });
  const m = Mirror.writer(config.store);
  m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', REPO, ago(0));
  if (options.fresh !== false) {
    for (const key of ['issues', 'comments', 'review_comments', 'scan', 'detail'].map(f => `${f}:${REPO}`).concat('threads')) {
      m.run('INSERT INTO source (key, caught_up_at) VALUES (?,?)', key, ago(1000));
    }
    m.run("INSERT INTO source (key, cursor, last_success, caught_up_at) VALUES ('board',?,?,?)", ago(2 * 3_600_000), ago(1000), ago(1000));
  }
  m.run('INSERT INTO source (key, done) VALUES (?,1)', `milestones:${REPO}`);
  return { config, m };
}
const thread = (m: Mirror, n: number, over: Parameters<typeof issueJson>[0] | object = {}) =>
  upsertThread(m, REPO, { ...issueJson({ id: n, number: n, updated_at: T }), ...over });
const pr = (m: Mirror, n: number) => {
  upsertThread(m, REPO, issueJson({ id: n, number: n, updated_at: T, pr: { merged_at: null } }));
  m.run(`INSERT INTO pull (repo, number, author, head_ref, head_sha, draft, state, merged, threads_unresolved, detail_at, seq) VALUES (?,?,'dev-a','b','h1',0,'OPEN',0,0,?,?)`, REPO, n, ago(1000), m.next());
};
/** A board GitHub serves in one page, whichever pull asks. */
function boardOf(items: Array<[id: string, number: number, status: string]>) {
  const nodes = items.map(([id, number, status]) => ({ id, updatedAt: T, isArchived: false, fieldValueByName: { name: status },
    content: { __typename: 'Issue', number, repository: { nameWithOwner: REPO } } }));
  const fetch = (async () => Response.json({ data: { organization: { projectV2: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } },
    { headers: limits })) as typeof globalThis.fetch;
  return new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch });
}
async function sync(config: Config, items: Array<[string, number, string]>) {
  const w = Mirror.writer(config.store);
  try { await syncBoard(w, boardOf(items), BOARD, Date.now() + 10_000); } finally { w.close(); }
}
async function read(config: Config, options: Partial<CardsOptions>, clock?: Clock) {
  const out: string[] = [];
  const code = await cards(config, makeRun(t => { out.push(t); }), { refs: [], json: true, noSync: true, ...options }, clock);
  const text = out.join('\n');
  return { code, text, json: options.json === false ? null : JSON.parse(text) };
}

it('answers each card with state, column, assignees, milestone and labels, then its PRs; a card the mirror lacks is named and exits 2', async () => {
  const { config, m } = fixture();
  thread(m, 5, { ...issueJson({ id: 5, number: 5, updated_at: T, assignees: ['dev-a'], milestone: { number: 3, title: 'Sprint 3' }, type: 'Bug' }), labels: [{ name: 'ui' }] });
  thread(m, 7);
  pr(m, 6);
  m.run("UPDATE pull SET head_ref='5-fix', head_sha='abcdef123', review_decision='CHANGES_REQUESTED', threads_unresolved=2 WHERE number=6");
  m.run(`INSERT INTO link VALUES (?,6,?,5,'closing')`, REPO, REPO);
  m.run(`INSERT INTO project_item VALUES ('I5',?,5,'🔍 In Review',0,?,?,?)`, REPO, T, ago(1000), m.next());
  m.close();
  const { code, json } = await read(config, { refs: ['-'], readStdin: () => `${REPO}#5\nwidgets#7, widgets#99` });
  expect(code).toBe(2);
  expect(json.missing).toEqual([`${REPO}#99`]);
  expect(json.problems).toEqual([]);
  expect(json.cards.map((c: any) => [c.number, c.state, c.status, c.assignees, c.milestone, c.issueType, c.labels])).toEqual([
    [5, 'open', '🔍 In Review', ['dev-a'], { number: 3, title: 'Sprint 3' }, 'Bug', ['ui']],
    [7, 'open', null, [], null, null, []],
  ]);
  expect(json.cards[0].prs.map((p: any) => [p.number, p.state, p.decision, p.headSha, p.threadsUnresolved]))
    .toEqual([[6, 'open', 'CHANGES_REQUESTED', 'abcdef123', 2]]);
  expect((await read(config, { refs: ['widgets#5', 'widgets#99'], json: false })).text).toMatch(/not in the mirror: widgets#99/);

  // Before the repo's milestone seed finishes, a card with none stored may not have been read since: unknown, and named.
  const w = Mirror.writer(config.store);
  w.run('DELETE FROM source WHERE key=?', `milestones:${REPO}`);
  w.close();
  const unseeded = await read(config, { refs: ['widgets#5', 'widgets#7'] });
  expect(unseeded.json.cards.map((c: any) => c.milestone)).toEqual([{ number: 3, title: 'Sprint 3' }, 'unknown']);
  expect(unseeded.json.problems.join('\n')).toMatch(/milestones:acme\/widgets/);
  expect(unseeded.code).toBe(2);
});

it('--since returns only the cards where a row moved, on the card or a PR linked to it, a card leaving the board included', async () => {
  const { config, m } = fixture();
  for (const n of [5, 7, 8, 11, 12, 13]) thread(m, n);
  for (const n of [6, 9, 10, 14]) pr(m, n);
  m.run(`INSERT INTO link VALUES (?,6,?,5,'closing')`, REPO, REPO);
  m.run(`INSERT INTO review_thread (node_id, repo, number, resolved, outdated, path, first_comment_id, seq) VALUES ('rt9',?,9,0,0,'a.ts',900,?)`, REPO, m.next());
  m.run(`INSERT INTO review_comment (id, repo, number, path, author, body, created_at, updated_at, html_url, seq) VALUES (1400,?,14,'a.ts','rev-b','why?',?,?,'u',?)`, REPO, T, T, m.next());
  for (const n of [11, 12, 13]) m.run(`INSERT INTO project_item VALUES (?,?,?,'Todo',0,?,?,?)`, `I${n}`, REPO, n, T, ago(3_600_000), m.next());
  m.close();
  const refs = [5, 7, 8, 9, 10, 11, 12, 13, 14].map(n => `widgets#${n}`);
  const { json: first } = await read(config, { refs });
  expect(first.cards.length).toBe(9);

  const w = Mirror.writer(config.store);
  w.run(`INSERT INTO review (id, repo, number, author, state, body, commit_oid, submitted_at, seq) VALUES (60,?,6,'rev-b','APPROVED','','h1',?,?)`, REPO, ago(60_000), w.next());
  thread(w, 7, { title: 'Renamed', updated_at: ago(60_000) });
  upsertComment(w, REPO, { id: 800, issue_url: `https://api.github.com/repos/${REPO}/issues/8`, body: 'Done?', user: { login: 'rev-b' }, created_at: ago(60_000), updated_at: ago(60_000), html_url: 'u' });
  w.run("UPDATE review_thread SET resolved=1, seq=? WHERE node_id='rt9'", w.next());
  w.run("UPDATE pull SET head_sha='h2', seq=? WHERE number=10", w.next());
  w.run(`INSERT INTO review_comment (id, repo, number, path, author, body, created_at, updated_at, html_url, in_reply_to, seq) VALUES (1401,?,14,'a.ts','dev-a','because',?,?,'u',1400,?)`, REPO, ago(60_000), ago(60_000), w.next());
  w.close();
  // A full board pull: 11 moves to Done, 13 stays, and 12 is no longer on the board.
  await sync(config, [['I11', 11, 'Done'], ['I13', 13, 'Todo']]);

  const delta = await read(config, { refs, since: first.token });
  expect(delta.json.cards.map((c: any) => c.number)).toEqual([5, 7, 8, 9, 10, 11, 12, 14]);
  expect(delta.json.cards.find((c: any) => c.number === 12).status).toBe(null);
  const other = await read(config, { refs: refs.slice(1), since: first.token, json: false });
  expect(other.code).toBe(1);
  expect(other.text).toMatch(/does not match this store or query/);
});

it('--wait returns within a poll of a sync storing a change, here a card leaving the board, with the delta and exit 0', async () => {
  const { config, m } = fixture();
  thread(m, 5);
  thread(m, 12);
  m.run(`INSERT INTO project_item VALUES ('I12',?,12,'Todo',0,?,?,?)`, REPO, T, ago(3_600_000), m.next());
  m.close();
  const { json: first } = await read(config, { refs: ['widgets#5', 'widgets#12'] });
  // The scheduled sync stores the change 7 s into the wait.
  let now = 0, storedAt: number | null = null;
  const clock: Clock = {
    now: () => now,
    sleep: async ms => {
      if (storedAt === null && now + ms >= 7_000) { storedAt = 7_000; await sync(config, []); }
      now += ms;
    },
  };
  const { code, json } = await read(config, { refs: ['widgets#5', 'widgets#12'], since: first.token, wait: '600' }, clock);
  expect(json.cards.map((c: any) => c.number)).toEqual([12]);
  expect(now - storedAt!).toBeLessThanOrEqual(2_000);
  expect(code).toBe(0);
});

it('--wait with nothing moving returns when the time is up with an empty delta, and never syncs, though the mirror is stale', async () => {
  const { config, m } = fixture({ fresh: false });
  thread(m, 5);
  m.close();
  const { json: first } = await read(config, { refs: ['widgets#5'] });
  let now = 0;
  const { code, json } = await read(config, { refs: ['widgets#5'], since: first.token, wait: '10', noSync: false }, { now: () => now, sleep: async ms => { now += ms; } });
  expect(now).toBe(10_000);
  expect(json.cards).toEqual([]);
  expect(json.stale).toBe(true);
  expect(code).toBe(2);
  // A sync takes the writer lock first, which creates its file.
  expect(fs.existsSync(`${config.store}.lock`)).toBe(false);
});

it("says how an open PR's checks stand and what it conflicts with, says so when it doesn't know, and leaves both off a closed one", async () => {
  const { config, m } = fixture();
  for (const n of [1, 2, 3, 4]) pr(m, n);
  m.run("UPDATE pull SET base_ref='main'");
  m.run("UPDATE pull SET checks='FAILURE', mergeable='CONFLICTING' WHERE number=1");
  m.run("UPDATE pull SET checks='SUCCESS', mergeable='MERGEABLE' WHERE number=2");
  m.run("UPDATE thread SET state='closed' WHERE number=4");
  m.close();
  const { code, text } = await read(config, { refs: ['1', '2', '3', '4'].map(n => `widgets#${n}`), json: false });
  expect(code).toBe(0);
  const ends = text.split('\n').filter(l => /^ +PR /.test(l)).map(l => l.split('0 unresolved threads')[1]);
  expect(ends).toEqual([' · checks failing · conflicts with main', ' · checks pass · no conflicts', ' · checks unknown · conflicts unknown', '']);
});
