import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import type { SyncReport } from '../mirror/sync.js';
import { loadPacks } from '../owed/load.js';
import { computeOwed, computeTeam, stableId } from '../owed/engine.js';
import type { Owed } from '../owed/engine.js';
import type { Item } from '../owed/types.js';
import { localJoin, localFor } from '../owed/join.js';
import type { JoinResult } from '../owed/join.js';
import { ensureFresh, recheckListed } from './fresh.js';
import { age } from './common.js';
import { invokedName } from './help.js';
import type { Run } from './common.js';

const short = (repo: string, number: number, defaultRepo: string | null) =>
  `${repo === defaultRepo ? '' : repo.split('/')[1]}#${number}`;

/** A card as `cards` takes it in any shell: a bare number in the default repo, since a word starting with # is a comment in sh. */
const cardRef = (repo: string, number: number, config: Config) => {
  if (repo === config.defaultRepo?.toLowerCase()) return String(number);
  const [owner, name] = repo.split('/');
  return `${owner === config.org.toLowerCase() ? name : repo}#${number}`;
};

const syncNote = (sync: SyncReport | null) => sync && !sync.ok ? ` · sync ${sync.stoppedBy}: ${sync.error ?? ''}` : '';

function line(i: Item, config: Config, now: number, join: JoinResult): string[] {
  const ref = short(i.repo, i.number, config.defaultRepo);
  const related = (i.related ?? []).map(r => short(r.repo, r.number, config.defaultRepo)).join(',');
  const waited = i.openedAt ? age(now - Date.parse(i.openedAt)) : '?';
  const local = localFor(join, i)?.summary;
  const lines = [
    `  ${ref}${related ? ` (${related})` : ''}  ${waited.padStart(4)}  ${i.why}${local ? `  · ${local}` : ''}`,
    `        ${i.title.slice(0, 80)}  ${i.url}`,
  ];
  if (i.checkedAt === null) lines.push('        STALE: the GitHub answer this rests on was never fetched');
  else if (i.checkedAt !== undefined) {
    const answerAge = now - Date.parse(i.checkedAt);
    const checked = `checked ${i.checkedAt.slice(11, 16)}Z`;
    if (answerAge > config.freshnessMs) lines.push(`        STALE: the GitHub answer this rests on is ${age(answerAge)} old (${checked})`);
  }
  return lines;
}

const staleEvidence = (r: Owed, config: Config) =>
  r.evidence.some(e => !e.checkedAt || Date.now() - Date.parse(e.checkedAt) > config.freshnessMs);

/**
 * `owed --team`: for each person on the pack's roster, what they owe, counted by next action, and how long the
 * oldest item has waited. One snapshot, reaction checks for everyone, exit 2 if anyone's answer is incomplete.
 */
async function team(config: Config, run: Run, options: { json: boolean; noSync: boolean }): Promise<number> {
  const loaded = await loadPacks(config);
  const people = loaded.team ?? [];
  if (!people.length) {
    const why = loaded.errors.length ? ` (${loaded.errors.join('; ')})` : '';
    run.write(`No roster: a pack supplies one with team(settings)${why}`);
    return 1;
  }
  let sync = await ensureFresh(config, run, options.noSync, people, config.teamSyncMs);
  const compute = () => {
    const m = Mirror.reader(config.store);
    try { return computeTeam(m, config, loaded, people); } finally { m.close(); }
  };
  let results = compute();
  if (!options.noSync && (!sync || sync.skipped) && results.some(r => staleEvidence(r, config))) {
    sync = await recheckListed(config, run, people, config.teamSyncMs);
    results = compute();
  }
  const now = Date.now();
  const rows = results.map(r => {
    const groups: Record<string, number> = {};
    for (const i of r.owed) groups[i.next] = (groups[i.next] ?? 0) + 1;
    const oldestAt = r.owed.map(i => i.openedAt).filter((t): t is string => !!t).sort()[0] ?? null;
    return {
      who: r.who, us: r.us, owed: r.owed.length, unknown: r.unknown.length, backlog: r.backlog.length, groups, oldestAt,
      oldestAgeMs: oldestAt ? now - Date.parse(oldestAt) : null, complete: r.coverage.ok && !r.errors.length,
      problems: [...r.coverage.problems, ...r.errors], dataAgeMs: r.coverage.dataAgeMs,
    };
  }).sort((a, b) => (b.oldestAgeMs ?? -1) - (a.oldestAgeMs ?? -1));
  run.dataAgeMs = Math.max(0, ...rows.map(r => r.dataAgeMs ?? 0));
  const incomplete = rows.some(r => !r.complete);
  if (options.json) {
    run.write(JSON.stringify({ asOf: new Date(now).toISOString(), sync, team: rows }));
    return incomplete ? 2 : 0;
  }
  // Feed problems are shared; a person's own line names only what is theirs.
  const shared = rows.length ? rows[0].problems.filter(p => rows.every(r => r.problems.includes(p))) : [];
  run.write(`team of ${rows.length} · data ${age(run.dataAgeMs)} old${syncNote(sync)}`);
  for (const p of shared) run.write(`  INCOMPLETE ${p}`);
  const width = Math.max(...rows.map(r => r.who.length));
  for (const r of rows) {
    const by = Object.entries(r.groups).sort((a, b) => b[1] - a[1]).map(([next, n]) => `${next} ${n}`).join(', ');
    const own = r.problems.filter(p => !shared.includes(p));
    const oldest = r.owed ? ` · oldest ${age(r.oldestAgeMs)} · ${by}` : '';
    const cantTell = r.unknown ? ` · ${r.unknown} can't tell` : '';
    const problems = own.length ? `  INCOMPLETE ${own.join('; ')}` : '';
    run.write(`  ${r.who.padEnd(width)}  ${String(r.owed).padStart(3)} owed${oldest}${cantTell}${problems}`);
  }
  return incomplete ? 2 : 0;
}

export async function owed(
  config: Config, run: Run, options: { who?: string; json: boolean; noSync: boolean; all: boolean; team?: boolean },
): Promise<number> {
  if (options.team) return team(config, run, options);
  const who = options.who ?? config.owed.who;
  if (!who) { run.write('Expected --who LOGIN (or owed.who in config)'); return 1; }
  let sync = await ensureFresh(config, run, options.noSync, who);
  const loaded = await loadPacks(config);
  const compute = () => {
    const m = Mirror.reader(config.store);
    try { return computeOwed(m, config, loaded, who); } finally { m.close(); }
  };
  let result = compute();
  // The feeds were fresh enough to skip a sync, but an answer that decides the list may not be.
  if (!options.noSync && (!sync || sync.skipped) && staleEvidence(result, config)) {
    sync = await recheckListed(config, run, who);
    result = compute();
  }
  run.dataAgeMs = result.coverage.dataAgeMs;
  const join = localJoin(config.localJoin, [...result.owed, ...result.unknown]);
  const stale = !result.coverage.ok || result.errors.length > 0;
  if (options.json) {
    const withLocal = (i: Item) => ({ id: stableId(i), ...i, local: localFor(join, i) ?? null });
    const withId = (i: Item) => ({ id: stableId(i), ...i });
    run.write(JSON.stringify({
      ...result, sync, localJoin: { error: join.error, ms: join.ms },
      owed: result.owed.map(withLocal), unknown: result.unknown.map(withLocal), backlog: result.backlog.map(withId), settled: result.settled.map(withId),
    }));
    return stale ? 2 : 0;
  }
  const now = Date.now();
  const others = result.us.filter(u => u !== who.toLowerCase());
  const alsoUs = others.length ? ` (+ ${others.join(', ')})` : '';
  run.write(`${who}${alsoUs} owes ${result.owed.length} · data ${age(result.coverage.dataAgeMs)} old${syncNote(sync)}`);
  if (!result.coverage.ok) for (const p of result.coverage.problems) run.write(`  INCOMPLETE ${p}`);
  for (const e of result.errors) run.write(`  ERROR ${e}`);
  if (join.error) run.write(`  (${join.error})`);
  const groups = new Map<string, Item[]>();
  for (const i of result.owed) (groups.get(i.next) ?? groups.set(i.next, []).get(i.next)!).push(i);
  for (const [next, items] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    run.write('');
    run.write(`${next} (${items.length})`);
    for (const i of items) for (const l of line(i, config, now, join)) run.write(l);
  }
  if (result.unknown.length) {
    run.write('');
    run.write(`can't tell (${result.unknown.length})`);
    for (const i of result.unknown) for (const l of line(i, config, now, join)) run.write(l);
  }
  if (result.backlog.length) {
    run.write('');
    const shown = options.all ? result.backlog : result.backlog.slice(0, 8);
    const rest = shown.length < result.backlog.length ? `; newest ${shown.length}, --all for the rest` : '';
    run.write(`backlog, not owed (${result.backlog.length}${rest})`);
    for (const i of shown) run.write(`  ${short(i.repo, i.number, config.defaultRepo)}  ${i.why}  ${i.title.slice(0, 70)}`);
  }
  if (!result.owed.length && result.coverage.ok) { run.write(''); run.write('Nothing owed.'); }
  const listed = [...result.owed, ...result.unknown];
  if (listed.length) {
    // The next reads, filled in: a caller working down the list copies these rather than fetching each link from GitHub.
    const refs = [...new Set(listed.map(i => cardRef(i.repo, i.number, config)))];
    const name = invokedName();
    run.write('');
    run.write('read them from the mirror');
    run.write(`  a comment     ${name} comment <url>`);
    run.write(`  a whole card  ${name} card <number>`);
    run.write(`  every card    ${name} cards ${refs.join(' ')}`);
  }
  return stale ? 2 : 0;
}
