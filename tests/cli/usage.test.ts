import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { callerOf, loggedArgs } from '../../src/cli/common.js';
import { loadConfig, setConfig } from '../../src/config.js';
import { main } from '../../src/main.js';
import { Mirror } from '../../src/mirror/store.js';
import { upsertThread } from '../../src/mirror/ingest.js';
import { issue } from '../mirror/fake-github.js';

const repo = 'acme/widgets';
let dir: string, log: string, m: Mirror;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'usage-'));
  log = path.join(dir, 'usage.jsonl');
  setConfig({ ...loadConfig(), defaultRepo: repo, store: path.join(dir, 'test.sqlite'), usageLog: log });
  m = Mirror.writer(loadConfig().store);
  m.run('INSERT INTO repo(name,readable,seen_at) VALUES (?,1,?)', repo, new Date().toISOString());
  for (const [key, at] of [['issues', new Date()], ['comments', new Date(Date.now() - 3_600_000)]] as const) {
    m.run('INSERT INTO source(key,caught_up_at,done) VALUES (?,?,1)', `${key}:${repo}`, at.toISOString());
  }
  m.run("INSERT INTO source(key,done) VALUES (?,1)", `comments-backfill:${repo}`);
  upsertThread(m, repo, issue({ id: 11, number: 1, updated_at: '2026-06-01T00:00:00Z' }));
});
afterEach(() => { setConfig(undefined); m.close(); rmSync(dir, { recursive: true, force: true }); });

const quiet = () => {};
const rows = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));

it('tells a read it had no answer for from one it answered with old data, and says why for each', async () => {
  await main(['issue', 'view', '1', '--json', 'title'], quiet, quiet);
  await main(['issue', 'view', '1', '--json', 'title,reactionGroups'], quiet, quiet);
  await main(['issue', '1', '--comments'], quiet, quiet);
  await main(['pr', 'checks', '1'], quiet, quiet);
  expect(rows().map(r => [r.args, r.exit, r.event, r.why])).toEqual([
    ['issue view 1 --json title', 0, 'call', undefined],
    ['issue view 1 --json title,reactionGroups', 2, 'refused', 'not mirrored: reactionGroups'],
    ['issue 1 --comments', 2, 'incomplete', 'thread past the freshness window'],
    ['pr checks 1', 2, 'refused', 'unsupported pr checks'],
  ]);
});

it('never logs a header, a form value or a reader token', () => {
  const secret = 'ghp_abc';
  for (const args of [['-H', `Authorization: token ${secret}`], [`-HAuthorization: token ${secret}`], ['--header', secret], [`--header=a: b\n${secret}`],
    ['-f', `body=${secret}`], [`-Fbody=${secret}`], ['--raw-field', secret], [`--field=x=${secret}`], ['--since', secret]]) {
    expect(loggedArgs(['api', 'repos/acme/widgets/issues/1', ...args])).not.toContain('abc');
  }
});

it("names the session that ran it, not the Claude session whose shell a Codex or Antigravity session was started from", () => {
  expect(callerOf({ CLAUDE_CODE_SESSION_ID: 'c1' })).toEqual({ session: 'c1', provider: 'claude' });
  expect(callerOf({ CLAUDE_CODE_SESSION_ID: 'c1', CODEX_THREAD_ID: 'x1' })).toEqual({ session: 'x1', provider: 'codex' });
  expect(callerOf({ CLAUDE_CODE_SESSION_ID: 'c1', ANTIGRAVITY_CONVERSATION_ID: 'g1' })).toEqual({ session: 'g1', provider: 'antigravity' });
  expect(callerOf({})).toEqual({ session: null, provider: null });
});
