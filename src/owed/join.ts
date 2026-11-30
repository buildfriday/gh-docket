import { spawnSync } from 'node:child_process';
import type { Item } from './types.js';

/** What a join command says about one card. `summary` is shown beside the item; the rest goes to --json. */
export interface Local { summary?: string; [key: string]: unknown }
export interface JoinResult { byCard: Map<string, Local>; error: string | null; ms: number }

const key = (repo: string, number: number) => `${repo}#${number}`;
/** An item's own thread first, then its related cards or PRs. */
const keysOf = (i: Item) => [key(i.repo, i.number), ...(i.related ?? []).map(r => key(r.repo, r.number))];

/**
 * The local join: facts only this machine knows (a worktree, unpushed commits, a live session), from a
 * configured command. It gets `{"cards": ["owner/repo#N", ...]}` on stdin and prints one JSON object keyed
 * the same way. gh-docket never runs git or a session tool itself, and a failed join never fails `owed`.
 */
export function localJoin(command: string[] | null, items: Item[], timeoutMs = 8_000): JoinResult {
  const byCard = new Map<string, Local>();
  if (!command?.length || !items.length) return { byCard, error: null, ms: 0 };
  const cards = [...new Set(items.flatMap(i => keysOf(i)))];
  const started = Date.now();
  const r = spawnSync(command[0], command.slice(1), {
    input: JSON.stringify({ cards }), encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  const ms = Date.now() - started;
  if (r.error) return { byCard, error: `local join: ${r.error.message}`, ms };
  if (r.status !== 0) return { byCard, error: `local join exited ${r.status}: ${(r.stderr ?? '').trim().slice(0, 200)}`, ms };
  try {
    const data = JSON.parse(r.stdout) as Record<string, Local>;
    for (const [k, v] of Object.entries(data)) if (v && typeof v === 'object') byCard.set(k.toLowerCase(), v);
    return { byCard, error: null, ms };
  } catch (e) { return { byCard, error: `local join printed something other than JSON: ${(e as Error).message}`, ms }; }
}

/** The join's answer for an item: its own thread first, then a related card or PR. */
export function localFor(join: JoinResult, i: Item): Local | undefined {
  for (const k of keysOf(i)) {
    const v = join.byCard.get(k.toLowerCase());
    if (v) return v;
  }
  return undefined;
}
