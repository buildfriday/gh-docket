# Writes

gh-docket can write three things, and only when you turn writes on: a 👍 that settles an ask (`ack`), a reply where the ask was made (`reply`), and a new comment on a card or PR (`post`). Every read, and the collector, still go through the read client, which refuses any mutation. The write verbs have their own client and their own token, and nothing loads either until one of them runs.

## Turning writes on

Add a `write` block to the config:

```json
"write": {
  "as": "your-agent",
  "writers": { "your-agent": { "command": ["gh", "auth", "token", "--user", "your-agent"] } },
  "gates": [["node", "/path/to/gate.mjs"]]
}
```

- `writers` maps each login gh-docket may write as to where its token comes from (a file, an optional JSON field, an env var, or a command, as for `token`). Give a writer token only the access its writes need: commenting on issues and pull requests in the org's repositories.
- `as` is the writer used when a call doesn't pass `--as LOGIN`. It must be one of `writers`.
- `gates` are commands every write runs, in order, before and after it (see below). Leave it empty for none.

Without a `write` block, `ack`, `reply` and `post` exit 2 and say writes aren't configured.

## What a write does

1. **Who.** The writer is `--as` or `write.as`. Before anything else, gh-docket GETs `/user` with that writer's token and refuses (exit 2, nothing sent) unless the login is the writer the call named.
2. **Live read.** It reads the target from GitHub with the writer's token: the thread, the comment or review being answered, or the reactions already there. Its author and URL come from this read, not the mirror.
3. **Already?** If the latest comment in the thread is ours and has the same text, or our 👍 is already present, the call exits 0 with `status: "already"`. If our latest comment matches but someone else has since replied in that thread, the call exits 2 with the matching comment's ID and URL. Check the conversation and give a new reply distinct wording. Comments in other review threads do not count. The comparison ignores line endings and trailing whitespace.
4. **Gates, before.** Each gate gets the write as JSON. The first that doesn't allow stops the write: exit 2, nothing sent. `--dry-run` stops here too, with exit 2, after every check and gate has passed.
5. **One write.** The command sends once. If the connection fails or GitHub answers 5xx, the write may have landed. Exit 4 reports `status: "uncertain"`, the target and, for a comment with a lost response, the SHA-256 of its body. Inspect the thread before retrying. If the comment is there, stop. Another comment from the same account can move it past the latest-comment check, and a retry would post it twice.
6. **Read back.** Under the mirror's writer lock (waiting up to 10 s), the read client fetches what was written with the reader's token and stores it through the same upserts the feeds use. For `ack` that is the reaction answer `owed` reads, so the item leaves `owed` with no sync. Only reads made with the reader's token write the mirror, so nothing only a writer can see enters it.
7. **Gates, after.** Each gate gets the same JSON with `phase: "after"` when this invocation sends and verifies a write. An `already` result can identify a comment posted by another client using the same account. It runs no after-gates. A write that landed during an uncertain call can therefore be missing from a gate's audit. If an after-gate fails, the output includes its input for manual recovery. Check which effects it completed before replaying it.

The output is always one JSON object on stdout:

```json
{ "status": "verified", "verb": "post", "actor": "your-agent", "repo": "acme/widgets", "number": 42,
  "target": null, "id": 1234567, "url": "https://github.com/acme/widgets/issues/42#issuecomment-1234567",
  "mirror": "updated", "gates": [] }
```

`mirror` says what happened to the mirror: `updated` (stored from the reader's read-back), `pending` (the lock stayed busy, or the reader's read failed; the next sync stores it, and the writer's read verified the write), or `skipped` (the reader can't see it, so it isn't stored; the writer's read verified it).

| Exit | Means |
|---|---|
| 0 | `verified` (written and read back) or `already` (it was there; nothing sent) |
| 1 | An error, or GitHub refused the write (a 4xx: nothing was written) |
| 2 | Refused before anything was sent: writes not configured, an unknown writer, a token that isn't the writer's, a gate, `--dry-run`, or a target the verb can't act on |
| 4 | Sent but unverified (`uncertain`). Inspect the named target and retry only if the write is missing. |

The text of a comment comes from `--body FILE`, or from stdin with `--body -`. It never travels as an argument, so it can't end up in shell history or a process list. Tokens never appear in arguments, logs, errors or output.

## Targets

- `post N` takes a card as `card` does: `N`, `#N`, `REPO#N`, `OWNER/REPO#N` or a URL.
- `reply` and `ack` take an owed item's id (the `id` field of `owed --json`), a comment id, or a URL whose anchor names a conversation comment (`#issuecomment-`), a review comment (`#discussion_r`) or, for `reply`, a review (`#pullrequestreview-`). A comment id the mirror doesn't hold needs `--repo`.
- An owed item's id resolves to its `target` (`docs/packs.md`): a comment, a review, or the card itself. `reply` answers a comment or a review and refuses a card (use `post`). `ack` reacts to a comment, or for a card handed to you, to the card; it refuses a review, which takes no reaction (use `reply`). An item with no target, such as a requested review, is refused by both: it wants a review.
- A card handed to you is settled by a 👍 newer than the hand-over. GitHub keeps one reaction of a kind per account, so if ours predates it, `ack` refuses and says to reply instead.

**Replies.** On an issue or in a PR conversation, gh-docket adds a comment with a quoted Markdown permalink (`> [@LOGIN](URL)`), a blank line and your text. The link points to the specific comment or review you answered. A reply to an inline review comment uses GitHub's review-thread endpoint and sends your text directly.

## Gates

A gate is a command: an argv array, run with no shell. It gets one JSON object on stdin, as UTF-8, and its exit code is its answer:

- **0** allows.
- **2** refuses. Its stderr is shown.
- Anything else, failing to start, or no answer in 20 s refuses too, naming the gate. A gate that can't say yes hasn't said yes.

A gate's stdout is drained and ignored; up to 64 KB of its stderr is kept and shown. The JSON:

```json
{
  "phase": "before",
  "tool": "gh-docket",
  "kind": "comment-new",
  "repo": "acme/widgets", "number": 42,
  "commentId": null,
  "actor": "your-agent",
  "before": null,
  "after": "the comment's whole text, a reply's header included",
  "title": "the card's title, or null",
  "dryRun": false,
  "replyTo": { "id": 1001, "author": "someone", "url": "https://github.com/..." }
}
```

- `kind` is `comment-new` (post, reply) or `reaction` (ack; `after` is `+1` and `commentId` the comment reacted to, or null for the card).
- `replyTo` is set for a reply only. `tool` lets a gate that is also a writer tell gh-docket's writes from its own.
- On `phase: "after"` there is also `result: { status, id, url }`.

**The first element must be a real executable.** Node won't start a `.cmd`, `.ps1` or shell-script shim without a shell, and gh-docket never uses one. For a script, name its interpreter: `["node", "gate.mjs"]`, `["pwsh", "-NoProfile", "-File", "gate.ps1"]`. On Windows the installed `gh-docket` command is such a shim, so a gate that calls gh-docket names `node` and the bundle.

## Not yet

Editing an existing body or comment is not built. GitHub offers no precondition on a body update, so an edit can overwrite a teammate's change made between our read and our write; it will need its own design. Reviews, labels, assignees, board moves and creating issues are out of scope.
