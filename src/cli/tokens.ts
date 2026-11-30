import { sourceName } from '../config.js';
import type { Config } from '../config.js';

/**
 * Reader tokens: each reader keeps its own. A token binds the source principal, the store
 * generation and the exact query to a committed sequence, so replaying it returns the same changes
 * and a rebuilt store or a different query is refused instead of answering "no changes".
 */
export interface Token { v: 1; source: string; generation: string; query: string; sequence: number }

export const encodeToken = (config: Config, generation: string, query: string, sequence: number): string =>
  Buffer.from(JSON.stringify({ v: 1, source: sourceName(config), generation, query, sequence })).toString('base64url');

export function decodeToken(config: Config, text: string, generation: string, query: string, current: number): number {
  if (text === 'last') throw new Error('Use an explicit reader token; --since last is unsupported');
  let t: Token;
  try {
    t = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch { throw new Error('Invalid reader token; request a full snapshot'); }
  if (!t || t.v !== 1 || t.source !== sourceName(config) || t.generation !== generation || t.query !== query
    || !Number.isSafeInteger(t.sequence) || t.sequence < 0 || t.sequence > current) {
    throw new Error('Reader token does not match this store or query; request a full snapshot');
  }
  return t.sequence;
}

/** `owner/repo#N`, `repo#N`, `#N` or `N` (the configured default repo). */
export function parseTarget(config: Config, text: string | undefined): { repo: string; number: number } {
  // A repo needs its `#`; without one the repo pattern would swallow leading digits of a bare number.
  const m = /^(?:(?:([\w.-]+)\/)?([\w.-]+)#|#)?([1-9]\d*)$/.exec(text ?? '');
  if (!m) throw new Error('Expected [owner/repo#]N');
  const repo = m[2] ? `${m[1] ?? config.org}/${m[2]}` : config.defaultRepo;
  if (!repo) throw new Error('A bare number needs defaultRepo in config');
  return { repo: repo.toLowerCase(), number: Number(m[3]) };
}
