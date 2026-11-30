import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { syncPass, feedAgeMs } from '../../src/mirror/sync.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import { fakeGitHub, at } from './fake-github.js';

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
