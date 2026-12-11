import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { GitHub } from '../../src/mirror/github.js';
import { fetchDetail, scanOpen } from '../../src/mirror/detail.js';

const REPO = 'acme/widgets';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const store = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-detail-')); dirs.push(d); return Mirror.writer(path.join(d, 'github.sqlite')); };
/** A GitHub whose GraphQL endpoint always gives this body. */
const graphql = (body: unknown) => new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0,
  fetch: (async () => Response.json(body, { headers: { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) } })) as typeof globalThis.fetch });

it('counts only a NOT_FOUND as gone; any other null answer keeps the stored facts and stays unread', async () => {
  const m = store();
  m.run(`INSERT INTO pull (repo, number, author, head_sha, draft, state, merged, detail_at, seq) VALUES (?,1,'dev-a','abc123',0,'OPEN',0,'2026-06-01T00:00:00Z',?)`, REPO, m.next());
  const gh = graphql({ data: { repository: { p1: null, p2: null } }, errors: [
    { path: ['repository', 'p1'], message: 'Something went wrong while executing your query.' },
    { type: 'NOT_FOUND', path: ['repository', 'p2'], message: 'Could not resolve to a PullRequest with the number of 2.' },
  ] });
  const r = await fetchDetail(m, gh, REPO, [1, 2], { deadline: Date.now() + 10_000 });
  expect(r).toEqual({ fetched: 0, missing: [2], failed: [1] });
  expect(m.get('SELECT head_sha, detail_error FROM pull WHERE number=1')).toEqual({ head_sha: 'abc123', detail_error: 'Something went wrong while executing your query.' });
  expect(m.get<{ n: number }>('SELECT count(*) n FROM pull WHERE number=2')!.n).toBe(1);
  m.close();
});

const prNode = (n: number, over: Record<string, unknown> = {}) => ({
  number: n, id: `PR_${n}`, isDraft: false, state: 'OPEN', merged: false, mergedAt: null, updatedAt: '2026-06-02T00:00:00Z', reviewDecision: null,
  headRefName: `${n}-branch`, headRefOid: 'def456', baseRefName: 'main', author: { __typename: 'User', login: 'dev-a' },
  reviewRequests: { pageInfo: { hasNextPage: false }, nodes: [] },
  reviews: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  commits: { totalCount: 1, nodes: [{ commit: { oid: 'def456', committedDate: '2026-06-02T00:00:00Z', authoredDate: '2026-06-02T00:00:00Z', messageHeadline: 'work', parents: { totalCount: 1 }, author: { user: { login: 'dev-a' } } } }] },
  closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
  ...over,
});

it('stores when each pending reviewer was last asked, from the latest request event naming them', async () => {
  const m = store();
  const user = (login: string) => ({ __typename: 'User', login });
  const asked = (login: string, createdAt: string) => ({ createdAt, requestedReviewer: user(login) });
  const gh = graphql({ data: { repository: { p1: prNode(1, {
    reviewRequests: { pageInfo: { hasNextPage: false }, nodes: ['rev-b', 'rev-c', 'rev-d'].map(l => ({ requestedReviewer: user(l) })) },
    // rev-b asked, then asked again; rev-c once; rev-d has no event in the window read.
    timelineItems: { nodes: [asked('rev-b', '2026-01-01T00:00:00Z'), asked('rev-c', '2026-02-01T00:00:00Z'), asked('Rev-B', '2026-03-01T00:00:00Z')] },
  }) } } });
  await fetchDetail(m, gh, REPO, [1], { deadline: Date.now() + 10_000 });
  expect(m.all('SELECT reviewer, requested_at FROM review_request WHERE number=1 ORDER BY reviewer')).toEqual([
    { reviewer: 'rev-b', requested_at: '2026-03-01T00:00:00Z' }, { reviewer: 'rev-c', requested_at: '2026-02-01T00:00:00Z' }, { reviewer: 'rev-d', requested_at: '' }]);
  m.close();
});

it('never prunes from a partial answer: a field error, a capped list, or fewer reviews than the total promises', async () => {
  const m = store();
  m.run(`INSERT INTO pull (repo, number, author, head_sha, draft, state, merged, detail_at, seq) VALUES (?,1,'dev-a','abc123',0,'OPEN',0,'2026-06-01T00:00:00Z',?)`, REPO, m.next());
  m.run(`INSERT INTO pull (repo, number, author, head_sha, draft, state, merged, detail_at, seq) VALUES (?,2,'dev-a','abc123',0,'OPEN',0,'2026-06-01T00:00:00Z',?)`, REPO, m.next());
  m.run(`INSERT INTO link VALUES (?,2,?,11,'closing')`, REPO, REPO);
  m.run(`INSERT INTO review (id, repo, number, author, state, body, commit_oid, submitted_at, seq) VALUES (500,?,2,'rev-b','CHANGES_REQUESTED','Fix it','abc123','2026-06-01T12:00:00Z',?)`, REPO, m.next());
  const gh = graphql({ data: { repository: {
    // PR 1: its head commit field errored and came back null.
    p1: prNode(1, { headRefOid: null }),
    // PR 2: ten of more closing references, and one review of the two its total counts.
    p2: prNode(2, {
      closingIssuesReferences: { pageInfo: { hasNextPage: true }, nodes: [{ number: 12, repository: { nameWithOwner: REPO } }] },
      reviews: { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ databaseId: 501, id: 'R_501', state: 'APPROVED', body: '', submittedAt: '2026-06-02T12:00:00Z', url: null, author: { __typename: 'User', login: 'rev-c' }, commit: { oid: 'def456' } }] },
    }),
  } }, errors: [{ path: ['repository', 'p1', 'headRefOid'], message: 'Something went wrong while executing your query.' }] });
  const r = await fetchDetail(m, gh, REPO, [1, 2], { deadline: Date.now() + 10_000 });
  expect(r).toEqual({ fetched: 1, missing: [], failed: [1] });
  expect(m.get('SELECT head_sha FROM pull WHERE number=1')).toEqual({ head_sha: 'abc123' });
  expect(m.all<{ issue_number: number }>('SELECT issue_number FROM link WHERE pr_number=2 ORDER BY issue_number').map(l => l.issue_number)).toEqual([11, 12]);
  expect(m.all<{ id: number }>('SELECT id FROM review WHERE number=2 ORDER BY id').map(x => x.id)).toEqual([500, 501]);
  m.close();
});

it('gives a card a new sequence when a PR stops linking to it, since no row of the card itself changed', async () => {
  const m = store();
  for (const n of [11, 12]) {
    m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,?,?,0,'open','Card','rev-b',?,?,'u',?)`,
      REPO, n, n, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', m.next());
  }
  m.run(`INSERT INTO link VALUES (?,2,?,11,'closing'), (?,2,?,12,'closing')`, REPO, REPO, REPO, REPO);
  const before = m.sequence();
  const gh = graphql({ data: { repository: { p2: prNode(2, {
    closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [{ number: 12, repository: { nameWithOwner: REPO } }] },
  }) } } });
  await fetchDetail(m, gh, REPO, [2], { deadline: Date.now() + 10_000 });
  expect(m.all('SELECT number FROM thread WHERE seq > ? ORDER BY number', before)).toEqual([{ number: 11 }]);
  m.close();
});

/** Open PRs 1..count served 100 a page in either creation order; `beforePage` runs before each answer. */
function openPrs(count: number, beforePage: (open: number[], calls: number) => void = () => {}) {
  let open = Array.from({ length: count }, (_, i) => i + 1);
  const calls: string[] = [];
  const fetch = (async (_: unknown, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init!.body));
    const direction = /direction: DESC/.test(query) ? 'DESC' : 'ASC';
    calls.push(direction);
    beforePage(open, calls.length);
    const order = direction === 'ASC' ? open : [...open].reverse();
    const from = variables.after ? order.indexOf(Number(variables.after.split(':')[1])) + 1 : 0;
    const nodes = order.slice(from, from + 100).map(number => ({ number, headRefOid: 'h', updatedAt: 'u', reviewDecision: null, isDraft: false, reviews: { totalCount: 0 }, reviewThreads: { totalCount: 0 } }));
    return Response.json({ data: { repository: { pullRequests: { totalCount: open.length, pageInfo: { hasNextPage: from + 100 < order.length, endCursor: `${direction}:${nodes.at(-1)?.number}` }, nodes } } } },
      { headers: { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) } });
  }) as typeof globalThis.fetch;
  return { gh: new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch }), calls, close: (n: number) => { open = open.filter(x => x !== n); } };
}

it('scans a repo with one page of open PRs in one query', async () => {
  const { gh, calls } = openPrs(13);
  expect((await scanOpen(gh, REPO)).length).toBe(13);
  expect(calls).toEqual(['ASC']);
});

it('walks a large repo from both ends until they meet, reading every PR open throughout though one closes mid-scan', async () => {
  // 401 open PRs, so the walks meet past their second pages. PR 1, already read, closes before the second answer.
  let closer: (n: number) => void = () => {};
  const fake = openPrs(401, (_, call) => { if (call === 2) closer(1); });
  closer = fake.close;
  const numbers = new Set((await scanOpen(fake.gh, REPO)).map(r => r.number));
  expect([...Array(401).keys()].map(i => i + 1).filter(n => n > 1 && !numbers.has(n))).toEqual([]);
});
