import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { syncPass, feedAgeMs } from '../../src/mirror/sync.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import { fakeGitHub, at, issue } from './fake-github.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

it('a pass that waited for the lock does nothing when another reader synced meanwhile', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-sync-')); dirs.push(d);
  const config = { ...resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: ['acme/widgets'], owed: { ...loadConfig().owed, packs: [] }, token: { env: 'GH_DOCKET_SYNC_TEST_TOKEN' } }) };
  process.env.GH_DOCKET_SYNC_TEST_TOKEN = 'fixture';
  const gh = fakeGitHub({ issues: [1, 2, 3].map(n => ({ id: 100 + n, number: n, updated_at: at('2026-06-01T00:00:00Z', n) })) });
  const pass = (skipIfFreshMs?: number) => syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch, skipIfFreshMs });
  expect((await pass()).ok).toBe(true);

  // The first reader's sync just landed: a second one queued behind it makes no requests.
  let calls = gh.calls.length;
  const second = await pass(config.freshnessMs);
  expect(second.skipped).toMatch(/^another reader synced \d+s ago$/);
  expect(gh.calls.length).toBe(calls);

  // Once the feeds are older than the window, it syncs.
  const m = Mirror.writer(config.store);
  m.run("UPDATE source SET caught_up_at='2026-01-01T00:00:00Z' WHERE key LIKE 'issues:%'");
  m.close();
  calls = gh.calls.length;
  const third = await pass(config.freshnessMs);
  expect(third.skipped).toBeUndefined();
  expect(gh.calls.length).toBeGreaterThan(calls);
});

it('GraphQL below its floor stops the board but still rechecks the REST answers owed rests on', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-sync-')); dirs.push(d);
  process.env.GH_DOCKET_SYNC_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: ['acme/widgets'], token: { env: 'GH_DOCKET_SYNC_TEST_TOKEN' },
    project: { owner: 'acme', number: 1, statusField: 'Status' }, owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  const m = Mirror.writer(config.store);
  const iso = new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES ('acme/widgets',20,20,0,'open','Card','rev-b',?,?,'u',?)`, iso, iso, m.next());
  m.run(`INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (77,'acme/widgets',20,'rev-b','@dev-a a question',?,?,'u',?)`, iso, iso, m.next());
  m.close();
  const gh = fakeGitHub({ graphqlRemaining: 100 });
  const r = await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  expect(r.stoppedBy).toBe('quota');
  expect(r.error).toMatch(/GraphQL quota 100 is below the floor/);
  expect(gh.calls.filter(c => c.includes('/graphql'))).toEqual([]);
  expect(gh.calls).toContain('/repos/acme/widgets/issues/comments/77/reactions?per_page=100');
});

function quotaFixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-sync-quota-')); dirs.push(d);
  process.env.GH_DOCKET_SYNC_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: ['acme/widgets'], token: { env: 'GH_DOCKET_SYNC_TEST_TOKEN' },
    project: { owner: 'acme', number: 1, statusField: 'Status' }, owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  const m = Mirror.writer(config.store);
  const iso = new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES ('acme/widgets',20,20,0,'open','Card','rev-b',?,?,'u',?)`, iso, iso, m.next());
  m.run(`INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (77,'acme/widgets',20,'rev-b','@dev-a a question',?,?,'u',?)`, iso, iso, m.next());
  m.close();
  return config;
}

it("GraphQL's quota running out mid-pass stops GraphQL work only: REST probes run, and the next pass isn't held back", async () => {
  const config = quotaFixture();
  const gh = fakeGitHub({ override: url => url.pathname === '/graphql' ? Response.json({ data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }) : undefined });
  const r = await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  expect(r.stoppedBy).toBe('quota');
  expect(gh.calls).toContain('/repos/acme/widgets/issues/comments/77/reactions?per_page=100');
  const m = Mirror.reader(config.store);
  const held = m.meta('retry_after');
  m.close();
  expect(held).toBeUndefined();
  const next = await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  expect(next.stoppedBy).not.toBe('backoff');
});

it('a secondary rate limit backs every request off for a minute and leaves the repo readable', async () => {
  const config = quotaFixture();
  const gh = fakeGitHub({ override: url => url.pathname === '/repos/acme/widgets/issues'
    ? Response.json({ message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }, { status: 403, headers: { 'x-ratelimit-remaining': '4000' } }) : undefined });
  const r = await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  expect(r.stoppedBy).toBe('quota');
  expect(Date.parse(r.retryAt!) - Date.now()).toBeGreaterThan(50_000);
  const m = Mirror.reader(config.store);
  const held = m.meta('retry_after'), repo = m.get('SELECT readable FROM repo WHERE name=?', 'acme/widgets');
  m.close();
  expect(held).toBe(r.retryAt);
  expect(repo).toEqual({ readable: 1 });
});

it("reports a writer lock it can't open as a failed pass instead of throwing, so a read still answers", async () => {
  const config = quotaFixture();
  fs.mkdirSync(`${config.store}.lock`); // a directory where the lock file goes: opening it fails, and not as busy
  const gh = fakeGitHub({});
  const r = await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  expect(r).toMatchObject({ ok: false, stoppedBy: 'error' });
  expect(r.error).toMatch(/^Writer lock unavailable/);
  expect(gh.calls).toEqual([]);
});

it('drops a repo that left the org listing instead of reading it forever', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-sync-')); dirs.push(d);
  process.env.GH_DOCKET_SYNC_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: 'all', token: { env: 'GH_DOCKET_SYNC_TEST_TOKEN' }, owed: { ...loadConfig().owed, packs: [] } });
  const m = Mirror.writer(config.store);
  m.run("INSERT INTO repo (name, readable, seen_at) VALUES ('acme/gone', 1, '2026-01-01T00:00:00Z')");
  m.close();
  const gh = fakeGitHub({ override: url => url.pathname === '/orgs/acme/repos' ? Response.json([{ full_name: 'acme/widgets' }]) : undefined });
  await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  const r = Mirror.reader(config.store);
  const listed = r.all('SELECT name FROM repo WHERE seen_at IS NOT NULL');
  r.close();
  expect(listed).toEqual([{ name: 'acme/widgets' }]);
  expect(gh.calls.filter(c => c.includes('/repos/acme/gone/'))).toEqual([]);
});

it("ages the mirror by the repos coverage counts: an excluded repo's old feeds don't make every read sync", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-sync-')); dirs.push(d);
  const m = Mirror.writer(path.join(d, 'github.sqlite'));
  const now = Date.parse('2026-06-10T12:00:00Z');
  for (const [repo, caught] of [['acme/widgets', '2026-06-10T11:59:00Z'], ['acme/old', '2026-01-01T00:00:00Z']]) {
    m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', repo, caught);
    for (const f of ['issues', 'comments', 'review_comments']) m.run('INSERT INTO source (key, caught_up_at) VALUES (?,?)', `${f}:${repo}`, caught);
  }
  expect(feedAgeMs(m, { org: 'acme', exclude: ['old'] }, now)).toBe(60_000);
  m.close();
});

it('a backfill run before the first head sync stops where the head later starts, leaving no rows between', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-sync-')); dirs.push(d);
  process.env.GH_DOCKET_SYNC_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: ['acme/widgets'], token: { env: 'GH_DOCKET_SYNC_TEST_TOKEN' }, seedDays: 60, owed: { ...loadConfig().owed, packs: [] } });
  const day = 86_400_000, first = Date.parse('2026-06-01T00:00:00Z');
  // 150 closed rows from 59 days before the backfill: past its 60-day stop, before the head's start two days on,
  // and not open, so the one-time open seed doesn't read them either.
  const gh = fakeGitHub({ issues: Array.from({ length: 150 }, (_, i) => ({ id: 100 + i, number: i + 1, updated_at: at(new Date(first - 59 * day).toISOString(), i), state: 'closed' as const })) });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(first);
    await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch, head: false, backfill: true });
    vi.setSystemTime(first + 2 * day);
    await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  } finally { vi.useRealTimers(); }
  const m = Mirror.reader(config.store);
  expect(m.get<{ n: number }>('SELECT count(*) n FROM thread')!.n).toBe(150);
  m.close();
});

it('reads every thread with a milestone once, open or closed and older than the head window, then never again', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-sync-')); dirs.push(d);
  process.env.GH_DOCKET_SYNC_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: ['acme/widgets'], token: { env: 'GH_DOCKET_SYNC_TEST_TOKEN' }, owed: { ...loadConfig().owed, packs: [] } });
  // Closed and a year old: past the head feed's 60 days and not open, so only the milestone seed reads them.
  const old = new Date(Date.now() - 365 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const gh = fakeGitHub({ issues: [
    { id: 101, number: 1, updated_at: old, state: 'closed', milestone: { number: 2, title: 'Sprint 2' } },
    { id: 102, number: 2, updated_at: at(old, 1), state: 'closed' },
  ] });
  await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  const seeded = () => gh.calls.filter(c => c.includes('milestone=')).length;
  const once = seeded();
  await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
  const m = Mirror.reader(config.store);
  expect(m.all('SELECT number, milestone_number, milestone_title FROM thread')).toEqual([{ number: 1, milestone_number: 2, milestone_title: 'Sprint 2' }]);
  expect(m.get('SELECT done FROM source WHERE key=?', 'milestones:acme/widgets')).toEqual({ done: 1 });
  m.close();
  expect(seeded()).toBe(once);
});

describe('rows the issue list leaves behind the cursor', () => {
  // GitHub's issue list sorts and filters by an index that can lag the issue: a row whose index catches up after
  // the feed's cursor has passed its time is never listed again. Each case lags further than the trailing look,
  // except the same-second edit, which has nothing else to show it.
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const H = 3_600_000, cursor = iso(10 * 60_000);
  const limits = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
  const prDetail = (n: number, over: Record<string, unknown>) => ({
    number: n, id: `PR_${n}`, isDraft: false, state: 'OPEN', merged: false, mergedAt: null, updatedAt: iso(H), reviewDecision: null,
    headRefName: `${n}-branch`, headRefOid: 'h1', baseRefName: 'main', author: { __typename: 'User', login: 'dev-a' },
    reviewRequests: { pageInfo: { hasNextPage: false }, nodes: [] }, timelineItems: { nodes: [] },
    reviews: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    commits: { totalCount: 0, nodes: [] }, closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] }, ...over,
  });
  /** GraphQL answering the open-PR scan with `open` and a detail read from `detail`. */
  const graphql = (open: number[], detail: Record<number, unknown>) => (url: URL, init?: RequestInit) => {
    if (url.pathname !== '/graphql') return undefined;
    const { query } = JSON.parse(String(init!.body));
    if (query.includes('pullRequests(states: OPEN')) {
      const nodes = open.map(number => ({ number, headRefOid: 'h1', updatedAt: iso(H), reviewDecision: null, isDraft: false, reviews: { totalCount: 0 }, reviewThreads: { totalCount: 0 } }));
      return Response.json({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } }, { headers: limits });
    }
    const repository = Object.fromEntries([...query.matchAll(/p(\d+): pullRequest/g)].map(([, n]) => [`p${n}`, detail[Number(n)] ?? null]));
    return Response.json({ data: { repository } }, { headers: limits });
  };
  /** A store whose feeds caught up at `cursor`, holding these threads as last read. */
  function caughtUp(threads: Array<{ number: number; pr?: boolean; updated: string; assignees?: string[] }>) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-lag-')); dirs.push(d);
    process.env.GH_DOCKET_SYNC_TEST_TOKEN = 'fixture';
    const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: ['acme/widgets'], token: { env: 'GH_DOCKET_SYNC_TEST_TOKEN' }, owed: { ...loadConfig().owed, packs: [] } });
    const m = Mirror.writer(config.store);
    for (const f of ['issues', 'comments', 'review_comments']) m.run('INSERT INTO source (key, cursor, caught_up_at) VALUES (?,?,?)', `${f}:acme/widgets`, cursor, cursor);
    m.run("INSERT INTO source (key, done) VALUES ('open:acme/widgets', 1)");
    for (const t of threads) {
      m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES ('acme/widgets',?,?,?,'open',?,'someone','2026-01-01T00:00:00Z',?,'u',?)`,
        t.number, 100 + t.number, t.pr ? 1 : 0, `Thread ${t.number}`, t.updated, m.next());
      for (const a of t.assignees ?? []) m.run("INSERT INTO thread_assignee VALUES ('acme/widgets',?,?)", t.number, a);
      if (t.pr) m.run(`INSERT INTO pull (repo, number, author, head_sha, draft, state, merged, detail_at, seq) VALUES ('acme/widgets',?,'dev-a','h1',0,'OPEN',0,?,?)`, t.number, t.updated, m.next());
    }
    return { config, m };
  }
  const read = <T>(config: { store: string }, sql: string, ...p: Array<string | number>) => {
    const r = Mirror.reader(config.store);
    try { return r.all<T>(sql, ...p); } finally { r.close(); }
  };
  // Another thread updated at the cursor: what the list does show.
  const latest = { id: 106, number: 6, updated_at: cursor };

  it('closes a PR that merged while the list lagged, once the open-PR scan stops listing it', async () => {
    const { config, m } = caughtUp([{ number: 5, pr: true, updated: iso(3 * H) }]);
    m.close();
    const merged = iso(2 * H);
    const gh = fakeGitHub({
      issues: [{ id: 105, number: 5, state: 'closed', updated_at: merged, closed_at: merged, pr: { merged_at: merged }, indexed_at: iso(3 * H) }, latest],
      override: graphql([], { 5: prDetail(5, { state: 'MERGED', merged: true, mergedAt: merged, updatedAt: merged }) }),
    });
    expect((await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch })).ok).toBe(true);
    expect(read(config, 'SELECT state, merged_at FROM thread WHERE number=5')).toEqual([{ state: 'closed', merged_at: merged }]);
    expect(read(config, 'SELECT state, merged FROM pull WHERE number=5')).toEqual([{ state: 'MERGED', merged: 1 }]);
  });

  it('reads the detail of a PR again when it moves after it closed, once for each move', async () => {
    const { config, m } = caughtUp([{ number: 5, pr: true, updated: iso(3 * H) }]);
    const moved = iso(2 * H);
    m.run("UPDATE thread SET state='closed', updated_at=? WHERE number=5", moved);
    m.run("UPDATE pull SET state='MERGED', merged=1 WHERE number=5");
    m.close();
    let reads = 0;
    const answer = graphql([], { 5: prDetail(5, { state: 'MERGED', merged: true, reviewDecision: 'APPROVED', updatedAt: moved }) });
    const gh = fakeGitHub({
      issues: [{ id: 105, number: 5, state: 'closed', updated_at: moved, closed_at: moved, pr: { merged_at: moved } }, latest],
      override: (url, init) => { if (String(init?.body).includes('p5: pullRequest')) reads++; return answer(url, init); },
    });
    for (let pass = 0; pass < 2; pass++) await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
    expect(read(config, 'SELECT review_decision FROM pull WHERE number=5')).toEqual([{ review_decision: 'APPROVED' }]);
    expect(reads).toBe(1);
  });

  it('reads the history of a repo that joined after setup, and leaves setup itself to backfill', async () => {
    const { config, m } = caughtUp([]);
    const both = { ...config, repos: ['acme/widgets', 'acme/late'] };
    const gh = fakeGitHub({ issues: [latest] });
    const pass = async () => {
      await syncPass(both, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch, newRepos: true });
      return read<{ key: string }>(config, "SELECT key FROM source WHERE key LIKE '%-backfill:acme/late' AND done=1 ORDER BY key").map(r => r.key.split('-')[0]);
    };
    expect(await pass()).toEqual([]);
    for (const f of ['issues', 'comments', 'review_comments']) m.run('INSERT INTO source (key, done) VALUES (?,1)', `${f}-backfill:acme/widgets`);
    m.close();
    expect(await pass()).toEqual(['comments', 'issues', 'review_comments']);
  });

  it('reads a thread again when a comment is newer than its row, and never stores an issue that moved elsewhere', async () => {
    // Read once: a second boundary between storing the row and checking it would make two readings differ.
    const stored = iso(3 * H);
    const { config, m } = caughtUp([{ number: 8, updated: stored, assignees: ['dev-a'] }, { number: 10, updated: stored }]);
    for (const n of [8, 10]) {
      m.run(`INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (?,'acme/widgets',?,'dev-a','Over to you',?,?,'u',?)`,
        800 + n, n, iso(2 * H), iso(2 * H), m.next());
    }
    m.close();
    const transferred = { ...issue({ id: 110, number: 293, updated_at: iso(H) }), repository_url: 'https://api.github.com/repos/acme/elsewhere' };
    const gh = fakeGitHub({
      issues: [{ id: 108, number: 8, updated_at: iso(2 * H - 1000), assignees: ['dev-b'], indexed_at: iso(3 * H) }, latest],
      override: url => url.pathname === '/repos/acme/widgets/issues/10' ? Response.json(transferred, { headers: limits }) : undefined,
    });
    await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
    expect(read(config, 'SELECT login FROM thread_assignee WHERE number=8')).toEqual([{ login: 'dev-b' }]);
    expect(read(config, 'SELECT number, updated_at FROM thread WHERE number IN (10, 293)')).toEqual([{ number: 10, updated_at: stored }]);
  });

  it('catches an edit in the same second as the last read, which leaves updated_at where it was', async () => {
    const same = iso(15 * 60_000);
    const { config, m } = caughtUp([{ number: 9, updated: same, assignees: ['dev-a'] }]);
    m.close();
    const gh = fakeGitHub({ issues: [{ id: 109, number: 9, updated_at: same, assignees: ['dev-b'] }, latest] });
    await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch });
    expect(read(config, 'SELECT login FROM thread_assignee WHERE number=9')).toEqual([{ login: 'dev-b' }]);
  });
});

it("rechecks a reader's decisive answers beside the feeds, so a slow feed doesn't use up the budget first", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-sync-')); dirs.push(d);
  process.env.GH_DOCKET_SYNC_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: ['acme/widgets'], token: { env: 'GH_DOCKET_SYNC_TEST_TOKEN' },
    owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  const m = Mirror.writer(config.store);
  const iso = new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES ('acme/widgets',20,20,0,'open','Card','rev-b',?,?,'u',?)`, iso, iso, m.next());
  m.run(`INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (77,'acme/widgets',20,'rev-b','@dev-a a question',?,?,'u',?)`, iso, iso, m.next());
  m.close();
  const gh = fakeGitHub({});
  // Every feed request takes longer than the whole pass may.
  const slow = (async (input: string | URL | Request, init?: RequestInit) => {
    if (/\/(issues|comments)\b/.test(new URL(String(input)).pathname) && !String(input).includes('/reactions')) await new Promise(r => setTimeout(r, 800));
    return gh.fetch(input, init);
  }) as typeof globalThis.fetch;
  await syncPass(config, { budgetMs: 500, waitMs: 1_000, fetch: slow, listedFor: 'dev-a' });
  expect(gh.calls).toContain('/repos/acme/widgets/issues/comments/77/reactions?per_page=100');
});
