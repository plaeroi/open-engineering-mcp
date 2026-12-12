import type { DatabaseSync } from "node:sqlite";
import type { AuditOutboxEvent } from "./sqlite-security-store.js";

/** Bounds main database pages; transient SQLite journals require additional disk space. */
export function createBoundedAuditArchive(db: DatabaseSync, maxBytes = 64 * 1024 * 1024) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 * 1024) {
    throw new RangeError("Audit archive budget must be an integer of at least 1048576 bytes.");
  }
  db.exec("PRAGMA synchronous = FULL; PRAGMA busy_timeout = 1000;");
  if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
    throw new Error("Audit archive requires rollback journal mode.");
  }
  const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
  const maxPages = Math.floor(maxBytes / pageSize);
  const pages = () => Number(db.prepare("PRAGMA page_count").get()?.page_count);
  if (!Number.isSafeInteger(maxPages) || maxPages < 32 || pages() > maxPages) {
    throw new Error("Existing audit archive exceeds the configured budget.");
  }
  if (db.prepare(`PRAGMA max_page_count = ${maxPages}`).get()?.max_page_count !== maxPages) {
    throw new Error("Could not enforce the audit archive budget.");
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS audit_events (id INTEGER PRIMARY KEY, subject TEXT NOT NULL, event TEXT NOT NULL, at_ms INTEGER NOT NULL)",
  );
  const read = db.prepare("SELECT subject, event, at_ms FROM audit_events WHERE id = ?");
  const write = db.prepare(
    "INSERT INTO audit_events (id, subject, event, at_ms) VALUES (?, ?, ?, ?)",
  );
  let failed = false;
  return {
    assertAdmission() {
      // Reserve pages for delivery of already-admitted work; overflow stays in the outbox.
      if (failed || pages() >= maxPages - 16)
        throw new Error(
          "Audit archive capacity is unavailable. Stop new work and preserve history.",
        );
    },
    publish({ id, subject, event, atMs }: AuditOutboxEvent) {
      try {
        const existing = read.get(id);
        if (existing) {
          if (existing.subject !== subject || existing.event !== event || existing.at_ms !== atMs) {
            throw new Error("An audit event ID conflicts with the archive.");
          }
        } else {
          write.run(id, subject, event, atMs);
        }
        failed = false;
      } catch (error) {
        failed = true;
        throw error;
      }
    },
  };
}
