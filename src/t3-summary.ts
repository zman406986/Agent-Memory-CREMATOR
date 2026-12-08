/**
 * Tier-3 (T3) checkpoint summary fork builder and stream runner.
 *
 * Builds a raw-message fork request directly from `session.deriveEventMessage`
 * (preserving `developer` messages and ids for KV cache reuse) and streams the
 * summary fail-closed: any stream error, abort, truncation, or empty reply
 * returns `{ ok: false }` so early history is never deleted for nothing.
 */
import type { ApiUsage } from '@cremator/core';
import { summaryInstruction, wrapSummary } from '@cremator/core';
import type { DshLlmChunk, DshLlmService, DshLlmStreamOptions } from './plugin.js';
import {
  DEFAULT_ASK_TIMEOUT_MS, MAX_ASK_DEADLINE_MS, isRecord, messageOf, readFinishFailure,
} from './llm-ask.js';
import { readAssistantUsage } from './usage.js';
import { prefixToolHistory } from './prefix-tool-history.js';
import type { PrefixToolHistorySession, ToolDefinitionLike, ToolHistoryShape } from './prefix-tool-history.js';

const CREMATOR_ASK_MARK = Symbol.for('racoons.ask');

export interface T3RequestHeader {
  readonly config?: Readonly<Record<string, unknown>>;
  readonly tools?: readonly ToolDefinitionLike[];
}

export interface T3SummarySession extends PrefixToolHistorySession {
  readonly id?: string;
  requestHeader?(): T3RequestHeader | undefined;
}

export interface T3ForkRequest extends Record<string, unknown> {
  readonly messages: readonly Record<string, unknown>[];
  readonly tools?: readonly ToolDefinitionLike[];
  readonly toolHistory?: ToolHistoryShape;
  readonly sessionId?: string;
  readonly purpose: 'compaction';
  readonly signal?: AbortSignal;
}

export type T3SummaryFailureReason =
  | 'stream-error'
  | 'stream-truncated'
  | 'timeout'
  | 'invalid-timeout'
  | 'aborted'
  | 'empty-summary';

export type T3SummaryResult =
  | { readonly ok: true; readonly text: string; readonly usage?: ApiUsage }
  | { readonly ok: false; readonly reason: T3SummaryFailureReason; readonly message: string;
    /** The provider's own failure code from the finish chunk, when it named one (ISSUE-891). */
    readonly code?: string;
    readonly usage?: ApiUsage };

function finishKind(reason: unknown): string {
  if (typeof reason === 'string') return reason;
  if (isRecord(reason) && typeof reason['kind'] === 'string') return reason['kind'];
  return 'unknown';
}

function usageOfChunk(chunk: Record<string, unknown>): ApiUsage | undefined {
  const read = readAssistantUsage({
    type: 'assistant/message',
    seq: 0,
    data: { usage: chunk['usage'] },
  });
  return read !== null && read.kind === 'usage' ? read.usage : undefined;
}

/**
 * Build a T3 summary fork request over `prefixSeqs`.
 * Returns `null` when the session has no request header; otherwise the request
 * carries the canonical header tools and, when the session has a `toolHistory()`
 * seam, the history projected onto the prefix (omitted when the session has
 * none, exactly like a main request).
 */
export function buildT3ForkRequest(
  session: T3SummarySession,
  prefixSeqs: readonly number[],
  part: number,
  signal?: AbortSignal,
): T3ForkRequest | null {
  const header = session.requestHeader?.();
  if (!header) return null;

  const prefixMessages: Record<string, unknown>[] = [];
  for (const seq of prefixSeqs) {
    const message = session.deriveEventMessage?.(session.eventAt?.(seq));
    if (isRecord(message)) prefixMessages.push(message);
  }

  const tools = Array.isArray(header.tools) ? header.tools : undefined;
  const toolHistory = prefixToolHistory(session, prefixSeqs);

  const promptMsg: Record<string, unknown> = {
    role: 'user',
    content: [{ type: 'text', text: summaryInstruction(part) }],
  };

  const options: T3ForkRequest = {
    ...(header.config ?? {}),
    messages: [...prefixMessages, promptMsg],
    ...(tools !== undefined ? { tools } : {}),
    ...(toolHistory !== undefined ? { toolHistory } : {}),
    ...(session.id !== undefined ? { sessionId: session.id } : {}),
    purpose: 'compaction',
    ...(signal !== undefined ? { signal } : {}),
  };

  (options as unknown as Record<symbol, unknown>)[CREMATOR_ASK_MARK] = true;
  return options;
}

/**
 * One iterator step, abandoned when the composed signal aborts (ISSUE-895).
 * This is the asks' own race (`nextWithin`, `./llm-ask.ts`) applied to the T3
 * stream: `for await` waits for a chunk the host may never send, so a stream
 * that hangs would hold the hijack open past its deadline. The signal is
 * absent only when the caller passed no signal and the deadline is off.
 */
function nextSummaryChunk(iterator: AsyncIterator<DshLlmChunk>,
  signal: AbortSignal | undefined): Promise<IteratorResult<DshLlmChunk>> {
  if (signal === undefined) return iterator.next();
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => { reject(new Error('aborted')); };
    signal.addEventListener('abort', onAbort, { once: true });
    iterator.next().then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/**
 * Stream a T3 summary request and wrap non-empty output in `<cremator-summary part="k">`.
 * Fails closed on empty replies, truncation, timeout, abort, or stream errors.
 * The deadline is the asks' own (ISSUE-895): `timeoutMs` defaults to
 * `DEFAULT_ASK_TIMEOUT_MS`, `0` disables the timer, and the stream's chunks are
 * read against the composed deadline and caller signal. An already-aborted
 * caller sends nothing, exactly as the asks do.
 */
export async function runT3Summary(
  llm: DshLlmService,
  request: T3ForkRequest,
  part: number,
  timeoutMs?: number,
): Promise<T3SummaryResult> {
  // An aborted caller sends nothing: the host stream is never opened.
  if (request.signal?.aborted === true) {
    return { ok: false, reason: 'aborted', message: 'the T3 summary stream was aborted' };
  }
  const asked = timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  // The asks' own validation (ISSUE-344, ISSUE-425): a negative, non-finite or
  // out-of-timer-range deadline is a misconfiguration, refused by name instead
  // of silently disabling the timer or clamping it to 1 ms. `0` stays the
  // documented deadline-off switch.
  if (timeoutMs !== undefined && (!Number.isFinite(asked) || asked < 0 || asked > MAX_ASK_DEADLINE_MS)) {
    return { ok: false, reason: 'invalid-timeout',
      message: 'timeoutMs must be a positive finite number no larger than '
        + `${String(MAX_ASK_DEADLINE_MS)}, or 0 to disable the deadline; got ${String(timeoutMs)}` };
  }
  // The stdlib owns the deadline and the race, as it does for the asks:
  // `AbortSignal.timeout` fires once, and `AbortSignal.any` keeps the FIRST
  // source's reason by identity, so a fired deadline and a caller's abort stay
  // distinguishable.
  const deadline = Number.isFinite(asked) && asked > 0
    ? AbortSignal.timeout(Math.floor(asked)) : null;
  const outer = request.signal;
  const sources = [...(deadline === null ? [] : [deadline]), ...(outer === undefined ? [] : [outer])];
  const signal = sources.length === 0 ? undefined : AbortSignal.any(sources);
  const timedOut = (): boolean =>
    deadline !== null && signal !== undefined && signal.aborted && signal.reason === deadline.reason;

  let text = '';
  let finish: string | null = null;
  // The full reason, so a provider's `failure.message`/`failure.code` survives
  // into the refusal (ISSUE-891).
  let finishReason: unknown;
  let usage: ApiUsage | undefined;

  try {
    const streamRequest = (signal === undefined || signal === outer ? request
      : { ...request, signal }) as unknown as DshLlmStreamOptions;
    const iterator = llm.stream(streamRequest)[Symbol.asyncIterator]();
    for (;;) {
      const step = await nextSummaryChunk(iterator, signal);
      if (step.done === true) break;
      const chunk = step.value;
      if (isRecord(chunk) && chunk['type'] === 'text-delta' && typeof chunk['text'] === 'string') {
        text += chunk['text'];
        continue;
      }
      if (isRecord(chunk) && chunk['type'] === 'usage') {
        usage = usageOfChunk(chunk) ?? usage;
        continue;
      }
      if (isRecord(chunk) && chunk['type'] === 'finish') {
        finishReason = chunk['reason'];
        finish = finishKind(chunk['reason']);
        break;
      }
    }
  } catch (error) {
    const paid = usage === undefined ? {} : { usage };
    if (timedOut()) {
      return { ok: false, reason: 'timeout',
        message: `the T3 summary stream produced no answer within ${String(asked)} ms`, ...paid };
    }
    if (signal?.aborted === true) {
      return { ok: false, reason: 'aborted', message: 'the T3 summary stream was aborted', ...paid };
    }
    return { ok: false, reason: 'stream-error', message: messageOf(error), ...paid };
  }

  const paid = usage === undefined ? {} : { usage };
  const failure = readFinishFailure(finishReason);
  const codeField = failure.code === undefined ? {} : { code: failure.code };
  // ISSUE-1031: a stream can answer the deadline with its own `aborted` finish
  // instead of throwing, and the fired deadline is the reason the pass failed.
  if (timedOut()) {
    return { ok: false, reason: 'timeout',
      message: `the T3 summary stream produced no answer within ${String(asked)} ms`, ...paid };
  }
  if (finish === 'aborted') {
    return { ok: false, reason: 'aborted',
      message: failure.message ?? 'the T3 summary stream finished with aborted', ...codeField, ...paid };
  }
  if (finish === 'error') {
    return { ok: false, reason: 'stream-error',
      message: failure.message ?? 'the T3 summary stream finished with error', ...codeField, ...paid };
  }
  if (finish === 'max-tokens') {
    return { ok: false, reason: 'stream-truncated', message: 'the T3 summary hit max-tokens', ...paid };
  }

  const wrapped = wrapSummary(part, text);
  if (wrapped === '') {
    return { ok: false, reason: 'empty-summary', message: 'the T3 summary stream had no text', ...paid };
  }

  return { ok: true, text: wrapped, ...paid };
}
