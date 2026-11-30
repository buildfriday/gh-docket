# Notes for coding agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the rules and [ARCHITECTURE.md](ARCHITECTURE.md) for the design before changing anything. The rules there bind you as much as anyone.

What trips agents up here:

- **Don't run `sync`, `backfill`, `issue --refresh` or `owed` against a real org to test a change.** They spend the token owner's quota. Tests and the fakes in `tests/` are the way to exercise them; a live run is for the person you're working with to approve.
- **Never print, log or pass the token in argv**, including while debugging. Name the config key instead.
- **The store's schema is checked on every read.** Changing it follows rule 8 in CONTRIBUTING.md, or every installed reader breaks.
- **`node:sqlite` prints an ExperimentalWarning.** It's expected; `--disable-warning=ExperimentalWarning` silences it.
- **A kind must not sort a shared read in place.** Reads are frozen and shared across kinds and people; copy first.
- **Check a test catches the bug**: break the fix, see the test fail, restore. Report it.
- Windows, macOS and Linux all run gh-docket. Use `path` and forward-slash-safe code; don't assume a shell.
