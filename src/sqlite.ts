import type { DatabaseSync } from 'node:sqlite';

/** Load SQLite only when needed and close the read-only connection even if the query fails. */
export async function readDatabase<T>(file: string, read: (db: DatabaseSync) => T): Promise<T> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return await read(db);
  } finally {
    db.close();
  }
}
