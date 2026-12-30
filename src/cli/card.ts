import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { reconcile } from '../mirror/reconcile.js';
import type { ReconcileResult } from '../mirror/reconcile.js';
import { encodeToken, decodeToken, parseTarget, cardRef } from './tokens.js';
import { commentsComplete } from './issue.js';
import { ensureFresh, feedAgeMs } from './fresh.js';
import { age } from './common.js';
import { invokedName } from './help.js';
import type { Run } from './common.js';
import { cardProblems, day, milestoneOf, milestonesSeeded, prHealth, shortRef } from './reads.js';

export const clean = (s: string | null | undefined) => (s ?? '')
  .replace(/\r/g, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim();
/** A clipped body ends with the command that prints it whole. */
export const clip = (s: string, n: number, whole: string) => s.length <= n ? s : `${s.slice(0, n)}… (+${s.length - n} chars: ${whole})`;
export const oneLine = (s: string) => s.replace(/\s+/g, ' ');
/** A body under a heading line: every line indented, so a multi-line body stays inside its PR's section. */
export const indent = (s: string, pad: string) => s.split('\n').map(line => line ? pad + line : line).join('\n');

/** Everything about one card (or PR) and the threads linked to it, as one read. */
export function cardData(m: Mirror, config: Config, repo: string, number: number, after = -1) {
  const thread = m.get<any>('SELECT * FROM thread WHERE repo=? AND number=?', repo, number);
  if (!thread) throw new Error(`${repo}#${number} is not in the mirror yet; --refresh reads it from GitHub`);
  const refs = new Map<string, { repo: string; number: number }>([[`${repo}#${number}`, { repo, number }]]);
  const linked = thread.is_pr
    ? m.all<any>('SELECT issue_repo repo, issue_number number FROM link WHERE pr_repo=? AND pr_number=?', repo, number)
    : m.all<any>('SELECT pr_repo repo, pr_number number FROM link WHERE issue_repo=? AND issue_number=?', repo, number);
  for (const r of linked) refs.set(`${r.repo}#${r.number}`, r);
  const threads = [...refs.values()]
    .map(r => m.get<any>('SELECT * FROM thread WHERE repo=? AND number=?', r.repo, r.number))
    .filter(Boolean);
  const labels = (r: any) =>
    m.all<{ name: string }>('SELECT name FROM thread_label WHERE repo=? AND number=?', r.repo, r.number).map(x => x.name);
  const assignees = (r: any) =>
    m.all<{ login: string }>('SELECT login FROM thread_assignee WHERE repo=? AND number=?', r.repo, r.number).map(x => x.login);
  const status = (r: any) =>
    m.get<{ status: string }>('SELECT status FROM project_item WHERE repo=? AND number=? AND archived=0 ORDER BY updated_at DESC', r.repo, r.number)?.status ?? null;
  const card = (t: any) => ({
    repo: t.repo, number: t.number, isPr: !!t.is_pr, title: t.title, state: t.state, stateReason: t.state_reason,
    author: t.author, url: t.html_url,
    createdAt: t.created_at, updatedAt: t.updated_at, closedAt: t.closed_at, mergedAt: t.merged_at,
    labels: labels(t), assignees: assignees(t), status: status(t),
    milestone: milestoneOf(t, milestonesSeeded(m, t.repo)), issueType: (t.issue_type ?? null) as string | null,
    body: t.seq > after ? t.body : undefined, commentsComplete: commentsComplete(m, t.repo, t), changed: t.seq > after,
  });
  const prs = threads.filter(t => t.is_pr).map(t => {
    const p = m.get<any>('SELECT * FROM pull WHERE repo=? AND number=?', t.repo, t.number);
    const reviews = m.all<any>('SELECT * FROM review WHERE repo=? AND number=? AND seq>? ORDER BY submitted_at', t.repo, t.number, after);
    const rcs = m.all<any>('SELECT * FROM review_comment WHERE repo=? AND number=? AND deleted=0 ORDER BY created_at', t.repo, t.number);
    const byRoot = new Map<number, any[]>();
    for (const c of rcs) { const root = c.in_reply_to ?? c.id; (byRoot.get(root) ?? byRoot.set(root, []).get(root)!).push(c); }
    const threadComments = (th: any): any[] => byRoot.get(th.first_comment_id) ?? [];
    // A reply bumps its comment's sequence, not the thread's: a thread is new to the token when either moved.
    const openThreads = m.all<any>('SELECT * FROM review_thread WHERE repo=? AND number=? AND resolved=0', t.repo, t.number)
      .filter(th => th.seq > after || threadComments(th).some(c => c.seq > after))
      .map(th => {
        const list = threadComments(th);
        const first = list[0], last = list.at(-1);
        return {
          path: th.path, line: th.line, outdated: !!th.outdated, comments: list.length,
          first: first ? { id: first.id as number, author: first.author, at: first.created_at, body: clean(first.body) } : null,
          last: last ? { author: last.author, at: last.created_at } : null,
          replies: list.slice(1).map(c => ({ author: c.author, at: c.created_at, body: clean(c.body) })),
          url: first?.html_url ?? null,
        };
      });
    const commits = m.all<any>('SELECT * FROM pr_commit WHERE repo=? AND number=? ORDER BY position DESC LIMIT 5', t.repo, t.number);
    const requested = m.all<{ reviewer: string }>('SELECT reviewer FROM review_request WHERE repo=? AND number=?', t.repo, t.number);
    return {
      ...card(t),
      headRef: p?.head_ref ?? null, headSha: p?.head_sha ?? null, baseRef: p?.base_ref ?? null, draft: !!p?.draft,
      reviewDecision: p?.review_decision ?? null, detailAt: p?.detail_at ?? null, requested: requested.map(r => r.reviewer),
      reviews: reviews.map(r => ({
        id: r.id as number, author: r.author, state: r.state, at: r.submitted_at, commit: r.commit_oid,
        onHead: !!p?.head_sha && r.commit_oid === p.head_sha, body: clean(r.body), url: r.html_url,
      })),
      openThreads, threadsUnresolved: p?.threads_unresolved ?? null, checks: (p?.checks ?? null) as string | null, mergeable: (p?.mergeable ?? null) as string | null,
      commits: commits.map(c => ({ oid: c.oid, at: c.committed_at, author: c.author, merge: c.parents > 1, headline: c.headline })),
    };
  });
  const commentsOn = (t: any) =>
    m.all<any>('SELECT * FROM comment WHERE repo=? AND number=? AND seq>? AND deleted=0', t.repo, t.number, after).map(c => ({
      on: `${t.repo}#${t.number}`, id: c.id, author: c.author, at: c.created_at,
      edited: c.updated_at !== c.created_at ? c.updated_at : null, body: clean(c.body), url: c.html_url,
    }));
  const comments = threads.flatMap(commentsOn).sort((a, b) => a.at.localeCompare(b.at));
  const removedFrom = (t: any) =>
    m.all<any>('SELECT id FROM comment WHERE repo=? AND number=? AND seq>? AND deleted=1', t.repo, t.number, after).map(c => c.id);
  const removed = after >= 0 ? threads.flatMap(removedFrom) : [];
  // The board moves the mirror has seen, oldest first; `at` is the board item's last change when the move was seen.
  const columnHistory = m.all<{ from_status: string | null; to_status: string | null; item_updated_at: string | null }>(
    'SELECT from_status, to_status, item_updated_at FROM status_change WHERE repo=? AND number=? ORDER BY observed_at, rowid', repo, number)
    .map(r => ({ from: r.from_status, to: r.to_status, at: r.item_updated_at }));
  return { card: card(thread), linked: threads.filter(t => t !== threads[0] && !t.is_pr).map(card), prs, comments, removed, columnHistory };
}

type CardData = ReturnType<typeof cardData>;

const milestoneText = (m: CardData['card']['milestone']) =>
  m === 'unknown' ? ' · milestone unknown' : m ? ` · milestone ${m.title}` : '';

/**
 * The text form, a line or block per entry: the card (or what changed since the token), each PR, then the comments. `full`
 * prints every body whole; otherwise the card's own body stops at `bodyMax` and only the last `commentMax` comments show.
 */
function cardText(config: Config, data: CardData, after: number, full: boolean, bodyMax: number, commentMax: number): string[] {
  const out: string[] = [];
  const c = data.card;
  const ref = (r: { repo: string; number: number }) => shortRef(config, r);
  const boardStatus = c.status ? ` · ${c.status}` : '';
  const name = invokedName();
  const onPr = (p: { repo: string; number: number }, anchor: string) => `${name} comment https://github.com/${p.repo}/pull/${p.number}#${anchor}`;
  const elsewhere = c.repo === config.defaultRepo?.toLowerCase() ? '' : ` -R ${c.repo}`;
  const wholeBody = `${name} ${c.isPr ? 'pr' : 'issue'} view ${c.number}${elsewhere} --json body --jq .body`;
  if (after < 0) {
    const reason = c.stateReason ? ` (${c.stateReason})` : '';
    const assignees = c.assignees.join(', ') || 'none';
    const type = c.issueType ? ` · type ${c.issueType}` : '';
    const labels = c.labels.length ? ` · labels ${c.labels.join(', ')}` : '';
    const linkedCard = (l: CardData['linked'][number]) => `${ref(l)} ${l.state}${l.status ? ` ${l.status}` : ''}`;
    out.push(`${c.repo}#${c.number}  ${c.title}`);
    out.push(`${c.isPr ? 'PR' : 'card'} ${c.state}${reason}${boardStatus} · by ${c.author} · assignees ${assignees}${milestoneText(c.milestone)}${type}${labels}`);
    out.push(`created ${day(c.createdAt)} · updated ${age(Date.now() - Date.parse(c.updatedAt))} ago · ${c.url}`);
    if (data.columnHistory.length) {
      const first = data.columnHistory[0];
      const moves = data.columnHistory.map(h => `${h.to ?? 'no status'} ${day(h.at)}`).join(' → ');
      out.push(`column history: ${first.from ? `${first.from} → ` : ''}${moves}`);
    }
    if (data.linked.length) out.push(`cards: ${data.linked.map(linkedCard).join(' · ')}`);
    out.push('');
    out.push(clip(clean(c.body), bodyMax, wholeBody) || '(no body)');
  } else {
    const update = c.changed ? ` · card updated: ${c.state}${boardStatus}` : '';
    out.push(`${c.repo}#${c.number} changes since token${update}`);
    if (c.changed) { out.push(''); out.push(clip(clean(c.body), bodyMax, wholeBody)); }
  }
  for (const p of data.prs) {
    const state = `${p.state}${p.mergedAt ? ' merged' : ''}${p.draft ? ' draft' : ''}`;
    const branch = `${p.headRef ?? '?'}@${(p.headSha ?? '').slice(0, 7)} → ${p.baseRef ?? '?'}`;
    const requested = p.requested.length ? ` · requested ${p.requested.join(', ')}` : '';
    const title = p.number !== c.number ? ` · ${p.title}` : '';
    out.push('');
    const health = p.detailAt ? prHealth(p).map(h => ` · ${h}`).join('') : '';
    out.push(`── PR ${ref(p)} ${state} · ${branch} · ${p.reviewDecision ?? 'no decision'}${requested}${health}${title}`);
    if (!p.detailAt) out.push('   (no PR detail yet)');
    for (const r of p.reviews) {
      const head = r.onHead ? ' (head)' : '';
      const heading = `   review ${r.author} ${r.state} ${day(r.at)} on ${(r.commit ?? '?').slice(0, 7)}${head}`;
      if (full) { out.push(heading + (r.body ? ':' : '')); if (r.body) out.push(indent(r.body, '      ')); }
      else out.push(`${heading}${r.body ? `: ${clip(oneLine(r.body), 300, onPr(p, `pullrequestreview-${r.id}`))}` : ''}`);
    }
    if (p.openThreads.length) out.push(`   open threads (${p.openThreads.length}):`);
    for (const t of p.openThreads) {
      const outdated = t.outdated ? ' (outdated)' : '';
      const where = `     ${t.path}:${t.line ?? '?'}${outdated} ${t.first?.author ?? '?'}`;
      if (full) {
        out.push(`${where} ${day(t.first?.at)} (${t.comments}):`);
        if (t.first?.body) out.push(indent(t.first.body, '       '));
        for (const reply of t.replies) { out.push(`       → ${reply.author} ${day(reply.at)}:`); out.push(indent(reply.body, '         ')); }
      } else {
        const reply = t.last && t.comments > 1 ? ` → ${t.last.author} ${day(t.last.at)}` : '';
        const whole = t.first ? onPr(p, `discussion_r${t.first.id}`) : '';
        out.push(`${where}${reply} (${t.comments}): ${clip(oneLine(t.first?.body ?? ''), 200, whole)}`);
      }
    }
    const commit = (k: (typeof p.commits)[number]) => `${k.oid.slice(0, 7)} ${day(k.at)} ${k.author ?? '?'}${k.merge ? ' (merge)' : ''}`;
    if (after < 0 && p.commits.length) out.push(`   recent commits: ${p.commits.map(commit).join(' · ')}`);
  }
  const shown = data.comments.slice(-commentMax);
  const count = after >= 0 ? `${shown.length < data.comments.length ? `last ${shown.length} of ` : ''}${data.comments.length} new or edited` : full ? `all ${shown.length}` : `last ${shown.length} of ${data.comments.length}`;
  const pending = c.commentsComplete ? '' : ' · older comments not mirrored yet (backfill pending)';
  out.push('');
  out.push(`── comments (${count})${pending}`);
  const saysWhere = data.prs.length || data.linked.length;
  for (const k of shown) {
    const [onRepo, onNumber] = k.on.split('#');
    const on = saysWhere ? ` on ${ref({ repo: onRepo, number: Number(onNumber) })}` : '';
    out.push(`[${day(k.at)}${k.edited ? ', edited' : ''}] ${k.author}${on}, comment ${k.id}:`);
    out.push(full ? k.body : clip(k.body, 1500, `${name} comment ${k.id}`));
  }
  if (data.removed.length) out.push(`removed comments: ${data.removed.join(', ')}`);
  return out;
}

/** An agent is shown the first 30,000 characters or so of a command's output, with the middle of anything longer cut out. */
export const TEXT_MAX = 28_000;
/** However long the rest is, this much of the card's own body stays. */
const BODY_MIN = 4_000;

/** The text form within TEXT_MAX, `reserved` included: the body gives way first, then the oldest comments shown. `full` has no limit. */
function fitText(config: Config, data: CardData, after: number, full: boolean, reserved: number): string[] {
  let comments = after < 0 && !full ? 12 : Infinity;
  let body = Infinity;
  const render = () => cardText(config, data, after, full, body, comments);
  const over = (text: string[]) => reserved + text.reduce((n, line) => n + line.length + 1, 0) - TEXT_MAX;
  let text = render();
  if (full || over(text) <= 0) return text;
  // The note that ends a clipped body takes up to 200 characters itself.
  body = Math.max(BODY_MIN, clean(data.card.body).length - over(text) - 200);
  text = render();
  for (comments = Math.min(comments, data.comments.length); over(text) > 0 && comments > 1; text = render()) comments--;
  return text;
}

export async function card(
  config: Config, run: Run,
  options: { target?: string; json: boolean; since?: string; noSync: boolean; full?: boolean; refresh?: boolean; fetch?: typeof globalThis.fetch },
): Promise<number> {
  const { repo, number } = parseTarget(config, options.target);
  const sync = await ensureFresh(config, run, options.noSync);
  let refresh: ReconcileResult | undefined;
  if (options.refresh) {
    refresh = await reconcile(config, repo, number, { fetch: options.fetch });
    run.apiCalls += refresh.apiCalls;
    if (!refresh.ok) {
      const m = Mirror.reader(config.store);
      const held = (() => { try { return !!m.get('SELECT 1 FROM thread WHERE repo=? AND number=?', repo, number); } finally { m.close(); } })();
      if (!held) throw new Error(`${repo}#${number} is not in the mirror, and reading it from GitHub failed: ${refresh.error}`);
    }
  }
  const m = Mirror.reader(config.store);
  try {
    return m.db.transaction(() => {
      const sequence = m.sequence();
      const query = `card:${repo}#${number}`;
      const after = options.since ? decodeToken(config, options.since, m.generation, query, sequence) : -1;
      const data = cardData(m, config, repo, number, after);
      const ageMs = feedAgeMs(m, config);
      run.dataAgeMs = ageMs;
      const token = encodeToken(config, m.generation, query, sequence);
      const stale = ageMs === null || ageMs > config.freshnessMs;
      const problems = cardProblems(m, config, {
        milestoneUnknown: data.card.milestone === 'unknown' ? [data.card.repo] : [],
        openPrRepos: data.prs.filter(p => p.state === 'open').map(p => p.repo),
        withoutDetail: data.prs.filter(p => !p.detailAt).map(p => shortRef(config, p)),
      });
      if (refresh && !refresh.ok) problems.push(`refresh failed: ${refresh.error}`);
      run.problems.push(...problems, ...(stale ? ['feeds past the freshness window'] : []));
      const code = stale || problems.length ? 2 : 0;
      if (options.json) {
        run.write(JSON.stringify({ ...data, token, dataAgeMs: ageMs, stale, problems, delta: after >= 0, sync, ...(refresh ? { refresh } : {}) }));
        return code;
      }
      const syncNote = sync && !sync.ok ? ` · sync ${sync.stoppedBy}` : '';
      const refreshed = refresh?.ok ? ' · refreshed from GitHub' : '';
      const footer = ['', ...problems.map(p => `INCOMPLETE ${p}`),
        `data ${age(ageMs)} old${stale ? ' (STALE)' : ''}${syncNote}${refreshed}`,
        // The token as the command that uses it: a caller reading the card again gets only what moved.
        `changes after this read: ${invokedName()} card ${cardRef(repo, number, config)} --since ${token}`];
      const reserved = footer.reduce((n, line) => n + line.length + 1, 0);
      for (const line of [...fitText(config, data, after, !!options.full, reserved), ...footer]) run.write(line);
      return code;
    })();
  } finally { m.close(); }
}
