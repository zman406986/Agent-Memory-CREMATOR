
import type { ApiUsage, UsageObservation } from '@cremator/core';
import type { OpencodeMessage } from './host.js';

export interface OpencodeTokenReading {
  readonly kind: 'usage';
  readonly usage: ApiUsage;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}

export type OpencodeTokenRead =
  | OpencodeTokenReading
  | { readonly kind: 'missing'; readonly reason: 'no-tokens' }
  | { readonly kind: 'invalid'; readonly reason: string };

export interface OpencodeUsageRow {
  readonly kind: 'usage';
  readonly messageId: string;
  readonly usage: ApiUsage;
  readonly reasoningTokens: number;
  readonly costUsd: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}

export type OpencodeStepUsageRow =
  | OpencodeUsageRow
  | { readonly kind: 'missing'; readonly messageId: string; readonly reason: 'no-tokens' }
  | { readonly kind: 'invalid'; readonly messageId: string; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function countOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function costOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function tokenUsageOf(tokens: unknown): OpencodeTokenRead {
  if (tokens === undefined || tokens === null) return { kind: 'missing', reason: 'no-tokens' };
  if (!isRecord(tokens)) return { kind: 'invalid', reason: 'tokens is not an object' };
  const input = countOf(tokens['input']);
  const output = countOf(tokens['output']);
  if (input === null || output === null) {
    return { kind: 'invalid',
      reason: 'input and output must be non-negative safe integers' };
  }
  let reasoningTokens = 0;
  const reasoning = tokens['reasoning'];
  if (reasoning !== undefined && reasoning !== null) {
    const count = countOf(reasoning);
    if (count === null) {
      return { kind: 'invalid', reason: 'reasoning must be a non-negative safe integer' };
    }
    reasoningTokens = count;
  }
  const cache = tokens['cache'];
  if (cache === undefined || cache === null) {
    return { kind: 'usage', reasoningTokens,
      usage: { inputTokens: input, outputTokens: output, cachedInputTokens: null },
      cacheReadTokens: null, cacheWriteTokens: null };
  }
  if (!isRecord(cache)) return { kind: 'invalid', reason: 'cache is not an object' };
  const cacheRead = countOf(cache['read']);
  const cacheWrite = countOf(cache['write']);
  if (cacheRead === null || cacheWrite === null) {
    return { kind: 'invalid',
      reason: 'cache.read and cache.write must be non-negative safe integers' };
  }
  const cached = cacheRead + cacheWrite;
  return { kind: 'usage', reasoningTokens,
    usage: { inputTokens: input + cached, outputTokens: output, cachedInputTokens: cached },
    cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
}

export const ASK_STEP_REQUEST_KINDS: readonly string[] = Object.freeze(['ask', 'generate']);

export function stepRequestKindOf(data: unknown): string | null {
  if (!isRecord(data)) return null;
  const read = (record: Readonly<Record<string, unknown>>): string | null => {
    for (const key of ['requestKind', 'request_kind', 'kind']) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
    return null;
  };
  const direct = read(data);
  if (direct !== null) return direct;
  for (const key of ['native', 'request']) {
    const nested = data[key];
    if (isRecord(nested)) {
      const value = read(nested);
      if (value !== null) return value;
    }
  }
  return null;
}

export type OpencodeRequestKind = 'main' | 'ask' | 'unstated';

export function requestKindOf(data: unknown): OpencodeRequestKind {
  const kind = stepRequestKindOf(data);
  if (kind === null) return 'unstated';
  return ASK_STEP_REQUEST_KINDS.includes(kind) ? 'ask' : 'main';
}

export function isAskStepRequest(data: unknown): boolean {
  return requestKindOf(data) === 'ask';
}

export function stepEndedRow(data: unknown): OpencodeStepUsageRow | null {
  if (!isRecord(data)) return null;
  const messageId = data['assistantMessageID'];
  if (typeof messageId !== 'string' || messageId.length === 0) return null;
  const read = tokenUsageOf(data['tokens']);
  if (read.kind === 'usage') {
    return { kind: 'usage', messageId, usage: { ...read.usage },
      reasoningTokens: read.reasoningTokens, costUsd: costOf(data['cost']),
      cacheReadTokens: read.cacheReadTokens, cacheWriteTokens: read.cacheWriteTokens };
  }
  return read.kind === 'missing'
    ? { kind: 'missing', messageId, reason: read.reason }
    : { kind: 'invalid', messageId, reason: read.reason };
}

export function generateUsageRow(answer: unknown, askId: string): OpencodeUsageRow | null {
  if (!isRecord(answer)) return null;
  const declared = tokenUsageOf(answer['tokens']);
  const read = declared.kind === 'usage' ? declared : tokenUsageOf(answer['usage']);
  if (read.kind !== 'usage') return null;
  return {
    kind: 'usage', messageId: askId,
    usage: { ...read.usage }, reasoningTokens: read.reasoningTokens,
    costUsd: costOf(answer['cost']),
    cacheReadTokens: read.cacheReadTokens, cacheWriteTokens: read.cacheWriteTokens,
  };
}

export function usageObservation(
  row: OpencodeUsageRow, revision: string, estimatedInputTokens: number,
): UsageObservation {
  return {
    kind: 'usage',
    requestId: row.messageId,
    revision,
    estimatedInputTokens,
    usage: { ...row.usage },
  };
}

export interface OpencodeRequestParts {
  readonly system: readonly unknown[];
  readonly tools: Readonly<Record<string, unknown>>;
}

export function requestPartsOf(context: {
  readonly system?: unknown; readonly tools?: unknown;
}): OpencodeRequestParts {
  return {
    system: Array.isArray(context.system) ? [...context.system] : [],
    tools: isRecord(context.tools) ? context.tools : {},
  };
}

export function hasRequestParts(parts: OpencodeRequestParts | null): boolean {
  return parts !== null && (parts.system.length > 0 || Object.keys(parts.tools).length > 0);
}

export interface OpencodeStepUsage {
  readonly messageId: string;
  readonly tokens: number;
  readonly provider: string | null;
}

export function stepUsageOf(row: OpencodeUsageRow, provider: string | null): OpencodeStepUsage {
  return {
    messageId: row.messageId,
    tokens: row.usage.inputTokens + row.usage.outputTokens + row.reasoningTokens,
    provider,
  };
}

export interface OpencodeDepthEstimate {
  readonly totalTokens: number;
  readonly contentTokens: number;
  readonly prefixTokens: number;
  readonly stepUsageTokens: number;
}

const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 1_500;
const PDF_TOKENS = 2_000;

function estimateText(text: string): number {
  return Math.round(text.length / CHARS_PER_TOKEN);
}

function estimateJson(value: unknown): number {
  return estimateText(JSON.stringify(value) ?? '');
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function mimeOf(part: Readonly<Record<string, unknown>>): string | null {
  const media = isRecord(part['media']) ? part['media'] : part;
  const source = isRecord(media['source']) ? media['source'] : null;
  for (const holder of [part, media, source]) {
    if (holder === null) continue;
    for (const key of ['mime', 'mediaType', 'mimeType']) {
      const mime = textOf(holder[key]);
      if (mime.length > 0) return mime;
    }
  }
  const url = textOf(media['url']) || textOf(source?.['url']);
  const data = /^data:([^;,]+)/.exec(url);
  return data === null ? null : data[1] ?? null;
}

function estimateToolResult(result: unknown): number {
  if (!isRecord(result)) return estimateJson(result);
  const value = result['value'];
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + estimatePart(item), 0);
  return typeof value === 'string' ? estimateText(value) : estimateJson(value);
}

function estimatePart(part: unknown): number {
  if (!isRecord(part)) return 0;
  switch (part['type']) {
    case 'text':
    case 'reasoning':
    case 'compaction':
      return estimateText(textOf(part['text']));
    case 'tool-call':
      return estimateText(textOf(part['name']) + (JSON.stringify(part['input']) ?? ''));
    case 'tool-result':
      return estimateToolResult(part['result']);
    case 'media':
    case 'file': {
      const mime = mimeOf(part);
      if (mime === null || mime.startsWith('image/')) return IMAGE_TOKENS;
      return mime === 'application/pdf' ? PDF_TOKENS : 0;
    }
    default:
      return 0;
  }
}

function estimateMessage(message: OpencodeMessage): number {
  return Array.isArray(message.content)
    ? message.content.reduce((sum, part) => sum + estimatePart(part), 0) : 0;
}

function estimateSystem(system: readonly unknown[]): number {
  return system.reduce((sum: number, item) =>
    sum + estimateText(isRecord(item) ? textOf(item['text']) : textOf(item)), 0);
}

function estimateTools(tools: Readonly<Record<string, unknown>>): number {
  return Object.entries(tools).reduce((sum, [name, tool]) => sum + (isRecord(tool)
    ? estimateText(name + textOf(tool['description']) + (JSON.stringify(tool['input']) ?? ''))
    : estimateText(name)), 0);
}

export function estimateRequestDepth(
  parts: OpencodeRequestParts, messages: readonly OpencodeMessage[],
  stepUsage: OpencodeStepUsage | null, provider: string | null,
): OpencodeDepthEstimate {
  const usageMessageId = stepUsage === null || stepUsage.provider === null
    || stepUsage.provider !== provider ? null : stepUsage.messageId;
  const usageIndex = usageMessageId === null ? -1
    : messages.findIndex(message => message.id === usageMessageId);
  if (usageIndex >= 0 && stepUsage !== null) {
    const after = messages.slice(usageIndex + 1)
      .reduce((sum, message) => sum + estimateMessage(message), 0);
    const contentTokens = stepUsage.tokens + after;
    return { totalTokens: contentTokens, contentTokens, prefixTokens: 0,
      stepUsageTokens: stepUsage.tokens };
  }
  const contentTokens = messages.reduce((sum, message) => sum + estimateMessage(message), 0);
  const prefixTokens = estimateSystem(parts.system) + estimateTools(parts.tools);
  return { totalTokens: contentTokens + prefixTokens, contentTokens, prefixTokens,
    stepUsageTokens: 0 };
}
