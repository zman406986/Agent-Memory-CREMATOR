/** Surface checkpoint card: one definition for harvest and rebuild log. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const OWN_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'cremator-receipt', 'cremator-folded', 'cremator-summary',
]);

export function checkpointCardSourceOf(message: unknown, surfaceOp: unknown): string | null {
  if (!isRecord(message)) return null;
  const source = isRecord(message['source']) ? message['source'] : null;
  if (source === null) return null;
  const kind = source['kind'];
  if (typeof kind !== 'string' || kind.length === 0 || kind === 'user') return null;
  if (OWN_SOURCE_KINDS.has(kind) || source['plugin'] === 'cremator') return null;
  const replacement = surfaceOp !== undefined && surfaceOp !== 'append';
  const copy = source['crematorCopy'] === true;
  return replacement || copy ? kind : null;
}

export function checkpointKindLabel(sourceKind: string, fallback: string): string {
  const cleaned = sourceKind
    .replace(/[^\p{L}\p{N}_.:-]+/gu, ' ')
    .trim()
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}
