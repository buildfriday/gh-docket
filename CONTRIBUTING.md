# Contributing

These rules apply to everyone working in the repo, people and coding agents alike. [ARCHITECTURE.md](ARCHITECTURE.md) explains the design they protect.

## Setup

```sh
npm ci
npm run typecheck
npm test                      # vitest; every test uses a temporary store and a fake GitHub
npm run build                 # dist/gh-docket.mjs
npm run gh-docket -- status         # run from source (tsx), with GH_DOCKET_CONFIG pointing at your config
```

`tests/setup.ts` points every test at a throwaway config (org `acme`, reader `reader-bot`) with no token set, so a test that reaches the real GitHub fails instead of spending someone's quota.

## Rules

1. **Reads never write to GitHub.** The collector and every read use the `GitHub` client: GET requests and GraphQL queries only, and `GitHub.graphql()` refuses anything that looks like a mutation. Don't add a write path to it or around it. Writes are the opt-in verbs `ack`, `reply` and `post`, in `src/write/`, with their own client and their own token, off until a `write` block is configured and loaded only when one of them runs. A write goes out only as the account the call named, is sent once, and is verified by reading it back or reported as uncertain ([docs/writes.md](docs/writes.md)).
2. **Every request goes through a client.** Reads use `GitHub`, so the quota floor, `Retry-After`, secondary limits and the reader check apply to them. Writes use `GitHubWriter`, which checks the writer's login first, stops on a back-off and never repeats a write. Prefer conditional requests (ETags) and say what a new request costs per pass.
3. **Tests never call GitHub.** Use the fakes in `tests/` (`fake-github.ts`, the board and PR-list fakes) or a fake `fetch`. Fixtures are synthetic: no real org, logins, issue text or label names in `src/` or `tests/`.
4. **Organization-specific rules go in a pack**, never in `src/`. If a pack needs something the `Query` doesn't offer, extend the `Query` generically.
5. **A read that can't be sure says so.** When data is missing, stale or failed, answer from what there is, exit 2, and name the source. Never print an empty list with exit 0 that the mirror can't back.
6. **A partial answer never deletes a fact.** Only an explicit "gone" (`NOT_FOUND`, a complete read that no longer lists it) removes a stored row.
7. **No token appears in argv, logs, errors or test output.** A token is read from a file, an env var or a command. A write's text never passes through argv either: it comes from a file or stdin.
8. **Schema changes** bump `SCHEMA` in `src/mirror/store.ts`, add a `MIGRATIONS` step for existing stores and change the DDL for fresh ones. A reader refuses a store whose schema differs from its own, so on a machine with an installed build, migrate with the new build and reinstall straight after: `node <apps>/<commit>/gh-docket.mjs sync`, then `node install.mjs`. Reads fail for the seconds between the two.

## Tests

Add a test for a wrong outcome someone could actually hit that existing tests miss, using the cheapest test that catches it.

- **The expected value comes from outside the code under test**: GitHub's documented behavior, a rule in the docs, a hand-worked example. A test that restates the implementation proves nothing.
- **A regression test fails before the fix.** Check it: revert or break the fix, watch the test fail, restore it. Say in the commit that you did.
- **Give a test only the setup its assertion needs.** One invariant tested at its boundaries beats an example per call site.
- No real waits: pass a deadline or a fake clock (`vi.useFakeTimers`) instead of sleeping.

## Code

- TypeScript, ES modules, Node 22's built-ins (`node:sqlite`, `fetch`). Runtime dependencies need a strong reason; there are none today.
- Comments explain why: the mechanism, the constraint, the evidence ("people's closing remarks land within 5 s of the close and real asks from 21 s on, so the grace is 10 s"). Don't narrate what the next line does.
- Keep per-pass cost in mind. The scheduled pass runs every few minutes for weeks: an N+1 query, an unbounded table or a request per row adds up.
- Help text lives in `src/cli/help.ts`. A test checks that every command and flag dispatch reads is documented there, and that the root help has a row for every command in 25 lines or fewer.

## Commits and pull requests

- One commit per change, with its tests. The subject says what changed for the user; the body says why, with the evidence (a measurement, a failing case, the GitHub behavior relied on).
- Before opening a pull request: `npm run typecheck && npm test`. For a change to sync or owed, also run it against a real store and say what you saw (`gh-docket status`, `gh-docket owed`, a pass's timing from `gh-docket stats`).
