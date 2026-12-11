import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Mirror } from '../src/mirror/store.js';
import { loadConfig, resolveConfig } from '../src/config.js';
import { computeOwed } from '../src/owed/engine.js';
import { loadPacks } from '../src/owed/load.js';
import { makeQuery } from '../src/owed/query.js';

const REPO = 'acme/widgets';
const NOW = Date.parse('2026-06-10T12:00:00Z');
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString().replace('.000Z', 'Z');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function fixture() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-example-')); dirs.push(d);
  const base = loadConfig();
  const pack = fileURLToPath(new URL('../examples/merge-ready.mjs', import.meta.url));
  const config = resolveConfig({ ...base, store: path.join(d, 'github.sqlite'), owed: { ...base.owed, packs: [pack] } });
  const m = Mirror.writer(config.store);
  m.run('INSERT INTO repo (name, readable, seen_at) VALUES (?,1,?)', REPO, ago(240));
  const sources = ['issues', 'comments', 'review_comments', 'assignments'].map(f => `${f}:${REPO}`).concat(['threads', `scan:${REPO}`, `detail:${REPO}`, 'probes']);
  for (const key of sources) m.run('INSERT INTO source (key, caught_up_at, last_success) VALUES (?,?,?)', key, ago(0.01), ago(0.01));
  m.run('INSERT INTO source (key, done) VALUES (?,1), (?,1)', `open:${REPO}`, 'assignment-history');
  return { config, m };
}

function pr(m: Mirror, n: number, author: string, decision: string | null, reviews: Array<[string, string, number]>, behindBy?: number) {
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,?,?,1,'open',?,?,?,?,?,?)`,
    REPO, n, n, `PR ${n}`, author, ago(200), ago(1), `https://github.com/${REPO}/pull/${n}`, m.next());
  m.run(`INSERT INTO pull (repo, number, author, head_sha, base_ref, draft, state, merged, review_decision, detail_at, seq) VALUES (?,?,?,?,'main',0,'OPEN',0,?,?,?)`,
    REPO, n, author, `head${n}`, decision, ago(0.01), m.next());
  reviews.forEach(([reviewer, state, hoursAgo], i) => m.run(
    'INSERT INTO review (id, repo, number, author, state, body, commit_oid, submitted_at, html_url, seq) VALUES (?,?,?,?,?,?,?,?,?,?)',
    n * 100 + i, REPO, n, reviewer, state, '', `head${n}`, ago(hoursAgo), `https://github.com/${REPO}/pull/${n}#pullrequestreview-${n * 100 + i}`, m.next()));
  if (behindBy === undefined) return;
  const data = JSON.stringify({ status: behindBy ? 'diverged' : 'ahead', behind_by: behindBy });
  m.run('INSERT INTO probe (key, path, status, data, fetched_at, first_status, first_data, first_at) VALUES (?,?,200,?,?,200,?,?)',
    `merge-ready:compare:${REPO}#${n}@head${n}`, `repos/${REPO}/compare/main...head${n}?per_page=1`, data, ago(0.01), data, ago(0.01));
}

it('the example pack lists an approved PR once: update the branch when the base moved on, else merge', async () => {
  const { config, m } = fixture();
  pr(m, 1, 'dev-a', 'APPROVED', [['rev-b', 'APPROVED', 48]], 3);
  pr(m, 2, 'dev-a', 'APPROVED', [['rev-b', 'APPROVED', 48]], 0);
  pr(m, 3, 'dev-a', 'APPROVED', [['rev-b', 'APPROVED', 2]], 0);                                    // approved too recently
  pr(m, 4, 'rev-b', 'APPROVED', [['dev-a', 'APPROVED', 48]], 0);                                   // someone else's
  pr(m, 5, 'dev-a', null, [['rev-b', 'APPROVED', 72], ['rev-c', 'CHANGES_REQUESTED', 48]], 0);     // a reviewer still wants changes
  pr(m, 6, 'dev-a', null, [['rev-b', 'APPROVED', 48]], 0);                                         // no required reviews: no decision
  const loaded = await loadPacks(config);
  expect(loaded.errors).toEqual([]);

  const mine = (r: ReturnType<typeof computeOwed>) =>
    r.owed.filter(i => i.kind === 'behind-base' || i.kind === 'approved-unmerged').map(i => `${i.number} ${i.next}: ${i.why}`).sort();
  const r = computeOwed(m, config, loaded, 'dev-a', NOW);
  expect(mine(r)).toEqual([
    '1 update the branch: approved by rev-b; main is 3 commits ahead',
    '2 merge: approved by rev-b, not merged',
    '6 merge: approved by rev-b, not merged',
  ]);
  expect(r.coverage.ok).toBe(true);

  // The compares it declares: one per approved PR, scoped to the org, keeping only what run() reads.
  const behindBase = loaded.kinds.find(k => k.id === 'behind-base')!;
  const probes = behindBase.probes!(makeQuery(m, { who: 'dev-a', us: new Set(['dev-a']), bots: [], settings: {}, now: NOW }));
  expect(probes.map(p => [p.path, p.fields])).toEqual([1, 2, 6].map(n => [`repos/${REPO}/compare/main...head${n}?per_page=1`, ['status', 'behind_by']]));

  // A compare never answered keeps nothing off the list silently: the merge item stays, and coverage says why it can't be sure.
  m.run('DELETE FROM probe WHERE key = ?', `merge-ready:compare:${REPO}#2@head2`);
  const unsure = computeOwed(m, config, loaded, 'dev-a', NOW);
  m.close();
  expect(mine(unsure)).toContain('2 merge: approved by rev-b, not merged');
  expect(unsure.coverage.ok).toBe(false);
  expect(unsure.coverage.problems.join('\n')).toMatch(/never fetched/);
});
