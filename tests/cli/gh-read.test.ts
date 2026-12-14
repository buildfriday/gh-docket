import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, setConfig } from '../../src/config.js';
import { main } from '../../src/main.js';
import { Mirror } from '../../src/mirror/store.js';
import { upsertThread, upsertComment } from '../../src/mirror/ingest.js';
import { issue } from '../mirror/fake-github.js';

const repo = 'acme/widgets';
const at = '2026-06-01T00:00:00Z';
let dir: string, m: Mirror;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'gh-read-'));
  setConfig({ ...loadConfig(), defaultRepo: repo, store: path.join(dir, 'test.sqlite'),
    project: { owner: 'acme', number: 1, statusField: 'Status' } });
  m = Mirror.writer(loadConfig().store);
  const now = new Date().toISOString();
  m.run('INSERT INTO repo(name,readable,seen_at) VALUES (?,1,?)', repo, now);
  for (const source of ['issues', 'comments', 'review_comments', 'open', 'scan', 'detail', 'milestones',
    'issues-backfill', 'comments-backfill', 'review_comments-backfill']) {
    m.run('INSERT INTO source(key,caught_up_at,done) VALUES (?,?,1)', source + ':' + repo, now);
  }
  upsertThread(m, repo, issue({ id: 11, number: 1, updated_at: at }));
});
afterEach(() => {
  setConfig(undefined);
  m.close();
  rmSync(dir, { recursive: true, force: true });
});

async function read(...args: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await main(args, t => out.push(t), (t: string) => err.push(t));
  return { code, out: out.join('\n'), err: err.join('\n') };
}
function pull(merged = false) {
  upsertThread(m, repo, issue({ id: 22, number: 2, updated_at: at, state: merged ? 'closed' : 'open',
    pr: { merged_at: merged ? at : null } }));
  m.run(`INSERT INTO pull(repo,number,node_id,head_ref,head_sha,base_ref,draft,state,merged,merged_at,
    reviews_total,updated_at,detail_at,seq) VALUES (?,2,'P2','topic','abc','main',0,?,?,?,0,?,?,1)`,
    repo, merged ? 'MERGED' : 'OPEN', +merged, merged ? at : null, at, at);
}
function comment(id: number, number = 1) {
  upsertComment(m, repo, { id, body: '<!--keep-->\r\ntext', user: { login: 'helper[bot]', type: 'Bot' },
    issue_url: '/issues/' + number, created_at: at, updated_at: at, html_url: 'https://example.org/' + id });
  m.run('UPDATE thread SET comments=comments+1 WHERE number=?', number);
}

// Synthetic projections of cli/cli api/export_pr.go, queries_issue.go, queries_comments.go and queries_pr_review.go.
it('projects only requested issue fields, preserving Markdown and keeping linked PR comments separate', async () => {
  upsertThread(m, repo, { ...issue({ id: 11, number: 1, updated_at: at, assignees: ['dev-a'], type: 'Task' }),
    labels: [{ name: 'ui' }], body: null });
  m.run("INSERT INTO source(key,caught_up_at,cursor) VALUES ('board',?,?)", at, at);
  m.run("INSERT INTO project_item VALUES ('item',?,1,'Doing',0,?,?,1)", repo, at, at);
  m.run("INSERT INTO link VALUES (?,2,?,1,'closing')", repo, repo);
  pull();
  comment(31); comment(32, 2);
  m.run('UPDATE comment SET deleted=1 WHERE id=31');
  m.run('UPDATE thread SET comments=0 WHERE number=1');
  comment(33);
  const fields = 'author,assignees,labels,body,state,closedAt,comments,projectItems,issueType';
  const r = await read('issue', 'view', '-R', 'ACME/widgets', '1', '--json=' + fields);
  expect(JSON.parse(r.out)).toEqual({ author: { login: 'someone', is_bot: false }, assignees: [{ login: 'dev-a' }],
    labels: [{ name: 'ui' }], body: '', state: 'OPEN', closedAt: null, issueType: { name: 'Task' },
    comments: [{ author: { login: 'helper' }, createdAt: at, url: 'https://example.org/33', body: '<!--keep-->\r\ntext' }],
    projectItems: [{ status: { name: 'Doing' } }] });
  expect(r.code).toBe(2);
  expect(r.err).toContain('board');
  m.run("UPDATE source SET caught_up_at=?,cursor=? WHERE key='board'", new Date().toISOString(), new Date().toISOString());
  expect((await read('issue', 'view', '1', '--json', fields)).code).toBe(0);
});

it('uses MERGED, node ids and nested review commits for PR JSON', async () => {
  pull(true);
  m.run("UPDATE pull SET reviews_total=1");
  m.run("INSERT INTO review VALUES (1,'R1',?,2,'dev-a','User','APPROVED','ok','abc',?,'url',1)", repo, at);
  const r = await read('pr', 'view', '2', '--json', 'state,id,headRefOid,headRefName,baseRefName,isDraft,mergedAt,reviewDecision,reviews');
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual({ state: 'MERGED', id: 'P2', headRefOid: 'abc', headRefName: 'topic',
    baseRefName: 'main', isDraft: false, mergedAt: at, reviewDecision: '', reviews: [
      { id: 'R1', state: 'APPROVED', body: 'ok', author: { login: 'dev-a' }, submittedAt: at, commit: { oid: 'abc' }, url: 'url' },
    ] });
  expect(r.err).toMatch(/data .* old/);
});

it('refuses a missing field, wrong kind, repo or detail without passing partial JSON as success', async () => {
  pull();
  m.run('DELETE FROM pull');
  for (const [target, fields, why] of [['2', 'title,files,additions', 'files'], ['1', 'title', 'PR'],
    ['2', 'isDraft', 'detail'], ['3', 'number', '#3']]) {
    const r = await read('pr', 'view', target, '--json', fields);
    expect(r.code).toBe(2);
    expect(r.err).toContain(why);
    expect(r.err).toContain('gh pr view ' + target + ' --json ' + fields);
    expect(r.out).toBe('');
  }
  expect((await read('issue', 'view', '1', '--repo=acme/other', '--json', 'title')).code).toBe(2);
  expect((await read('pr', 'view', '2', '--json', 'title')).code).toBe(0);
  expect((await read('issue', 'view', '1')).out).toContain('Thread 1');
});

it('checks the exact feeds read even when the requested array is empty', async () => {
  pull();
  m.run("UPDATE source SET last_error='failed' WHERE key LIKE 'scan:%'");
  expect((await read('pr', 'view', '2', '--json', 'title')).code).toBe(0);
  expect((await read('pr', 'view', '2', '--json', 'headRefOid')).err).toContain('scan:' + repo);
  m.run('UPDATE thread SET comments=1');
  const r = await read('issue', 'view', '1', '--json', 'comments');
  expect(r.code).toBe(2);
  expect(r.err).toContain('comments');
  expect(JSON.parse(r.out)).toEqual({ comments: [] });
  m.run("UPDATE source SET caught_up_at=? WHERE key LIKE 'issues:%'", at);
  expect((await read('issue', 'view', '1', '--json', 'state')).err).toContain('stale: issues:' + repo);
});
