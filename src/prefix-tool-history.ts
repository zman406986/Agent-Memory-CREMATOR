/**
 * Prefix-safe tool-history projection for Tier-3 (T3) fork requests.
 *
 * `dsh-llm`'s `projectToolUpdates` drops all developer messages if any entry in
 * `history.updates` references a `messageId` absent from `messages`. When T3
 * forks a prefix of the session, tail developer updates must be filtered out
 * while keeping tail deferred declarations in `history.tools` so `in-history`
 * routes preserve the exact provider `tools` array and KV prefix.
 */

export interface ToolDefinitionLike {
  readonly name: string;
  readonly deferLoading?: boolean;
  readonly [key: string]: unknown;
}

export interface ToolUpdateLike {
  readonly messageId: string;
  readonly additions: readonly ToolDefinitionLike[];
}

export interface ToolHistoryShape {
  readonly tools: readonly ToolDefinitionLike[];
  readonly updates: readonly ToolUpdateLike[];
}

export interface PrefixToolHistorySession {
  toolHistory?(): ToolHistoryShape | undefined;
  eventAt?(seq: number): unknown;
  deriveEventMessage?(event: unknown): unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Project a session's `toolHistory()` onto `prefixSeqs`.
 *
 * Returns `undefined` when the session has no `toolHistory()`; the caller then
 * omits the field, exactly like a main request whose session carries none.
 */
export function prefixToolHistory(
  session: PrefixToolHistorySession,
  prefixSeqs: readonly number[],
): ToolHistoryShape | undefined {
  const history = session.toolHistory?.();
  if (history === undefined) return undefined;

  const members = new Set<string>();
  for (const seq of prefixSeqs) {
    const event = session.eventAt?.(seq);
    const message = session.deriveEventMessage?.(event);
    if (!isRecord(message) || message['role'] !== 'developer') continue;
    if (typeof message['id'] === 'string') members.add(message['id']);
  }

  const updates = history.updates.filter(u => members.has(u.messageId));

  // Preserve declaration order and tail deferred tools so `in-history` routes
  // emit the exact same provider `tools` array as main while keeping `offered`
  // identical (deferred tools are not offered until their developer update).
  const declaredNames = new Set(history.tools.map(t => t.name));
  const projectedBaseline: ToolDefinitionLike[] = [...history.tools];
  for (const update of history.updates) {
    for (const tool of update.additions) {
      if (declaredNames.has(tool.name)) continue;
      declaredNames.add(tool.name);
      projectedBaseline.push({ ...tool, deferLoading: true });
    }
  }

  return {
    tools: projectedBaseline,
    updates,
  };
}
