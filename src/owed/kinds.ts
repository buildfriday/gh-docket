import type { Assignment, Comment, Commit, ItemDraft, ItemTarget, Kind, Probe, Pull, Query, Ref, Review, Thread } from './types.js';
import { REPLY_HEADER } from './query.js';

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
const firstLine = (s: string, n = 90) =>
  s.replace(REPLY_HEADER, '').replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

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
 * Feedback older than the review window is listed in the backlog. `asked` holds the card comments whose
 * listing rests on our reaction to them.
 */
function reviewRounds(q: Query, reactions: boolean): { items: ItemDraft[]; asked: Comment[] } {
  const items: ItemDraft[] = [], asked: Comment[] = [];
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
      // A review rests on no reaction: without `probes`, it would rest on every one the card comments read.
      const item: ItemDraft = {
        repo: pr.repo, number: pr.number, eventId: r.id, title: pr.title, openedBy: r.author, openedAt: r.submittedAt,
        url: r.url ?? pr.url, family: `review:${r.id}`, related: cards, claims, probes: [], target: { type: 'review', id: r.id },
        why: `${r.author} ${r.state.toLowerCase().replace('_', ' ')}${openThreads}${said}`,
      };
      items.push(item);
      // A card comment folds into its author's open review only while that review is inside the window:
      // folded into one past it, a fresh ask would land in the backlog with the old round.
      if (window(item).section !== 'backlog') openBy.set((r.author ?? '').toLowerCase(), item);
    }
    for (const card of cards) {
      // Our words on this card and on the PR, not on the PR's other cards.
      const said = [...prSaid, ...ourWords(q, [card])];
      for (const c of q.comments(card.repo, card.number)) {
        if (q.isUs(c.author) || q.isBot(c.author) || c.createdAt < pr.createdAt) continue;
        if (!q.mentions(c.body).some(l => q.us.has(l)) || isFyi(q, c.body)) continue;
        if (committedAfter(q, commits, c.createdAt)) continue;
        // As for a mention: the card closing after it, our answer or our reaction settles it.
        if (weSettled(q, c, () => ({ said, repos }), reactions ? {} : undefined)) continue;
        asked.push(c);
        // A reviewer's card comment beside their open review is the same feedback: one item.
        const review = openBy.get((c.author ?? '').toLowerCase());
        if (review) { review.claims!.push(`comment:${c.id}`); continue; }
        items.push({
          repo: pr.repo, number: pr.number, eventId: c.id, title: pr.title, openedBy: c.author, openedAt: c.createdAt, url: c.url,
          family: `comment:${c.id}`, related: [card], probes: [reactionKey(c)], target: commentTarget(c),
          why: `${c.author} on ${card.repo.split('/')[1]}#${card.number}: ${firstLine(c.body)}`,
        });
      }
    }
  }
  return { items: items.map(reviewWindow(q)), asked };
}

export const reviewRound: Kind = {
  id: 'review-round', title: 'Review to answer', next: 'answer the review',
  needs: ['issues', 'comments', 'review_comments', 'detail', 'probes'], priority: 5,
  probes(q): Probe[] { return reviewRounds(q, false).asked.map(reactionProbe); },
  run(q) { return reviewRounds(q, true).items; },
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

const reactionKey = (c: Pick<Comment, 'kind' | 'id'>) => `reactions:${c.kind}:${c.id}`;
const reactionPath = (c: Pick<Comment, 'kind' | 'id' | 'repo'>) => `repos/${c.repo}/${c.kind === 'comment' ? 'issues' : 'pulls'}/comments/${c.id}/reactions?per_page=100`;
/** The probe that answers whether we reacted to a comment; `ack` stores it too, so owed clears without a sync. */
export const reactionProbe = (c: Pick<Comment, 'kind' | 'id' | 'repo'>): Probe => ({ key: reactionKey(c), path: reactionPath(c) });
const commentTarget = (c: Comment): ItemTarget => ({ type: c.kind === 'comment' ? 'issue-comment' : 'review-comment', id: c.id });

/** What we said where a comment can be answered, and the repos of those threads. */
interface Conversation { said: Said[]; repos: string[] }

/** A card and the PRs that close it are one conversation: an answer on either counts. */
function conversationOf(q: Query, repo: string, number: number): Conversation {
  const refs = [{ repo, number }, ...q.prsFor(repo, number), ...q.cardsFor(repo, number)];
  return { said: ourWords(q, refs), repos: reposOf(refs) };
}

/**
 * We settled this comment: its thread closed after it, we answered it, or one of us reacted to it with anything but
 * 👀, which says "on it", not "settled". Without `reactions` it decides without the reaction, as probes() does to
 * learn which comments need one; `history` reads the last answer known without counting its age.
 */
function weSettled(q: Query, c: Comment, conversation: () => Conversation, reactions?: { history?: boolean }): boolean {
  if (closedAfter(q.thread(c.repo, c.number), c)) return true;
  const { said, repos } = conversation();
  if (answered(q, repos, said, { at: c.createdAt, body: c.body })) return true;
  if (!reactions) return false;
  const p = q.probe(reactionKey(c), reactions.history ? { history: true } : undefined);
  return Array.isArray(p?.data) && p!.data.some((r: any) => q.isUs(r.user?.login) && r.content !== 'eyes');
}

function openMentions(q: Query, reactions: boolean): Array<{ c: Comment; draft: ItemDraft }> {
  const days = Number((q.settings as { mentionDays?: number }).mentionDays ?? 30);
  const since = new Date(q.now - days * DAY).toISOString();
  const out: Array<{ c: Comment; draft: ItemDraft }> = [];
  const conversations = new Map<string, Conversation>();
  for (const c of q.commentsSince(since, { mentioning: true })) {
    if (q.isUs(c.author) || q.isBot(c.author)) continue;
    if (!q.mentions(c.body).some(l => q.us.has(l)) || isFyi(q, c.body)) continue;
    const key = `${c.repo}#${c.number}`;
    const conversation = () => conversations.get(key) ?? conversations.set(key, conversationOf(q, c.repo, c.number)).get(key)!;
    if (weSettled(q, c, conversation, reactions ? {} : undefined)) continue;
    const t = q.thread(c.repo, c.number);
    const draft: ItemDraft = {
      repo: c.repo, number: c.number, eventId: c.id, title: t?.title ?? '', openedBy: c.author, openedAt: c.createdAt, url: c.url,
      family: `comment:${c.id}`, why: `${c.author}: ${firstLine(c.body)}`, probes: [reactionKey(c)], target: commentTarget(c),
    };
    out.push({ c, draft });
  }
  return out;
}

/** Someone @mentioned us, and we haven't commented on that thread or reacted to the comment since. */
export const unansweredMention: Kind = {
  id: 'unanswered-mention', title: 'Unanswered mention', next: 'answer',
  needs: ['issues', 'comments', 'review_comments', 'probes'], priority: 0,
  probes(q): Probe[] { return openMentions(q, false).map(({ c }) => reactionProbe(c)); },
  run(q) { return openMentions(q, true).map(m => m.draft); },
};

/**
 * Our verdict since the request: the latest review by one of us after it that gives one, and how many commits that
 * aren't merges came after the commit it reviewed, whoever pushed them (`after`). A COMMENTED review gives no verdict,
 * on GitHub as here. A reply in a review thread is one, so answering the author after asking for changes doesn't hand
 * the turn back. A merge-only push leaves the reviewed code as it was, so it doesn't count. `after` is 0 while the
 * review covers the head, and null when the reviewed commit is gone from the stored history (a rewrite, or 40+
 * commits) and isn't the head: commits came, but how many isn't known.
 */
function verdictSince(q: Query, pr: Thread, pull: Pull, since: string): { review: Review; after: number | null } | null {
  const review = q.reviews(pr.repo, pr.number).filter(r => q.isUs(r.author) && !!r.commit && !!r.submittedAt && r.submittedAt > since
    && r.state !== 'COMMENTED' && r.state !== 'PENDING').at(-1);
  if (!review) return null;
  const commits = q.commits(pr.repo, pr.number);
  const i = commits.findIndex(c => c.oid === review.commit);
  const after = i === -1 ? (review.commit === pull.headSha ? 0 : null) : commits.slice(i + 1).filter(c => c.parents <= 1).length;
  return { review, after };
}

/**
 * GitHub asked us for a review on someone else's open, non-draft PR. It dates from the latest request to us (the
 * PR's opening when the mirror doesn't know it). A re-request is a new ask; one past the review window is listed in the backlog.
 * Once one of us, person or agent, requests changes after the request, the author moves next, and only their new
 * request hands the turn back: a push isn't one, as they may not have finished. While that review covers the head the
 * item is settled. Once commits that aren't merges follow it, the item is in the backlog, saying who pushed how much
 * since the review, with no re-request. An approval or a comment from our side leaves the request owed, and so does a
 * request whose time the mirror doesn't know.
 */
export const reviewRequested: Kind = {
  id: 'review-requested', title: 'Review requested', next: 'review', needs: ['issues', 'detail'], priority: 0,
  run(q) {
    const items: ItemDraft[] = [];
    const window = reviewWindow(q);
    for (const pr of q.threads({ state: 'open', isPr: true })) {
      // Someone's own agent can ask them for a review: skip only a PR its requested reviewer wrote.
      const asked = q.reviewRequests(pr.repo, pr.number).filter(r => q.isUs(r) && r.toLowerCase() !== (pr.author ?? '').toLowerCase());
      if (!asked.length) continue;
      const pull = q.pull(pr.repo, pr.number);
      if (!pull || pull.draft) continue;
      const requestedAt = asked.map(r => q.reviewRequestedAt(pr.repo, pr.number, r)).filter((t): t is string => !!t);
      const askedAt = requestedAt.sort().at(-1) ?? pr.createdAt;
      const item: ItemDraft = {
        repo: pr.repo, number: pr.number, eventId: 'requested', title: pr.title, openedBy: pr.author, openedAt: askedAt, url: pr.url,
        family: `review-owed:${pr.repo}#${pr.number}`, related: q.cardsFor(pr.repo, pr.number),
        why: `${asked.join(', ')} requested by ${pr.author}`,
      };
      // GitHub drops a reviewer from the pending list when they submit a review, so a request still pending beside a
      // later review is normally a re-request made after it. The stored request events (the last 20 per PR) are the
      // only way to tell the two orders apart: while any pending request to us has no time, no review of ours can be
      // shown to come after it, and settling would hide a review someone asked for twice.
      const verdict = requestedAt.length === asked.length ? verdictSince(q, pr, pull, askedAt) : null;
      if (verdict?.review.state !== 'CHANGES_REQUESTED') { items.push(window(item)); continue; }
      const { review: r, after } = verdict;
      if (after === 0) { items.push({ ...item, section: 'settled', why: 'changes requested at head; the author moves next' }); continue; }
      // The review comes after the latest request, so no request is newer than it. Dated from the review it names.
      const pushed = after === null ? 'pushed commits' : `pushed ${after} commit${after > 1 ? 's' : ''}`;
      items.push({
        ...item, openedAt: r.submittedAt, section: 'backlog',
        why: `${pr.author ?? 'the author'} ${pushed} since ${r.author} requested changes ${r.submittedAt!.slice(0, 10)}; no re-request`,
      });
    }
    return items;
  },
};

/** The login a comment's reply header names: null without a header, or for one labelled "the review" and the like. */
function replyTo(body: string): string | null {
  const text = REPLY_HEADER.exec(body)?.[1] ?? '';
  return /^@([A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?)$/.exec(text)?.[1] ?? null;
}

/** Our reaction on the issue itself: the probe that answers whether we acknowledged a card handed to us. */
const issueReactionKey = (t: Ref) => `reactions:issue:${t.repo}#${t.number}`;
export const issueReactionProbe = (t: Ref): Probe => ({
  key: issueReactionKey(t), path: `repos/${t.repo}/issues/${t.number}/reactions?per_page=100`, fields: ['content', 'user', 'created_at'],
});

/**
 * The assignment that put one of us on the card, when someone else made it: for each of our logins on the card, the
 * latest event naming them, if it assigns them and its actor isn't one of us (a bot's counts: a workflow hands cards
 * over too). The newest of those. Within one second an assignment wins, since they hold the card now. Null when the
 * mirror has no event that explains why we hold it, or we gave it to ourselves.
 */
function handedOver(q: Query, t: Thread): Assignment | null {
  const events = q.assignments(t.repo, t.number);
  let best: Assignment | null = null;
  for (const login of t.assignees.filter(a => q.isUs(a))) {
    let last: Assignment | null = null;
    for (const e of events) {
      if (e.assignee.toLowerCase() !== login.toLowerCase()) continue;
      if (!last || e.at > last.at || (e.at === last.at && e.event === 'assigned')) last = e;
    }
    if (last?.event === 'assigned' && !q.isUs(last.actor) && (!best || last.at > best.at)) best = last;
  }
  return best;
}

/**
 * We acted on the card after `at`: a reply of ours on it or a linked PR (a routine note isn't one), a commit of ours
 * on a linked PR, or an assignment change of our own on it. Our reaction on the issue is the probe's to say.
 */
function actedAfter(q: Query, t: Thread, at: string, conversation: () => Conversation): boolean {
  const { said, repos } = conversation();
  if (answered(q, repos, said, { at, body: '' })) return true;
  if (q.assignments(t.repo, t.number).some(e => q.isUs(e.actor) && e.at > at)) return true;
  return q.prsFor(t.repo, t.number).some(p => committedAfter(q, q.commits(p.repo, p.number), at));
}

/** One of us reacted to the issue itself, with anything but 👀, after `at`: a 👍 from before the card was handed over says nothing about it. */
function reactedAfter(q: Query, t: Thread, at: string): boolean {
  const p = q.probe(issueReactionKey(t));
  return Array.isArray(p?.data) && p!.data.some((r: any) =>
    q.isUs(r.user?.login) && r.content !== 'eyes' && typeof r.created_at === 'string' && r.created_at > at);
}

/** The latest comment, bots aside, if it is someone else's and could ask something of us. */
function lastWord(q: Query, t: Thread): Comment | null {
  const comments = q.comments(t.repo, t.number);
  let c: Comment | undefined;
  for (let i = comments.length - 1; i >= 0 && !c; i--) if (!q.isBot(comments[i].author)) c = comments[i];
  if (!c || q.isUs(c.author) || isFyi(q, c.body)) return null;
  const addressed = q.mentions(c.body);
  if (addressed.length && !addressed.some(l => q.us.has(l))) return null;
  const to = replyTo(c.body);
  if (to && !q.isUs(to)) return null;
  return c;
}

/**
 * Every open card assigned to one of us. It is owed when the newest of two triggers is later than our last action on
 * it, and each trigger is settled on its own terms:
 * - Someone not one of us assigned it to one of us. Settled by our reply on the card or a linked PR, our commit on a
 *   linked PR, our own assignment change on the card, or our reaction on the issue (not 👀) made after the assignment.
 * - Its latest comment, bots aside, is someone else's: listed whatever it says, until we answer it, react to it (not
 *   👀) or the card closes. Only the latest counts: where a teammate answered a question meant for us by replying to
 *   the asker, the card is quiet. A comment addressed to other people and none of us, by @ or by a reply header naming
 *   someone else, asks nothing of us. That skip is this trigger's only: a card handed to us and then followed by a
 *   reply to someone else is still handed to us.
 * A trigger past mentionDays goes to the backlog, where our reaction to a comment is read as last known and our
 * reaction on the issue isn't read at all: an old card's answer doesn't hold up owed's freshness. Every card is also
 * in the backlog, dated from the latest comment or assignment by someone else (the card's opening when there is
 * none): a live item claims that row, so the backlog holds exactly the cards nothing lists, and its count is the size
 * of our queue. `probes` collects the reaction answers the run would read.
 */
function onOurCards(q: Query, reactions: boolean): { items: ItemDraft[]; probes: Probe[] } {
  const days = Number((q.settings as { mentionDays?: number }).mentionDays ?? 30);
  const since = new Date(q.now - days * DAY).toISOString();
  const items: ItemDraft[] = [], probes: Probe[] = [];
  for (const t of q.threads({ state: 'open', isPr: false })) {
    const mine = t.assignees.filter(a => q.isUs(a));
    if (!mine.length) continue;
    let held: Conversation | undefined;
    const conversation = () => held ??= conversationOf(q, t.repo, t.number);
    const prs = q.prsFor(t.repo, t.number);
    const card = { repo: t.repo, number: t.number, title: t.title, related: prs };

    const c = lastWord(q, t);
    const word = c && !weSettled(q, c, conversation, reactions ? { history: c.createdAt < since } : undefined) ? c : null;
    if (word && !reactions) probes.push(reactionProbe(word));
    const handed = handedOver(q, t);
    let hand = handed && !actedAfter(q, t, handed.at, conversation) ? handed : null;
    if (hand && hand.at >= since) {
      if (!reactions) probes.push(issueReactionProbe(t));
      else if (reactedAfter(q, t, hand.at)) hand = null;
    }

    const wordWhy = word ? `${word.author}: ${firstLine(word.body)}` : '';
    const handWhy = hand ? `${hand.actor ?? 'someone'} assigned it to ${hand.assignee}` : '';
    const queue = `assigned:${t.repo}#${t.number}`;
    const live: ItemDraft[] = [];
    const wordItem: ItemDraft | null = word && word.createdAt >= since ? {
      ...card, eventId: word.id, openedBy: word.author, openedAt: word.createdAt, url: word.url,
      family: `comment:${word.id}`, probes: [reactionKey(word)], claims: [queue], why: wordWhy, target: commentTarget(word),
    } : null;
    const handItem: ItemDraft | null = hand && hand.at >= since ? {
      ...card, eventId: hand.at, openedBy: hand.actor, openedAt: hand.at, url: t.url, next: 'pick it up',
      family: `assignment:${t.repo}#${t.number}`, probes: [issueReactionKey(t)], claims: [queue], why: handWhy,
      target: { type: 'thread', id: `${t.repo}#${t.number}` },
    } : null;
    // One item per card: the newer trigger claims the other. If a pack takes the newer one's comment (settling it),
    // that claim goes with it and the older trigger stands on its own.
    if (wordItem && handItem) {
      const [newer, older] = wordItem.openedAt! >= handItem.openedAt! ? [wordItem, handItem] : [handItem, wordItem];
      newer.claims!.push(older.family!);
    }
    if (wordItem) live.push(wordItem);
    if (handItem) live.push(handItem);

    // The backlog row, dated from the latest change by someone else.
    type Change = { at: string; id: string | number; by: string | null; what: string };
    const changes: Change[] = [];
    for (const x of q.comments(t.repo, t.number)) {
      if (!q.isUs(x.author) && !q.isBot(x.author)) changes.push({ at: x.createdAt, id: x.id, by: x.author, what: `${x.author} commented` });
    }
    for (const e of q.assignments(t.repo, t.number)) {
      if (e.event === 'assigned' && !q.isUs(e.actor) && q.isUs(e.assignee)) changes.push({ at: e.at, id: e.at, by: e.actor, what: `${e.actor ?? 'someone'} assigned ${e.assignee}` });
    }
    const latest = changes.reduce<Change | null>((a, b) => !a || b.at > a.at ? b : a, null);
    const dated = latest ?? { at: t.createdAt, id: 'opened', by: t.author, what: 'nobody else since it opened' };
    // A trigger past the window still names what is unanswered.
    const stale = [word && word.createdAt < since ? { at: word.createdAt, id: word.id as string | number, url: word.url, why: wordWhy } : null,
      hand && hand.at < since ? { at: hand.at, id: hand.at as string | number, url: t.url, why: handWhy } : null]
      .filter((x): x is NonNullable<typeof x> => !!x).sort((a, b) => b.at.localeCompare(a.at))[0];
    items.push(...live, {
      ...card, eventId: stale?.id ?? dated.id, openedBy: dated.by, openedAt: dated.at, url: stale?.url ?? t.url,
      family: queue, section: 'backlog', probes: [],
      why: stale ? `from ${stale.at.slice(0, 10)}, past the ${days}-day mention window: ${stale.why}`
        : `assigned to ${mine.join(', ')}; ${dated.what} ${dated.at.slice(0, 10)}`,
    });
  }
  return { items, probes };
}

/**
 * A card that came to us where we haven't acted since: handed to us by someone else, or someone else spoke last on it.
 * Every other open card assigned to us is in the backlog. The comment trigger's family is the comment's, below a
 * mention of the same comment, so a pack kind claims it as it claims mentions, and a pack's settled item for the
 * comment hides it. The kind yields: a card another kind lists, or whose linked PR another kind lists, isn't listed
 * again here.
 */
export const assigned: Kind = {
  id: 'assigned', title: 'On your card', next: 'answer', needs: ['issues', 'comments', 'detail', 'assignments', 'probes'], priority: -1,
  yields: true,
  probes(q): Probe[] { return onOurCards(q, false).probes; },
  run(q) { return onOurCards(q, true).items; },
};

export const genericKinds: Kind[] = [reviewRound, unansweredMention, reviewRequested, assigned];
export type { Review };
