import type { Comment, Commit, ItemDraft, Kind, Probe, Query, Ref, Review } from './types.js';

const DAY = 86_400_000;

/**
 * What one of our comments does for an ask: null when it is a reply, which answers anything before it, or the values
 * a routine-note pattern (config owed.notReplyPatterns) captured from it. A routine note isn't a reply: a merge
 * report posted after a tester's Blocked report must not hide the report. It does answer the ask it reports doing,
 * one that names every captured value: "Merged `main` into `38-x`" answers "please merge main into 38-x". A pattern
 * without groups captures nothing, so its notes answer nothing.
 */
export function noteNames(q: Query, body: string): string[] | null {
  const patterns = ((q.settings as { notReplyPatterns?: string[] }).notReplyPatterns ?? []);
  for (const p of patterns) {
    const m = new RegExp(p, 'm').exec(body);
    if (m) return m.slice(1).filter((v): v is string => !!v);
  }
  return null;
}
export const isReply = (q: Query, body: string): boolean => noteNames(q, body) === null;

/** When we spoke, and what a routine note names (null for a reply). */
export interface Said { at: string; names: string[] | null }

/** What we said on these threads: issue comments, review comments and reviews by us. */
export function ourWords(q: Query, refs: Ref[]): Said[] {
  const out: Said[] = [];
  for (const { repo, number } of refs) {
    for (const c of q.comments(repo, number)) if (q.isUs(c.author)) out.push({ at: c.createdAt, names: noteNames(q, c.body) });
    const t = q.thread(repo, number);
    if (t?.isPr) {
      for (const c of q.reviewComments(repo, number)) if (q.isUs(c.author)) out.push({ at: c.createdAt, names: null });
      for (const r of q.reviews(repo, number)) if (q.isUs(r.author) && r.submittedAt) out.push({ at: r.submittedAt, names: null });
    }
  }
  return out;
}
/** Times we replied on these threads; routine notes left out. */
export const ourTimes = (q: Query, refs: Ref[]): string[] => ourWords(q, refs).filter(s => s.names === null).map(s => s.at);

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The text names this value: not as part of a longer name (`38-x` is not `38-x-2`), case aside. */
const names = (text: string, value: string) => new RegExp(`(?<![\\w./-])${escape(value)}(?![\\w/-])`, 'i').test(text);
const lower = (s: string) => s.toLowerCase();

/**
 * The branches an ask names in backticks: names a PR in these repos heads or targets, or that match
 * owed.branchNames (branches no PR names, such as test branches). A file path or a symbol in backticks is no branch.
 */
function namedBranches(q: Query, repos: string[], body: string): string[] {
  const patterns = ((q.settings as { branchNames?: string[] }).branchNames ?? []).map(p => new RegExp(p));
  const ticked = new Set([...body.matchAll(/`([^`\n]+)`/g)].map(m => m[1].trim()));
  return [...ticked].filter(name => patterns.some(p => p.test(name)) || repos.some(r => q.branch(r, name)));
}

/**
 * Did we answer this ask after it was made? A reply does. Routine notes do when each names only what the ask names
 * and, between them, they name every branch the ask names, but for a branch whose PR has merged: an ask for merges
 * into several branches isn't done at the first. An ask that names no branch is done at its first such note.
 */
export function answered(q: Query, repos: string[], words: Said[], ask: { at: string; body: string }): boolean {
  const after = words.filter(s => s.at > ask.at);
  if (after.some(s => s.names === null)) return true;
  const notes = after.filter(s => s.names!.length > 0 && s.names!.every(v => names(ask.body, v)));
  if (!notes.length) return false;
  const reported = new Set(notes.flatMap(s => s.names!.map(lower)));
  return namedBranches(q, repos, ask.body).every(b => reported.has(lower(b)) || repos.some(r => q.branch(r, b)?.merged));
}
const reposOf = (refs: Ref[]) => [...new Set(refs.map(r => r.repo))];

/**
 * Did we push real work after `sha`? Compares SHAs, not dates: a later non-merge commit by us in the PR's
 * recent history, or the reviewed commit gone from it while the head moved (a rewrite or 40+ commits).
 * A commit whose author GitHub can't match to an account is not ours: counting it would hide the feedback.
 */
export function pushedAfter(q: Query, commits: Commit[], headSha: string | null, sha: string | null): boolean {
  if (!sha) return false;
  const i = commits.findIndex(c => c.oid === sha);
  if (i === -1) return !!headSha && headSha !== sha;
  return commits.slice(i + 1).some(c => c.parents <= 1 && q.isUs(c.author));
}
/** For feedback with no commit attached (a card comment): a non-merge commit by us committed after it. */
const committedAfter = (q: Query, commits: Commit[], at: string) =>
  commits.some(c => c.parents <= 1 && q.isUs(c.author) && c.committedAt > at);

/** Comments that say they need nothing (config owed.fyiPatterns) open no item. */
export function isFyi(q: Query, body: string): boolean {
  const patterns = ((q.settings as { fyiPatterns?: string[] }).fyiPatterns ?? []);
  return patterns.some(p => new RegExp(p, 'im').test(body));
}
const firstLine = (s: string, n = 90) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

/** An item dated before `reviewDays` (default 90) is listed in the backlog with its date: still true, but not this morning's work. */
export function reviewWindow(q: Query): (d: ItemDraft) => ItemDraft {
  const days = Number((q.settings as { reviewDays?: number }).reviewDays ?? 90);
  const cutoff = new Date(q.now - days * DAY).toISOString();
  return d => d.openedAt && d.openedAt < cutoff
    ? { ...d, section: 'backlog', why: `from ${d.openedAt.slice(0, 10)}, past the ${days}-day review window: ${d.why}` } : d;
}

/**
 * Feedback on our open, non-draft PR that we haven't answered: a review that requests changes, or
 * comments with a body or an unresolved thread, and a card comment addressed to us. One item per review.
 * Feedback older than the review window is listed in the backlog.
 */
export const reviewRound: Kind = {
  id: 'review-round', title: 'Review to answer', next: 'answer the review',
  needs: ['issues', 'comments', 'review_comments', 'detail'], priority: 5,
  run(q) {
    const items: ItemDraft[] = [];
    for (const pr of q.threads({ state: 'open', isPr: true })) {
      if (!q.isUs(pr.author)) continue;
      const pull = q.pull(pr.repo, pr.number);
      if (!pull || pull.draft) continue;
      const commits = q.commits(pr.repo, pr.number);
      const threads = q.reviewThreads(pr.repo, pr.number);
      const cards = q.cardsFor(pr.repo, pr.number).filter(c => q.thread(c.repo, c.number));
      const prSaid = ourWords(q, [{ repo: pr.repo, number: pr.number }]);
      const ours = [...prSaid, ...ourWords(q, cards)];
      const repos = reposOf([pr, ...cards]);
      const openBy = new Map<string, ItemDraft>();
      const window = reviewWindow(q);
      for (const r of q.reviews(pr.repo, pr.number)) {
        if (q.isUs(r.author) || q.isBot(r.author) || !r.submittedAt) continue;
        const mine = threads.filter(t => t.comments.some(c => c.reviewId === r.id));
        const opens = r.state === 'CHANGES_REQUESTED' || (r.state === 'COMMENTED' && (!!r.body.trim() || mine.some(t => !t.resolved)));
        if (!opens) continue;
        if (answered(q, repos, ours, { at: r.submittedAt, body: r.body })) continue;
        if (mine.length && mine.every(t => t.resolved)) continue;
        if (r.commit ? pushedAfter(q, commits, pull.headSha, r.commit) : committedAfter(q, commits, r.submittedAt)) continue;
        const open = mine.filter(t => !t.resolved).length;
        // Its inline comments are this review: one that names us is answered with it, not listed again as a mention.
        const claims = q.reviewComments(pr.repo, pr.number).filter(c => c.reviewId === r.id).map(c => `comment:${c.id}`);
        const openThreads = open ? `, ${open} open thread${open > 1 ? 's' : ''}` : '';
        const said = r.body.trim() ? `: ${firstLine(r.body)}` : '';
        const item: ItemDraft = {
          repo: pr.repo, number: pr.number, eventId: r.id, title: pr.title, openedBy: r.author, openedAt: r.submittedAt,
          url: r.url ?? pr.url, family: `review:${r.id}`, related: cards, claims,
          why: `${r.author} ${r.state.toLowerCase().replace('_', ' ')}${openThreads}${said}`,
        };
        items.push(item);
        // A card comment folds into its author's open review only while that review is inside the window:
        // folded into one past it, a fresh ask would land in the backlog with the old round.
        if (window(item).section !== 'backlog') openBy.set((r.author ?? '').toLowerCase(), item);
      }
      for (const card of cards) {
        const cardThread = q.thread(card.repo, card.number);
        // Our words on this card and on the PR, not on the PR's other cards.
        const said = [...prSaid, ...ourWords(q, [card])];
        for (const c of q.comments(card.repo, card.number)) {
          if (q.isUs(c.author) || q.isBot(c.author) || c.createdAt < pr.createdAt) continue;
          // As for a mention: the card closing after the comment answers it.
          if (closedAfter(cardThread, c)) continue;
          if (!q.mentions(c.body).some(l => q.us.has(l)) || isFyi(q, c.body)) continue;
          const ask = { at: c.createdAt, body: c.body };
          if (answered(q, repos, said, ask)) continue;
          if (committedAfter(q, commits, c.createdAt)) continue;
          // A reviewer's card comment beside their open review is the same feedback: one item.
          const review = openBy.get((c.author ?? '').toLowerCase());
          if (review) { review.claims!.push(`comment:${c.id}`); continue; }
          items.push({
            repo: pr.repo, number: pr.number, eventId: c.id, title: pr.title, openedBy: c.author, openedAt: c.createdAt, url: c.url,
            family: `comment:${c.id}`, related: [card],
            why: `${c.author} on ${card.repo.split('/')[1]}#${card.number}: ${firstLine(c.body)}`,
          });
        }
      }
    }
    return items.map(reviewWindow(q));
  },
};

/**
 * Closing a thread answers what was asked on it before, and a remark made as it closed ("LGTM, closing") asks
 * nothing. A comment after the close is a new ask. In the mirror, people's closing remarks land within 5 s of
 * the close and real asks from 21 s on ("can you check the boxes?"), so the grace is 10 s, not the 15 minutes
 * that discarded those asks. Who closed it isn't in the feed, so a close by someone else counts.
 */
function closedAfter(t: { state: string; closedAt: string | null } | null | undefined, c: Comment): boolean {
  return t?.state === 'closed' && !!t.closedAt && Date.parse(c.createdAt) <= Date.parse(t.closedAt) + 10_000;
}

const reactionKey = (c: Comment) => `reactions:${c.kind}:${c.id}`;
const reactionPath = (c: Comment) => `repos/${c.repo}/${c.kind === 'comment' ? 'issues' : 'pulls'}/comments/${c.id}/reactions?per_page=100`;

function openMentions(q: Query, checkReactions: boolean): Array<{ c: Comment; draft: ItemDraft }> {
  const days = Number((q.settings as { mentionDays?: number }).mentionDays ?? 30);
  const since = new Date(q.now - days * DAY).toISOString();
  const out: Array<{ c: Comment; draft: ItemDraft }> = [];
  const spokeCache = new Map<string, { said: Said[]; repos: string[] }>();
  for (const c of q.commentsSince(since, { mentioning: true })) {
    if (q.isUs(c.author) || q.isBot(c.author)) continue;
    if (!q.mentions(c.body).some(l => q.us.has(l)) || isFyi(q, c.body)) continue;
    const t = q.thread(c.repo, c.number);
    if (closedAfter(t, c)) continue;
    // A card and the PRs that close it are one conversation: an answer on either counts.
    const key = `${c.repo}#${c.number}`;
    if (!spokeCache.has(key)) {
      const conversation = [{ repo: c.repo, number: c.number }, ...q.prsFor(c.repo, c.number), ...q.cardsFor(c.repo, c.number)];
      spokeCache.set(key, { said: ourWords(q, conversation), repos: reposOf(conversation) });
    }
    const { said, repos } = spokeCache.get(key)!;
    if (answered(q, repos, said, { at: c.createdAt, body: c.body })) continue;
    if (checkReactions) {
      const p = q.probe(reactionKey(c));
      // Any reaction from us answers it except 👀, which says "on it", not "settled".
      if (Array.isArray(p?.data) && p!.data.some((r: any) => q.isUs(r.user?.login) && r.content !== 'eyes')) continue;
    }
    const draft: ItemDraft = {
      repo: c.repo, number: c.number, eventId: c.id, title: t?.title ?? '', openedBy: c.author, openedAt: c.createdAt, url: c.url,
      family: `comment:${c.id}`, why: `${c.author}: ${firstLine(c.body)}`, probes: checkReactions ? [reactionKey(c)] : [],
    };
    out.push({ c, draft });
  }
  return out;
}

/** Someone @mentioned us, and we haven't commented on that thread or reacted to the comment since. */
export const unansweredMention: Kind = {
  id: 'unanswered-mention', title: 'Unanswered mention', next: 'answer',
  needs: ['issues', 'comments', 'review_comments', 'probes'], priority: 0,
  probes(q): Probe[] { return openMentions(q, false).map(({ c }) => ({ key: reactionKey(c), path: reactionPath(c) })); },
  run(q) { return openMentions(q, true).map(m => m.draft); },
};

/**
 * GitHub asked us for a review on someone else's open, non-draft PR. It dates from the latest request to us (the
 * PR's opening when the mirror doesn't know it). A re-request is a new ask; one past the review window is listed in the backlog.
 */
export const reviewRequested: Kind = {
  id: 'review-requested', title: 'Review requested', next: 'review', needs: ['issues', 'detail'], priority: 0,
  run(q) {
    const items: ItemDraft[] = [];
    for (const pr of q.threads({ state: 'open', isPr: true })) {
      // Someone's own agent can ask them for a review: skip only a PR its requested reviewer wrote.
      const asked = q.reviewRequests(pr.repo, pr.number).filter(r => q.isUs(r) && r.toLowerCase() !== (pr.author ?? '').toLowerCase());
      if (!asked.length) continue;
      const pull = q.pull(pr.repo, pr.number);
      if (!pull || pull.draft) continue;
      const requestedAt = asked.map(r => q.reviewRequestedAt(pr.repo, pr.number, r)).filter((t): t is string => !!t);
      const askedAt = requestedAt.sort().at(-1) ?? pr.createdAt;
      items.push({
        repo: pr.repo, number: pr.number, eventId: 'requested', title: pr.title, openedBy: pr.author, openedAt: askedAt, url: pr.url,
        family: `review-owed:${pr.repo}#${pr.number}`, related: q.cardsFor(pr.repo, pr.number),
        why: `${asked.join(', ')} requested by ${pr.author}`,
      });
    }
    return items.map(reviewWindow(q));
  },
};

export const genericKinds: Kind[] = [reviewRound, unansweredMention, reviewRequested];
export type { Review };
