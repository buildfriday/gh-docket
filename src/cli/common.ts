import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';

/** What a command reports for the usage log and its exit code. */
export interface Run {
  write(text: string): void;
  bytes: number;
  apiCalls: number;
  dataAgeMs: number | null;
  /** A sync's outcome and the quota left after it, so the usage log shows a scheduled sync's history. */
  pass?: { stoppedBy: string | null; rest: number | null; graphql: number | null };
}

export function makeRun(write: (text: string) => void): Run {
  const run: Run = {
    bytes: 0, apiCalls: 0, dataAgeMs: null,
    write: (text: string) => { run.bytes += Buffer.byteLength(text) + 1; write(text); },
  };
  return run;
}

/** why: what sent a gh-style read to exit 2. */
type UsageEntry = { cmd: string; ms: number; bytes: number; dataAgeMs: number | null; apiCalls: number; exit: number; pass?: Run['pass']; why?: string };

export function logUsage(config: Config, entry: UsageEntry): void {
  if (!config.usageLog) return;
  try {
    mkdirSync(path.dirname(config.usageLog), { recursive: true });
    appendFileSync(config.usageLog, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* the log never fails a read */ }
}

export function age(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'never';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}
export const since = (iso: string | null | undefined, now = Date.now()): number | null => iso ? now - Date.parse(iso) : null;

export interface Flags { positional: string[]; flags: Map<string, string | true> }
/** `--name value`, `--name=value` and bare `--switch`. Switches listed in `bare` never take a value. */
export function parseFlags(args: string[], bare: string[] = []): Flags {
  const out: Flags = { positional: [], flags: new Map() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { out.flags.set(a.slice(2, eq), a.slice(eq + 1)); continue; }
      const name = a.slice(2);
      const next = args[i + 1];
      if (!bare.includes(name) && next !== undefined && !next.startsWith('--')) { out.flags.set(name, next); i++; }
      else out.flags.set(name, true);
    } else out.positional.push(a);
  }
  return out;
}
export const flag = (f: Flags, name: string): string | undefined => {
  const v = f.flags.get(name);
  return typeof v === 'string' ? v : undefined;
};
