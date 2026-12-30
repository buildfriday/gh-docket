import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, setConfig } from '../../src/config.js';
import { main } from '../../src/main.js';
import { Mirror } from '../../src/mirror/store.js';
import { upsertThread, upsertComment, upsertReviewComment } from '../../src/mirror/ingest.js';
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
  m.run("INSERT INTO source(key,caught_up_at) VALUES ('repos',?)", now);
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
  m.run("INSERT INTO review_request VALUES (?,2,'team:maintainers',NULL)", repo);
  const r = await read('pr', 'view', '2', '--json', 'state,id,headRefOid,headRefName,baseRefName,isDraft,mergedAt,reviewDecision,reviews,reviewRequests');
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual({ state: 'MERGED', id: 'P2', headRefOid: 'abc', headRefName: 'topic',
    baseRefName: 'main', isDraft: false, mergedAt: at, reviewDecision: '',
    reviewRequests: [{ __typename: 'Team', slug: 'acme/maintainers' }], reviews: [
      { id: 'R1', state: 'APPROVED', body: 'ok', author: { login: 'dev-a' }, submittedAt: at, commit: { oid: 'abc' } },
    ] });
  expect(r.err).toBe('');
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
  expect((await read('pr', 'view', '2', '--json', 'files', '--json', 'title')).code).toBe(2);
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

// docs.github.com/en/rest/{issues,pulls}/{issues,pulls,comments} and cli/cli pkg/cmd/api/api.go.
const issues = 'repos/' + repo + '/issues/1', pulls = 'repos/' + repo + '/pulls/2';
it('keeps the REST issue id separate from the pull id and returns REST state and refs', async () => {
  pull(true);
  const issueResult = await read('api', '-X', 'GET', '/' + issues, '--paginate');
  expect(issueResult.code).toBe(0);
  expect(JSON.parse(issueResult.out)).toMatchObject({ state: 'open', id: 11, user: { login: 'someone' }, labels: [] });
  const result = await read('api', 'https://api.github.com/' + pulls);
  expect(result.code).toBe(0);
  const pr = JSON.parse(result.out);
  expect(pr).toMatchObject({ state: 'closed', merged: true, merged_at: at, draft: false,
    node_id: 'P2', head: { ref: 'topic', sha: 'abc' }, base: { ref: 'main' } });
  expect(pr).not.toHaveProperty('id');
});

it('does not substitute the issue creation time for the PR creation time', async () => {
  pull();
  const issueRow = await read('api', 'repos/' + repo + '/issues/2');
  expect(JSON.parse(issueRow.out).created_at).toBe('2026-01-01T00:00:00Z');
  expect(JSON.parse((await read('api', pulls)).out)).not.toHaveProperty('created_at');
  for (const args of [['pr', 'view', '2'], ['pr', 'list']]) {
    const r = await read(...args, '--json', 'number,createdAt');
    expect(r.code).toBe(2);
    expect(r.err).toContain('createdAt');
    expect(r.out).toBe('');
  }
});

it('pages by ascending comment id, combining pages unless --slurp is given', async () => {
  for (const id of [3, 1, 2]) comment(id);
  const endpoint = issues + '/comments?per_page=2';
  const page = await read('api', '--paginate', endpoint, '--slurp');
  expect(page.code).toBe(0);
  expect(JSON.parse(page.out)).toMatchObject([[{ id: 1, user: { login: 'helper[bot]' } }, { id: 2 }], [{ id: 3 }]]);
  expect(JSON.parse((await read('api', endpoint + '&page=2')).out)).toMatchObject([{ id: 3 }]);
  expect(JSON.parse((await read('api', endpoint, '--paginate')).out)).toHaveLength(3);
  m.run("DELETE FROM source WHERE key LIKE 'comments-backfill:%'");
  expect((await read('api', endpoint)).err).toContain('comments-backfill');
});

it('uses the review comment feed, even for a PR reconciled for conversation comments', async () => {
  pull();
  m.run('UPDATE thread SET reconciled_at=?', at);
  comment(44, 2);
  upsertReviewComment(m, repo, { id: 55, pull_request_url: '/pulls/2', pull_request_review_id: 6,
    commit_id: 'old-head', original_commit_id: 'original',
    body: 'fix', created_at: at, updated_at: at, path: 'a.ts', line: null, original_line: 9, in_reply_to_id: 54, html_url: 'url' });
  const r = await read('api', pulls + '/comments');
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toMatchObject([{ id: 55, pull_request_review_id: 6, in_reply_to_id: 54, path: 'a.ts' }]);
  expect(JSON.parse(r.out)[0]).not.toHaveProperty('line');
  expect(JSON.parse(r.out)[0].original_commit_id).toBe('original');
  expect(JSON.parse(r.out)[0]).not.toHaveProperty('commit_id');
  const moved = await read('api', pulls + '/comments', '--jq', '.[].commit_id');
  expect(moved.code).toBe(2);
  expect(moved.err).toContain('commit_id');
  m.run("UPDATE source SET done=0 WHERE key LIKE 'review_comments-backfill:%'");
  expect((await read('api', pulls + '/comments')).err).toContain('review_comments-backfill');
});

it('refuses unsupported options and fields, including jq selectors on empty pages', async () => {
  for (const flags of [['--slurp'], ['--paginate', '--slurp', '--jq', '.'], ['--jq', '.[].user.id'],
    ['--jq', '.[] | {body, reactions}'], ['--jq', '.[0]["reactions"]'], ['--jq', 'map(.diff_hunk)']]) {
    const r = await read('api', issues + '/comments', ...flags);
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
    expect(r.err).toContain('gh api ' + issues);
  }
  expect((await read('api', issues + '?unknown=1')).code).toBe(2);
  expect((await read('api', pulls + '/files')).code).toBe(2);
  expect((await read('issue', 'view', '1', '--json', 'author', '-q', '.author.name')).err).toContain('name');
});

it('returns unsupported gh reads to gh on stderr without echoing headers or GraphQL input', async () => {
  for (const args of [['pr', 'diff', '3'], ['run', 'view', '5'], ['issue', 'list'], ['api', 'graphql', '-f', 'query=private'],
    ['api', '--header', 'Authorization: private', issues]]) {
    const r = await read(...args);
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
    expect(r.err).toContain('gh ' + args[0]);
    expect(r.err).not.toContain('private');
  }
});

it.skipIf(spawnSync('jq', ['--version']).status !== 0)('runs jq once over separate pages and keeps raw strings and empty streams', async () => {
  comment(1); comment(2); comment(3);
  const r = await read('api', issues + '/comments?per_page=2', '--paginate', '-q', 'length');
  expect(r.code).toBe(0);
  expect(r.out).toBe('2\n1');
  const q = await read('api', issues + '/comments', '--jq', '.[] | select(.id == 2) | {id, who: .user.login}');
  expect(JSON.parse(q.out)).toEqual({ id: 2, who: 'helper[bot]' });
  expect((await read('api', issues + '/comments', '-q', '.[0] | "\\(.user.login) \\(.body)"')).out)
    .toBe('helper[bot] <!--keep-->\r\ntext');
  expect((await read('issue', 'view', '1', '--json', 'author', '--jq=.author.login')).out).toBe('someone');
  expect((await read('issue', 'view', '1', '--json', 'labels', '--jq', '.labels[].name')).code).toBe(0);
});

it('explains how to get the unfiltered data without jq on PATH', async () => {
  vi.stubEnv('PATH', dir);
  try {
    const r = await read('api', issues, '--jq', '.title');
    expect(r.code).toBe(2);
    expect(r.err).toContain('PATH');
    expect(r.err).toContain('| jq');
  } finally { vi.unstubAllEnvs(); }
});

it('limits search after filtering to issues in scope, with REST search state and coverage', async () => {
  pull();
  const query = ['search', 'issues', 'Thread', '-L', '1', '--json', 'number,title,state'];
  const r = await read(...query);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual([{ number: 1, title: 'Thread 1', state: 'open' }]);
  m.run("DELETE FROM source WHERE key LIKE 'issues-backfill:%'");
  expect((await read(...query, '-R', repo)).err).toContain('issues-backfill');
  expect((await read(...query, '--state=open')).code).toBe(0);
  expect((await read(...query, 'in:comments')).code).toBe(2);
});

// The zero time is what gh 2 prints for closedAt on an open issue; gh issue view prints null.
it('gives search the dates and labels gh does', async () => {
  upsertThread(m, repo, { ...issue({ id: 11, number: 1, updated_at: at }), labels: [{ name: 'ui' }] });
  const r = await read('search', 'issues', 'Thread', '--json', 'number,createdAt,updatedAt,closedAt,labels', '--jq', '.[0] | [.closedAt, .labels[].name]');
  expect(r.err).toBe('');
  expect(JSON.parse(r.out)).toEqual(['0001-01-01T00:00:00Z', 'ui']);
});

// cli/cli pkg/cmd/pr/shared/lister.go includes merged PRs under --state closed.
it('filters PRs before limiting and refuses to certify an empty branch list with missing detail', async () => {
  pull(true);
  const query = ['pr', 'list', '--json', 'number,state,headRefName'];
  expect(JSON.parse((await read(...query)).out)).toEqual([]);
  const r = await read(...query, '--state', 'closed', '-H', 'topic');
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual([{ number: 2, state: 'MERGED', headRefName: 'topic' }]);
  m.run('DELETE FROM pull');
  const incomplete = await read(...query, '--state', 'all', '-B', 'main');
  expect(incomplete.code).toBe(2);
  expect(incomplete.err).toContain('detail');
  expect((await read('pr', 'list', '--json', 'files')).code).toBe(2);
});
