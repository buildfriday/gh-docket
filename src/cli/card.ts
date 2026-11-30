import type { Config } from '../config.js';
import { Mirror } from '../mirror/store.js';
import { encodeToken, decodeToken, parseTarget } from './tokens.js';
import { commentsComplete } from './issue.js';
import { ensureFresh, feedAgeMs } from './fresh.js';
import { age } from './common.js';
import type { Run } from './common.js';

const clean = (s: string | null | undefined) => (s ?? '')
  .replace(/\r/g, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim();
const clip = (s: string, n: number) => s.length <= n ? s : `${s.slice(0, n)}… (+${s.length - n} chars)`;
const day = (iso: string | null | undefined) => iso ? iso.slice(5, 16).replace('T', ' ') : '?';
const oneLine = (s: string) => s.replace(/\s+/g, ' ');

/** Everything about one card (or PR) and the threads linked to it, as one read. */
export function cardData(m: Mirror, config: Config, repo: string, number: number, after = -1) {
  const thread = m.get<any>('SELECT * FROM thread WHERE repo=? AND number=?', repo, number);
  if (!thread) throw new Error(`${repo}#${number} is not in the mirror yet`);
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
    m.get<{ status: string }>('SELECT status FROM project_item WHERE repo=? AND number=? AND archived=0', r.repo, r.number)?.status ?? null;
  const card = (t: any) => ({
    repo: t.repo, number: t.number, isPr: !!t.is_pr, title: t.title, state: t.state, stateReason: t.state_reason,
    author: t.author, url: t.html_url,
    createdAt: t.created_at, updatedAt: t.updated_at, closedAt: t.closed_at, mergedAt: t.merged_at,
    labels: labels(t), assignees: assignees(t), status: status(t),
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
          first: first ? { author: first.author, at: first.created_at, body: clean(first.body) } : null,
          last: last ? { author: last.author, at: last.created_at } : null,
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
        author: r.author, state: r.state, at: r.submitted_at, commit: r.commit_oid,
        onHead: !!p?.head_sha && r.commit_oid === p.head_sha, body: clean(r.body), url: r.html_url,
      })),
      openThreads, threadsUnresolved: p?.threads_unresolved ?? null,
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
  return { card: card(thread), linked: threads.filter(t => t !== threads[0] && !t.is_pr).map(card), prs, comments, removed };
}

type CardData = ReturnType<typeof cardData>;

/** The text form: the card (or what changed since the token), each PR, then the comments. */
function writeText(run: Run, config: Config, data: CardData, after: number): void {
  const c = data.card;
  const ref = (r: { repo: string; number: number }) => `${r.repo === config.defaultRepo ? '' : r.repo.split('/')[1]}#${r.number}`;
  const boardStatus = c.status ? ` · ${c.status}` : '';
  if (after < 0) {
    const reason = c.stateReason ? ` (${c.stateReason})` : '';
    const assignees = c.assignees.join(', ') || 'none';
    const labels = c.labels.length ? ` · labels ${c.labels.join(', ')}` : '';
    const linkedCard = (l: CardData['linked'][number]) => `${ref(l)} ${l.state}${l.status ? ` ${l.status}` : ''}`;
    run.write(`${c.repo}#${c.number}  ${c.title}`);
    run.write(`${c.isPr ? 'PR' : 'card'} ${c.state}${reason}${boardStatus} · by ${c.author} · assignees ${assignees}${labels}`);
    run.write(`created ${day(c.createdAt)} · updated ${age(Date.now() - Date.parse(c.updatedAt))} ago · ${c.url}`);
    if (data.linked.length) run.write(`cards: ${data.linked.map(linkedCard).join(' · ')}`);
    run.write('');
    run.write(clean(c.body) || '(no body)');
  } else {
    const update = c.changed ? ` · card updated: ${c.state}${boardStatus}` : '';
    run.write(`${c.repo}#${c.number} changes since token${update}`);
    if (c.changed) { run.write(''); run.write(clean(c.body)); }
  }
  for (const p of data.prs) {
    const state = `${p.state}${p.mergedAt ? ' merged' : ''}${p.draft ? ' draft' : ''}`;
    const branch = `${p.headRef ?? '?'}@${(p.headSha ?? '').slice(0, 7)} → ${p.baseRef ?? '?'}`;
    const requested = p.requested.length ? ` · requested ${p.requested.join(', ')}` : '';
    const title = p.number !== c.number ? ` · ${p.title}` : '';
    run.write('');
    run.write(`── PR ${ref(p)} ${state} · ${branch} · ${p.reviewDecision ?? 'no decision'}${requested}${title}`);
    if (!p.detailAt) run.write('   (no PR detail yet)');
    for (const r of p.reviews) {
      const head = r.onHead ? ' (head)' : '';
      const said = r.body ? `: ${clip(oneLine(r.body), 300)}` : '';
      run.write(`   review ${r.author} ${r.state} ${day(r.at)} on ${(r.commit ?? '?').slice(0, 7)}${head}${said}`);
    }
    if (p.openThreads.length) run.write(`   open threads (${p.openThreads.length}):`);
    for (const t of p.openThreads) {
      const outdated = t.outdated ? ' (outdated)' : '';
      const reply = t.last && t.comments > 1 ? ` → ${t.last.author} ${day(t.last.at)}` : '';
      const said = clip(oneLine(t.first?.body ?? ''), 200);
      run.write(`     ${t.path}:${t.line ?? '?'}${outdated} ${t.first?.author ?? '?'}${reply} (${t.comments}): ${said}`);
    }
    const commit = (k: (typeof p.commits)[number]) => `${k.oid.slice(0, 7)} ${day(k.at)} ${k.author ?? '?'}${k.merge ? ' (merge)' : ''}`;
    if (after < 0 && p.commits.length) run.write(`   recent commits: ${p.commits.map(commit).join(' · ')}`);
  }
  const shown = after < 0 ? data.comments.slice(-12) : data.comments;
  const count = after < 0 ? `last ${shown.length} of ${data.comments.length}` : `${shown.length} new or edited`;
  const pending = c.commentsComplete ? '' : ' · older comments not mirrored yet (backfill pending)';
  run.write('');
  run.write(`── comments (${count})${pending}`);
  const saysWhere = data.prs.length || data.linked.length;
  for (const k of shown) {
    const [onRepo, onNumber] = k.on.split('#');
    const on = saysWhere ? ` on ${ref({ repo: onRepo, number: Number(onNumber) })}` : '';
    run.write(`[${day(k.at)}${k.edited ? ', edited' : ''}] ${k.author}${on}:`);
    run.write(clip(k.body, 1500));
  }
  if (data.removed.length) run.write(`removed comments: ${data.removed.join(', ')}`);
}

export async function card(
  config: Config, run: Run, options: { target?: string; json: boolean; since?: string; noSync: boolean },
): Promise<number> {
  const { repo, number } = parseTarget(config, options.target);
  const sync = await ensureFresh(config, run, options.noSync);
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
      if (options.json) {
        run.write(JSON.stringify({ ...data, token, dataAgeMs: ageMs, stale, delta: after >= 0, sync }));
        return stale ? 2 : 0;
      }
      writeText(run, config, data, after);
      const syncNote = sync && !sync.ok ? ` · sync ${sync.stoppedBy}` : '';
      run.write('');
      run.write(`data ${age(ageMs)} old${stale ? ' (STALE)' : ''}${syncNote} · token ${token}`);
      return stale ? 2 : 0;
    })();
  } finally { m.close(); }
}
