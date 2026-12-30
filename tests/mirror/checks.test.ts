import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { GitHub } from '../../src/mirror/github.js';
import { readChecks, storeChecks } from '../../src/mirror/checks.js';
import { syncPass } from '../../src/mirror/sync.js';
import { coverage } from '../../src/owed/engine.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import type { Config } from '../../src/config.js';
import { fakeGitHub } from './fake-github.js';

const REPO = 'acme/widgets';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const limits = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
function store() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-checks-')); dirs.push(d);
  const file = path.join(d, 'github.sqlite');
  return { file, m: Mirror.writer(file) };
}
function pull(m: Mirror, n: number, over: { checks?: string; mergeable?: string } = {}) {
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq)
    VALUES (?,?,?,1,'open','PR','dev-a',?,?,'u',?)`, REPO, n, n, ago(600), ago(60), m.next());
  m.run(`INSERT INTO pull (repo, number, author, head_sha, base_ref, draft, state, merged, updated_at, reviews_total, threads_total, threads_unresolved, detail_at, checks, mergeable, seq)
    VALUES (?,?,'dev-a','h1','main',0,'OPEN',0,?,0,0,0,?,?,?,?)`, REPO, n, ago(60), ago(5), over.checks ?? null, over.mergeable ?? null, m.next());
}
const node = (number: number, checks: string | null, mergeable: string, headRefOid = 'h1') =>
  ({ number, headRefOid, mergeable, statusCheckRollup: checks && { state: checks } });
const page = (nodes: unknown[], errors?: unknown[]) =>
  Response.json({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }, ...(errors ? { errors } : {}) }, { headers: limits });
const client = (answer: () => Response) => new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch: (async () => answer()) as typeof globalThis.fetch });
const stored = (m: Mirror) => m.all<{ number: number; checks: string | null; mergeable: string | null }>('SELECT number, checks, mergeable FROM pull ORDER BY number').map(p => [p.number, p.checks, p.mergeable]);

it("keeps what GitHub hasn't worked out, or failed to answer, apart from a pass, and stores only for the head it read", async () => {
  const { m } = store();
  for (const n of [1, 2, 3, 4]) pull(m, n);
  pull(m, 5, { checks: 'SUCCESS', mergeable: 'MERGEABLE' });
  const { rows, error: refused } = await readChecks(client(() => page([
    node(1, 'FAILURE', 'CONFLICTING'),
    node(2, null, 'UNKNOWN'), // no checks at all, and mergeability still being worked out
    node(3, null, 'MERGEABLE'), // its checks field failed: null, like PR 2's, but with an error
    node(4, 'SUCCESS', 'MERGEABLE', 'h2'), // pushed to since its detail was read
    node(5, 'SUCCESS', 'UNKNOWN'),
  ], [{ path: ['repository', 'pullRequests', 'nodes', 2, 'statusCheckRollup'], message: 'Resource not accessible' }])), REPO);
  storeChecks(m, REPO, rows);
  expect(refused).toBe('Resource not accessible');
  expect(stored(m)).toEqual([[1, 'FAILURE', 'CONFLICTING'], [2, 'NONE', null], [3, null, 'MERGEABLE'], [4, null, null], [5, 'SUCCESS', null]]);
  m.close();
});

it('gives a PR a new sequence when its checks finish, not when its mergeability changes', () => {
  const { m } = store();
  pull(m, 1, { checks: 'PENDING', mergeable: 'MERGEABLE' });
  pull(m, 2, { checks: 'SUCCESS', mergeable: 'MERGEABLE' });
  const before = m.sequence();
  storeChecks(m, REPO, [{ number: 1, headRefOid: 'h1', checks: 'FAILURE', mergeable: 'MERGEABLE' }, { number: 2, headRefOid: 'h1', checks: 'SUCCESS', mergeable: 'CONFLICTING' }]);
  expect(stored(m)).toEqual([[1, 'FAILURE', 'MERGEABLE'], [2, 'SUCCESS', 'CONFLICTING']]);
  expect(m.all('SELECT number FROM pull WHERE seq > ?', before)).toEqual([{ number: 1 }]);
  m.close();
});

/** Passes over a store with one open PR, its checks query answered by `checks`. */
function passes(checks: (ask: number, login: string) => Response, detail: Record<string, unknown> = {}, more: Partial<Config> = {}) {
  const { file, m } = store();
  process.env.GH_DOCKET_CHECKS_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: file, repos: [REPO], token: { env: 'GH_DOCKET_CHECKS_TEST_TOKEN' }, owed: { ...loadConfig().owed, packs: [] }, ...more });
  pull(m, 1, { checks: 'SUCCESS', mergeable: 'MERGEABLE' });
  m.close();
  let asks = 0;
  const head = String(detail.headRefOid ?? 'h1');
  const gh = fakeGitHub({ override: (url, init) => {
    if (url.pathname !== '/graphql') return undefined;
    const { query } = JSON.parse(String(init!.body));
    const login = new Headers(init!.headers).get('authorization')!.replace('Bearer ', '');
    if (query.includes('statusCheckRollup')) return checks(++asks, login);
    if (login !== 'fixture') return new Response('', { status: 500 }); // the checks login reads nothing else
    if (query.includes('pullRequests(states: OPEN')) {
      return page([{ number: 1, headRefOid: head, updatedAt: ago(1), reviewDecision: 'APPROVED', isDraft: false, reviews: { totalCount: 0 }, reviewThreads: { totalCount: 0 } }]);
    }
    const none = { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
    return Response.json({ data: { repository: { p1: { number: 1, id: 'PR_1', isDraft: false, state: 'OPEN', merged: false, mergedAt: null, updatedAt: ago(1), reviewDecision: 'APPROVED',
      headRefName: 'b', headRefOid: head, baseRefName: 'main', author: { __typename: 'User', login: 'dev-a' }, reviewRequests: none, timelineItems: { nodes: [] },
      reviews: none, reviewThreads: none, commits: none, closingIssuesReferences: none, ...detail } } } }, { headers: limits });
  } });
  const read = <T>(fn: (m: Mirror) => T): T => { const r = Mirror.writer(file); try { return fn(r); } finally { r.close(); } };
  return { pass: () => syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch: gh.fetch }), read, asks: () => asks };
}
const error = (m: Mirror, key: string) => m.get<{ last_error: string | null }>('SELECT last_error FROM source WHERE key=?', `${key}:${REPO}`)?.last_error;

/** What owed is told when a kind rests on checks and nothing else. */
const covered = (m: Mirror) => coverage(m, { kinds: [{ id: 'k', title: 'k', next: 'n', needs: ['checks'], run: () => [] }], seeds: [] }, { freshnessMs: 5 * 60_000, org: 'acme', exclude: [] })
  .problems.filter(p => p.includes('checks:'));

it('a checks read that keeps failing leaves the scan and detail whole, and its old answers stand 15 minutes', async () => {
  const s = passes(() => new Response('', { status: 502 }));
  s.read(m => m.run('INSERT INTO source (key, caught_up_at) VALUES (?,?)', `checks:${REPO}`, ago(10)));
  expect((await s.pass()).ok).toBe(true);
  expect(s.read(m => [error(m, 'scan'), error(m, 'detail'), m.get('SELECT review_decision d FROM pull')])).toEqual([null, null, { d: 'APPROVED' }]);
  expect(s.read(m => [error(m, 'checks'), stored(m)])).toEqual(['GitHub GraphQL HTTP 502', [[1, 'SUCCESS', 'MERGEABLE']]]);
  // A kind that rests on checks can't call its list whole.
  expect(s.read(covered)).toEqual([`failed: checks:${REPO} (GitHub GraphQL HTTP 502)`]);
  s.read(m => m.run('UPDATE source SET caught_up_at=? WHERE key=?', ago(16), `checks:${REPO}`));
  await s.pass();
  expect(s.read(stored)).toEqual([[1, null, null]]);
});

it('asks a failed page once more, and shows the answer for a commit pushed since the last pass', async () => {
  const s = passes(ask => ask === 1 ? new Response('', { status: 502 }) : page([node(1, 'PENDING', 'CONFLICTING', 'h2')]), { headRefOid: 'h2' });
  await s.pass();
  expect(s.asks()).toBe(2);
  expect(s.read(m => [error(m, 'checks'), stored(m), covered(m)])).toEqual([null, [[1, 'PENDING', 'CONFLICTING']], []]);
});

it("drops a pushed-to PR's old answers when no answer for the new commit came", async () => {
  const s = passes(() => page([node(1, 'SUCCESS', 'MERGEABLE', 'h1')]), { headRefOid: 'h2' });
  await s.pass();
  expect(s.read(stored)).toEqual([[1, null, null]]);
});

it("tells status and owed when the token may not read checks, though the PR's other answers came", async () => {
  const s = passes(() => page([{ number: 1, headRefOid: 'h1', mergeable: 'CONFLICTING', statusCheckRollup: null }],
    [{ type: 'FORBIDDEN', path: ['repository', 'pullRequests', 'nodes', 0, 'statusCheckRollup'], message: 'Resource not accessible by personal access token' }]));
  expect((await s.pass()).ok).toBe(true);
  expect(s.read(stored)).toEqual([[1, null, 'CONFLICTING']]);
  expect(s.read(covered)).toEqual([`failed: checks:${REPO} (Resource not accessible by personal access token)`]);
});

it('reads checks, and only checks, as the login named for them, whose spent quota stops nothing else', async () => {
  process.env.GH_DOCKET_CHECKS_LOGIN = 'second';
  const as = { checks: { reader: 'reader-bot', token: { env: 'GH_DOCKET_CHECKS_LOGIN' } } };
  const logins: string[] = [];
  const ok = passes((_, login) => { logins.push(login); return page([node(1, 'FAILURE', 'MERGEABLE')]); }, {}, as);
  expect((await ok.pass()).ok).toBe(true);
  expect([logins, ok.read(stored)]).toEqual([['second'], [[1, 'FAILURE', 'MERGEABLE']]]);

  const wrong = passes(() => page([node(1, 'FAILURE', 'MERGEABLE')]), {}, { checks: { ...as.checks, reader: 'dev-a' } });
  await wrong.pass();
  expect([wrong.asks(), wrong.read(m => error(m, 'checks'))]).toEqual([0, 'Reader principal is not dev-a; nothing read']);

  const spent = passes(() => Response.json({ data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }), {}, as);
  expect(await spent.pass()).toMatchObject({ ok: true, stoppedBy: null });
  expect(spent.read(m => [error(m, 'checks'), m.get('SELECT review_decision d FROM pull')])).toEqual(['GraphQL rate limited', { d: 'APPROVED' }]);
});
