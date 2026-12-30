import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { age, since } from './common.js';
import type { Run } from './common.js';

interface SourceRow {
  key: string; cursor: string | null; done: number; target: string | null; last_success: string | null;
  caught_up_at: string | null; last_error: string | null; last_attempt: string | null; rows: number; calls: number;
}
type RepoRow = { name: string; readable: number; error: string | null; archived: number };

const COUNTS = `SELECT (SELECT count(*) FROM thread) threads, (SELECT count(*) FROM thread WHERE is_pr=1) prs,
  (SELECT count(*) FROM comment) comments, (SELECT count(*) FROM review_comment) review_comments,
  (SELECT count(*) FROM pull WHERE detail_at IS NOT NULL) pull_detail,
  (SELECT count(*) FROM review) reviews, (SELECT count(*) FROM project_item) board_items, (SELECT count(*) FROM probe) probes`;

export function statusData(m: Mirror, config: Config, now = Date.now()) {
  const sources = m.all<SourceRow>('SELECT * FROM source ORDER BY key');
  const byKey = new Map(sources.map(s => [s.key, s]));
  const repos = m.all<RepoRow>('SELECT name, readable, error, archived FROM repo ORDER BY name');
  const pass = (() => { try { return JSON.parse(m.meta('last_pass') ?? 'null'); } catch { return null; } })();
  const feed = (key: string) => {
    const s = byKey.get(key);
    if (!s) return null;
    return {
      cursor: s.cursor, cursorAgeMs: since(s.cursor, now), caughtUpAgeMs: since(s.caught_up_at, now),
      lastSuccess: s.last_success, error: s.last_error, done: !!s.done, rows: s.rows, calls: s.calls,
    };
  };
  const boardFeed = feed('board');
  // The board source's cursor is when the last full pull finished: the only pull that sees removals.
  const board = boardFeed
    ? { ...boardFeed, lastFullAgeMs: since(byKey.get('board')!.cursor, now), fullInProgress: !!byKey.get('board-full')?.target }
    : null;
  return {
    store: config.store, walBytes: m.walBytes(), sequence: m.sequence(), generation: m.generation,
    lastPass: pass, retryAfter: m.meta('retry_after') ?? null,
    counts: m.get<Record<string, number>>(COUNTS),
    board,
    probes: feed('probes'),
    assignmentHistory: feed('assignment-history'),
    repos: repos.map(r => ({
      name: r.name, readable: !!r.readable, archived: !!r.archived, error: r.error,
      issues: feed(`issues:${r.name}`), comments: feed(`comments:${r.name}`), review_comments: feed(`review_comments:${r.name}`),
      scan: feed(`scan:${r.name}`), detail: feed(`detail:${r.name}`), open: feed(`open:${r.name}`), assignments: feed(`assignments:${r.name}`),
      milestones: feed(`milestones:${r.name}`),
      backfill: ['issues', 'comments', 'review_comments'].map(k => ({ feed: k, ...feed(`${k}-backfill:${r.name}`) })),
      seeds: sources.filter(s => s.key.startsWith(`seed:${r.name}:`)).map(s => ({ key: s.key, done: !!s.done, error: s.last_error })),
    })),
    errors: sources.filter(s => s.last_error).map(s => ({ key: s.key, error: s.last_error, at: s.last_attempt })),
  };
}

type Feed = ReturnType<typeof statusData>['repos'][number]['issues'];

const cell = (f: Feed) => {
  if (!f) return '-';
  if (f.error) return 'ERROR';
  if (f.caughtUpAgeMs === null) return `at ${f.cursor?.slice(0, 10) ?? 'start'}`;
  return `${age(f.caughtUpAgeMs)}`;
};
const pad = (t: string, n: number) => t.length >= n ? t.slice(0, n) : t + ' '.repeat(n - t.length);
const widths = [34, 13, 13, 13, 8, 8];
/** One line of the repo table: each cell padded to its column, then the backfill column, which isn't. */
const tableRow = (cells: string[], backfill: string) => cells.map((t, i) => pad(t, widths[i])).join('') + backfill;

export function status(config: Config, run: Run, json: boolean): number {
  const m = Mirror.reader(config.store);
  try {
    const s = statusData(m, config);
    const pass = s.lastPass;
    run.dataAgeMs = since(pass?.at);
    // A pass can fail before any source runs (no token, the wrong reader), leaving no source error to count.
    const code = s.errors.length || (pass && !pass.ok) ? 2 : 0;
    if (code) run.problems.push(pass && !pass.ok ? `last pass: ${pass.error ?? pass.stoppedBy}` : 'a source has an error');
    if (json) { run.write(JSON.stringify(s)); return code; }
    const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;
    run.write(`store ${s.store}  WAL ${mb(s.walBytes)}  seq ${s.sequence}`);
    if (pass) {
      const outcome = `${pass.ok ? 'ok' : 'FAILED'}${pass.stoppedBy ? ` (${pass.stoppedBy})` : ''}`;
      const took = `${pass.apiCalls} calls, ${(pass.elapsedMs / 1000).toFixed(1)}s`;
      const quota = `quota REST ${pass.rest ?? '?'} · GraphQL ${pass.graphql ?? '?'}`;
      const error = pass.error ? `\n  ${pass.error}` : '';
      run.write(`last pass ${age(since(pass.at))} ago: ${outcome}, ${took}; ${quota}${error}`);
    }
    if (s.retryAfter && Date.parse(s.retryAfter) > Date.now()) run.write(`GitHub backoff until ${s.retryAfter}`);
    const c = s.counts ?? {};
    const counted = [
      `${c.threads} threads (${c.prs} PRs)`, `${c.comments} comments`, `${c.review_comments} review comments`,
      `${c.pull_detail} PR details`, `${c.reviews} reviews`, `${c.board_items} board items`, `${c.probes} probes`,
    ];
    run.write(`mirror ${counted.join(', ')}`);
    let board = 'never';
    if (s.board) {
      const next = s.board.fullInProgress ? ', next one under way' : '';
      const error = s.board.error ? `  ERROR ${s.board.error}` : '';
      board = `${age(s.board.caughtUpAgeMs)} ago (full pull ${age(s.board.lastFullAgeMs)} ago${next})${error}`;
    }
    const probes = s.probes ? `${age(s.probes.caughtUpAgeMs)} ago` : 'never';
    run.write(`board ${board}   probes ${probes}`);
    run.write('');
    run.write(tableRow(['repo', 'issues', 'comments', 'review cmts', 'scan', 'detail'], 'backfill (cursor)'));
    for (const r of s.repos) {
      if (!r.readable) { run.write(`${pad(r.name, 34)}UNREADABLE ${r.error ?? ''}`); continue; }
      const bf = r.backfill.map(b => b.done ? 'done' : b.cursor ? b.cursor.slice(0, 7) : '-').join(' ');
      run.write(tableRow([r.name, cell(r.issues), cell(r.comments), cell(r.review_comments), cell(r.scan), cell(r.detail)], bf));
    }
    if (s.errors.length) { run.write(''); run.write('errors:'); for (const e of s.errors) run.write(`  ${e.key}: ${e.error}`); }
    return code;
  } finally { m.close(); }
}
