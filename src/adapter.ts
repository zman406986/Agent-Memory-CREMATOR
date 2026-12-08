import type {
  ApplicationPort, CapabilityFlags, Clock, ColdBoundary, Disposable, EngineInput, EngineResult,
  ForgetRequest, LedgerSourceReader, RecallId, RecallRecord, ToolSpec,
} from '@cremator/core';
import { createDshCapabilities } from './capabilities.js';
import type { DshTranscriptItem } from './envelope.js';
import { decideForget, forgetAnswer, forgetNotDurable, forgetUnavailable } from './forget-tool.js';
import type { DshForgetDecision, DshForgetValue } from './forget-tool.js';
import type { DshRevertSession } from './revert.js';
import { createDshTools, registerDshTools } from './tools.js';
import type { DshToolHost } from './tools.js';

/**
 * A structural engine contract keeps fake engines small and the wiring
 * policy-free. `process` receives a manual forget event too (ISSUE-045 chunk
 * D2): the mount queues a resolved request and applies it at its next boundary,
 * and the engine is the one authority on whether that removal lands.
 */
export interface DshEngine {
  process(input: EngineInput): Promise<EngineResult>;
  /**
   * Exact bytes for one recall id. `options.reader` is the source lane
   * (PRD §6.7; ISSUE-053): absent, a ledger miss stays `not-found`. Optional on
   * the structural contract so a fake engine that answers records directly
   * still satisfies it.
   */
  recall(id: RecallId, options?: { readonly reader?: LedgerSourceReader }): Promise<RecallRecord>;
}

export interface DshAdapterPort extends ApplicationPort {
  /**
   * The live items the host surface holds right now. The retention rules read
   * them before a manual forget is scheduled (ISSUE-519): the product's own
   * receipt line and a result another live result contains are never removed. A
   * recall answer is not among them — it is an ordinary result the agent may
   * forget (ADR-0118).
   */
  transcript(): readonly DshTranscriptItem[];
  setColdBoundary(boundary: ColdBoundary): void;
  /**
   * The source index a ledger miss may answer from (PRD §6.7; ISSUE-053).
   * Optional like every other seam: a port that exposes none supplies no
   * source lane, so a ledger miss stays `not-found` exactly as before, and a
   * structural fake needs no stub. `null` is the same statement for a port that
   * has the method but cannot name a boundary.
   */
  recallReader?(): LedgerSourceReader | null;
}

/**
 * The optional seams. `revert` is the host session the port appends through;
 * declaring it here as well keeps the exported capability flags honest, because
 * the same object is what the engine reads. `tools` is the additive tool host.
 *
 * `onForget` is the queue the manual forget tool needs (ISSUE-045 chunk D2): a
 * tool call cannot apply its own removal (`forget-tool.ts` states why), so the
 * adapter resolves the request against the live snapshot and hands the
 * resolved request to the mount, which applies it at its next boundary. Absent
 * on a host that drives no boundary of its own: the tool then answers the
 * refusal it can prove rather than queueing a request nothing would ever apply.
 */
export interface DshAdapterOptions {
  readonly engine: DshEngine;
  readonly port: DshAdapterPort;
  readonly clock: Clock;
  readonly revert?: DshRevertSession;
  readonly tools?: DshToolHost;
  readonly onForget?: (decision: Extract<DshForgetDecision, { status: 'scheduled' }>) => void;
}

export interface DshAdapter {
  readonly capabilities: CapabilityFlags;
  onPreStep(eventId: string): Promise<EngineResult>;
  onResume(eventId: string): Promise<EngineResult>;
  onIdlePastTtl(eventId: string): Promise<EngineResult>;
  onModelSwitch(eventId: string): Promise<EngineResult>;
  recall(id: RecallId): Promise<RecallRecord>;
  /**
   * Resolve one manual forget request against the live snapshot (PRD §6.2).
   * The answer is what the tool returns: a scheduled request or the lookup's own
   * refusal. A scheduled request reaches the mount through `onForget`, never
   * the engine from here — the boundary owns when a removal applies.
   */
  forget(request: ForgetRequest): Promise<DshForgetValue>;
  /**
   * The specs this build can actually register, always filtered to tools with a
   * handler: a model is never offered a tool that would fail (design-protocol
   * §4). `forget` joins `recall` when the mount supplied a queue for it.
   */
  toolSpecs(): readonly ToolSpec[];
  /** Registers the tools; absent when no host was supplied, so the flag can never lie. */
  registerTools?(): Disposable;
}

export function createDshAdapter(options: DshAdapterOptions): DshAdapter {
  const { engine, port, clock } = options;
  const capabilities = createDshCapabilities(options.revert !== undefined);
  const queue = options.onForget;
  // The tool answers what it can prove and nothing it cannot: with no queue to
  // hand a resolved request to, offering the tool would promise a removal no
  // path applies. `revertHistory` is the other half of the same honesty: a
  // forget is applied by checkpoint-revert, so a build without that seam cannot
  // honour the queue either.
  const forgetSource = queue === undefined || capabilities.revertHistory !== true
    ? undefined
    : async (request: ForgetRequest): Promise<DshForgetValue> => {
      const snapshot = await port.snapshot();
      const decision = decideForget({
        snapshot, sessionId: snapshot.sessionId, request,
        // ISSUE-519: the retention rules read the same live surface every other
        // removal path reads, so a manual forget cannot take the recall answer
        // or a result another live result already carries.
        live: port.transcript(),
      });
      if (decision.status === 'scheduled') {
        // ISSUE-417: the queue makes the request durable before this tool
        // answers "scheduled". A queue that cannot write throws, and the tool
        // refuses by name instead of accepting a removal an unload would lose.
        try { queue(decision); }
        catch { return forgetAnswer(forgetNotDurable()); }
      }
      return forgetAnswer(decision);
    };
  /**
   * One recall, through the engine, with the mount's source index when it has
   * one (PRD §6.7; ISSUE-053). The reader is the port's: it names the files the
   * archives this mount applied came from, and only while the mount can name a
   * workspace root. Absent, a ledger miss stays `not-found` exactly as before.
   */
  const recallFromSource = (id: RecallId): Promise<RecallRecord> => {
    const reader = port.recallReader?.() ?? null;
    return reader === null ? engine.recall(id) : engine.recall(id, { reader });
  };
  const tools = createDshTools({ recall: id => recallFromSource(id),
    ...(forgetSource === undefined ? {} : { forget: forgetSource }) });
  const host = options.tools;
  const atRest = (eventId: string, reason: Extract<EngineInput, { kind: 'at-rest' }>['reason']) =>
    engine.process({ kind: 'at-rest', eventId, reason });
  const cold = (eventId: string, kind: ColdBoundary['kind']) => {
    port.setColdBoundary({ kind, observedAtMs: clock.nowMs() });
    return atRest(eventId, kind);
  };
  return {
    capabilities,
    onPreStep: eventId => atRest(eventId, 'step'),
    onResume: eventId => cold(eventId, 'resume'),
    onIdlePastTtl: eventId => cold(eventId, 'idle-past-ttl'),
    onModelSwitch: eventId => cold(eventId, 'model-switch'),
    recall: id => recallFromSource(id),
    forget: async request => {
      if (forgetSource === undefined) {
        // No queue and no revert seam: the request cannot be honoured, and the
        // answer says so in the guard's own vocabulary rather than pretending.
        return forgetUnavailable();
      }
      return forgetSource(request);
    },
    toolSpecs: () => tools.map(tool => tool.spec),
    ...(host === undefined ? {} : { registerTools: () => registerDshTools(host, tools) }),
  };
}
