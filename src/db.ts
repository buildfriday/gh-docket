import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

/** SQLite primary result codes by number, so callers can test `e.code === 'SQLITE_BUSY'`. */
const CODES: Record<number, string> = {
  1: 'SQLITE_ERROR', 5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED', 8: 'SQLITE_READONLY', 14: 'SQLITE_CANTOPEN',
  19: 'SQLITE_CONSTRAINT', 517: 'SQLITE_BUSY_SNAPSHOT',
};

export class SqliteError extends Error {
  constructor(message: string, readonly code: string, readonly errcode: number) { super(message); }
}
function wrap(e: unknown): unknown {
  const err = e as { errcode?: unknown; message?: string };
  if (err && typeof err.errcode === 'number') {
    // An extended code (517) may have its own name; otherwise it takes its primary code's, from the low byte.
    const code = CODES[err.errcode] ?? CODES[err.errcode & 0xff] ?? `SQLITE_${err.errcode}`;
    return new SqliteError(err.message ?? 'SQLite error', code, err.errcode);
  }
  return e;
}
function guard<T>(fn: () => T): T { try { return fn(); } catch (e) { throw wrap(e); } }

type Param = null | number | bigint | string | Uint8Array;
export interface RunResult { changes: number | bigint; lastInsertRowid: number | bigint }

/** A prepared statement. Methods are own properties so a test can wrap one. */
export class Statement {
  constructor(private readonly raw: StatementSync) {}
  run = (...params: Param[]): RunResult => guard(() => this.raw.run(...params) as RunResult);
  get = (...params: Param[]): unknown => guard(() => this.raw.get(...params));
  all = (...params: Param[]): unknown[] => guard(() => this.raw.all(...params));
  iterate = (...params: Param[]): IterableIterator<unknown> => guard(() => this.raw.iterate(...params) as IterableIterator<unknown>);
}

export interface OpenOptions { readonly?: boolean; fileMustExist?: boolean; timeout?: number }

/**
 * The subset of SQLite the store uses, on Node's built-in driver: no native addon.
 * Transactions nest as savepoints; `.immediate()` reserves the writer before the first read.
 */
export class Database {
  readonly raw: DatabaseSync;
  private depth = 0;
  constructor(readonly file: string, options: OpenOptions = {}) {
    if (!options.readonly && options.fileMustExist && file !== ':memory:' && !existsSync(file)) {
      throw new SqliteError('unable to open database file', 'SQLITE_CANTOPEN', 14);
    }
    this.raw = guard(() => new DatabaseSync(file, { readOnly: !!options.readonly, timeout: options.timeout ?? 0 }));
  }
  get open(): boolean { return this.raw.isOpen; }
  get inTransaction(): boolean { return this.raw.isOpen && this.raw.isTransaction; }
  prepare(sql: string): Statement { return guard(() => new Statement(this.raw.prepare(sql))); }
  exec(sql: string): void { guard(() => this.raw.exec(sql)); }
  pragma(text: string): void { this.exec(`PRAGMA ${text}`); }
  close(): void { if (this.raw.isOpen) this.raw.close(); }
  transaction<T>(fn: () => T): (() => T) & { immediate: () => T } {
    const run = (begin: string) => (): T => {
      if (this.inTransaction) {
        const name = `sp${++this.depth}`;
        this.exec(`SAVEPOINT ${name}`);
        try { const result = fn(); this.exec(`RELEASE ${name}`); return result; }
        catch (e) { this.exec(`ROLLBACK TO ${name}`); this.exec(`RELEASE ${name}`); throw e; }
        finally { this.depth--; }
      }
      this.exec(begin);
      try { const result = fn(); this.exec('COMMIT'); return result; }
      catch (e) { if (this.inTransaction) this.exec('ROLLBACK'); throw e; }
    };
    return Object.assign(run('BEGIN'), { immediate: run('BEGIN IMMEDIATE') });
  }
}
export default Database;
