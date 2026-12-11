import type { Mirror } from './store.js';

/** REST user objects shrink to what reads need. */
type User = { login?: string; type?: string } | null | undefined;
const login = (u: User): string | null => u?.login ?? null;
const userType = (u: User): string | null => u?.type ?? null;

/** GraphQL actor → the REST spelling of its login, so both APIs agree ("name[bot]" for apps). */
export function actorLogin(a: { __typename?: string; login?: string } | null | undefined): string | null {
  if (!a?.login) return null;
  return a.__typename === 'Bot' && !a.login.endsWith('[bot]') ? `${a.login}[bot]` : a.login;
}
export const actorType = (a: { __typename?: string } | null | undefined): string | null => a?.__typename ?? null;

export const repoKey = (fullName: string): string => fullName.toLowerCase();
/** The configured exclusions as repo keys: `REPO` or `OWNER/REPO`. */
export const excludedRepos = (config: { org: string; exclude: string[] }): Set<string> =>
  new Set(config.exclude.map(e => repoKey(e.includes('/') ? e : `${config.org}/${e}`)));
const tail = (url: string): number => Number(url.slice(url.lastIndexOf('/') + 1));

/**
 * Whether an upsert would change nothing a reader can see. A tie on updated_at is not enough: two edits can
 * share a second, and the second one must not be discarded. So the stored columns are compared with the
 * incoming ones. A row older than the stored one never overwrites it (list endpoints can lag a moment).
 */
const same = (prev: Record<string, unknown>, fields: readonly string[], values: unknown[]) =>
  fields.every((name, i) => prev[name] === values[i]);
const older = (prev: Record<string, unknown>, updatedAt: string) => typeof prev.updated_at === 'string' && updatedAt < prev.updated_at;
const sorted = (list: string[]) => [...new Set(list)].sort();
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const THREAD_FIELDS = [
  'id', 'is_pr', 'state', 'state_reason', 'title', 'body', 'author', 'author_type',
  'created_at', 'updated_at', 'closed_at', 'merged_at', 'comments', 'html_url',
  'milestone_number', 'milestone_title', 'issue_type',
] as const;

/** Incremental upsert of a REST issue or PR. An unchanged row is a no-op: no new sequence. */
export function upsertThread(m: Mirror, repo: string, raw: any, force = false): boolean {
  const values = [raw.id, raw.pull_request ? 1 : 0, raw.state, raw.state_reason ?? null, raw.title, raw.body ?? null,
    login(raw.user), userType(raw.user), raw.created_at, raw.updated_at, raw.closed_at ?? null, raw.pull_request?.merged_at ?? null,
    raw.comments ?? 0, raw.html_url,
    // `type` is the org's issue type (null on a PR, and where the org has none).
    raw.milestone?.number ?? null, raw.milestone?.title ?? null, raw.type?.name ?? null];
  const assignees = sorted((raw.assignees ?? []).map((a: any) => a.login));
  const labels = sorted((raw.labels ?? []).map((l: any) => typeof l === 'string' ? l : l.name));
  if (!force) {
    const prev = m.get<Record<string, unknown>>(
      `SELECT ${THREAD_FIELDS.join(',')} FROM thread WHERE repo=? AND number=?`, repo, raw.number);
    const storedAssignees = () =>
      sorted(m.all<{ login: string }>('SELECT login FROM thread_assignee WHERE repo=? AND number=?', repo, raw.number).map(r => r.login));
    const storedLabels = () =>
      sorted(m.all<{ name: string }>('SELECT name FROM thread_label WHERE repo=? AND number=?', repo, raw.number).map(r => r.name));
    if (prev) {
      if (older(prev, raw.updated_at)) return false;
      if (same(prev, THREAD_FIELDS, values) && sameList(storedAssignees(), assignees) && sameList(storedLabels(), labels)) return false;
    }
  }
  const seq = m.next();
  m.run(`INSERT INTO thread (repo,number,${THREAD_FIELDS.join(',')},seq) VALUES (?,?,${THREAD_FIELDS.map(() => '?').join(',')},?)
    ON CONFLICT(repo,number) DO UPDATE SET ${THREAD_FIELDS.map(c => `${c}=excluded.${c}`).join(',')},seq=excluded.seq`,
    repo, raw.number, ...values, seq);
  m.run('DELETE FROM thread_assignee WHERE repo=? AND number=?', repo, raw.number);
  for (const a of assignees) m.run('INSERT OR IGNORE INTO thread_assignee VALUES (?,?,?)', repo, raw.number, a);
  m.run('DELETE FROM thread_label WHERE repo=? AND number=?', repo, raw.number);
  for (const l of labels) m.run('INSERT OR IGNORE INTO thread_label VALUES (?,?,?)', repo, raw.number, l);
  return true;
}

/**
 * Give a stored thread a new sequence when something about its card went away without leaving a changed row behind (its
 * board item removed, a PR no longer linked to it), so a reader holding a token for the card sees it moved. False when
 * the mirror doesn't hold the thread.
 */
export function touchThread(m: Mirror, repo: string, number: number): boolean {
  if (!m.get('SELECT 1 FROM thread WHERE repo=? AND number=?', repo, number)) return false;
  m.run('UPDATE thread SET seq=? WHERE repo=? AND number=?', m.next(), repo, number);
  return true;
}

const COMMENT_FIELDS =['repo', 'number', 'author', 'author_type', 'body', 'created_at', 'updated_at', 'html_url'] as const;

export function upsertComment(m: Mirror, repo: string, raw: any): boolean {
  const values = [repo, tail(raw.issue_url), login(raw.user), userType(raw.user), raw.body ?? null,
    raw.created_at, raw.updated_at, raw.html_url];
  const prev = m.get<Record<string, unknown>>(`SELECT deleted, ${COMMENT_FIELDS.join(',')} FROM comment WHERE id=?`, raw.id);
  if (prev && !prev.deleted && (older(prev, raw.updated_at) || same(prev, COMMENT_FIELDS, values))) return false;
  m.run(`INSERT INTO comment (id,${COMMENT_FIELDS.join(',')},seq,deleted) VALUES (?,${COMMENT_FIELDS.map(() => '?').join(',')},?,0)
    ON CONFLICT(id) DO UPDATE SET ${COMMENT_FIELDS.map(c => `${c}=excluded.${c}`).join(',')},seq=excluded.seq,deleted=0`,
    raw.id, ...values, m.next());
  return true;
}

const REVIEW_COMMENT_FIELDS = [
  'repo', 'number', 'review_id', 'in_reply_to', 'path', 'line', 'author', 'author_type', 'body',
  'commit_id', 'original_commit_id', 'created_at', 'updated_at', 'html_url',
] as const;

export function upsertReviewComment(m: Mirror, repo: string, raw: any): boolean {
  const values = [repo, tail(raw.pull_request_url), raw.pull_request_review_id ?? null, raw.in_reply_to_id ?? null, raw.path ?? null,
    raw.line ?? raw.original_line ?? null, login(raw.user), userType(raw.user), raw.body ?? null, raw.commit_id ?? null,
    raw.original_commit_id ?? null, raw.created_at, raw.updated_at, raw.html_url];
  const prev = m.get<Record<string, unknown>>(`SELECT deleted, ${REVIEW_COMMENT_FIELDS.join(',')} FROM review_comment WHERE id=?`, raw.id);
  if (prev && !prev.deleted && (older(prev, raw.updated_at) || same(prev, REVIEW_COMMENT_FIELDS, values))) return false;
  m.run(`INSERT INTO review_comment (id,${REVIEW_COMMENT_FIELDS.join(',')},seq,deleted)
    VALUES (?,${REVIEW_COMMENT_FIELDS.map(() => '?').join(',')},?,0)
    ON CONFLICT(id) DO UPDATE SET ${REVIEW_COMMENT_FIELDS.map(c => `${c}=excluded.${c}`).join(',')},seq=excluded.seq,deleted=0`,
    raw.id, ...values, m.next());
  return true;
}

/**
 * Complete-set reconcile of one thread's conversation: the only path that removes comments.
 * The caller must pass every comment, from a read whose every page succeeded.
 */
export function reconcileThread(m: Mirror, repo: string, issue: any, comments: any[], at: string): { changed: number; removed: number } {
  let changed = upsertThread(m, repo, issue) ? 1 : 0;
  const ids = new Set<number>();
  for (const c of comments) {
    ids.add(c.id);
    if (upsertComment(m, repo, { ...c, issue_url: c.issue_url ?? `/${issue.number}` })) changed++;
  }
  let removed = 0;
  for (const row of m.all<{ id: number }>('SELECT id FROM comment WHERE repo=? AND number=? AND deleted=0', repo, issue.number)) {
    if (!ids.has(row.id)) { m.run('UPDATE comment SET deleted=1, seq=? WHERE id=?', m.next(), row.id); removed++; }
  }
  m.run('UPDATE thread SET reconciled_at=? WHERE repo=? AND number=?', at, repo, issue.number);
  return { changed, removed };
}
