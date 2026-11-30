import type { Config } from '../config.js';
import { syncPass } from '../mirror/sync.js';
import { printSync } from '../main.js';
import type { Run } from './common.js';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Full history, in short lock holds. Each pass holds the writer lock for a few seconds and then lets
 * go, so a foreground sync waiting on the lock gets in between passes: reads take priority.
 * Below the quota floor it sleeps until the reset. It gives up after 20 failed passes in a row; a good pass
 * clears the count, so scattered transient errors over a long night never end it.
 */
export async function backfill(
  config: Config, run: Run, options: { loop: boolean; seconds: number; sleep?: (ms: number) => Promise<void> },
): Promise<number> {
  const wait = options.sleep ?? sleep;
  let passes = 0, errors = 0, lastReport = 0;
  for (;;) {
    const r = await syncPass(config, { budgetMs: options.seconds * 1000, waitMs: 500, head: false, backfill: true });
    run.apiCalls += r.apiCalls;
    passes++;
    if (!options.loop) { printSync(run, r); return r.backfillDone ? 0 : 2; }
    if (r.backfillDone) { printSync(run, r); run.write(`backfill complete after ${passes} passes`); return 0; }
    if (Date.now() - lastReport > 60_000) { printSync(run, r); lastReport = Date.now(); }
    if (r.stoppedBy !== 'error') errors = 0;
    if (r.stoppedBy === 'quota' || r.stoppedBy === 'backoff') {
      const until = r.retryAt ? Date.parse(r.retryAt) : Date.now() + 5 * 60_000;
      run.write(`quota: waiting until ${new Date(until).toISOString()}`);
      await wait(Math.min(Math.max(5_000, until - Date.now() + 5_000), 30 * 60_000));
    } else if (r.stoppedBy === 'lock') await wait(2_000);
    else if (r.stoppedBy === 'error') {
      errors++;
      run.write(`error ${errors} in a row: ${r.error}`);
      if (errors > 20) return 1;
      await wait(30_000);
    }
    // Nothing to do but wait for failed reads to come due: don't spin.
    else await wait(r.rows === 0 && r.detail === 0 ? 60_000 : 1_500);
  }
}
