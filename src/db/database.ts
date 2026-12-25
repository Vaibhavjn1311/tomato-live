import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from './schema';

export class AppDatabase {
  public readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(sqlitePath: string) {
    if (sqlitePath !== ':memory:') {
      const dir = path.dirname(path.resolve(sqlitePath));
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(sqlitePath);
    // WAL improves concurrent read performance alongside single-writer IMMEDIATE transactions.
    if (sqlitePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA_SQL);
  }

  /**
   * Executes fn inside a write-serialized BEGIN IMMEDIATE transaction.
   * Nested calls reuse the outer transaction via SAVEPOINT.
   */
  public transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`;
      this.db.exec(`SAVEPOINT ${sp};`);
      this.txDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        this.txDepth -= 1;
        return result;
      } catch (err) {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        this.txDepth -= 1;
        throw err;
      }
    }

    this.db.exec('BEGIN IMMEDIATE;');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      this.txDepth = 0;
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors if transaction was already closed
      }
      this.txDepth = 0;
      throw err;
    }
  }

  public get<T>(sql: string, ...params: Array<string | number | null | bigint | Uint8Array>): T | undefined {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...params) as T | undefined;
    return row ? ({ ...row } as T) : undefined;
  }

  public all<T>(sql: string, ...params: Array<string | number | null | bigint | Uint8Array>): T[] {
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as T[];
    return rows.map((row) => ({ ...row } as T));
  }

  public run(
    sql: string,
    ...params: Array<string | number | null | bigint | Uint8Array>
  ): { changes: number; lastInsertRowid: number | bigint } {
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...params);
    return {
      changes: Number(res.changes),
      lastInsertRowid: res.lastInsertRowid,
    };
  }

  public close(): void {
    this.db.close();
  }
}
