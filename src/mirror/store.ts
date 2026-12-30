import { mkdirSync, existsSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from '../db.js';

export const SCHEMA = 7;

/**
 * Who assigned or unassigned whom on a thread, and when: the repo issue-events feed and the timeline repair both write
 * here, so a row is keyed by what it says rather than by either API's id. `id` is the REST event id when the feed
 * delivered it (null from the GraphQL timeline). `assignment_read` holds when the repair last accepted a read of a
 * thread's timeline (see repairAssignments), so it reads a card again only after it changes.
 */
const ASSIGNMENTS = `
CREATE TABLE assignment_event (repo TEXT NOT NULL, number INTEGER NOT NULL, event TEXT NOT NULL, actor TEXT,
  assignee TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, id INTEGER, PRIMARY KEY (repo, number, at, event, assignee));
CREATE TABLE assignment_read (repo TEXT NOT NULL, number INTEGER NOT NULL, read_at TEXT NOT NULL, PRIMARY KEY (repo, number));
`;

/**
 * Full-text search over titles and bodies. Contentless, so text is not stored twice: a hit's rowid names
 * its source row (GitHub id × 4 + kind: 0 thread, 1 comment, 2 review comment, 3 review). Triggers keep it
 * current on every write path, including tombstones.
 */
const FTS = `
CREATE VIRTUAL TABLE fts USING fts5(title, body, content='', contentless_delete=1, tokenize='porter unicode61 remove_diacritics 2');
CREATE TRIGGER fts_thread_ai AFTER INSERT ON thread WHEN new.id IS NOT NULL BEGIN
  INSERT INTO fts(rowid, title, body) VALUES (new.id * 4, new.title, new.body); END;
CREATE TRIGGER fts_thread_au AFTER UPDATE OF title, body ON thread WHEN new.id IS NOT NULL BEGIN
  DELETE FROM fts WHERE rowid = old.id * 4; INSERT INTO fts(rowid, title, body) VALUES (new.id * 4, new.title, new.body); END;
CREATE TRIGGER fts_thread_ad AFTER DELETE ON thread BEGIN DELETE FROM fts WHERE rowid = old.id * 4; END;
CREATE TRIGGER fts_comment_ai AFTER INSERT ON comment WHEN new.deleted = 0 BEGIN
  INSERT INTO fts(rowid, body) VALUES (new.id * 4 + 1, new.body); END;
CREATE TRIGGER fts_comment_au AFTER UPDATE OF body, deleted ON comment BEGIN
  DELETE FROM fts WHERE rowid = old.id * 4 + 1; INSERT INTO fts(rowid, body) SELECT new.id * 4 + 1, new.body WHERE new.deleted = 0; END;
CREATE TRIGGER fts_comment_ad AFTER DELETE ON comment BEGIN DELETE FROM fts WHERE rowid = old.id * 4 + 1; END;
CREATE TRIGGER fts_review_comment_ai AFTER INSERT ON review_comment WHEN new.deleted = 0 BEGIN
  INSERT INTO fts(rowid, body) VALUES (new.id * 4 + 2, new.body); END;
CREATE TRIGGER fts_review_comment_au AFTER UPDATE OF body, deleted ON review_comment BEGIN
  DELETE FROM fts WHERE rowid = old.id * 4 + 2; INSERT INTO fts(rowid, body) SELECT new.id * 4 + 2, new.body WHERE new.deleted = 0; END;
CREATE TRIGGER fts_review_comment_ad AFTER DELETE ON review_comment BEGIN DELETE FROM fts WHERE rowid = old.id * 4 + 2; END;
CREATE TRIGGER fts_review_ai AFTER INSERT ON review BEGIN INSERT INTO fts(rowid, body) VALUES (new.id * 4 + 3, new.body); END;
CREATE TRIGGER fts_review_au AFTER UPDATE OF body ON review BEGIN
  DELETE FROM fts WHERE rowid = old.id * 4 + 3; INSERT INTO fts(rowid, body) VALUES (new.id * 4 + 3, new.body); END;
CREATE TRIGGER fts_review_ad AFTER DELETE ON review BEGIN DELETE FROM fts WHERE rowid = old.id * 4 + 3; END;
`;

/** Schema steps, run once by the writer under the lock. Readers never migrate. */
const MIGRATIONS: Record<number, string> = {
  // Empty until the next pass reads every open PR's (checks.ts); null reads as unknown until then.
  7: 'ALTER TABLE pull ADD COLUMN checks TEXT; ALTER TABLE pull ADD COLUMN mergeable TEXT;',
  // Milestone and issue type come with every REST issue payload, but rows stored before this step have neither, and no
  // stored payload to fill them from. Open threads are read again by running the open seed once more; the milestone
  // seed (milestones:<repo>, in sync.ts) lists every thread that has a milestone, open or closed.
  6: `ALTER TABLE thread ADD COLUMN milestone_number INTEGER; ALTER TABLE thread ADD COLUMN milestone_title TEXT;
ALTER TABLE thread ADD COLUMN issue_type TEXT;
UPDATE source SET done=0, cursor=NULL, page=1 WHERE key LIKE 'open:%';
DELETE FROM meta WHERE key LIKE 'bucket:open:%';`,
  // Assignment events start empty: the feed fills them from its first pass and the timeline repair reads back history.
  5: ASSIGNMENTS,
  // Each REST payload was kept whole beside its columns, about 350 MB that nothing read. A field wanted later
  // becomes a column, filled by a backfill.
  4: 'ALTER TABLE thread DROP COLUMN raw; ALTER TABLE comment DROP COLUMN raw; ALTER TABLE review_comment DROP COLUMN raw;',
  // When each pending request was made ('' when the timeline has no event for it; NULL until its PR's detail is read again).
  3: 'ALTER TABLE review_request ADD COLUMN requested_at TEXT;',
  2: FTS + `
INSERT INTO fts(rowid, title, body) SELECT id * 4, title, body FROM thread WHERE id IS NOT NULL;
INSERT INTO fts(rowid, body) SELECT id * 4 + 1, body FROM comment WHERE deleted = 0;
INSERT INTO fts(rowid, body) SELECT id * 4 + 2, body FROM review_comment WHERE deleted = 0;
INSERT INTO fts(rowid, body) SELECT id * 4 + 3, body FROM review;`,
};

const DDL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE seq (n INTEGER NOT NULL);
INSERT INTO seq VALUES (0);
CREATE TABLE repo (name TEXT PRIMARY KEY, private INTEGER, archived INTEGER, has_issues INTEGER, readable INTEGER,
  error TEXT, seen_at TEXT);
CREATE TABLE source (key TEXT PRIMARY KEY, cursor TEXT, page INTEGER NOT NULL DEFAULT 1, target TEXT, done INTEGER NOT NULL DEFAULT 0,
  last_attempt TEXT, last_success TEXT, caught_up_at TEXT, last_error TEXT, retry_at TEXT,
  rows INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0);
CREATE TABLE http_etag (url TEXT PRIMARY KEY, etag TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE thread (repo TEXT NOT NULL, number INTEGER NOT NULL, id INTEGER, is_pr INTEGER NOT NULL, state TEXT, state_reason TEXT,
  title TEXT, body TEXT, author TEXT, author_type TEXT, created_at TEXT, updated_at TEXT, closed_at TEXT, merged_at TEXT,
  comments INTEGER, html_url TEXT, reconciled_at TEXT, seq INTEGER NOT NULL,
  milestone_number INTEGER, milestone_title TEXT, issue_type TEXT, PRIMARY KEY (repo, number));
CREATE INDEX thread_updated ON thread (updated_at);
CREATE INDEX thread_state ON thread (state, is_pr);
CREATE TABLE thread_assignee (repo TEXT, number INTEGER, login TEXT, PRIMARY KEY (repo, number, login));
CREATE INDEX thread_assignee_login ON thread_assignee (login);
CREATE TABLE thread_label (repo TEXT, number INTEGER, name TEXT, PRIMARY KEY (repo, number, name));
CREATE INDEX thread_label_name ON thread_label (name);
CREATE TABLE comment (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, author TEXT, author_type TEXT, body TEXT,
  created_at TEXT, updated_at TEXT, html_url TEXT, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX comment_thread ON comment (repo, number, created_at);
CREATE INDEX comment_created ON comment (created_at);
CREATE TABLE review_comment (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, review_id INTEGER, in_reply_to INTEGER,
  path TEXT, line INTEGER, author TEXT, author_type TEXT, body TEXT, commit_id TEXT, original_commit_id TEXT,
  created_at TEXT, updated_at TEXT, html_url TEXT, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE INDEX review_comment_thread ON review_comment (repo, number, created_at);
CREATE INDEX review_comment_created ON review_comment (created_at);
CREATE TABLE pull (repo TEXT NOT NULL, number INTEGER NOT NULL, node_id TEXT, author TEXT, head_ref TEXT, head_sha TEXT, base_ref TEXT,
  draft INTEGER, state TEXT, merged INTEGER, merged_at TEXT, review_decision TEXT, updated_at TEXT,
  reviews_total INTEGER, threads_total INTEGER, threads_unresolved INTEGER, detail_at TEXT, detail_error TEXT, seq INTEGER NOT NULL,
  checks TEXT, mergeable TEXT, PRIMARY KEY (repo, number));
CREATE TABLE pr_commit (repo TEXT, number INTEGER, oid TEXT, position INTEGER, author TEXT, committed_at TEXT, authored_at TEXT,
  parents INTEGER, headline TEXT, PRIMARY KEY (repo, number, oid));
CREATE TABLE review (id INTEGER PRIMARY KEY, node_id TEXT, repo TEXT NOT NULL, number INTEGER NOT NULL, author TEXT, author_type TEXT,
  state TEXT, body TEXT, commit_oid TEXT, submitted_at TEXT, html_url TEXT, seq INTEGER NOT NULL);
CREATE INDEX review_pr ON review (repo, number);
CREATE TABLE review_thread (node_id TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, resolved INTEGER, outdated INTEGER,
  path TEXT, line INTEGER, first_comment_id INTEGER, seq INTEGER NOT NULL);
CREATE INDEX review_thread_pr ON review_thread (repo, number);
CREATE TABLE review_request (repo TEXT, number INTEGER, reviewer TEXT, requested_at TEXT, PRIMARY KEY (repo, number, reviewer));
CREATE INDEX review_request_reviewer ON review_request (reviewer);
CREATE TABLE link (pr_repo TEXT, pr_number INTEGER, issue_repo TEXT, issue_number INTEGER, via TEXT,
  PRIMARY KEY (pr_repo, pr_number, issue_repo, issue_number));
CREATE INDEX link_issue ON link (issue_repo, issue_number);
CREATE TABLE project_item (item_id TEXT PRIMARY KEY, repo TEXT, number INTEGER, status TEXT, archived INTEGER,
  updated_at TEXT, seen_at TEXT, seq INTEGER NOT NULL);
CREATE INDEX project_item_thread ON project_item (repo, number);
CREATE TABLE status_change (repo TEXT, number INTEGER, from_status TEXT, to_status TEXT, item_updated_at TEXT, observed_at TEXT);
CREATE TABLE probe (key TEXT PRIMARY KEY, path TEXT NOT NULL, status INTEGER, data TEXT, etag TEXT,
  first_status INTEGER, first_data TEXT, first_at TEXT, fetched_at TEXT, error TEXT);
` + ASSIGNMENTS + FTS;

export class StoreError extends Error {}

export interface Row { [key: string]: unknown }

/**
 * The mirror. Readers open read-only and never write, migrate or checkpoint.
 * The single writer (a sync pass under the lock) creates and migrates.
 */
export class Mirror {
  readonly db: Database;
  readonly generation: string;
  private constructor(readonly file: string, readonly writable: boolean) {
    if (writable) {
      mkdirSync(path.dirname(file), { recursive: true });
      this.db = new Database(file, { timeout: 5000 });
      try {
        this.db.pragma('synchronous = NORMAL');
        const has = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get();
        if (!has) {
          this.db.pragma('journal_mode = WAL');
          this.db.transaction(() => {
            this.db.exec(DDL);
            const meta = this.db.prepare('INSERT INTO meta VALUES (?,?)');
            meta.run('schema', String(SCHEMA)); meta.run('generation', randomUUID()); meta.run('created_at', new Date().toISOString());
          }).immediate();
        } else {
          const at = Number((this.db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string }).value);
          for (let v = at + 1; v <= SCHEMA; v++) {
            this.db.transaction(() => {
              this.db.exec(MIGRATIONS[v]);
              this.db.prepare("UPDATE meta SET value=? WHERE key='schema'").run(String(v));
            }).immediate();
          }
        }
      } catch (e) { this.db.close(); throw e; }
    } else {
      if (!existsSync(file)) throw new StoreError(`No mirror at ${file}; run gh-docket sync`);
      this.db = new Database(file, { readonly: true, timeout: 5000 });
    }
    // Read the file through memory. SQLite's own cache is 2 MB, so working out one owed list made 100,000 separate reads
    // of a 480 MB store: seconds with the file in the OS cache, and far longer when other work has pushed it out.
    this.db.pragma('mmap_size = 1073741824');
    try {
      const schema = this.meta('schema');
      if (schema !== String(SCHEMA)) throw new StoreError(`Mirror schema ${schema} is not ${SCHEMA}; run gh-docket sync to migrate`);
      this.generation = this.meta('generation')!;
    } catch (e) { this.db.close(); throw e; }
  }
  static reader(file: string): Mirror { return new Mirror(file, false); }
  static writer(file: string): Mirror { return new Mirror(file, true); }
  close(): void { this.db.close(); }

  meta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined)?.value;
  }
  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }
  /** Next change sequence. Call inside the transaction that writes the row. */
  next(): number { return Number((this.db.prepare('UPDATE seq SET n = n + 1 RETURNING n').get() as { n: number }).n); }
  sequence(): number { return Number((this.db.prepare('SELECT n FROM seq').get() as { n: number }).n); }

  private statements = new Map<string, ReturnType<Database['prepare']>>();
  /** Prepared once per connection: owed runs the same few queries thousands of times. */
  private stmt(sql: string) {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }
  all<T = Row>(sql: string, ...params: Array<string | number | null>): T[] { return this.stmt(sql).all(...params) as T[]; }
  get<T = Row>(sql: string, ...params: Array<string | number | null>): T | undefined {
    return this.stmt(sql).get(...params) as T | undefined;
  }
  run(sql: string, ...params: Array<string | number | null>): void { this.stmt(sql).run(...params); }
  tx<T>(fn: () => T): T { return this.db.transaction(fn).immediate(); }
  /** A deferred read transaction: everything fn reads comes from one commit, whatever a writer does meanwhile. */
  snapshot<T>(fn: () => T): T { return this.db.transaction(fn)(); }

  walBytes(): number { try { return statSync(`${this.file}-wal`).size; } catch { return 0; } }
  checkpoint(): void { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }
}
