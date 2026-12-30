import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { GitHub } from '../mirror/github.js';
import { WriterLock, lockFile } from '../mirror/lock.js';
import { upsertComment, upsertReviewComment, repoKey } from '../mirror/ingest.js';
import { sourceHealth, problemLines } from '../mirror/health.js';
import type { SourceHealth } from '../mirror/health.js';
import { parseTarget } from './tokens.js';
import type { CommentKind } from './tokens.js';
import { age } from './common.js';
import type { Run } from './common.js';
import { shortRef } from './reads.js';

const TABLE: Record<Exclude<CommentKind, 'review'>, string> = { issue_comment: 'comment', review_comment: 'review_comment' };
const NAME: Record<CommentKind, string> = { issue_comment: 'comment', review_comment: 'review comment', review: 'review' };

export interface RefreshResult { ok: boolean; error: string | null; kind: CommentKind | null; apiCalls: number }

/**
 * Read one comment from GitHub and store it through the feeds' own upserts, under the writer lock. One GET for the
 * comment after the reader check; a bare id whose kind isn't known tries a conversation comment, then a review comment.
 * A 404 can mean deleted or not readable with this token, so it never removes the stored copy.
 */
async function refreshComment(
  config: Config, repo: string, id: number, kind: CommentKind | undefined, fetch?: typeof globalThis.fetch,
): Promise<RefreshResult> {
  const lock = new WriterLock(lockFile(config.store));
  const gh = new GitHub({ token: config.token, reader: config.reader, floor: config.apiFloor, fetch });
  try {
    await lock.acquire(10_000);
    await gh.verify();
    const kinds: Array<Exclude<CommentKind, 'review'>> = kind && kind !== 'review' ? [kind] : ['issue_comment', 'review_comment'];
    for (const k of kinds) {
      const path = k === 'issue_comment' ? `repos/${repo}/issues/comments/${id}` : `repos/${repo}/pulls/comments/${id}`;
      const r = await gh.get(path);
      if (r.status === 404 && k !== kinds.at(-1)) continue;
      if (r.status !== 200 || !r.data) {
        const why = r.status === 404 ? ': deleted, or not readable with this token' : '';
        return { ok: false, error: `GitHub answered HTTP ${r.status} for ${path}${why}`, kind: null, apiCalls: gh.calls };
      }
      // A comment on an issue that moved answers from its new home: it belongs to neither this repo nor its number.
      const home = String(k === 'issue_comment' ? r.data.issue_url : r.data.pull_request_url).toLowerCase();
      if (!home.includes(`/repos/${repo}/`)) return { ok: false, error: `comment ${id} now belongs to ${home}`, kind: null, apiCalls: gh.calls };
      const m = Mirror.writer(config.store);
      try { m.tx(() => k === 'issue_comment' ? upsertComment(m, repo, r.data) : upsertReviewComment(m, repo, r.data)); } finally { m.close(); }
      return { ok: true, error: null, kind: k, apiCalls: gh.calls };
    }
    return { ok: false, error: 'nothing to read', kind: null, apiCalls: gh.calls };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'refresh failed', kind: null, apiCalls: gh.calls };
  } finally { lock.release(); }
}

export interface CommentOptions { target?: string; json: boolean; refresh: boolean; repo?: string; fetch?: typeof globalThis.fetch }

/**
 * `gh-docket comment ID|URL`: one stored comment, its body exactly as GitHub gave it. A bare id is looked up among
 * conversation comments, then review comments; a URL's anchor says which (or names a review). Never syncs: `--refresh`
 * reads the one comment from GitHub.
 */
export async function comment(config: Config, run: Run, options: CommentOptions): Promise<number> {
  const text = (options.target ?? '').trim();
  let id: number, repo: string | undefined, kind: CommentKind | undefined;
  if (/^[1-9]\d*$/.test(text)) id = Number(text);
  else {
    let t: ReturnType<typeof parseTarget> | null = null;
    try { t = parseTarget(config, text); } catch { /* reported below */ }
    if (!t?.commentId) {
      run.write('Expected a comment id, or a GitHub URL ending in #issuecomment-ID, #discussion_rID, #rID or #pullrequestreview-ID');
      return 1;
    }
    ({ commentId: id, repo, commentKind: kind } = t as Required<typeof t>);
  }
  if (options.repo) repo = repoKey(options.repo.includes('/') ? options.repo : `${config.org}/${options.repo}`);

  const find = () => {
    const m = Mirror.reader(config.store);
    try {
      if (kind === 'review') {
        const row = m.get<any>('SELECT * FROM review WHERE id=?', id);
        return row ? { kind: 'review' as CommentKind, row } : null;
      }
      for (const k of kind ? [kind] : ['issue_comment', 'review_comment'] as const) {
        const row = m.get<any>(`SELECT * FROM ${TABLE[k as Exclude<CommentKind, 'review'>]} WHERE id=?`, id);
        if (row) return { kind: k as CommentKind, row };
      }
      return null;
    } finally { m.close(); }
  };

  let refresh: RefreshResult | undefined;
  if (options.refresh) {
    if (kind === 'review') { run.write('A review is read with its PR\'s detail, by sync; --refresh reads comments only'); return 1; }
    const held = (() => { try { return find(); } catch { return null; } })();
    const where = repo ?? held?.row.repo;
    if (!where) { run.write(`comment ${id} is not in the mirror; to read it from GitHub, give its URL or --repo`); return 1; }
    refresh = await refreshComment(config, where, id, kind ?? held?.kind, options.fetch);
    run.apiCalls += refresh.apiCalls;
    if (refresh.ok) kind = refresh.kind ?? kind;
  }
  const found = find();
  if (!found) {
    run.problems.push(refresh ? `comment could not be read: ${refresh.error}` : 'comment is not in the mirror');
    run.write(refresh
      ? `comment ${id} could not be read from GitHub: ${refresh.error}`
      : `comment ${id} is not in the mirror; --refresh reads it from GitHub${repo ? '' : ' (with its URL or --repo)'}`);
    return 1;
  }

  const m = Mirror.reader(config.store);
  try {
    const { row } = found;
    const k = found.kind;
    const thread = m.get<{ title: string; is_pr: number; state: string }>('SELECT title, is_pr, state FROM thread WHERE repo=? AND number=?', row.repo, row.number);
    // How current the stored copy is: its feed, or for a review its PR's scan and detail. A refresh just now answers for it.
    const keys = k === 'review' ? (thread?.state === 'open' ? [`scan:${row.repo}`, `detail:${row.repo}`] : [])
      : [`${k === 'issue_comment' ? 'comments' : 'review_comments'}:${row.repo}`];
    const sources: SourceHealth[] = refresh?.ok ? [] : keys.map(key => sourceHealth(m, key, config.freshnessMs));
    const problems = problemLines(sources);
    if (refresh && !refresh.ok) problems.push(`refresh failed: ${refresh.error}`);
    // A review is as old as the detail read that brought it, at least.
    const detailAt = k === 'review' ? m.get<{ detail_at: string | null }>('SELECT detail_at FROM pull WHERE repo=? AND number=?', row.repo, row.number)?.detail_at : null;
    const ages = [...sources.map(s => s.ageMs), detailAt ? Date.now() - Date.parse(detailAt) : null].filter((a): a is number => a !== null);
    const dataAgeMs = refresh?.ok ? 0 : ages.length ? Math.max(...ages) : null;
    run.dataAgeMs = dataAgeMs;
    const createdAt = k === 'review' ? row.submitted_at : row.created_at;
    const editedAt = k !== 'review' && row.updated_at !== row.created_at ? row.updated_at : null;
    const out = {
      kind: k, id: row.id, repo: row.repo, number: row.number, threadTitle: thread?.title ?? null, author: row.author,
      createdAt, editedAt, deleted: !!row.deleted, url: row.html_url, body: row.body ?? '',
      ...(k === 'review_comment' ? { path: row.path, line: row.line, inReplyTo: row.in_reply_to, reviewId: row.review_id } : {}),
      ...(k === 'review' ? { state: row.state, commit: row.commit_oid } : {}),
    };
    run.problems.push(...problems);
    const code = problems.length ? 2 : 0;
    if (options.json) {
      run.write(JSON.stringify({ comment: out, problems, dataAgeMs, ...(refresh ? { refresh } : {}) }));
      return code;
    }
    const where = k === 'review_comment' ? ` ${row.path ?? '?'}${row.line ? `:${row.line}` : ''}${row.in_reply_to ? ` (reply to ${row.in_reply_to})` : ''}` : '';
    const title = thread?.title ? ` "${thread.title}"` : '';
    const review = k === 'review' ? ` · ${row.state} on ${(row.commit_oid ?? '?').slice(0, 7)}` : '';
    const times = `${k === 'review' ? 'submitted' : 'created'} ${createdAt ?? '?'}${editedAt ? ` · edited ${editedAt}` : ''}`;
    const deleted = row.deleted ? ' · DELETED (a complete read of its thread no longer listed it)' : '';
    run.write(`${NAME[k]} ${row.id} on ${shortRef(config, row)}${title}${where} by ${row.author ?? '?'}${review} · ${times}${deleted}`);
    run.write(row.html_url ?? '');
    for (const p of problems) run.write(`INCOMPLETE ${p}`);
    const refreshed = refresh?.ok ? ' · refreshed from GitHub' : '';
    run.write(`data ${age(dataAgeMs)} old${refreshed}`);
    run.write('');
    // The body exactly as stored: neither cleaned nor clipped.
    run.write(out.body);
    return code;
  } finally { m.close(); }
}
