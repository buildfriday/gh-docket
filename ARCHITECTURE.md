# Architecture

gh-docket has two halves. A collector keeps a SQLite mirror of one GitHub org current, and reads answer from that mirror instead of from GitHub. One process writes at a time; any number read. The collector and every read use a client that sends GET requests and GraphQL queries, never a mutation. Writing to GitHub is three opt-in verbs with their own client and token ([Writes](#writes)).

The design rests on one rule: **a read that can't be sure says so.** Every source records when it last caught up and what went wrong, and every read reports how old its data is. When something it depends on is stale or failed, the command still answers but exits 2 and names the source. It never prints a clean empty list it can't back up.

## Layout

| Path | What it holds |
|---|---|
| `src/main.ts` | Command dispatch and the usage log line each command writes. |
| `src/config.ts` | Config loading and defaults. An unknown key is an error. |
| `src/token.ts` | Reads the token from a file, an env var or a command. Never argv. |
| `src/db.ts` | A thin wrapper over `node:sqlite`. |
| `src/cli/` | One file per command, plus `fresh.ts` (sync before a read), `tokens.ts` (reader tokens and card forms), `reads.ts` (shared card reads), `help.ts` (command help and the root task table) and `gh-*.ts` (GitHub CLI reads). |
| `src/mirror/store.ts` | Schema, migrations, the writer and reader connections. |
| `src/mirror/sync.ts` | One collector pass: the order of everything below. |
| `src/mirror/github.ts` | The GitHub client: quota floor, back-off, the reader check, the mutation guard. |
| `src/mirror/feeds.ts`, `ingest.ts` | REST list feeds and the upserts they feed. |
| `src/mirror/detail.ts` | PR detail over GraphQL: the open-PR scan, thread resolution, detail batches. |
| `src/mirror/checks.ts` | Whether each open PR's checks pass and whether it merges cleanly. |
| `src/mirror/board.ts` | One Projects v2 status field. |
| `src/mirror/assignments.ts` | Who assigned whom: the issue-events feed and the timeline reads that cover history before it. |
| `src/mirror/probes.ts`, `probe-phase.ts`, `branch-answers.ts` | Probes: GETs that owed kinds declare. |
| `src/mirror/reconcile.ts` | A complete read of one thread (`issue --refresh`, `card --refresh`), the only path that marks deleted comments. |
| `src/mirror/lock.ts` | The cross-process writer lock. |
| `src/mirror/health.ts` | Whether one source is current, the test owed's coverage and the reads both apply. |
| `src/write/` | The opt-in writes: `github-writer.ts` (the writer's client), `cycle.ts` (who, live read, already, gates, one write, read-back), `targets.ts` (what a verb acts on), `gates.ts` and `types.ts` (the gate contract). Loaded only by the write verbs. |
| `src/owed/` | The owed engine: `engine.ts` (items, coverage, evidence), `kinds.ts` (the generic kinds), `query.ts` (what kinds may read), `load.ts` (packs), `join.ts` (the local join), `types.ts` (the pack contract). |
| `tests/` | Mirrors `src/`. Every test runs against a temporary store and a fake GitHub. |

## The store

- **One file, WAL mode.** Readers open it read-only and see the last committed snapshot, so a sync in progress never blocks a read. Readers never write, migrate or checkpoint.
- **One writer.** A sync holds `<store>.lock`, a separate SQLite file kept in `BEGIN IMMEDIATE` for the whole pass. Process death releases it, and a live holder is never stolen from.
- **Schema.** `store.ts` holds the DDL for a fresh store and a `MIGRATIONS` step per version. The writer runs pending steps under the lock. A reader that finds a different schema refuses with "run gh-docket sync to migrate" rather than misreading columns.
- **Sequence numbers.** Every change takes the next value of one store-wide sequence, and changed rows carry it. A read prints a reader token binding the store's generation (a random id made with the store), the exact query and the sequence it saw. `--since TOKEN` returns rows with a higher sequence. A token from another store, or for another query, is refused instead of answering "no changes".
- **Upserts are no-ops when nothing a reader can see changed**, so an unchanged row keeps its sequence and never shows up as a delta. A row older than the stored one never overwrites it.
- **A row deleted outright leaves no sequence behind**, so the card it belonged to takes one instead (`touchThread`): a board item a full pull no longer sees, a board item that now points at another card, and a closing link a PR's detail no longer lists. A deleted comment is a tombstone row and carries its own.
- **Search** is a contentless FTS5 index kept by triggers on threads, comments, review comments and reviews.
- **`source`** has one row per feed, scan or phase: cursor, last success, when it last caught up, last error. `gh-docket status` prints it, and owed's coverage reads it.

## A sync pass

`syncPass` (`sync.ts`) runs under the lock with a deadline (120 s by default, 20 s for a sync a read starts). Each source records its own success or error, so one failing repo or feed leaves the rest current.

1. **Setup.** Honor a stored `Retry-After`. Read both quotas from `/rate_limit`, confirm `/user` is the configured `reader`, and list the org's repos (hourly). A repo that leaves the listing stops counting.
2. **Side by side:**
   - **Head feeds** (REST): issues, comments and review comments per repo, plus one-time seeds (every open thread, any lists packs declare, and every thread with a milestone).
   - **Assignments** (REST): each repo's issue-events feed, for its assigned and unassigned events (below).
   - **The board** (GraphQL): a two-day incremental pull every pass, plus an hourly full pull that removes items gone from the board.
   - **The open-PR scan and detail** (GraphQL), and beside them each open PR's checks and mergeability.
   - **The decisive recheck** (REST): every probe answer that decided `owed.who`'s list last time. The probe step works the list out from the new rows and asks anything else that decides it now.
3. **Rereads.** Threads whose stored row other facts contradict, read one at a time (below).
4. **Assignment history** (GraphQL): the timelines of open cards assigned to the people owed reports on whose assignment no stored event explains.
5. **Probes.** New questions first, then rechecks of older answers, within `maxProbes`.
6. **Backfill**, only with `--backfill`: older history, then detail for closed PRs.

### Feeds

A feed walks forward by `updated` from its stored cursor. Every request is page 1 of `since = cursor - 1s`, so there's no deep pagination, and an item edited mid-walk moves ahead of the cursor and is read later. The cursor moves in the same transaction as the rows it covers. A page whose 100 rows all share one second is paged within that second. The walk leaves that second only once two enumerations in a row find the same ids, because an edit between page requests can shift a row into a page already read. In the steady state the request is conditional on its ETag, so a quiet repo costs a free 304.

Head feeds start `seedDays` back. Backfill feeds walk older history and stop where the head feed starts. That start is one stored value per feed, so no rows fall between the two.

A thread's milestone and issue type come with its REST payload. Rows stored before schema 6 have neither, so the migration runs the open seed once more, and the milestone seed (`milestones:<repo>`) lists every thread with a milestone, open or closed, once. Until that seed finishes for a repo, "no milestone" can't be told from "not read since". Owed's coverage doesn't wait on it, since no kind reads milestones.

The issue list sorts and filters by an index that can lag the issue itself, by minutes and, during an outage, by hours. A row whose index catches up after the cursor has passed its time is never listed again, and neither is an edit made in the same second as the row's last read, since it doesn't move `updated_at`. So after the issues feed catches up, one more request reads the list newest first from 30 minutes behind the cursor (`trail:<repo>` in `status`), and the pass then rereads the rows other facts contradict:

- **A comment newer than its thread's row.** A new comment moves its issue's `updated_at`, and the comments feed doesn't lag this way, so the row missed an update.
- **A PR stored as open that a complete open-PR scan doesn't list.** It closed or merged. Its detail is read again too: leaving the scan, it left the only path that read its detail.

Each is a GET of the one issue (a GraphQL batch for the detail), at most 20 a pass, newest evidence first. An issue that moved to another repo answers from its new home and is reported, not stored. `reread` in `status` holds the last pass's count and failures.

### Assignments

Who handed a card to whom isn't on the issue, only in its events. GitHub's repo issue-events list takes only `per_page` and `page`, and documents no order or retention; it is observed newest first. So each pass reads from page 1 back to the checkpoint, the newest event of any type that the last complete walk saw, and stores the assigned and unassigned events. The checkpoint moves only when a walk reaches the old one, in the transaction that stores its last page. A walk cut short resumes at the same page next pass: new events push older ones to later pages, so it can read one twice but skips none. A list that ends before the checkpoint has dropped events, and the source reports it. Page 1 is conditional, so a quiet repo is a free 304; each event embeds its issue, so the page also changes when one of those issues does.

The feed starts at its first pass. For history before it, the pass reads the timelines of open cards assigned to the people owed reports on (`owed.who`, a pack's roster, anyone the pass rechecks, with their agents; every open assigned card when there is no one) where no stored event says who assigned them: up to 40 a pass, 20 to a GraphQL query, the last 20 assignment events each.

GitHub can shorten a heavy query's timelines with no error: some issues come back with only their oldest events, and a `totalCount` shortened to match, so nothing in the answer tells. What does: after a batched answer is stored, every current assignee the pass asks about should have an assignment as their latest stored event. A card that passes is marked read. One that fails is read again alone in the same pass, time permitting, and that read marks it read whatever it holds, so a card nobody can explain isn't read forever. A shortened answer that happens to end on an assignment of the same person passes, though a later reassignment may be missing; small batches make that rarer, and the feed stores every assignment from its first pass on. A card marked read is not read again until it changes. A query costs one point of GraphQL quota up to 100 timelines, so a pass costs 2 points for its batches and 1 for each card read again alone: 42 at most, only while cards are unexplained, and nothing once no card is left. Reads stored before this check were marked read whatever the answer held, so once per store (a `meta` key marks it) the pass forgets every read, and the cards still unexplained are read again under the check. `assignment-history` in `status` is seeding, with the number of cards left, until no card is left.

### PR detail

The REST feeds don't move when a review is dismissed or a thread is resolved, so the pass checks separately:

- **The open-PR scan** reads every open PR's head, review decision, draft flag and counts (one GraphQL page for most repos; a large repo is walked from both ends until the walks meet) and compares them with the store.
- **Thread resolution** asks, by node id, about every thread the store holds as unresolved.
- **Detail** is read in GraphQL batches for each PR either check flags: reviews, review threads, the last 40 commits, review requests with when they were made, and closing references.

**Checks and mergeability** move without the PR's `updatedAt`, so every pass reads both for every open PR, as one word each: which check failed is `gh pr checks`. They are their own read (`checks.ts`), never part of the scan. Working mergeability out is slow (7.4 s for a page of 100 PRs just after the base branch moved, against GitHub's 10 s limit), and owed can't answer without the scan. Each answer belongs to the head it was read for, so a push clears it. Null means not known and is shown as unknown: GitHub is still working it out, the field failed, or the read has failed for 15 minutes. Checks finishing gives the PR a new sequence, so `cards --wait` returns on it. A change in mergeability doesn't, because one merge into the base changes every PR there at once.

A partial answer never deletes a stored fact. Only `NOT_FOUND` means a PR is gone, a capped list only adds, and a field error fails that PR's read instead of storing nulls.

### Probes

A probe is a GET an owed kind declares (a branch head, a compare, a comment's reactions) so that the kind itself can stay a local read with no I/O. Probes run during sync, conditional on the stored ETag. The answer is stored with its time, and so is the first valid answer ever seen. A probe names the statuses that count as answers (`ok`) and the fields it reads (`fields`); the rest of the response isn't stored.

GitHub takes seconds over a branch or a compare on a large repo, even to answer 304, and only a branch moving can change either. So a pass reads the repo's branch list once and asks only for the answers whose branches have moved since they were last asked (`branch-answers.ts`). A branch probe that keeps more than `name`, and a compare with a fork, are always asked. The list is checked, not trusted: each pass also asks up to five of the answers it could have settled, longest unasked first, once they are 30 minutes from their last direct answer. If one contradicts the list and the branches still haven't moved on a second read, the repo's probes are all asked directly for an hour, and `status` shows the error on `branch-answers`.

### Quota and failure

Every read request goes through `GitHub` (`github.ts`):

- A pass stops when REST or GraphQL remaining falls below `apiFloor`, which leaves the rest for anything else using the token. When only GraphQL is low, the REST work (feeds and probes) still runs.
- `Retry-After`, a 429, an exhausted quota and a secondary rate limit are back-offs: the time is stored, and passes don't start until it passes.
- A GraphQL query that looks like a mutation is refused before it is sent.
- The pass's deadline aborts requests in flight; a source cut short records that it didn't catch up.

## Reads

- **Freshness.** A read whose mirror is older than `freshnessMs` (5 minutes) runs one bounded pass first (`fresh.ts`). If many readers find it stale at once, each waits for the lock, looks again and does nothing if another just synced. If the pass can't run (lock, quota, error), the read answers from what it has and says how old that is. Run `gh-docket sync` on a schedule and reads never need to.
- **Exit codes.** `0` current and complete; `2` answered, but stale or incomplete, and the output says what; `1` error.
- `issue` and `card` read one thread and what links to it. Both take a card as `N`, `#N`, `REPO#N`, `OWNER/REPO#N` or a GitHub issue or pull request URL. `card` exits 2 when a part of the card it shows isn't current: the feeds, the board, the open-PR scan and detail, or a milestone its repo's seed hasn't reached. `--refresh` on either is the complete read of the one thread.
- `cards` reads many cards at once, each table once for all of them (one JSON parameter of refs, `json_each`). Its token's query is `cards:` and the sorted refs, so a token from another list is refused. A card is in a `--since` delta when the highest sequence among its rows, or a linked thread's (thread, comments, reviews, review threads and comments, PR detail, board items), is past the token's. `--wait` opens the reader every 2 s and compares again until one moves or the time is up; it never syncs, and the scheduled sync stores the change it wakes on.
- `list` selects the cards matching every filter in one query, then prints them as `cards` does. Whether the list is whole rests on different sources per filter, each checked as owed's coverage checks it: the issues feed always; the open seed for open cards; for closed cards the issues backfill, or with `--milestone` the milestone seed (it lists every thread with a milestone, whatever its age); the milestone seed for `--milestone`; the board for `--status`, plus any card in a matching column the mirror doesn't hold.
- `comment` prints one stored comment's body exactly as stored, by id (conversation comments, then review comments) or by the anchor of a GitHub URL. It never syncs and is as current as its feed. `--refresh` GETs that one comment under the writer lock and stores it through the feeds' upserts; a 404 can mean "not readable with this token", so it never removes the stored copy.
- `search` uses the FTS index. `sql` runs one read-only `SELECT`. `status` prints every source. `stats` summarizes the usage log.

### GitHub CLI compatibility

`gh-shaped.ts` routes the supported read forms before native flag parsing because gh's `--json` consumes a field list. `gh-read.ts` reads one snapshot without triggering sync and closes it before filtering. `gh-data.ts` tracks the sources each projection relies on. Listing closed threads needs history, and a branch filter also needs detail for rows it might exclude. Diagnostics stay on stderr so scripts receive bare JSON, and a current read writes none, so a harness that merges stderr into stdout still gets JSON that parses. When the mirror can't answer, or only with old or partial data, and the config sets `liveReads`, `gh-live.ts` runs the same command through gh as the caller, aimed at `defaultRepo` or the mirrored org unless the caller named one. It runs only commands on its list of reads; for `api` it must recognise every flag, and anything it can't prove is a read is named instead of run. gh's output and exit code pass through unchanged, so exit 0 means current data either way. An alias that puts gh-docket behind the name `gh` would undo that: a caller checking its own fresh post would be answered from before it.

`gh-jq.ts` uses PATH jq with no shell so the CLI keeps zero runtime packages. gh uses gojq. Only static selectors and a subset of expressions can be checked here. A missing key would otherwise silently yield null, so the check uses the available paths even for empty arrays and refuses dynamic lookups. `gh-api.ts` keeps page boundaries for filtering and slurping.

For a **manual live comparison**, build first and run `node scripts/compare-gh.mjs acme/widgets issue:42 pr:43` with approved targets. This spends GitHub quota through gh. Each target compares a view with the local bundle. `--rest` adds two paginated GETs per target. Only the mirrored fields are compared, with label and assignee order ignored. Differences are reported by JSON path. The test suite never runs this script.

## owed

`owed` answers one question: what are people on GitHub waiting on this person for? It is computed fresh on every call from the mirror, with nothing cached between calls.

- **Kinds** produce items. Four are generic: unanswered mentions, an assigned card handed to you or where someone else spoke last, review rounds to answer, and requested reviews. Packs add more (`docs/packs.md`). A kind gets a read-only `Query` and returns drafts, and it never does I/O.
- **One snapshot.** All kinds, and every person in `--team`, read one transaction. Reads are memoized across kinds and people and frozen, so a kind that sorts a shared list in place throws instead of reordering the next one's.
- **Sections.** `owed` (do it), `unknown` (can't tell yet, for example a probe never answered), and `backlog` (past a window such as `reviewDays`, an open card assigned to you that nothing lists, or a requested review whose author pushed after you asked for changes and hasn't asked again; newest first, each with its date).
- **One item per piece of feedback.** Items in one `family` (a comment, a review) collapse to the highest-priority kind, and an item can `claim` other families. A live item always beats a backlog one. A kind that `yields` (the assigned-card kind) isn't listed for a card another kind lists, directly or through its linked PR.
- **Coverage** checks every source the kinds rest on, for every repo that counts: feeds caught up within `freshnessMs`, one-time seeds finished, readable repos, the board's last full pull under 3 hours old, the scan and detail for repos with open PRs, and the checks read there for a kind that needs it.
- **Evidence.** Every probe answer a kind reads, whether it lists an item or keeps one off the list, is evidence. Its age counts. The scheduled pass rechecks `owed.who`'s evidence every time, and a read whose evidence is older than `freshnessMs` runs a probes-only pass first. An item resting on an answer that is still too old is marked STALE, and `owed` exits 2.
- **The local join** is an optional command that adds facts only one machine knows (a local branch, a session's state) beside each item. It can't change an answer, and a failed join never fails `owed`.

## Writes

`ack`, `reply` and `post` are off until the config has a `write` block, and dispatch loads them, their client and their token only when one of them runs; no read and no sync touches any of it. [docs/writes.md](docs/writes.md) is the user's view and the gate contract; this is how it holds together.

- **Who.** `GitHubWriter` is its own class, not a loosened `GitHub`. It GETs `/user` with the writer's token before anything else and refuses unless the login is the writer the call named. It stops on a back-off and never repeats a write.
- **Already, without a journal.** Before sending, the live read checks our latest comment in the thread or our reactions on the target. Matching text returns `already` while ours is the newest comment. If someone else replied since, the command refuses and identifies the matching comment. After a different comment from our account, the same text can be posted again. Inspect the thread before retrying an uncertain write.
- **The mirror is written only from reader reads.** After a write, the read client fetches it again with the reader's token under the writer lock and stores it through the feeds' upserts (for `ack`, the reaction probe `owed` reads), so their newer-wins checks apply and nothing only a writer can see enters the mirror. When the reader can't see it, the writer's read verifies it and nothing is stored (`mirror: "skipped"`); when the lock stays busy for 10 s, the next sync stores it (`"pending"`). A busy lock never fails a write that succeeded.
- **Targets are typed.** An owed item carries the `target` a verb acts on (a comment, a review, or the card), set by the kind that made it, so an item id resolves to what to react to or answer, and a verb refuses a target it can't settle, naming the one that can.
- **Gates** are commands, run with no shell, each with one deadline, their output drained and capped. Before a write, the first that doesn't allow refuses it; after, a failure is a warning carrying its input.

## Invariants

These are what the tests defend. A change that breaks one needs a very good reason and a new test.

- Reads never write to GitHub, and no read or sync loads a writer token.
- A write goes out only as the account the call named.
- A write never passes text through argv.
- Each invocation sends at most one write. An unverified write exits 4 and identifies the target to inspect.
- The mirror is written only from reads made with the reader's token.
- One writer at a time. Readers never write.
- A partial or failed answer never deletes a stored fact.
- A cursor moves only in the transaction that stores its rows.
- A read that can't be sure exits 2 and names why.
- Unchanged data produces no new sequence numbers, so `--since` deltas are exact.
- Organization-specific rules live in packs, not in `src/`.
