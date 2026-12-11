import { readFileSync } from 'node:fs';
import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { repoKey } from '../mirror/ingest.js';
import { parseTarget } from '../cli/tokens.js';
import type { GitHubWriter } from './github-writer.js';

/** What a write verb acts on. `comment` is a comment id the mirror doesn't know the kind of yet (a bare id with --repo). */
export interface Resolved {
  type: 'issue-comment' | 'review-comment' | 'review' | 'thread' | 'comment';
  repo: string; number: number | null; id: number | null;
  /** For a card from an owed item: our reaction counts only after this (when it was handed to us). */
  after: string | null;
  /** The owed item's stable id, when the target came from one. */
  item?: string;
}
export interface Refusal { code: 1 | 2; message: string }

const ITEM_ID = /^[\w.-]+:[\w.-]+\/[\w.-]+#\d+:.+$/;

/**
 * A write target: an owed item's stable id (owed --json), resolved to the comment, review or card it is about; a
 * comment id, looked up in the mirror (or, with --repo, left for the live read to place); or a GitHub URL, with its
 * anchor naming a comment or a review. A bare card reference is a thread.
 */
export async function resolveTarget(config: Config, text: string | undefined, options: { repo?: string; who?: string }): Promise<Resolved | Refusal> {
  const t = (text ?? '').trim();
  if (!t) return { code: 1, message: 'needs a target: an owed item id (owed --json), a comment id or a comment URL' };
  if (ITEM_ID.test(t)) return fromItem(config, t, options.who);
  if (/^[1-9]\d*$/.test(t)) {
    const id = Number(t);
    const m = Mirror.reader(config.store);
    try {
      for (const [table, type] of [['comment', 'issue-comment'], ['review_comment', 'review-comment'], ['review', 'review']] as const) {
        const row = m.get<{ repo: string; number: number }>(`SELECT repo, number FROM ${table} WHERE id=?`, id);
        if (row) return { type, repo: row.repo, number: row.number, id, after: null };
      }
    } finally { m.close(); }
    if (!options.repo) return { code: 1, message: `comment ${id} is not in the mirror; give its URL, or --repo` };
    return { type: 'comment', repo: repoKey(options.repo.includes('/') ? options.repo : `${config.org}/${options.repo}`), number: null, id, after: null };
  }
  let p: ReturnType<typeof parseTarget>;
  try { p = parseTarget(config, t); } catch (e) { return { code: 1, message: (e as Error).message }; }
  if (!p.commentId) return { type: 'thread', repo: p.repo, number: p.number, id: null, after: null };
  const type = p.commentKind === 'review' ? 'review' : p.commentKind === 'review_comment' ? 'review-comment' : 'issue-comment';
  return { type, repo: p.repo, number: p.number, id: p.commentId, after: null };
}

async function fromItem(config: Config, id: string, who: string | undefined): Promise<Resolved | Refusal> {
  const person = who ?? config.owed.who;
  if (!person) return { code: 1, message: 'an owed item id needs --who LOGIN (or owed.who in config)' };
  const { loadPacks } = await import('../owed/load.js');
  const { computeOwed, stableId } = await import('../owed/engine.js');
  const loaded = await loadPacks(config);
  const m = Mirror.reader(config.store);
  let found;
  try {
    const owed = computeOwed(m, config, loaded, person);
    found = [...owed.owed, ...owed.unknown, ...owed.backlog, ...owed.settled].find(i => stableId(i) === id);
  } finally { m.close(); }
  if (!found) return { code: 1, message: `no owed item ${id} for ${person} in the mirror (owed --json lists the ids)` };
  const target = found.target;
  if (!target) {
    const hint = found.kind === 'review-requested' ? ': it wants a review (gh pr review)' : '';
    return { code: 2, message: `nothing gh-docket writes settles this ${found.kind} item${hint}; nothing sent` };
  }
  if (target.type === 'thread') return { type: 'thread', repo: found.repo, number: found.number, id: null, after: found.openedAt, item: id };
  return { type: target.type, repo: found.repo, number: found.number, id: Number(target.id), after: null, item: id };
}

/** A comment as the writer reads it live: its thread, author and page, and for a review comment the thread it sits in. */
export interface LiveComment { type: 'issue-comment' | 'review-comment' | 'review'; repo: string; number: number; id: number; author: string | null; url: string; root: number | null }

const tail = (url: unknown) => Number(String(url ?? '').split('/').pop());

/**
 * Read the target live with the writer's token: it must exist, and its author and URL come from GitHub, not the mirror.
 * A comment of unknown kind is tried as a conversation comment, then as a review comment.
 */
export async function liveComment(writer: GitHubWriter, t: Resolved): Promise<LiveComment | Refusal> {
  if (t.type === 'thread') return { code: 1, message: 'a card is not a comment' };
  const kinds: Array<LiveComment['type']> = t.type === 'comment' ? ['issue-comment', 'review-comment'] : [t.type];
  for (const kind of kinds) {
    const path = kind === 'issue-comment' ? `repos/${t.repo}/issues/comments/${t.id}`
      : kind === 'review-comment' ? `repos/${t.repo}/pulls/comments/${t.id}` : `repos/${t.repo}/pulls/${t.number}/reviews/${t.id}`;
    const r = await writer.get(path);
    if (r.status === 404 && kind !== kinds.at(-1)) continue;
    if (r.status !== 200) return { code: 1, message: `${path}: HTTP ${r.status}${r.status === 404 ? ' (gone, or not readable with the writer\'s token)' : ''}` };
    // Where GitHub says it is: a review read may not check the PR number in its path, so its own link decides.
    const number = kind === 'issue-comment' ? tail(r.data.issue_url) : kind === 'review-comment' ? tail(r.data.pull_request_url)
      : r.data.pull_request_url ? tail(r.data.pull_request_url) : t.number!;
    // A URL with the wrong card number, or a comment whose issue moved: acting on it there isn't what the call named.
    if (t.number !== null && number !== t.number) return { code: 1, message: `${t.repo}: ${kind === 'review' ? 'review' : 'comment'} ${t.id} is on #${number}, not #${t.number}; nothing sent` };
    return {
      type: kind, repo: t.repo, number, id: Number(t.id), author: r.data.user?.login ?? null, url: String(r.data.html_url ?? ''),
      root: kind === 'review-comment' ? Number(r.data.in_reply_to_id ?? t.id) : null,
    };
  }
  return { code: 1, message: `comment ${t.id} not found in ${t.repo}` };
}

/** The text of a write: a file, or stdin with `-`. Never an argument, so it can't leak into argv or shell history. */
export function readBody(spec: string | undefined, readStdin: () => string): { body: string } | Refusal {
  if (!spec) return { code: 1, message: 'needs --body FILE (or --body - for stdin): a write never takes its text as an argument' };
  let text: string;
  try { text = spec === '-' ? readStdin() : readFileSync(spec, 'utf8'); }
  catch { return { code: 1, message: spec === '-' ? 'could not read the body from stdin' : `could not read the body file ${spec}` }; }
  text = text.replace(/^﻿/, '');
  if (!text.trim()) return { code: 1, message: 'the body is empty; nothing sent' };
  return { body: text };
}

/** The thread's title from the mirror, for the gates; null when the mirror doesn't hold it. */
export function mirroredTitle(config: Config, repo: string, number: number): string | null {
  try {
    const m = Mirror.reader(config.store);
    try { return m.get<{ title: string }>('SELECT title FROM thread WHERE repo=? AND number=?', repo, number)?.title ?? null; }
    finally { m.close(); }
  } catch { return null; }
}
