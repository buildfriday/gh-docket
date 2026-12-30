import type { Mirror } from '../mirror/store.js';
import { readProbe } from '../mirror/probes.js';
import type { Assignment, Comment, Commit, Pull, Query, Ref, ReplyReader, ReplyReference, Review, ReviewThread, Thread } from './types.js';

const SEP = String.fromCharCode(31);
const THREAD_COLS = `t.repo, t.number, t.is_pr, t.state, t.state_reason, t.title, t.body, t.author,
  t.created_at, t.updated_at, t.closed_at, t.merged_at, t.html_url,
  (SELECT group_concat(name, char(31))
    FROM (SELECT name FROM thread_label l WHERE l.repo=t.repo AND l.number=t.number ORDER BY name)) labels,
  (SELECT group_concat(login, char(31))
    FROM (SELECT login FROM thread_assignee a WHERE a.repo=t.repo AND a.number=t.number ORDER BY login)) assignees`;
const COMMENT_COLS = 'id, repo, number, author, author_type, body, created_at, updated_at, html_url';
const REVIEW_COMMENT_COLS = 'id, repo, number, author, author_type, body, created_at, updated_at, html_url, review_id, in_reply_to, path';
const HAS_LABEL = 'EXISTS (SELECT 1 FROM thread_label l WHERE l.repo=t.repo AND l.number=t.number AND l.name=?)';
const HAS_ASSIGNEE = 'EXISTS (SELECT 1 FROM thread_assignee a WHERE a.repo=t.repo AND a.number=t.number AND lower(a.login)=lower(?))';
/** Whether a link's issue side is in the mirror as an issue (not a PR). */
const LINKED_ISSUE = 'EXISTS (SELECT 1 FROM thread t WHERE t.repo=l.issue_repo AND t.number=l.issue_number AND t.is_pr=0)';
type RequestRow = { reviewer: string; requested_at: string | null };
const MERGED = Object.freeze({ merged: true }), NOT_MERGED = Object.freeze({ merged: false });
type Move = { from: string | null; to: string; at: string };
const NO_MOVES = Object.freeze([]) as unknown as Move[];

const split = (v: string | null) => v ? v.split(SEP) : [];
const toThread = (r: any, labels: string[] = split(r.labels), assignees: string[] = split(r.assignees)): Thread => ({
  repo: r.repo, number: r.number, isPr: !!r.is_pr, state: r.state, stateReason: r.state_reason, title: r.title, body: r.body,
  author: r.author, createdAt: r.created_at, updatedAt: r.updated_at, closedAt: r.closed_at, mergedAt: r.merged_at, url: r.html_url,
  labels, assignees,
});
const toComment = (kind: Comment['kind'], r: any): Comment => ({
  kind, id: r.id, repo: r.repo, number: r.number, author: r.author, authorType: r.author_type, body: r.body ?? '',
  createdAt: r.created_at, updatedAt: r.updated_at, url: r.html_url,
  ...(kind === 'review_comment' ? { reviewId: r.review_id, inReplyTo: r.in_reply_to, path: r.path } : {}),
});

/** The quoted permalink written by the reply command. Ordinary quoted prose carries no parent ID. */
const quotedLink: ReplyReader = text => {
  const match = /^> \[(?:@([\w-]+(?:\[bot\])?)|original comment)\]\((https:\/\/[^\s)]+)\)[ \t]*(?:\r?\n|$)/.exec(text);
  return match ? { author: match[1] ?? null, url: match[2], body: text.slice(match[0].length) } : null;
};

/**
 * The logins a text addresses with @. Quoted lines, code and a
 * possessive (`@x's review` talks about x) are references, not addresses, so they are skipped.
 */
export function mentionsIn(text: string | null | undefined): string[] {
  if (!text) return [];
  const live = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]*`/g, '')
    .split('\n').filter(line => !/^\s*>/.test(line)).join('\n');
  const out = new Set<string>();
  for (const m of live.matchAll(/(^|[^\w`/.-])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))(?![\w-])(?!['’]s\b)/g)) out.add(m[2].toLowerCase());
  return [...out];
}

export interface QueryOptions {
  replyReaders?: ReplyReader[];
  who: string; us: Set<string>; bots: string[]; settings: Record<string, unknown>; now?: number; defaultRepo?: string | null;
  /** Reads memoized here don't depend on who is asking, so one map can serve several people inside one snapshot. */
  memo?: Map<string, unknown>;
}

/** The read-only query object handed to kinds. Everything is a local read over the mirror. */
export function makeQuery(m: Mirror, options: QueryOptions): Query {
  const bots = new Set(options.bots.map(b => b.toLowerCase()));
  const replyReaders = [quotedLink, ...(options.replyReaders ?? [])];
  const replyReference = (text: string, thread: Ref): ReplyReference | null => {
    for (const read of replyReaders) {
      const ref = read(text);
      if (!ref) continue;
      const base = `https://github.com/${thread.repo}/issues/${thread.number}`;
      if (!URL.canParse(ref.url, base)) continue;
      const link = new URL(ref.url, base);
      const target = /^\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)\/?$/i.exec(link.pathname);
      if (link.origin === 'https://github.com' && target?.[1].toLowerCase() === thread.repo.toLowerCase()
          && Number(target[2]) === thread.number && /^#(?:issuecomment-|pullrequestreview-|discussion_r)[1-9]\d*$/.test(link.hash))
        return { ...ref, url: link.href };
    }
    return null;
  };
  // One computation reads one snapshot, so per-thread reads are memoized for the Query's lifetime.
  const memo = options.memo ?? new Map<string, unknown>();
  // Memoized reads are shared by every kind, and by every person on a team: frozen, so a kind that sorts one in
  // place throws (and is reported) instead of quietly reordering what the next kind or person reads.
  const freeze = <T>(v: T): T => {
    if (Array.isArray(v)) {
      for (const x of v) if (x && typeof x === 'object') Object.freeze(x);
      Object.freeze(v);
    } else if (v && typeof v === 'object') Object.freeze(v);
    return v;
  };
  const once = <T>(key: string, fn: () => T): T => {
    if (!memo.has(key)) memo.set(key, freeze(fn()));
    return memo.get(key) as T;
  };
  const reviewComments = (repo: string, n: number) => once(`rc:${repo}#${n}`, () =>
    m.all(`SELECT ${REVIEW_COMMENT_COLS} FROM review_comment WHERE repo=? AND number=? AND deleted=0 ORDER BY created_at, id`, repo, n)
      .map(r => toComment('review_comment', r)));
  const q: Query = {
    now: options.now ?? Date.now(),
    settings: options.settings,
    who: options.who,
    us: options.us,
    isUs: login => !!login && options.us.has(login.toLowerCase()),
    isBot: login => {
      if (!login) return false;
      const lower = login.toLowerCase();
      return /\[bot\]$/i.test(login) || bots.has(lower) || bots.has(lower.replace(/\[bot\]$/, ''));
    },
    thread: (repo, number) => once(`t:${repo}#${number}`, () => {
      const r = m.get(`SELECT ${THREAD_COLS} FROM thread t WHERE t.repo=? AND t.number=?`, repo, number);
      return r ? toThread(r) : null;
    }),
    threads: (filter = {}) => once(`ts:${JSON.stringify(filter)}`, () => {
      const where: string[] = [], params: Array<string | number> = [];
      const add = (clause: string, param: string | number) => { where.push(clause); params.push(param); };
      if (filter.repo) add('t.repo=?', filter.repo);
      if (filter.state) add('t.state=?', filter.state);
      if (filter.isPr !== undefined) add('t.is_pr=?', filter.isPr ? 1 : 0);
      if (filter.author) add('lower(t.author)=lower(?)', filter.author);
      if (filter.updatedSince) add('t.updated_at>=?', filter.updatedSince);
      if (filter.label) add(HAS_LABEL, filter.label);
      if (filter.assignee) add(HAS_ASSIGNEE, filter.assignee);
      const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
      return m.all(`SELECT ${THREAD_COLS} FROM thread t ${whereSql} ORDER BY t.repo, t.number`, ...params).map((r: any) => toThread(r));
    }),
    comments: (repo, n) => once(`c:${repo}#${n}`, () =>
      m.all(`SELECT ${COMMENT_COLS} FROM comment WHERE repo=? AND number=? AND deleted=0 ORDER BY created_at, id`, repo, n)
        .map(r => toComment('comment', r))),
    reviewComments,
    commentsSince: (since, filter = {}) => once(`cs:${since}:${JSON.stringify(filter)}`, () => {
      const clauses: string[] = [], params: Array<string | number> = [since];
      if (filter.repo) { clauses.push('repo=?'); params.push(filter.repo); }
      if (filter.author) { clauses.push('lower(author)=lower(?)'); params.push(filter.author); }
      if (filter.mentioning) clauses.push("instr(body, '@')>0");
      const extra = clauses.map(c => ` AND ${c}`).join('');
      const issueComments = m
        .all(`SELECT ${COMMENT_COLS} FROM comment WHERE created_at>=? AND deleted=0${extra}`, ...params)
        .map(r => toComment('comment', r));
      const diffComments = filter.issueOnly ? [] : m
        .all(`SELECT ${REVIEW_COMMENT_COLS} FROM review_comment WHERE created_at>=? AND deleted=0${extra}`, ...params)
        .map(r => toComment('review_comment', r));
      return [...issueComments, ...diffComments].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
    }),
    pull(repo, n) {
      const r = m.get<any>('SELECT * FROM pull WHERE repo=? AND number=?', repo, n);
      if (!r || !r.detail_at) return null;
      const p: Pull = {
        repo, number: n, author: r.author, headRef: r.head_ref, headSha: r.head_sha, baseRef: r.base_ref, draft: !!r.draft,
        merged: !!r.merged, reviewDecision: r.review_decision, threadsUnresolved: r.threads_unresolved ?? 0,
        detailAt: r.detail_at, detailError: r.detail_error, checks: r.checks, mergeable: r.mergeable,
      };
      return p;
    },
    branch(repo, name) {
      const refs = once(`br:${repo}`, () => {
        const out = new Map<string, { merged: boolean }>();
        // Oldest PR first, so a branch's latest PR decides whether it merged; a branch only ever targeted never did.
        for (const r of m.all<any>('SELECT head_ref, base_ref, merged FROM pull WHERE repo=? ORDER BY number', repo)) {
          if (r.base_ref && !out.has(r.base_ref.toLowerCase())) out.set(r.base_ref.toLowerCase(), NOT_MERGED);
          if (r.head_ref) out.set(r.head_ref.toLowerCase(), r.merged ? MERGED : NOT_MERGED);
        }
        return out;
      });
      return refs.get(name.toLowerCase()) ?? null;
    },
    reviews: (repo, n) => once(`rv:${repo}#${n}`, () =>
      m.all<any>('SELECT * FROM review WHERE repo=? AND number=? ORDER BY submitted_at, id', repo, n).map((r): Review => ({
        id: r.id, repo, number: n, author: r.author, state: r.state, body: r.body ?? '', commit: r.commit_oid,
        submittedAt: r.submitted_at, url: r.html_url,
      }))),
    reviewThreads(repo, n) {
      const comments = reviewComments(repo, n);
      const byRoot = new Map<number, Comment[]>();
      for (const c of comments) { const root = c.inReplyTo ?? c.id; (byRoot.get(root) ?? byRoot.set(root, []).get(root)!).push(c); }
      return m.all<any>('SELECT * FROM review_thread WHERE repo=? AND number=?', repo, n).map((t): ReviewThread => {
        const list = t.first_comment_id ? byRoot.get(t.first_comment_id) ?? [] : [];
        return { id: t.node_id, resolved: !!t.resolved, outdated: !!t.outdated, path: t.path, line: t.line,
          reviewId: list[0]?.reviewId ?? null, comments: list };
      });
    },
    commits: (repo, n) => once(`cm:${repo}#${n}`, () =>
      m.all<any>('SELECT * FROM pr_commit WHERE repo=? AND number=? ORDER BY position', repo, n).map((c): Commit => ({
        oid: c.oid, position: c.position, author: c.author, committedAt: c.committed_at, authoredAt: c.authored_at,
        parents: c.parents, headline: c.headline,
      }))),
    reviewRequests: (repo, n) => once(`rr:${repo}#${n}`, () =>
      m.all<{ reviewer: string }>('SELECT reviewer FROM review_request WHERE repo=? AND number=?', repo, n).map(r => r.reviewer)),
    reviewRequestedAt: (repo, n, reviewer) => {
      const requestedAt = once(`rra:${repo}#${n}`, () => new Map(
        m.all<RequestRow>('SELECT reviewer, requested_at FROM review_request WHERE repo=? AND number=?', repo, n)
          .map(r => [r.reviewer.toLowerCase(), r.requested_at || null])));
      return requestedAt.get(reviewer.toLowerCase()) ?? null;
    },
    // A branch name gives a number, not a repo: it is the PR's own repo when that number is an issue there,
    // otherwise the default repo (cards for several repos can live in one).
    prsFor: (repo, n) => once(`pf:${repo}#${n}`, () => m.all<any>(`SELECT DISTINCT pr_repo, pr_number FROM link l
        WHERE l.issue_number=? AND (l.issue_repo=? OR (l.via='branch' AND ?=? AND NOT ${LINKED_ISSUE})) ORDER BY pr_number`,
        n, repo, repo, options.defaultRepo ?? '')
      .map((r): Ref => ({ repo: r.pr_repo, number: r.pr_number }))),
    cardsFor: (repo, n) => once(`cf:${repo}#${n}`, () => {
      const rows = m.all<any>(`SELECT issue_repo, issue_number, via, ${LINKED_ISSUE} own
        FROM link l WHERE pr_repo=? AND pr_number=? ORDER BY issue_number`, repo, n);
      const refs = rows.map((r): Ref => ({
        repo: r.via === 'branch' && !r.own && options.defaultRepo ? options.defaultRepo : r.issue_repo, number: r.issue_number,
      }));
      return [...new Map(refs.map(r => [`${r.repo}#${r.number}`, r])).values()];
    }),
    boardUpdatedAt: (repo, n) => m.get<{ at: string | null }>(
      'SELECT max(updated_at) at FROM project_item WHERE repo=? AND number=? AND archived=0', repo, n)?.at ?? null,
    // One read of every card's moves, grouped, rather than one per card: status_change has no index on the card, so
    // a query per card would scan the whole table for each card a kind asks about. A cleared status is no move into
    // a column; the move after it says `from: null`.
    statusChanges(repo, n) {
      const byCard = once('sc', () => {
        const out = new Map<string, Move[]>();
        const rows = m.all<{ repo: string; number: number; from_status: string | null; to_status: string; item_updated_at: string }>(
          'SELECT repo, number, from_status, to_status, item_updated_at FROM status_change WHERE to_status IS NOT NULL ORDER BY observed_at, rowid');
        for (const r of rows) {
          const key = `${r.repo}#${r.number}`;
          (out.get(key) ?? out.set(key, []).get(key)!).push(Object.freeze({ from: r.from_status, to: r.to_status, at: r.item_updated_at }));
        }
        for (const list of out.values()) Object.freeze(list);
        return out;
      });
      return byCard.get(`${repo}#${n}`) ?? NO_MOVES;
    },
    // Events in the same second come in the order they were stored.
    assignments: (repo, n) => once(`as:${repo}#${n}`, () => m.all<{ event: Assignment['event']; actor: string | null; assignee: string; at: string }>(
      'SELECT event, actor, assignee, at FROM assignment_event WHERE repo=? AND number=? ORDER BY at, rowid', repo, n)
      .map((r): Assignment => ({ event: r.event, actor: r.actor, assignee: r.assignee, at: r.at }))),
    status: (repo, n) => m.get<{ status: string | null }>(
      'SELECT status FROM project_item WHERE repo=? AND number=? AND archived=0 ORDER BY updated_at DESC', repo, n)?.status ?? null,
    probe(key, _options) {
      const p = readProbe(m, key);
      if (!p) return null;
      return {
        key: p.key, path: p.path, status: p.status, data: p.data, firstStatus: p.first_status, firstData: p.first_data,
        firstAt: p.first_at, fetchedAt: p.fetched_at, error: p.error,
      };
    },
    sql(text, ...params) {
      if (!/^\s*(select|with)\b/i.test(text) || /;\s*\S/.test(text)) throw new Error('Query.sql is read-only: one SELECT');
      return m.all(text, ...params);
    },
    replyReference,
    mentions: (text, thread) => mentionsIn(text && thread ? replyReference(text, thread)?.body ?? text : text),
  };
  return q;
}
