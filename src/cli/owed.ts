import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import type { SyncReport } from '../mirror/sync.js';
import { loadPacks } from '../owed/load.js';
import { computeOwed, computeTeam, queryFor, stableId } from '../owed/engine.js';
import type { Owed } from '../owed/engine.js';
import type { Item } from '../owed/types.js';
import { localJoin, localFor } from '../owed/join.js';
import type { JoinResult } from '../owed/join.js';
import { ensureFresh, recheckListed } from './fresh.js';
import { age } from './common.js';
import { invokedName } from './help.js';
import { cardRef, parseTarget } from './tokens.js';
import { TEXT_MAX } from './card.js';
import { detailLines, itemDetail } from './owed-full.js';
import type { ItemDetail } from './owed-full.js';
import type { Run } from './common.js';

const short = (repo: string, number: number, defaultRepo: string | null) =>
  `${repo === defaultRepo ? '' : repo.split('/')[1]}#${number}`;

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
  run.problems.push(...new Set(rows.flatMap(r => r.problems)));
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
  config: Config, run: Run,
  options: { who?: string; json: boolean; noSync: boolean; all: boolean; team?: boolean; full?: boolean; refs?: string[] },
): Promise<number> {
  // Naming cards asks for them in full.
  const only = (options.refs ?? []).map(r => parseTarget(config, r)), full = !!options.full || only.length > 0;
  if (options.team && full) { run.write('--team is one line per person: it takes no card and no --full'); return 1; }
  if (options.team) return team(config, run, options);
  const who = options.who ?? config.owed.who;
  if (!who) { run.write('Expected --who LOGIN (or owed.who in config)'); return 1; }
  let sync = await ensureFresh(config, run, options.noSync, who);
  const loaded = await loadPacks(config);
  const details = new Map<Item, ItemDetail>();
  const names = (i: Item, t: { repo: string; number: number }) => [i, ...(i.related ?? [])].some(r => r.repo === t.repo && r.number === t.number);
  const asked = (i: Item) => !only.length || only.some(t => names(i, t));
  const compute = () => {
    const m = Mirror.reader(config.store);
    try {
      const r = computeOwed(m, config, loaded, who);
      if (full) {
        const q = queryFor(m, config, loaded, who);
        details.clear();
        for (const i of [...r.owed, ...r.unknown]) if (asked(i)) details.set(i, itemDetail(q, config, i));
      }
      return r;
    } finally { m.close(); }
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
  run.problems.push(...result.coverage.problems, ...result.errors);
  if (options.json) {
    const withLocal = (i: Item) => ({ id: stableId(i), ...i, local: localFor(join, i) ?? null, ...(full ? { full: details.get(i) } : {}) });
    const withId = (i: Item) => ({ id: stableId(i), ...i });
    run.write(JSON.stringify({
      ...result, sync, localJoin: { error: join.error, ms: join.ms },
      owed: result.owed.filter(asked).map(withLocal), unknown: result.unknown.filter(asked).map(withLocal),
      backlog: result.backlog.filter(asked).map(withId), settled: result.settled.filter(asked).map(withId),
    }));
    return stale ? 2 : 0;
  }
  const now = Date.now();
  const others = result.us.filter(u => u !== who.toLowerCase());
  const alsoUs = others.length ? ` (+ ${others.join(', ')})` : '';
  const listed = [...result.owed, ...result.unknown].filter(asked);
  const showing = only.length ? ` · ${listed.length} of them here` : '';
  const top = [`${who}${alsoUs} owes ${result.owed.length}${showing} · data ${age(result.coverage.dataAgeMs)} old${syncNote(sync)}`];
  if (!result.coverage.ok) for (const p of result.coverage.problems) top.push(`  INCOMPLETE ${p}`);
  for (const e of result.errors) top.push(`  ERROR ${e}`);
  if (join.error) top.push(`  (${join.error})`);
  // Every message whole if they all fit what an agent is shown; otherwise the longest give way first.
  let messageMax = Infinity;
  const lines = (i: Item) => [...line(i, config, now, join), ...(full ? detailLines(config, i, details.get(i)!, now, messageMax) : [])];
  const render = () => {
    const out = [...top];
    const groups = new Map<string, Item[]>();
    for (const i of result.owed.filter(asked)) (groups.get(i.next) ?? groups.set(i.next, []).get(i.next)!).push(i);
    for (const [next, items] of [...groups].sort((a, b) => b[1].length - a[1].length)) out.push('', `${next} (${items.length})`, ...items.flatMap(lines));
    const unknown = result.unknown.filter(asked);
    if (unknown.length) out.push('', `can't tell (${unknown.length})`, ...unknown.flatMap(lines));
    const backlog = result.backlog.filter(asked);
    if (backlog.length) {
      const shown = options.all || only.length ? backlog : backlog.slice(0, 8);
      const rest = shown.length < backlog.length ? `; newest ${shown.length}, --all for the rest` : '';
      out.push('', `backlog, not owed (${backlog.length}${rest})`);
      for (const i of shown) out.push(`  ${short(i.repo, i.number, config.defaultRepo)}  ${i.why}  ${i.title.slice(0, 70)}`);
    }
    const name = invokedName();
    const absent = only.filter(t => ![...listed, ...backlog].some(i => names(i, t))).map(t => cardRef(t.repo, t.number, config));
    if (absent.length) out.push('', `not on the list: ${absent.join(' ')}  (${name} cards ${absent.join(' ')})`);
    if (!result.owed.length && result.coverage.ok) out.push('', 'Nothing owed.');
    if (listed.length) {
      // The next reads, filled in: a caller working down the list copies these rather than fetching each link from GitHub.
      const refs = [...new Set(listed.map(i => cardRef(i.repo, i.number, config)))];
      out.push('', 'read them from the mirror');
      if (!full) out.push(`  in full       ${name} owed --full, or ${name} owed <number>...: each message whole, what was said since, its PR`);
      out.push(`  a comment     ${name} comment <url>`);
      out.push(`  a whole card  ${name} card <number>`);
      out.push(`  every card    ${name} cards ${refs.join(' ')}`);
    }
    return out;
  };
  let text = render();
  const size = () => text.reduce((n, l) => n + l.length + 1, 0);
  for (const max of [4_000, 2_000, 1_200, 800, 500, 300, 150]) {
    if (!full || size() <= TEXT_MAX) break;
    messageMax = max;
    text = render();
  }
  for (const l of text) run.write(l);
  return stale ? 2 : 0;
}
