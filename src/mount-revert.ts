/**
 * The live host session as the adapter's revert seam (design-protocol §4).
 *
 * `revert.ts` already owns the whole application contract: one atomic
 * `append(type, data, {surfaceOp: {op:'replace', startSeq, endSeq},
 * sourceEventSeqs})` that shadows a contiguous current-surface span. What it
 * needs is the host: `surface()`, `nextSeq()` and that one append. A dsh
 * `Session` exposes exactly those (`session.surface.nodes`, `session.seq`,
 * `session.eventAt(seq)`, `session.append(...)`), so this module derives the
 * seam from the live object and nothing else.
 *
 * Capability truth (ISSUE-010): the derivation is the check. A session that
 * cannot answer the three calls yields `null`, the mount wires no seam, the
 * adapter declares `revertHistory: false`, and the engine records verdicts
 * with `unsupported-capability` instead of planning a removal it could not
 * apply. A present session yields a real seam, so the same flag can be true.
 *
 * Node identity is the port's own: `surfaceTranscript` names a message
 * `dsh:<session>:message:<seq>` and a result `dsh:<session>:result:<callId>`,
 * and `port.applyRevert` refuses when the host surface disagrees with the
 * transcript it holds. The formulas are repeated here (a runtime import of
 * `plugin.ts` would be a cycle); `mount-revert.test.ts` pins them against
 * `surfaceTranscript` so the pair cannot drift.
 *
 * A copy a stored rebuild landed is named by the node it copied (ISSUE-691):
 * the transcript fold reads the session's copy map, so the seam reads the same
 * map (`copyOriginBySeq`, handed in by the mount). Before it did, a copied
 * message carried two ids — the origin's seq in the transcript, its own on
 * this surface — and the port refused every later apply as `stale-revision`
 * (ISSUE-820).
 */
import type { DshContentBlock, DshPriceRow, DshRevertSession, DshSurfaceNode,
  DshSurfaceType } from './revert.js';
import type { DshMountEvent, DshMountSession } from './plugin.js';
import { resolvedOriginSeq } from './rebuild-plan.js';

const SURFACE_TYPES: ReadonlySet<string> = new Set([
  'system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The port's transcript identity for one surface event. A message is named by
 * the seq it stands for: its own, or for a landed copy the seq of the node it
 * copied (`resolvedOriginSeq`, the one definition `surfaceTranscript` reads).
 * A tool result is named by its call, so a copy keeps its id with no map.
 */
function nodeIdOf(sessionId: string, seq: number, type: string, callId: string,
  copyOriginBySeq?: ReadonlyMap<number, number>): string {
  return type === 'tool/result'
    ? `dsh:${sessionId}:result:${callId}`
    : `dsh:${sessionId}:message:${String(resolvedOriginSeq(seq, copyOriginBySeq))}`;
}

/** The call id on a tool result, from either host spelling (`plugin.ts` `callIdOf`). */
function callIdOf(data: Readonly<Record<string, unknown>>): string | null {
  const message = isRecord(data['message']) ? data['message'] : {};
  const source = isRecord(message['source']) ? message['source'] : {};
  if (typeof source['callId'] === 'string') return source['callId'];
  return typeof message['toolCallId'] === 'string' ? message['toolCallId'] : null;
}

/** The message payload a surface type derives from, matching `surfaceTranscript`. */
function contentOf(type: string, data: Readonly<Record<string, unknown>>): unknown {
  if (type === 'user/message') return data['content'];
  const message = isRecord(data['message']) ? data['message'] : {};
  return message['content'];
}

/**
 * The model-facing blocks of one node. Only `type`, `text` and a tool call's
 * `id` are read: a rebuild re-emits text and refuses every other block, so an
 * unmodelled block must stay visible as its own type rather than be flattened
 * into text that was never there.
 */
function blocksOf(type: string, data: Readonly<Record<string, unknown>>): DshContentBlock[] {
  const content = contentOf(type, data);
  if (!Array.isArray(content)) return [];
  const blocks: DshContentBlock[] = [];
  for (const block of content) {
    if (!isRecord(block) || typeof block['type'] !== 'string') continue;
    blocks.push({ type: block['type'],
      ...(typeof block['text'] === 'string' ? { text: block['text'] } : {}),
      ...(typeof block['id'] === 'string' ? { id: block['id'] } : {}) });
  }
  return blocks;
}

/**
 * One surface node, or null for the events the port's transcript also skips:
 * a non-surface type, and a `tool/result` that names no call (the projection
 * cannot pair it, so it never becomes a transcript item either).
 */
function surfaceNodeOf(sessionId: string, event: DshMountEvent,
  copyOriginBySeq?: ReadonlyMap<number, number>): DshSurfaceNode | null {
  if (!SURFACE_TYPES.has(event.type)) return null;
  const type = event.type as DshSurfaceType;
  const data = isRecord(event.data) ? event.data : {};
  if (type !== 'tool/result') {
    return { id: nodeIdOf(sessionId, event.seq, type, '', copyOriginBySeq), seq: event.seq, type,
      blocks: blocksOf(type, data), data };
  }
  const callId = callIdOf(data);
  // A result with no call id cannot be paired with its call, so the port's
  // transcript projection skips it too; the surface must agree.
  if (callId === null) return null;
  return { id: nodeIdOf(sessionId, event.seq, type, callId, copyOriginBySeq), seq: event.seq, type,
    blocks: blocksOf(type, data), callId, data };
}

/**
 * The live surface, in model-visible order. A seq the log cannot answer is a
 * host/log disagreement: the port plans against this list, so a silently
 * shorter surface would apply a plan to the wrong nodes. It throws instead, and
 * `port.applyRevert` turns that into `not-applied`/`host-error` before any
 * append.
 *
 * `copyOriginBySeq` is read at each call, so a block that lands between two
 * applies is seen by the next one; an absent map names every node by its own seq.
 */
function surfaceOf(session: DshMountSession, sessionId: string,
  copyOriginBySeq?: ReadonlyMap<number, number>): readonly DshSurfaceNode[] {
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  const surface: DshSurfaceNode[] = [];
  for (const seq of nodes) {
    const event = session.eventAt?.(seq);
    if (event === undefined) throw new Error(`racoons: the host surface names no event at seq ${String(seq)}`);
    const node = surfaceNodeOf(sessionId, event, copyOriginBySeq);
    if (node !== null) surface.push(node);
  }
  return surface;
}

/**
 * The seam a live dsh session supplies, or `null` when the object cannot
 * honour it. `eventAt` and a numeric `seq` are load-bearing: `nextSeq` bounds
 * every span (dsh's `seq === log.length`), and a surface read without
 * `eventAt` could only guess the nodes the plan must name.
 *
 * `copyOriginBySeq` is the session's own copy map (ISSUE-691), read live: the
 * mount hands the entry's map, which each landing block writes before its rows.
 *
 * The price pair (ISSUE-1425) exists only when the mount supplies the host
 * estimator and the session supplies the host's message projection. A session
 * without either still yields a seam; the apply then refuses `price-unavailable`
 * rather than move the surface with a price it cannot name.
 */
export function revertSessionFromHost(session: DshMountSession | undefined,
  copyOriginBySeq?: ReadonlyMap<number, number>,
  estimateMessage?: (message: unknown) => number): DshRevertSession | null {
  if (session === undefined) return null;
  if (typeof session.append !== 'function' || typeof session.eventAt !== 'function'
    || typeof session.seq !== 'number' || !Array.isArray(session.surface?.nodes)) return null;
  const sessionId = session.id;
  const derive = session.deriveEventMessage;
  return {
    surface: () => surfaceOf(session, sessionId, copyOriginBySeq),
    nextSeq: () => session.seq ?? 0,
    append: (type, data, intent) => ({ seq: session.append(type, data, { ...intent }).seq }),
    ...(derive === undefined || estimateMessage === undefined ? {} : {
      // The host's own number over exactly the shadowed nodes: the fold trusts
      // this claim and prices the replacement with the same estimator.
      shadowedTokenCount: (seqs: readonly number[]): number => {
        let total = 0;
        for (const seq of seqs) {
          const event = session.eventAt?.(seq);
          if (event === undefined) {
            throw new Error(`racoons: the host surface names no event at seq ${String(seq)}`);
          }
          const message = derive.call(session, event);
          // The host prices a null derivation as 0 (`surface-projection.ts:95`).
          total += message === null || message === undefined ? 0 : estimateMessage(message);
        }
        return total;
      },
      // No options: a price row is not a surface event, and dsh rejects
      // `surfaceOp`/`sourceEventSeqs` on one.
      appendPriceRow: (data: DshPriceRow) => ({ seq: session.append('compaction/prune', data).seq }),
    }),
  };
}
