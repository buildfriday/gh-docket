import type { Mirror } from './store.js';

/** Whether one mirror source can be trusted now, and if not, why. */
export interface SourceHealth {
  key: string; ageMs: number | null; error: string | null; state: 'current' | 'stale' | 'seeding' | 'failed' | 'missing';
}
type SourceRow = {
  caught_up_at: string | null; last_success: string | null; last_error: string | null; cursor: string | null; target: string | null; done: number;
};

/**
 * Sources that count once they have finished, however long ago: one-time seeds, backfills and the assignment history.
 * Every other source counts while it caught up within the freshness window.
 */
const finishes = (key: string) =>
  key.startsWith('open:') || key.startsWith('seed:') || key.startsWith('milestones:') || key.includes('-backfill:') || key === 'assignment-history';

export function sourceHealth(m: Pick<Mirror, 'get'>, key: string, freshnessMs: number, now = Date.now()): SourceHealth {
  const s = m.get<SourceRow>('SELECT caught_up_at, last_success, last_error, cursor, target, done FROM source WHERE key=?', key);
  if (!s) return { key, ageMs: null, error: null, state: 'missing' };
  // Removals reach the board only through a full pull, due hourly: one more than 3 hours old leaves removed cards looking current.
  if (key === 'board' && !s.last_error && s.cursor && now - Date.parse(s.cursor) > 3 * 60 * 60_000) {
    return { key, ageMs: now - Date.parse(s.cursor), error: 'last full pull over 3h ago', state: 'stale' };
  }
  if (finishes(key)) {
    if (s.done) return { key, ageMs: null, error: null, state: 'current' };
    const n = Number(s.target);
    const left = key === 'assignment-history' && n ? `${n} card${n === 1 ? '' : 's'} left` : 'not finished';
    return { key, ageMs: null, error: s.last_error ?? left, state: s.last_error ? 'failed' : 'seeding' };
  }
  const ageMs = s.caught_up_at ? now - Date.parse(s.caught_up_at) : null;
  if (s.last_error) return { key, ageMs, error: s.last_error, state: 'failed' };
  if (ageMs === null) return { key, ageMs, error: s.cursor ? `seeding, at ${s.cursor.slice(0, 10)}` : null, state: 'seeding' };
  return { key, ageMs, error: null, state: ageMs > freshnessMs ? 'stale' : 'current' };
}

/** One line per state among the sources that aren't current, naming up to four of each. */
export function problemLines(sources: SourceHealth[]): string[] {
  const group = new Map<string, SourceHealth[]>();
  for (const s of sources) if (s.state !== 'current') (group.get(s.state) ?? group.set(s.state, []).get(s.state)!).push(s);
  const describe = (s: SourceHealth) => {
    if (s.error) return `${s.key} (${s.error})`;
    return s.ageMs !== null ? `${s.key} (${Math.round(s.ageMs / 60000)}m old)` : s.key;
  };
  return [...group].map(([state, list]) => {
    const more = list.length > 4 ? ` and ${list.length - 4} more` : '';
    return `${state}: ${list.slice(0, 4).map(describe).join(', ')}${more}`;
  });
}
