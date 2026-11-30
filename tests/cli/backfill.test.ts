import { beforeEach, expect, it, vi } from 'vitest';
import type { SyncReport } from '../../src/mirror/sync.js';

const passes: Partial<SyncReport>[] = [];
vi.mock('../../src/mirror/sync.js', () => ({ syncPass: vi.fn(async () => ({
  ok: true, stoppedBy: 'deadline', error: null, retryAt: null, apiCalls: 1, elapsedMs: 1, repos: 1, rows: 0, changed: 0,
  detail: 0, board: null, probes: 0, backfillDone: false, rest: null, graphql: null, phases: {}, ...passes.shift(),
})) }));

const { backfill } = await import('../../src/cli/backfill.js');
const { loadConfig } = await import('../../src/config.js');
const { makeRun } = await import('../../src/cli/common.js');

const failed: Partial<SyncReport> = { ok: false, stoppedBy: 'error', error: 'Deadline reached' };
const good: Partial<SyncReport> = {};
const finished: Partial<SyncReport> = { backfillDone: true };
const loop = () => backfill(loadConfig(), makeRun(() => {}), { loop: true, seconds: 4, sleep: async () => {} });
beforeEach(() => { passes.length = 0; });

it('survives scattered errors over a long run, and gives up on 21 in a row', async () => {
  for (let i = 0; i < 25; i++) passes.push(failed, good);
  passes.push(finished);
  expect(await loop()).toBe(0);

  passes.push(...Array(21).fill(failed), finished);
  expect(await loop()).toBe(1);
});
