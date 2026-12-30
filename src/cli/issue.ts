import type { Config } from '../config.js';
import { sourceName } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { reconcile } from '../mirror/reconcile.js';
import type { ReconcileResult } from '../mirror/reconcile.js';
import { encodeToken, decodeToken, parseTarget } from './tokens.js';
import type { Target } from './tokens.js';
import type { Run } from './common.js';

/** Whether this thread's comments are all in the mirror: reconciled, created inside the head window, or backfilled. */
export function commentsComplete(m: Mirror, repo: string, thread: { created_at: string; reconciled_at: string | null }): boolean {
  if (thread.reconciled_at) return true;
  const backfill = m.get<{ done: number }>('SELECT done FROM source WHERE key=?', `comments-backfill:${repo}`);
  if (backfill?.done) return true;
  const start = m.meta(`head_start:comments:${repo}`);
  return !!start && thread.created_at >= start;
}

type ThreadRow = { created_at: string; reconciled_at: string | null };
type FeedRow = { caught_up_at: string | null; last_error: string | null; last_attempt: string | null };

/**
 * When the mirror last knew this thread whole: for each part, the later of its feed catching up and a direct
 * read of the thread. With comments, the answer is as old as the older part; null when a part was never known.
 */
function validated(m: Mirror, repo: string, t: ThreadRow) {
  const feed = (kind: string) =>
    m.get<FeedRow>('SELECT caught_up_at, last_error, last_attempt FROM source WHERE key=?', `${kind}:${repo}`);
  const later = (...at: Array<string | null | undefined>) => at.filter((a): a is string => !!a).sort().at(-1) ?? null;
  const issuesFeed = feed('issues'), commentsFeed = feed('comments');
  const issueAt = later(issuesFeed?.caught_up_at, t.reconciled_at);
  const commentsAt = commentsComplete(m, repo, t) ? later(commentsFeed?.caught_up_at, t.reconciled_at) : null;
  const both = issueAt && commentsAt ? [issueAt, commentsAt].sort()[0] : null;
  return { issuesFeed, commentsFeed, issueAt, commentsAt, at: (comments: boolean) => comments ? both : issueAt };
}

/**
 * `gh-docket issue TARGET` (any form parseTarget reads): one thread from the mirror as JSON, with its freshness and a
 * reader token for `--since`. `--refresh` is a complete read of that one thread (with `card --refresh`, the only path
 * that tombstones).
 */
export async function issue(
  config: Config, run: Run,
  options: { target?: string; comments: boolean; since?: string; refresh: boolean; force: boolean; fetch?: typeof globalThis.fetch },
): Promise<number> {
  const source = sourceName(config);
  let target: Target;
  try { target = parseTarget(config, options.target); }
  catch (e) {
    run.problems.push((e as Error).message);
    run.write(JSON.stringify({ source, error: `gh-docket issue: ${(e as Error).message}`, action: 'See gh-docket issue --help' }));
    return 1;
  }
  const { repo, number } = target;
  let refresh: ReconcileResult | undefined;
  try {
    if (options.force && !options.refresh) throw new Error('--force requires --refresh');
    if (options.since === 'last') throw new Error('Use an explicit reader token; --since last is unsupported');
    if (options.refresh) {
      let needed = true;
      if (!options.force) {
        try {
          const m = Mirror.reader(config.store);
          try {
            // The same test the answer applies, so a refresh happens exactly when the answer would be stale without it.
            const t = m.get<ThreadRow>('SELECT created_at, reconciled_at FROM thread WHERE repo=? AND number=?', repo, number);
            const at = t ? validated(m, repo, t).at(options.comments) : null;
            needed = !at || Date.now() - Date.parse(at) > config.freshnessMs;
          } finally { m.close(); }
        } catch { needed = true; }
      }
      if (needed) { refresh = await reconcile(config, repo, number, { fetch: options.fetch }); run.apiCalls += refresh.apiCalls; }
    }
    const m = Mirror.reader(config.store);
    try {
      return m.db.transaction(() => {
        const sequence = m.sequence();
        const query = `${repo}#${number}:${options.comments ? 'comments' : 'issue'}`;
        const after = options.since ? decodeToken(config, options.since, m.generation, query, sequence) : -1;
        const t = m.get<any>('SELECT * FROM thread WHERE repo=? AND number=?', repo, number);
        if (!t) throw new Error(`${repo}#${number} is not in the mirror; use --refresh`);
        const v = validated(m, repo, t);
        const { issuesFeed, commentsFeed, issueAt, commentsAt } = v;
        const complete = commentsComplete(m, repo, t);
        const at = v.at(options.comments);
        const ageMs = at ? Math.max(0, Date.now() - Date.parse(at)) : null;
        // A live read of the thread just now answers for it; a feed's older error doesn't make that answer stale.
        const error = refresh ? (refresh.ok ? null : refresh.error) : issuesFeed?.last_error ?? commentsFeed?.last_error ?? null;
        const freshness = {
          issueValidatedAt: issueAt, commentsValidatedAt: commentsAt, attemptedAt: issuesFeed?.last_attempt ?? null,
          error, retryAt: m.meta('retry_after') ?? null, attemptStatus: error ? 'failed' : 'succeeded',
          stale: ageMs === null || ageMs > config.freshnessMs || !!error, ageMs,
        };
        run.dataAgeMs = ageMs;
        const labels = m
          .all<{ name: string }>('SELECT name FROM thread_label WHERE repo=? AND number=? ORDER BY name', repo, number)
          .map(r => ({ name: r.name }));
        const assignees = m
          .all<{ login: string }>('SELECT login FROM thread_assignee WHERE repo=? AND number=? ORDER BY login', repo, number)
          .map(r => ({ login: r.login }));
        const commentsCoverage = options.comments ? (complete ? 'complete' : 'unavailable') : 'not-requested';
        const issueOut = t.seq > after ? {
          id: t.id, number, title: t.title, body: t.body, state: t.state, html_url: t.html_url, created_at: t.created_at,
          updated_at: t.updated_at, user: t.author ? { login: t.author } : null, assignees, labels, comments: t.comments, sequence: t.seq,
        } : null;
        const out: Record<string, unknown> = {
          source, generation: m.generation, scope: `${repo}#${number}`, origin: refresh?.ok ? 'live' : 'cache',
          coverage: { issue: 'complete', comments: commentsCoverage },
          freshness, token: encodeToken(config, m.generation, query, sequence), delta: !!options.since,
          issue: issueOut,
        };
        if (options.comments) {
          // A delta (--since) includes deleted comments, as tombstones; a full read leaves them out.
          const rows = m.all<any>('SELECT * FROM comment WHERE repo=? AND number=? AND seq>? AND (?=1 OR deleted=0) ORDER BY id',
            repo, number, after, options.since ? 1 : 0);
          out.comments = rows.map(c => c.deleted ? { id: c.id, deleted: true, sequence: c.seq } : {
            id: c.id, body: c.body, html_url: c.html_url, created_at: c.created_at, updated_at: c.updated_at,
            user: c.author ? { login: c.author } : null, sequence: c.seq,
          });
        }
        if (refresh) out.refresh = refresh;
        run.write(JSON.stringify(out));
        if (freshness.stale) run.problems.push(error ?? (ageMs === null ? 'thread never read whole' : 'thread past the freshness window'));
        else if (options.comments && !complete) run.problems.push('comments not all mirrored');
        return freshness.stale || (options.comments && !complete) || (refresh && !refresh.ok) ? 2 : 0;
      })();
    } finally { m.close(); }
  } catch (e) {
    run.problems.push(e instanceof Error ? e.message : 'read failed');
    run.write(JSON.stringify({ source, error: e instanceof Error ? e.message : 'read failed', ...(refresh ? { refresh } : {}),
      action: 'Use --refresh for missing or stale data; request a full snapshot for an invalid token' }));
    return 1;
  }
}
