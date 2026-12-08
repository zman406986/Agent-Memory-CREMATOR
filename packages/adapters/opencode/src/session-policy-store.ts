/**
 * The durable home of one session's tier policy (ISSUE-1192; ADR-0110).
 *
 * `policy.json` sits in the session's own directory beside `mount-state.json`
 * and `ledger.sqlite`, so a restart reads back what the pill wrote. A
 * `:memory:` target keeps the record for the process only, and reports that it
 * is not durable; the mount still applies it.
 *
 * ADR-0115: `defaults.json` at the storage root is the same record for every
 * session on that mount — the values a session without its own write starts
 * from. Same fields, same parser, same serializer, one level up from `sessions/`.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { StorageSelection, StorageTarget } from './storage.js';
import {
  EMPTY_SESSION_POLICY, parseStoredPolicy, serializeSessionPolicy,
  type OpencodeSessionPolicy,
} from './tier-policy.js';

/** The record's file name inside the session directory. */
export const SESSION_POLICY_FILE = 'policy.json';

/** The all-sessions defaults' file name at the storage root (ADR-0115). */
export const ALL_SESSIONS_DEFAULTS_FILE = 'defaults.json';

/** Where one selection keeps the all-sessions defaults, or null for memory. */
export function allSessionsDefaultsPath(selection: StorageSelection): string | null {
  return selection.kind === 'durable' ? join(selection.root, ALL_SESSIONS_DEFAULTS_FILE) : null;
}

/** Where one target keeps its policy, or null for a memory target. */
export function sessionPolicyPath(target: StorageTarget): string | null {
  return target.kind === 'durable' ? join(dirname(target.databasePath), SESSION_POLICY_FILE) : null;
}

/**
 * The record's identity. A `:memory:` mount hands every session the same
 * `:memory:` path, so the in-process store keys those records by session;
 * a durable target already names its session by its directory.
 */
export function sessionPolicyTarget(target: StorageTarget, sessionId: string): StorageTarget {
  if (target.kind !== 'memory') return target;
  return Object.freeze({ ...target, databasePath: `${target.databasePath}#${sessionId}` });
}

interface CachedPolicy {
  readonly mtimeMs: number;
  readonly policy: OpencodeSessionPolicy;
}

/**
 * Reads and writes the per-session record. Reads are cached on the file's
 * modification time because the ladder asks at every window change.
 */
export class OpencodeSessionPolicyStore {
  private readonly cached = new Map<string, CachedPolicy>();
  private readonly memory = new Map<string, OpencodeSessionPolicy>();

  /** True when a write to this target survives a restart. */
  isDurable(target: StorageTarget): boolean {
    return sessionPolicyPath(target) !== null;
  }

  /** The stored record, or the empty one when none was written or it is unreadable. */
  read(target: StorageTarget): OpencodeSessionPolicy {
    const path = sessionPolicyPath(target);
    if (path === null) return this.memory.get(target.databasePath) ?? EMPTY_SESSION_POLICY;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      this.cached.delete(path);
      return EMPTY_SESSION_POLICY;
    }
    const hit = this.cached.get(path);
    if (hit !== undefined && hit.mtimeMs === mtimeMs) return hit.policy;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return EMPTY_SESSION_POLICY;
    }
    const policy = parseStoredPolicy(text);
    this.cached.set(path, { mtimeMs, policy });
    return policy;
  }

  /** Writes the record atomically; a failed write leaves the old one in place. */
  write(target: StorageTarget, policy: OpencodeSessionPolicy): void {
    const path = sessionPolicyPath(target);
    if (path === null) {
      this.memory.set(target.databasePath, policy);
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${String(process.pid)}.tmp`;
    writeFileSync(temporary, serializeSessionPolicy(policy), 'utf8');
    renameSync(temporary, path);
    this.cached.delete(path);
  }

  /** Removes the record, restoring the mount's behavior (the menu's Reset). */
  clear(target: StorageTarget): void {
    const path = sessionPolicyPath(target);
    if (path === null) {
      this.memory.delete(target.databasePath);
      return;
    }
    rmSync(path, { force: true });
    this.cached.delete(path);
  }
}

/**
 * Reads and writes the one record every session on this storage root starts
 * from (ADR-0115). It is keyed by the root, not by a session, because two
 * sessions on one mount must read the same defaults. A `:memory:` root keeps the
 * record for the process only.
 */
export class OpencodePolicyDefaultsStore {
  private cached: CachedPolicy | null = null;
  private memory: OpencodeSessionPolicy = EMPTY_SESSION_POLICY;

  /** The stored defaults, or the empty record when none was written or it is unreadable. */
  read(selection: StorageSelection): OpencodeSessionPolicy {
    const path = allSessionsDefaultsPath(selection);
    if (path === null) return this.memory;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      this.cached = null;
      return EMPTY_SESSION_POLICY;
    }
    const hit = this.cached;
    if (hit !== null && hit.mtimeMs === mtimeMs) return hit.policy;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return EMPTY_SESSION_POLICY;
    }
    const policy = parseStoredPolicy(text);
    this.cached = { mtimeMs, policy };
    return policy;
  }

  /** Writes the record atomically; a failed write leaves the old one in place. */
  write(selection: StorageSelection, policy: OpencodeSessionPolicy): void {
    const path = allSessionsDefaultsPath(selection);
    if (path === null) {
      this.memory = policy;
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${String(process.pid)}.tmp`;
    writeFileSync(temporary, serializeSessionPolicy(policy), 'utf8');
    renameSync(temporary, path);
    this.cached = null;
  }

  /**
   * Removes the record, so the mount's own config answers again — the popover's
   * "Reset to default" (ADR-0115 decision 6). A `:memory:` root forgets the
   * in-process record instead. It is the same removal the per-session store
   * performs, one level up.
   */
  clear(selection: StorageSelection): void {
    const path = allSessionsDefaultsPath(selection);
    if (path === null) {
      this.memory = EMPTY_SESSION_POLICY;
      return;
    }
    rmSync(path, { force: true });
    this.cached = null;
  }
}
