import type { Mirror } from '../mirror/store.js';
import type { Config } from '../config.js';
import type { Loaded } from './load.js';
import { usFor } from './load.js';
import { makeQuery } from './query.js';
import type { Item, Kind, Ref } from './types.js';
import { seedKeys } from '../mirror/feeds.js';
import { excludedRepos } from '../mirror/ingest.js';

export interface SourceHealth {
  key: string; ageMs: number | null; error: string | null; state: 'current' | 'stale' | 'seeding' | 'failed' | 'missing';
}
export interface Coverage { ok: boolean; dataAgeMs: number | null; problems: string[]; sources: SourceHealth[] }
export interface Owed {
  who: string; us: string[]; asOf: string; coverage: Coverage;
  owed: Item[]; unknown: Item[]; backlog: Item[];
  /** Feedback a kind says needs nothing, with why: not listed, but shown in --json so an absence can be explained. */
  settled: Item[];
  errors: string[];
  /** Every probe answer that decided a candidate, listed or not, with when it was fetched (null: never answered). */
  evidence: Array<{ key: string; checkedAt: string | null }>;
}

type RepoRow = { name: string; readable: number; error: string | null };
type SourceRow = {
  caught_up_at: string | null; last_success: string | null; last_error: string | null; cursor: string | null; target: string | null; done: number;
};

/**
 * Which mirror sources a set of kinds depends on, per repo, and whether each is current. Every discovered,
 * non-excluded repo counts: the kinds read its retained rows whether or not it is readable today, so an
 * unreadable repo fails coverage. Its one-time seeds (open threads, pack seeds) must have finished.
 */
export function coverage(
  m: Mirror, loaded: Pick<Loaded, 'kinds' | 'seeds'>, config: Pick<Config, 'freshnessMs' | 'org' | 'exclude'>, now = Date.now(),
): Coverage {
  const { kinds } = loaded, { freshnessMs } = config;
  const needs = new Set(kinds.flatMap(k => k.needs ?? ['issues', 'comments', 'review_comments']));
  const exclude = excludedRepos(config);
  const known = m.all<RepoRow>('SELECT name, readable, error FROM repo WHERE seen_at IS NOT NULL').filter(r => !exclude.has(r.name));
  const repos = known.filter(r => r.readable).map(r => r.name);
  const withPrs = new Set(m.all<{ repo: string }>("SELECT DISTINCT repo FROM thread WHERE is_pr=1 AND state='open'").map(r => r.repo));
  const keys: string[] = [];
  for (const r of repos) keys.push(...seedKeys(config.org, loaded.seeds, r));
  for (const need of needs) {
    // Probe answers are judged per listed item (answerCoverage), not by when some probe last ran.
    if (need === 'probes') continue;
    if (need === 'board') keys.push(need);
    else if (need === 'assignments') {
      // The feed per repo, and the timeline reads that cover history from before it.
      for (const r of repos) keys.push(`${need}:${r}`);
      keys.push('assignment-history');
    }
    else if (need === 'detail') {
      keys.push('threads');
      for (const r of repos) { if (withPrs.has(r)) keys.push(`scan:${r}`, `detail:${r}`); }
    } else for (const r of repos) keys.push(`${need}:${r}`);
  }
  const sources: SourceHealth[] = keys.map(key => {
    const s = m.get<SourceRow>('SELECT caught_up_at, last_success, last_error, cursor, target, done FROM source WHERE key=?', key);
    if (!s) return { key, ageMs: null, error: null, state: 'missing' };
    // Removals reach the board only through a full pull, due hourly: one more than 3 hours old leaves removed cards looking current.
    if (key === 'board' && !s.last_error && s.cursor && now - Date.parse(s.cursor) > 3 * 60 * 60_000) {
      return { key, ageMs: now - Date.parse(s.cursor), error: 'last full pull over 3h ago', state: 'stale' };
    }
    // A one-time seed counts once it has finished, however long ago. So does the assignment history while no card is left.
    if (key.startsWith('open:') || key.startsWith('seed:') || key === 'assignment-history') {
      if (s.done) return { key, ageMs: null, error: null, state: 'current' };
      const n = Number(s.target);
      const left = key === 'assignment-history' && n ? `${n} card${n === 1 ? '' : 's'} left` : 'not finished';
      return { key, ageMs: null, error: s.last_error ?? left, state: s.last_error ? 'failed' : 'seeding' };
    }
    const ageMs = s.caught_up_at ? now - Date.parse(s.caught_up_at) : null;
    if (s.last_error) return { key, ageMs, error: s.last_error, state: 'failed' };
    if (ageMs === null) return { key, ageMs, error: s.cursor ? `seeding, at ${s.cursor.slice(0, 10)}` : null, state: 'seeding' };
    return { key, ageMs, error: null, state: ageMs > freshnessMs ? 'stale' : 'current' };
  });
  for (const r of known) {
    if (!r.readable) sources.push({ key: `repo:${r.name}`, ageMs: null, error: r.error ?? 'unreadable', state: 'failed' });
  }
  if (!repos.length) sources.push({ key: 'repos', ageMs: null, error: 'no repos mirrored yet', state: 'missing' });
  const bad = sources.filter(s => s.state !== 'current');
  const problems: string[] = [];
  const group = new Map<string, SourceHealth[]>();
  for (const s of bad) { const label = `${s.state}`; (group.get(label) ?? group.set(label, []).get(label)!).push(s); }
  const describe = (s: SourceHealth) => {
    if (s.error) return `${s.key} (${s.error})`;
    return s.ageMs !== null ? `${s.key} (${Math.round(s.ageMs / 60000)}m old)` : s.key;
  };
  for (const [state, list] of group) {
    const more = list.length > 4 ? ` and ${list.length - 4} more` : '';
    problems.push(`${state}: ${list.slice(0, 4).map(describe).join(', ')}${more}`);
  }
  const ages = sources.map(s => s.ageMs).filter((a): a is number => a !== null);
  return { ok: bad.length === 0, dataAgeMs: ages.length ? Math.max(...ages) : null, problems, sources };
}

/**
 * Fold probe answers into coverage: the age `owed` prints is the oldest answer that decided anything, and an
 * answer older than the freshness window, or never fetched, makes it incomplete. Answers behind a listed item
 * are named by item; the rest are answers that kept a candidate off the list (our reaction, a merged commit).
 */
export function answerCoverage(
  c: Coverage, listed: Item[], evidence: Owed['evidence'], freshnessMs: number, now = Date.now(),
): Coverage {
  const resting = listed.filter(i => i.checkedAt !== undefined);
  const ages = resting.map(i => i.checkedAt ? now - Date.parse(i.checkedAt) : null);
  const stale = resting.map((i, n) => ({ i, age: ages[n] })).filter(({ age }) => age === null || age > freshnessMs);
  const behindListed = new Set(resting.flatMap(i => i.probes ?? []));
  const hidden = evidence.filter(e => !behindListed.has(e.key))
    .map(e => ({ key: e.key, age: e.checkedAt ? now - Date.parse(e.checkedAt) : null }));
  const staleHidden = hidden.filter(({ age }) => age === null || age > freshnessMs);
  const known = [...ages, ...hidden.map(h => h.age)].filter((a): a is number => a !== null);
  const dataAgeMs = c.dataAgeMs === null && !known.length ? null : Math.max(c.dataAgeMs ?? 0, ...known);
  if (!stale.length && !staleHidden.length) return { ...c, dataAgeMs };
  const problems = [...c.problems];
  const ageText = (age: number | null) => age === null ? 'never fetched' : `${Math.round(age / 60000)}m old`;
  const shown = stale.slice(0, 4).map(({ i, age }) => `${i.repo}#${i.number} (${ageText(age)})`);
  if (stale.length) problems.push(`stale answers: ${shown.join(', ')}${stale.length > 4 ? ` and ${stale.length - 4} more` : ''}`);
  if (staleHidden.length) {
    const oldest = Math.max(...staleHidden.map(h => h.age ?? Infinity));
    const n = staleHidden.length;
    const howOld = Number.isFinite(oldest) ? `up to ${Math.round(oldest / 60000)}m old` : 'never fetched';
    const examples = `${staleHidden.slice(0, 2).map(h => h.key).join(', ')}${n > 2 ? ', …' : ''}`;
    const answers = `${n} answer${n > 1 ? 's' : ''} keeping items off the list ${n > 1 ? 'are' : 'is'}`;
    problems.push(`stale evidence: ${answers} ${howOld} (${examples})`);
  }
  return { ...c, ok: false, dataAgeMs, problems };
}

/** When the oldest answer among these probe keys was fetched; null when one has no answer yet. */
export function checkedAt(m: Mirror, keys: string[]): string | null {
  let oldest: string | null = null;
  for (const key of new Set(keys)) {
    // status is set only by a GitHub answer; a row holding just an error was never answered.
    const row = m.get<{ status: number | null; fetched_at: string | null }>('SELECT status, fetched_at FROM probe WHERE key=?', key);
    if (!row || row.status === null || !row.fetched_at) return null;
    if (!oldest || row.fetched_at < oldest) oldest = row.fetched_at;
  }
  return oldest;
}

/** The Query kinds see for one person: the pack's settings plus the core's owed knobs. */
export function queryFor(m: Mirror, config: Config, loaded: Loaded, who: string, now = Date.now(), memo?: Map<string, unknown>) {
  const { mentionDays, reviewDays, fyiPatterns, notReplyPatterns, branchNames } = config.owed;
  return makeQuery(m, {
    who, us: usFor(who, loaded.agents), bots: loaded.bots, now, memo, defaultRepo: config.defaultRepo?.toLowerCase() ?? null,
    settings: { ...config.owed.settings, mentionDays, reviewDays, fyiPatterns, notReplyPatterns, branchNames },
  });
}

/**
 * Run every kind over the mirror for one person. Nothing is stored: owed is computed each time, inside one read
 * snapshot, so the kinds and the coverage that vouches for them see the same commit.
 */
export function computeOwed(m: Mirror, config: Config, loaded: Loaded, who: string, now = Date.now()): Owed {
  return m.snapshot(() => computeIn(m, config, loaded, who, now));
}

/** Owed for several people from one snapshot, sharing the reads that don't depend on who is asking. */
export function computeTeam(m: Mirror, config: Config, loaded: Loaded, people: string[], now = Date.now()): Owed[] {
  return m.snapshot(() => {
    const memo = new Map<string, unknown>();
    return people.map(who => computeIn(m, config, loaded, who, now, memo));
  });
}

function computeIn(m: Mirror, config: Config, loaded: Loaded, who: string, now: number, memo?: Map<string, unknown>): Owed {
  const us = usFor(who, loaded.agents);
  const q = queryFor(m, config, loaded, who, now, memo);
  const errors = [...loaded.errors];
  const all: Item[] = [];
  // Every probe answer a kind reads decided some candidate's fate, listed or not.
  const decisive = new Set<string>();
  for (const kind of loaded.kinds) {
    // This kind's reads also stand in for an item that doesn't say which answers it rests on.
    const reads = new Set<string>();
    const kq = {
      ...q,
      probe: (key: string, options?: { history?: boolean }) => {
        if (!options?.history) { reads.add(key); decisive.add(key); }
        return q.probe(key, options);
      },
    };
    try {
      for (const d of kind.run(kq)) {
        const probes = d.probes ?? (reads.size ? [...reads] : undefined);
        all.push({
          kind: kind.id, next: kind.next, section: kind.section ?? 'owed', priority: kind.priority ?? 0, ...d,
          ...(probes?.length ? { probes, checkedAt: checkedAt(m, probes) } : {}),
        });
      }
    } catch (e) { errors.push(`${kind.id}: ${(e as Error).message}`); }
  }
  // One item per piece of feedback: within a family the highest priority kind wins, except that a live item
  // (owed, can't tell or settled) always beats a backlog one, so an old round past the window can't hide a fresh ask.
  const live = (i: Item) => i.section !== 'backlog';
  const beats = (a: Item, b: Item) => live(a) !== live(b) ? live(a) : (a.priority ?? 0) > (b.priority ?? 0);
  const best = new Map<string, Item>();
  const loose: Item[] = [];
  for (const item of all) {
    if (!item.family) { loose.push(item); continue; }
    const prev = best.get(item.family);
    if (!prev || beats(item, prev)) best.set(item.family, item);
  }
  const kept = [...best.values(), ...loose];
  // A claim hides a lower-priority item in another family; only a live item can hide a live one.
  const claimedAny = new Map<string, number>(), claimedLive = new Map<string, number>();
  for (const item of kept) for (const f of item.claims ?? []) {
    if (f === item.family) continue;
    claimedAny.set(f, Math.max(claimedAny.get(f) ?? -Infinity, item.priority ?? 0));
    if (live(item)) claimedLive.set(f, Math.max(claimedLive.get(f) ?? -Infinity, item.priority ?? 0));
  }
  const claimed = kept.filter(i => {
    const claim = i.family ? (live(i) ? claimedLive : claimedAny).get(i.family) : undefined;
    return claim === undefined || claim < (i.priority ?? 0);
  });
  // A yielding kind (`assigned`) lists a card only when nothing else does. Its items say which PRs a card links to in
  // `related`, and other kinds name the card in theirs, so this needs no reads of its own. It lives here, not in the
  // kind, because a kind sees only its own items.
  const yielding = new Set(loaded.kinds.filter(k => k.yields).map(k => k.id));
  const ref = (r: Ref) => `${r.repo}#${r.number}`;
  const bySelf = new Map<string, Item[]>(), byRelated = new Map<string, Item[]>();
  const index = (map: Map<string, Item[]>, key: string, i: Item) => (map.get(key) ?? map.set(key, []).get(key)!).push(i);
  for (const i of claimed) {
    if (yielding.has(i.kind) || i.section === 'settled') continue;
    index(bySelf, ref(i), i);
    for (const r of i.related ?? []) index(byRelated, ref(r), i);
  }
  const items = claimed.filter(a => {
    if (!yielding.has(a.kind)) return true;
    const listing = [...bySelf.get(ref(a)) ?? [], ...byRelated.get(ref(a)) ?? [], ...(a.related ?? []).flatMap(r => bySelf.get(ref(r)) ?? [])];
    return !listing.some(b => live(b) || !live(a));
  }).sort((a, b) => (a.openedAt ?? '').localeCompare(b.openedAt ?? ''));
  const owed = items.filter(i => i.section === 'owed'), unknown = items.filter(i => i.section === 'unknown');
  for (const i of all) for (const k of i.probes ?? []) decisive.add(k);
  const evidence = [...decisive].map(key => ({ key, checkedAt: checkedAt(m, [key]) }));
  const covered = answerCoverage(coverage(m, loaded, config, now), [...owed, ...unknown], evidence, config.freshnessMs, now);
  return {
    who, us: [...us], asOf: new Date(now).toISOString(), coverage: covered,
    // The backlog, newest first: `owed` shows its newest rows, and a card moves up when someone touches it.
    owed, unknown, backlog: items.filter(i => i.section === 'backlog').reverse(), settled: items.filter(i => i.section === 'settled'), errors, evidence,
  };
}

export const stableId = (i: Item) => `${i.kind}:${i.repo}#${i.number}:${i.eventId}`;
