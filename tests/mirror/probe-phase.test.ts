import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { GitHub } from '../../src/mirror/github.js';
import { probePhase, recheckLast } from '../../src/mirror/probe-phase.js';
import { runProbes } from '../../src/mirror/probes.js';
import { loadConfig, resolveConfig } from '../../src/config.js';
import { computeOwed, checkedAt } from '../../src/owed/engine.js';
import { genericKinds } from '../../src/owed/kinds.js';
import type { Loaded } from '../../src/owed/load.js';

const REPO = 'acme/widgets';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const loaded: Loaded = { kinds: genericKinds, seeds: [], agents: { 'dev-a': ['agent-a'] }, bots: [], packs: [], errors: [] };
const ours = [{ content: '+1', user: { login: 'agent-a' } }];

it('rechecks every answer that decides the list, listed or hidden, even past the 40 re-checks a pass allows', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-probe-phase-')); dirs.push(d);
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  const m = Mirror.writer(config.store);
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,20,20,0,'open','Card',?,?,?,?,?)`,
    REPO, 'rev-b', iso(86_400_000), iso(3_600_000), `https://github.com/${REPO}/issues/20`, m.next());
  // 45 mentions we answered with a reaction, checked an hour ago, and one still open, checked 30 minutes ago.
  for (let id = 1; id <= 46; id++) {
    m.run('INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?)',
      id, REPO, 20, 'rev-b', `@dev-a question ${id}`, iso(7_200_000), iso(7_200_000), `https://github.com/${REPO}/issues/20#issuecomment-${id}`, m.next());
    m.run('INSERT INTO probe (key, path, status, data, fetched_at) VALUES (?,?,200,?,?)', `reactions:comment:${id}`,
      `repos/${REPO}/issues/comments/${id}/reactions?per_page=100`, JSON.stringify(id === 46 ? [] : ours), iso(id === 46 ? 1_800_000 : 3_600_000));
  }
  expect(computeOwed(m, config, loaded, 'dev-a').owed.map(i => i.eventId)).toEqual([46]);

  // Since the last check, our reaction moved from the first ask to the open one.
  const calls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    return Response.json(url.pathname.includes('/comments/1/') ? [] : ours, { headers: { etag: `"${url.pathname}"`, 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) } });
  }) as typeof globalThis.fetch;
  const gh = new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch });
  const r = await probePhase(m, gh, config, loaded, { deadline: Date.now() + 10_000, listedFor: 'dev-a' });

  expect(new Set(calls).size).toBe(46);
  expect(r.listedLeft).toBe(0);
  expect(computeOwed(m, config, loaded, 'dev-a').owed.map(i => i.eventId)).toEqual([1]);
  m.close();
});

it('stores only the statuses a probe declares as answers; a 403 is an error and leaves the question unanswered', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-probe-status-')); dirs.push(d);
  const m = Mirror.writer(path.join(d, 'github.sqlite'));
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const headers = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
    if (url.pathname.endsWith('/reactions')) return Response.json({ message: 'Resource not accessible by integration' }, { status: 403, headers });
    return Response.json({ message: 'Branch not found' }, { status: 404, headers });
  }) as typeof globalThis.fetch;
  const gh = new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch });
  // Through the decisive recheck an owed sync runs first, with no budget left for the declared rounds that would
  // otherwise retry an error (live, the pass deadline came first and the error stuck as 'never fetched').
  const declares = [
    { key: 'reactions:comment:7', path: `repos/${REPO}/issues/comments/7/reactions` },
    { key: 'branch:gone', path: `repos/${REPO}/branches/gone`, ok: [200, 404] },
  ];
  const kind = { id: 'reads-both', title: 'Reads both', next: 'look', probes: () => declares,
    run(q: Parameters<typeof loaded.kinds[number]['run']>[0]) { for (const p of declares) q.probe(p.key); return []; } };
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), maxProbes: 0, owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  await probePhase(m, gh, config, { ...loaded, kinds: [kind] }, { deadline: Date.now() + 10_000, listedFor: 'dev-a' });
  expect(m.get('SELECT status, error FROM probe WHERE key=?', 'reactions:comment:7')).toEqual({ status: null, error: 'HTTP 403 Resource not accessible by integration' });
  expect(checkedAt(m, ['reactions:comment:7'])).toBeNull();
  expect(m.get('SELECT status, error FROM probe WHERE key=?', 'branch:gone')).toEqual({ status: 404, error: null });
  expect(checkedAt(m, ['branch:gone'])).not.toBeNull();
  m.close();
});

it("asks what decided the list last time before working it out, once, and then whatever else decides it now", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-probe-last-')); dirs.push(d);
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  const m = Mirror.writer(config.store);
  let asks = ['first'], workedOut = 0, calls: string[] = [];
  const kind = { id: 'reads-asks', title: 'Reads asks', next: 'look',
    // The answer to 'second' names another question.
    probes: () => { workedOut++; return [...asks, ...(m.get("SELECT 1 FROM probe WHERE key='second'") ? ['third'] : [])].map(key => ({ key, path: `repos/${REPO}/${key}`, ok: [404] })); },
    run(q: Parameters<typeof loaded.kinds[number]['run']>[0]) { for (const key of asks) q.probe(key); return []; } };
  const kinds = { ...loaded, kinds: [kind] };
  const fetch = (async (input: string | URL | Request) => {
    calls.push(new URL(String(input)).pathname.replace(`/repos/${REPO}/`, ''));
    return Response.json({ message: 'Not Found' }, { status: 404, headers: { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) } });
  }) as typeof globalThis.fetch;
  const gh = new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch });
  /** The two halves of a scheduled pass, each with what it asked and how often it worked the declared probes out. */
  const pass = async () => {
    m.run("UPDATE probe SET fetched_at='2026-01-01T00:00:00Z'");
    const half = async (run: () => Promise<unknown>) => { calls = []; workedOut = 0; await run(); return { calls: [...calls], workedOut }; };
    return [await half(() => recheckLast(m, gh, config, kinds, ['dev-a'], Date.now() + 10_000)),
      await half(() => probePhase(m, gh, config, kinds, { deadline: Date.now() + 10_000, warmFor: 'dev-a' }))];
  };
  await pass();
  expect(await pass()).toEqual([{ calls: ['first'], workedOut: 0 }, { calls: [], workedOut: 1 }]);
  asks = ['first', 'second'];
  expect((await pass()).map(h => h.calls)).toEqual([['first'], ['second', 'third']]);
  expect((await pass()).map(h => h.calls.sort())).toEqual([['first', 'second'], ['third']]);
  expect(m.all('SELECT key, status, error FROM probe ORDER BY key')).toEqual(['first', 'second', 'third'].map(key => ({ key, status: 404, error: null })));
  m.close();
});

it('stores only the fields a probe declares, for an object answer and for each element of a list answer', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-probe-fields-')); dirs.push(d);
  const m = Mirror.writer(path.join(d, 'github.sqlite'));
  const headers = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) };
  const fetch = (async (input: string | URL | Request) => new URL(String(input)).pathname.includes('/compare/')
    ? Response.json({ status: 'behind', behind_by: 2, files: [{ filename: 'a.ts', patch: 'x'.repeat(5000) }], commits: [{ sha: 'c1' }] }, { headers })
    : Response.json([{ sha: 'c9', commit: { message: 'y'.repeat(5000) } }], { headers })) as typeof globalThis.fetch;
  const gh = new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch });
  await runProbes(m, gh, [
    { key: 'compare', path: `repos/${REPO}/compare/c1...main`, fields: ['status', 'behind_by'] },
    { key: 'head', path: `repos/${REPO}/commits?sha=dev&per_page=1`, fields: ['sha'] },
  ], 'acme', Date.now() + 10_000, 10);
  const stored = (key: string) => m.get<{ data: string; first_data: string }>('SELECT data, first_data FROM probe WHERE key=?', key)!;
  expect(stored('compare')).toEqual({ data: '{"status":"behind","behind_by":2}', first_data: '{"status":"behind","behind_by":2}' });
  expect(stored('head')).toEqual({ data: '[{"sha":"c9"}]', first_data: '[{"sha":"c9"}]' });
  m.close();
});

it("a scheduled pass rechecks the person's decisive answers inside the 10-minute re-check line, and keeps re-checking the rest", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-probe-warm-')); dirs.push(d);
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  const m = Mirror.writer(config.store);
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');
  // Six minutes old is stale to a read (freshness 5 min) but too young for a re-check; the history answer is an hour old.
  m.run('INSERT INTO probe (key, path, status, data, fetched_at) VALUES (?,?,200,?,?)', 'decide', `repos/${REPO}/decide`, '[]', iso(6 * 60_000));
  m.run('INSERT INTO probe (key, path, status, data, fetched_at) VALUES (?,?,200,?,?)', 'history', `repos/${REPO}/history`, '[]', iso(3_600_000));
  const kind = { id: 'reads-two', title: 'Reads two', next: 'look',
    probes: () => [{ key: 'decide', path: `repos/${REPO}/decide` }, { key: 'history', path: `repos/${REPO}/history` }],
    run(q: Parameters<typeof loaded.kinds[number]['run']>[0]) { q.probe('decide'); q.probe('history', { history: true }); return []; } };
  const calls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    calls.push(new URL(String(input)).pathname);
    return Response.json([], { headers: { etag: '"e"', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) } });
  }) as typeof globalThis.fetch;
  const gh = new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch });
  await probePhase(m, gh, config, { ...loaded, kinds: [kind] }, { deadline: Date.now() + 10_000, warmFor: 'dev-a' });
  expect(calls.sort()).toEqual([`/repos/${REPO}/decide`, `/repos/${REPO}/history`]);
  m.close();
});

it("checks every roster member's reactions, not only the configured person's", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-probe-team-')); dirs.push(d);
  const config = resolveConfig({ ...loadConfig(), store: path.join(d, 'github.sqlite'), owed: { ...loadConfig().owed, who: 'dev-a', packs: [] } });
  const m = Mirror.writer(config.store);
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,20,20,0,'open','Card',?,?,?,?,?)`,
    REPO, 'rev-b', iso(86_400_000), iso(3_600_000), `https://github.com/${REPO}/issues/20`, m.next());
  m.run('INSERT INTO comment (id, repo, number, author, body, created_at, updated_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?)',
    77, REPO, 20, 'rev-b', '@dev-c can you look?', iso(7_200_000), iso(7_200_000), `https://github.com/${REPO}/issues/20#issuecomment-77`, m.next());
  const fetch = (async () => Response.json([{ content: '+1', user: { login: 'dev-c' } }], { headers: { etag: '"r"', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) } })) as typeof globalThis.fetch;
  const gh = new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch });
  expect(computeOwed(m, config, loaded, 'dev-c').owed.map(i => i.eventId)).toEqual([77]);
  await probePhase(m, gh, config, loaded, { deadline: Date.now() + 10_000, listedFor: ['dev-a', 'dev-c'] });
  expect(computeOwed(m, config, loaded, 'dev-c').owed).toEqual([]);
  m.close();
});
