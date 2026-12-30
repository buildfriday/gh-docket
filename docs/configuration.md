# Configuration

gh-docket reads `$GH_DOCKET_CONFIG`, else `~/.config/gh-docket/config.json`. Missing keys take the defaults below. An unknown key is an error, so a misspelt one can't be silently ignored.

A minimal config:

```json
{
  "org": "acme",
  "reader": "your-login",
  "token": { "command": ["gh", "auth", "token"] },
  "owed": { "who": "your-login" }
}
```

## The token

The collector and every read only read, so give `token` a read-only token. It needs read access to the org's repositories (issues, pull requests, and contents for the branch and compare probes packs use) and, if you mirror a board, to that project. With a classic token that is `repo`, `read:org` and `read:project`. GitHub gives a fine-grained token [no way to read checks](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), so with one, whether a PR's checks pass shows as unknown until [`checks`](#keys) names a token that can: a classic one with `repo`. `reader` must be the token's own login: gh-docket checks `/user` before every pass and reads nothing if it differs.

The token is shared with anything else that uses the same account. `apiFloor` is what each pass leaves for them.

The write verbs (`ack`, `reply`, `post`) never use this token. They are off until you add a `write` block, which names each writer's own token ([writes](writes.md)). No read loads a writer token.

## Keys

| Key | Default | What it does |
|---|---|---|
| `store` | `~/.gh-docket/github.sqlite` | The mirror database. |
| `org` | (required) | The org whose repos are mirrored. |
| `repos` | `"all"` | Repo names, or `"all"` for every repo the token can read. |
| `exclude` | `[]` | Repos never mirrored, even when listed. |
| `reader` | (required) | The login `/user` must return before any pass reads. |
| `token` | `{"env": "GH_DOCKET_TOKEN"}` | Where the token comes from: `{"file"}` (plain text, or JSON read at `field`, default `value`), `{"env"}`, or `{"command": [...]}` (its stdout, 15 s at most). Never argv. |
| `checks` | `null` | `{"reader", "token"}`: another token, used only to read whether each PR's checks pass and what conflicts, for when `token` is a fine-grained one. `token` takes the same forms, and `/user` must return `reader`, which can be the same login. GitHub counts quota per account, so the same login's two tokens share one. When it can't read, the rest of the pass stands. |
| `apiFloor` | 2000 | Quota a pass leaves for everyone else on the token. |
| `backfillReserve` | 1500 | How far above `apiFloor` a backfill pass stops. |
| `freshnessMs` | 300000 | A read older than this syncs first. Probe answers older than this are stale, and so is a `gh-docket issue` answer. |
| `syncOnReadMs` | 20000 | Budget for a sync a read starts. |
| `teamSyncMs` | 60000 | Budget for the sync `owed --team` starts. |
| `project` | `null` | `{"owner", "number", "statusField"}`: the Projects v2 board whose status field is mirrored. |
| `usageLog` | next to the store | JSONL, one line per command: how it ended (`event`: `call`, `passed` to gh, `incomplete`, `refused` or `failed`) and `why`, its arguments with header, form and reader-token values left out, the build, the working directory, and the coding agent session that ran it when the environment names one. A sync's line adds how it stopped and the REST and GraphQL quota left. The arguments include search text and SQL, so keep the file as private as the store. `gh-docket stats` reads it. `null` turns it off. |
| `seedDays` | 60 | Where the head feeds start. Older history comes from `gh-docket backfill`. |
| `defaultRepo` | `null` | `owner/repo` that a bare card number means. |
| `branchPattern` | `null` | Regex with one group: a PR whose head branch matches links to that card number. |
| `maxProbes` | 80 | Probe GETs one pass may spend on declared probes. The owed recheck may go past it. |
| `localJoin` | `null` | Command for facts only this machine knows (`docs/packs.md`). |
| `liveReads` | `null` | The command that runs GitHub's CLI, such as `["gh"]`. When the mirror can't answer a gh-style read, or its data is old, gh-docket runs that read through it, with the caller's own gh login, and returns gh's output and exit code. It never runs a command that could write. `null`: exit 2 and name the command. |
| `write` | `null` | Turns the write verbs on: `{"as", "writers", "gates"}`. Off while `null`. |
| `write.as` | (required in `write`) | The writer used without `--as`; one of `write.writers`. |
| `write.writers` | (required in `write`) | `{"login": tokenSource}`: each login gh-docket may write as and where its token comes from, in the same forms as `token`. A write refuses unless `/user` with that token returns that login. |
| `write.gates` | `[]` | Commands, each an argv array whose first element is a real executable, that every write runs before and after it ([writes](writes.md#gates)). |
| `owed.who` | `null` | Who `gh-docket owed` asks about without `--who`. A scheduled sync keeps this person's answers fresh. |
| `owed.agents` | `{}` | `{"person": ["agent-login"]}`: an agent's work counts as its person's. |
| `owed.bots` | `[]` | Logins that are bots without GitHub's `[bot]` suffix. |
| `owed.mentionDays` | 30 | Older unanswered mentions are out of scope. An older last comment or assignment on a card assigned to you goes to the backlog. |
| `owed.reviewDays` | 90 | A review round, a review request or a pack review older than this goes to the backlog, with its date. A request dates from the latest request to that reviewer. |
| `owed.fyiPatterns` | `[]` | Regexes: a comment matching one needs nothing. |
| `owed.notReplyPatterns` | `[]` | Regexes for your own routine notes, which don't count as a reply. A note does answer an ask that names every value its pattern captures: with ``"^Merged `([^`]+)` into `([^`]+)`"``, "Merged \`main\` into \`fix-login\`" answers "please merge main into fix-login" and nothing else. An ask that names several branches in backticks is answered once notes name each of them, or its PR has merged: "merge \`main\` into \`a\` and \`b\`" waits for both. |
| `owed.branchNames` | `[]` | Regexes for branches no PR in the mirror heads or targets, such as test branches, so an ask naming one in backticks waits for a note naming it. Other backticked names count as branches when a PR heads or targets them. |
| `owed.packs` | `[]` | Paths of pack modules (`docs/packs.md`). |
| `owed.settings` | `{}` | Passed to packs untouched. |
