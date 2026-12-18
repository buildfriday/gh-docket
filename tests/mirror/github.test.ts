import { describe, expect, it } from 'vitest';
import { GitHub } from '../../src/mirror/github.js';

/** A connection that never answers: the request settles only when its signal aborts it. */
const stalled: typeof globalThis.fetch = (_url, init) => new Promise((_, reject) => {
  const signal = init?.signal;
  if (signal?.aborted) return reject(signal.reason);
  signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
});
const client = (options: { signal?: AbortSignal; requestTimeoutMs?: number }) =>
  new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch: stalled, ...options });

describe('a request GitHub never answers', () => {
  it('fails on its own after the request timeout, naming the path, instead of holding the pass', async () => {
    await expect(client({ requestTimeoutMs: 1 }).get('repos/acme/widgets/issues'))
      .rejects.toThrow("GitHub didn't answer /repos/acme/widgets/issues within 0.001 s");
  }, 2_000);

  it('reports the pass deadline when the pass ended first', async () => {
    const pass = new AbortController();
    pass.abort();
    await expect(client({ signal: pass.signal, requestTimeoutMs: 60_000 }).graphql('query { viewer { login } }'))
      .rejects.toThrow('Deadline reached');
  });
});
