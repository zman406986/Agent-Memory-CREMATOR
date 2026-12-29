import { hostPointOf, type HostCompactionThresholdContract } from './host-point.js';

export interface HostThresholdContractProbe {
  readonly compactor: unknown;
  readonly agent: unknown;
  readonly provider: string;
  readonly model: string;
  readonly windowTokens: number;
  readonly reservedCompletionTokens: number;
  readonly ratio: number;
  readonly headroomTokens: number;
  readonly measurement?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/**
 * Ask the live compaction engine which threshold arithmetic it prices.
 *
 * The probe supplies a synthetic reading at the old subtraction's threshold and
 * calls the engine's own pricing method. A null answer means the reading is below
 * the engine's threshold (the flat alpha.2 arithmetic); it proceeding means the
 * reading reached the reserved-deduction threshold.
 */
export async function hostThresholdContractOf(input: HostThresholdContractProbe):
  Promise<HostCompactionThresholdContract | null> {
  if (!isRecord(input.compactor)) return null;
  const compactPressure = input.compactor['compactPressure'];
  if (typeof compactPressure !== 'function') return null;
  const legacy = hostPointOf({ windowTokens: input.windowTokens,
    reservedCompletionTokens: input.reservedCompletionTokens, ratio: input.ratio,
    headroomTokens: input.headroomTokens, contract: 'reserved' });
  const flat = hostPointOf({ windowTokens: input.windowTokens,
    reservedCompletionTokens: input.reservedCompletionTokens, ratio: input.ratio,
    headroomTokens: input.headroomTokens, contract: 'flat' });
  if (legacy === null || flat === null || legacy === flat) return null;
  const reading = legacy;
  const probeMeasurement = isRecord(input.measurement)
    ? { ...input.measurement, totalTokens: reading } : { totalTokens: reading };
  const probeContext = {
    tokenMeter: { measure: () => probeMeasurement },
    llm: { resolveModelInfo: async () => ({
      context: { contextWindow: input.windowTokens },
      defaultMaxTokens: input.reservedCompletionTokens }), },
    get: () => undefined,
  };
  const stopped = Symbol('threshold-contract-probe');
  const probeThis = new Proxy(input.compactor, {
    get(target, property, receiver) {
      if (property === 'ctx') return probeContext;
      if (property === 'compactRange' || property === 'compactRegion') {
        return () => { throw stopped; };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  try {
    const answer = await Reflect.apply(compactPressure, probeThis, [
      input.agent,
      { config: { provider: input.provider, model: input.model,
        maxTokens: input.reservedCompletionTokens } },
      new AbortController().signal,
      true,
    ]);
    return answer === null ? 'flat' : 'reserved';
  } catch (error) {
    if (error === stopped) return 'reserved';
    const name = isRecord(error) && typeof error['name'] === 'string' ? error['name'] : '';
    if (name === 'TargetPressureConfigError') return null;
    const message = error instanceof Error ? error.message : '';
    return message.includes('no safe compaction range can reduce context below threshold')
      ? 'reserved' : null;
  }
}
