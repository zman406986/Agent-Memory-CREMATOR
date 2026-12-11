/**
 * ISSUE-1428 / ADR-0144: the journal's files.
 *
 * A record that names a session is appended to that session's own folder —
 * `<root>/sessions/<session-dir>/cremator-events.jsonl` beside `ledger.sqlite`
 * and `blobs/` — so deleting the session deletes its log, and reading one
 * session never scans another. A record that names no session (the mount's own
 * lines) goes to `<root>/mount-journal.jsonl`. The old shared file at
 * `<root>/cremator-events.jsonl` is never opened: it stays as the owner's
 * archive (ADR-0133's decision 1 is superseded for the location only).
 *
 * The line shape does not change: `kind`, `atMs` and the record's fields, one
 * JSON object per line. A failed write is dropped, because the journal is
 * evidence and must never change what the mount does.
 */
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveSessionStorage } from './storage.js';
import type { RacoonsJournalSink } from './plugin.js';

/** The session's own journal file, beside its ledger and blobs. */
export const SESSION_JOURNAL_FILE = 'cremator-events.jsonl';

/** The mount's journal: records that name no session. */
export const MOUNT_JOURNAL_FILE = 'mount-journal.jsonl';

/** How many records a reader returns when the caller names no count. */
export const RECENT_JOURNAL_RECORDS = 50;

/**
 * The journal path for one session. The session id is encoded by
 * `resolveSessionStorage`, the same collision-free encoder the ledger uses, so
 * the journal sits beside the ledger it belongs to. An unsafe id throws the
 * storage error rather than selecting another directory.
 */
export function sessionJournalPath(root: string, sessionId: string): string {
  return join(dirname(resolveSessionStorage(root, sessionId).databasePath), SESSION_JOURNAL_FILE);
}

/** The journal path for records that name no session. */
export function mountJournalPath(root: string): string {
  return join(root, MOUNT_JOURNAL_FILE);
}

/**
 * The default sink of a durable mount. Every record is routed by its own
 * `sessionId`: a non-empty string selects that session's file, anything else
 * selects the mount file. Routing is by the record's own field, never by a
 * caller's claim about which session is current.
 */
export function createSessionJournalSink(root: string): RacoonsJournalSink {
  const made = new Set<string>();
  return (record) => {
    try {
      const sessionId = (record as { readonly sessionId?: unknown }).sessionId;
      const path = typeof sessionId === 'string' && sessionId !== ''
        ? sessionJournalPath(root, sessionId)
        : mountJournalPath(root);
      const dir = dirname(path);
      if (!made.has(dir)) {
        mkdirSync(dir, { recursive: true });
        made.add(dir);
      }
      appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {
      // A session directory that vanished, or a failed mkdir/append, drops the
      // line: evidence only, never control flow.
    }
  };
}

/** The most recent records of one session, read from that session's own file. */
export function readRecentSessionJournal(root: string, sessionId: string,
  limit: number = RECENT_JOURNAL_RECORDS): readonly Readonly<Record<string, unknown>>[] {
  return readRecentJournal(sessionJournalPath(root, sessionId), limit);
}

/** The most recent mount records, read from the mount journal. */
export function readRecentMountJournal(root: string,
  limit: number = RECENT_JOURNAL_RECORDS): readonly Readonly<Record<string, unknown>>[] {
  return readRecentJournal(mountJournalPath(root), limit);
}

/**
 * A bounded tail reader: it opens one file, reads backwards in chunks, and
 * parses only the last `limit` complete lines. It never lists the sessions
 * folder and never reads another file. A missing or unreadable file is empty.
 */
function readRecentJournal(path: string, limit: number): readonly Readonly<Record<string, unknown>>[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const keep = Math.max(1, Math.floor(limit));
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return []; }
  try {
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    let window = 64 * 1024;
    for (;;) {
      const start = Math.max(0, size - window);
      const buffer = Buffer.allocUnsafe(size - start);
      const read = readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.subarray(0, read).toString('utf8');
      // A write is one complete line; a tail with no newline is a torn write and
      // is dropped rather than parsed as a record.
      const lines = text.endsWith('\n') ? text.split('\n') : text.split('\n').slice(0, -1);
      while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      // The first line is partial when the window starts mid-file; every later
      // line is complete. Drop the partial and require one line more than asked.
      // A window that happens to start just after a newline keeps its first line.
      let startsAtLine = start === 0;
      if (!startsAtLine) {
        const previous = Buffer.allocUnsafe(1);
        startsAtLine = readSync(fd, previous, 0, 1, start - 1) === 1
          && previous[0] === 0x0a;
      }
      if (!startsAtLine) lines.shift();
      if (start === 0 || lines.length > keep) {
        const out: Readonly<Record<string, unknown>>[] = [];
        for (const line of lines.slice(-keep)) {
          if (line.trim() === '') continue;
          try {
            const parsed: unknown = JSON.parse(line);
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              out.push(parsed as Readonly<Record<string, unknown>>);
            }
          } catch { /* a malformed line is not a record */ }
        }
        return out;
      }
      if (window >= size) return [];
      window = Math.min(size, window * 2);
    }
  } finally {
    closeSync(fd);
  }
}
