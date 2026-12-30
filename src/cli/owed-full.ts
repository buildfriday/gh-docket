import type { Config } from '../config.js';
import type { Item, Query, Ref } from '../owed/types.js';
import { parseTarget } from './tokens.js';
import { prHealth, shortRef } from './reads.js';
import { age } from './common.js';
import { clean, clip, indent, oneLine } from './card.js';
import { invokedName } from './help.js';

export interface Said { author: string | null; at: string; url: string | null; body: string }
export interface PrState {
  repo: string; number: number; state: 'open' | 'closed' | 'merged'; draft: boolean; decision: string | null; headRef: string | null; headSha: string | null;
  baseRef: string | null; checks: string | null; mergeable: string | null; threadsUnresolved: number | null; waitingOn: string[];
  /** Each reviewer's latest review, newest first. A comment doesn't replace an approval or a request for changes, as on GitHub. */
  reviews: Array<{ author: string | null; state: string; at: string | null }>;
}
/** What `owed --full` adds to an item, so that deciding whose move it is takes no second read. */
export interface ItemDetail {
  /** The comment or review the item waits on, or null for one that rests on no message (a review request, release steps). */
  message: Said | null;
  /** That review's comments on the code whose threads are still open. */
  onCode: Array<Said & { path: string | null; line: number | null }>;
  /** What was said on its threads after the message, oldest first, bots left out. With no message, everything said. */
  since: Said[];
  /** The item's PRs: itself, those it names, and any other open one for its card. */
  prs: PrState[];
}

const keyOf = (r: Ref) => `${r.repo}#${r.number}`;
const unique = (refs: Ref[]) => [...new Map(refs.map(r => [keyOf(r), { repo: r.repo, number: r.number }])).values()];

function prState(q: Query, r: Ref): PrState {
  const t = q.thread(r.repo, r.number)!, p = q.pull(r.repo, r.number);
  const latest = new Map<string, PrState['reviews'][number]>();
  for (const v of q.reviews(r.repo, r.number)) {
    const who = (v.author ?? '').toLowerCase();
    if (v.state === 'PENDING' || q.isBot(v.author) || (v.state === 'COMMENTED' && latest.has(who) && latest.get(who)!.state !== 'COMMENTED')) continue;
    latest.set(who, { author: v.author, state: v.state, at: v.submittedAt });
  }
  return {
    ...r, state: t.mergedAt ? 'merged' : t.state, draft: !!p?.draft, decision: p?.reviewDecision ?? null, headRef: p?.headRef ?? null, headSha: p?.headSha ?? null,
    baseRef: p?.baseRef ?? null, checks: p?.checks ?? null, mergeable: p?.mergeable ?? null,
    threadsUnresolved: p?.detailAt ? p.threadsUnresolved : null, waitingOn: q.reviewRequests(r.repo, r.number),
    reviews: [...latest.values()].sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '')),
  };
}

export function itemDetail(q: Query, config: Config, item: Item): ItemDetail {
  let at: ReturnType<typeof parseTarget> | null = null;
  try { at = parseTarget(config, item.url); } catch { /* a pack's own link: no message to show */ }
  const home: Ref = at ?? item;
  const said = (c: { author: string | null; createdAt: string; url: string; body: string }): Said => ({ author: c.author, at: c.createdAt, url: c.url, body: clean(c.body) });
  const review = at?.commentKind === 'review' ? q.reviews(home.repo, home.number).find(r => r.id === at!.commentId) : undefined;
  const comment = at?.commentId && !review
    ? [...q.comments(home.repo, home.number), ...q.reviewComments(home.repo, home.number)].find(c => c.id === at!.commentId) : undefined;
  const message: Said | null = review ? { author: review.author, at: review.submittedAt ?? '', url: review.url, body: clean(review.body) } : comment ? said(comment) : null;
  const onCode = !review ? [] : q.reviewThreads(home.repo, home.number).filter(t => !t.resolved && t.reviewId === review.id && t.comments.length)
    .map(t => ({ ...said(t.comments[0]), path: t.path, line: t.line }));

  const threads = unique([home, item, ...(item.related ?? [])]);
  const since = threads.flatMap(r => [
    ...q.comments(r.repo, r.number).filter(c => !q.isBot(c.author)).map(said),
    ...q.reviewComments(r.repo, r.number).filter(c => !q.isBot(c.author) && !(review && c.reviewId === review.id && !c.inReplyTo)).map(said),
    ...q.reviews(r.repo, r.number).filter(v => !q.isBot(v.author) && v.submittedAt && (clean(v.body) || /APPROVED|CHANGES_REQUESTED/.test(v.state)))
      .map(v => ({ author: v.author, at: v.submittedAt!, url: v.url, body: clean(`${v.state === 'COMMENTED' ? '' : `(${v.state.toLowerCase().replace('_', ' ')}) `}${v.body}`) })),
  ]).filter(s => !message || (s.at > message.at && s.url !== message.url)).sort((a, b) => a.at.localeCompare(b.at));

  const named = unique([item, ...(item.related ?? [])]);
  const prs = unique([...named, ...named.flatMap(r => q.prsFor(r.repo, r.number)).filter(r => q.thread(r.repo, r.number)?.state === 'open')])
    .filter(r => q.thread(r.repo, r.number)?.isPr);
  return { message, onCode, since, prs: prs.map(r => prState(q, r)) };
}

const PAD = ' '.repeat(8);
const LATER = 2, LATER_MAX = 300;

/** The lines under an item, with its message (and each comment on the code) stopped at `max` characters. */
export function detailLines(config: Config, item: Item, d: ItemDetail, now: number, max: number): string[] {
  const out: string[] = [];
  const whole = (s: Said) => `${invokedName()} comment ${s.url}`;
  const block = (text: string) => out.push(indent(text.replace(/\n\s*\n/g, '\n'), `${PAD}| `));
  // The item's own line above already gives its message's link.
  if (d.message?.body) block(clip(d.message.body, max, `${invokedName()} comment <that url>`));
  for (const c of d.onCode) block(`${c.path ?? '?'}${c.line ? `:${c.line}` : ''}  ${clip(c.body, max, whole(c))}`);
  const shown = d.since.slice(-LATER);
  if (d.message && !shown.length) out.push(`${PAD}nothing said since`);
  else if (shown.length) {
    const more = d.since.length > shown.length ? `, last ${shown.length} of ${d.since.length}` : '';
    out.push(`${PAD}${d.message ? 'since then' : 'last said'}${more}:`);
    for (const s of shown) out.push(`${PAD}  ${age(now - Date.parse(s.at))} ${s.author ?? '?'}: ${clip(oneLine(s.body), LATER_MAX, whole(s))}`);
  }
  for (const p of d.prs) {
    const facts = p.threadsUnresolved === null ? ['no detail yet'] : [
      p.decision ?? 'no decision', `head ${p.headRef ?? '?'}@${(p.headSha ?? '').slice(0, 7)}`, `${p.threadsUnresolved} unresolved thread${p.threadsUnresolved === 1 ? '' : 's'}`, ...prHealth(p),
      p.waitingOn.length ? `review asked of ${p.waitingOn.join(', ')}` : null,
      p.reviews.length ? p.reviews.map(r => `${r.author ?? '?'} ${r.state.toLowerCase().replace('_', ' ')}${r.at ? ` ${age(now - Date.parse(r.at))} ago` : ''}`).join(', ') : null,
    ].filter((f): f is string => !!f);
    out.push(`${PAD}PR ${shortRef(config, p)} ${p.state}${p.draft ? ' draft' : ''} · ${facts.join(' · ')}`);
  }
  return out;
}
