import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

/** The SQLite-backed Durable Object storage API used by the leaderboard. */
export function sqliteStorage(db: DatabaseSync) {
  const sql = {
    exec(query: string, ...bindings: Array<SQLInputValue | ArrayBuffer>) {
      // Cloudflare binds a BLOB as an ArrayBuffer. Node expects a typed array.
      const rows = db.prepare(query).all(...bindings.map((value) => value instanceof ArrayBuffer ? new Uint8Array(value) : value));
      return { toArray: () => rows };
    },
  };
  function transactionSync<T>(write: () => T): T {
    db.exec('BEGIN');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return { sql, transactionSync };
}
