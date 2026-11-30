import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import { reconcile } from '../../src/mirror/reconcile.js';
import { upsertComment, upsertThread } from '../../src/mirror/ingest.js';
import { issue } from './fake-github.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const REPO = 'acme/widgets';
const raw = (id: number) => ({ id, body: `comment ${id}`, user: { login: 'someone', type: 'User' }, created_at: '2026-06-01T00:00:00Z',
  updated_at: '2026-06-01T00:00:00Z', html_url: `https://github.com/${REPO}/issues/7#issuecomment-${id}`, issue_url: `https://api.github.com/repos/${REPO}/issues/7` });

/** GitHub with 150 comments on #7 (two pages); `failPage` makes that comments page return 422, as GitHub does past its page limit. */
function github(failPage: number | null) {
  const thread = { ...issue({ id: 70, number: 7, updated_at: '2026-06-02T00:00:00Z' }), comments: 150 };
  const all = Array.from({ length: 150 }, (_, i) => raw(1000 + i));
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const headers = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
    if (url.pathname === '/user') return Response.json({ login: 'reader-bot' }, { headers });
    if (url.pathname === `/repos/${REPO}/issues/7`) return Response.json(thread, { headers });
    if (url.pathname === `/repos/${REPO}/issues/7/comments`) {
      const page = Number(url.searchParams.get('page'));
      if (page === failPage) return new Response('{"message":"In order to keep the API fast for everyone, pagination is limited"}', { status: 422, headers });
      return Response.json(all.slice((page - 1) * 100, page * 100), { headers });
    }
    return new Response('{"message":"Not Found"}', { status: 404, headers });
  }) as typeof globalThis.fetch;
}

it('removes comments GitHub no longer has only after every page of the read succeeded', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-reconcile-')); dirs.push(d);
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), token: { env: 'GH_DOCKET_TEST_TOKEN' } });
  process.env.GH_DOCKET_TEST_TOKEN = 'fixture';
  const m = Mirror.writer(config.store);
  m.tx(() => {
    upsertThread(m, REPO, issue({ id: 70, number: 7, updated_at: '2026-06-01T00:00:00Z' }));
    // Two stored comments that GitHub has deleted since, beside one it still has.
    for (const id of [1000, 1, 2]) upsertComment(m, REPO, raw(id));
  });
  m.close();
  const live = () => { const r = Mirror.reader(config.store); try { return r.all<{ id: number }>('SELECT id FROM comment WHERE deleted=0 ORDER BY id').map(c => c.id); } finally { r.close(); } };

  const failed = await reconcile(config, REPO, 7, { fetch: github(2), waitMs: 1000 });
  expect(failed.ok).toBe(false);
  expect(live()).toEqual([1, 2, 1000]);

  const done = await reconcile(config, REPO, 7, { fetch: github(null), waitMs: 1000 });
  expect(done).toMatchObject({ ok: true, removed: 2 });
  expect(live()).toHaveLength(150);
  expect(live()).not.toContain(1);
});
