# Packs, probes and the local join

`gh-docket owed` lists what people on GitHub are waiting on someone for. It goes from explicit signals: a card assigned to you, an `@` addressed to you, and the state of a PR's reviews. It never guesses what a comment's text asks for. Four kinds come built in:

- **Unanswered mentions.** A comment that addresses you with `@you`. A reference is not an address: a quoted line, code, a linked reply attribution on the same thread and a possessive (`@you's review`) open nothing. A mention is answered when that person comments on its thread (or on the PR or card linked to it), when they react to the comment with anything but 👀 (which says "on it"), or when the thread is closed after it. So a mention someone else settled clears with a 👍, and the asker sees it. A routine note (`owed.notReplyPatterns`) answers only the ask it reports doing, and an ask for merges into several branches only once every one is reported or merged.
- **On your card.** An open issue assigned to you or your agent, listed when the newer of two triggers is later than your last action on it. Each trigger is settled on its own terms:
  - **Handed to you:** someone who isn't you or your agent assigned it to one of you (a bot's assignment counts). Settled by your reply on the card or a linked PR (a routine note isn't one), your commit on a linked PR, your own assignment change on the card, or your reaction on the issue, anything but 👀, made after the assignment. Its family is `assignment:REPO#N`.
  - **Someone else spoke last:** the latest comment, bots aside, is someone else's. It is listed whatever it says, and answered as a mention is. Only the latest comment counts, and one addressed to other people and not to you, by `@` or by a reply header naming someone else, asks nothing of you; that skip doesn't touch the other trigger. A mention of the same comment is listed instead of it, and a pack kind claims or settles it as it does a mention: its family is `comment:ID`.

  When both stand, the newer is listed and claims the other. A trigger past `mentionDays` goes to the backlog. Every other open card assigned to you is in the backlog too, dated from the latest comment or assignment by someone else, so the backlog count is the size of your queue. A card another kind lists, or whose linked PR another kind lists, isn't listed here again, live or backlog: the kind `yields`.
- **Review rounds to answer.** A review that asked for changes, or commented, on your PR, until you reply after it or push a new commit. A comment on the PR's card that addresses you counts too, answered as a mention is or by your next commit.
- **Requested reviews**, dated from the latest request to you, until you or your agent request changes. Then the author moves next, and only their new request hands the turn back: a push isn't one, since they may not have finished. While your review covers the head (later commits, if any, are merges) the request is settled. Once commits that aren't merges follow it, it is in the backlog, saying who pushed how many commits since your review, with no re-request. An approval or a comment from your side leaves it owed, and so does a request whose time the mirror doesn't know. GitHub's review decision isn't read.

Your team's own conventions (a QA hand-off, a merge bot's failure comment, a board column that means "your turn") go in a pack.

## The pack contract

A pack is a plain ES module that imports nothing from gh-docket. Its default export, or the module itself, is a `Pack` (`src/owed/types.ts`). List its path in `owed.packs`.

```js
export default {
  name: 'acme',
  kinds: [{
    id: 'stale-qa', title: 'QA reports nobody answered', next: 'answer',
    needs: ['issues', 'comments'],        // sources it rests on; default issues, comments, review_comments
    priority: 10,                         // the default for pack kinds; the highest priority in a family is listed
    probes(q) { return []; },             // GETs to run during sync (below)
    run(q) { return [/* ItemDraft */]; }, // a local read: no I/O
  }],
  seeds: [{ name: 'qa-closed', repo: 'widgets', state: 'closed', labels: 'qa' }],
  accounts(settings) { return { agents: { 'dev-a': ['dev-a-bot'] }, bots: ['ci-helper'] }; },
  team(settings) { return ['dev-a', 'dev-b']; },
};
```

[`examples/merge-ready.mjs`](../examples/merge-ready.mjs) is a complete pack to copy from: your approved PRs, listed as "update the branch" when a compare probe says the base has moved on and as "merge" otherwise. `tests/examples.test.ts` runs it.

- **`run(q)`** gets a read-only `Query`: threads, comments, PR detail, an open PR's checks and mergeability (`pull(repo, number)` has `checks` and `mergeable` in GitHub's words; null is "not known", never "passing"; a kind that reads either needs `checks`), branches (`branch(repo, name)`: does a PR head or target it, has it merged), reviews, board status, board moves (`statusChanges(repo, number)`: the card's moves into a column, oldest first, as `{ from, to, at }`; `from` is null when it had no status, and `at` is the board item's last change when the move was seen, so the move was made no later), assignments (`assignments(repo, number)`: who assigned or unassigned whom, oldest first, as `{ event, actor, assignee, at }`, from the repo's issue-events feed since its first pass and, for open issues assigned to the people owed reports on, from their timelines before it), stored probe answers, `sql()`, `mentions()` (the logins a text addresses, references skipped as above), `isUs()`, `isBot()`, and the pack's `settings`. It returns drafts: `repo`, `number`, `eventId` (the upstream event, part of the stable id), `title`, `openedBy`, `openedAt`, `url`, `why`. Optional fields: `section` (`owed`, `unknown` for "can't tell", `backlog`, `settled`), `family`, `claims`, `related`, `probes`, `target`. `target` is what a write verb acts on to settle the item ([writes](writes.md#targets)): `{ type, id }` with `type` one of `issue-comment` or `review-comment` (the comment's id: `ack` reacts to it, `reply` answers it), `review` (the review's id: `reply` answers it) or `thread` (`id` is `repo#number`: `ack` reacts to the card). Leave it out when no verb settles the item, as for a review request, which wants a review.
- **`needs`** names the sources a kind rests on: `issues`, `comments`, `review_comments`, `detail`, `checks`, `board`, `assignments`, `probes`. When one is stale or failed, coverage says so and `owed` exits 2.
- **Reads are shared.** One answer, and every person in `--team`, reads one snapshot. Thread, comment, review, commit, review-request, board-move and assignment reads are memoized across kinds and people, and frozen, so sorting one in place throws. Copy first (`[...q.comments(r, n)].sort(...)`).
- **Errors are reported, not hidden.** A kind that throws becomes an error, and `owed` exits 2 naming it. A pack setting that can't be read should throw too, not return an empty list.
- **`seeds`** are thread lists the mirror must hold before the full backfill, such as closed cards a kind reads. Coverage is incomplete until each one has been read once.
- **`accounts`** merges into `owed.agents` and `owed.bots`. **`team`** is the roster `owed --team` reports on.
- **Families and claims.** Items sharing a `family` (one comment, one review) collapse to the highest-priority kind, so one piece of feedback is listed once. An item's `claims` hide lower-priority items in other families. An item in the backlog never hides a live one.
- **`yields`.** A kind that is a catch-all for cards sets `yields: true`: none of its items is listed when an item of a kind that doesn't yield lists the same thread, a thread the item names in `related`, or names the item's thread in its own `related`. A backlog item hides only a backlog one, and a settled item, which isn't listed, hides nothing. The built-in `assigned` yields.
- **The backlog** is listed newest first; `owed` prints its newest 8, and `--all` prints the rest.
- **Settled.** A kind that knows a piece of feedback needs nothing (a QA report whose every check passed) returns it with `section: 'settled'` and a `why`. It isn't listed; it wins its family and claims as a live item does, so the built-in mention of the same comment isn't listed either. `--json` lists it under `settled`, so an item that went missing can be explained.

### Recognizing linked replies

A pack may export `readReply(text)` on its default object to recognize an attribution written by a team tool. Return `null` for other text. For a match, return `{ url, author, body }` with the parent permalink, the login named in the attribution (or null) and the remaining Markdown. The query accepts links to comments and reviews on the current GitHub issue or PR. It keeps the original stored text intact. A pack calling `q.mentions(text, thread)` gets just the mentions in the remaining body. Quoted prose alone has no parent ID.

## The probe contract

A probe is a GET a kind needs answered (a branch head, a compare, a comment's reactions) so that `run()` stays a local read.

- `probes(q)` returns `{ key, path, ok?, fields? }`.
  - `path` is relative to the API and must start with `repos/<org>/`. Anything else is refused.
  - `ok` lists the HTTP statuses that answer the question (default `[200]`). A branch probe adds 404 to mean "gone". Any other status is stored as an error: the question stays unanswered, and the last valid answer keeps its age.
  - `fields` names the top-level fields to keep (each element's, for a list answer). Leave it out and the whole response is stored. A compare carries every changed file's patch, so a probe that reads `behind_by` should say so.
- Probes run during sync, conditional on the stored ETag, so an unchanged answer is a free 304. A `branches/NAME` probe that keeps only `name`, and a `compare` within one repo, aren't asked at all while their branches haven't moved. Each pass asks new questions first, then at most 40 rechecks older than 10 minutes, within `maxProbes`.
- `q.probe(key)` returns the stored answer, or null: `status`, `data`, `fetchedAt`, `error`, plus the first valid answer ever seen (`firstStatus`, `firstData`, `firstAt`).
- **Every answer a kind reads is evidence**, whether it lists an item or keeps one off the list. Its age counts toward coverage. An answer older than `freshnessMs` is rechecked before `owed` answers; one still too old marks its item STALE and makes `owed` exit 2. Pass `q.probe(key, { history: true })` when only the first answer matters (what was true at some past moment); its age is then ignored.
- An item can name the probes it rests on in `probes`. One that leaves the field out rests on every probe its kind read. gh-docket sets `checkedAt` to the oldest of those answers.

## The local join

`localJoin` is a command (argv array) for facts only one machine knows. It gets `{"cards": ["owner/repo#N", ...]}` on stdin and prints one JSON object keyed the same way, with `{ "summary": "...", ... }` per card. `summary` is shown beside the item, and the rest goes to `--json`. It has 8 s. gh-docket never runs git or another tool itself, and a failed join never fails `owed`.
