import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, resolveConfig, setConfig } from '../../src/config.js';
import { main } from '../../src/main.js';
import { syncPass } from '../../src/mirror/sync.js';
import { fakeGitHub, at } from '../mirror/fake-github.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); setConfig(undefined); vi.unstubAllGlobals(); });

it('with writes configured, no read and no sync reads the writer token', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-reads-')); dirs.push(d);
  // The writer token's command leaves a mark if anything ever runs it.
  const marker = path.join(d, 'writer-token-was-read');
  const command = path.join(d, 'token.cjs');
  fs.writeFileSync(command, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write('writer-secret');`);
  process.env.GH_DOCKET_READS_TEST_TOKEN = 'fixture';
  const config = resolveConfig({
    ...loadConfig(), store: path.join(d, 'github.sqlite'), repos: ['acme/widgets'], defaultRepo: 'acme/widgets',
    token: { env: 'GH_DOCKET_READS_TEST_TOKEN' }, owed: { ...loadConfig().owed, who: 'dev-a' },
    write: { as: 'agent-a', writers: { 'agent-a': { command: [process.execPath, command] } }, gates: [] },
  });
  const gh = fakeGitHub({ issues: [1, 2].map(n => ({ id: 100 + n, number: n, updated_at: at('2026-06-01T00:00:00Z', n) })) });
  // What the read client sends: only GETs, and GraphQL queries.
  const sent: string[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const query = String(init?.body ?? '');
    if ((init?.method ?? 'GET') !== 'GET' && !(String(url).endsWith('/graphql') && !/"query":"\s*mutation/.test(query))) sent.push(`${init?.method} ${url}`);
    return gh.fetch(url, init);
  }) as typeof globalThis.fetch;
  expect((await syncPass(config, { budgetMs: 10_000, waitMs: 1_000, fetch })).ok).toBe(true);
  expect(gh.calls.length).toBeGreaterThan(0);
  expect(sent).toEqual([]);

  // Every read, answered from that mirror; any request they make goes nowhere.
  setConfig(config);
  vi.stubGlobal('fetch', async () => { throw new TypeError('offline'); });
  for (const args of [['owed', '--no-sync'], ['card', '1'], ['cards', '1', '2'], ['list', '--status', 'Todo'], ['comment', '9'],
    ['search', 'x'], ['issue', '1'], ['status'], ['sql', 'SELECT 1']]) {
    await main(args, () => {});
  }
  expect(fs.existsSync(marker)).toBe(false);
});
