import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { GitHub } from '../../src/mirror/github.js';
import { runProbes } from '../../src/mirror/probes.js';
import type { Probe } from '../../src/mirror/probes.js';

const REPO = 'acme/widgets';
const sha = (n: number) => String(n).padStart(40, 'a');
const compare = (n: number, target: string): Probe => ({ key: `compare:${n}:${target}`, path: `repos/${REPO}/compare/${sha(n)}...${encodeURIComponent(target)}?per_page=1`,
  ok: [200, 404], fields: ['status', 'behind_by'] });
const branch = (name: string): Probe => ({ key: `branch:${name}`, path: `repos/${REPO}/branches/${encodeURIComponent(name)}`, ok: [200, 404], fields: ['name'] });
const PROBES = [compare(1, 'main'), compare(2, 'main'), compare(3, 'release/a'), branch('main'), branch('release/a'), branch('old')];

let dir: string, m: Mirror, heads: Record<string, string>, behind: (n: number, target: string) => number, calls: string[], list: () => Response | undefined;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-branches-'));
  m = Mirror.writer(path.join(dir, 'github.sqlite'));
  heads = { main: sha(900), 'release/a': sha(901) };
  behind = n => n;
  calls = [];
  list = () => undefined;
});
afterEach(() => { m.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const headers = (etag?: string) => ({ 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600), ...(etag ? { etag } : {}) });
const gh = () => new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor: 0, fetch: (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input)), at = decodeURIComponent(url.pathname.replace(`/repos/${REPO}/`, ''));
  if (at.startsWith('git/matching-refs')) {
    calls.push('list');
    const etag = JSON.stringify(JSON.stringify(heads));
    return list() ?? ((init!.headers as Record<string, string>)['If-None-Match'] === etag ? new Response(null, { status: 304, headers: headers() })
      : Response.json(Object.entries(heads).map(([name, oid]) => ({ ref: `refs/heads/${name}`, object: { sha: oid } })), { headers: headers(etag) }));
  }
  calls.push(at.replace(/^compare\/0*a*0*(\d+)\.\.\./, 'compare $1 '));
  const [, from, target] = /^compare\/a*(\d+)\.\.\.(.*)$/.exec(at) ?? [];
  if (target) return Response.json({ status: 'behind', behind_by: behind(Number(from), target) }, { headers: headers() });
  const name = at.slice('branches/'.length);
  return heads[name] ? Response.json({ name, protected: true }, { headers: headers() }) : Response.json({ message: 'Branch not found' }, { status: 404, headers: headers() });
}) as typeof globalThis.fetch });
/** One round with every answer due, and what it asked. */
async function round(probes = PROBES) {
  calls = [];
  m.run("UPDATE probe SET fetched_at='2026-01-01T00:00:00Z'");
  const r = await runProbes(m, gh(), probes, 'acme', Date.now() + 10_000, 100, 60_000, Infinity);
  const stale = m.all<{ key: string }>("SELECT key FROM probe WHERE fetched_at<'2026-01-02'").map(p => p.key);
  return { asked: [...calls].sort(), settled: r.settled, stale };
}
const stored = (key: string) => m.get<{ status: number; data: string }>('SELECT status, data FROM probe WHERE key=?', key);
/** As if every answer was last asked directly this long ago. */
const age = (ms: number) => m.run("UPDATE meta SET value=json_set(value,'$.at',?) WHERE key LIKE 'asked:%'", new Date(Date.now() - ms).toISOString());
const error = () => m.get<{ last_error: string | null }>("SELECT last_error FROM source WHERE key='branch-answers'")?.last_error;

it('asks one question while no branch has moved, and then only what the move could change', async () => {
  expect((await round()).asked).toHaveLength(PROBES.length + 1);
  expect(await round()).toEqual({ asked: ['list'], settled: PROBES.length, stale: [] });

  heads.main = sha(950);
  behind = n => n + 10;
  const moved = await round();
  expect(moved.asked).toEqual(['compare 1 main', 'compare 2 main', 'list']);
  expect(stored('compare:1:main')!.data).toBe('{"status":"behind","behind_by":11}');

  delete heads['release/a'];
  heads.old = sha(902);
  expect((await round()).asked).toEqual(['branches/old', 'branches/release/a', 'compare 3 release/a', 'list']);
  expect([stored('branch:release/a')!.status, stored('branch:old')!.status]).toEqual([404, 200]);
});

it('asks for itself anything that can change with no push, and everything when the list is missing or partial', async () => {
  const whole = { ...branch('main'), fields: undefined };
  await round([...PROBES.slice(0, 3), whole]);
  expect((await round([...PROBES.slice(0, 3), whole])).asked).toEqual(['branches/main', 'list']);
  for (const bad of [() => new Response('oops', { status: 502 }), () => Response.json([], { headers: headers() }),
    () => Response.json([{ ref: 'refs/heads/main', object: { sha: heads.main } }], { headers: { ...headers(), link: '<https://api.github.com/x?page=2>; rel="next"' } })]) {
    list = bad;
    expect((await round()).asked).toHaveLength(PROBES.length + 1);
  }
});

it('goes on checking the list against direct answers, and stops using it when one contradicts it', async () => {
  await round();
  age(3_600_000);
  // Five of the six are asked again, though nothing moved.
  expect(await round()).toMatchObject({ settled: 1, stale: [] });
  expect(error()).toBeNull();

  // The list keeps saying nothing moved while the answers change.
  const stuck = { ...heads };
  age(3_600_000);
  behind = n => n + 10;
  await round();
  expect(heads).toEqual(stuck);
  expect(error()).toMatch(/branch list contradicted \d direct answers \(compare:/);
  const after = await round();
  expect(after.asked).not.toContain('list');
  expect(after.asked).toHaveLength(PROBES.length);

  m.run("UPDATE meta SET value='2026-01-01T00:00:00Z' WHERE key LIKE 'heads_wrong:%'");
  await round();
  expect((await round()).asked).toEqual(['list']);
  expect(error()).toBeNull();
});

it('takes a branch that moved between the list and the answer for what it is', async () => {
  await round();
  age(3_600_000);
  behind = (n, target) => { if (target !== 'main') return n; heads.main = sha(960); return n + 10; };
  await round();
  expect(error()).toBeNull();
  // Not settled on the old commit: asked again next time.
  expect((await round()).asked).toContain('compare 1 main');
});
