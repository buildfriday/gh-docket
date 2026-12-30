/**
 * The contract between gh-docket and an owed pack. A pack is a plain ES module that imports nothing
 * from gh-docket: it is handed a read-only Query and returns plain objects.
 */

export interface Thread {
  repo: string; number: number; isPr: boolean; state: 'open' | 'closed'; stateReason: string | null;
  title: string; body: string | null; author: string | null; createdAt: string; updatedAt: string;
  closedAt: string | null; mergedAt: string | null; url: string; labels: string[]; assignees: string[];
}
export interface Comment {
  kind: 'comment' | 'review_comment'; id: number; repo: string; number: number; author: string | null; authorType: string | null;
  body: string; createdAt: string; updatedAt: string; url: string;
  reviewId?: number | null; inReplyTo?: number | null; path?: string | null;
}
export interface Pull {
  repo: string; number: number; author: string | null; headRef: string | null; headSha: string | null; baseRef: string | null;
  draft: boolean; merged: boolean; reviewDecision: string | null; threadsUnresolved: number;
  detailAt: string | null; detailError: string | null;
  /**
   * An open PR's checks on its head, as a whole: SUCCESS, FAILURE, ERROR, PENDING, EXPECTED, or NONE when it has none.
   * Null when not known, which is never "passing". A kind that reads it needs 'checks'.
   */
  checks: string | null;
  /** MERGEABLE or CONFLICTING, against `baseRef`. Null when not known, as for some minutes after the base moves. Needs 'checks'. */
  mergeable: string | null;
}
export interface Review {
  id: number; repo: string; number: number; author: string | null; state: string; body: string;
  commit: string | null; submittedAt: string | null; url: string | null;
}
export interface ReviewThread {
  id: string; resolved: boolean; outdated: boolean; path: string | null; line: number | null; reviewId: number | null; comments: Comment[];
}
export interface Commit {
  oid: string; position: number; author: string | null; committedAt: string; authoredAt: string; parents: number; headline: string;
}
export interface ProbeResult {
  key: string; path: string; status: number | null; data: any;
  firstStatus: number | null; firstData: any; firstAt: string | null; fetchedAt: string | null; error: string | null;
}
export interface Ref { repo: string; number: number }
/** A linked attribution at the start of a comment. body is the text following it. */
export interface ReplyReference { url: string; author: string | null; body: string }
export type ReplyReader = (text: string) => ReplyReference | null;
/** Someone assigned or unassigned someone on a thread. `actor` did it; null when GitHub names no one (a deleted account). */
export interface Assignment { event: 'assigned' | 'unassigned'; actor: string | null; assignee: string; at: string }

export interface Query {
  /** Epoch ms the answer is computed for. */
  now: number;
  /** The pack's own settings from config, untouched. */
  settings: Record<string, unknown>;
  /** The person asked about, and the person plus their agents. */
  who: string;
  us: ReadonlySet<string>;
  isUs(login: string | null | undefined): boolean;
  isBot(login: string | null | undefined): boolean;
  thread(repo: string, number: number): Thread | null;
  threads(filter?: {
    repo?: string; state?: 'open' | 'closed'; isPr?: boolean; label?: string; assignee?: string; author?: string; updatedSince?: string;
  }): Thread[];
  /** Issue comments, oldest first, deleted ones left out. */
  comments(repo: string, number: number): Comment[];
  reviewComments(repo: string, number: number): Comment[];
  /** Issue and review comments created since an ISO time, oldest first. */
  /** `mentioning` keeps comments containing an @; `issueOnly` leaves out review comments. */
  commentsSince(since: string, filter?: { repo?: string; author?: string; mentioning?: boolean; issueOnly?: boolean }): Comment[];
  pull(repo: string, number: number): Pull | null;
  /** A branch some PR in the repo heads or targets, case aside, or null. `merged` when the latest PR from it merged. */
  branch(repo: string, name: string): { merged: boolean } | null;
  reviews(repo: string, number: number): Review[];
  reviewThreads(repo: string, number: number): ReviewThread[];
  /** Recent commits, oldest first. `parents > 1` is a merge commit. */
  commits(repo: string, number: number): Commit[];
  reviewRequests(repo: string, number: number): string[];
  /** When that reviewer was last asked for a review, or null when the mirror doesn't know. */
  reviewRequestedAt(repo: string, number: number, reviewer: string): string | null;
  /** PRs that close the card or name it in their branch. */
  prsFor(repo: string, number: number): Ref[];
  /** Cards a PR closes or names. */
  cardsFor(repo: string, number: number): Ref[];
  /** Board status, or null when the card is not on the board. */
  status(repo: string, number: number): string | null;
  /** When the card's board item last changed, or null off the board. Its status was set no later than this. */
  boardUpdatedAt(repo: string, number: number): string | null;
  /**
   * The card's moves into a board column, as the mirror saw them, oldest first. `from` is null when the card had no
   * status before (first seen on the board, or its status had been cleared). `at` is when the board item last changed
   * as of seeing the move, so the move was made no later.
   */
  statusChanges(repo: string, number: number): Array<{ from: string | null; to: string; at: string }>;
  /**
   * Who assigned or unassigned whom on the thread, oldest first: every event the issue-events feed has seen since its
   * first pass, and for open issues assigned to the people owed reports on, the last 20 from before it. An empty list
   * means none of those saw an assignment, not that the thread was never assigned.
   */
  assignments(repo: string, number: number): Assignment[];
  /**
   * A stored probe answer. Every answer a kind reads is evidence: its age counts toward owed's coverage
   * whether it lists an item or keeps one off the list. Pass `history: true` when only the first answer is
   * used (what was true at some past moment), so its age doesn't matter.
   */
  probe(key: string, options?: { history?: boolean }): ProbeResult | null;
  /** Read-only SQL for the question nobody planned. */
  sql(text: string, ...params: Array<string | number | null>): Array<Record<string, unknown>>;
  /**
   * Logins addressed with @, lowercased. Skips quotes, code and possessives. Pass the thread to recognize a
   * linked attribution on that issue or PR.
   */
  mentions(text: string | null | undefined, thread?: Ref): string[];
  replyReference(text: string, thread: Ref): ReplyReference | null;
}

/**
 * `settled`: the kind knows this feedback needs nothing (a report whose every check passed). It is never listed, and it
 * wins its family and its claims as a live item does, so another kind's item about the same comment isn't listed either.
 */
export type Section = 'owed' | 'unknown' | 'backlog' | 'settled';
export interface Item {
  kind: string; repo: string; number: number;
  /** The upstream event this item is about: a review, comment or report id. Part of the stable id. */
  eventId: string | number;
  title: string; openedBy: string | null; openedAt: string | null; url: string;
  next: string; why: string; section: Section;
  /** Items about the same feedback share a family; only the highest priority one is listed. */
  family?: string; priority?: number;
  /** Families this item covers: a mention answered by the same action is not listed twice. Only a higher-or-equal priority item claims. */
  claims?: string[];
  /** Extra links: the PR for a card, the card for a PR. */
  related?: Ref[];
  /**
   * Probe keys whose answers this item's listing rests on: if one changed, the item could close. A sync run
   * for owed rechecks them before other probe work, and owed reports the oldest of their answers. A kind that
   * reads probes and leaves this out is taken to rest on every probe it read.
   */
  probes?: string[];
  /** Set by gh-docket: when the oldest answer in `probes` was fetched, or null when one was never answered. */
  checkedAt?: string | null;
  /**
   * What a write verb acts on to settle this item: a comment (ack reacts to it, reply answers it), a review (reply
   * answers it) or the thread itself (ack reacts to the issue; `id` is `repo#number`). Left out when no verb settles it,
   * as for a review request, which wants a review.
   */
  target?: ItemTarget;
}
export interface ItemTarget { type: 'issue-comment' | 'review-comment' | 'review' | 'thread'; id: number | string }
export type ItemDraft = Omit<Item, 'kind' | 'next' | 'section' | 'checkedAt'> & Partial<Pick<Item, 'kind' | 'next' | 'section'>>;

/** `ok`: the HTTP statuses that answer the question (default 200). Any other is an error, not an answer. */
import type { Probe } from '../mirror/probes.js';
export type { Probe };
export interface Kind {
  id: string;
  title: string;
  next: string;
  section?: Section;
  /** Sources this kind's answer depends on: 'issues', 'comments', 'review_comments', 'detail', 'checks', 'board', 'assignments', 'probes'. */
  needs?: string[];
  priority?: number;
  /**
   * The kind is a catch-all for cards: none of its items is listed when an item of a kind that doesn't yield lists the
   * same thread, a thread the item names in `related`, or names the item's thread in its own `related`. A backlog
   * item never hides a live one, and a settled item, which isn't listed, hides nothing.
   */
  yields?: boolean;
  /** GETs to run during sync, so run() stays a local read. */
  probes?(q: Query): Probe[];
  run(q: Query): ItemDraft[];
}
export interface SeedQuery { name: string; repo?: string; state?: 'open' | 'closed' | 'all'; labels?: string; assignee?: string }
export interface Pack {
  name: string;
  /** Read a team's reply attribution. The query checks that its permalink belongs to the current thread. */
  readReply?: ReplyReader;
  kinds?: Kind[];
  /** Thread lists the mirror should hold before full backfill (closed cards a kind reads). */
  seeds?: SeedQuery[];
  /** Who acts for whom, and which accounts are bots, from the pack's own sources. */
  accounts?(settings: Record<string, unknown>): { agents?: Record<string, string[]>; bots?: string[] };
  /** The people `owed --team` reports on, by login. */
  team?(settings: Record<string, unknown>): string[];
}
