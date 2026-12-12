import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Mirror } from '../../src/mirror/store.js';
import { loadConfig, resolveConfig, setConfig } from '../../src/config.js';
import { main } from '../../src/main.js';
import type { Config } from '../../src/config.js';
import { makeRun } from '../../src/cli/common.js';
import { post } from '../../src/cli/post.js';
import type { WriteOptions } from '../../src/cli/post.js';
import { reply } from '../../src/cli/reply.js';
import { ack } from '../../src/cli/ack.js';
import { card } from '../../src/cli/card.js';
import { computeOwed, stableId } from '../../src/owed/engine.js';
import { loadPacks } from '../../src/owed/load.js';
import { WriterLock, lockFile } from '../../src/mirror/lock.js';
import { writeFake } from './fake-writes.js';
import type { FakeComment } from './fake-writes.js';

const REPO = 'acme/widgets';
// Synthetic secrets: each test checks none of them reaches the output.
const READER = 'reader-secret-a1', WRITER = 'writer-secret-b2', OTHER = 'other-secret-c3';
const SECRETS = [READER, WRITER, OTHER];
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const header = (login: string, url: string) => `> [@${login}](${url})\n\n`;

/**
 * One card (#5) with a comment that asks dev-a something, a PR of dev-a's (#6) with a review asking for changes and a
 * review thread (6001, replied to by 6002), and a card handed to agent-a (#8). The mirror and the fake GitHub hold the
 * same things; agent-a writes for dev-a.
 */
function fixture(options: { write?: Config['write'] | null; hiddenFromReader?: string[]; comments?: FakeComment[]; perPage?: number } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-write-')); dirs.push(d);
  process.env.GH_DOCKET_W_READER = READER;
  process.env.GH_DOCKET_W_WRITER = WRITER;
  process.env.GH_DOCKET_W_OTHER = OTHER;
  const base = loadConfig();
  const write = options.write === undefined
    ? { as: 'agent-a', writers: { 'agent-a': { env: 'GH_DOCKET_W_WRITER' }, 'agent-b': { env: 'GH_DOCKET_W_OTHER' } }, gates: [] } : options.write;
  const config = resolveConfig({
    ...base, store: path.join(d, 'github.sqlite'), token: { env: 'GH_DOCKET_W_READER' }, write, defaultRepo: REPO,
    owed: { ...base.owed, who: 'dev-a', agents: { 'dev-a': ['agent-a'] } },
  });
  const m = Mirror.writer(config.store);
  m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', REPO, ago(100));
  for (const f of ['issues', 'comments', 'review_comments', 'assignments']) m.run('INSERT INTO source (key, caught_up_at) VALUES (?,?)', `${f}:${REPO}`, ago(0.01));
  m.run('INSERT INTO source (key, done) VALUES (?,1), (?,1)', `open:${REPO}`, 'assignment-history');
  const thread = (n: number, pr: boolean, author: string, title: string) => m.run(
    `INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,?,?,?,'open',?,?,?,?,?,?)`,
    REPO, n, n, pr ? 1 : 0, title, author, ago(50), ago(5), `https://github.com/${REPO}/${pr ? 'pull' : 'issues'}/${n}`, m.next());
  thread(5, false, 'rev-b', 'The card');
  thread(6, true, 'dev-a', 'The PR');
  thread(8, false, 'rev-b', 'Handed over');
  m.run('INSERT INTO thread_assignee VALUES (?,8,?)', REPO, 'agent-a');
  m.run('INSERT INTO assignment_event (repo, number, event, actor, assignee, at) VALUES (?,8,?,?,?,?)', REPO, 'assigned', 'rev-b', 'agent-a', ago(3));
  m.run(`INSERT INTO pull (repo, number, author, head_sha, draft, state, merged, detail_at, seq) VALUES (?,6,'dev-a','c1',0,'OPEN',0,?,?)`, REPO, ago(1), m.next());
  m.run('INSERT INTO pr_commit VALUES (?,6,?,1,?,?,?,1,?)', REPO, 'c1', 'dev-a', ago(10), ago(10), 'commit c1');
  m.run('INSERT INTO review (id, repo, number, author, state, body, commit_oid, submitted_at, html_url, seq) VALUES (7001,?,6,?,?,?,?,?,?,?)',
    REPO, 'rev-b', 'CHANGES_REQUESTED', 'Please split this', 'c1', ago(4), `https://github.com/${REPO}/pull/6#pullrequestreview-7001`, m.next());
  m.run('INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (1001,?,5,?,?,?,?,?,?)',
    REPO, 'rev-b', '@dev-a can you look at this?', ago(2), ago(2), `https://github.com/${REPO}/issues/5#issuecomment-1001`, m.next());
  for (const [id, reply] of [[6001, null], [6002, 6001]] as const) {
    m.run(`INSERT INTO review_comment (id, repo, number, path, author, body, in_reply_to, created_at, updated_at, html_url, seq) VALUES (?,?,6,'a.ts','rev-c',?,?,?,?,'u',?)`,
      id, REPO, id === 6001 ? '@dev-a why this?' : `note ${id}`, reply, ago(6), ago(6), m.next());
  }
  m.close();
  const fake = writeFake({
    tokens: { [READER]: 'reader-bot', [WRITER]: 'agent-a', [OTHER]: 'someone-else' },
    threads: [{ repo: REPO, number: 5, title: 'The card' }, { repo: REPO, number: 6, title: 'The PR' }, { repo: REPO, number: 8, title: 'Handed over' }],
    comments: options.comments ?? [
      { id: 1001, repo: REPO, number: 5, user: 'rev-b', body: '@dev-a can you look at this?', created_at: ago(2) },
      { id: 6001, repo: REPO, number: 6, user: 'rev-c', body: '@dev-a why this?', created_at: ago(6), review: {} },
      { id: 6002, repo: REPO, number: 6, user: 'rev-c', body: 'note 6002', created_at: ago(6), review: { in_reply_to_id: 6001 } },
    ],
    reviews: [{ id: 7001, repo: REPO, number: 6, user: 'rev-b' }],
    hiddenFromReader: options.hiddenFromReader, perPage: options.perPage,
  });
  const bodyFile = (text: string) => { const f = path.join(d, `body-${Math.random().toString(36).slice(2)}.md`); fs.writeFileSync(f, text); return f; };
  return { config, fake, bodyFile, dir: d };
}

type Verb = typeof post;
async function call(verb: Verb, config: Config, fake: ReturnType<typeof writeFake>, o: Partial<WriteOptions>) {
  const out: string[] = [], logs: string[] = [];
  const code = await verb(config, makeRun(t => { out.push(t); }), { dryRun: false, fetch: fake.fetch, lockWaitMs: 200, log: l => { logs.push(l); }, ...o });
  expect(out).toHaveLength(1);
  for (const s of SECRETS) expect(out.join('') + logs.join('')).not.toContain(s);
  return { code, r: JSON.parse(out[0]), logs };
}
const owedIds = async (config: Config) => {
  const m = Mirror.reader(config.store);
  try { return computeOwed(m, config, await loadPacks(config), 'dev-a').owed.map(stableId); } finally { m.close(); }
};
const ours = (fake: ReturnType<typeof writeFake>) => fake.comments.filter(c => c.user === 'agent-a');

it.each([['--as'], ['--dryrun']])('rejects invalid write options before using the default writer (%s)', async option => {
  const { config, fake, bodyFile } = fixture();
  setConfig(config);
  vi.stubGlobal('fetch', fake.fetch);
  try {
    const lines: string[] = [];
    const code = await main(['post', '5', '--body', bodyFile('Hello'), option], line => lines.push(line));
    expect(fake.calls).toHaveLength(0);
    expect(code).toBe(1);
    expect(JSON.parse(lines.join('\n')).status).toBe('error');
  } finally {
    vi.unstubAllGlobals();
    setConfig(undefined);
  }
});

it('reports a successful response with no object id as uncertain', async () => {
  const { config, fake, bodyFile } = fixture();
  const noId: typeof fetch = async (url, init) => {
    const response = await fake.fetch(url, init);
    return init?.method === 'POST' ? Response.json({}, { status: 201 }) : response;
  };
  const r = await call(post, config, fake, { target: '5', body: bodyFile('Hello'), fetch: noId });
  expect(r).toMatchObject({ code: 4, r: { status: 'uncertain', bodySha256: expect.any(String) } });
  expect(fake.writes()).toBe(1);
});

it('reports the GitHub write separately when the local mirror cannot open its lock', async () => {
  const { config, fake, bodyFile } = fixture();
  fs.mkdirSync(lockFile(config.store));
  const r = await call(post, config, fake, { target: '5', body: bodyFile('Hello') });
  expect(r).toMatchObject({ code: 0, r: { status: 'verified', mirror: 'pending' } });
  expect(fake.writes()).toBe(1);
});

it('posts once, reads it back with the reader and stores it; the same call again finds it and sends nothing', async () => {
  const { config, fake, bodyFile } = fixture();
  // Past a 60 KB clip, with an HTML comment, CRLF line ends and trailing space: GitHub must get it byte for byte.
  const text = `<!-- marker -->\r\nDone in c2.  \r\n\r\n${'z'.repeat(60_000)}\n`;
  const first = await call(post, config, fake, { target: 'widgets#5', body: bodyFile(text) });
  expect(first.code).toBe(0);
  expect(first.r).toMatchObject({ status: 'verified', verb: 'post', actor: 'agent-a', repo: REPO, number: 5, mirror: 'updated' });
  expect(ours(fake).map(c => c.body)).toEqual([text]);
  const m = Mirror.reader(config.store);
  expect(m.get<{ body: string; author: string }>('SELECT body, author FROM comment WHERE id=?', first.r.id)).toEqual({ body: text, author: 'agent-a' });
  m.close();
  const shown: string[] = [];
  await card(config, makeRun(t => { shown.push(t); }), { target: '5', json: true, noSync: true });
  expect(JSON.parse(shown.join('\n')).comments.map((c: { id: number; author: string }) => [c.id, c.author])).toContainEqual([first.r.id, 'agent-a']);

  const again = await call(post, config, fake, { target: 'widgets#5', body: bodyFile(text.replace(/\r\n/g, '\n')) });
  expect(again).toMatchObject({ code: 0, r: { status: 'already', id: first.r.id } });
  expect(fake.writes()).toBe(1);
});

it.each(['after', 'error-after'] as const)('a lost answer (%s the comment landed) exits 4 as uncertain, and the next call finds it instead of posting twice', async drop => {
  const { config, fake, bodyFile } = fixture();
  const text = 'Merged; thanks.';
  fake.state.drop = drop;
  const lost = await call(post, config, fake, { target: '5', body: bodyFile(text) });
  expect(lost.code).toBe(4);
  expect(lost.r).toMatchObject({ status: 'uncertain', bodySha256: createHash('sha256').update(text).digest('hex'), id: null });
  const retry = await call(post, config, fake, { target: '5', body: bodyFile(text) });
  expect(retry.code).toBe(0);
  expect(retry.r.status).toBe('already');
  expect(ours(fake)).toHaveLength(1);
  expect(fake.writes()).toBe(1);
});

it('a lost request that never landed exits 4 too, and the next call posts it once', async () => {
  const { config, fake, bodyFile } = fixture();
  fake.state.drop = 'before';
  expect((await call(post, config, fake, { target: '5', body: bodyFile('Merged.') })).code).toBe(4);
  expect(ours(fake)).toHaveLength(0);
  const retry = await call(post, config, fake, { target: '5', body: bodyFile('Merged.') });
  expect(retry).toMatchObject({ code: 0, r: { status: 'verified' } });
  expect(ours(fake)).toHaveLength(1);
});

it('finds our latest comment on a later page of a long thread before deciding to post', async () => {
  const { config, fake, bodyFile } = fixture({ perPage: 2 });
  await call(post, config, fake, { target: '5', body: bodyFile('Old.') });
  for (const id of [1101, 1102]) fake.comments.push({ id, repo: REPO, number: 5, user: 'rev-b', body: 'More', created_at: ago(0.5) });
  fake.state.drop = 'after';
  expect((await call(post, config, fake, { target: '5', body: bodyFile('New.') })).code).toBe(4);
  // Pages of two: [1001, Old.] [1101, 1102] [New.]
  expect((await call(post, config, fake, { target: '5', body: bodyFile('New.') })).r.status).toBe('already');
  expect(ours(fake).map(c => c.body)).toEqual(['Old.', 'New.']);
});

it.each([
  ['page 2 refused', { page: 2, status: 403, body: { message: 'List unavailable' } }],
  ['page 2 not a list', { page: 2, status: 200, body: { message: 'unexpected' } }],
  ['page 1 not a list', { page: 1, status: 200, body: { message: 'unexpected' } }],
  ['page 2 failing', { page: 2, status: 500, body: { message: 'Server Error' } }],
])('after a lost answer, a retry that can\'t read every page of the thread (%s) posts nothing', async (_, broken) => {
  const { config, fake, bodyFile } = fixture({ perPage: 2 });
  await call(post, config, fake, { target: '5', body: bodyFile('Old.') });
  fake.comments.push({ id: 1101, repo: REPO, number: 5, user: 'rev-b', body: 'More', created_at: ago(0.5) });
  fake.state.drop = 'after';
  expect((await call(post, config, fake, { target: '5', body: bodyFile('New.') })).code).toBe(4);
  // Pages of two: [1001, Old.] [1101, New.]. A check that skips the page it can't read finds "Old." as our latest.
  fake.state.brokenPage = broken;
  const blind = await call(post, config, fake, { target: '5', body: bodyFile('New.') });
  expect({ code: blind.code, status: blind.r.status, writes: fake.writes() }).toEqual({ code: 1, status: 'error', writes: 2 });
  fake.state.brokenPage = null;
  expect((await call(post, config, fake, { target: '5', body: bodyFile('New.') })).r.status).toBe('already');
  expect(ours(fake).map(c => c.body)).toEqual(['Old.', 'New.']);
});

it.each([
  ['ack', `https://github.com/${REPO}/issues/8#issuecomment-1001`, '#5'],
  ['ack', `https://github.com/${REPO}/pull/7#discussion_r6001`, '#6'],
  ['reply', `https://github.com/${REPO}/issues/8#issuecomment-1001`, '#5'],
  ['reply', `https://github.com/${REPO}/pull/7#discussion_r6001`, '#6'],
  ['reply', `https://github.com/${REPO}/pull/7#pullrequestreview-7001`, '#6'],
])('%s refuses %s, whose card number isn\'t the one the comment is on, before sending', async (verb, url, actual) => {
  const { config, fake, bodyFile } = fixture();
  const r = await call(verb === 'ack' ? ack : reply, config, fake, { target: url, body: bodyFile('x') });
  expect({ code: r.code, writes: fake.writes() }).toEqual({ code: 1, writes: 0 });
  expect(r.r.message).toContain(`is on ${actual}`);
});

it('a deliberate repeat after another comment of ours posts again: only our latest comment decides "already"', async () => {
  const { config, fake, bodyFile } = fixture();
  await call(post, config, fake, { target: '5', body: bodyFile('Rebased.') });
  await call(post, config, fake, { target: '5', body: bodyFile('Tests pass.') });
  expect((await call(post, config, fake, { target: '5', body: bodyFile('Rebased.') })).r.status).toBe('verified');
  expect(ours(fake).map(c => c.body)).toEqual(['Rebased.', 'Tests pass.', 'Rebased.']);
});

it('a write that lands but can\'t be read back exits 4 naming the comment, so nobody posts it again blind', async () => {
  const { config, fake, bodyFile } = fixture();
  const write = fake.writes();
  fake.state.failReads = 2; // the reader's read-back and the writer's
  const r = await call(post, config, fake, { target: '5', body: bodyFile('Done.') });
  expect(fake.writes()).toBe(write + 1);
  expect(r.code).toBe(4);
  expect(r.r.status).toBe('uncertain');
  expect(r.r.message).toContain(String(ours(fake)[0].id));
});

it('refuses before sending anything when writes are off, the writer is unknown, or the token is another account\'s', async () => {
  const off = fixture({ write: null });
  const none = await call(post, off.config, off.fake, { target: '5', body: off.bodyFile('x') });
  expect(none).toMatchObject({ code: 2, r: { status: 'refused' } });
  expect(off.fake.calls).toHaveLength(0);

  const { config, fake, bodyFile } = fixture();
  const unknown = await call(post, config, fake, { target: '5', body: bodyFile('x'), as: 'nobody' });
  expect(unknown).toMatchObject({ code: 2, r: { status: 'refused' } });
  expect(fake.calls).toHaveLength(0);

  const wrong = await call(post, config, fake, { target: '5', body: bodyFile('x'), as: 'agent-b' });
  expect(wrong).toMatchObject({ code: 2, r: { status: 'refused' } });
  expect(wrong.r.message).toContain('someone-else');
  expect(fake.calls.map(c => c.path)).toEqual(['/user']);
});

it('takes the text only from a file or stdin, never an empty one', async () => {
  const { config, fake, bodyFile } = fixture();
  expect((await call(post, config, fake, { target: '5' })).code).toBe(1);
  expect((await call(post, config, fake, { target: '5', body: bodyFile(' \n') })).code).toBe(1);
  const piped = await call(post, config, fake, { target: '5', body: '-', readStdin: () => 'From stdin.' });
  expect(piped.r.status).toBe('verified');
  expect(ours(fake).map(c => c.body)).toEqual(['From stdin.']);
});

it('links the original conversation comment, and the ask leaves owed with no sync', async () => {
  const { config, fake, bodyFile } = fixture();
  const ask = `unanswered-mention:${REPO}#5:1001`;
  expect(await owedIds(config)).toContain(ask);
  const r = await call(reply, config, fake, { target: ask, body: bodyFile('Yes, on it.') });
  expect(r).toMatchObject({ code: 0, r: { status: 'verified', mirror: 'updated', target: { type: 'issue-comment', id: 1001 } } });
  expect(ours(fake).map(c => c.body)).toEqual([`${header('rev-b', `https://github.com/${REPO}/issues/5#issuecomment-1001`)}Yes, on it.`]);
  expect(await owedIds(config)).not.toContain(ask);
});

it('replies to a review in the PR\'s conversation, naming the review, and the round leaves owed', async () => {
  const { config, fake, bodyFile } = fixture();
  const round = `review-round:${REPO}#6:7001`;
  expect(await owedIds(config)).toContain(round);
  const r = await call(reply, config, fake, { target: round, body: bodyFile('Split in c2.') });
  expect(r.r).toMatchObject({ status: 'verified', number: 6, target: { type: 'review', id: 7001 } });
  expect(ours(fake).map(c => [c.body, !!c.review])).toEqual([[`${header('rev-b', `https://github.com/${REPO}/pull/6#pullrequestreview-7001`)}Split in c2.`, false]]);
  expect(await owedIds(config)).not.toContain(round);
});

it('replies to a review comment inside its thread, under the thread\'s first comment, with no header', async () => {
  const { config, fake, bodyFile } = fixture();
  const r = await call(reply, config, fake, { target: `https://github.com/${REPO}/pull/6#discussion_r6002`, body: bodyFile('Fixed.') });
  expect(r.r).toMatchObject({ status: 'verified', mirror: 'updated', target: { type: 'review-comment', id: 6002 } });
  expect(ours(fake).map(c => [c.body, c.review?.in_reply_to_id])).toEqual([['Fixed.', 6001]]);
  // In the thread, "already" looks at that thread only.
  expect((await call(reply, config, fake, { target: '6002', body: bodyFile('Fixed.') })).r.status).toBe('already');
});

it('refuses an ambiguous repeat after someone answers in the same review thread', async () => {
  const { config, fake, bodyFile } = fixture({ perPage: 2 });
  const args = { target: '6002', body: bodyFile('Fixed.') };
  const first = await call(reply, config, fake, args);
  const followup = { id: 7002, repo: REPO, number: 6, user: 'rev-c', body: 'Still failing.', created_at: ago(0) };
  fake.comments.push({ ...followup, review: {} });
  expect((await call(reply, config, fake, args)).r.status).toBe('already');
  fake.comments.push({ ...followup, id: 7003, review: { in_reply_to_id: 6001 } });
  expect(await call(reply, config, fake, args)).toMatchObject({
    code: 2, r: { status: 'refused', id: first.r.id, url: first.r.url },
  });
  expect(fake.writes()).toBe(1);
});

it('acks with a +1 on the comment or the card the item is about, and the item leaves owed with no sync', async () => {
  const { config, fake } = fixture();
  const ask = `unanswered-mention:${REPO}#5:1001`;
  const before = await owedIds(config);
  const hand = before.find(id => id.startsWith(`assigned:${REPO}#8:`))!;
  expect(before).toContain(ask);
  const onComment = await call(ack, config, fake, { target: ask });
  expect(onComment).toMatchObject({ code: 0, r: { status: 'verified', mirror: 'updated', target: { type: 'issue-comment', id: 1001 } } });
  expect(fake.reactions.get('issues:1001')?.map(x => [x.user, x.content])).toEqual([['agent-a', '+1']]);
  const onCard = await call(ack, config, fake, { target: hand });
  expect(onCard.r).toMatchObject({ status: 'verified', target: { type: 'thread', id: `${REPO}#8` } });
  expect(fake.reactions.get(`issue:${REPO}#8`)?.map(x => x.content)).toEqual(['+1']);
  const after = await owedIds(config);
  expect(after).not.toContain(ask);
  expect(after).not.toContain(hand);
  // By comment id, or by URL, it is there already.
  expect((await call(ack, config, fake, { target: '1001' })).r.status).toBe('already');
  expect((await call(ack, config, fake, { target: `https://github.com/${REPO}/issues/5#issuecomment-1001` })).r.status).toBe('already');
  expect(fake.writes()).toBe(2);
});

it('acks a review comment on its own reactions, by owed item or by URL', async () => {
  const { config, fake } = fixture();
  const ask = `unanswered-mention:${REPO}#6:6001`;
  expect(await owedIds(config)).toContain(ask);
  const r = await call(ack, config, fake, { target: ask });
  expect(r.r).toMatchObject({ status: 'verified', target: { type: 'review-comment', id: 6001 } });
  expect(fake.reactions.get('pulls:6001')?.map(x => x.content)).toEqual(['+1']);
  expect(await owedIds(config)).not.toContain(ask);
  expect((await call(ack, config, fake, { target: `https://github.com/${REPO}/pull/6#discussion_r6001` })).r.status).toBe('already');
});

it('refuses what the verb can\'t settle: a reaction on a review, a reply to a card, a +1 of ours from before the card was handed over', async () => {
  const { config, fake, bodyFile } = fixture();
  const onReview = await call(ack, config, fake, { target: `review-round:${REPO}#6:7001` });
  expect(onReview).toMatchObject({ code: 2, r: { status: 'refused' } });
  const hand = (await owedIds(config)).find(id => id.startsWith(`assigned:${REPO}#8:`))!;
  expect((await call(reply, config, fake, { target: hand, body: bodyFile('x') })).code).toBe(2);
  fake.reactions.set(`issue:${REPO}#8`, [{ id: 1, user: 'agent-a', content: '+1', created_at: ago(30) }]);
  const stale = await call(ack, config, fake, { target: hand });
  expect(stale).toMatchObject({ code: 2, r: { status: 'refused' } });
  expect(fake.writes()).toBe(0);
});

it('stores nothing when the reader can\'t see the thread, and leaves the mirror to the next sync while it is busy', async () => {
  const hidden = fixture({ hiddenFromReader: [REPO] });
  const r = await call(post, hidden.config, hidden.fake, { target: '5', body: hidden.bodyFile('Private note.') });
  expect(r).toMatchObject({ code: 0, r: { status: 'verified', mirror: 'skipped' } });
  const m = Mirror.reader(hidden.config.store);
  expect(m.get('SELECT id FROM comment WHERE id=?', r.r.id)).toBeUndefined();
  m.close();

  const { config, fake, bodyFile } = fixture();
  const lock = new WriterLock(lockFile(config.store));
  await lock.acquire(1000);
  try {
    const busy = await call(post, config, fake, { target: '5', body: bodyFile('While syncing.') });
    expect(busy).toMatchObject({ code: 0, r: { status: 'verified', mirror: 'pending' } });
    // The reader never read it: only a reader read writes the mirror.
    expect(fake.calls.filter(c => c.as === 'reader-bot')).toHaveLength(0);
  } finally { lock.release(); }
});

it('a dry run passes every check, sends nothing and exits 2', async () => {
  const { config, fake, bodyFile } = fixture();
  const r = await call(post, config, fake, { target: '5', body: bodyFile('x'), dryRun: true });
  expect(r).toMatchObject({ code: 2, r: { status: 'dry-run' } });
  expect(fake.writes()).toBe(0);
});
