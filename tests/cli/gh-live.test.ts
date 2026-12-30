import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isLiveRead } from '../../src/cli/gh-live.js';
import { loadConfig, setConfig } from '../../src/config.js';
import { main } from '../../src/main.js';
import { Mirror } from '../../src/mirror/store.js';
import { upsertThread } from '../../src/mirror/ingest.js';
import { issue } from '../mirror/fake-github.js';

const repo = 'acme/widgets';
let dir: string, m: Mirror;
/** A stand-in for gh that prints what it was asked and where it was aimed. FAKE_GH=fail makes it exit 1 with nothing. */
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'gh-live-'));
  const gh = path.join(dir, 'gh.mjs');
  writeFileSync(gh, `if (process.env.FAKE_GH === 'fail') process.exit(1);
    process.stdout.write(JSON.stringify({ args: process.argv.slice(2), repo: process.env.GH_REPO ?? null })); process.exitCode = Number(process.env.FAKE_GH ?? 0);`);
  setConfig({ ...loadConfig(), defaultRepo: repo, store: path.join(dir, 'test.sqlite'), usageLog: path.join(dir, 'usage.jsonl'),
    liveReads: [process.execPath, gh] });
  m = Mirror.writer(loadConfig().store);
  const now = new Date().toISOString();
  m.run('INSERT INTO repo(name,readable,seen_at) VALUES (?,1,?)', repo, now);
  for (const key of ['issues', 'open']) m.run('INSERT INTO source(key,caught_up_at,done) VALUES (?,?,1)', `${key}:${repo}`, now);
  upsertThread(m, repo, issue({ id: 11, number: 1, updated_at: '2026-06-01T00:00:00Z' }));
});
afterEach(() => { delete process.env.FAKE_GH; setConfig(undefined); m.close(); rmSync(dir, { recursive: true, force: true }); });

async function read(...args: string[]) {
  const out: string[] = [], err: string[] = [], live: Buffer[] = [];
  const code = await main(args, t => out.push(t), t => err.push(t), b => live.push(b));
  const text = Buffer.concat(live).toString();
  return { code, out: out.join('\n'), err: err.join('\n'), live: text ? JSON.parse(text) as { args: string[]; repo: string | null } : null };
}
const lastRow = () => JSON.parse(readFileSync(path.join(dir, 'usage.jsonl'), 'utf8').trim().split('\n').at(-1)!);

it('answers from the mirror when it can, and from gh, with gh\'s output and exit code, when it can\'t', async () => {
  const held = await read('issue', 'view', '1', '--json', 'title');
  expect([held.code, held.out, held.live]).toEqual([0, '{"title":"Thread 1"}', null]);

  const args = ['issue', 'view', '1', '--json', 'title,reactionGroups'];
  const passed = await read(...args);
  expect(passed).toEqual({ code: 0, out: '', err: '', live: { args, repo } });
  expect(lastRow()).toMatchObject({ event: 'passed', exit: 0, why: 'not mirrored: reactionGroups', dataAgeMs: null });

  process.env.FAKE_GH = '8';
  expect((await read('pr', 'checks', '1')).code).toBe(8);
});

it('gives the old answer and says so when gh fails too, and names the command when gh isn\'t there', async () => {
  m.run("UPDATE source SET caught_up_at='2026-01-01T00:00:00Z' WHERE key LIKE 'issues:%'");
  expect((await read('issue', 'view', '1', '--json', 'title')).live).not.toBeNull();
  process.env.FAKE_GH = 'fail';
  const old = await read('issue', 'view', '1', '--json', 'title');
  expect([old.code, old.out]).toEqual([2, '{"title":"Thread 1"}']);
  expect(old.err).toContain('use gh issue view 1');
  setConfig({ ...loadConfig(), liveReads: [path.join(dir, 'missing')] });
  const none = await read('pr', 'diff', '1');
  expect([none.code, none.out]).toEqual([2, '']);
  expect(none.err).toContain('gh pr diff 1');
});

// gh's own defaults are the working directory's repo and all of GitHub.
it('aims gh at the repo and org the mirror would have used, unless the caller chose', async () => {
  expect((await read('search', 'prs', 'login', '--', '-label:bug')).live!.args).toEqual(['search', 'prs', '--owner', 'acme', 'login', '--', '-label:bug']);
  for (const own of [['-R', 'other/one'], ['--owner=other'], ['repo:other/one']]) {
    expect((await read('search', 'prs', 'login', ...own)).live!.args).toEqual(['search', 'prs', 'login', ...own]);
  }
  expect((await read('run', 'list')).live!.repo).toBe(repo);
  expect((await read('pr', 'checks')).live!.repo).toBeNull();
  expect((await read('pr', 'checks', '3')).live!.repo).toBe(repo);
});

it('never hands gh anything that could write', async () => {
  const api = 'repos/acme/widgets/issues/1';
  for (const args of [['issue', 'close', '1'], ['pr', 'merge', '1'], ['pr', 'review', '1', '--approve'], ['run', 'rerun', '5'], ['label', 'create', 'x'],
    ['repo', 'delete', 'x'], ['workflow', 'run', 'x'], ['secret', 'list'], ['api', api, '-f', 'state=closed'], ['api', api, '-fstate=closed'],
    ['api', api, '-X', 'PATCH'], ['api', api, '-XPATCH'], ['api', '-X', 'GET', api, '-X', 'DELETE'], ['api', api, '--method=delete'],
    ['api', api, '-iXDELETE'], ['api', api, '--input', 'body.json'], ['api', api, '--inp', 'body.json'], ['api', '-X', 'GET', api, '-H', 'X-HTTP-Method-Override: DELETE'],
    ['api', 'graphql', '-f', 'query=mutation { x }'], ['api', 'graphql', '-F', 'query=@q.graphql'], ['api', 'graphql'],
    ['api', '/graphql', '-f', 'query={a}', '-f', 'query=mutation { x }']]) {
    expect([args, isLiveRead(args)]).toEqual([args, false]);
    expect((await read(...args)).live).toBeNull();
  }
  for (const args of [['api', api], ['api', '-X', 'GET', 'search/issues', '-f', 'q=login'], ['api', api, '-H', 'Accept: application/vnd.github.raw+json'],
    ['api', 'graphql', '-f', 'query=query($n:Int!){a(n:$n){b}}', '-F', 'n=1', '--jq', '.data'], ['pr', 'diff', '1'], ['release', 'list']]) {
    expect([args, isLiveRead(args)]).toEqual([args, true]);
  }
});
