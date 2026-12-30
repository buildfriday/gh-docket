import type { Mirror } from './store.js';
import { QuotaError } from './github.js';
import type { GitHub } from './github.js';
import { actorLogin, actorType, touchThread } from './ingest.js';
import { stamp } from './feeds.js';

export const BATCH = 20;
const now = () => stamp(Date.now());

const ACTOR = '{ __typename login }';
const REVIEWER = '{ __typename ... on User { login } ... on Team { slug } ... on Bot { login } ... on Mannequin { login } }';
const REVIEW_NODE = `{ databaseId id state body submittedAt url author ${ACTOR} commit { oid } }`;
const THREAD_NODE = '{ id isResolved isOutdated path line comments(first: 1) { nodes { databaseId } } }';
const PR_FIELDS = `
  number id isDraft state merged mergedAt updatedAt reviewDecision headRefName headRefOid baseRefName
  author ${ACTOR}
  reviewRequests(first: 100) { pageInfo { hasNextPage } nodes { requestedReviewer ${REVIEWER} } }
  timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 20) {
    nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer ${REVIEWER} } }
  }
  reviews(first: 50) { totalCount pageInfo { hasNextPage endCursor } nodes ${REVIEW_NODE} }
  reviewThreads(first: 60) { totalCount pageInfo { hasNextPage endCursor } nodes ${THREAD_NODE} }
  commits(last: 40) {
    totalCount nodes { commit { oid committedDate authoredDate messageHeadline parents { totalCount } author { user { login } } } }
  }
  closingIssuesReferences(first: 100) { pageInfo { hasNextPage } nodes { number repository { nameWithOwner } } }`;

const split = (repo: string) => { const [owner, name] = repo.split('/'); return { owner, name }; };

export interface ScanRow {
  number: number; headRefOid: string; updatedAt: string; reviewDecision: string | null; isDraft: boolean;
  reviews: number; threads: number; unresolved: number | null;
}

/**
 * Every open PR in a repo, `fields` of each, a page at a time to `read` with that page's field errors.
 * One page oldest-first answers most repos. A repo with more open PRs is also walked newest-first, at the same
 * time, and each walk stops when it reaches a PR the other has read: the two have met.
 */
export async function walkOpen(
  gh: GitHub, repo: string, options: { fields: string; size: number; attempts?: number }, read: (nodes: any[], errors: any[]) => void,
): Promise<void> {
  const { owner, name } = split(repo);
  const seenBy = { ASC: new Set<number>(), DESC: new Set<number>() };
  const ask = async (direction: 'ASC' | 'DESC', after: string | null) => {
    const query = `query($owner:String!,$name:String!,$after:String){ repository(owner:$owner,name:$name){
      pullRequests(states: OPEN, first: ${options.size}, after: $after, orderBy: { field: CREATED_AT, direction: ${direction} }) {
        pageInfo { hasNextPage endCursor }
        nodes { ${options.fields} } } } }`;
    for (let left = options.attempts ?? 1; ; left--) {
      try { return await gh.graphql(query, { owner, name, after }); }
      catch (e) { if (e instanceof QuotaError || left <= 1) throw e; }
    }
  };
  const page = async (direction: 'ASC' | 'DESC', after: string | null) => {
    const { data, errors } = await ask(direction, after);
    const conn = data?.repository?.pullRequests;
    if (!conn) throw new Error(`no pullRequests for ${repo}`);
    const other = seenBy[direction === 'ASC' ? 'DESC' : 'ASC'];
    let met = false;
    for (const n of conn.nodes) {
      if (other.has(n.number)) met = true;
      seenBy[direction].add(n.number);
    }
    read(conn.nodes, errors);
    return met || !conn.pageInfo.hasNextPage ? null : conn.pageInfo.endCursor as string;
  };
  const walk = async (direction: 'ASC' | 'DESC', after: string | null) => { while (after) after = await page(direction, after); };
  const next = await page('ASC', null);
  if (next) await Promise.all([walk('ASC', next), (async () => walk('DESC', await page('DESC', null)))()]);
}

/**
 * The light scan of every open PR: head, review state and counts, compared with the store. Dismissing a
 * review does not move the issue feed; this catches it. Thread resolution is checked by unresolvedNow,
 * which costs a fraction of reading every thread here (2.1s against 4.5s per 100 PRs on a large repo).
 */
export async function scanOpen(gh: GitHub, repo: string): Promise<ScanRow[]> {
  const rows = new Map<number, ScanRow>();
  const fields = 'number headRefOid updatedAt reviewDecision isDraft reviews { totalCount } reviewThreads { totalCount }';
  await walkOpen(gh, repo, { fields, size: 100 }, nodes => {
    for (const n of nodes) {
      rows.set(n.number, { number: n.number, headRefOid: n.headRefOid, updatedAt: n.updatedAt, reviewDecision: n.reviewDecision,
        isDraft: n.isDraft, reviews: n.reviews.totalCount, threads: n.reviewThreads.totalCount, unresolved: null });
    }
  });
  return [...rows.values()];
}

/**
 * Review threads the store holds as unresolved on open PRs, asked by node id: a thread resolved since,
 * or gone, names a PR whose detail is stale. Resolving a thread doesn't move the PR's updatedAt.
 * Unresolving one without a reply is not caught here; the next reply or push catches it.
 */
export async function resolvedSince(
  m: Mirror, gh: GitHub, deadline: number,
): Promise<{ prs: Map<string, Set<number>>; checked: number; complete: boolean }> {
  const ids = m.all<{ node_id: string; repo: string; number: number }>(`SELECT rt.node_id, rt.repo, rt.number FROM review_thread rt
    JOIN thread t ON t.repo=rt.repo AND t.number=rt.number WHERE t.state='open' AND rt.resolved=0`);
  const prs = new Map<string, Set<number>>();
  let checked = 0, complete = true;
  const batches: Array<typeof ids> = [];
  for (let i = 0; i < ids.length; i += 100) batches.push(ids.slice(i, i + 100));
  const query = 'query($ids:[ID!]!){ nodes(ids:$ids){ ... on PullRequestReviewThread { id isResolved } } }';
  await Promise.all(Array.from({ length: Math.min(3, batches.length) }, async () => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      if (Date.now() >= deadline) { complete = false; continue; }
      const { data } = await gh.graphql(query, { ids: batch.map(b => b.node_id) });
      const byId = new Map<string, any>((data?.nodes ?? []).filter(Boolean).map((n: any) => [n.id, n]));
      for (const t of batch) {
        const n = byId.get(t.node_id);
        if (!n || n.isResolved) (prs.get(t.repo) ?? prs.set(t.repo, new Set()).get(t.repo)!).add(t.number);
      }
      checked += batch.length;
    }
  }));
  return { prs, checked, complete };
}

/** Open PRs whose stored detail no longer matches the scan, or that have none. */
export function staleFromScan(m: Mirror, repo: string, scan: ScanRow[]): number[] {
  const stored = new Map(m.all<any>(`SELECT number, head_sha, updated_at, review_decision, draft, reviews_total, threads_total,
    threads_unresolved, state FROM pull WHERE repo=?`, repo).map(r => [r.number, r]));
  // A pending request stored before its time was read: one detail read fills it in.
  const untimed = new Set(m
    .all<{ number: number }>('SELECT DISTINCT number FROM review_request WHERE repo=? AND requested_at IS NULL', repo)
    .map(r => r.number));
  return scan.filter(s => {
    const p = stored.get(s.number);
    if (!p || untimed.has(s.number)) return true;
    return p.state !== 'OPEN' || p.head_sha !== s.headRefOid || p.updated_at !== s.updatedAt
      || (p.review_decision ?? null) !== (s.reviewDecision ?? null) || !!p.draft !== s.isDraft
      || p.reviews_total !== s.reviews || p.threads_total !== s.threads
      || (s.unresolved !== null && p.threads_unresolved !== s.unresolved);
  }).map(s => s.number);
}

async function pageConnection(gh: GitHub, repo: string, number: number, field: 'reviews' | 'reviewThreads', after: string): Promise<any[]> {
  const { owner, name } = split(repo);
  const shape = field === 'reviews'
    ? `reviews(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes ${REVIEW_NODE} }`
    : `reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes ${THREAD_NODE} }`;
  const query = `query($owner:String!,$name:String!,$n:Int!,$after:String){
    repository(owner:$owner,name:$name){ pullRequest(number:$n){ ${shape} } } }`;
  const out: any[] = [];
  let cursor: string | null = after;
  while (cursor) {
    const { data, errors } = await gh.graphql(query, { owner, name, n: number, after: cursor });
    // A field error leaves nulls (isResolved null would store as unresolved): the whole read fails instead.
    if (errors.length) throw new Error(`${repo}#${number} ${field} page: ${String(errors[0]?.message ?? 'field error').slice(0, 150)}`);
    const conn = data?.repository?.pullRequest?.[field];
    if (!conn) throw new Error(`${repo}#${number} ${field} page missing`);
    out.push(...conn.nodes);
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  }
  return out;
}

export interface DetailResult { fetched: number; missing: number[]; failed: number[] }

/**
 * Re-read PRs in batches of at most 20. A PR's reviews, threads, requests and links are a complete
 * set, replaced whole, only when every connection was read to the end: a connection that hit its cap, or
 * came back with fewer distinct ids than its total, is added to and never pruned. A PR GitHub says doesn't exist
 * (NOT_FOUND: transferred, deleted) is recorded on its own row and does not fail its batch. Any other null
 * answer is a failed read: the stored facts stay, the row records the error, and the PR is not caught up.
 */
export async function fetchDetail(
  m: Mirror, gh: GitHub, repo: string, numbers: number[], options: { branchPattern?: RegExp | null; deadline: number; batch?: number },
): Promise<DetailResult> {
  const size = Math.min(options.batch ?? BATCH, BATCH);
  const result: DetailResult = { fetched: 0, missing: [], failed: [] };
  const { owner, name } = split(repo);
  for (let i = 0; i < numbers.length; i += size) {
    if (Date.now() >= options.deadline) break;
    const chunk = numbers.slice(i, i + size);
    const aliases = chunk.map(n => `p${n}: pullRequest(number: ${n}) { ...PR }`).join('\n');
    const { data, errors } = await gh.graphql(`query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ ${aliases} } }
      fragment PR on PullRequest { ${PR_FIELDS} }`, { owner, name });
    for (const n of chunk) {
      const pr = data?.repository?.[`p${n}`];
      if (!pr) {
        const err = errors.find(e => Array.isArray(e.path) && e.path.includes(`p${n}`));
        if (err?.type !== 'NOT_FOUND') {
          result.failed.push(n);
          const message = String(err?.message ?? 'not returned, no error given').slice(0, 200);
          m.run('UPDATE pull SET detail_error=? WHERE repo=? AND number=?', message, repo, n);
          continue;
        }
        result.missing.push(n);
        m.run(`INSERT INTO pull (repo, number, detail_error, detail_at, seq) VALUES (?,?,?,?,?)
          ON CONFLICT(repo,number) DO UPDATE SET detail_error=excluded.detail_error, detail_at=excluded.detail_at`, repo, n,
          String(err?.type ?? err?.message ?? 'not returned').slice(0, 200), now(), m.next());
        continue;
      }
      // A field error inside the PR (a null commit, a missing connection) makes this read partial: keep what we had.
      const partial = errors.find(e => Array.isArray(e.path) && e.path.includes(`p${n}`));
      if (partial) {
        result.failed.push(n);
        const message = `partial answer: ${String(partial.message ?? 'field error').slice(0, 180)}`;
        m.run('UPDATE pull SET detail_error=? WHERE repo=? AND number=?', message, repo, n);
        continue;
      }
      try {
        const reviewPages = pr.reviews.pageInfo, threadPages = pr.reviewThreads.pageInfo;
        const reviews = [...pr.reviews.nodes,
          ...(reviewPages.hasNextPage ? await pageConnection(gh, repo, n, 'reviews', reviewPages.endCursor) : [])];
        const threads = [...pr.reviewThreads.nodes,
          ...(threadPages.hasNextPage ? await pageConnection(gh, repo, n, 'reviewThreads', threadPages.endCursor) : [])];
        m.tx(() => storeDetail(m, repo, pr, reviews, threads, options.branchPattern ?? null));
        result.fetched++;
      } catch (e) {
        if (e instanceof QuotaError) throw e;
        result.failed.push(n);
        m.run('UPDATE pull SET detail_error=? WHERE repo=? AND number=?', String((e as Error).message).slice(0, 200), repo, n);
      }
    }
  }
  return result;
}

function storeDetail(m: Mirror, repo: string, pr: any, reviews: any[], threads: any[], branchPattern: RegExp | null): void {
  const n = pr.number;
  const unresolved = threads.filter(t => !t.isResolved).length;
  // Checks and mergeability (checks.ts) belong to the head they were read for, so a push or a close clears them.
  m.run(`INSERT INTO pull (repo,number,node_id,author,head_ref,head_sha,base_ref,draft,state,merged,merged_at,review_decision,
      updated_at,reviews_total,threads_total,threads_unresolved,detail_at,detail_error,seq)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)
    ON CONFLICT(repo,number) DO UPDATE SET node_id=excluded.node_id,author=excluded.author,head_ref=excluded.head_ref,
    head_sha=excluded.head_sha,base_ref=excluded.base_ref,draft=excluded.draft,state=excluded.state,merged=excluded.merged,
    merged_at=excluded.merged_at,review_decision=excluded.review_decision,updated_at=excluded.updated_at,
    reviews_total=excluded.reviews_total,threads_total=excluded.threads_total,
    threads_unresolved=excluded.threads_unresolved,detail_at=excluded.detail_at,detail_error=NULL,seq=excluded.seq,
    checks=CASE WHEN excluded.state='OPEN' AND excluded.head_sha IS pull.head_sha THEN pull.checks END,
    mergeable=CASE WHEN excluded.state='OPEN' AND excluded.head_sha IS pull.head_sha AND excluded.base_ref IS pull.base_ref THEN pull.mergeable END`,
    repo, n, pr.id, actorLogin(pr.author), pr.headRefName, pr.headRefOid, pr.baseRefName, pr.isDraft ? 1 : 0, pr.state, pr.merged ? 1 : 0,
    pr.mergedAt ?? null, pr.reviewDecision ?? null, pr.updatedAt, pr.reviews.totalCount, pr.reviewThreads.totalCount, unresolved,
    now(), m.next());

  // Reviews: a complete set. A dismissed or deleted review goes away.
  const keep = new Set<number>();
  for (const r of reviews) {
    if (!r.databaseId) continue;
    keep.add(r.databaseId);
    const prev = m.get<any>('SELECT state, body, commit_oid FROM review WHERE id=?', r.databaseId);
    const commit = r.commit?.oid ?? null; // a review's commit can be null
    if (prev && prev.state === r.state && prev.body === (r.body ?? '') && prev.commit_oid === commit) continue;
    m.run(`INSERT INTO review (id,node_id,repo,number,author,author_type,state,body,commit_oid,submitted_at,html_url,seq)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, body=excluded.body, commit_oid=excluded.commit_oid,
        submitted_at=excluded.submitted_at, seq=excluded.seq`,
      r.databaseId, r.id, repo, n, actorLogin(r.author), actorType(r.author), r.state, r.body ?? '', commit,
      r.submittedAt ?? null, r.url ?? null, m.next());
  }
  if (keep.size >= pr.reviews.totalCount) {
    for (const row of m.all<{ id: number }>('SELECT id FROM review WHERE repo=? AND number=?', repo, n)) {
      if (!keep.has(row.id)) m.run('DELETE FROM review WHERE id=?', row.id);
    }
  }

  const keepThreads = new Set<string>();
  for (const t of threads) {
    keepThreads.add(t.id);
    const first = t.comments?.nodes?.[0]?.databaseId ?? null;
    const prev = m.get<any>('SELECT resolved, outdated, first_comment_id FROM review_thread WHERE node_id=?', t.id);
    if (prev && !!prev.resolved === t.isResolved && !!prev.outdated === t.isOutdated && prev.first_comment_id === first) continue;
    m.run(`INSERT INTO review_thread (node_id,repo,number,resolved,outdated,path,line,first_comment_id,seq) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(node_id) DO UPDATE SET resolved=excluded.resolved, outdated=excluded.outdated, path=excluded.path, line=excluded.line,
      first_comment_id=excluded.first_comment_id, seq=excluded.seq`,
      t.id, repo, n, t.isResolved ? 1 : 0, t.isOutdated ? 1 : 0, t.path ?? null, t.line ?? null, first, m.next());
  }
  if (keepThreads.size >= pr.reviewThreads.totalCount) {
    for (const row of m.all<{ node_id: string }>('SELECT node_id FROM review_thread WHERE repo=? AND number=?', repo, n)) {
      if (!keepThreads.has(row.node_id)) m.run('DELETE FROM review_thread WHERE node_id=?', row.node_id);
    }
  }

  m.run('DELETE FROM pr_commit WHERE repo=? AND number=?', repo, n);
  pr.commits.nodes.forEach((node: any, i: number) => {
    const c = node.commit;
    const position = pr.commits.totalCount - pr.commits.nodes.length + i;
    m.run('INSERT OR REPLACE INTO pr_commit VALUES (?,?,?,?,?,?,?,?,?)', repo, n, c.oid, position,
      c.author?.user?.login ?? null, c.committedDate, c.authoredDate, c.parents.totalCount, c.messageHeadline);
  });

  // When each reviewer was last asked: a request's age is the request's, not the PR's (a PR open since July can
  // hold a request from September). '' when none of the last 20 request events names them.
  const reviewerId = (who: any) => who?.__typename === 'Team' ? `team:${who.slug}` : actorLogin(who);
  const askedAt = new Map<string, string>();
  for (const e of pr.timelineItems?.nodes ?? []) {
    const id = e?.createdAt ? reviewerId(e.requestedReviewer) : null;
    if (id && (askedAt.get(id.toLowerCase()) ?? '') < e.createdAt) askedAt.set(id.toLowerCase(), e.createdAt);
  }
  if (!pr.reviewRequests.pageInfo?.hasNextPage) m.run('DELETE FROM review_request WHERE repo=? AND number=?', repo, n);
  for (const req of pr.reviewRequests.nodes) {
    const id = reviewerId(req.requestedReviewer);
    if (!id) continue;
    m.run(`INSERT INTO review_request (repo, number, reviewer, requested_at) VALUES (?,?,?,?)
      ON CONFLICT(repo, number, reviewer) DO UPDATE SET requested_at=excluded.requested_at`,
      repo, n, id, askedAt.get(id.toLowerCase()) ?? '');
  }

  // A branch link is rebuilt below every time; closing links are pruned only from a complete list.
  const linked = () => new Set(m.all<{ issue_repo: string; issue_number: number }>(
    'SELECT issue_repo, issue_number FROM link WHERE pr_repo=? AND pr_number=?', repo, n).map(l => `${l.issue_repo}#${l.issue_number}`));
  const before = linked();
  if (!pr.closingIssuesReferences.pageInfo?.hasNextPage) m.run("DELETE FROM link WHERE pr_repo=? AND pr_number=?", repo, n);
  else m.run("DELETE FROM link WHERE pr_repo=? AND pr_number=? AND via='branch'", repo, n);
  for (const issue of pr.closingIssuesReferences.nodes) {
    m.run('INSERT OR IGNORE INTO link VALUES (?,?,?,?,?)', repo, n, issue.repository.nameWithOwner.toLowerCase(), issue.number, 'closing');
  }
  const branch = branchPattern?.exec(pr.headRefName ?? '');
  if (branch?.[1]) m.run('INSERT OR IGNORE INTO link VALUES (?,?,?,?,?)', repo, n, repo, Number(branch[1]), 'branch');
  // A card this PR no longer links to keeps none of its rows: the PR's own new sequence now belongs to other cards.
  const after = linked();
  for (const ref of before) {
    if (after.has(ref)) continue;
    const at = ref.lastIndexOf('#');
    touchThread(m, ref.slice(0, at), Number(ref.slice(at + 1)));
  }
}
