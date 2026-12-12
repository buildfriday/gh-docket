import { createHash } from 'node:crypto';
import type { Config } from '../config.js';
import { CredentialError } from '../token.js';
import { GitHub, GitHubError, QuotaError } from '../mirror/github.js';
import { Mirror } from '../mirror/store.js';
import { WriterLock, LockTimeout, lockFile } from '../mirror/lock.js';
import { upsertComment, upsertReviewComment } from '../mirror/ingest.js';
import { storeProbeAnswer } from '../mirror/probes.js';
import type { Probe } from '../mirror/probes.js';
import { GitHubWriter, WriteUncertain, WrongAccount } from './github-writer.js';
import { gatesBefore, gatesAfter, refusal } from './gates.js';
import type { GateInput, WriteResult } from './types.js';

/** One write verb's run: who it writes as, with which client, and the knobs tests turn. */
export interface WriteSession {
  config: Config;
  actor: string;
  writer: GitHubWriter;
  dryRun: boolean;
  fetch?: typeof globalThis.fetch;
  /** How long a write waits for the mirror's writer lock before leaving the mirror to the next sync. */
  lockWaitMs: number;
  gateTimeoutMs?: number;
  /** Gate stderr and warnings: never stdout, which holds the one JSON object. */
  log: (line: string) => void;
}

export interface Outcome { code: number; result: WriteResult }

/**
 * Who the write goes out as: `--as`, else `write.as`, and only a configured writer. Exit 2 when writes aren't configured
 * or the login isn't a writer: nothing is sent. The token isn't read here; the first request reads it.
 */
export function openSession(
  config: Config, verb: WriteResult['verb'], options: { as?: string; dryRun?: boolean; fetch?: typeof globalThis.fetch; lockWaitMs?: number; gateTimeoutMs?: number; log?: (line: string) => void },
): WriteSession | Outcome {
  const refused = (message: string): Outcome => ({ code: 2, result: base(verb, null, { status: 'refused', message }) });
  if (!config.write) return refused('writes are not configured: add a write block to the config (docs/writes.md)');
  const actor = options.as ?? config.write.as;
  const source = Object.entries(config.write.writers).find(([login]) => login.toLowerCase() === actor.toLowerCase());
  if (!source) return refused(`${actor} is not a configured writer (write.writers: ${Object.keys(config.write.writers).join(', ') || 'none'}); nothing sent`);
  return {
    config, actor: source[0], dryRun: !!options.dryRun, fetch: options.fetch, lockWaitMs: options.lockWaitMs ?? 10_000,
    gateTimeoutMs: options.gateTimeoutMs, log: options.log ?? (line => { process.stderr.write(line + '\n'); }),
    writer: new GitHubWriter({ token: source[1], login: source[0], fetch: options.fetch }),
  };
}

export function base(verb: WriteResult['verb'], actor: string | null, patch: Partial<WriteResult> = {}): WriteResult {
  return { status: 'error', verb, actor, repo: null, number: null, id: null, url: null, mirror: null, gates: [], ...patch };
}

/** GitHub keeps a body as sent, but a line-ending or trailing-space difference must never make a second post. */
export const sameText = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '') === (b ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '');

/** Check the writer's token before anything is read or sent: an Outcome when the call can't go on. */
export async function checkActor(s: WriteSession, result: WriteResult): Promise<Outcome | null> {
  try { await s.writer.verify(); return null; }
  catch (e) { return failed(result, e); }
}

/** An exception as the verb's outcome: a refusal (2) before anything was sent, an error (1) otherwise. */
export function failed(result: WriteResult, e: unknown): Outcome {
  if (e instanceof WrongAccount) return { code: 2, result: { ...result, status: 'refused', message: e.message } };
  if (e instanceof QuotaError) return { code: 1, result: { ...result, status: 'error', message: `${e.message}; retry after ${e.retryAt}` } };
  if (e instanceof CredentialError || e instanceof GitHubError) return { code: 1, result: { ...result, status: 'error', message: e.message } };
  throw e;
}

/**
 * Every page of a list the writer can read, newest page first, until `want` finds an entry. "Not found" must mean every
 * page was read: a page that fails, isn't a list, or can't be located leaves the answer unknown, and it throws, so the
 * write is never sent on a guess. Only a first page GitHub refuses comes back as its status, for the caller to name.
 */
async function findLatest(writer: GitHubWriter, firstPath: string, want: (x: any) => boolean): Promise<{ status: number; found: any | null }> {
  const unknown = (why: string) => new GitHubError(`${firstPath.replace(/\?.*$/, '')}: ${why}, so whether this is there already is unknown; nothing sent`);
  const read = async (page: number) => {
    try { return await writer.get(page === 1 ? firstPath : `${firstPath}&page=${page}`); }
    catch (e) { if (e instanceof QuotaError) throw e; throw unknown(`page ${page} failed (${(e as Error).message})`); }
  };
  const first = await read(1);
  if (first.status !== 200) return { status: first.status, found: null };
  const lastLink = /<([^>]+)>;\s*rel="last"/.exec(first.link ?? '')?.[1];
  let last = 1;
  try { if (lastLink) last = Number(new URL(lastLink).searchParams.get('page')); } catch { last = NaN; }
  if ((!lastLink && /rel="next"/.test(first.link ?? '')) || !Number.isSafeInteger(last) || last < 1) throw unknown('its last page isn\'t named');
  for (let page = last; page >= 1; page--) {
    const r = page === 1 ? first : await read(page);
    if (r.status !== 200 || !Array.isArray(r.data)) throw unknown(`page ${page} answered ${r.status === 200 ? 'with no list' : `HTTP ${r.status}`}`);
    for (let i = r.data.length - 1; i >= 0; i--) if (want(r.data[i])) return { status: 200, found: r.data[i] };
  }
  return { status: 200, found: null };
}

type ReadBack = { verified: boolean; mirror: WriteResult['mirror']; message?: string };

/**
 * Read the written object back. The mirror is written only from reads with the reader's token: under the writer lock,
 * the reader fetches it and the feeds' own upserts store it, so their newer-wins checks apply. When the reader can't
 * see it, the writer's read verifies and nothing is stored; when the lock stays busy, the next sync stores it.
 */
async function readBack(s: WriteSession, path: string, matches: (data: any) => boolean, store: (m: Mirror, data: any, etag: string | null) => void): Promise<ReadBack> {
  const byWriter = async (mirror: 'pending' | 'skipped', why: string): Promise<ReadBack> => {
    try {
      const r = await s.writer.get(path);
      return r.status === 200 && matches(r.data) ? { verified: true, mirror, message: why }
        : { verified: false, mirror: null, message: `read back HTTP ${r.status}${r.status === 200 ? ', not what was sent' : ''}` };
    } catch (e) { return { verified: false, mirror: null, message: `read back failed: ${(e as Error).message}` }; }
  };
  const lock = new WriterLock(lockFile(s.config.store));
  try { await lock.acquire(s.lockWaitMs); }
  catch (e) {
    if (e instanceof LockTimeout) return byWriter('pending', 'the mirror is busy; the next sync stores it');
    return byWriter('pending', `could not lock the mirror: ${(e as Error).message}`);
  }
  try {
    const reader = new GitHub({ token: s.config.token, reader: s.config.reader, floor: 0, fetch: s.fetch });
    let r: { status: number; data: any; etag: string | null };
    try { await reader.verify(); r = await reader.get(path); }
    catch (e) {
      if (e instanceof QuotaError) throw e;
      if (e instanceof GitHubError || e instanceof CredentialError) return byWriter('pending', `the reader's read failed (${e.message}); the next sync stores it`);
      throw e;
    }
    if (r.status === 404 || r.status === 403) return byWriter('skipped', 'the reader can\'t see it, so the mirror doesn\'t hold it');
    if (r.status !== 200 || !matches(r.data)) return { verified: false, mirror: null, message: `read back HTTP ${r.status}${r.status === 200 ? ', not what was sent' : ''}` };
    const m = Mirror.writer(s.config.store);
    try { m.tx(() => store(m, r!.data, r!.etag)); } finally { m.close(); }
    return { verified: true, mirror: 'updated' };
  } catch (e) {
    return byWriter('pending', `could not update the mirror: ${(e as Error).message}`);
  } finally { lock.release(); }
}

/** Run the "before" gates; an Outcome when one refuses, or when it is a dry run. */
async function before(s: WriteSession, result: WriteResult, input: GateInput): Promise<Outcome | null> {
  const { refused, runs } = await gatesBefore(s.config.write!.gates, input, s.gateTimeoutMs);
  result.gates.push(...runs);
  for (const run of runs) if (run.stderr.trim()) s.log(`${run.gate.join(' ')}: ${run.stderr.trim()}`);
  if (refused) return { code: 2, result: { ...result, status: 'refused', message: `${refusal(refused)}; nothing sent` } };
  if (s.dryRun) return { code: 2, result: { ...result, status: 'dry-run', message: 'dry run: every check passed; nothing sent' } };
  return null;
}

async function after(s: WriteSession, result: WriteResult, input: GateInput): Promise<void> {
  const runs = await gatesAfter(s.config.write!.gates, { ...input, phase: 'after', result: { status: result.status, id: result.id, url: result.url } }, s.gateTimeoutMs);
  result.gates.push(...runs);
  for (const run of runs) {
    if (run.stderr.trim()) s.log(`${run.gate.join(' ')}: ${run.stderr.trim()}`);
    if (!run.ok) s.log(`warning: after-gate ${refusal(run)}`);
  }
}

export interface CommentPlan {
  verb: 'post' | 'reply'; repo: string; number: number; title: string | null; body: string;
  /** Where the comment lands: the conversation, or the review thread under this top-level review comment. */
  thread: { type: 'conversation' } | { type: 'review-thread'; root: number };
  replyTo?: { id: number; author: string | null; url: string };
  target?: WriteResult['target'];
}

/**
 * A new comment, by the cycle in docs/writes.md. "Already" is decided against our latest comment on that thread only:
 * the same text there means the comment exists (a lost answer's write landed, or the call ran twice), while a
 * deliberate repeat after something else of ours still posts.
 */
export async function commentCycle(s: WriteSession, plan: CommentPlan): Promise<Outcome> {
  const { repo, number, body } = plan;
  const result = base(plan.verb, s.actor, { repo, number, target: plan.target ?? null });
  const stop = await checkActor(s, result);
  if (stop) return stop;
  const review = plan.thread.type === 'review-thread' ? plan.thread.root : null;
  let newerReply = false;
  const latestByWriter = (c: any) => {
    if (review !== null && c.id !== review && c.in_reply_to_id !== review) return false;
    if (String(c?.user?.login ?? '').toLowerCase() === s.actor.toLowerCase()) return true;
    // findLatest visits newest first. Only a later comment in this thread makes the intent ambiguous.
    newerReply = true;
    return false;
  };
  const listPath = review === null ? `repos/${repo}/issues/${number}/comments?per_page=100` : `repos/${repo}/pulls/${number}/comments?per_page=100`;
  const onePath = (id: number) => review === null ? `repos/${repo}/issues/comments/${id}` : `repos/${repo}/pulls/comments/${id}`;
  const store = (m: Mirror, data: any) => review === null ? upsertComment(m, repo, data) : upsertReviewComment(m, repo, data);
  const matches = (id: number) => (data: any) => data?.id === id && sameText(data.body, body);
  try {
    const live = await findLatest(s.writer, listPath, latestByWriter);
    if (live.status === 404) return { code: 1, result: { ...result, message: `${repo}#${number} is not readable with the writer's token` } };
    if (live.status !== 200) return { code: 1, result: { ...result, message: `reading the thread: HTTP ${live.status}` } };
    if (live.found && sameText(live.found.body, body)) {
      const id = Number(live.found.id);
      if (newerReply) {
        return { code: 2, result: { ...result, status: 'refused', id, url: live.found.html_url ?? null,
          message: `comment ${id} already has this text and someone has replied since. Check the thread. For a new reply, say what changed. Nothing sent` } };
      }
      const back = await readBack(s, onePath(id), matches(id), store);
      return { code: 0, result: { ...result, status: 'already', id, url: live.found.html_url ?? null, mirror: back.verified ? back.mirror : 'pending',
        message: 'our latest comment on this thread is this text already; nothing sent' } };
    }
  } catch (e) { return failed(result, e); }

  const input: GateInput = {
    phase: 'before', tool: 'gh-docket', kind: 'comment-new', repo, number, commentId: null, actor: s.actor, before: null, after: body,
    title: plan.title, dryRun: s.dryRun, ...(plan.replyTo ? { replyTo: plan.replyTo } : {}),
  };
  const refused = await before(s, result, input);
  if (refused) return refused;

  const sendPath = review === null ? `repos/${repo}/issues/${number}/comments` : `repos/${repo}/pulls/${number}/comments/${review}/replies`;
  let id: number;
  try {
    const r = await s.writer.send('POST', sendPath, { body });
    if (r.status !== 201 || !Number.isFinite(Number(r.data?.id))) {
      return { code: 1, result: { ...result, message: `GitHub refused it: HTTP ${r.status}${r.data?.message ? ` ${String(r.data.message).slice(0, 200)}` : ''}` } };
    }
    id = Number(r.data.id);
    result.id = id; result.url = r.data.html_url ?? null;
  } catch (e) {
    if (e instanceof WriteUncertain) {
      return { code: 4, result: { ...result, status: 'uncertain', bodySha256: createHash('sha256').update(body).digest('hex'),
        message: `${e.message}: check ${repo}#${number} for this comment before retrying. A later comment from ${s.actor} can hide it from the duplicate check` } };
    }
    return failed(result, e);
  }
  const back = await readBack(s, onePath(id), matches(id), store);
  if (!back.verified) {
    return { code: 4, result: { ...result, status: 'uncertain', message: `comment ${id} was created but not verified (${back.message}); check it before any retry` } };
  }
  Object.assign(result, { status: 'verified', mirror: back.mirror, ...(back.message ? { message: back.message } : {}) });
  await after(s, result, input);
  return { code: 0, result };
}

export interface ReactionPlan {
  repo: string; number: number; title: string | null;
  /** The comment reacted to, or null for the issue itself. */
  comment: { id: number; kind: 'comment' | 'review_comment' } | null;
  /** A reaction of ours from before this time says nothing about the ask (a card handed over after it). */
  after: string | null;
  /** The probe owed reads for this reaction, stored from the reader's read-back. */
  probe: Probe;
  target?: WriteResult['target'];
}

const CONTENT = '+1';

/** A 👍 that settles an ask, by the same cycle; GitHub keeps one reaction of a kind per account. */
export async function reactionCycle(s: WriteSession, plan: ReactionPlan): Promise<Outcome> {
  const { repo, number, comment } = plan;
  const result = base('ack', s.actor, { repo, number, target: plan.target ?? null });
  const stop = await checkActor(s, result);
  if (stop) return stop;
  const listPath = comment ? `repos/${repo}/${comment.kind === 'comment' ? 'issues' : 'pulls'}/comments/${comment.id}/reactions?per_page=100`
    : `repos/${repo}/issues/${number}/reactions?per_page=100`;
  const ours = (r: any) => String(r?.user?.login ?? '').toLowerCase() === s.actor.toLowerCase() && r.content === CONTENT;
  const counts = (r: any) => ours(r) && (!plan.after || String(r.created_at ?? '') > plan.after);
  const store = (m: Mirror, data: any, etag: string | null) => storeProbeAnswer(m, plan.probe, { status: 200, data, etag }, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
  const matches = (data: any) => Array.isArray(data) && data.some(counts);
  try {
    const live = await findLatest(s.writer, listPath, ours);
    if (live.status !== 200) return { code: 1, result: { ...result, message: `reading its reactions: HTTP ${live.status}${live.status === 404 ? ' (gone, or not readable with the writer\'s token)' : ''}` } };
    if (live.found) {
      if (!counts(live.found)) {
        return { code: 2, result: { ...result, status: 'refused',
          message: `our ${CONTENT} here is from ${live.found.created_at}, before the ask (${plan.after}), and GitHub keeps one per account; reply instead. Nothing sent` } };
      }
      const back = await readBack(s, plan.probe.path, matches, store);
      return { code: 0, result: { ...result, status: 'already', id: Number(live.found.id), url: null, mirror: back.verified ? back.mirror : 'pending',
        message: `our ${CONTENT} is there already; nothing sent` } };
    }
  } catch (e) { return failed(result, e); }

  const input: GateInput = {
    phase: 'before', tool: 'gh-docket', kind: 'reaction', repo, number, commentId: comment?.id ?? null, actor: s.actor,
    before: null, after: CONTENT, title: plan.title, dryRun: s.dryRun,
  };
  const refused = await before(s, result, input);
  if (refused) return refused;
  try {
    const r = await s.writer.send('POST', listPath.replace(/\?.*$/, ''), { content: CONTENT });
    if ((r.status !== 201 && r.status !== 200) || !Number.isFinite(Number(r.data?.id))) {
      return { code: 1, result: { ...result, message: `GitHub refused it: HTTP ${r.status}${r.data?.message ? ` ${String(r.data.message).slice(0, 200)}` : ''}` } };
    }
    result.id = Number(r.data.id);
  } catch (e) {
    if (e instanceof WriteUncertain) {
      return { code: 4, result: { ...result, status: 'uncertain', message: `${e.message}: the reaction may exist. Run the same call again: it sends nothing if it is there` } };
    }
    return failed(result, e);
  }
  const back = await readBack(s, plan.probe.path, matches, store);
  if (!back.verified) {
    return { code: 4, result: { ...result, status: 'uncertain', message: `reaction ${result.id} was created but not verified (${back.message}); check it before any retry` } };
  }
  Object.assign(result, { status: 'verified', mirror: back.mirror, ...(back.message ? { message: back.message } : {}) });
  await after(s, result, input);
  return { code: 0, result };
}
