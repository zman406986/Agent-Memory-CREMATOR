/**
 * One wire answer from the host's model seam (ISSUE-022 chunk 5; ADR-0028).
 *
 * Every ask shape this seam serves ends the same way: one stream read against
 * one deadline and a joined `text-delta` answer. The shapes build their messages
 * differently; the stream loop is one function here, because a second copy of it
 * would be the thing that drifts.
 *
 * The request an ask sends is a fork of main's conversation (ADR-0010): when the
 * fork's seed is a request this process captured, the ask sends main's own
 * message records with its own turn appended, so the provider serves the prefix
 * it already cached (`sendMessages`, `./fork-prefix.ts`). A fork that can claim
 * no such seed is re-rendered from its `{role, text}` turns.
 *
 * Fail-open is structural. Every failure that is not a joined text answer — no
 * route, a thrown stream, an aborted or errored finish, a truncated `max-tokens`
 * reply, empty text — is a typed record, never an exception into the host's
 * step. The caller decides what a refusal means; here it only names itself.
 */
import {
  ForkError, forkErrorMessage, hashSystem, hashTools,
} from '@cremator/core';
import type { ApiUsage, Sha256 } from '@cremator/core';
import type { DshLlmChunk, DshLlmService, DshLlmStreamOptions } from './plugin.js';
import type { ForkPrefix } from './fork-prefix.js';
import { forkPrefixFor } from './fork-prefix.js';
import { readAssistantUsage } from './usage.js';

/**
 * The one default deadline every ask uses (300 s). The owner ruled the answer
 * limit on 2026-12-07: "120-second answer limit in the product -> 300 seconds";
 * the 120 s this replaces was ISSUE-126.
 */
export const DEFAULT_ASK_TIMEOUT_MS = 300_000;

/**
 * The largest delay the platform timers accept (`2^31-1` ms, about 24.9 days).
 * `AbortSignal.timeout` (and `setTimeout`) clamp a larger delay to 1 ms, which
 * would turn a long deadline into an immediate abort (ISSUE-425). This is the
 * platform's range, not a cap this package invents (standing rule 7 /
 * ADR-0060); a value beyond it is refused by name at mount and here.
 */
export const MAX_ASK_DEADLINE_MS = 2_147_483_647;

/**
 * The process-local mark every ask from this package carries. The mount's
 * `llm/stream` observer uses it to tell a racoons ask (the prune table) from
 * main's requests: an ask must never become the next fork seed. A symbol, so
 * nothing reaches a provider body.
 */
const CREMATOR_ASK_MARK = Symbol.for('racoons.ask');

/** True for a request this package sent as its own ask. */
export function isRacoonsAskRequest(options: unknown): boolean {
  return options !== null && typeof options === 'object'
    && (options as Record<symbol, unknown>)[CREMATOR_ASK_MARK] === true;
}

/** Why a stream ask produced no text. */
export type StreamFailureReason =
  | 'not-configured' | 'invalid-timeout' | 'stream-error' | 'stream-truncated'
  | 'timeout' | 'aborted' | 'no-text';

export interface AskFailure<Reason extends string> {
  readonly status: 'refused';
  readonly reason: Reason;
  /**
   * The wire parser's stable code on a `wire-refusal`; the provider's own
   * failure code when a stream finish chunk names one (`finish` reason
   * `{kind:'error'|'aborted', failure:{code}}`, ISSUE-891); null otherwise.
   */
  readonly code: string | null;
  readonly message: string;
  /**
   * The cost the host reported before this refusal, when it reported one
   * (ISSUE-178). A stream that carried a `{type:'usage'}` chunk and then timed
   * out, errored, hit the token cap or produced no text was still PAID FOR, so
   * the reading travels with the refusal instead of dying at the seam. Absent
   * means the host made no claim — never a zero one.
   */
  readonly usage?: ApiUsage;
}

export type StreamRefusal = AskFailure<StreamFailureReason>;

/** The route and limits of one stream ask. */
export interface StreamAskOptions {
  readonly provider: string;
  readonly model: string;
  /**
   * The ask's deadline in milliseconds. Absent takes the shared default
   * (`DEFAULT_ASK_TIMEOUT_MS`). `0` is the documented deadline-off switch
   * (ISSUE-088): no deadline is built and only the caller's `signal` can end the
   * ask. A negative or non-finite value is a misconfiguration, not an off switch:
   * it is refused by name (`invalid-timeout`) so it can never silently hang a
   * step behind a long-lived outer signal (ISSUE-344). A value beyond the
   * platform timer range (`MAX_ASK_DEADLINE_MS`) is refused the same way, because
   * the platform would clamp it to a 1 ms abort (ISSUE-425).
   */
  readonly timeoutMs?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  /**
   * The host session this ask belongs to (ISSUE-891). A gateway that routes by
   * session refuses an ask without it (`400 MissingSessionID`, the
   * `x-opencode-session` header), so the mount forwards the id it already holds.
   * Sent verbatim, and only when it is a non-empty string: an absent or empty
   * id leaves the field off exactly as before.
   */
  readonly sessionId?: string;
}

/** One answered stream: the joined text and the host's finish kind. */
export interface StreamAnswer {
  readonly status: 'answered';
  /** The joined `text-delta` text, verbatim. */
  readonly text: string;
  /** The host's finish kind, or null when the stream ended without one. */
  readonly finish: string | null;
  /**
   * The ask's cost, when the host reported one (ISSUE-056 C6a — leader ruling
   * on the Phase R plan): the `{type:'usage'}` chunk the host emits before
   * `finish`, mapped to the core's `ApiUsage` by the one shipped arithmetic.
   * Absent means the host said nothing — never a zero claim. It is data on the
   * answer only; the engine's meter does not see an ask (the token watchdog
   * meters main traffic by design, so an ask's spend is reconciled post-run).
   */
  readonly usage?: ApiUsage;
}

export type StreamOutcome = StreamAnswer | StreamRefusal;

/** The fork's recorded hashes; when present they are re-asserted before send. */
export interface WireAskHashes {
  readonly systemHash: Sha256;
  readonly toolsHash: Sha256;
}

/** One wire-shaped ask: the fork's fields plus the hashes it recorded. */
export interface WireAskRequest {
  readonly system: string;
  readonly tools: readonly unknown[];
  readonly messages: readonly { readonly role: string; readonly text: string }[];
  /** Present for a fork ask: a drifted system or tool list throws, never sends. */
  readonly expected?: WireAskHashes;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function refuse<Reason extends string>(reason: Reason, message: string,
  code: string | null = null): AskFailure<Reason> {
  return { status: 'refused', reason, code, message };
}

/** The finish kind, from either host spelling (`"stop"` or `{kind: "stop"}`). */
function finishKind(reason: unknown): string {
  if (typeof reason === 'string') return reason;
  if (isRecord(reason) && typeof reason['kind'] === 'string') return reason['kind'];
  return 'unknown';
}

/** The provider's own statement of a failed finish, when it made one. */
export interface FinishFailure {
  readonly message?: string;
  readonly code?: string;
}

/**
 * Read the `failure` object a host puts on an `error`/`aborted` finish reason
 * (ISSUE-891): `{kind:'error', failure:{message, code}}`. The provider's own
 * sentence and code are the only diagnosis a refused ask carries, so they are
 * kept verbatim; an absent or non-string field is no claim and stays off.
 */
export function readFinishFailure(reason: unknown): FinishFailure {
  if (!isRecord(reason)) return {};
  const failure = reason['failure'];
  if (!isRecord(failure)) return {};
  const message = failure['message'];
  const code = failure['code'];
  return {
    ...(typeof message === 'string' && message.length > 0 ? { message } : {}),
    ...(typeof code === 'string' && code.length > 0 ? { code } : {}),
  };
}

/**
 * ISSUE-1329: attempt the upstream iterator's close, so a stream suspended at
 * a `yield` can run its own `finally` instead of being left open. One `return`
 * is one attempt, not a promise that the generator's `finally` ran: a
 * generator parked in a pending `next()` queues the close, and its cleanup
 * cannot run until that step settles (the cancellation cases pin this).
 * Never awaited: an iterator parked on a promise it never settles cannot hold
 * the ask past its deadline, and a `return` that throws or rejects is the
 * stream's failure, not the ask's answer.
 */
export function closeIterator(iterator: AsyncIterator<DshLlmChunk>): void {
  try {
    void Promise.resolve(iterator.return?.()).catch(() => {});
  } catch {
    // A synchronous throw from `return` leaves the outcome already decided.
  }
}

/**
 * The ask's cost, read off one `{type:'usage'}` chunk by the ONE arithmetic the
 * package already ships for host usage (`readAssistantUsage`, `./usage.ts`).
 *
 * That reader takes the `assistant/message` event shape, and the stream chunk is
 * the same row one level in: `{type:'usage', usage: TokenUsage}`. This function
 * is the projection — the row is re-wrapped in the event shape the reader
 * declares and nothing else is supplied (`seq` is required by the type and read
 * by nothing). The alternative, reading the counters here, would be a second
 * copy of the disjoint-bucket rule, which is exactly what must not drift.
 *
 * `undefined` means the host made no claim: an absent, null or unusable row.
 */
function usageOfChunk(chunk: Record<string, unknown>): ApiUsage | undefined {
  const read = readAssistantUsage({ type: 'assistant/message', seq: 0,
    data: { usage: chunk['usage'] } });
  return read !== null && read.kind === 'usage' ? read.usage : undefined;
}

/** One iterator step, abandoned when the composed deadline signal aborts. */
function nextWithin(iterator: AsyncIterator<DshLlmChunk>,
  signal: AbortSignal): Promise<IteratorResult<DshLlmChunk>> {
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
 * The fork's own turn, projected into the host's request shape: each
 * `{role, text}` becomes a text content block. Nothing is joined, reordered or
 * truncated, and `system` is sent only when it is non-empty.
 *
 * A `tool` turn goes out as `user`: a text-projected turn carries no
 * `tool_use` block, and a provider rejects a `tool_result` whose id names no
 * call.
 *
 * An `assistant` turn carries a `source`. The host requires one on every
 * assistant message: its replay filter reads `message.source.replayState` and
 * throws on an assistant message with no source: every assistant-bearing
 * shape tried without one failed with `Cannot read properties of undefined
 * (reading
 * 'replayState')`). A fork turn keeps only `{role, text}`, so this projection
 * supplies the source the host writes for a routed answer: this ask's own
 * provider and model, and no `replayState`, which is the field that would make
 * the host try to replay a response this ask never received.
 */
function projectTurn(message: { readonly role: string; readonly text: string },
  options: StreamAskOptions): Readonly<Record<string, unknown>> {
  const role = message.role === 'tool' ? 'user' : message.role;
  return {
    role,
    ...(role === 'assistant'
      ? { source: { kind: 'model', provider: options.provider.trim(),
        model: options.model.trim() } }
      : {}),
    content: [{ type: 'text', text: message.text }],
  };
}

/**
 * The messages one ask sends (ADR-0010, ISSUE-026).
 *
 * The fork's seed is main's last captured request. When this process saw that
 * request dispatched and the fork's seed still projects to it, the ask sends
 * main's OWN message objects — same records, same content blocks, `reasoning`
 * and `tool-call` included — and appends only the turns the fork grew since
 * (`forkPrefixFor`, `./fork-prefix.ts`). That is the fork ADR-0010 rules: the
 * provider sees its own cached prefix again and bills the appended ask fresh.
 *
 * With no claimable prefix — a fork seeded from the surface projection, a
 * capture a newer request replaced, a host this process never observed an ask
 * from — every turn is re-rendered by `projectTurn`, which is what this seam
 * sent before the fork existed. That path is a re-render and is not byte-equal
 * to anything the harness sent; it is kept only because a lost ask is worse
 * than a cold prefix.
 */
function sendMessages(prefix: ForkPrefix | null,
  messages: readonly { readonly role: string; readonly text: string }[],
  options: StreamAskOptions): readonly Readonly<Record<string, unknown>>[] {
  if (prefix === null) return messages.map(message => projectTurn(message, options));
  return [...prefix.messages,
    ...messages.slice(prefix.projectedCount).map(message => projectTurn(message, options))];
}

/**
 * One wire-shaped ask (ISSUE-026 chunk 3, ADR-0010): the full request a fork
 * carries — `system`, `tools` and every message — sent as it stands.
 *
 * The messages are main's own when the fork can prove its seed is a request
 * this process captured (`sendMessages`); otherwise each `{role, text}` turn is
 * re-rendered as one text content block. The one mapping this seam has, and
 * why a projected `tool` turn rides as `user` and a projected `assistant` turn
 * carries a `source`, are stated on `projectTurn`.
 *
 * That is the honest limit of this seam: the host hands the adapter the request
 * OBJECT, and the adapter maps it to the provider's HTTP body; no code here sees
 * those HTTP bytes. What the code guarantees is narrower and exact — the same
 * message records, in the same order, with the same system bytes and the same
 * tool list, go back out through the same provider route, so the adapter's
 * serialisation of the prefix is identical to the one it produced for main.
 *
 * A reply is text or nothing: a tool call, an empty stream, a cap and a dead
 * socket are all typed refusals.
 *
 * The last act before the host seam is touched is the fork's own invariant:
 * when `expected` carries the fork's recorded hashes, the system bytes and the
 * tool list are hashed again and a mismatch throws the fork's typed
 * `ForkError` (`system-hash-drift` / `tools-hash-drift`) instead of sending a
 * drifted prefix (CRITIC-026 P3#7).
 */
export async function askWire(llm: DshLlmService,
  request: WireAskRequest,
  options: StreamAskOptions): Promise<StreamOutcome> {
  assertWireAskIntact(request);
  const prefix = forkPrefixFor(options.sessionId, request);
  return askRequest(llm, {
    ...(request.system === '' ? {} : { system: request.system }),
    ...(request.tools.length === 0 ? {} : { tools: request.tools }),
    // Main's own tool history rides with main's own messages: it decides what
    // the host does with the `developer` turns of the list, so leaving it off
    // would project them out of the ask and break the prefix there.
    ...(prefix === null || prefix.toolHistory === undefined
      ? {} : { toolHistory: prefix.toolHistory }),
    // ISSUE-1281: main's reasoning level is request state, not a message byte.
    // Leaving it off sends the adapter's default level for the same prefix, so
    // the ask's call is not main's call; it rides only a claimed prefix.
    ...(prefix === null || prefix.reasoningEffort === undefined
      ? {} : { reasoningEffort: prefix.reasoningEffort }),
    messages: sendMessages(prefix, request.messages, options),
  }, options);
}

/** Re-assert the fork's recorded system and tool hashes immediately before send. */
function assertWireAskIntact(request: WireAskRequest): void {
  const expected = request.expected;
  if (expected === undefined) return;
  if (hashSystem(request.system) !== expected.systemHash) {
    throw new ForkError('system-hash-drift', forkErrorMessage('system-hash-drift'));
  }
  if (hashTools(request.tools) !== expected.toolsHash) {
    throw new ForkError('tools-hash-drift', forkErrorMessage('tools-hash-drift'));
  }
}

/** The one stream loop both ask shapes share. Every ask is marked as racoons'. */
async function askRequest(llm: DshLlmService, fields: {
  readonly system?: string;
  readonly tools?: readonly unknown[];
  readonly messages: readonly Readonly<Record<string, unknown>>[];
  /**
   * Main's tool history, forwarded only by a claimed raw prefix. The host folds
   * it into the `developer` turns of the request (`dsh-llm` `content.ts`'s
   * `projectToolUpdates`); absent, the host drops those turns, so an ask that
   * carries main's messages must carry main's history with them.
   */
  readonly toolHistory?: unknown;
  /**
   * The reasoning level main's request was dispatched with (ISSUE-1281). The host
   * maps it to the route's own parameter, so an ask that states it is dispatched
   * under the same call parameters as the request it extends.
   */
  readonly reasoningEffort?: unknown;
}, options: StreamAskOptions): Promise<StreamOutcome> {
  const provider = options.provider.trim();
  const model = options.model.trim();
  if (provider === '' || model === '') {
    return refuse('not-configured', 'no provider/model for the ask');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
  // ISSUE-344: validate the load-bearing numeric config at the boundary. `??`
  // lets 0, negative and NaN through, and the guard below builds no deadline for
  // any of them — so a misconfigured negative/NaN would silently hang the ask
  // behind a long-lived outer signal. 0 stays the documented deadline-off switch
  // (ISSUE-088); negative and non-finite are refused by name, never silently off.
  // The refusal is a typed record, like every other failure here: nothing throws
  // into the host's step.
  if (options.timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    return refuse('invalid-timeout',
      'timeoutMs must be a positive finite number, or 0 to disable the deadline '
      + `(ISSUE-088); got ${String(options.timeoutMs)}`, 'invalid-timeout');
  }
  // ISSUE-425: the platform clamps a delay beyond `2^31-1` ms to 1 ms, so a huge
  // but valid config would abort almost immediately. Refuse it by name instead.
  if (options.timeoutMs !== undefined && timeoutMs > MAX_ASK_DEADLINE_MS) {
    return refuse('invalid-timeout',
      'timeoutMs must not exceed the platform timer range '
      + `(${String(MAX_ASK_DEADLINE_MS)} ms); got ${String(options.timeoutMs)}`,
      'invalid-timeout');
  }
  // The stdlib owns the deadline and the race: `AbortSignal.timeout` fires once and
  // does not hold the event loop; `AbortSignal.any` keeps the FIRST source's reason
  // by identity, so a fired deadline and a caller's abort stay distinguishable —
  // even when the caller's own reason is itself named `TimeoutError`.
  const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? AbortSignal.timeout(Math.floor(timeoutMs)) : null;
  const outer = options.signal;
  const signal = AbortSignal.any([
    ...(deadline === null ? [] : [deadline]),
    ...(outer === undefined ? [] : [outer]),
  ]);
  const timedOut = (): boolean =>
    deadline !== null && signal.aborted && signal.reason === deadline.reason;
  let text = '';
  let finish: string | null = null;
  // The full finish reason, so a provider's `failure.message`/`failure.code`
  // survives into the refusal instead of dying at the seam (ISSUE-891).
  let finishReason: unknown;
  // The host's own accounting for this call, when it reports one. The chunk is
  // `{type:'usage', usage: TokenUsage}` and arrives before `finish`; it used to
  // be discarded here (ISSUE-056 C6a), which left every ask's cost estimated.
  let usage: ApiUsage | undefined;
  // ISSUE-1329: the upstream iterator is closed on every exit path — a finish,
  // an error, an abort — not only when the stream drains on its own.
  let iterator: AsyncIterator<DshLlmChunk> | null = null;
  try {
    const request: DshLlmStreamOptions = {
      provider, model,
      ...fields.system === undefined ? {} : { system: fields.system },
      ...fields.tools === undefined ? {} : { tools: fields.tools },
      ...fields.toolHistory === undefined ? {} : { toolHistory: fields.toolHistory },
      ...fields.reasoningEffort === undefined
        ? {} : { reasoningEffort: fields.reasoningEffort },
      messages: fields.messages,
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      // ISSUE-891: the host session identity, verbatim. A gateway routes by
      // session and refuses an ask without it; an absent or empty id is no
      // claim, so the field stays off rather than sending `''`.
      ...(typeof options.sessionId === 'string' && options.sessionId.length > 0
        ? { sessionId: options.sessionId }
        : {}),
      signal,
    };
    (request as unknown as Record<symbol, unknown>)[CREMATOR_ASK_MARK] = true;
    iterator = llm.stream(request)[Symbol.asyncIterator]();
    for (;;) {
      const step = await nextWithin(iterator, signal);
      if (step.done === true) break;
      const chunk = step.value;
      if (isRecord(chunk) && chunk['type'] === 'text-delta'
        && typeof chunk['text'] === 'string') {
        text += chunk['text'];
        continue;
      }
      if (isRecord(chunk) && chunk['type'] === 'usage') {
        // The one shipped arithmetic (`./usage.ts`) maps the host's disjoint
        // buckets to the core's `ApiUsage`. A row it cannot use is no claim,
        // never a zero one: the field stays absent and the ask is still answered.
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
    // ISSUE-178: a refusal that had already been billed keeps its reading. The
    // host emits `{type:'usage'}` before the failure, so a timeout, an abort or
    // a dead socket is paid spend, not free; dropping it here was the same
    // defect as dropping the answered ask's cost.
    const paid = usage === undefined ? {} : { usage };
    if (timedOut()) {
      return { ...refuse('timeout',
        `the ask stream produced no answer within ${String(timeoutMs)} ms`), ...paid };
    }
    if (signal.aborted) return { ...refuse('aborted', 'the ask stream was aborted'), ...paid };
    return { ...refuse('stream-error', messageOf(error)), ...paid };
  }
  finally {
    if (iterator !== null) closeIterator(iterator);
  }
  const paid = usage === undefined ? {} : { usage };
  // ISSUE-1083: a stream can answer the deadline with its own finish chunk
  // instead of throwing, and the fired deadline is the reason the ask failed.
  if (timedOut()) {
    return { ...refuse('timeout',
      `the ask stream produced no answer within ${String(timeoutMs)} ms`), ...paid };
  }
  if (finish === 'error' || finish === 'aborted') {
    // ISSUE-891: the host's finish reason is the only place a gateway states
    // WHY it refused (`400 MissingSessionID`, `UNSUPPORTED_CONTENT`, …). The
    // provider's sentence replaces the generic line and its code rides the
    // refusal; a bare `'error'`/`'aborted'` string keeps today's message and
    // `code: null` byte for byte.
    const failure = readFinishFailure(finishReason);
    return { ...refuse('stream-error',
      failure.message ?? `the ask stream finished with ${finish}`,
      failure.code ?? null), ...paid };
  }
  if (finish === 'max-tokens') {
    return { ...refuse('stream-truncated',
      'the answer hit the token cap and may be incomplete'), ...paid };
  }
  if (text.trim() === '') return { ...refuse('no-text', 'the ask stream had no text'), ...paid };
  return { status: 'answered', text, finish, ...paid };
}
