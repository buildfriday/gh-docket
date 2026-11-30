import { expect, it } from 'vitest';
import { pool } from '../../src/mirror/pool.js';

it('after a failure starts nothing new and settles only when the work in flight has finished', async () => {
  let release!: () => void;
  const inFlight = new Promise<void>(resolve => { release = resolve; });
  const started: number[] = [];
  let finished = false;
  const run = pool([1, 2, 3, 4], 2, async n => {
    started.push(n);
    if (n === 1) throw new Error('quota floor');
    if (n === 2) { await inFlight; finished = true; }
  });
  let settled = false;
  run.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(settled).toBe(false); // item 2 is still running: the store must stay open
  release();
  await expect(run).rejects.toThrow('quota floor');
  expect(finished).toBe(true);
  expect(started).toEqual([1, 2]);
});
