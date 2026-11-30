import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Mirror } from '../../src/mirror/store.js';
import { upsertComment, upsertThread } from '../../src/mirror/ingest.js';
import { searchMirror } from '../../src/cli/search.js';
import { issue } from './fake-github.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const REPO = 'acme/widgets';
const comment = (id: number, body: string, updated: string) => ({ id, body, user: { login: 'someone', type: 'User' }, created_at: '2026-06-01T00:00:00Z',
  updated_at: updated, html_url: `https://github.com/${REPO}/issues/7#issuecomment-${id}`, issue_url: `https://api.github.com/repos/${REPO}/issues/7` });

it('finds what the mirror holds now: edits replace old text and tombstoned comments drop out', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-docket-search-')); dirs.push(d);
  const m = Mirror.writer(path.join(d, 'github.sqlite'));
  const found = (text: string) => searchMirror(m, text, { limit: 10 }).map(h => `${h.kind}:${h.number}`);
  try {
    m.tx(() => {
      upsertThread(m, REPO, { ...issue({ id: 70, number: 7, updated_at: '2026-06-01T00:00:00Z' }), title: 'Gateway credentials leak into logs' });
      upsertComment(m, REPO, comment(900, 'Rotate the per-account key before the 2026-06 release', '2026-06-01T00:00:00Z'));
    });
    expect(found('gateway')).toEqual(['thread:7']);
    expect(found('rotating keys')).toEqual(['comment:7']);
    // Hyphens and dates are text, not FTS5 operators.
    expect(found('per-account 2026-06')).toEqual(['comment:7']);
    expect(found('"per-account key" release-notes OR 2026-06')).toEqual(['comment:7']);
    expect(found('rot*')).toEqual(['comment:7']);

    m.tx(() => upsertComment(m, REPO, comment(900, 'Superseded by the vault plan', '2026-06-02T00:00:00Z')));
    expect(found('rotate')).toEqual([]);
    expect(found('vault')).toEqual(['comment:7']);

    m.tx(() => m.run('UPDATE comment SET deleted=1, seq=? WHERE id=900', m.next()));
    expect(found('vault')).toEqual([]);
  } finally { m.close(); }
});
