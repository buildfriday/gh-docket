import { readFileSync } from 'node:fs';
import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import type { SyncReport } from '../mirror/sync.js';
import { encodeToken, decodeToken, parseTarget, cardRef } from './tokens.js';
import { ensureFresh, feedAgeMs } from './fresh.js';
import { age } from './common.js';
import type { Run } from './common.js';
import { cardProblems, milestoneOf, milestonesSeeded, prHealth, shortRef } from './reads.js';
import type { Milestone } from './reads.js';
import { invokedName } from './help.js';

type Ref = { repo: string; number: number };
const keyOf = (r: Ref) => `${r.repo}#${r.number}`;

/** What --wait reads the time from and sleeps on. A test passes one that doesn't wait. */
export interface Clock { now(): number; sleep(ms: number): Promise<void> }
const realClock: Clock = { now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) };
/** How often --wait reads the store again: a scheduled sync's change shows within this. */
export const POLL_MS = 2_000;

/** Rows of a table keyed by (repo, number) for every ref in one JSON parameter: one query per table, however many refs. */
const IN_REFS = `(repo, number) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`;
/**
 * The highest sequence each thread's rows carry, per table. A deleted comment keeps its row as a tombstone; a row that is
 * deleted outright (a board item, a link) gives its thread a new sequence instead (touchThread), so nothing that moves a
 * card escapes these.
 */
const SEQS = [
  `SELECT repo, number, seq FROM thread WHERE ${IN_REFS}`,
  `SELECT repo, number, max(seq) seq FROM comment WHERE ${IN_REFS} GROUP BY repo, number`,
  `SELECT repo, number, max(seq) seq FROM review WHERE ${IN_REFS} GROUP BY repo, number`,
  `SELECT repo, number, max(seq) seq FROM review_thread WHERE ${IN_REFS} GROUP BY repo, number`,
  `SELECT repo, number, max(seq) seq FROM review_comment WHERE ${IN_REFS} GROUP BY repo, number`,
  `SELECT repo, number, seq FROM pull WHERE ${IN_REFS}`,
  `SELECT repo, number, max(seq) seq FROM project_item WHERE ${IN_REFS} GROUP BY repo, number`,
];

export interface PrLine {
  repo: string; number: number; title: string | null; state: string; draft: boolean; decision: string | null;
  headRef: string | null; headSha: string | null; baseRef: string | null; threadsUnresolved: number | null; detailAt: string | null;
  /** GitHub's own words, null when not known: see Pull in owed/types.ts. */
  checks: string | null; mergeable: string | null;
}
export interface CardLine {
  repo: string; number: number; isPr: boolean; title: string; state: string; stateReason: string | null; url: string;
  status: string | null; assignees: string[]; milestone: Milestone; issueType: string | null; labels: string[];
  /** The PRs linked to an issue; for a PR, itself. */
  prs: PrLine[];
  /** For a PR, the cards it closes or names by branch. */
  cards: Ref[];
  changed: boolean;
}

/**
 * Many cards as one read, in the order asked: each card's own fields and its linked PRs. Each table is read once for
 * all of them. A card is `changed` when any row of it or of a thread linked to it has a sequence after `after`.
 */
export function cardsData(m: Mirror, refs: Ref[], after = -1): { cards: CardLine[]; missing: Ref[] } {
  const json = (list: Ref[]) => JSON.stringify(list.map(r => [r.repo, r.number]));
  const rows = new Map(m.all<any>(`SELECT * FROM thread WHERE ${IN_REFS}`, json(refs)).map(t => [keyOf(t), t]));
  const links = m.all<{ pr_repo: string; pr_number: number; issue_repo: string; issue_number: number }>(
    `SELECT pr_repo, pr_number, issue_repo, issue_number FROM link
      WHERE (issue_repo, issue_number) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
        OR (pr_repo, pr_number) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`, json(refs), json(refs));
  const linkedTo = new Map<string, Ref[]>();
  for (const ref of refs) {
    const t = rows.get(keyOf(ref));
    if (!t) continue;
    const list = t.is_pr
      ? links.filter(l => l.pr_repo === t.repo && l.pr_number === t.number).map(l => ({ repo: l.issue_repo, number: l.issue_number }))
      : links.filter(l => l.issue_repo === t.repo && l.issue_number === t.number).map(l => ({ repo: l.pr_repo, number: l.pr_number }));
    linkedTo.set(keyOf(ref), [...new Map(list.map(r => [keyOf(r), r])).values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number));
  }
  const others = [...new Map([...linkedTo.values()].flat().filter(r => !rows.has(keyOf(r))).map(r => [keyOf(r), r])).values()];
  for (const t of others.length ? m.all<any>(`SELECT * FROM thread WHERE ${IN_REFS}`, json(others)) : []) rows.set(keyOf(t), t);
  const all = [...rows.values()].map(t => ({ repo: t.repo as string, number: t.number as number }));
  const grouped = <T extends Ref>(list: T[]) => {
    const out = new Map<string, T[]>();
    for (const r of list) (out.get(keyOf(r)) ?? out.set(keyOf(r), []).get(keyOf(r))!).push(r);
    return out;
  };
  const labels = grouped(m.all<Ref & { name: string }>(`SELECT repo, number, name FROM thread_label WHERE ${IN_REFS} ORDER BY name`, json(all)));
  const assignees = grouped(m.all<Ref & { login: string }>(`SELECT repo, number, login FROM thread_assignee WHERE ${IN_REFS} ORDER BY login`, json(all)));
  // The board item updated last, as owed's Query reads it, for the card that has two.
  const status = new Map<string, string | null>();
  for (const r of m.all<Ref & { status: string | null }>(
    `SELECT repo, number, status FROM project_item WHERE ${IN_REFS} AND archived=0 ORDER BY updated_at`, json(all))) status.set(keyOf(r), r.status);
  const pulls = new Map(m.all<any>(`SELECT * FROM pull WHERE ${IN_REFS}`, json(all)).map(p => [keyOf(p), p]));
  const seq = new Map<string, number>();
  for (const sql of SEQS) for (const r of m.all<Ref & { seq: number }>(sql, json(all))) seq.set(keyOf(r), Math.max(seq.get(keyOf(r)) ?? -1, r.seq));
  const seeded = new Map<string, boolean>();
  const isSeeded = (repo: string) => seeded.get(repo) ?? seeded.set(repo, milestonesSeeded(m, repo)).get(repo)!;

  const prLine = (t: any): PrLine => {
    const p = pulls.get(keyOf(t));
    return {
      repo: t.repo, number: t.number, title: t.title, state: t.merged_at ? 'merged' : t.state, draft: !!p?.draft,
      decision: p?.review_decision ?? null, headRef: p?.head_ref ?? null, headSha: p?.head_sha ?? null, baseRef: p?.base_ref ?? null,
      threadsUnresolved: p?.detail_at ? p.threads_unresolved ?? 0 : null, detailAt: p?.detail_at ?? null,
      checks: p?.checks ?? null, mergeable: p?.mergeable ?? null,
    };
  };
  const cards: CardLine[] = [], missing: Ref[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (seen.has(keyOf(ref))) continue;
    seen.add(keyOf(ref));
    const t = rows.get(keyOf(ref));
    if (!t) { missing.push(ref); continue; }
    const linked = linkedTo.get(keyOf(ref)) ?? [];
    const prs = t.is_pr ? [prLine(t)] : linked.map(r => rows.get(keyOf(r))).filter(Boolean).map(prLine);
    const top = Math.max(...[ref, ...linked].map(r => seq.get(keyOf(r)) ?? -1));
    cards.push({
      repo: t.repo, number: t.number, isPr: !!t.is_pr, title: t.title, state: t.state, stateReason: t.state_reason, url: t.html_url,
      status: status.get(keyOf(t)) ?? null, assignees: (assignees.get(keyOf(t)) ?? []).map(a => a.login),
      milestone: milestoneOf(t, isSeeded(t.repo)), issueType: t.issue_type ?? null, labels: (labels.get(keyOf(t)) ?? []).map(l => l.name),
      prs, cards: t.is_pr ? linked : [], changed: top > after,
    });
  }
  return { cards, missing };
}

/** A card's line, then one per PR it shows. */
export function cardLines(config: Config, c: CardLine): string[] {
  const ref = (r: Ref) => shortRef(config, r);
  const state = `${c.state}${c.stateReason ? ` (${c.stateReason})` : ''}`;
  const column = c.status ?? (config.project ? 'no column' : null);
  const milestone = c.milestone === 'unknown' ? 'milestone unknown' : c.milestone ? `milestone ${c.milestone.title}` : 'no milestone';
  const fields = [state, column, c.assignees.join(', ') || 'unassigned', milestone, c.issueType ? `type ${c.issueType}` : null,
    c.labels.length ? `labels ${c.labels.join(', ')}` : null].filter((f): f is string => !!f);
  const lines = [`${ref(c).padEnd(12)} ${fields.join(' · ')} · ${c.title}`];
  for (const p of c.prs) {
    const detail = p.detailAt
      ? [p.decision ?? 'no decision', `head ${p.headRef ?? '?'}@${(p.headSha ?? '').slice(0, 7)}`,
        `${p.threadsUnresolved} unresolved thread${p.threadsUnresolved === 1 ? '' : 's'}`, ...prHealth(p)]
      : ['no detail yet'];
    const closes = c.isPr && c.cards.length ? [`for ${c.cards.map(ref).join(', ')}`] : [];
    lines.push(`${' '.repeat(13)}PR ${ref(p)} ${[`${p.state}${p.draft ? ' draft' : ''}`, ...detail, ...closes].join(' · ')}`);
  }
  return lines;
}

export interface CardsOptions {
  refs: string[]; json: boolean; since?: string; wait?: string; noSync: boolean;
  /** Where `-` reads refs from. */
  readStdin?: () => string;
}

/**
 * `gh-docket cards REF...`: many cards as one read. With `--since TOKEN`, only the cards where a row moved; with
 * `--wait SEC` as well, the store is read again every POLL_MS until one moves or the time is up. It never syncs while
 * waiting: the scheduled sync stores the change, and this only reads.
 */
export async function cards(config: Config, run: Run, options: CardsOptions, clock: Clock = realClock): Promise<number> {
  const texts = options.refs.length === 1 && options.refs[0] === '-'
    ? (options.readStdin ?? (() => readFileSync(0, 'utf8')))().split(/[\s,]+/).filter(Boolean)
    : options.refs;
  if (!texts.length) { run.write('Expected one or more cards, or - to read them from stdin'); return 1; }
  const refs: Ref[] = [];
  for (const text of texts) {
    try { const { repo, number } = parseTarget(config, text); refs.push({ repo, number }); }
    catch (e) { run.write(`gh-docket cards: ${text}: ${(e as Error).message}`); return 1; }
  }
  const waitMs = options.wait === undefined ? null : Number(options.wait) * 1000;
  if (waitMs !== null && !options.since) { run.write('--wait needs --since TOKEN: it waits for a change after that read'); return 1; }
  if (waitMs !== null && !(waitMs >= 0)) { run.write('--wait takes a number of seconds'); return 1; }
  const query = `cards:${[...new Set(refs.map(keyOf))].sort().join(',')}`;
  const sync = waitMs === null ? await ensureFresh(config, run, options.noSync) : null;

  /** One read of the store; null when waiting and nothing moved yet. */
  const answer = (final: boolean) => {
    const m = Mirror.reader(config.store);
    try {
      return m.snapshot(() => {
        const sequence = m.sequence();
        const after = options.since ? decodeToken(config, options.since, m.generation, query, sequence) : -1;
        const data = cardsData(m, refs, after);
        const shown = after >= 0 ? data.cards.filter(c => c.changed) : data.cards;
        if (waitMs !== null && !final && !shown.length) return null;
        const ageMs = feedAgeMs(m, config);
        const problems = cardProblems(m, config, {
          milestoneUnknown: shown.filter(c => c.milestone === 'unknown').map(c => c.repo),
          openPrRepos: shown.flatMap(c => c.prs).filter(p => p.state === 'open').map(p => p.repo),
          withoutDetail: shown.flatMap(c => c.prs).filter(p => !p.detailAt).map(p => shortRef(config, p)),
        });
        return { shown, data, after, ageMs, problems, token: encodeToken(config, m.generation, query, sequence) };
      });
    } finally { m.close(); }
  };

  let result: ReturnType<typeof answer>;
  try {
    if (waitMs === null) result = answer(true);
    else {
      const deadline = clock.now() + waitMs;
      for (;;) {
        const left = deadline - clock.now();
        result = answer(left <= 0);
        if (result) break;
        await clock.sleep(Math.min(POLL_MS, left));
      }
    }
  } catch (e) {
    run.problems.push((e as Error).message);
    run.write(`gh-docket cards: ${(e as Error).message}`);
    return 1;
  }
  const { shown, data, after, ageMs, problems, token } = result!;
  run.dataAgeMs = ageMs;
  const stale = ageMs === null || ageMs > config.freshnessMs;
  const code = stale || problems.length || data.missing.length ? 2 : 0;
  const missing = data.missing.map(keyOf);
  run.problems.push(...problems, ...(stale ? ['feeds past the freshness window'] : []), ...missing.map(r => `${r} isn't in the mirror`));
  if (options.json) {
    run.write(JSON.stringify({ cards: shown, missing, problems, token, dataAgeMs: ageMs, stale, delta: after >= 0, sync: sync as SyncReport | null }));
    return code;
  }
  if (after >= 0) run.write(`${shown.length} of ${data.cards.length} cards changed since the token`);
  for (const c of shown) for (const line of cardLines(config, c)) run.write(line);
  if (missing.length) run.write(`not in the mirror: ${data.missing.map(r => shortRef(config, r)).join(', ')} (card --refresh reads one from GitHub)`);
  for (const p of problems) run.write(`INCOMPLETE ${p}`);
  const syncNote = sync && !sync.ok ? ` · sync ${sync.stoppedBy}` : '';
  run.write(`data ${age(ageMs)} old${stale ? ' (STALE)' : ''}${syncNote}`);
  const listed = [...new Set(refs.map(r => cardRef(r.repo, r.number, config)))].join(' ');
  const wait = options.wait === undefined ? '' : ` --wait ${options.wait}`;
  run.write(`changes after this read: ${invokedName()} cards ${listed} --since ${token}${wait}`);
  return code;
}
