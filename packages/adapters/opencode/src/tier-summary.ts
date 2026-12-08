/**
 * T3 checkpoint summaries over `session.generate` (ADR-0095; design §1, §4.6,
 * §5): the prefix builder, the `generate`-hook handshake, the reply normalizer
 * and the async runner.
 *
 * 2.4.0's `session.generate` appends its prompt to the request it sends but
 * mutates no session history, and its `generate` hook receives the whole
 * outgoing array. So the ladder ships its own prefix as the request: the last
 * shipped main request's array, sliced strictly before the message the summary
 * keeps, with the host's own appended prompt message as the final user turn.
 * The runner sets `t3InFlight`, the `generate` hook replaces the array in place
 * and — only there — sets `prefixConfirmed`, and the runner refuses the reply
 * unless that happened. A reply whose request never carried the prefix would
 * summarize text the model may not have seen.
 *
 * 2.4.0 returns no `finishReason`, so truncation is detected by an opening
 * `<cremator-summary` tag with no closing tag and fails closed. The wrapped
 * text is `@cremator/core`'s `wrapSummary`, the same wrapper T3 replay reads.
 *
 * Pure except for the one `callGenerate` seam the caller owns; the timeout is
 * the caller's existing ask deadline (`askTimeoutMs`), never a new constant.
 */
import { summaryInstruction, wrapSummary } from '@cremator/core';
import type { OpencodeGenerateOutput, OpencodeMessage } from './host.js';
import { stableMessageId } from './tier-state.js';

/**
 * The live T3 request. `prefixConfirmed` is set only by the `generate` hook,
 * after it replaced the outgoing array with `prefixMessages` plus the host's
 * prompt; the runner refuses the reply when it never became true.
 */
export interface OpencodeT3InFlight {
  readonly prompt: string;
  readonly prefixMessages: readonly OpencodeMessage[];
  prefixConfirmed: boolean;
  readonly startedHostCompactionGeneration: number;
}

export type T3PrefixBuildResult =
  | { readonly ok: true; readonly prefixMessages: readonly OpencodeMessage[] }
  | { readonly ok: false; readonly reason: 'no-last-array' | 'anchor-not-in-last' };

export type T3SummaryReplyResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: 'empty-summary' | 'truncated-summary' };

export type OpencodeT3SummarySkipReason =
  | 'prefix-unconfirmed'
  | 'compaction-stale'
  | 'empty-summary'
  | 'truncated-summary'
  | 'generate-error';

export type OpencodeT3SummaryRunResult =
  | {
    readonly ok: true;
    readonly text: string;
    /** The host's usage body (`tokens`, else the open `usage`), telemetry only. */
    readonly usage: unknown;
    readonly cost: unknown;
  }
  | {
    readonly ok: false;
    readonly reason: OpencodeT3SummarySkipReason;
    readonly usage: unknown;
    readonly cost: unknown;
    readonly message?: string;
  };

export interface RunOpencodeT3SummaryInput {
  /** The session the prompt belongs to; the caller's `callGenerate` binds it. */
  readonly sessionId: string;
  readonly part: number;
  readonly prefixMessages: readonly OpencodeMessage[];
  readonly startedHostCompactionGeneration: number;
  readonly currentHostCompactionGeneration: () => number;
  readonly setInFlight: (state: OpencodeT3InFlight | null) => void;
  /**
   * `session.generate` wrapped by the caller's existing ask deadline
   * (`askWithinDeadline`, `askTimeoutMs`). Never a new timeout constant.
   */
  readonly callGenerate: (prompt: string) => Promise<OpencodeGenerateOutput>;
}

const SUMMARY_OPEN_TAG = '<cremator-summary';
const SUMMARY_CLOSE_TAG = '</cremator-summary>';

function messageTextOf(message: OpencodeMessage): string {
  const content = Array.isArray(message.content) ? message.content : [];
  let out = '';
  for (const part of content) {
    const text = part['text'];
    if (part.type === 'text' && typeof text === 'string') out += text;
  }
  return out;
}

/**
 * The `generate` hook's whole job for T3 (design §5). Called BEFORE the
 * adapter's ordinary settle skip: when a T3 request is in flight and the host
 * appended exactly the sentinel prompt as the last message, the outgoing array
 * becomes `prefixMessages` plus that one host prompt message — the prompt is
 * kept once, never appended twice — and the in-flight state records the
 * positive acknowledgment. Returns false and leaves the array untouched when
 * the request is not ours (wrong prompt, no in-flight state, empty array); the
 * runner then fails closed as `prefix-unconfirmed`.
 */
export function matchAndApplyT3GenerateHook(
  inFlight: OpencodeT3InFlight | null,
  messages: OpencodeMessage[],
): boolean {
  if (inFlight === null || messages.length === 0) return false;
  const lastMessage = messages[messages.length - 1];
  if (lastMessage === undefined) return false;
  // The host appends its prompt as a user turn; a tool or assistant message
  // carrying the same text is not our request.
  if (lastMessage.role !== 'user') return false;
  if (messageTextOf(lastMessage) !== inFlight.prompt) return false;
  messages.splice(0, messages.length, ...inFlight.prefixMessages, lastMessage);
  inFlight.prefixConfirmed = true;
  return true;
}

/**
 * The T3 prefix: everything in the last shipped main request array strictly
 * before the message whose id is `cutEndMessageId` (the first message the
 * summary keeps). `lastMessages` is `entry.lastMessages`, which already carries
 * settled T1 removals and prior summaries, so the prefix is exactly what the
 * model last saw up to that point. Null (a restart before the first `context`
 * firing) refuses `no-last-array`; an anchor absent from it, or standing at
 * index 0 (nothing to summarize), refuses `anchor-not-in-last`.
 *
 * The boundary is matched through `stableMessageId`, so a `role: 'tool'`
 * message with `id: null` (real 2.4.0) matches by its result call ids too.
 */
export function buildT3PrefixFromLastMessages(
  lastMessages: readonly OpencodeMessage[] | null,
  cutEndMessageId: string,
): T3PrefixBuildResult {
  if (lastMessages === null) return { ok: false, reason: 'no-last-array' };
  for (let index = 1; index < lastMessages.length; index += 1) {
    const message = lastMessages[index];
    if (message !== undefined && stableMessageId(message) === cutEndMessageId) {
      return { ok: true, prefixMessages: lastMessages.slice(0, index) };
    }
  }
  return { ok: false, reason: 'anchor-not-in-last' };
}

/**
 * Trim and validate one `session.generate` reply. Empty text refuses
 * `empty-summary`. Since 2.4.0 states no `finishReason`, an opening
 * `<cremator-summary` tag with no closing `</cremator-summary>` is the one
 * observable truncation shape: it refuses `truncated-summary` rather than
 * wrapping a half-written checkpoint. Otherwise core's `wrapSummary` supplies
 * the canonical wrapper (and leaves an already-wrapped reply alone).
 */
export function normalizeT3SummaryReply(
  part: number,
  rawText: string,
): T3SummaryReplyResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty-summary' };
  if (trimmed.includes(SUMMARY_OPEN_TAG) && !trimmed.includes(SUMMARY_CLOSE_TAG)) {
    return { ok: false, reason: 'truncated-summary' };
  }
  const text = wrapSummary(part, trimmed);
  if (text.length === 0) return { ok: false, reason: 'empty-summary' };
  return { ok: true, text };
}

/** An error's printable message, never a stringified object. */
function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A plain object, never null, an array or a primitive. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Run one T3 request end to end (design §4.6, §5). The in-flight state is
 * published before the host call and cleared in `finally`, on every path.
 *
 * Acceptance is three gates, in order: the prefix was confirmed by the
 * `generate` hook (otherwise the reply summarizes a request we did not ship —
 * `prefix-unconfirmed`), the host compaction generation did not move (a native
 * compaction rewrote the surface — `compaction-stale`), and the reply normalizes
 * (`empty-summary`, `truncated-summary`). A throw or timeout is
 * `generate-error` with no usage. Nothing is ever spliced here; the ladder
 * re-checks shrink and anchors.
 */
export async function runOpencodeT3Summary(
  input: RunOpencodeT3SummaryInput,
): Promise<OpencodeT3SummaryRunResult> {
  // The prompt is core's own instruction line; the `generate` hook and the
  // runner match it by exact text, so both read it from here.
  const prompt = summaryInstruction(input.part);
  const inFlight: OpencodeT3InFlight = {
    prompt,
    prefixMessages: input.prefixMessages,
    prefixConfirmed: false,
    startedHostCompactionGeneration: input.startedHostCompactionGeneration,
  };
  input.setInFlight(inFlight);
  try {
    let reply: OpencodeGenerateOutput;
    try {
      reply = await input.callGenerate(prompt);
    } catch (error) {
      return {
        ok: false,
        reason: 'generate-error',
        message: errorMessageOf(error),
        usage: undefined,
        cost: undefined,
      };
    }
    /**
     * ISSUE-918: the host's reply is an untrusted value. A missing or
     * non-object reply, or one whose `text` is not a string, maps to the named
     * `empty-summary` skip; reading a field off it must not throw out of the
     * ladder.
     */
    const replyRecord = isRecord(reply) ? reply : null;
    const usage = replyRecord === null ? undefined
      : (replyRecord['tokens'] ?? replyRecord['usage']);
    const cost = replyRecord === null ? undefined : replyRecord['cost'];
    if (!inFlight.prefixConfirmed) {
      return { ok: false, reason: 'prefix-unconfirmed', usage, cost };
    }
    if (input.currentHostCompactionGeneration() !== input.startedHostCompactionGeneration) {
      return { ok: false, reason: 'compaction-stale', usage, cost };
    }
    const replyText = replyRecord === null ? undefined : replyRecord['text'];
    const normalized = normalizeT3SummaryReply(input.part,
      typeof replyText === 'string' ? replyText : '');
    if (!normalized.ok) return { ok: false, reason: normalized.reason, usage, cost };
    return { ok: true, text: normalized.text, usage, cost };
  } finally {
    input.setInFlight(null);
  }
}