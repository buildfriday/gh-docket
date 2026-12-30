import type { Config } from '../config.js';
import type { Mirror } from './store.js';
import type { GitHub } from './github.js';
import { runProbes } from './probes.js';
import type { Probe } from './probes.js';
import type { Loaded } from '../owed/load.js';
import { computeTeam, queryFor } from '../owed/engine.js';

export interface ProbePhaseResult { probes: number; needed: number; deferred: number; listed: number; listedLeft: number }
export interface Recheck { listed: number; listedLeft: number; probes: number; spent: number; declared?: Map<string, Probe> }

export const listOf = (who: string | string[] | null | undefined) => (Array.isArray(who) ? who : [who]).filter((w): w is string => !!w);

const peopleFor = (config: Config, who: string[]) => [...new Set([config.owed.who, ...who].filter((w): w is string => !!w).map(w => w.toLowerCase()))];
const lastList = (who: string[]) => `decisive:${who.map(w => w.toLowerCase()).sort().join(',')}`;

/** Every probe the kinds declare for these people, by key. */
function declaredFor(m: Mirror, config: Config, loaded: Loaded, people: string[], log: (line: string) => void,
  now = Date.now(), memo?: Map<string, unknown>): Map<string, Probe> {
  const byKey = new Map<string, Probe>();
  for (const who of people) {
    const q = queryFor(m, config, loaded, who, now, memo);
    for (const k of loaded.kinds) if (k.probes) {
      try { for (const p of k.probes(q)) byKey.set(p.key, p); } catch (e) { log(`probes ${k.id}: ${(e as Error).message}`); }
    }
  }
  return byKey;
}

/**
 * Recheck every probe answer that decides these people's lists, whatever its age: those behind listed items and
 * those that keep a candidate off it. Conditional GETs, so an unchanged answer is a free 304. An answer fetched
 * in the last minute is left alone, so a second call in the same pass (or a reader queued behind this one)
 * asks only what has become decisive since.
 */
export async function recheckDecisive(m: Mirror, gh: GitHub, config: Config, loaded: Loaded, who: string | string[], deadline: number,
  log: (line: string) => void = () => {}): Promise<Recheck> {
  const listedFor = listOf(who);
  const people = peopleFor(config, listedFor);
  // Nothing is written between the two, so they share the reads.
  const now = Date.now(), memo = new Map<string, unknown>();
  const byKey = declaredFor(m, config, loaded, people, log, now, memo);
  const keys = new Set(computeTeam(m, config, loaded, listedFor, now, memo).flatMap(r => r.evidence.map(e => e.key)));
  const listed: Probe[] = [];
  for (const key of keys) {
    // The declared probe as the kind wrote it: its `ok` says which statuses are answers (a 404 can be one).
    const p = byKey.get(key) ?? m.get<{ key: string; path: string }>('SELECT key, path FROM probe WHERE key=?', key);
    if (p) listed.push(p);
  }
  m.setMeta(lastList(listedFor), JSON.stringify(listed));
  // Without a new answer the declared probes are still what they were, and the caller needn't work them out again.
  const r = await recheck(m, gh, config, listed, deadline);
  return r.spent ? r : { ...r, declared: byKey };
}

async function recheck(m: Mirror, gh: GitHub, config: Config, listed: Probe[], deadline: number): Promise<Recheck> {
  const r = await runProbes(m, gh, listed, config.org, deadline, Math.max(config.maxProbes, listed.length), 60_000, Infinity, 10);
  return { listed: listed.length, listedLeft: r.skipped, probes: r.fetched + r.unchanged + r.settled, spent: r.fetched + r.errors };
}

/**
 * Recheck the answers that decided these people's lists last time, without working the lists out again. That takes
 * seconds of processor time, many more on a busy machine, and holds up every request beside it. For a pass whose
 * probe phase will work them out anyway once the feeds are in, and ask whatever this missed.
 */
export async function recheckLast(m: Mirror, gh: GitHub, config: Config, loaded: Loaded, who: string[], deadline: number,
  log: (line: string) => void = () => {}): Promise<Recheck> {
  const last = JSON.parse(m.meta(lastList(who)) ?? 'null') as Probe[] | null;
  return last ? recheck(m, gh, config, last, deadline) : recheckDecisive(m, gh, config, loaded, who, deadline, log);
}

/**
 * The probe part of a sync pass.
 *
 * With `listedFor`, it first rechecks every probe answer that decides that person's list, whatever its age:
 * those behind listed items and those that keep a candidate off it. They are conditional GETs, so an
 * unchanged one is a 304, which costs no quota. An answer fetched in the last minute is left alone, so readers
 * queued behind each other don't ask the same questions twice. Then it runs the declared probes in two rounds
 * (one answer can name the next question): new questions first, then at most 40 re-checks older than
 * 10 minutes, oldest first.
 *
 * `warmFor` is a scheduled pass keeping a person's list ready: their decisive answers are rechecked the same way,
 * and the re-checks stay on, because no reader is waiting on this pass.
 */
export async function probePhase(m: Mirror, gh: GitHub, config: Config, loaded: Loaded,
  options: { deadline: number; listedFor?: string | string[] | null; warmFor?: string | null; log?: (line: string) => void },
): Promise<ProbePhaseResult> {
  const log = options.log ?? (() => {});
  const out: ProbePhaseResult = { probes: 0, needed: 0, deferred: 0, listed: 0, listedLeft: 0 };
  if (!loaded.kinds.some(k => k.probes)) return out;
  // Probes answer questions for the configured person and for whoever this sync runs for.
  const listedFor = listOf(options.listedFor);
  const recheckFor = [...new Set([...listedFor, ...listOf(options.warmFor)])];
  const people = peopleFor(config, recheckFor);
  let known: Map<string, Probe> | undefined;
  let budget = config.maxProbes;

  if (recheckFor.length) {
    const r = await recheckDecisive(m, gh, config, loaded, recheckFor, options.deadline, log);
    out.listed = r.listed;
    out.listedLeft = r.listedLeft;
    out.probes += r.probes;
    budget = Math.max(0, budget - r.spent);
    known = r.declared;
  }

  for (let round = 0; round < 2 && budget > 0 && Date.now() < options.deadline; round++) {
    const byKey = (round === 0 && known) || declaredFor(m, config, loaded, people, log);
    const probes = [...byKey.values()].filter(p => {
      if (round === 0) return true;
      const row = m.get<{ fetched_at: string | null; path: string }>('SELECT fetched_at, path FROM probe WHERE key=?', p.key);
      return !row || row.path !== p.path;
    });
    if (round === 0) out.needed = probes.length;
    if (!probes.length) break;
    // A read has just rechecked every answer its list rests on; re-checking the rest is upkeep that only slows
    // it (an answer that becomes decisive is rechecked by the next read). Its rounds ask new questions only.
    const r = await runProbes(m, gh, probes, config.org, options.deadline, budget, undefined, listedFor.length ? 0 : undefined);
    out.probes += r.fetched + r.unchanged + r.settled;
    budget -= r.fetched + r.unchanged + r.errors;
    out.deferred = r.unanswered;
    // Only a new answer can name another question, and only an error is worth asking again.
    if (!r.fetched && !r.errors) break;
  }
  return out;
}
