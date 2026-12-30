import type { Config } from '../config.js';
import { Mirror } from './store.js';
import { GitHub, QuotaError, GitHubError } from './github.js';
import { WriterLock, LockTimeout, lockFile } from './lock.js';
import {
  walk, ensureSource, headFeeds, backfillFeeds, openFeed, seedFeed, milestoneFeed, stamp, FeedUnavailable, headStart, trailIssues, contradicted,
  rereadThreads,
} from './feeds.js';
import type { Feed, SeedQuery } from './feeds.js';
import { scanOpen, staleFromScan, fetchDetail, resolvedSince, BATCH } from './detail.js';
import { readChecks, storeChecks, forgetOldChecks } from './checks.js';
import { syncBoard } from './board.js';
import { listOf, probePhase, recheckLast } from './probe-phase.js';
import { pool } from './pool.js';
import { repoKey, excludedRepos } from './ingest.js';
import { walkAssignments, repairAssignments } from './assignments.js';
import { loadPacks, usFor } from '../owed/load.js';
import type { Loaded } from '../owed/load.js';

export interface SyncOptions {
  /** Total time this pass may take, lock wait included. */
  budgetMs: number;
  /** How long to wait for another writer before giving up. */
  waitMs: number;
  /** Head feeds, scan, detail, board, probes. Off for a backfill-only pass. */
  head?: boolean;
  /** Walk backfill cursors and closed-PR detail with whatever time is left. */
  backfill?: boolean;
  /** Also read the history of a repo that joined the org after the others were backfilled, with the time left. */
  newRepos?: boolean;
  /** Recheck every probe behind an item owed would list for this person before other probe work. */
  listedFor?: string | string[] | null;
  /**
   * A scheduled pass keeping this person's list ready: their decisive answers are rechecked as for `listedFor`,
   * and the probe phase's re-checks stay on.
   */
  warmFor?: string | null;
  /** Skip feeds, board and PR detail: only the probe phase. */
  probesOnly?: boolean;
  /** Once the lock is held, skip the pass if the head feeds are no older than this: another reader just synced. */
  skipIfFreshMs?: number;
  repos?: string[];
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  log?: (line: string) => void;
}
export interface SyncReport {
  ok: boolean; stoppedBy: null | 'lock' | 'quota' | 'deadline' | 'error' | 'backoff'; error: string | null; retryAt: string | null;
  apiCalls: number; elapsedMs: number; repos: number; rows: number; changed: number; detail: number; board: string | null; probes: number;
  backfillDone: boolean | null; rest: number | null; graphql: number | null;
  /** Set when the pass did nothing because another writer had just done it. */
  skipped?: string;
  /** Milliseconds per phase, to see where a pass spends its time. */
  phases: Record<string, number>;
}

const now = () => stamp(Date.now());

/**
 * The oldest head-feed catch-up across the repos coverage counts (listed, readable, not excluded), or null
 * when one never caught up. An excluded repo's old feeds would otherwise age forever and make every read sync.
 */
export function feedAgeMs(m: Pick<Mirror, 'all'>, config: { org: string; exclude: string[] }, at = Date.now()): number | null {
  const exclude = excludedRepos(config);
  const rows = m.all<{ name: string; caught_up_at: string | null }>(`SELECT r.name, s.caught_up_at FROM repo r LEFT JOIN source s
    ON s.key IN ('issues:' || r.name, 'comments:' || r.name, 'review_comments:' || r.name)
    WHERE r.readable=1 AND r.seen_at IS NOT NULL`).filter(r => !exclude.has(r.name));
  if (!rows.length || rows.some(r => !r.caught_up_at)) return null;
  return Math.max(...rows.map(r => at - Date.parse(r.caught_up_at!)));
}
/** Closed PRs whose detail read failed in this process, by `repo#number`: retried after 30 minutes, not every pass. */
const failedDetail = new Map<string, number>();

/**
 * Repos to mirror: the configured list, or every org repo the token can read, refreshed hourly. A repo that
 * leaves the list (deleted, transferred, access removed) stops counting; kept, its feeds would 404 and fail
 * owed's coverage until someone edited the store.
 */
async function discover(m: Mirror, gh: GitHub, config: Config, only?: string[]): Promise<string[]> {
  const src = m.get<{ last_success: string | null }>("SELECT last_success FROM source WHERE key='repos'");
  const stale = !src?.last_success || Date.now() - Date.parse(src.last_success) > 60 * 60_000;
  if (stale) {
    const listed: any[] = [];
    if (config.repos === 'all') {
      let next: string | null = `orgs/${config.org}/repos?per_page=100&type=all`;
      while (next) {
        const r = await gh.get(next);
        if (r.status !== 200) throw new GitHubError(`Org repo list HTTP ${r.status}`, r.status);
        listed.push(...r.data);
        next = r.link?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null;
      }
    } else for (const name of config.repos) listed.push({ full_name: name.includes('/') ? name : `${config.org}/${name}` });
    const at = now();
    m.tx(() => {
      for (const r of listed) {
        m.run(`INSERT INTO repo (name, private, archived, has_issues, readable, seen_at) VALUES (?,?,?,?,1,?)
          ON CONFLICT(name) DO UPDATE SET private=excluded.private, archived=excluded.archived, has_issues=excluded.has_issues,
            seen_at=excluded.seen_at`,
          repoKey(r.full_name), r.private ? 1 : 0, r.archived ? 1 : 0, r.has_issues === false ? 0 : 1, at);
      }
      const kept = new Set(listed.map(r => repoKey(r.full_name)));
      for (const { name } of m.all<{ name: string }>('SELECT name FROM repo WHERE seen_at IS NOT NULL')) {
        if (!kept.has(name)) m.run('UPDATE repo SET seen_at=NULL WHERE name=?', name);
      }
      m.run(`INSERT INTO source (key, last_success, caught_up_at, calls) VALUES ('repos', ?, ?, 1)
        ON CONFLICT(key) DO UPDATE SET last_success=excluded.last_success, caught_up_at=excluded.caught_up_at, last_error=NULL,
          calls=calls+1`, at, at);
    });
  }
  const exclude = excludedRepos(config);
  const wanted = only?.map(r => repoKey(r.includes('/') ? r : `${config.org}/${r}`));
  return m.all<{ name: string }>('SELECT name FROM repo WHERE seen_at IS NOT NULL ORDER BY name').map(r => r.name)
    .filter(name => !exclude.has(name) && (!wanted || wanted.includes(name)));
}

function recordError(m: Mirror, key: string, e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  m.run(`INSERT INTO source (key, last_error, last_attempt) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET last_error=excluded.last_error, last_attempt=excluded.last_attempt`, key, message.slice(0, 300), now());
}
/** A source that only `status` shows: when it last ran, how many rows, and what went wrong, if anything. */
function recordRun(m: Mirror, key: string, rows: number, error: string | null): void {
  const at = now();
  m.run(`INSERT INTO source (key, last_attempt, last_success, caught_up_at, rows, calls, last_error) VALUES (?,?,?,?,?,1,?)
    ON CONFLICT(key) DO UPDATE SET last_attempt=excluded.last_attempt, last_success=excluded.last_success,
    caught_up_at=excluded.caught_up_at, rows=excluded.rows, calls=calls+1, last_error=excluded.last_error`,
    key, at, at, at, rows, error?.slice(0, 300) ?? null);
}
/**
 * Whose cards the assignment repair reads: the configured person, the pack's roster and anyone this pass rechecks,
 * each with their agents, lowercased. Empty when there is no one, and then the repair reads every open assigned card.
 */
export function rosterLogins(config: Pick<Config, 'owed'>, loaded: Pick<Loaded, 'team' | 'agents'>, also: string[] = []): string[] {
  const people = [config.owed.who, ...(loaded.team ?? []), ...also].filter((p): p is string => !!p);
  return [...new Set(people.flatMap(p => [...usFor(p, loaded.agents)]))].sort();
}
/** Threads and closed-PR detail one pass reads again: the first catch-up after an index outage spreads over passes. */
const REREAD_CAP = 20;

/**
 * One collector pass, under the writer lock. Every source records its own success or error, so a
 * failure in one repo or feed leaves the others current and stays visible in `gh-docket status`.
 */
export async function syncPass(config: Config, options: SyncOptions): Promise<SyncReport> {
  const started = Date.now();
  const deadline = started + options.budgetMs;
  const log = options.log ?? (() => {});
  const report: SyncReport = {
    ok: false, stoppedBy: null, error: null, retryAt: null, apiCalls: 0, elapsedMs: 0, repos: 0, rows: 0, changed: 0,
    detail: 0, board: null, probes: 0, backfillDone: null, rest: null, graphql: null, phases: {},
  };
  let mark = Date.now();
  const phase = (name: string) => {
    const t = Date.now();
    report.phases[name] = (report.phases[name] ?? 0) + t - mark;
    mark = t;
  };
  const lock = new WriterLock(lockFile(config.store));
  try { await lock.acquire(Math.min(options.waitMs, options.budgetMs), options.signal); }
  catch (e) {
    if (e instanceof LockTimeout) return { ...report, stoppedBy: 'lock', error: e.message, elapsedMs: Date.now() - started };
    // The lock can't be opened at all (an account that can read the store but not write its folder): this
    // process can't sync, and a read answers from what the mirror has, as it does for any failed pass.
    return { ...report, stoppedBy: 'error', error: `Writer lock unavailable: ${(e as Error).message}`, elapsedMs: Date.now() - started };
  }
  let m: Mirror | undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()) + 5_000);
  options.signal?.addEventListener('abort', () => controller.abort(), { once: true });
  // A backfill-only pass stops backfillReserve above the floor, leaving quota for reads.
  const floor = config.apiFloor + (options.head === false ? config.backfillReserve : 0);
  const gh = new GitHub({ token: config.token, reader: config.reader, floor, fetch: options.fetch, signal: controller.signal });
  const checksGh = config.checks
    ? new GitHub({ ...config.checks, floor: config.apiFloor, fetch: options.fetch, signal: controller.signal }) : gh;
  try {
    m = Mirror.writer(config.store);
    if (options.skipIfFreshMs !== undefined && !options.probesOnly) {
      const age = feedAgeMs(m, config);
      if (age !== null && age <= options.skipIfFreshMs) {
        return { ...report, ok: true, skipped: `another reader synced ${Math.round(age / 1000)}s ago`, elapsedMs: Date.now() - started };
      }
    }
    const backoff = m.meta('retry_after');
    if (backoff && Date.parse(backoff) > Date.now()) {
      return { ...report, stoppedBy: 'backoff', retryAt: backoff, error: `GitHub asked us to wait until ${backoff}` };
    }
    await gh.limits();
    await gh.verify();
    const repos = await discover(m, gh, config, options.repos);
    phase('setup');
    report.repos = repos.length;
    const seedStart = stamp(Date.now() - config.seedDays * 86_400_000);
    const loaded = await loadPacks(config);
    const seeds: SeedQuery[] = loaded.seeds;
    const branchPattern = config.branchPattern ? new RegExp(config.branchPattern) : null;
    const unreadable = new Set<string>();
    /** Each repo's open PRs, from a scan that completed this pass. */
    const scanned = new Map<string, Set<number>>();
    let graphqlFloor: QuotaError | null = null;

    const runFeed = async (repo: string, feed: Feed, until: number): Promise<boolean> => {
      try {
        const r = await walk(m!, gh, feed, until);
        report.rows += r.rows; report.changed += r.changed;
        return r.caughtUp;
      } catch (e) {
        if (e instanceof QuotaError) throw e;
        recordError(m!, feed.key, e);
        if (e instanceof FeedUnavailable && [403, 404, 410, 451].includes(e.status ?? 0)) {
          unreadable.add(repo);
          m!.run('UPDATE repo SET readable=0, error=? WHERE name=?', e.message, repo);
        }
        log(`${feed.key}: ${(e as Error).message}`);
        return false;
      }
    };

    if (options.head !== false) {
      if (!options.probesOnly) {
        // Feeds (REST), the board and the PR scan with its detail (GraphQL) don't depend on each other,
        // so they run side by side. Probes read what the feeds wrote, so they come after.
        const timed = async (name: string, fn: () => Promise<void>) => {
          const t = Date.now();
          try { await fn(); } finally { report.phases[name] = Date.now() - t; }
        };
        // The answers that decide a reader's list are already stored, so their recheck runs beside the feeds
        // instead of after them: run last, it didn't fit a read's 20 s and a five-minute-old mirror exited 2.
        // It asks what decided the list last time; the probe phase works the list out afterwards, from the new rows,
        // and asks anything else that decides it now.
        const recheckFor = [...new Set([...listOf(options.listedFor), ...listOf(options.warmFor)])];
        const decisive = recheckFor.length
          ? timed('recheck', async () => {
            report.probes += (await recheckLast(m!, gh, config, loaded, recheckFor, deadline, log)).probes;
          })
          : Promise.resolve();
        const feeds = timed('feeds', () => pool(repos, 6, async repo => {
          for (const feed of headFeeds(m!, repo)) {
            // Where this feed's history starts; anything created after it has every comment.
            ensureSource(m!, feed.key, { cursor: headStart(m!, feed.key, seedStart) });
            if (unreadable.has(repo)) break;
            const caughtUp = await runFeed(repo, feed, deadline);
            if (caughtUp && feed.key === `issues:${repo}` && Date.now() < deadline) {
              try { const changed = await trailIssues(m!, gh, repo); report.changed += changed; recordRun(m!, `trail:${repo}`, changed, null); }
              catch (e) { if (e instanceof QuotaError) throw e; recordError(m!, `trail:${repo}`, e); log(`trail:${repo}: ${(e as Error).message}`); }
            }
          }
          if (unreadable.has(repo)) return;
          m!.run('UPDATE repo SET readable=1, error=NULL WHERE name=?', repo);
          // Assignments: who handed whom a card, from the repo's issue-events feed.
          if (Date.now() < deadline) {
            try { const r = await walkAssignments(m!, gh, repo, deadline); report.changed += r.stored; }
            catch (e) { if (e instanceof QuotaError) throw e; recordError(m!, `assignments:${repo}`, e); log(`assignments:${repo}: ${(e as Error).message}`); }
          }
          // The same list owed's coverage expects done (seedKeys), then the milestone seed, which owed doesn't wait on.
          const seedsHere = seeds.filter(s => !s.repo || repoKey(s.repo.includes('/') ? s.repo : `${config.org}/${s.repo}`) === repo);
          const once = [openFeed(m!, repo), ...seedsHere.map(s => seedFeed(m!, repo, s)), milestoneFeed(m!, repo)];
          for (const feed of once) {
            ensureSource(m!, feed.key);
            if (await runFeed(repo, feed, deadline)) m!.run('UPDATE source SET done=1 WHERE key=?', feed.key);
          }
        }));

        const board = timed('board', async () => {
          if (!config.project || Date.now() >= deadline) return;
          try {
            const b = await syncBoard(m!, gh, config.project, deadline);
            const removed = b.removed ? `, ${b.removed} removed` : '';
            const fieldErrors = b.fieldErrors ? `, ${b.fieldErrors} unreadable` : '';
            report.board = `${b.mode} ${b.items} items, ${b.changes} changed${removed}${fieldErrors}`;
          } catch (e) { if (e instanceof QuotaError) throw e; recordError(m!, 'board', e); log(`board: ${(e as Error).message}`); }
        });

        // PR detail: the open-PR scan and the unresolved-thread check say which stored PRs no longer match.
        // A repo whose stored detail still says OPEN is scanned too, so a PR that closed there is noticed.
        const detail = timed('scan+detail', async () => {
          const withPrs = m!.all<{ repo: string }>(`SELECT DISTINCT repo FROM thread WHERE is_pr=1 AND state='open'
              UNION SELECT DISTINCT repo FROM pull WHERE state='OPEN'`)
            .map(r => r.repo).filter(r => repos.includes(r));
          let resolved = new Map<string, Set<number>>();
          // The thread check runs beside the scans; each repo's detail waits for both.
          const threadsDone = (async () => {
            try {
              const r = await resolvedSince(m!, gh, deadline);
              resolved = r.prs;
              m!.run(`INSERT INTO source (key, last_success, caught_up_at, rows, calls, last_error) VALUES ('threads',?,?,?,1,?)
                ON CONFLICT(key) DO UPDATE SET last_success=excluded.last_success,
                caught_up_at=CASE WHEN excluded.last_error IS NULL THEN excluded.caught_up_at ELSE source.caught_up_at END,
                rows=excluded.rows, calls=calls+1, last_error=excluded.last_error`,
                now(), now(), r.checked, r.complete ? null : 'unresolved threads not all checked before the deadline');
            } catch (e) { if (e instanceof QuotaError) throw e; recordError(m!, 'threads', e); log(`threads: ${(e as Error).message}`); }
          })();
          threadsDone.catch(() => {});
          const scanAndDetail = async (repo: string) => {
            if (Date.now() >= deadline || unreadable.has(repo)) return;
            try {
              const scan = await scanOpen(gh, repo);
              await threadsDone;
              m!.run(`INSERT INTO source (key, last_success, caught_up_at, rows, calls) VALUES (?,?,?,?,1)
                ON CONFLICT(key) DO UPDATE SET last_success=excluded.last_success,
                caught_up_at=excluded.caught_up_at, last_error=NULL, rows=excluded.rows, calls=calls+1`,
                `scan:${repo}`, now(), now(), scan.length);
              const open = new Set(scan.map(r => r.number));
              scanned.set(repo, open);
              const changed = staleFromScan(m!, repo, scan);
              const resolvedHere = [...(resolved.get(repo) ?? [])].filter(n => open.has(n));
              const stale = [...new Set([...changed, ...resolvedHere])];
              if (stale.length) {
                const d = await fetchDetail(m!, gh, repo, stale, { branchPattern, deadline });
                report.detail += d.fetched;
                const left = stale.length - d.fetched - d.missing.length;
                m!.run(`INSERT INTO source (key, last_attempt, last_success, rows, calls, last_error) VALUES (?,?,?,?,1,?)
                  ON CONFLICT(key) DO UPDATE SET last_attempt=excluded.last_attempt,
                  last_success=CASE WHEN excluded.last_error IS NULL THEN excluded.last_success ELSE source.last_success END,
                  rows=rows+excluded.rows, calls=calls+1, last_error=excluded.last_error`,
                  `detail:${repo}`, now(), now(), d.fetched, left > 0 ? `${left} open PRs still need detail` : null);
                if (left <= 0) m!.run('UPDATE source SET caught_up_at=? WHERE key=?', now(), `detail:${repo}`);
              } else {
                m!.run(`INSERT INTO source (key, last_success, caught_up_at) VALUES (?,?,?)
                  ON CONFLICT(key) DO UPDATE SET last_success=excluded.last_success, caught_up_at=excluded.caught_up_at, last_error=NULL`,
                  `detail:${repo}`, now(), now());
              }
            } catch (e) {
              if (e instanceof QuotaError) throw e;
              recordError(m!, `scan:${repo}`, e);
              log(`scan:${repo}: ${(e as Error).message}`);
            }
          };
          // Checks and mergeability are read beside the scan and stored after it, when a PR opened or pushed to since the
          // last pass has its row. Their failure is their own: the scan and detail stand without them.
          let confirmed: Promise<void> | undefined;
          const withChecks = async (repo: string) => {
            if (Date.now() >= deadline || unreadable.has(repo)) return;
            const reading = (async () => {
              if (checksGh !== gh) await (confirmed ??= checksGh.limits().then(() => checksGh.verify()));
              return readChecks(checksGh, repo);
            })().catch((e: unknown) => e instanceof Error ? e : new Error(String(e)));
            await scanAndDetail(repo);
            const read = await reading;
            // Another login's quota running out stops this read, not the pass.
            if (read instanceof QuotaError && checksGh === gh) throw read;
            if (read instanceof Error) {
              recordError(m!, `checks:${repo}`, read);
              forgetOldChecks(m!, repo);
              log(`checks:${repo}: ${read.message}`);
            } else {
              storeChecks(m!, repo, read.rows);
              recordRun(m!, `checks:${repo}`, read.rows.length, read.error);
            }
          };
          // The thread check writes to the store: wait for it even when a scan fails.
          try { await pool(withPrs, 3, withChecks); } finally { await threadsDone.catch(() => {}); }
          await threadsDone;
        });

        // Wait for all of them before deciding: a rejected branch must not leave the others writing to a closed store.
        const settled = await Promise.allSettled([feeds, board, detail, decisive]);
        const failures = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map(r => r.reason);
        // GraphQL below its floor stops the board and PR detail, not the REST probes that decide owed answers:
        // other users of a shared token often drain GraphQL first, and without this every owed read went stale until the reset.
        if (failures.length && failures.every(e => e instanceof QuotaError && e.floor === 'GraphQL')) graphqlFloor = failures[0];
        else if (failures.length) throw failures[0];

        // Rows the issue list left behind the cursor for longer than the trailing look (an index outage held some for
        // hours): threads a later comment contradicts, and PRs stored as open that a complete scan no longer lists.
        // A PR that closed leaves the scan, and with it the only path that read its detail, so that is read here too.
        if (Date.now() < deadline) await timed('reread', async () => {
          const threads = new Map<string, Set<number>>(), pulls = new Map<string, Set<number>>();
          const add = (map: Map<string, Set<number>>, repo: string, n: number) => { (map.get(repo) ?? map.set(repo, new Set()).get(repo)!).add(n); };
          for (const [repo, open] of scanned) {
            const closed = (sql: string) => m!.all<{ number: number }>(sql, repo).map(r => r.number).filter(n => !open.has(n));
            for (const n of closed("SELECT number FROM thread WHERE repo=? AND is_pr=1 AND state='open' ORDER BY number DESC")) add(threads, repo, n);
            for (const n of closed("SELECT number FROM pull WHERE repo=? AND state='OPEN' ORDER BY number DESC")) add(pulls, repo, n);
          }
          for (const { repo, number } of contradicted(m!)) if (repos.includes(repo) && !unreadable.has(repo)) add(threads, repo, number);
          // A PR that moved after it closed (a late review, its branch deleted) is on no scan either. detail_at, not GitHub's
          // updatedAt, says whether it was read since, so each move is read once.
          for (const { repo, number } of m!.all<{ repo: string; number: number }>(`SELECT p.repo, p.number FROM pull p JOIN thread t USING (repo, number)
            WHERE t.state='closed' AND p.state<>'OPEN' AND p.detail_at < t.updated_at ORDER BY t.updated_at DESC LIMIT ?`, REREAD_CAP)) {
            if (repos.includes(repo) && !unreadable.has(repo)) add(pulls, repo, number);
          }
          const failed: string[] = [];
          let read = 0;
          for (const [repo, numbers] of threads) {
            const r = await rereadThreads(m!, gh, repo, [...numbers].slice(0, REREAD_CAP), deadline);
            read += r.read; report.changed += r.changed;
            failed.push(...r.failed.map(f => `${repo}${f}`));
          }
          if (!graphqlFloor) {
            for (const [repo, numbers] of pulls) {
              if (Date.now() >= deadline) break;
              const d = await fetchDetail(m!, gh, repo, [...numbers].slice(0, BATCH), { branchPattern, deadline });
              report.detail += d.fetched;
              failed.push(...d.failed.map(n => `${repo}#${n}: detail`));
            }
          }
          recordRun(m!, 'reread', read, failed.length ? `${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ` and ${failed.length - 5} more` : ''}` : null);
        });

        // Cards whose assignment the feed can't account for (history from before its first pass), read from their
        // timelines before the probes, which ask about the assignments this finds.
        if (Date.now() < deadline) await timed('assignment-history', async () => {
          const readable = repos.filter(r => !unreadable.has(r));
          const logins = rosterLogins(config, loaded, recheckFor);
          try {
            const r = await repairAssignments(m!, gh, readable, logins, deadline, { skip: graphqlFloor ? 'skipped: GraphQL below its floor' : null });
            if (r.failed.length) log(`assignment-history: ${r.failed.slice(0, 3).join(', ')}`);
          } catch (e) {
            if (e instanceof QuotaError && e.floor === 'GraphQL') { graphqlFloor = e; recordError(m!, 'assignment-history', e); }
            else if (e instanceof QuotaError) throw e;
            else { recordError(m!, 'assignment-history', e); log(`assignment-history: ${(e as Error).message}`); }
          }
        });
      }

      // Probes: kinds declare the GETs their answers need.
      mark = Date.now();
      if (Date.now() < deadline) {
        try {
          const r = await probePhase(m, gh, config, loaded, { deadline, listedFor: options.listedFor, warmFor: options.warmFor, log });
          report.probes += r.probes;
          const left = [
            r.deferred ? `${r.deferred} probes never answered yet` : '',
            r.listedLeft ? `${r.listedLeft} of ${r.listed} listed items' probes not rechecked` : '',
          ].filter(Boolean).join('; ');
          m.run(`INSERT INTO source (key, last_success, caught_up_at, rows, calls, last_error) VALUES ('probes',?,?,?,1,?)
            ON CONFLICT(key) DO UPDATE SET last_success=excluded.last_success,
            caught_up_at=excluded.caught_up_at, rows=excluded.rows, calls=calls+1, last_error=excluded.last_error`,
            now(), now(), r.needed, left || null);
        } catch (e) { if (e instanceof QuotaError) throw e; recordError(m, 'probes', e); }
      }
      phase('probes');
      if (graphqlFloor) throw graphqlFloor;
    }

    mark = Date.now();
    // A repo that appears after setup, when nobody runs backfill again, gets its history from the scheduled passes. Before
    // any repo's history is whole, setup is still going and backfill is the caller's to start.
    const history = m.all<{ key: string; done: number }>("SELECT key, done FROM source WHERE key LIKE '%-backfill:%'");
    const whole = (repo: string) => history.filter(s => s.done && s.key.endsWith(`-backfill:${repo}`)).length === 3;
    const late = options.newRepos && !options.probesOnly && repos.some(whole) ? repos.filter(r => !whole(r)) : [];
    if ((options.backfill || late.length) && Date.now() < deadline) {
      let done = true;
      for (const repo of options.backfill ? repos : late) {
        if (unreadable.has(repo)) continue;
        for (const feed of backfillFeeds(m, repo)) {
          // The backfill stops where the head feed starts, whichever of the two ran first.
          ensureSource(m, feed.key, { cursor: null, target: headStart(m, feed.key.replace('-backfill:', ':'), seedStart) });
          if (Date.now() >= deadline) { done = false; break; }
          if (!(await runFeed(repo, feed, deadline))) done = false;
        }
      }
      // Closed PRs get detail last, newest first, 5 a query: 20 recent PRs take GitHub about 6 s, more than a
      // backfill pass holds the lock, and 5 take about 1 s, so the deadline check between batches bounds the pass.
      if (options.backfill && done && Date.now() < deadline) {
        const waiting = new Set([...failedDetail].filter(([, at]) => Date.now() - at < 30 * 60_000).map(([k]) => k));
        const missing = m.all<{ repo: string; number: number }>(`SELECT t.repo, t.number FROM thread t
          LEFT JOIN pull p ON p.repo=t.repo AND p.number=t.number
          WHERE t.is_pr=1 AND p.number IS NULL ORDER BY t.updated_at DESC LIMIT ?`, 200 + waiting.size)
          .filter(r => !waiting.has(`${r.repo}#${r.number}`)).slice(0, 200);
        const byRepo = new Map<string, number[]>();
        for (const r of missing) (byRepo.get(r.repo) ?? byRepo.set(r.repo, []).get(r.repo)!).push(r.number);
        for (const [repo, numbers] of byRepo) {
          if (Date.now() >= deadline) break;
          const d = await fetchDetail(m, gh, repo, numbers, { branchPattern, deadline, batch: 5 });
          report.detail += d.fetched;
          for (const n of numbers) {
            if (d.failed.includes(n)) failedDetail.set(`${repo}#${n}`, Date.now());
            else failedDetail.delete(`${repo}#${n}`);
          }
        }
        if (missing.length || waiting.size) done = false;
      }
      if (options.backfill) report.backfillDone = done;
    }

    if (m.walBytes() > 64 * 1024 * 1024) { try { m.checkpoint(); } catch { /* readers busy; next pass */ } }
    report.ok = true;
    report.stoppedBy = Date.now() >= deadline ? 'deadline' : null;
  } catch (e) {
    if (e instanceof QuotaError) {
      report.stoppedBy = 'quota'; report.retryAt = e.retryAt; report.error = e.message;
      if (e.status !== null && e.retryAt && m) m.setMeta('retry_after', e.retryAt);
    } else { report.stoppedBy = 'error'; report.error = e instanceof Error ? e.message : 'sync failed'; }
  } finally {
    clearTimeout(timer);
    report.apiCalls = gh.calls + (checksGh === gh ? 0 : checksGh.calls); report.rest = gh.rest.remaining; report.graphql = gh.graphqlLimit.remaining;
    report.elapsedMs = Date.now() - started;
    try { m?.setMeta('last_pass', JSON.stringify({ at: now(), ...report })); } catch { /* best effort */ }
    m?.close();
    lock.release();
  }
  return report;
}
