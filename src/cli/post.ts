import { readFileSync } from 'node:fs';
import type { Config } from '../config.js';
import type { Run } from './common.js';
import { parseTarget } from './tokens.js';
import { openSession, base, checkActor, commentCycle, failed } from '../write/cycle.js';
import type { Outcome } from '../write/cycle.js';
import { readBody } from '../write/targets.js';

/** What every write verb takes besides its target. `fetch`, the lock wait, the gate deadline and `log` are for tests. */
export interface WriteOptions {
  target?: string; body?: string; as?: string; dryRun: boolean; repo?: string; who?: string;
  fetch?: typeof globalThis.fetch; readStdin?: () => string; lockWaitMs?: number; gateTimeoutMs?: number; log?: (line: string) => void;
}
export const stdin = () => readFileSync(0, 'utf8');
/** A write prints one JSON object, whatever happened. */
export const emit = (run: Run, out: Outcome): number => {
  if (out.result.message) run.problems.push(out.result.message);
  run.write(JSON.stringify(out.result));
  return out.code;
};

/** `gh-docket post REF --body FILE`: a new comment on a card or PR, as the writer. */
export async function post(config: Config, run: Run, o: WriteOptions): Promise<number> {
  const s = openSession(config, 'post', o);
  if ('code' in s) return emit(run, s);
  let ref: { repo: string; number: number };
  try { ref = parseTarget(config, o.target ?? ''); }
  catch (e) { return emit(run, { code: 1, result: base('post', s.actor, { message: (e as Error).message }) }); }
  const text = readBody(o.body, o.readStdin ?? stdin);
  if ('code' in text) return emit(run, { code: text.code, result: base('post', s.actor, { repo: ref.repo, number: ref.number, message: text.message }) });
  const result = base('post', s.actor, { repo: ref.repo, number: ref.number });
  const stop = await checkActor(s, result);
  if (stop) return emit(run, stop);
  let title: string | null;
  try {
    const r = await s.writer.get(`repos/${ref.repo}/issues/${ref.number}`);
    if (r.status !== 200) return emit(run, { code: 1, result: { ...result, message: `${ref.repo}#${ref.number}: HTTP ${r.status}${r.status === 404 ? ' (no such thread, or not readable with the writer\'s token)' : ''}` } });
    title = r.data?.title ?? null;
  } catch (e) { return emit(run, failed(result, e)); }
  return emit(run, await commentCycle(s, { verb: 'post', ...ref, title, body: text.body, thread: { type: 'conversation' } }));
}
