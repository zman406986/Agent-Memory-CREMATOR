/**
 * The two removal operations on the request array — the apply step of the
 * stored-removal route (ADR-0088 decision 3; design §2 item 4; ISSUE-720).
 *
 * A pending window unit (`window-state.ts`) is removed where its bytes stood:
 * at one address, never by a content search. The address is the call id for a
 * `tool-call-arguments` unit, and the declaring assistant message plus the
 * reasoning part ordinals for an `assistant-reasoning` unit; the sha256 the
 * unit was banked under must match the bytes read back at that address before
 * anything changes. A unit whose address is gone is `no-longer-visible`; one
 * whose bytes changed there is `unit-changed` (design §2 item 7). The same text
 * standing in a later call or inside a result is never touched — the lookup
 * reads positions and identities only.
 *
 * What a removal writes (ADR-0088 decision 3). An arguments unit's `input`
 * becomes a one-key object whose value is the unit's receipt line, which ends
 * on the recall id. A reasoning unit's parts are dropped; the receipt message
 * that follows its last result is the window builder's work (T5b), not this
 * module's. Every other byte of the array is returned as it was: the fold is
 * copy-on-write, so an untouched message keeps reference equality and only the
 * addressed message and its content array are new objects.
 *
 * The receipt line carries the agent's label (ADR-0026 decision 1, ruling
 * 2026-11-29): the caller passes the summary the answer gave, the same text the
 * ledger row holds as the archive title. The line is core's own `receiptLine`;
 * the two kinds carry no path, so the slot names the call — the tool name the
 * call part carries. Lines already differ by their recall ids.
 *
 * A `reasoning_content` refusal closes the reasoning kind's record route:
 * records carry arguments only. The host's `session.step.failed` event sets
 * the flag when the error text names `reasoning_content` (ISSUE-848, ADR-0088);
 * a reasoning unit is then refused by name, `reasoning-route-required`.
 *
 * Pure and synchronous: no ledger, no host handle, no journal — the caller
 * (T5b's window builder, T8a's request-only fallback) owns those and journals
 * the named outcomes.
 */

import type { UnitId } from '@cremator/core';
import { receiptLine, sha256Sync, toBytes } from '@cremator/core';
import type {
  OpencodeContentPart, OpencodeMessage, OpencodeToolCallPart,
} from './host.js';
import { opencodeMessageKey, opencodeReasoningNodeId } from './snapshot.js';
import type { PendingWindowUnit, WindowUnitAddress } from './window-state.js';

/**
 * The one key of the arguments receipt marker (ADR-0088 decision 3). The value
 * is the receipt line, so the marker holds the line and its recall id in one
 * object — the shape the probe sent once as `{"probe":"removed"}` and the
 * provider accepted.
 */
export const OPENCODE_ARGUMENTS_RECEIPT_FIELD = 'racoonsReceipt';

/** One removal the caller asks for: a pending unit and its receipt's label. */
export interface WindowUnitRemoval {
  readonly unit: PendingWindowUnit;
  /** The agent's label for the receipt line; absent ships the floor line. */
  readonly label: string | null;
}

export interface WindowUnitRemovalOptions {
  /** The mount's session id: the reasoning node id's session half. */
  readonly sessionId: string;
  /** Set once a provider refusal closes the reasoning kind's record route. */
  readonly reasoningRouteRefused?: boolean;
}

/** How one unit fared, named for the journal and the close decisions (design §2 item 7). */
export type WindowUnitRemovalOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'no-longer-visible' }
  | { readonly kind: 'unit-changed' }
  | { readonly kind: 'reasoning-route-required' };

export interface WindowUnitRemovalResult {
  /** The array after the asked removals; untouched messages keep reference equality. */
  readonly messages: readonly OpencodeMessage[];
  /** One outcome per asked removal, keyed by unit id. */
  readonly outcomes: ReadonlyMap<UnitId, WindowUnitRemovalOutcome>;
}

/** A pending unit whose address names a call's arguments. */
type ArgumentsUnit = PendingWindowUnit & {
  readonly kind: 'tool-call-arguments';
  readonly address: Extract<WindowUnitAddress, { kind: 'tool-call-arguments' }>;
};

/** A pending unit whose address names an assistant message's reasoning. */
type ReasoningUnit = PendingWindowUnit & {
  readonly kind: 'assistant-reasoning';
  readonly address: Extract<WindowUnitAddress, { kind: 'assistant-reasoning' }>;
};

function isArgumentsUnit(unit: PendingWindowUnit): unit is ArgumentsUnit {
  return unit.kind === 'tool-call-arguments' && unit.address.kind === 'tool-call-arguments';
}

function isReasoningUnit(unit: PendingWindowUnit): unit is ReasoningUnit {
  return unit.kind === 'assistant-reasoning' && unit.address.kind === 'assistant-reasoning';
}

function isToolCallPart(part: OpencodeContentPart): part is OpencodeToolCallPart {
  return part.type === 'tool-call' && typeof part['id'] === 'string' && part['id'].length > 0;
}

/**
 * The bytes an arguments unit addresses, minted exactly as the snapshot minted
 * them (ISSUE-716): the observed `input` as `JSON.stringify` gives it, never a
 * re-render — so a hash match is the same bytes the array carried.
 */
function argumentsBytes(call: OpencodeToolCallPart): Uint8Array {
  return toBytes(JSON.stringify(call['input']) ?? '');
}

/** A new array with one part replaced; every other message keeps reference equality. */
function withPartReplaced(
  messages: readonly OpencodeMessage[], messageIndex: number, partIndex: number,
  part: OpencodeContentPart,
): readonly OpencodeMessage[] {
  return messages.map((message, index) => index !== messageIndex ? message : {
    ...message,
    content: message.content.map((item, at) => at === partIndex ? part : item),
  });
}

/**
 * Removes one arguments unit: the call at the address's call id gets the
 * receipt marker in place of its input. The call id is unique in the array the
 * snapshot accepted (a repeat throws there, so no unit was ever minted against
 * one), and the sha256 check turns any stale lookup into `unit-changed` rather
 * than a wrong write.
 */
function applyArgumentsRemoval(
  messages: readonly OpencodeMessage[], unit: ArgumentsUnit, label: string | null,
): { messages: readonly OpencodeMessage[]; outcome: WindowUnitRemovalOutcome } {
  const callId = unit.address.callId;
  let site: { messageIndex: number; partIndex: number; call: OpencodeToolCallPart } | null = null;
  outer:
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const content = messages[messageIndex]?.content ?? [];
    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
      const part = content[partIndex];
      if (part !== undefined && isToolCallPart(part) && part.id === callId) {
        site = { messageIndex, partIndex, call: part };
        break outer;
      }
    }
  }
  if (site === null) return { messages, outcome: { kind: 'no-longer-visible' } };
  if (sha256Sync(argumentsBytes(site.call)) !== unit.sha256) {
    return { messages, outcome: { kind: 'unit-changed' } };
  }
  // The receipt marker (ADR-0088 decision 3): one key, the receipt line as the
  // value — the line ends on `· necromancy <recall id>`, so one object holds
  // both. The two kinds carry no path; the tool name fills the slot.
  const line = receiptLine({
    path: site.call.name, ranges: [], label, recallId: unit.recallId,
  });
  const marker: Record<string, unknown> = { [OPENCODE_ARGUMENTS_RECEIPT_FIELD]: line };
  return {
    messages: withPartReplaced(messages, site.messageIndex, site.partIndex,
      { ...site.call, input: marker }),
    outcome: { kind: 'applied' },
  };
}

/**
 * Removes one reasoning unit: the reasoning parts at the address's ordinals are
 * dropped from their message. The message is resolved from the unit's node id —
 * the snapshot minted it from the same message key the address's parent names
 * (ISSUE-716), so the id is the message half of the address and the match never
 * reads content.
 */
function applyReasoningRemoval(
  messages: readonly OpencodeMessage[], unit: ReasoningUnit, sessionId: string,
): { messages: readonly OpencodeMessage[]; outcome: WindowUnitRemovalOutcome } {
  let messageIndex = -1;
  let message: OpencodeMessage | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const candidate = messages[index];
    if (candidate === undefined || candidate.role !== 'assistant') continue;
    if (opencodeReasoningNodeId(sessionId, opencodeMessageKey(candidate, index)) === unit.nodeId) {
      messageIndex = index;
      message = candidate;
      break;
    }
  }
  if (message === undefined) return { messages, outcome: { kind: 'no-longer-visible' } };
  const content = message.content;
  const ordinals = unit.address.blockOrdinals;
  // Every ordinal must still name a reasoning part with text, and their join
  // must hash to the banked bytes, before a part is dropped. A rebuilt message
  // without the parts is the address gone; edited parts are changed bytes.
  const texts: string[] = [];
  for (const ordinal of ordinals) {
    const part = content[ordinal];
    if (part === undefined || part.type !== 'reasoning' || typeof part['text'] !== 'string') {
      return { messages, outcome: { kind: 'no-longer-visible' } };
    }
    texts.push(part['text']);
  }
  if (sha256Sync(toBytes(texts.join('\n'))) !== unit.sha256) {
    return { messages, outcome: { kind: 'unit-changed' } };
  }
  const dropped = new Set(ordinals);
  return {
    messages: messages.map((entry, index) => index !== messageIndex ? entry : {
      ...message,
      content: content.filter((_, at) => !dropped.has(at)),
    }),
    outcome: { kind: 'applied' },
  };
}

/**
 * Applies each asked removal at its address and names how each fared. The
 * removals fold in order on the array the previous one returned, so several
 * units on one message compose (an arguments removal replaces a part in place
 * and shifts no ordinal; a second reasoning unit against an already-edited
 * message fails its hash check by name rather than dropping wrong parts).
 */
export function applyWindowUnitRemovals(
  messages: readonly OpencodeMessage[],
  removals: readonly WindowUnitRemoval[],
  options: WindowUnitRemovalOptions,
): WindowUnitRemovalResult {
  let current = messages;
  const outcomes = new Map<UnitId, WindowUnitRemovalOutcome>();
  for (const removal of removals) {
    const unit = removal.unit;
    let applied: { messages: readonly OpencodeMessage[]; outcome: WindowUnitRemovalOutcome };
    if (options.reasoningRouteRefused === true && unit.kind === 'assistant-reasoning') {
      applied = { messages: current, outcome: { kind: 'reasoning-route-required' } };
    } else if (isArgumentsUnit(unit)) {
      applied = applyArgumentsRemoval(current, unit, removal.label);
    } else if (isReasoningUnit(unit)) {
      applied = applyReasoningRemoval(current, unit, options.sessionId);
    } else {
      // A unit whose kind and address disagree was never minted; refuse it by
      // the changed name rather than guessing an address.
      applied = { messages: current, outcome: { kind: 'unit-changed' } };
    }
    current = applied.messages;
    outcomes.set(unit.unitId, applied.outcome);
  }
  return { messages: current, outcomes };
}
