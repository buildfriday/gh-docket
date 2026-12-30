import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import type { Config } from '../../src/config.js';
import { makeRun } from '../../src/cli/common.js';
import { post } from '../../src/cli/post.js';
import type { WriteOptions } from '../../src/cli/post.js';
import { ack } from '../../src/cli/ack.js';
import { writeFake } from './fake-writes.js';

const REPO = 'acme/widgets';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/**
 * One gate script, told what to do by its arguments: record its input to a file, then allow, refuse (exit 2), crash
 * (exit 1), hang, or refuse only after the write. It writes a line to stderr each time, and a lot to stdout.
 */
const GATE = `
const fs = require('fs');
const [mode, record] = process.argv.slice(2);
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { input += c; });
process.stdin.on('end', () => {
  const data = JSON.parse(input);
  fs.appendFileSync(record, JSON.stringify(data) + '\\n');
  process.stdout.write('x'.repeat(200000));
  process.stderr.write('gate saw ' + data.phase + '\\n');
  if (mode === 'hang') return setTimeout(() => {}, 60000);
  if (mode === 'refuse') process.exit(2);
  if (mode === 'crash') process.exit(1);
  if (mode === 'refuse-after' && data.phase === 'after') process.exit(2);
  process.exit(0);
});`;

function fixture(gates: (script: string, record: string) => string[][]) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-gates-')); dirs.push(d);
  const script = path.join(d, 'gate.cjs'), record = path.join(d, 'seen.jsonl');
  fs.writeFileSync(script, GATE);
  process.env.GH_DOCKET_G_READER = 'reader-secret-g1';
  process.env.GH_DOCKET_G_WRITER = 'writer-secret-g2';
  const config = resolveConfig({
    ...loadConfig(), store: path.join(d, 'github.sqlite'), token: { env: 'GH_DOCKET_G_READER' }, defaultRepo: REPO,
    write: { as: 'agent-a', writers: { 'agent-a': { env: 'GH_DOCKET_G_WRITER' } }, gates: gates(script, record) },
  });
  const m = Mirror.writer(config.store);
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,5,5,0,'open','The card','rev-b','2026-06-01T00:00:00Z','2026-06-01T00:00:00Z','u',?)`, REPO, m.next());
  m.close();
  const fake = writeFake({
    tokens: { 'reader-secret-g1': 'reader-bot', 'writer-secret-g2': 'agent-a' },
    threads: [{ repo: REPO, number: 5, title: 'The card' }],
    comments: [{ id: 1001, repo: REPO, number: 5, user: 'rev-b', body: 'Ask', created_at: '2026-06-01T00:00:00Z' }],
  });
  const seen = () => fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  const bodyFile = (text: string) => { const f = path.join(d, 'body.md'); fs.writeFileSync(f, text); return f; };
  return { config, fake, seen, bodyFile, script };
}
async function call(verb: typeof post, config: Config, fake: ReturnType<typeof writeFake>, o: Partial<WriteOptions>) {
  const out: string[] = [], logs: string[] = [];
  const code = await verb(config, makeRun(t => { out.push(t); }), { dryRun: false, fetch: fake.fetch, lockWaitMs: 200, log: l => { logs.push(l); }, ...o });
  return { code, r: JSON.parse(out.join('\n')), logs };
}
const node = process.execPath;

it('hands each gate the write as JSON on stdin, before and after, with the text exactly as sent', async () => {
  const { config, fake, seen, bodyFile } = fixture((s, rec) => [[node, s, 'allow', rec]]);
  const text = `Ünïcode — "quotes" <!-- x -->\r\n${'y'.repeat(60_000)}`;
  const r = await call(post, config, fake, { target: '5', body: bodyFile(text) });
  expect(r.code).toBe(0);
  const [before, after] = seen();
  expect(before).toEqual({
    phase: 'before', tool: 'gh-docket', kind: 'comment-new', repo: REPO, number: 5, commentId: null, actor: 'agent-a',
    before: null, after: text, title: 'The card', dryRun: false,
  });
  expect(after).toEqual({ ...before, phase: 'after', result: { status: 'verified', id: r.r.id, url: r.r.url } });
  expect(r.r.gates.map((g: { phase: string; ok: boolean }) => [g.phase, g.ok])).toEqual([['before', true], ['after', true]]);
  expect(r.logs.filter(l => /gate saw (before|after)/.test(l))).toHaveLength(2);
});

it('a reaction reaches the gates as kind "reaction" on its comment', async () => {
  const { config, fake, seen } = fixture((s, rec) => [[node, s, 'allow', rec]]);
  expect((await call(ack, config, fake, { target: `https://github.com/${REPO}/issues/5#issuecomment-1001` })).code).toBe(0);
  expect(seen()[0]).toMatchObject({ phase: 'before', kind: 'reaction', commentId: 1001, before: null, after: '+1' });
});

it('a gate that refuses, crashes, hangs or can\'t start stops the write, named, with nothing sent', async () => {
  const cases: Array<[(s: string, rec: string) => string[][], RegExp]> = [
    [(s, rec) => [[node, s, 'allow', rec], [node, s, 'refuse', rec]], /refused: gate saw before/],
    [(s, rec) => [[node, s, 'crash', rec]], /exited 1/],
    [(s, rec) => [[node, s, 'hang', rec]], /no answer in/],
    [() => [[path.join(os.tmpdir(), 'no-such-gate.cmd')]], /could not start .*no-such-gate\.cmd.*first element must be a real executable/],
  ];
  for (const [gates, message] of cases) {
    const { config, fake, bodyFile } = fixture(gates);
    const r = await call(post, config, fake, { target: '5', body: bodyFile('x'), gateTimeoutMs: message.source === 'no answer in' ? 1500 : 20_000 });
    expect({ code: r.code, status: r.r.status, message: message.test(r.r.message) ? 'named' : r.r.message }).toEqual({ code: 2, status: 'refused', message: 'named' });
    expect(fake.writes()).toBe(0);
  }
});

it('a gate failing after the write is a warning carrying its input: the write stands and exits 0', async () => {
  const { config, fake, bodyFile } = fixture((s, rec) => [[node, s, 'refuse-after', rec]]);
  const r = await call(post, config, fake, { target: '5', body: bodyFile('Done.') });
  expect(r).toMatchObject({ code: 0, r: { status: 'verified' } });
  const failed = r.r.gates.find((g: { ok: boolean }) => !g.ok);
  expect(failed).toMatchObject({ phase: 'after', code: 2, input: { phase: 'after', after: 'Done.' } });
  expect(r.logs.some(l => l.startsWith('warning: after-gate'))).toBe(true);
});

it('a dry run still asks the gates, saying it is one', async () => {
  const { config, fake, seen, bodyFile } = fixture((s, rec) => [[node, s, 'allow', rec]]);
  expect((await call(post, config, fake, { target: '5', body: bodyFile('x'), dryRun: true })).code).toBe(2);
  expect(seen().map(i => [i.phase, i.dryRun])).toEqual([['before', true]]);
  expect(fake.writes()).toBe(0);
});
