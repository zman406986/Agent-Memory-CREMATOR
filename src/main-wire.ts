/**
 * Capturing main's outgoing request (ISSUE-026 chunk 3, ADR-0010).
 *
 * What this seam sees, stated exactly: the host's `llm/stream` waterfall hands a
 * listener the request OBJECT the runtime is about to dispatch — the object the
 * agent loop assembled, deep-frozen when the loop built it — before the provider
 * adapter maps it to an HTTP body. It does NOT hand over those HTTP bytes, and
 * no code in this package ever sees them. So the capture is the dispatched
 * request, not the provider wire: system, tools and messages in the exact object
 * the runtime received, before any adapter reshaping (role merging, tool-role
 * rewriting, header assembly). A capture point at the adapter boundary is what
 * would make this byte-exact; `captureMainRequest` is the one function such a
 * point would replace.
 *
 * The shape taken from that object:
 *
 * - `system` is the request's own system slot, copied as it stands — empty when
 *   the caller set none. A loop-built request carries its prompt as the leading
 *   `system`-role message; that message STAYS a message at index 0, so the
 *   fork's list starts where main's did. The old capture lifted it into the slot
 *   and dropped it from the list, which diverged at the first message
 *   (CRITIC-026 chunk B).
 * - `tools` is the request's tool schema list, copied whole.
 * - every message whose role is `system`, `user`, `assistant` or `tool` stays a
 *   message, in order: its text blocks joined, a tool-call block rendered as one
 *   bracketed line. A `system` or `assistant` message whose raw `content` is
 *   empty is the host's own delete idiom and is skipped silently, exactly as the
 *   host's `deriveEventMessage` projects it to no model message (ISSUE-891);
 *   `user` and `tool` are kept unconditionally, because the host keeps them too.
 *   Non-text blocks and roles the fork cannot carry (`developer`, anything
 *   unknown) are counted as dropped, never invented. The surface projection also
 *   skips a raw-empty `developer` node before wrapping it, because the host
 *   projects that node to no message either; here a `developer` role is always
 *   an uncarried role and is counted.
 *
 * A raw-empty check reads the RAW `content` — an empty array, an empty string,
 * or absent — never the joined text. An assistant turn that produced only
 * thinking, only an image, only whitespace, or a tool call whose arguments do
 * not serialize still carries content, and dropping it would delete a turn the
 * host sends.
 *
 * What that projected list is FOR, now that an ask no longer sends it: the
 * fork's shape and its hashes (core's `WireMessage` is a role and a text turn),
 * the two drop counters the `prune-seed` line reports, and the page the surface
 * seed is projected through. The request's own message objects are kept
 * alongside it (`createMainWireCapture`'s `note` → `rememberForkPrefix`,
 * `./fork-prefix.ts`), and an ask whose fork was seeded from this capture sends
 * those objects byte for byte — reasoning and tool-call blocks included — with
 * its own turn appended (ADR-0010; ISSUE-026). So the projection is the seed's
 * own record of the request and the fallback an ask sends when it can claim no
 * raw prefix (a surface seed, a newer capture, a host with no observed
 * request); it is no longer the shape of a captured seed's ask.
 *
 * A request this package sent itself (an entry or a prune ask) is skipped: it is
 * not main, and seeding from it would replay the wrong conversation.
 *
 * So is a request the host stamped with an auxiliary `purpose` (ISSUE-031,
 * ISSUE-553): a session-title call, and the host's own compaction request
 * (`purpose: 'compaction'`), are second requests on the same session, not
 * main's conversation. Taking one as main's last request seeds the next fork
 * from that prompt instead of the conversation. Only an absent purpose (or an
 * explicit `'main'`) is main's lane; skipping an auxiliary call leaves the
 * previous main request in place, and a session that has sent only auxiliary
 * requests has no seed at all.
 */
import type { Sha256, WireMessage, WireRequest, WireTool } from '@cremator/core';
import { wireRequestHash } from '@cremator/core';
import { forgetForkPrefix, rememberForkPrefix } from './fork-prefix.js';
import { isRacoonsAskRequest } from './llm-ask.js';

/** One captured request, plus what the capture had to drop to shape it. */
export interface CapturedMainRequest {
  readonly wire: WireRequest;
  readonly seedHash: Sha256;
  /**
   * Always false since CRITIC-026 chunk B: the capture no longer lifts a leading
   * `system` message into the slot, so the slot never comes from a message. Kept
   * because the `prune-seed` journal line names it.
   */
  readonly systemFromMessage: boolean;
  readonly droppedMessages: number;
  readonly droppedBlocks: number;
  /**
   * The route this request was dispatched under, when the host names one
   * (ISSUE-432). The seed is a message list, so a mid-session model switch
   * leaves this prefix belonging to the old model; the seed still states the
   * route it was captured under, and no lane refuses it for that: the request
   * goes to the live route and the checks at apply time decide (ADR-0128).
   * `null` means the request stated no provider/model.
   */
  readonly provider: string | null;
  readonly model: string | null;
  /**
   * The reasoning level the request was dispatched with, when it stated one
   * (ISSUE-1281). The loop spreads its resolved call config onto every main
   * request (`dsh-agent-loop` `agent.ts:709-723`, the run's `request/header`
   * `config`), so a request that names none is a route whose level is the
   * adapter's default. It is not a message byte, so it moves no prefix hash; it
   * IS request state the provider reads, and an ask that leaves it off is not
   * main's request.
   */
  readonly reasoningEffort?: unknown;
  /**
   * The request's own message objects, when every one of them is a message this
   * host would send again (ADR-0010's byte-copied prefix). `null` when the list
   * is not host-shaped — the surface seed passes rebuilt records with no
   * `source`, which the host's replay filter refuses — so a fork seeded from
   * one re-renders instead of sending records it cannot vouch for.
   */
  readonly rawMessages: readonly Readonly<Record<string, unknown>>[] | null;
  /**
   * The request's `toolHistory`, when it carried one. It is not a message, but
   * the host folds it into the `developer` turns of the request, so a fork that
   * sends main's messages must send this with them or those turns vanish.
   */
  readonly toolHistory?: unknown;
}

/**
 * The request's message objects, or `null` when they are not the host's own.
 *
 * A real dispatched request is built from `session.deriveMessages()`, so every
 * message carries a role, a content array and — for `assistant` turns — the
 * `source` the host's replay filter reads (`dsh-llm`'s per-adapter filter throws
 * on an assistant message with no `source`). Anything short of that is a
 * rebuild, and a rebuild re-rendered by `messageText` must not be sent back as
 * if it were sent bytes.
 */
function hostMessages(raw: unknown): readonly Readonly<Record<string, unknown>>[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  for (const message of raw) {
    if (!isRecord(message)) return null;
    if (typeof message['role'] !== 'string') return null;
    if (!Array.isArray(message['content'])) return null;
    if (message['role'] === 'assistant') {
      const source = message['source'];
      if (!isRecord(source) || typeof source['kind'] !== 'string') return null;
    }
  }
  return raw as readonly Readonly<Record<string, unknown>>[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One message's text, block by block, counting what the fork cannot carry. */
function messageText(content: unknown): { text: string; dropped: number } {
  // A plain string body is one text part, the shape `wire-request.ts` also
  // accepts; the fork carries it as the turn's text (ISSUE-566).
  if (typeof content === 'string') return { text: content, dropped: 0 };
  if (!Array.isArray(content)) return { text: '', dropped: 0 };
  const parts: string[] = [];
  let dropped = 0;
  for (const block of content) {
    if (!isRecord(block)) { dropped += 1; continue; }
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      parts.push(block['text']);
      continue;
    }
    if (block['type'] === 'tool-call') {
      const name = typeof block['name'] === 'string' ? block['name'] : 'tool';
      const raw = block['arguments'];
      // Non-string arguments are serialized so the payload is never silently
      // lost (ISSUE-352); a payload JSON cannot carry is counted as dropped.
      let args: string | undefined;
      if (typeof raw === 'string') args = raw;
      else if (raw === undefined) args = '';
      else { try { args = JSON.stringify(raw); } catch { args = undefined; } }
      if (args === undefined) { dropped += 1; continue; }
      parts.push(`[tool call ${name} ${args}]`);
      continue;
    }
    dropped += 1;
  }
  return { text: parts.join(''), dropped };
}

/** The roles the seed carries as messages, copied where main put them. */
const SEED_ROLES: ReadonlySet<string> = new Set(['system', 'user', 'assistant', 'tool']);

/**
 * True when a message's RAW content is empty, the one shape the host's
 * `deriveEventMessage` projects to no model message for `system`, `developer`
 * and `assistant` (ISSUE-891). The check reads the content as the host wrote
 * it; it never reads the seed's joined text, so thinking-only, image-only,
 * whitespace-only and unserializable tool-call turns are not mistaken for an
 * empty one. Exported so the mount's surface projection applies the same rule.
 */
export function isRawEmptyContent(content: unknown): boolean {
  if (Array.isArray(content)) return content.length === 0;
  if (typeof content === 'string') return content.length === 0;
  return content === undefined || content === null;
}

/**
 * Main's role, copied verbatim. The fork's `WireMessage` role is the ask
 * history's vocabulary — `user`, `assistant`, `tool` — and has no `system`,
 * while main's list can carry one. Nothing in the fork reads a role on seed (it
 * copies and hashes the message) and the send seam passes the role through, so
 * this is a type-level narrowing, not a reshape: widening the core role union is
 * a separate change.
 */
function seedRole(role: string): WireMessage['role'] {
  return role as WireMessage['role'];
}

/**
 * Normalize one outgoing request into the fork's seed shape, or `null` when the
 * value is not a shaped request at all. The hash is taken over exactly the
 * three fields the fork copies, so bookkeeping keys cannot move it.
 */
export function captureMainRequest(options: unknown): CapturedMainRequest | null {
  if (!isRecord(options)) return null;
  if (isRacoonsAskRequest(options)) return null;
  // dsh stamps an auxiliary call with the purpose it serves; only the main
  // conversation may become the fork's seed. A session-title call (ISSUE-031)
  // and the host's own compaction request (`purpose: 'compaction'`, ISSUE-553)
  // are not main's conversation: taking one as main's last request seeds the
  // next ask from that prompt instead of the conversation. Absent (or an
  // explicit `main`) is the main lane.
  const purpose = options['purpose'];
  if (purpose !== undefined && purpose !== null && purpose !== 'main') return null;
  const messages = options['messages'];
  if (!Array.isArray(messages)) return null;
  const tools = Array.isArray(options['tools'])
    ? (options['tools'] as unknown[]).filter(isRecord) as unknown as WireTool[] : [];
  const system = typeof options['system'] === 'string' ? options['system'] : '';
  let droppedMessages = 0;
  let droppedBlocks = 0;
  const turns: WireMessage[] = [];
  for (const message of messages) {
    if (!isRecord(message)) { droppedMessages += 1; continue; }
    const role = message['role'];
    // ISSUE-891: a raw-empty `system` or `assistant` message is the host's own
    // delete idiom, which `deriveEventMessage` projects to no model message. It
    // is skipped without counting a drop: nothing the host would have sent is
    // lost. A `developer` role never reaches here as a message (it is not in
    // `SEED_ROLES`); the surface projection skips an empty one before wrapping
    // it, mirroring the host. A `user` or `tool` turn is kept unconditionally,
    // because the host keeps those roles whatever their content.
    if ((role === 'system' || role === 'assistant') && isRawEmptyContent(message['content'])) {
      continue;
    }
    // A `system`-role message is main's prompt or main's state; either way it
    // stays a message in the list. The raw list is preserved: no lift, no drop.
    if (typeof role !== 'string' || !SEED_ROLES.has(role)) {
      droppedMessages += 1;
      continue;
    }
    const read = messageText(message['content']);
    droppedBlocks += read.dropped;
    turns.push({ role: seedRole(role), text: read.text });
  }
  const wire: WireRequest = { system, tools, messages: turns };
  return { wire, seedHash: wireRequestHash(wire), systemFromMessage: false,
    droppedMessages, droppedBlocks,
    provider: typeof options['provider'] === 'string' ? options['provider'] : null,
    model: typeof options['model'] === 'string' ? options['model'] : null,
    // ISSUE-1281: the level main was dispatched with rides the claimed prefix, so
    // the ask's request carries the same call parameters main's did. Only a
    // string is a level; anything else is left to the adapter's default.
    ...(typeof options['reasoningEffort'] === 'string'
      ? { reasoningEffort: options['reasoningEffort'] } : {}),
    // ADR-0010's prefix: the request's own objects, kept only when the host
    // could send them back (`hostMessages`). The projection above stays the
    // seed's shape; these are what an ask actually repeats to the provider.
    rawMessages: hostMessages(options['messages']),
    ...(options['toolHistory'] === undefined ? {} : { toolHistory: options['toolHistory'] }) };
}

/** The per-session store of the last request main dispatched. */
export interface MainWireCapture {
  /** Called from the `llm/stream` observer; a request this package sent is skipped. */
  note(options: unknown): void;
  /** The last captured request for a session, or null when none was seen. */
  last(sessionId: string): CapturedMainRequest | null;
  /**
   * Drop a session's capture when the session ends or its mount entry is
   * released (ISSUE-350), so the store tracks live sessions, not every session
   * ever seen. Lifecycle eviction, not a size cap (ADR-0060). An id never seen
   * is a no-op.
   */
  evict(sessionId: string): void;
  /**
   * Every session id the store holds a capture for (ISSUE-455). The mount's
   * shutdown enumerates its per-session maps, and a request seen before any
   * `session/event` exists only here; without this the id escaped eviction.
   */
  sessionIds(): string[];
}

/**
 * A capture store keyed by the session id the request was stamped with. The
 * loop stamps every main request, so the map holds one entry per conversation.
 * A request with no session id is ignored: without the key, an ask could
 * only guess whose conversation it is holding.
 *
 * `note` also hands the request's own message objects to `rememberForkPrefix`
 * (`./fork-prefix.ts`), so the ask seeded from this capture can send main's
 * messages as they were dispatched instead of the text projection. Only
 * host-shaped records are handed over (`hostMessages`): `captureMainRequest` is
 * also used for the surface seed, whose messages are rebuilt records the host
 * would refuse, and those must never pass for sent bytes.
 */
export function createMainWireCapture(): MainWireCapture {
  const bySession = new Map<string, CapturedMainRequest>();
  return {
    note(options) {
      const captured = captureMainRequest(options);
      if (captured === null) return;
      if (!isRecord(options)) return;
      const id = options['sessionId'];
      if (typeof id !== 'string' || id === '') return;
      bySession.set(id, captured);
      rememberForkPrefix(id, { system: captured.wire.system, tools: captured.wire.tools,
        projected: captured.wire.messages, raw: captured.rawMessages,
        toolHistory: captured.toolHistory, reasoningEffort: captured.reasoningEffort });
    },
    last(sessionId) {
      return bySession.get(sessionId) ?? null;
    },
    evict(sessionId) {
      bySession.delete(sessionId);
      // The raw request goes with the capture: a later session reusing the id
      // must not inherit another conversation's bytes.
      forgetForkPrefix(sessionId);
    },
    sessionIds() {
      return [...bySession.keys()];
    },
  };
}
