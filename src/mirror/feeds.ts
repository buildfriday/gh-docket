import type { Mirror } from './store.js';
import type { GitHub } from './github.js';
import { GitHubError } from './github.js';
import { upsertThread, upsertComment, upsertReviewComment, repoKey } from './ingest.js';

export const PAGE = 100;
/** The walk's floor. GitHub returns nothing for since=1970-01-01, so start after its own founding. */
export const EPOCH = '2000-01-01T00:00:00Z';
/** GitHub's timestamp shape, so cursors compare as strings. */
export const stamp = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const now = () => stamp(Date.now());

export interface Feed {
  key: string;
  /** The list URL for one `since` window and page. Must sort by updated, ascending. */
  url(since: string, page: number): string;
  /** Upsert one row; true when it changed something. */
  ingest(row: any): boolean;
  /** Rows per page, when not PAGE. A short page means caught up. */
  perPage?: number;
}
export interface WalkResult { caughtUp: boolean; pages: number; rows: number; changed: number; status?: number }
type WalkSource = { cursor: string | null; page: number; target: string | null; done: number };

export class FeedUnavailable extends GitHubError {}

export function ensureSource(m: Mirror, key: string, init: { cursor?: string | null; target?: string | null } = {}): void {
  m.run('INSERT OR IGNORE INTO source (key, cursor, target) VALUES (?,?,?)', key, init.cursor ?? null, init.target ?? null);
}

/**
 * Where a head feed's history starts, and so where its backfill stops: one stored value per feed, set by
 * whichever runs first. When each took its own from the clock, a backfill run before the first head sync
 * stopped days short of where the head later started, and the rows between belonged to neither.
 */
export function headStart(m: Mirror, headKey: string, start: string): string {
  m.run('INSERT OR IGNORE INTO meta VALUES (?,?)', `head_start:${headKey}`, start);
  return m.meta(`head_start:${headKey}`)!;
}

/**
 * Walk a feed forward from its stored cursor until it is caught up, the deadline passes or
 * (for a backfill) the cursor reaches its target.
 *
 * Every request is page 1 of `since = cursor - 1s`: no deep pagination, and an item edited
 * mid-walk moves ahead of the cursor and is read later. Rows dedupe by id. When all 100 rows of
 * a page sit at or before the cursor (one busy second), it pages within that window instead.
 * The cursor moves only in the same transaction as the rows it covers.
 *
 * A busy second is only left once two enumerations of it in a row find the same ids. An edit between
 * page requests moves a row out of the second and shifts every later row back one place, so one row
 * can slip into a page already read. Rows only ever leave a past second, and a departure that hides a
 * row also removes an id the enumeration before saw, so two that agree saw everything. The ids are kept
 * in meta, so a pass that stops mid-bucket resumes without trusting half an enumeration.
 */
export async function walk(m: Mirror, gh: GitHub, feed: Feed, deadline: number): Promise<WalkResult> {
  const src = m.get<WalkSource>('SELECT cursor, page, target, done FROM source WHERE key=?', feed.key);
  if (!src) throw new Error(`Unknown source ${feed.key}`);
  const result: WalkResult = { caughtUp: false, pages: 0, rows: 0, changed: 0 };
  if (src.done) return { ...result, caughtUp: true };
  let cursor = src.cursor, page = src.page || 1;
  const bucketKey = `bucket:${feed.key}`;
  type Bucket = { cursor: string; prev: number[] | null; cur: number[] };
  let bucket: Bucket | null = (() => {
    try {
      const b = JSON.parse(m.meta(bucketKey) ?? 'null') as Bucket | null;
      return b && b.cursor === cursor ? b : null;
    } catch { return null; }
  })();
  m.run('UPDATE source SET last_attempt=? WHERE key=?', now(), feed.key);
  for (;;) {
    if (src.target && cursor && cursor >= src.target) {
      m.run('UPDATE source SET done=1, caught_up_at=?, last_success=?, last_error=NULL WHERE key=?', now(), now(), feed.key);
      return { ...result, caughtUp: true };
    }
    if (Date.now() >= deadline) return result;
    const since = cursor ? stamp(Date.parse(cursor) - 1000) : EPOCH;
    const url = feed.url(since, page);
    const etag = page === 1 ? m.get<{ etag: string }>('SELECT etag FROM http_etag WHERE url=?', url)?.etag ?? null : null;
    const response = await gh.get(url, { etag });
    if (response.status === 304) {
      const at = now();
      m.run('UPDATE source SET last_success=?, caught_up_at=?, last_error=NULL, calls=calls+1 WHERE key=?', at, at, feed.key);
      return { ...result, caughtUp: true };
    }
    if (response.status !== 200 || !Array.isArray(response.data)) {
      const message = response.data?.message ? ` ${String(response.data.message).slice(0, 120)}` : '';
      throw new FeedUnavailable(`${feed.key}: HTTP ${response.status}${message}`, response.status);
    }
    const rows: any[] = response.data;
    const last: string | undefined = rows.at(-1)?.updated_at;
    let nextCursor = cursor, nextPage = page;
    let final = rows.length < (feed.perPage ?? PAGE);
    const pastCursor = !!last && (!cursor || last > cursor);
    if (final) { if (pastCursor) nextCursor = last!; nextPage = 1; }
    else if (pastCursor) { nextCursor = last!; nextPage = 1; }
    else nextPage = page + 1;
    // Inside a busy second: this page starts an enumeration of it, continues one, or ends one.
    if (cursor && (page > 1 || (!final && !pastCursor))) {
      const seen = rows.filter(r => r.updated_at <= cursor!).map(r => Number(r.id));
      const b: Bucket = page === 1
        ? { cursor, prev: bucket?.prev ?? null, cur: seen }
        : { cursor, prev: bucket?.prev ?? null, cur: [...(bucket?.cur ?? []), ...seen] };
      if (page > 1 && (final || pastCursor)) {
        const ids = [...new Set(b.cur)].sort((x, y) => x - y);
        const agree = !!b.prev && b.prev.length === ids.length && b.prev.every((id, i) => id === ids[i]);
        if (agree) bucket = null;
        else { bucket = { cursor, prev: ids, cur: [] }; nextCursor = cursor; nextPage = 1; final = false; }
      } else bucket = b;
    }
    const at = now();
    m.tx(() => {
      for (const row of rows) if (feed.ingest(row)) result.changed++;
      // The steady-state URL is polled again next pass; its validator makes a quiet repo a free 304.
      if (final && page === 1 && nextCursor === cursor && response.etag) {
        m.run('INSERT INTO http_etag VALUES (?,?,?) ON CONFLICT(url) DO UPDATE SET etag=excluded.etag, at=excluded.at',
          url, response.etag, at);
      }
      const caughtUp = final ? ', caught_up_at=?' : '';
      m.run(`UPDATE source SET cursor=?, page=?, last_success=?, last_error=NULL, rows=rows+?, calls=calls+1${caughtUp} WHERE key=?`,
        ...(final ? [nextCursor, nextPage, at, rows.length, at, feed.key] : [nextCursor, nextPage, at, rows.length, feed.key]));
      if (bucket) m.setMeta(bucketKey, JSON.stringify(bucket)); else m.run('DELETE FROM meta WHERE key=?', bucketKey);
    });
    result.pages++; result.rows += rows.length;
    cursor = nextCursor; page = nextPage;
    if (final) {
      if (src.target) m.run('UPDATE source SET done=1 WHERE key=?', feed.key);
      return { ...result, caughtUp: true };
    }
  }
}

const q = (s: string) => encodeURIComponent(s);
/** The query string every feed URL ends with: oldest update first, one `since` window, one page. */
const byUpdated = (since: string, page: number) => `sort=updated&direction=asc&per_page=${PAGE}&since=${since}&page=${page}`;
export function headFeeds(m: Mirror, repo: string): Feed[] {
  return [
    {
      key: `issues:${repo}`, url: (s, p) => `repos/${repo}/issues?state=all&${byUpdated(s, p)}`,
      ingest: r => upsertThread(m, repo, r),
    },
    {
      key: `comments:${repo}`, url: (s, p) => `repos/${repo}/issues/comments?${byUpdated(s, p)}`,
      ingest: r => upsertComment(m, repo, r),
    },
    {
      key: `review_comments:${repo}`, url: (s, p) => `repos/${repo}/pulls/comments?${byUpdated(s, p)}`,
      ingest: r => upsertReviewComment(m, repo, r),
    },
  ];
}
/**
 * The same feeds from the epoch up to where the head feeds started. Old review comments cost GitHub about
 * 80 ms a row to serve (100 in 8.2 s, 30 in 2.1 s), so that backfill reads 30 a page to keep each lock hold short.
 */
export function backfillFeeds(m: Mirror, repo: string): Feed[] {
  return headFeeds(m, repo).map(f => {
    const key = f.key.replace(':', '-backfill:');
    if (!f.key.startsWith('review_comments:')) return { ...f, key };
    const perPage = 30;
    return { ...f, key, perPage, url: (s: string, p: number) => f.url(s, p).replace(`per_page=${PAGE}`, `per_page=${perPage}`) };
  });
}
/** The seeds a repo runs once: its open threads, then each pack seed for it (one with no repo applies to all). */
export function seedKeys(org: string, seeds: SeedQuery[], repo: string): string[] {
  const forRepo = seeds.filter(s => !s.repo || repoKey(s.repo.includes('/') ? s.repo : `${org}/${s.repo}`) === repo);
  return [`open:${repo}`, ...forRepo.map(s => `seed:${repo}:${s.name}`)];
}
/** One-time seeds: every open thread, and any thread list a pack declares (labels, state). */
export function openFeed(m: Mirror, repo: string): Feed {
  return {
    key: `open:${repo}`, url: (s, p) => `repos/${repo}/issues?state=open&${byUpdated(s, p)}`,
    ingest: r => upsertThread(m, repo, r),
  };
}
export interface SeedQuery { name: string; repo?: string; state?: 'open' | 'closed' | 'all'; labels?: string; assignee?: string }
export function seedFeed(m: Mirror, repo: string, seed: SeedQuery): Feed {
  const labels = seed.labels ? `&labels=${q(seed.labels)}` : '';
  const assignee = seed.assignee ? `&assignee=${q(seed.assignee)}` : '';
  const filters = `state=${seed.state ?? 'all'}${labels}${assignee}`;
  return {
    key: `seed:${repo}:${seed.name}`, url: (s, p) => `repos/${repo}/issues?${filters}&${byUpdated(s, p)}`,
    ingest: r => upsertThread(m, repo, r),
  };
}
