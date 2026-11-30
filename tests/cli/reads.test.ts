import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import { issue } from '../../src/cli/issue.js';
import { cardData } from '../../src/cli/card.js';
import { makeRun } from '../../src/cli/common.js';
import { fakeGitHub, issue as issueJson } from '../mirror/fake-github.js';

const REPO = 'acme/widgets';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function fixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-reads-')); dirs.push(d);
  process.env.GH_DOCKET_READS_TEST_TOKEN = 'fixture';
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), token: { env: 'GH_DOCKET_READS_TEST_TOKEN' } });
  const m = Mirror.writer(config.store);
  // Created inside the comments feed's window, so its comments are complete without a direct read.
  m.setMeta(`head_start:comments:${REPO}`, ago(86_400_000));
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,5,5,0,'open','Card','rev-b',?,?,'u',?)`, REPO, ago(3_600_000), ago(3_600_000), m.next());
  return { config, m };
}
async function read(config: ReturnType<typeof fixture>['config'], options: Partial<Parameters<typeof issue>[2]>) {
  let out = '';
  const code = await issue(config, makeRun(t => { out += t; }), { target: `${REPO}#5`, comments: false, refresh: false, force: false, ...options });
  return { code, json: JSON.parse(out) };
}

it('ages an issue with its comments by the older of the two feeds', async () => {
  const { config, m } = fixture();
  m.run('INSERT INTO source (key, caught_up_at) VALUES (?,?), (?,?)', `issues:${REPO}`, ago(3_600_000), `comments:${REPO}`, ago(60_000));
  m.close();
  const { json } = await read(config, { comments: true });
  expect(json.freshness.stale).toBe(true);
  expect(json.freshness.ageMs).toBeGreaterThan(3_500_000);
});

it('--refresh reads the thread when its issue feed is behind, and the live read answers fresh despite the feed\'s old error', async () => {
  const { config, m } = fixture();
  m.run('INSERT INTO source (key, caught_up_at, last_error) VALUES (?,?,?), (?,?,NULL)', `issues:${REPO}`, ago(3_600_000), 'GitHub HTTP 502', `comments:${REPO}`, ago(60_000));
  m.close();
  const gh = fakeGitHub({ override: url => url.pathname === `/repos/${REPO}/issues/5` ? Response.json(issueJson({ id: 5, number: 5, updated_at: ago(3_600_000) }))
    : url.pathname === `/repos/${REPO}/issues/5/comments` ? Response.json([]) : undefined });
  const { json } = await read(config, { refresh: true, fetch: gh.fetch });
  expect(gh.calls).toContain(`/repos/${REPO}/issues/5`);
  expect(json.origin).toBe('live');
  expect(json.freshness).toMatchObject({ stale: false, error: null });
});

it('card --since shows a reply in an open review thread that was already shown', () => {
  const { config, m } = fixture();
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,6,6,1,'open','PR','dev-a',?,?,'u',?)`, REPO, ago(7_200_000), ago(60_000), m.next());
  m.run(`INSERT INTO review_comment (id, repo, number, path, author, body, created_at, updated_at, html_url, seq) VALUES (60,?,6,'a.ts','rev-b','why this?',?,?,'u',?)`, REPO, ago(7_200_000), ago(7_200_000), m.next());
  m.run(`INSERT INTO review_thread (node_id, repo, number, resolved, outdated, path, first_comment_id, seq) VALUES ('rt1',?,6,0,0,'a.ts',60,?)`, REPO, m.next());
  const token = m.sequence();
  m.run(`INSERT INTO review_comment (id, repo, number, path, author, body, created_at, updated_at, html_url, in_reply_to, seq) VALUES (61,?,6,'a.ts','dev-a','fixed',?,?,'u',60,?)`, REPO, ago(60_000), ago(60_000), m.next());
  const pr = cardData(m, config, REPO, 6, token).prs.find(p => p.number === 6)!;
  m.close();
  expect(pr.openThreads.map(t => [t.comments, t.last?.author])).toEqual([[2, 'dev-a']]);
});

it('status exits 2 when the last pass failed, even before any source has run', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-status-')); dirs.push(d);
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite') });
  const m = Mirror.writer(config.store);
  m.setMeta('last_pass', JSON.stringify({ at: ago(1000), ok: false, stoppedBy: 'error', error: 'No token in env GH_DOCKET_TOKEN', apiCalls: 0, elapsedMs: 0 }));
  m.close();
  const { status } = await import('../../src/cli/status.js');
  expect(status(config, makeRun(() => {}), false)).toBe(2);
  expect(status(config, makeRun(() => {}), true)).toBe(2);
});
