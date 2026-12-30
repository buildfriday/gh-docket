import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import { issue } from '../../src/cli/issue.js';
import { card, cardData } from '../../src/cli/card.js';
import { makeRun } from '../../src/cli/common.js';
import { cards } from '../../src/cli/cards.js';
import { comment } from '../../src/cli/comment.js';
import { parseTarget } from '../../src/cli/tokens.js';
import { upsertThread } from '../../src/mirror/ingest.js';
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
/** Feeds caught up a second ago for the one repo, so a read's own age is current and only what it adds can make it exit 2. */
function fresh(m: Mirror) {
  m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', REPO, ago(0));
  for (const f of ['issues', 'comments', 'review_comments']) m.run('INSERT INTO source (key, caught_up_at) VALUES (?,?)', `${f}:${REPO}`, ago(1000));
}
async function cardText(config: ReturnType<typeof fixture>['config'], options: Partial<Parameters<typeof card>[2]>) {
  const out: string[] = [];
  const code = await card(config, makeRun(t => { out.push(t); }), { target: `${REPO}#5`, json: false, noSync: true, ...options });
  return { code, text: out.join('\n') };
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

// 30,000 characters is where Claude Code starts cutting the middle out of a command's output.
it('keeps a card whose body and comments run long to what an agent is shown, newest comments first, and names the read for the rest', async () => {
  const { config, m } = fixture();
  fresh(m);
  const comment = (id: number, size: number) => m.run(`INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (?,?,5,'rev-b',?,?,?,'u',?)`,
    id, REPO, `note ${id} ${'c'.repeat(size)}`, ago(1_000_000 - id * 1000), ago(1_000_000 - id * 1000), m.next());
  for (let id = 1; id <= 12; id++) comment(id, 1400);
  m.run('UPDATE thread SET body=? WHERE number=5', 'b'.repeat(60_000));
  const long = (await cardText(config, {})).text;
  expect(long.length).toBeLessThanOrEqual(28_000);
  expect(long).toContain('issue view 5 -R acme/widgets --json body --jq .body');
  for (const id of [1, 12]) expect(long).toContain(`note ${id} `);
  expect(long).toContain('--since ');

  // Too much even with the body at its shortest: the oldest comments go, and the count says so.
  for (let n = 100; n < 160; n++) m.run(`INSERT INTO thread_label VALUES (?,5,?)`, REPO, `${n}${'l'.repeat(200)}`);
  const longer = (await cardText(config, {})).text;
  expect(longer.length).toBeLessThanOrEqual(28_000);
  expect(longer).toContain('note 12 ');
  expect(longer).not.toContain('note 1 ');
  expect(longer).toMatch(/comments \(last \d of 12\)/);
  expect((await cardText(config, { full: true })).text.length).toBeGreaterThan(80_000);
  m.close();
});

it('card --full prints every comment, review and review-thread body whole; without it, the last 12 comments, clipped, each clip naming the read that prints it whole', async () => {
  const { config, m } = fixture();
  const long = (end: string) => `${'x'.repeat(1990)} ${end}`;
  const seq = () => m.next();
  for (let i = 0; i < 13; i++) {
    m.run(`INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (?,?,5,'rev-b',?,?,?,'u',?)`,
      100 + i, REPO, i === 12 ? long('COMMENT-END') : `comment ${i}`, ago(3_000_000 - i * 1000), ago(3_000_000 - i * 1000), seq());
  }
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,6,6,1,'open','PR','dev-a',?,?,'u',?)`, REPO, ago(7_200_000), ago(60_000), seq());
  m.run(`INSERT INTO link VALUES (?,6,?,5,'closing')`, REPO, REPO);
  m.run(`INSERT INTO pull (repo, number, author, head_sha, draft, state, merged, detail_at, seq) VALUES (?,6,'dev-a','abc',0,'OPEN',0,?,?)`, REPO, ago(60_000), seq());
  m.run(`INSERT INTO review (id, repo, number, author, state, body, commit_oid, submitted_at, seq) VALUES (70,?,6,'rev-b','COMMENTED',?,'abc',?,?)`, REPO, long('REVIEW-END'), ago(60_000), seq());
  m.run(`INSERT INTO review_comment (id, repo, number, path, author, body, created_at, updated_at, html_url, seq) VALUES (80,?,6,'a.ts','rev-b',?,?,?,'u',?)`, REPO, long('THREAD-END'), ago(90_000), ago(90_000), seq());
  m.run(`INSERT INTO review_comment (id, repo, number, path, author, body, created_at, updated_at, html_url, in_reply_to, seq) VALUES (81,?,6,'a.ts','dev-a',?,?,?,'u',80,?)`, REPO, long('REPLY-END'), ago(80_000), ago(80_000), seq());
  m.run(`INSERT INTO review_thread (node_id, repo, number, resolved, outdated, path, first_comment_id, seq) VALUES ('rt1',?,6,0,0,'a.ts',80,?)`, REPO, seq());
  m.close();
  const clipped = (await cardText(config, {})).text, whole = (await cardText(config, { full: true })).text;
  for (const end of ['COMMENT-END', 'REVIEW-END', 'THREAD-END', 'REPLY-END']) expect({ end, shown: clipped.includes(end) }).toEqual({ end, shown: false });
  expect(clipped).not.toContain('comment 0');
  for (const body of [long('COMMENT-END'), long('REVIEW-END'), long('THREAD-END'), long('REPLY-END'), 'comment 0']) expect(whole).toContain(body);
  const printed: string[] = [];
  for (const [, target] of clipped.matchAll(/… \(\+\d+ chars: \S+ comment (\S+)\)/g)) {
    const out: string[] = [];
    expect(await comment(config, makeRun(t => { out.push(t); }), { target, json: false, refresh: false })).not.toBe(1);
    printed.push(/[A-Z]+-END/.exec(out.join('\n'))?.[0] ?? `nothing for ${target}`);
  }
  expect(printed.sort()).toEqual(['COMMENT-END', 'REVIEW-END', 'THREAD-END']);
});

it('card and cards end with the command that reads only what changes after them', async () => {
  const { config, m } = fixture();
  m.close();
  const next = /^changes after this read: \S+ card (\S+) --since (\S+)$/m.exec((await cardText(config, {})).text);
  expect(parseTarget(config, next?.[1])).toEqual({ repo: REPO, number: 5 });
  expect((await cardText(config, { target: next?.[1], since: next?.[2] })).text).toContain(`${REPO}#5 changes since token`);
  const listed: string[] = [];
  await cards(config, makeRun(t => { listed.push(t); }), { refs: [`${REPO}#5`], json: false, noSync: true });
  const nextCards = /^changes after this read: \S+ cards (.+) --since (\S+)$/m.exec(listed.join('\n'));
  const again: string[] = [];
  await cards(config, makeRun(t => { again.push(t); }), { refs: nextCards?.[1].split(' ') ?? [], since: nextCards?.[2], json: false, noSync: true });
  expect(again.join('\n')).toContain('0 of 1 cards changed since the token');
});

it('card --refresh reads a card the mirror lacks from GitHub, then shows it', async () => {
  const { config, m } = fixture();
  m.close();
  const gh = fakeGitHub({ override: url => url.pathname === `/repos/${REPO}/issues/9` ? Response.json(issueJson({ id: 9, number: 9, updated_at: ago(60_000), title: 'Not mirrored yet' }))
    : url.pathname === `/repos/${REPO}/issues/9/comments` ? Response.json([]) : undefined });
  const out: string[] = [];
  await card(config, makeRun(t => { out.push(t); }), { target: `${REPO}#9`, json: true, noSync: true, refresh: true, fetch: gh.fetch });
  expect(JSON.parse(out.join('')).card.title).toBe('Not mirrored yet');
  expect(gh.calls).toContain(`/repos/${REPO}/issues/9`);
});

it('card shows the milestone and issue type a payload brought and the column moves in order; an unseeded milestone is unknown and exits 2', async () => {
  const { config, m } = fixture();
  fresh(m);
  upsertThread(m, REPO, issueJson({ id: 7, number: 7, updated_at: ago(60_000), milestone: { number: 3, title: 'Sprint 3' }, type: 'Bug' }));
  m.run('INSERT INTO status_change VALUES (?,7,NULL,?,?,?), (?,7,?,?,?,?)',
    REPO, 'Todo', '2026-06-01T10:00:00Z', '2026-06-01T10:01:00Z', REPO, 'Todo', 'In Review', '2026-06-03T09:00:00Z', '2026-06-03T09:02:00Z');
  m.close();
  const seven = await cardText(config, { target: `${REPO}#7` });
  expect(seven.text).toMatch(/milestone Sprint 3 · type Bug/);
  expect(seven.text).toMatch(/column history: Todo 06-01[^→\n]*→ In Review 06-03/);
  expect(seven.code).toBe(0);
  // Card 5 has no milestone stored, and the repo's milestone seed hasn't finished: none may simply not be read yet.
  const five = await cardText(config, {});
  expect(five.text).toMatch(/milestone unknown/);
  expect(five.text).toMatch(/INCOMPLETE .*milestones:acme\/widgets/);
  expect(five.code).toBe(2);
  const w = Mirror.writer(config.store);
  w.run("INSERT INTO source (key, done) VALUES (?, 1)", `milestones:${REPO}`);
  w.close();
  const seeded = await cardText(config, {});
  expect(seeded.text).not.toMatch(/milestone/);
  expect(seeded.code).toBe(0);
});

it('issue reads every target form card does, and still answers one it can\'t parse with a JSON error', async () => {
  const { config, m } = fixture();
  m.close();
  const withDefault = { ...config, defaultRepo: REPO };
  for (const target of ['#5', 'https://github.com/acme/widgets/issues/5#issuecomment-9']) {
    expect((await read(withDefault, { target })).json.scope).toBe(`${REPO}#5`);
  }
  const bad = await read(withDefault, { target: 'widgets 5' });
  expect(bad.code).toBe(1);
  expect(bad.json.error).toMatch(/Expected/);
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
