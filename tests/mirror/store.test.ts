import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';

const REPO = 'acme/widgets';
const T = '2026-06-01T00:00:00Z';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const file = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-store-')); dirs.push(d); return path.join(d, 'github.sqlite'); };

it('migrates a store at schema 5: rows stay with no milestone or type yet, and only the open seed runs again', () => {
  const f = file();
  const m = Mirror.writer(f);
  m.run(`INSERT INTO thread (repo, number, id, is_pr, state, title, author, created_at, updated_at, html_url, seq) VALUES (?,5,5,0,'open','Card','rev-b',?,?,'u',?)`, REPO, T, T, m.next());
  m.run('INSERT INTO source (key, cursor, page, done) VALUES (?,?,1,1), (?,?,1,0)', `open:${REPO}`, T, `issues:${REPO}`, T);
  m.run("INSERT INTO pull (repo, number, head_sha, state, seq) VALUES (?,6,'h1','OPEN',?)", REPO, m.next());
  // Schema 5 is this schema without the three thread columns and the two pull ones.
  m.db.exec(`ALTER TABLE thread DROP COLUMN milestone_number; ALTER TABLE thread DROP COLUMN milestone_title;
    ALTER TABLE thread DROP COLUMN issue_type; ALTER TABLE pull DROP COLUMN checks; ALTER TABLE pull DROP COLUMN mergeable;
    UPDATE meta SET value='5' WHERE key='schema';`);
  m.close();
  expect(() => Mirror.reader(f)).toThrow('Mirror schema 5 is not 7; run gh-docket sync to migrate');
  Mirror.writer(f).close();
  const r = Mirror.reader(f);
  expect(r.meta('schema')).toBe('7');
  expect(r.all('SELECT number, head_sha, checks, mergeable FROM pull')).toEqual([{ number: 6, head_sha: 'h1', checks: null, mergeable: null }]);
  expect(r.all('SELECT number, title, milestone_number, milestone_title, issue_type FROM thread'))
    .toEqual([{ number: 5, title: 'Card', milestone_number: null, milestone_title: null, issue_type: null }]);
  expect(r.all('SELECT key, cursor, done FROM source ORDER BY key'))
    .toEqual([{ key: `issues:${REPO}`, cursor: T, done: 0 }, { key: `open:${REPO}`, cursor: null, done: 0 }]);
  r.close();
});
