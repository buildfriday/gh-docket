import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { GitHub } from '../../src/mirror/github.js';
import { walk, ensureSource, headFeeds } from '../../src/mirror/feeds.js';
import { fakeGitHub, at } from './fake-github.js';
import type { FakeRow } from './fake-github.js';

const dirs: string[] = [];
const store = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-walk-')); dirs.push(d); return Mirror.writer(path.join(d, 'github.sqlite')); };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const client = (fetch: typeof globalThis.fetch, floor = 0) => new GitHub({ token: () => 'fixture', reader: 'reader-bot', floor, fetch });
const base = '2026-06-01T00:00:00Z';
const rowsAt = (n: number, step = 1): FakeRow[] => Array.from({ length: n }, (_, i) => ({ id: 1000 + i, number: i + 1, updated_at: at(base, i * step) }));
const titles = (m: Mirror) => new Map(m.all<{ number: number; title: string }>('SELECT number, title FROM thread').map(r => [r.number, r.title]));

describe.each([true, false])('window walk (since inclusive: %s)', inclusive => {
  it('keeps every row when rows are edited while the walk is in progress', async () => {
    const m = store();
    const gh = fakeGitHub({ issues: rowsAt(350), inclusive, beforeList: (count, rows) => {
      // After the first page: edit a row already read and one not yet reached; both move to the end.
      if (count === 2) {
        rows[4] = { ...rows[4], updated_at: at(base, 1000), title: 'edited behind the cursor' };
        rows[249] = { ...rows[249], updated_at: at(base, 1001), title: 'edited ahead of the cursor' };
      }
    } });
    const [feed] = headFeeds(m, 'acme/widgets');
    ensureSource(m, feed.key, { cursor: null });
    const r = await walk(m, client(gh.fetch), feed, Date.now() + 10_000);
    expect(r.caughtUp).toBe(true);
    const t = titles(m);
    expect(t.size).toBe(350);
    expect(t.get(5)).toBe('edited behind the cursor');
    expect(t.get(250)).toBe('edited ahead of the cursor');
    // Every request was page 1 of a since window: no deep pagination.
    expect(gh.calls.filter(c => c.includes('/issues?')).every(c => c.endsWith('page=1'))).toBe(true);
    m.close();
  });

  it('pages within one busy second instead of looping', async () => {
    const m = store();
    const busy: FakeRow[] = [...rowsAt(10), ...Array.from({ length: 230 }, (_, i) => ({ id: 5000 + i, number: 100 + i, updated_at: at(base, 50) })), ...rowsAt(5).map((r, i) => ({ ...r, id: 9000 + i, number: 900 + i, updated_at: at(base, 60 + i) }))];
    const gh = fakeGitHub({ issues: busy, inclusive });
    const [feed] = headFeeds(m, 'acme/widgets');
    ensureSource(m, feed.key, { cursor: null });
    const r = await walk(m, client(gh.fetch), feed, Date.now() + 10_000);
    expect(r.caughtUp).toBe(true);
    expect(titles(m).size).toBe(245);
    expect(gh.calls.length).toBeLessThan(20);
    m.close();
  });

  it('loses no row of a busy second when an edit moves one out of it between pages', async () => {
    // The reviewer's sequence: 101 rows at T and one at T+2. After the first 100 at T are read, row 1 is edited
    // to T+3, so row 101 shifts into the page already read; page 2 then shows only newer rows.
    const m = store();
    const busy: FakeRow[] = [...Array.from({ length: 101 }, (_, i) => ({ id: 1000 + i, number: i + 1, updated_at: at(base, 0) })), { id: 2000, number: 102, updated_at: at(base, 2) }];
    let edited = false;
    const gh = fakeGitHub({ issues: busy, inclusive, beforeList: (_count, rows) => {
      const url = gh.calls.at(-1) ?? '';
      if (!edited && url.endsWith('page=2')) { edited = true; rows[0] = { ...rows[0], updated_at: at(base, 3), title: 'edited out of the busy second' }; }
    } });
    const [feed] = headFeeds(m, 'acme/widgets');
    ensureSource(m, feed.key, { cursor: null });
    const r = await walk(m, client(gh.fetch), feed, Date.now() + 10_000);
    expect(edited).toBe(true);
    expect(r.caughtUp).toBe(true);
    const t = titles(m);
    expect(t.size).toBe(102);
    expect(t.get(1)).toBe('edited out of the busy second');
    m.close();
  });

  it('reads every row of a smaller-page feed: a full page of 30 is not the end', async () => {
    const m = store();
    const gh = fakeGitHub({ issues: rowsAt(100), inclusive });
    const [head] = headFeeds(m, 'acme/widgets');
    const feed = { ...head, key: 'issues-small:acme/widgets', perPage: 30, url: (s: string, p: number) => head.url(s, p).replace('per_page=100', 'per_page=30') };
    ensureSource(m, feed.key, { cursor: null, target: at(base, 10_000) });
    const r = await walk(m, client(gh.fetch), feed, Date.now() + 10_000);
    expect(r.caughtUp).toBe(true);
    expect(titles(m).size).toBe(100);
    m.close();
  });
});

describe('quiet repos and the quota floor', () => {
  it('costs a 304 on a quiet repo, and a change is read on the next pass', async () => {
    const m = store();
    const gh = fakeGitHub({ issues: rowsAt(30) });
    const [feed] = headFeeds(m, 'acme/widgets');
    ensureSource(m, feed.key, { cursor: null });
    const c = client(gh.fetch);
    await walk(m, c, feed, Date.now() + 10_000);
    await walk(m, c, feed, Date.now() + 10_000); // settles on the steady-state URL
    const before = m.sequence();
    const calls = gh.calls.length;
    expect((await walk(m, c, feed, Date.now() + 10_000)).changed).toBe(0);
    expect(gh.calls.length - calls).toBe(1);
    expect(m.sequence()).toBe(before);
    gh.rows.push({ id: 7777, number: 77, updated_at: at(base, 500), title: 'new' });
    await walk(m, c, feed, Date.now() + 10_000);
    expect(titles(m).get(77)).toBe('new');
    m.close();
  });

  it('stops before reading when the quota is under the floor', async () => {
    const m = store();
    const gh = fakeGitHub({ issues: rowsAt(5), remaining: 1500 });
    const c = client(gh.fetch, 2000);
    await c.limits();
    const [feed] = headFeeds(m, 'acme/widgets');
    ensureSource(m, feed.key, { cursor: null });
    await expect(walk(m, c, feed, Date.now() + 10_000)).rejects.toThrow(/floor/);
    expect(gh.calls.filter(u => u.includes('/issues'))).toEqual([]);
    m.close();
  });
});
