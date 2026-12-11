import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import type { Config } from '../../src/config.js';
import { comment } from '../../src/cli/comment.js';
import type { CommentOptions } from '../../src/cli/comment.js';
import { makeRun } from '../../src/cli/common.js';
import { fakeGitHub } from '../mirror/fake-github.js';

const REPO = 'acme/widgets';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
/** What a reader must get back unchanged: carriage returns, an HTML comment, blank runs, trailing spaces, past any clip. */
const tricky = (tag: string) => `<!-- ${tag} -->\r\nLine one  \r\n\r\n\r\n\r\n${'y'.repeat(2000)}\n> quoted\n\n`;

function fixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-comment-')); dirs.push(d);
  process.env.GH_DOCKET_COMMENT_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), token: { env: 'GH_DOCKET_COMMENT_TEST_TOKEN' } });
  const m = Mirror.writer(config.store);
  for (const f of ['comments', 'review_comments']) m.run('INSERT INTO source (key, caught_up_at) VALUES (?,?)', `${f}:${REPO}`, ago(1000));
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,5,5,0,'open','The card','rev-b',?,?,'u',?)`, REPO, ago(9e6), ago(9e6), m.next());
  return { config, m };
}
async function read(config: Config, options: Partial<CommentOptions>) {
  const out: string[] = [];
  const code = await comment(config, makeRun(t => { out.push(t); }), { json: false, refresh: false, ...options });
  return { code, out, text: out.join('\n') };
}

it('prints a stored comment\'s body byte for byte, with author, thread, created and edited times, by id or by either kind of URL', async () => {
  const { config, m } = fixture();
  m.run(`INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (1001,?,5,'rev-b',?,'2026-06-01T10:00:00Z','2026-06-01T11:30:00Z','u',?)`,
    REPO, tricky('conversation'), m.next());
  m.run(`INSERT INTO review_comment (id, repo, number, path, line, author, body, created_at, updated_at, html_url, seq) VALUES (2001,?,6,'a.ts',3,'rev-c',?,'2026-06-02T09:00:00Z','2026-06-02T09:00:00Z','u',?)`,
    REPO, tricky('diff'), m.next());
  m.close();
  for (const target of ['1001', 'https://github.com/acme/widgets/issues/5#issuecomment-1001']) {
    const r = await read(config, { target });
    expect(r.out.at(-1)).toBe(tricky('conversation'));
    expect(r.out[0]).toMatch(/^comment 1001 on widgets#5 "The card" by rev-b · created 2026-06-01T10:00:00Z · edited 2026-06-01T11:30:00Z/);
    expect(r.code).toBe(0);
  }
  const diff = await read(config, { target: 'https://github.com/acme/widgets/pull/6#discussion_r2001' });
  expect(diff.out.at(-1)).toBe(tricky('diff'));
  expect(diff.out[0]).toMatch(/^review comment 2001 on widgets#6 a\.ts:3 by rev-c · created 2026-06-02T09:00:00Z$/);
  const json = JSON.parse((await read(config, { target: '2001', json: true })).text);
  expect(json.comment).toMatchObject({ kind: 'review_comment', body: tricky('diff'), editedAt: null });
});

it('an id the mirror lacks exits 1 naming --refresh; --refresh makes one GET for that comment, stores it and prints it', async () => {
  const { config, m } = fixture();
  // No feed has ever caught up: only the live read can vouch for the comment.
  m.run('DELETE FROM source');
  m.close();
  const missing = await read(config, { target: '3003' });
  expect(missing.code).toBe(1);
  expect(missing.text).toMatch(/--refresh/);
  expect((await read(config, { target: '3003', refresh: true })).text).toMatch(/give its URL or --repo/);

  const body = tricky('fetched');
  const gh = fakeGitHub({ override: url => url.pathname === `/repos/${REPO}/pulls/comments/3003` ? Response.json({
    id: 3003, pull_request_url: `https://api.github.com/repos/${REPO}/pulls/6`, path: 'b.ts', line: 9, body, user: { login: 'rev-b', type: 'User' },
    created_at: ago(60_000), updated_at: ago(60_000), html_url: `https://github.com/${REPO}/pull/6#discussion_r3003`,
  }) : undefined });
  const r = await read(config, { target: `https://github.com/${REPO}/pull/6#discussion_r3003`, refresh: true, fetch: gh.fetch });
  expect(gh.calls.filter(c => c !== '/user')).toEqual([`/repos/${REPO}/pulls/comments/3003`]);
  expect(r.out.at(-1)).toBe(body);
  expect(r.code).toBe(0);
  const stored = Mirror.reader(config.store);
  expect(stored.get('SELECT number, body FROM review_comment WHERE id=3003')).toEqual({ number: 6, body });
  stored.close();
});
