import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { syncPass, feedAgeMs } from '../mirror/sync.js';
import type { SyncReport } from '../mirror/sync.js';
import type { Run } from './common.js';

export { feedAgeMs };

/**
 * Sync on read: when the feeds are older than the freshness window, run one bounded pass first.
 * If it can't (another writer, the quota, an error), the read answers from what it has; its
 * coverage line says how old that is. `listedFor` makes the pass recheck the probe answers that decide that
 * person's list before other probe work. Forty readers can find the mirror stale at once: each pass looks
 * again once it holds the lock and does nothing if another reader synced while it waited.
 */
export async function ensureFresh(
  config: Config, run: Run, skip = false, listedFor: string | string[] | null = null, budgetMs = config.syncOnReadMs,
): Promise<SyncReport | null> {
  if (skip) return null;
  let ageMs: number | null = null;
  try { const m = Mirror.reader(config.store); try { ageMs = feedAgeMs(m, config); } finally { m.close(); } }
  catch { ageMs = null; }
  if (ageMs !== null && ageMs <= config.freshnessMs) return null;
  const report = await syncPass(config, { budgetMs, waitMs: Math.min(10_000, budgetMs / 2), listedFor, skipIfFreshMs: config.freshnessMs });
  run.apiCalls += report.apiCalls;
  return report;
}

/** A pass that only rechecks probes: for when the feeds are fresh but an answer a listed item rests on is not. */
export async function recheckListed(config: Config, run: Run, who: string | string[], budgetMs = config.syncOnReadMs): Promise<SyncReport> {
  const report = await syncPass(config, { budgetMs, waitMs: Math.min(10_000, budgetMs / 2), listedFor: who, probesOnly: true });
  run.apiCalls += report.apiCalls;
  return report;
}
