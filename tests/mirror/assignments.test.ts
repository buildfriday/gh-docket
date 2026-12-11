import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror, SCHEMA } from '../../src/mirror/store.js';
import { GitHub } from '../../src/mirror/github.js';
import { walkAssignments, repairAssignments } from '../../src/mirror/assignments.js';
import { syncPass } from '../../src/mirror/sync.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import { coverage } from '../../src/owed/engine.js';
import { fakeGitHub, at } from './fake-github.js';
import type { FakeEvent } from './fake-github.js';

const REPO = 'acme/widgets';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); vi.useRealTimers(); });
const file = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-assign-')); dirs.push(d); return path.join(d, 'github.sqlite'); };
const client = (fetch: typeof globalThis.fetch) => new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch });
const base = '2026-06-01T00:00:00Z';
const limits = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
/** `n` events on card 900 that nothing reads, ids from `from`. */
const noise = (from: number, n: number): FakeEvent[] =>
  Array.from({ length: n }, (_, i) => ({ id: from + i, event: 'labeled', number: 900, actor: 'rev-b', created_at: at(base, from + i) }));
const stored = (m: Mirror) => m.all('SELECT number, event, actor, assignee, at FROM assignment_event ORDER BY at');
const source = (m: Mirror, key = `assignments:${REPO}`) =>
  m.get<{ cursor: string | null; target: string | null; page: number; caught_up_at: string | null; last_error: string | null }>(
    'SELECT cursor, target, page, caught_up_at, last_error FROM source WHERE key=?', key)!;
const eventCalls = (calls: string[]) => calls.filter(c => c.includes('/issues/events'));
/** Coverage for a kind that rests on the assignment sources and nothing else. */
const covered = (m: Mirror, now = Date.now()) => coverage(m, { kinds: [{ id: 'k', title: 'k', next: 'n', needs: ['assignments'], run: () => [] }], seeds: [] },
  { freshnessMs: 5 * 60_000, org: 'acme', exclude: [] }, now);

describe('the schema', () => {
  it('migrates a store at schema 4: its rows stay, the assignment tables appear, and a reader opens it', () => {
    const f = file();
    const m = Mirror.writer(f);
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,5,5,0,'open','Card','rev-b',?,?,'u',?)`, REPO, base, base, m.next());
    m.run(`INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (51,?,5,'rev-b','Which build?',?,?,'u',?)`, REPO, base, base, m.next());
    // Schema 4 is this schema without the two assignment tables and schema 6's thread columns.
    m.db.exec(`DROP TABLE assignment_event; DROP TABLE assignment_read; ALTER TABLE thread DROP COLUMN milestone_number;
      ALTER TABLE thread DROP COLUMN milestone_title; ALTER TABLE thread DROP COLUMN issue_type; UPDATE meta SET value='4' WHERE key='schema';`);
    m.close();
    expect(() => Mirror.reader(f)).toThrow(`Mirror schema 4 is not ${SCHEMA}; run gh-docket sync to migrate`);
    Mirror.writer(f).close();
    const r = Mirror.reader(f);
    expect(r.meta('schema')).toBe(String(SCHEMA));
    expect(r.all('SELECT number, title FROM thread')).toEqual([{ number: 5, title: 'Card' }]);
    expect(r.all('SELECT id, body FROM comment')).toEqual([{ id: 51, body: 'Which build?' }]);
    expect(r.all('SELECT * FROM assignment_event')).toEqual([]);
    r.close();
  });
});

describe('the issue events feed', () => {
  it('stores assignments newest first back to its checkpoint, and a quiet pass is one conditional request', async () => {
    const m = Mirror.writer(file());
    const gh = fakeGitHub({ events: [
      { id: 1, event: 'assigned', number: 5, actor: 'rev-b', assignee: 'dev-a', created_at: at(base, 1) },
      { id: 2, event: 'labeled', number: 5, actor: 'rev-b', created_at: at(base, 2) },
      { id: 3, event: 'unassigned', number: 6, actor: 'dev-a', assignee: 'dev-a', created_at: at(base, 3) },
    ] });
    const statuses: number[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const r = await gh.fetch(input, init);
      if (String(input).includes('/issues/events')) statuses.push(r.status);
      return r;
    }) as typeof globalThis.fetch;
    const walk = () => walkAssignments(m, client(fetch), REPO, Date.now() + 10_000);
    expect((await walk()).caughtUp).toBe(true);
    expect(stored(m)).toEqual([
      { number: 5, event: 'assigned', actor: 'rev-b', assignee: 'dev-a', at: at(base, 1) },
      { number: 6, event: 'unassigned', actor: 'dev-a', assignee: 'dev-a', at: at(base, 3) },
    ]);
    expect(source(m).cursor).toBe('3');

    let before = gh.calls.length;
    expect((await walk()).caughtUp).toBe(true);
    expect(gh.calls.slice(before)).toEqual([`/repos/${REPO}/issues/events?per_page=100&page=1`]);
    expect(statuses.at(-1)).toBe(304);

    // 130 new events: page 1 holds the newest 100, page 2 reaches the checkpoint (id 3).
    gh.events.push(...noise(4, 130), { id: 134, event: 'assigned', number: 7, actor: 'ci-bot[bot]', assignee: 'agent-a', created_at: at(base, 134) });
    gh.events.find(e => e.id === 10)!.event = 'assigned';
    Object.assign(gh.events.find(e => e.id === 10)!, { number: 8, assignee: 'dev-a' });
    before = gh.calls.length;
    expect((await walk()).caughtUp).toBe(true);
    expect(eventCalls(gh.calls.slice(before))).toEqual([`/repos/${REPO}/issues/events?per_page=100&page=1`, `/repos/${REPO}/issues/events?per_page=100&page=2`]);
    expect(stored(m).map(e => [e.number, e.event, e.assignee])).toEqual([[5, 'assigned', 'dev-a'], [6, 'unassigned', 'dev-a'], [8, 'assigned', 'dev-a'], [7, 'assigned', 'agent-a']]);
    expect(source(m).cursor).toBe('134');

    before = gh.calls.length;
    await walk();
    expect(gh.calls.slice(before)).toEqual([`/repos/${REPO}/issues/events?per_page=100&page=1`]);
    expect(statuses.at(-1)).toBe(304);
    m.close();
  });

  it('keeps its checkpoint while a walk is cut short, resumes where it stopped, and misses nothing that arrived meanwhile', async () => {
    const m = Mirror.writer(file());
    const gh = fakeGitHub({ events: noise(1, 5) });
    await walkAssignments(m, client(gh.fetch), REPO, Date.now() + 10_000);
    const caught = source(m).caught_up_at;
    // 250 more: the assignment sits on page 3, behind two pages of newer events.
    gh.events.push(...noise(6, 250));
    Object.assign(gh.events.find(e => e.id === 20)!, { event: 'assigned', number: 8, assignee: 'dev-a' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-06-10T12:00:00Z'));
    // Each request takes a second; the deadline allows two.
    const slow = (async (input: string | URL | Request, init?: RequestInit) => {
      const r = await gh.fetch(input, init);
      vi.setSystemTime(Date.now() + 1000);
      return r;
    }) as typeof globalThis.fetch;
    const cut = await walkAssignments(m, client(slow), REPO, Date.now() + 1500);
    expect(cut.caughtUp).toBe(false);
    expect(source(m)).toMatchObject({ cursor: '5', target: '255', page: 3, caught_up_at: caught });
    expect(stored(m)).toEqual([]);

    // Before the next pass, new events push every older one a page further back.
    gh.events.push(...noise(256, 10), { id: 266, event: 'assigned', number: 9, actor: 'rev-b', assignee: 'agent-a', created_at: at(base, 266) });
    const resumed = await walkAssignments(m, client(slow), REPO, Date.now() + 10_000);
    expect(resumed.caughtUp).toBe(true);
    expect(stored(m).map(e => [e.number, e.assignee])).toEqual([[8, 'dev-a'], [9, 'agent-a']]);
    expect(source(m)).toMatchObject({ cursor: '266', target: null, page: 1, last_error: null });
    m.close();
  });

  it('reports a list that ends before the checkpoint, and one that is not newest first, instead of calling it caught up', async () => {
    const m = Mirror.writer(file());
    // The checkpoint is event 500; GitHub now lists 600 to 700 and nothing older.
    m.run(`INSERT INTO source (key, cursor, caught_up_at) VALUES (?, '500', ?)`, `assignments:${REPO}`, new Date().toISOString());
    m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', REPO, base);
    const gh = fakeGitHub({ events: noise(600, 101) });
    await walkAssignments(m, client(gh.fetch), REPO, Date.now() + 10_000);
    expect(source(m).last_error).toBe('the list ended before the last checkpoint: events between were dropped unread');
    expect(source(m)).toMatchObject({ cursor: '700', target: null });
    expect(covered(m).problems).toContain(`failed: assignments:${REPO} (the list ended before the last checkpoint: events between were dropped unread)`);

    const m2 = Mirror.writer(file());
    const ascending = fakeGitHub({ override: url => url.pathname.endsWith('/issues/events') ? Response.json([1, 2, 3].map(id => ({
      id, event: 'assigned', created_at: at(base, id), actor: { login: 'rev-b' }, assignee: { login: 'dev-a' }, issue: { number: 5 } })), { headers: limits }) : undefined });
    await expect(walkAssignments(m2, client(ascending.fetch), REPO, Date.now() + 10_000)).rejects.toThrow('events not listed newest first');
    expect(stored(m2)).toEqual([]);
    expect(source(m2).cursor).toBeNull();
    m.close(); m2.close();
  });
});

describe('the assignment history of cards the feed has no event for', () => {
  /** A GraphQL endpoint answering timeline reads from `timelines` (by card number) and recording each query. */
  function timelines(answers: Record<number, Array<{ type: string; at: string; actor: string; assignee: string; bot?: boolean }> | 'gone'>) {
    const queries: string[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const { query } = JSON.parse(String(init!.body));
      queries.push(query);
      const r0: Record<string, unknown> = {}, errors: unknown[] = [];
      for (const [, n] of String(query).matchAll(/i(\d+): issue/g)) {
        const a = answers[Number(n)];
        if (a === 'gone') { r0[`i${n}`] = null; errors.push({ type: 'NOT_FOUND', path: ['r0', `i${n}`], message: 'Could not resolve' }); continue; }
        r0[`i${n}`] = a ? { timelineItems: { nodes: a.map(e => ({ __typename: e.type, createdAt: e.at,
          actor: { __typename: e.bot ? 'Bot' : 'User', login: e.actor }, assignee: { __typename: 'User', login: e.assignee } })) } } : null;
        if (!a) errors.push({ path: ['r0', `i${n}`], message: 'Something went wrong' });
      }
      return Response.json({ data: { r0 }, errors }, { headers: limits });
    }) as typeof globalThis.fetch;
    return { gh: client(fetch), queries };
  }
  function cards() {
    const m = Mirror.writer(file());
    const card = (n: number, assignees: string[], state = 'open', updated = base) => {
      m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,?,?,0,?,'Card','rev-b',?,?,'u',?)`, REPO, n, n, state, base, updated, m.next());
      for (const a of assignees) m.run('INSERT INTO thread_assignee VALUES (?,?,?)', REPO, n, a);
    };
    card(1, ['dev-a']);                     // no event for dev-a
    card(2, ['dev-a']);                     // its assignment is stored
    m.run(`INSERT INTO assignment_event (repo, number, event, actor, assignee, at) VALUES (?,2,'assigned','rev-b','dev-a',?)`, REPO, base);
    card(3, ['rev-c']);                     // not on the roster
    card(4, ['dev-a'], 'closed');           // closed
    card(5, ['agent-a'], 'open', at(base, 60));  // the latest stored event says agent-a was unassigned
    m.run(`INSERT INTO assignment_event (repo, number, event, actor, assignee, at) VALUES (?,5,'unassigned','rev-b','agent-a',?)`, REPO, at(base, 10));
    return { m, card };
  }

  it('reads, in one query, the timelines of open roster cards no stored event accounts for, and not again until they change', async () => {
    const { m, card } = cards();
    card(6, ['dev-a'], 'open', at(base, 30));  // its timeline holds no assignment of dev-a
    const { gh, queries } = timelines({
      6: [],
      1: [{ type: 'AssignedEvent', at: at(base, 5), actor: 'rev-b', assignee: 'dev-a' }],
      5: [{ type: 'UnassignedEvent', at: at(base, 10), actor: 'rev-b', assignee: 'agent-a' }, { type: 'AssignedEvent', at: at(base, 20), actor: 'flow', assignee: 'agent-a', bot: true }],
    });
    const r = await repairAssignments(m, gh, [REPO], ['agent-a', 'dev-a'], Date.now() + 10_000);
    expect(r).toEqual({ read: 3, left: 0, failed: [] });
    expect(queries).toHaveLength(1);
    expect([...queries[0].matchAll(/i(\d+): issue/g)].map(x => Number(x[1]))).toEqual([5, 6, 1]);
    expect(stored(m)).toEqual([
      { number: 2, event: 'assigned', actor: 'rev-b', assignee: 'dev-a', at: base },
      { number: 1, event: 'assigned', actor: 'rev-b', assignee: 'dev-a', at: at(base, 5) },
      { number: 5, event: 'unassigned', actor: 'rev-b', assignee: 'agent-a', at: at(base, 10) },
      { number: 5, event: 'assigned', actor: 'flow[bot]', assignee: 'agent-a', at: at(base, 20) },
    ]);
    expect(covered(m).sources.find(s => s.key === 'assignment-history')).toMatchObject({ state: 'current' });

    // Nothing left to read, though card 6 still has no event for dev-a: no query.
    await repairAssignments(m, gh, [REPO], ['agent-a', 'dev-a'], Date.now() + 10_000);
    expect(queries).toHaveLength(1);
    // Card 6 changed after its read: read again.
    m.run("UPDATE assignment_read SET read_at='2026-05-31T00:00:00Z' WHERE number=6");
    await repairAssignments(m, gh, [REPO], ['agent-a', 'dev-a'], Date.now() + 10_000);
    expect([...queries[1].matchAll(/i(\d+): issue/g)].map(x => Number(x[1]))).toEqual([6]);
    // Without a roster, every open assigned card counts: card 3 is read too.
    await repairAssignments(m, gh, [REPO], [], Date.now() + 10_000);
    expect([...queries[2].matchAll(/i(\d+): issue/g)].map(x => Number(x[1]))).toEqual([3]);
    m.close();
  });

  it('reads at most its cap a pass and says how many cards are left; a card GitHub no longer has is done, a failed read is not', async () => {
    const { m } = cards();
    const { gh } = timelines({ 5: 'gone' });
    const first = await repairAssignments(m, gh, [REPO], ['agent-a', 'dev-a'], Date.now() + 10_000, { cap: 1 });
    expect(first).toEqual({ read: 1, left: 1, failed: [] });
    expect(covered(m).problems).toContain('seeding: assignment-history (1 card left)');
    const second = await repairAssignments(m, gh, [REPO], ['agent-a', 'dev-a'], Date.now() + 10_000, { cap: 1 });
    expect(second).toEqual({ read: 0, left: 1, failed: [`${REPO}#1: Something went wrong`] });
    expect(covered(m).problems).toContain(`failed: assignment-history (${REPO}#1: Something went wrong)`);
    m.close();
  });
});

it('a sync pass reads the events feed of every repo and the history of the configured person\'s cards', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-assign-sync-')); dirs.push(d);
  process.env.GH_DOCKET_SYNC_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: ['acme/widgets'], token: { env: 'GH_DOCKET_SYNC_TEST_TOKEN' },
    owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  const queries: string[] = [];
  const gh = fakeGitHub({
    issues: [{ id: 101, number: 1, updated_at: at(base, 1), assignees: ['dev-a'] }],
    events: [{ id: 7, event: 'assigned', number: 2, actor: 'rev-b', assignee: 'rev-c', created_at: at(base, 7) }],
    override: (url, init) => {
      if (url.pathname !== '/graphql') return undefined;
      queries.push(JSON.parse(String(init!.body)).query);
      return Response.json({ data: { r0: { i1: { timelineItems: { nodes: [{ __typename: 'AssignedEvent', createdAt: at(base, 1),
        actor: { __typename: 'User', login: 'rev-b' }, assignee: { __typename: 'User', login: 'dev-a' } }] } } } }, errors: [] }, { headers: limits });
    },
  });
  expect((await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch })).ok).toBe(true);
  const m = Mirror.reader(config.store);
  expect(stored(m).map(e => [e.number, e.actor, e.assignee])).toEqual([[1, 'rev-b', 'dev-a'], [2, 'rev-b', 'rev-c']]);
  expect(covered(m).problems).toEqual([]);
  m.close();
  const before = gh.calls.length;
  await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  // Nothing new: the feed's page 1 answers 304, and no card needs its history read.
  expect(eventCalls(gh.calls.slice(before))).toEqual([`/repos/${REPO}/issues/events?per_page=100&page=1`]);
  expect(queries).toHaveLength(1);
});
