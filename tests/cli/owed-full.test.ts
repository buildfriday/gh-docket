import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, setConfig } from '../../src/config.js';
import { main } from '../../src/main.js';
import { Mirror } from '../../src/mirror/store.js';

const REPO = 'acme/widgets';
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
let dir: string, m: Mirror;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-owed-full-'));
  setConfig({ ...loadConfig(), defaultRepo: REPO, store: path.join(dir, 'github.sqlite'), usageLog: null, owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  m = Mirror.writer(loadConfig().store);
  m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', REPO, ago(0));
});
afterEach(() => { setConfig(undefined); m.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const url = (n: number, kind: string, anchor = '') => `https://github.com/${REPO}/${kind}/${n}${anchor}`;
function thread(n: number, isPr: boolean) {
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,?,?,?,'open',?,'dev-a',?,?,?,?)`,
    REPO, n, n, Number(isPr), `Thread ${n}`, ago(90), ago(1), url(n, isPr ? 'pull' : 'issues'), m.next());
}
function comment(n: number, id: number, author: string, body: string, at: string, type = 'User') {
  m.run('INSERT INTO comment (id, repo, number, author, author_type, body, created_at, updated_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?,?)',
    id, REPO, n, author, type, body, at, at, url(n, 'issues', `#issuecomment-${id}`), m.next());
}
function review(n: number, id: number, author: string, state: string, body: string, at: string) {
  m.run('INSERT INTO review (id, repo, number, author, state, body, commit_oid, submitted_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?,?)',
    id, REPO, n, author, state, body, 'c1', at, url(n, 'pull', `#pullrequestreview-${id}`), m.next());
}
function onCode(n: number, id: number, reviewId: number, resolved: boolean, body: string, at: string) {
  m.run('INSERT INTO review_comment (id, repo, number, author, body, path, line, review_id, created_at, updated_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    id, REPO, n, 'rev-b', body, 'src/a.ts', id, reviewId, at, at, url(n, 'pull', `#discussion_r${id}`), m.next());
  m.run('INSERT INTO review_thread (node_id, repo, number, resolved, outdated, path, line, first_comment_id, seq) VALUES (?,?,?,?,0,?,?,?,?)', `t${id}`, REPO, n, Number(resolved), 'src/a.ts', id, id, m.next());
}
async function run(...args: string[]) { const out: string[] = []; await main(['owed', '--no-sync', ...args], l => out.push(l), () => {}); return out.join('\n'); }

function reviewedPr() {
  thread(5, true);
  m.run(`INSERT INTO pull (repo, number, author, head_ref, head_sha, draft, state, merged, review_decision, threads_unresolved, detail_at, seq)
    VALUES (?,5,'dev-a','fix','abcdef1234',0,'OPEN',0,'CHANGES_REQUESTED',1,?,?)`, REPO, ago(0), m.next());
  m.run('INSERT INTO pr_commit VALUES (?,?,?,?,?,?,?,?,?)', REPO, 5, 'c1', 0, 'dev-a', ago(80), ago(80), 1, 'first');
  m.run('INSERT INTO review_request VALUES (?,5,?,?)', REPO, 'rev-c', ago(60));
  review(5, 50, 'rev-b', 'CHANGES_REQUESTED', `Please rename it. ${'x'.repeat(200)} The end.`, ago(10));
  onCode(5, 501, 50, false, 'This name is wrong', ago(10));
  onCode(5, 502, 50, true, 'Already settled', ago(10));
  review(5, 51, 'rev-b', 'COMMENTED', 'One more thought', ago(3));
}

it('shows the whole message, only what is still open on the code, what people said since, and where the PR stands', async () => {
  reviewedPr();
  m.run("UPDATE pull SET base_ref='main', checks='FAILURE', mergeable='CONFLICTING'");
  comment(5, 60, 'dev-c', 'Before the review', ago(20));
  comment(5, 61, 'build[bot]', 'Bot noise', ago(2), 'Bot');
  const text = await run('--full');
  expect(text).toContain('The end.');
  expect(text).toMatch(/src\/a\.ts:501 {2}This name is wrong/);
  expect(text).not.toMatch(/Already settled|Bot noise|Before the review/);
  expect(text).toMatch(/since then:\n +3h rev-b: One more thought/);
  // The later comment leaves the request for changes standing.
  expect(text).toMatch(/PR #5 open · CHANGES_REQUESTED · head fix@abcdef1 · 1 unresolved thread · checks failing · conflicts with main · review asked of rev-c · rev-b changes requested 10h ago/);
});

it('with cards named, shows only those and says which are not on the list', async () => {
  reviewedPr();
  thread(6, false);
  comment(6, 70, 'rev-b', '@dev-a which one do you want?', ago(5));
  const text = await run('5', '#7');  // Two of the three: each review round is its own ask.
  expect(text).toMatch(/owes 3 · 2 of them here/);
  expect(text).toContain('Please rename it.');
  expect(text).not.toContain('which one do you want?');
  expect(text).toMatch(/not on the list: 7 /);
  expect(JSON.parse(await run('6', '--json')).owed.map((i: any) => [i.number, i.full.message.body])).toEqual([[6, '@dev-a which one do you want?']]);
});

it('clips the longest messages first to keep the list inside what an agent is shown', async () => {
  for (let n = 10; n < 30; n++) { thread(n, false); comment(n, n * 10, 'rev-b', `@dev-a ${n === 10 ? 'short ask' : 'long ask '.repeat(600)}`, ago(5)); }
  const text = await run('--full');
  expect(text.length).toBeLessThanOrEqual(28_000);
  expect(text).toContain('| @dev-a short ask\n');
  expect(text.match(/\(\+\d+ chars: /g)).toHaveLength(19);
});
