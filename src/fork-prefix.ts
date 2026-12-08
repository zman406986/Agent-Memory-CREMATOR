/**
 * The ask's raw prefix: main's own request, kept as the harness dispatched it
 * (ISSUE-026, ADR-0010).
 *
 * ADR-0010 rules the judge's copy of the conversation a true fork: main's exact
 * sent request, byte-copied, never re-rendered, one turn appended. This module
 * is the seam that makes that possible on this host. The `llm/stream` waterfall
 * hands the mount the request OBJECT the agent loop assembled
 * (`src/plugin.ts:4561-4566` → `observeWire` → `mainWire.note`), that object
 * holds the conversation as frozen `RequestMessage` records with their real
 * content blocks — `reasoning`, `tool-call`, `tool-result`, `tool-addition` —
 * and the mount's own ask leaves through the same port, `ctx.llm.stream`
 * (`src/llm-ask.ts` `askRequest`), so the same provider adapter serialises both.
 * Sending the very same message objects back therefore reproduces the prefix the
 * provider already cached.
 *
 * Why a store and not a field on the fork: core's fork carries `{role, text}`
 * turns (`packages/core/src/judge/fork.ts:55`), and `seedFork` clones the seed's
 * message list (`fork.ts:161-183`), so the raw records cannot ride inside a
 * `WireFork`. The capture registers them here, keyed by the host session the
 * request was stamped with; the ask claims them back by naming that session.
 *
 * A claim is proven, never assumed. The ask must state the same system bytes,
 * the same tool list, and the same projected message prefix the capture wrote —
 * three hashes, so a fork seeded from a different request (a newer capture, a
 * surface projection, another session's turn) matches nothing and the ask falls
 * back to the re-render it sent before. `projectedHash` covers the seed's own
 * `{role, text}` turns, not the raw request. A match then sends the request's
 * message objects as they stand: the host froze that list when the request passed
 * the wire, so it is the list main sent and nothing can move it (ADR-0010).
 */
import {
  hashMessage, hashSystem, hashTools,
} from '@cremator/core';
import type { Sha256 } from '@cremator/core';

/** One request's message list, as the host handed it over. */
export type RawMessages = readonly Readonly<Record<string, unknown>>[];

/** What an ask reuses from main's own request instead of re-rendering it. */
export interface ForkPrefix {
  /** Main's own message objects, in main's order, sent as they stand. */
  readonly messages: RawMessages;
  /**
   * How many turns of the ask's projected message list this prefix stands for.
   * The capture may drop a role the fork cannot carry (`developer`), so this is
   * the seed's projected length and not `messages.length`; everything after it
   * in the ask's list is the fork's own appended turns.
   */
  readonly projectedCount: number;
  /**
   * Main's own tool history, when the request carried one. It is not a message,
   * but it decides what the host does with the `developer` turns: with no
   * history the host projects every one of them out (`dsh-llm`
   * `content.ts:381-389`), which would make the ask's bytes differ from main's
   * at exactly those positions. Forwarding the same value keeps that projection
   * identical.
   */
  readonly toolHistory: unknown;
  /**
   * The reasoning level main's request was dispatched with, when it stated one
   * (ISSUE-1281). It is request state, not a message byte: the ask forwards it so
   * the provider sees the same call parameters for the same prefix, instead of
   * the adapter's default level. Absent when main's request stated none.
   */
  readonly reasoningEffort?: unknown;
}

/** One remembered request: what the capture projected, and the bytes behind it. */
interface Remembered {
  readonly systemHash: Sha256;
  readonly toolsHash: Sha256;
  readonly projectedHash: Sha256;
  readonly projectedCount: number;
  readonly raw: RawMessages;
  readonly toolHistory: unknown;
  readonly reasoningEffort: unknown;
}

/** The last live request of each session, by the id the host stamped on it. */
const remembered = new Map<string, Remembered>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** What a capture hands over: the projected seed plus the request it came from. */
export interface SeenRequest {
  readonly system: string;
  readonly tools: readonly unknown[];
  /** The seed's own message list, exactly as `captureMainRequest` shaped it. */
  readonly projected: readonly unknown[];
  /** The request's `messages` field, untouched. */
  readonly raw: unknown;
  /** The request's `toolHistory` field, untouched; `undefined` when it had none. */
  readonly toolHistory: unknown;
  /** The request's `reasoningEffort` field, untouched; `undefined` when it had none. */
  readonly reasoningEffort?: unknown;
}

/**
 * Remember one request's raw message list against its session.
 *
 * Two callers, both of them a place where a fork is about to be seeded:
 * `createMainWireCapture`'s `note` (`./main-wire.ts`) records the request the
 * `llm/stream` observer saw dispatched, and `forkOf` (`./prune.ts`) records the
 * seed the pass actually forked — which is a projection of the live surface
 * (ISSUE-553), not the capture. The fork's own seed wins, because it registers
 * last.
 *
 * A raw list that is not an array of records is not a request body: it clears
 * any earlier claim for that session rather than serving half a prefix, and the
 * ask re-renders.
 */
export function rememberForkPrefix(sessionId: string, seen: SeenRequest): void {
  if (sessionId === '') return;
  const raw = seen.raw;
  if (!Array.isArray(raw) || !raw.every(isRecord)) {
    remembered.delete(sessionId);
    return;
  }
  remembered.set(sessionId, {
    systemHash: hashSystem(seen.system),
    toolsHash: hashTools(seen.tools),
    projectedHash: hashMessage(seen.projected),
    projectedCount: seen.projected.length,
    raw: raw as RawMessages,
    toolHistory: seen.toolHistory,
    reasoningEffort: seen.reasoningEffort,
  });
}

/** Drop a session's remembered request (its mount entry is gone, ISSUE-350). */
export function forgetForkPrefix(sessionId: string): void {
  remembered.delete(sessionId);
}

/**
 * Main's own messages for this ask, or `null` when the ask is not seeded from a
 * request this process saw. Every check is a refusal of a weaker claim: the
 * ask's system bytes, its tool list and its projected message prefix must all
 * be the ones the capture wrote, or no prefix is claimed at all.
 */
export function forkPrefixFor(sessionId: string | undefined, ask: {
  readonly system: string;
  readonly tools: readonly unknown[];
  readonly messages: readonly { readonly role: string; readonly text: string }[];
}): ForkPrefix | null {
  if (sessionId === undefined || sessionId === '') return null;
  const seed = remembered.get(sessionId);
  if (seed === undefined) return null;
  if (ask.messages.length < seed.projectedCount) return null;
  if (hashSystem(ask.system) !== seed.systemHash) return null;
  if (hashTools(ask.tools) !== seed.toolsHash) return null;
  if (hashMessage(ask.messages.slice(0, seed.projectedCount)) !== seed.projectedHash) return null;
  return { messages: seed.raw,
    projectedCount: seed.projectedCount, toolHistory: seed.toolHistory,
    reasoningEffort: seed.reasoningEffort };
}
