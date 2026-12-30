import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { age } from './common.js';
import type { Run } from './common.js';

export interface Hit {
  kind: 'thread' | 'comment' | 'review_comment' | 'review';
  repo: string; number: number; author: string | null; at: string | null; title: string; snippet: string; url: string;
}

const KINDS = ['thread', 'comment', 'review_comment', 'review'] as const;
const SOURCE: Record<Hit['kind'], string> = {
  thread: 'SELECT repo, number, author, updated_at at, title, body, html_url url FROM thread WHERE id=?',
  comment: `SELECT c.repo, c.number, c.author, c.created_at at, t.title, c.body, c.html_url url
    FROM comment c LEFT JOIN thread t ON t.repo=c.repo AND t.number=c.number WHERE c.id=?`,
  review_comment: `SELECT c.repo, c.number, c.author, c.created_at at, t.title, c.body, c.html_url url
    FROM review_comment c LEFT JOIN thread t ON t.repo=c.repo AND t.number=c.number WHERE c.id=?`,
  review: `SELECT r.repo, r.number, r.author, r.submitted_at at, t.title, r.body, r.html_url url
    FROM review r LEFT JOIN thread t ON t.repo=r.repo AND t.number=r.number WHERE r.id=?`,
};

/**
 * Every bare word becomes a quoted term, so `-`, `:` and `.` inside it are text, not FTS5 syntax.
 * "Quoted phrases", AND/OR/NOT, parentheses and a trailing `*` (prefix) keep their FTS5 meaning.
 */
export function ftsQuery(text: string): string {
  const out: string[] = [];
  for (const m of text.matchAll(/"([^"]*)"|(\()|(\))|(\S+?)(\*?)(?=\s|$|\(|\))/g)) {
    if (m[1] !== undefined) out.push(`"${m[1].replace(/"/g, '""')}"`);
    else if (m[2] || m[3]) out.push(m[2] ?? m[3]);
    else if (/^(AND|OR|NOT)$/.test(m[4])) out.push(m[4]);
    else out.push(`"${m[4].replace(/"/g, '""')}"${m[5]}`);
  }
  return out.join(' ');
}

/** A window of the body around the first query word it contains, with the word marked. */
function snippet(body: string, words: string[], width = 160): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  const lower = flat.toLowerCase();
  let at = -1, len = 0;
  for (const w of words) { const i = lower.indexOf(w); if (i !== -1 && (at === -1 || i < at)) { at = i; len = w.length; } }
  if (at === -1) return flat.slice(0, width);
  const start = Math.max(0, at - Math.floor(width / 3));
  const piece = flat.slice(start, start + width);
  const rel = at - start;
  const cutStart = start > 0 ? '…' : '';
  const cutEnd = start + width < flat.length ? '…' : '';
  // « » rather than ** so the mark never meets markdown bold in the source text.
  return `${cutStart}${piece.slice(0, rel)}«${piece.slice(rel, rel + len)}»${piece.slice(rel + len)}${cutEnd}`;
}

export function searchMirror(m: Mirror, text: string, options: { repo?: string; limit: number }): Hit[] {
  const words = text.toLowerCase().split(/[\s"]+/)
    .map(w => w.replace(/^[(]+|[*)]+$/g, ''))
    .filter(w => w && !['and', 'or', 'not'].includes(w));
  const repo = options.repo?.toLowerCase();
  const hits: Hit[] = [];
  const ranked = m.db.prepare('SELECT rowid FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT ?');
  // Ranked ids first; a repo filter reads further down the ranking.
  const rows = ranked.iterate(ftsQuery(text), options.limit * (repo ? 20 : 1)) as Iterable<{ rowid: number }>;
  for (const row of rows) {
    const kind = KINDS[Number(row.rowid) % 4];
    const r = m.get<any>(SOURCE[kind], Math.floor(Number(row.rowid) / 4));
    if (!r || (repo && r.repo !== repo && !r.repo.endsWith(`/${repo}`))) continue;
    const content = `${kind === 'thread' ? `${r.title ?? ''} ` : ''}${r.body ?? ''}`;
    hits.push({
      kind, repo: r.repo, number: r.number, author: r.author, at: r.at, title: r.title ?? '', snippet: snippet(content, words), url: r.url,
    });
    if (hits.length >= options.limit) break;
  }
  return hits;
}

export function search(config: Config, run: Run, options: { text: string; json: boolean; limit: number; repo?: string }): number {
  if (!options.text.trim()) { run.write('Expected gh-docket search TEXT'); return 1; }
  const m = Mirror.reader(config.store);
  try {
    let hits: Hit[];
    try { hits = searchMirror(m, options.text, options); }
    catch (e) {
      run.problems.push(`search syntax: ${(e as Error).message}`);
      run.write(`gh-docket: search syntax: ${(e as Error).message}`);
      return 1;
    }
    if (options.json) { run.write(JSON.stringify(hits)); return 0; }
    if (!hits.length) { run.write('no matches'); return 0; }
    const now = Date.now();
    for (const h of hits) {
      const ref = `${h.repo === config.defaultRepo ? '' : h.repo.split('/')[1]}#${h.number}`;
      const when = h.at ? age(now - Date.parse(h.at)) : '';
      const kind = h.kind === 'thread' ? '' : ` (${h.kind.replace('_', ' ')})`;
      run.write(`${ref.padEnd(12)} ${when.padStart(4)}  ${h.author ?? '?'}${kind}  ${h.title.slice(0, 70)}`);
      run.write(`    ${h.snippet}`);
      run.write(`    ${h.url}`);
    }
    return 0;
  } finally { m.close(); }
}
