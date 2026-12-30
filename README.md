# gh-docket

**What are people on GitHub waiting on you for?** gh-docket keeps a local SQLite mirror of one GitHub org and answers that from it in about two seconds: review rounds to answer, mentions nobody has answered, cards handed to you or where someone else spoke last, reviews requested of you, and whatever your team's own conventions add. The same mirror answers card reads, full-text search and SQL without touching the API.

```
$ gh-docket owed
dev-a owes 4 · data 2m old

answer (2)
  #412    3d  rev-b: can you check the migration on staging before we ship?
        Move invoices to the new ledger  https://github.com/acme/app/issues/412
  #398    5h  rev-c: the retry loop still swallows the error
        Retry webhook deliveries  https://github.com/acme/app/issues/398

answer the review (1)
  #405 (#398)    1d  rev-b changes requested, 2 open threads: two nits, otherwise good
        Retry webhook deliveries with backoff  https://github.com/acme/app/pull/405

review (1)
  widgets#420    6h  dev-a requested by rev-c
        Cache the price table  https://github.com/acme/widgets/pull/420

read them from the mirror
  in full       gh-docket owed --full, or gh-docket owed <number>...: each message whole, what was said since, its PR
  a comment     gh-docket comment <url>
  a whole card  gh-docket card <number>
  every card    gh-docket cards 412 398 405 widgets#420
```

GitHub notifications tell you something happened. They don't tell you whether you already answered it, whether someone else did, or whether the card closed since. gh-docket works that out from the threads themselves, and when it can't be sure (a feed behind, a check never answered) it says so instead of printing a clean list.

The collector and every read use a client that sends GET requests and GraphQL queries, never a mutation. Three write verbs, off until you configure them, settle what `owed` lists: a 👍, a reply where the ask was made, a new comment. They use their own client and token, check the token's account, run your gates, and read back what they wrote.

## Commands

| Command | What it answers |
|---|---|
| `gh-docket owed [--who LOGIN] [--team]` | What a person, or each person on a roster, owes others, grouped by next action. |
| `gh-docket owed --full`, `gh-docket owed N N…` | The same list, or only those cards, ready to act on: each message whole, a review's open comments on the code, the last things said since, and where each PR stands. |
| `gh-docket card N` | A card or PR and everything linked to it as one read: body, comments, reviews, open threads, commits, board status and moves, milestone and issue type. A clipped body names the read that prints it whole, and the last line is the `--since` read that shows only what changes next. |
| `gh-docket cards N N…` | Many cards, one line each: state, column, assignees, milestone, labels, and each linked PR's state, decision, head, open threads, checks and conflicts. `--since TOKEN --wait SEC` returns when one of them moves; the last line is that read, filled in. |
| `gh-docket list --status TEXT --assignee none` | The open cards matching every filter given (column, assignee, milestone, label, state, repo, PRs or issues), one line each. Exits 2, naming the source, while a source the list rests on isn't whole. |
| `gh-docket comment ID\|URL` | One comment, its body exactly as GitHub gave it, with author, thread and times. `--refresh` reads it from GitHub. |
| `gh-docket issue N` | One thread as JSON, with a reader token for `--since` deltas. |
| `gh-docket search TEXT` | Full-text search over threads, comments and reviews. |
| `gh-docket sql QUERY` | One read-only `SELECT` against the mirror. |
| `gh-docket ack ITEM\|COMMENT` | Opt-in: a 👍 that settles an ask, then `owed` drops it with no sync. |
| `gh-docket reply ITEM\|COMMENT --body FILE` | Opt-in: answer a conversation comment with a link to its source, or reply inside a review thread. |
| `gh-docket post N --body FILE` | Opt-in: a new comment on a card or PR. Running it again posts nothing. |
| `gh-docket sync` / `gh-docket backfill` | Keep the mirror current / walk older history. |
| `gh-docket status` / `gh-docket stats` | Every source's freshness and errors / what commands cost. |

A card is `N` or `#N` in `defaultRepo`, `REPO#N` in the org, `OWNER/REPO#N`, or a GitHub issue or pull request URL. `gh-docket --help` lists tasks and commands. `gh-docket CMD --help` shows one command with its flags. Reads exit `0` when current and complete, `2` when stale or incomplete, or `1` on error. A write prints one JSON object and exits `0` done, `2` refused before sending, `4` sent but unverified, or `1` error ([writes](docs/writes.md)).

## GitHub CLI reads

Use the same commands under an installed alias such as `ghx`. These forms read one local snapshot and never sync. A current read writes nothing to stderr, as `gh` doesn't. With `liveReads` set in the [configuration](docs/configuration.md), a read the mirror can't answer runs through `gh` itself. Without it, on exit 2, the age, missing sources and a suggested `gh` command go to stderr. Check the exit code before using stdout. An unsupported field or flag exits 2 without JSON. Stale reads can still produce JSON with exit 2.

```sh
gh-docket issue view 42 -R acme/widgets --json title,labels,comments,projectItems
gh-docket pr view 43 --json headRefOid,baseRefName,reviewDecision
gh-docket api repos/acme/widgets/issues/42/comments --paginate --jq '.[] | .user.login'
gh-docket api repos/acme/widgets/pulls/43/comments --paginate --slurp
gh-docket pr list --state open --base main --json number,title,headRefName
gh-docket search issues "slow build" --repo acme/widgets --json number,title,state
```

- **View** uses `--repo` or `defaultRepo`. Without `--json` it prints the title, state, URL and body. See `gh-docket pr --help` for the supported fields. Use `gh` for files, diff statistics, mergeability, checks, editor metadata and PR creation times. The mirror holds the issue creation time, which can differ from the PR's.
- **Nested objects** carry the fields the mirror stores. Labels have names, assignees have logins, and project items have `status.name` for the configured board only. The mirror lacks project titles, label colors and conversation comment node IDs. Use the REST form for numeric comment IDs. Issue type names are available on schema 6 rows, with uncertain older rows flagged.
- **REST** supports `repos/OWNER/REPO/{issues|pulls}/N` and their `/comments` lists. The issues path includes PR conversations. The pulls path returns inline review comments. Lists default to 30 rows. Use `?page=2&per_page=50` or `--paginate` for all pages (100 per page by default). Add `--slurp` to preserve page boundaries.
- **Review locations** include `path` and `original_commit_id`. Use `gh` for `commit_id`, `line` or `original_line`. GitHub can move a comment to another commit without changing its update time, and the mirror combines current and original line numbers.
- **Filtering** uses an optional `jq` on PATH. Static selectors, simple pipelines, object projections, `map` and `select` work. Unsupported expressions and missing fields exit 2, even on empty pages. With `--paginate`, jq sees each page separately. Use an external pipe for complex transforms or to filter the combined `--slurp` result.
- **PR list** defaults to the newest 30 open PRs. It supports scalar view fields and milestone. **Issue search** uses local full-text ranking over titles and bodies in mirrored repos. Matching and order can differ from GitHub. Narrow with `--repo` and `--state`. Both take `--limit`. The native `search TEXT` also searches comments and reviews.

## Quick start

You need Node 22.16 or later (gh-docket uses the built-in `node:sqlite`) and a read-only GitHub token for the org ([configuration](docs/configuration.md) lists what it needs).

```sh
git clone https://github.com/buildfriday/gh-docket && cd gh-docket
npm ci && npm run build
```

Write `~/.config/gh-docket/config.json`:

```json
{
  "org": "acme",
  "reader": "your-login",
  "token": { "command": ["gh", "auth", "token"] },
  "owed": { "who": "your-login" }
}
```

Then sync and ask:

```sh
node dist/gh-docket.mjs sync      # the first passes read 60 days of history; repeat until `status` shows every feed caught up
node dist/gh-docket.mjs owed
```

For a stable command, `node install.mjs --bin ~/.local/bin --apps ~/.local/share/gh-docket --config ~/.config/gh-docket/config.json` runs the tests, builds, copies the bundle into a folder named for the commit, checks that the copy starts and reads the store, then writes `gh-docket` entry points (sh, PowerShell and cmd), and one more set for each `--alias NAME`. Each passes its own name in `GH_DOCKET_NAME`, so the help speaks the name you typed. `--copy FILE` also writes the bundle to one fixed path, for a scheduled task that runs as a user who can't read `--apps`. Rebuilding the checkout afterwards doesn't change the installed command.

## Keep it fresh

A read whose mirror is over five minutes old syncs first, capped at 20 seconds. Run `gh-docket sync` on a schedule, more often than that, and reads never wait. A pass takes 10 to 30 seconds on a 25-repo org and costs about 25 GraphQL points and a dozen REST calls, most of them free 304s.

- **Linux and macOS** (cron): `*/4 * * * * gh-docket sync >/dev/null 2>>~/.gh-docket/sync.err`. A systemd timer or a launchd agent with a 240-second interval works the same way.
- **Windows:** `schedule.ps1`, run from an elevated PowerShell, registers a Task Scheduler task that runs as you whether or not you're logged on (no stored password, no window) and runs it once.

`gh-docket backfill --loop` walks history older than `seedDays`, and detail for closed PRs, in short passes that leave quota for everything else.

## Teach it your team's conventions

The four built-in kinds cover mentions, cards assigned to you, review rounds and review requests. A **pack** is a small ES module that adds your own: a QA hand-off nobody answered, a merge bot's failure comment on your branch, a board column that means it's your turn. A pack reads the mirror and can declare **probes**, GETs gh-docket runs during sync (a branch head, a compare), so the pack itself stays a local read. [`examples/merge-ready.mjs`](examples/merge-ready.mjs) is a working one to copy (approved PRs to merge, or to update first when the base has moved on), and [packs, probes and the local join](docs/packs.md) is the contract.

## Docs

- [Configuration](docs/configuration.md): every key, and what the token needs.
- [Packs, probes and the local join](docs/packs.md): extending `owed`.
- [Writes](docs/writes.md): turning on `ack`, `reply` and `post`, what a write does, and the gate contract.
- [Architecture](ARCHITECTURE.md): the store, a sync pass, freshness and coverage, the owed engine.
- [Contributing](CONTRIBUTING.md): how to work in this repo.

## Status

Pre-1.0. One store mirrors one org. It runs every four minutes against a 25-repo org with about 26,000 threads and 95,000 comments, in a 360 MB store. Node prints an experimental warning for `node:sqlite`; the installed entry points turn it off.
