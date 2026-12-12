import { realpathSync } from "node:fs";
import { join } from "node:path";
import { SqliteSecurityStore } from "./sqlite-security-store.js";

type Database = ConstructorParameters<typeof SqliteSecurityStore>[0] & { close(): void };

/** Open one security runtime per pre-provisioned, private local data directory. */
export function openOwnedSecurityStore(
  directory: string,
  openDatabase: (filename: string) => Database,
) {
  const localDirectory = realpathSync(directory);
  const lock = openDatabase(join(localDirectory, "ownership.sqlite"));
  let database: Database | undefined;
  try {
    lock.exec("PRAGMA busy_timeout = 0");
    if (lock.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
      throw new Error("Server ownership requires SQLite rollback journal mode.");
    }
    lock.exec("BEGIN EXCLUSIVE");
    database = openDatabase(join(localDirectory, "security.sqlite"));
    const store = new SqliteSecurityStore(database);
    let closed = false;
    return {
      store,
      close() {
        if (closed) return;
        // If closing the store fails, keep ownership so another server cannot start recovery.
        database!.close();
        closed = true;
        lock.close();
      },
    };
  } catch (error) {
    try {
      database?.close();
    } finally {
      lock.close();
    }
    throw error;
  }
}
