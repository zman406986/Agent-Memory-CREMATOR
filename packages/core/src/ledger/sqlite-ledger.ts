import { DatabaseSync } from "node:sqlite";
import type { RecallId, SessionId } from "../types/identity.js";
import type { Clock } from "../types/transcript.js";
import type { BlobStore } from "./blob-store.js";
import type { RecallRecord } from "./manifest.js";
import type {
  HydratedLedger, Ledger, LedgerArchive, LedgerEntry, LedgerEvent, PreparableApplication,
  PreparedIntent, RecallOptions, SqliteLedgerOptions,
} from "./types.js";
import { LedgerError } from "./types.js";
import { prepareLedgerFile } from "./migration.js";
import { initializeSchema } from "./schema.js";
import { storageError } from "./integrity.js";
import { runTransaction } from "./transaction.js";
import { asRow, integer } from "./rows.js";
import { publishPreparation, verifyApplication } from "./prepare.js";
import { commitPreparation } from "./commit-preparation.js";
import { appendEvent, decodeEntry } from "./event-store.js";
import { readRecall } from "./recall.js";
import { exportSession } from "./export-file.js";
import { commitArchive, publishArchiveBlobs, verifyArchive } from "./rehydrate.js";

export type { SqliteLedgerOptions } from "./types.js";

export class SqliteLedger implements Ledger {
  readonly #db: DatabaseSync;
  readonly #store: BlobStore;
  readonly #clock: Clock;
  #closed = false;

  private constructor(db: DatabaseSync, options: SqliteLedgerOptions) {
    this.#db = db;
    this.#store = options.blobStore;
    this.#clock = options.clock;
  }

  static async open(options: SqliteLedgerOptions): Promise<SqliteLedger> {
    let db: DatabaseSync | undefined;
    try {
      // A version-1 file is rebuilt into a fresh v2 file before SQLite opens
      // the path; see migration.ts for the ordering that makes this crash-safe.
      prepareLedgerFile({ databasePath: options.databasePath });
      db = new DatabaseSync(options.databasePath);
      // A second connection may hold the write lock (another process or the
      // caller's own inspection handle). Wait for it instead of failing the
      // first append with SQLITE_BUSY.
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA foreign_keys = ON");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = FULL");
      initializeSchema(db);
      return new SqliteLedger(db, options);
    } catch (error) {
      db?.close();
      throw storageError(error, "Cannot open the trash backup");
    }
  }

  async prepare(application: PreparableApplication): Promise<PreparedIntent> {
    this.#assertOpen();
    try {
      const data = await verifyApplication(application);
      await publishPreparation(data, this.#store);
      this.#assertOpen();
      return this.#transaction(() => {
        const previous = this.#db.prepare("SELECT * FROM applications WHERE intent_id = ?")
          .get(data.intent.intentId);
        const atMs = previous === undefined ? this.#clock.nowMs()
          : integer(asRow(previous, "applications"), "created_at_ms");
        if (!Number.isSafeInteger(atMs)) throw new LedgerError("storage", "Invalid clock timestamp");
        commitPreparation(this.#db, data, atMs);
        appendEvent(this.#db, {
          kind: "prepared", sessionId: data.intent.sessionId, atMs,
          eventKey: `prepared:${data.intent.intentId}`, intentId: data.intent.intentId,
          applicationSha256: data.intent.applicationSha256,
        });
        return data.intent;
      });
    } catch (error) { throw storageError(error, "Cannot prepare application"); }
  }

  async append(event: LedgerEvent): Promise<LedgerEntry> {
    this.#assertOpen();
    try { return this.#transaction(() => appendEvent(this.#db, event)); }
    catch (error) { throw storageError(error, "Cannot append event"); }
  }

  async *events(sessionId: SessionId): AsyncIterable<LedgerEntry> {
    this.#assertOpen();
    try {
      // Snapshot rows before yielding: no live cursor escapes into asynchronous code.
      const rows = this.#db.prepare(`SELECT * FROM ledger_events
        WHERE session_id = ? ORDER BY sequence`).all(sessionId);
      for (const row of rows) yield decodeEntry(asRow(row, "ledger_events"));
    } catch (error) { throw storageError(error, "Cannot read events"); }
  }

  async recall(id: RecallId, options?: RecallOptions): Promise<RecallRecord> {
    this.#assertOpen();
    // The source lane (ISSUE-045 chunk C7) lives inside `readRecall`, so both
    // lanes share one error envelope: a refusal from a changed file keeps its
    // own `LedgerError` code, and a non-ledger failure is still `storage`.
    try { return await readRecall(this.#db, this.#store, id, options); }
    catch (error) { throw storageError(error, `Cannot recall ${id}`); }
  }

  /**
   * One session as a self-contained archive: its rows, the bodies they name, and
   * a manifest, in deterministic order, with a sha256 over the archive (PRD §6.7;
   * ISSUE-045 chunk C9). Additive — the durable per-session file stays the record
   * of record (ADR-0015) — and explicit: nothing here runs automatically.
   */
  async export(sessionId: SessionId): Promise<LedgerArchive> {
    this.#assertOpen();
    try { return await exportSession(this.#db, this.#store, sessionId); }
    catch (error) { throw storageError(error, `Cannot export session ${sessionId}`); }
  }

  /**
   * Rebuild a session from an archive. Verification (digest, canonical encoding,
   * every blob's hash and length, every foreign reference) completes before the
   * first body is published, so a refused archive leaves this ledger untouched.
   */
  async hydrate(archive: LedgerArchive): Promise<HydratedLedger> {
    this.#assertOpen();
    try {
      const verified = await verifyArchive(archive);
      await publishArchiveBlobs(verified.blobs, this.#store);
      this.#assertOpen();
      return this.#transaction(() => commitArchive(this.#db, verified.document));
    } catch (error) { throw storageError(error, "Cannot hydrate the backup archive"); }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    try {
      this.#db.close();
      this.#closed = true;
    } catch (error) { throw storageError(error, "Cannot close the trash backup"); }
  }

  #assertOpen(): void {
    if (this.#closed) throw new LedgerError("storage", "The trash backup is closed");
  }

  #transaction<T>(operation: () => T): T {
    return runTransaction(this.#db, operation);
  }
}
