import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from '../db.js';

export class LockTimeout extends Error {}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * One writer at a time, across processes. A dedicated SQLite file holds BEGIN IMMEDIATE for the
 * whole pass (network and publication). Process death releases it; a live owner is never stolen from.
 * Readers of the mirror are never blocked: they read the last committed WAL snapshot.
 */
export class WriterLock {
  private db: Database | undefined;
  constructor(readonly file: string) {}
  async acquire(waitMs: number, signal?: AbortSignal): Promise<void> {
    mkdirSync(path.dirname(this.file), { recursive: true });
    this.db = new Database(this.file, { timeout: 0 });
    const until = Date.now() + waitMs;
    for (;;) {
      if (signal?.aborted) { this.release(); throw new LockTimeout('Interrupted before taking the writer lock'); }
      try { this.db.exec('BEGIN IMMEDIATE'); return; }
      catch (e) {
        if ((e as { code?: string }).code !== 'SQLITE_BUSY') { this.release(); throw e; }
        if (Date.now() >= until) { this.release(); throw new LockTimeout('Another sync holds the writer lock'); }
        await pause(Math.min(25, Math.max(1, until - Date.now())));
      }
    }
  }
  get held(): boolean { return !!this.db?.inTransaction; }
  release(): void {
    if (!this.db) return;
    try { if (this.db.inTransaction) this.db.exec('ROLLBACK'); } finally { this.db.close(); this.db = undefined; }
  }
}

export const lockFile = (store: string): string => `${store}.lock`;
