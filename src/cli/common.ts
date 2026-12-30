import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.js';

/** What a command reports for the usage log and its exit code. */
export interface Run {
  write(text: string): void;
  bytes: number;
  apiCalls: number;
  dataAgeMs: number | null;
  /** What kept the answer from being current and whole, or why there was none: the usage log's `why`. */
  problems: string[];
  /** A sync's outcome and the quota left after it, so the usage log shows a scheduled sync's history. */
  pass?: { stoppedBy: string | null; rest: number | null; graphql: number | null };
}

export function makeRun(write: (text: string) => void): Run {
  const run: Run = {
    bytes: 0, apiCalls: 0, dataAgeMs: null, problems: [],
    write: (text: string) => { run.bytes += Buffer.byteLength(text) + 1; write(text); },
  };
  return run;
}

declare const BUILD_VERSION: string | undefined;
/** The commit this bundle was built from, so the usage log shows a change's before and after; `source` when run from source. */
export const VERSION = typeof BUILD_VERSION === 'string' ? BUILD_VERSION : 'source';

/**
 * The coding agent session that ran the command, when its environment names one. An agent started from another's shell
 * inherits that shell's variables. Codex and Antigravity set their own on top, so Claude Code's is read last.
 */
export function callerOf(env: NodeJS.ProcessEnv): { session: string | null; provider: string | null } {
  const named: Array<[string, string | undefined]> = [
    ['codex', env.CODEX_THREAD_ID || env.CODEX_SESSION_ID],
    ['antigravity', env.ANTIGRAVITY_CONVERSATION_ID],
    ['claude', env.CLAUDE_CODE_SESSION_ID],
  ];
  const [provider, session] = named.find(([, id]) => id) ?? [null, null];
  return { session: session ?? null, provider };
}

const SECRET_VALUE = /^(?:-[HfF]|--(?:header|field|raw-field|input|since))$/;
/** The arguments as the log keeps them: header, form and reader-token values left out, 500 characters at most. */
export function loggedArgs(args: string[]): string {
  return args.map((a, i) => {
    if (i > 0 && SECRET_VALUE.test(args[i - 1])) return '…';
    if (/^-[HfF]./.test(a)) return a.slice(0, 2) + '…';
    return a.replace(/^(--(?:header|field|raw-field|input|since)=).*/s, '$1…');
  }).join(' ').slice(0, 500);
}

/**
 * How a command ended. `passed`: gh answered, for the reason in `why`. `refused`: it printed no answer and named the gh command.
 * `incomplete`: it answered from data that is old or has a gap, or a sync stopped early.
 */
export type Outcome = 'call' | 'passed' | 'incomplete' | 'refused' | 'failed';
interface UsageEntry {
  cmd: string; ms: number; bytes: number; dataAgeMs: number | null; apiCalls: number; exit: number; event: Outcome;
  pass?: Run['pass']; why?: string;
}

export function logUsage(config: Config, args: string[], entry: UsageEntry): void {
  if (!config.usageLog) return;
  try {
    mkdirSync(path.dirname(config.usageLog), { recursive: true });
    const { why, ...rest } = entry;
    const row = {
      at: new Date().toISOString(), ...rest, ...(why ? { why: why.slice(0, 300) } : {}),
      args: loggedArgs(args), ver: VERSION, ...callerOf(process.env), cwd: process.cwd().replaceAll('\\', '/'),
    };
    appendFileSync(config.usageLog, JSON.stringify(row) + '\n');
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
