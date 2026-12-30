import { readFileSync } from 'node:fs';
import type { Config } from '../config.js';
import type { Run } from './common.js';

interface Entry { at: string; cmd: string; ms: number; bytes: number; dataAgeMs: number | null; apiCalls: number; exit: number; event?: string; why?: string }
const pct = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0;

const passed = (e: Entry) => e.event === 'passed';
/** Sent the caller to gh with no answer. Lines from before `event` was logged: an exit 2 that printed nothing. */
const refused = (e: Entry) => e.event ? e.event === 'refused' : e.exit === 2 && !e.bytes;

/** Totals from the usage log, per command: how often, how fast, how much output, how old the data, what it cost. */
export function stats(config: Config, run: Run, options: { json: boolean; days: number }): number {
  if (!config.usageLog) { run.write('No usageLog configured'); return 1; }
  let text = '';
  try { text = readFileSync(config.usageLog, 'utf8'); } catch { run.write(`No usage yet (${config.usageLog})`); return 0; }
  const since = options.days ? Date.now() - options.days * 86_400_000 : 0;
  const entries: Entry[] = text.split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l) as Entry]; } catch { return []; } })
    .filter(e => Date.parse(e.at) >= since);
  const by = new Map<string, Entry[]>();
  for (const e of entries) (by.get(e.cmd) ?? by.set(e.cmd, []).get(e.cmd)!).push(e);
  const rows = [...by].map(([cmd, list]) => {
    const ms = list.map(e => e.ms).sort((a, b) => a - b);
    const ages = list.map(e => e.dataAgeMs).filter((a): a is number => a !== null).sort((a, b) => a - b);
    return {
      cmd, runs: list.length, p50ms: pct(ms, 0.5), p95ms: pct(ms, 0.95), bytes: list.reduce((s, e) => s + e.bytes, 0),
      medianDataAgeMs: ages.length ? pct(ages, 0.5) : null, apiCalls: list.reduce((s, e) => s + e.apiCalls, 0),
      failures: list.filter(e => e.exit !== 0 && e.exit !== 2 && !refused(e) && !passed(e)).length,
      stale: list.filter(e => e.exit === 2 && !refused(e) && !passed(e)).length, passed: list.filter(passed).length, refused: list.filter(refused).length,
    };
  }).sort((a, b) => b.runs - a.runs);
  // Numbers and ages vary per call; without them, one cause reads as one reason.
  const whys = new Map<string, number>();
  for (const e of entries) if ((e.exit === 2 || refused(e) || passed(e)) && e.why) {
    const why = `${e.cmd}: ${e.why.replace(/\d+/g, 'N')}`;
    whys.set(why, (whys.get(why) ?? 0) + 1);
  }
  const reasons = [...whys].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([why, runs]) => ({ why, runs }));
  if (options.json) {
    run.write(JSON.stringify({ since: since ? new Date(since).toISOString() : null, entries: entries.length, commands: rows, staleReasons: reasons }));
    return 0;
  }
  run.write(`${entries.length} invocations${entries[0] ? ` since ${entries[0].at.slice(0, 16).replace('T', ' ')}` : ''}`);
  const widths = [7, 9, 9, 9, 10, 7, 7, 7, 9, 6];
  /** The command name left-aligned, then each figure right-aligned in its column. */
  const line = (cmd: string, cells: Array<string | number>) => cmd.padEnd(10) + cells.map((c, i) => String(c).padStart(widths[i])).join('');
  run.write(line('command', ['runs', 'p50 ms', 'p95 ms', 'KB out', 'data age', 'API', 'by gh', 'stale', 'refused', 'fail']));
  for (const r of rows) {
    const dataAge = r.medianDataAgeMs === null ? '-' : `${Math.round(r.medianDataAgeMs / 1000)}s`;
    run.write(line(r.cmd, [r.runs, r.p50ms, r.p95ms, Math.round(r.bytes / 1024), dataAge, r.apiCalls, r.passed, r.stale, r.refused, r.failures]));
  }
  if (reasons.length) {
    run.write('');
    run.write('why the mirror didn\'t answer');
    for (const r of reasons) run.write(`${String(r.runs).padStart(6)}  ${r.why.slice(0, 110)}`);
  }
  return 0;
}
