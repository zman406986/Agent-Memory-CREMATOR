/**
 * Tier planning and the chronological T2 folder for OpenCode requests
 * (ADR-0095 decision 2 and 4; design §1 `tier-cut-fold.ts`).
 *
 * The host sends one flat `Message[]`; the system prompt lives in
 * `context.system`, so `messages[0]` is usually a `user` message and the fold
 * starts at index 0, keeping the initial task text. Two host shapes make a
 * direct projection unsafe:
 *   - one `role: 'tool'` message may carry several `tool-result` parts;
 *   - an assistant message may carry inline `tool-result` parts beside its
 *     calls (and prose).
 * So every part is mapped to its own `CutNode` and `nodeToMessageIndex` keeps
 * the node sequence exact. A cut that lands inside a message moves back to
 * that message's start, and the moved cut is re-verified against message-level
 * call/result pairing: a move that breaks balance refuses `span-unbalanced`.
 *
 * The folder walks `[startMsgIdx, cutMsgIdx)` chronologically and emits only
 * what ADR-0095 decision 2 keeps: non-blank reasoning, user text, prior folded
 * blocks (so a second T2 re-folds earlier history without nesting), unpruned
 * loaded skills whole, and one-line action stubs. Assistant prose and ordinary
 * tool results are dropped. Adapter receipts are never folded as `[user]`.
 *
 * Pure and synchronous: no host handle, no storage, no journal.
 */

import {
  planEarlyCompactCut, renderFoldedContext, summaryPartOf,
} from '@cremator/core';
import type { CutNode, FoldItem } from '@cremator/core';
import { opencodeIsErrorResult } from './host.js';
import type {
  OpencodeContentPart, OpencodeMessage, OpencodeToolResultPart, OpencodeToolResultValue,
} from './host.js';
import { OPENCODE_ARGUMENTS_RECEIPT_FIELD } from './scope-apply.js';
import { opencodeArgumentsNodeId, opencodeToolNodeId } from './snapshot.js';
import { TIER_SYNTHETIC_ID_PREFIX } from './tier-config.js';

/** The preamble core's `renderFoldedContext` writes; a prior fold carries it. */
const FOLDED_PREAMBLE_PREFIX = '[cremator-folded v1]';
/** The id a T2 splice carries, so a rebuilt message is still read as folded. */
const TIER_FOLDED_ID_PREFIX = 'racoons-tier:t2:';
/** A ledger receipt's message id (snapshot's second carrier, ADR-0044). */
const RECORD_ID_PREFIX = 'racoons-record:';
/** A window receipt's message id (`window.ts`). */
const WINDOW_ID_PREFIX = 'racoons-window:';
/** The first token of every receipt line core renders (`rules/assets.ts`). */
const NOT_RETAINED_PREFIX = '[not retained] ';
/** The first token of the entry lane's shape marker line (`assets-templates.ts`). */
const SHAPE_MARKER_PREFIX = '[racoons] kept ';
/** The marker a receipt line ends on: the recall id the model restores with. */
const RECEIPT_RECALL_MARKER = ' · necromancy ';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function contentOf(message: OpencodeMessage): readonly OpencodeContentPart[] {
  return Array.isArray(message.content) ? message.content : [];
}

function textOfContent(content: readonly OpencodeContentPart[]): string {
  let out = '';
  for (const part of content) {
    const text = part['text'];
    if (part.type === 'text' && typeof text === 'string') out += text;
  }
  return out;
}

function hasNonBlankReasoning(message: OpencodeMessage): boolean {
  for (const part of contentOf(message)) {
    const text = part['text'];
    if (part.type === 'reasoning' && typeof text === 'string' && text.trim() !== '') return true;
  }
  return false;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n\t\u2028\u2029]+/gu, ' ').trim();
}

function stringField(
  args: Record<string, unknown>,
  ...keys: readonly string[]
): string | null {
  for (const key of keys) {
    const raw = args[key];
    if (typeof raw === 'string') {
      const cleaned = oneLine(raw);
      if (cleaned.length > 0) return cleaned;
    }
  }
  return null;
}

function firstPatchPath(patchText: string): string | null {
  const codexMatch = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/mu.exec(patchText);
  if (codexMatch?.[1] !== undefined) {
    const cleaned = oneLine(codexMatch[1]);
    if (cleaned.length > 0) return cleaned;
  }
  for (const line of patchText.split(/\r?\n/u)) {
    const plusMatch = /^\+\+\+\s+(?:b\/)?(.+)$/u.exec(line);
    if (plusMatch?.[1] !== undefined) {
      const candidate = oneLine(plusMatch[1]);
      if (candidate.length > 0 && candidate !== '/dev/null') return candidate;
    }
  }
  for (const line of patchText.split(/\r?\n/u)) {
    const minusMatch = /^---\s+(?:a\/)?(.+)$/u.exec(line);
    if (minusMatch?.[1] !== undefined) {
      const candidate = oneLine(minusMatch[1]);
      if (candidate.length > 0 && candidate !== '/dev/null') return candidate;
    }
  }
  return null;
}

/**
 * The call's arguments, or `null` when they are gone. A removed-arguments
 * marker (`{racoonsReceipt: …}`) is a removal, not a call fact: it renders as
 * `called tool: <name>` and never crashes a fold.
 */
function parseToolArgs(input: unknown): Record<string, unknown> | null {
  let parsed: unknown = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '') return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed)) return null;
  if (OPENCODE_ARGUMENTS_RECEIPT_FIELD in parsed) return null;
  return parsed;
}

/**
 * One line for one tool call (ADR-0095 decision 2's stub vocabulary). The dsh
 * names and the OpenCode native names both map; anything else is
 * `called tool: <name>`.
 */
export function opencodeActionLineFor(name: string, input: unknown): string {
  const cleanName = oneLine(name) || 'tool';
  const args = parseToolArgs(input);
  if (args === null) return `called tool: ${cleanName}`;

  switch (cleanName) {
    case 'read': {
      const path = stringField(args, 'file_path', 'filePath', 'path');
      return path !== null ? `read file: ${path}` : 'called tool: read';
    }
    case 'edit': {
      const path = stringField(args, 'file_path', 'filePath', 'path');
      return path !== null ? `edited file: ${path}` : 'called tool: edit';
    }
    case 'write': {
      const path = stringField(args, 'file_path', 'filePath', 'path');
      return path !== null ? `wrote file: ${path}` : 'called tool: write';
    }
    case 'str_replace_editor': {
      const command = stringField(args, 'command');
      const path = stringField(args, 'path', 'file_path');
      if (path !== null) {
        if (command === 'view') return `read file: ${path}`;
        if (command === 'create') return `wrote file: ${path}`;
        if (command === 'str_replace' || command === 'insert') return `edited file: ${path}`;
      }
      return 'called tool: str_replace_editor';
    }
    case 'apply_patch':
    case 'patch': {
      const rawInput = typeof args['input'] === 'string'
        ? args['input']
        : typeof args['patch'] === 'string'
          ? args['patch']
          : typeof args['patchText'] === 'string'
            ? args['patchText']
            : null;
      const path = rawInput !== null ? firstPatchPath(rawInput) : null;
      return path !== null ? `applypatch: ${path}` : 'applypatch: (patch)';
    }
    case 'grep': {
      const path = stringField(args, 'path') ?? '(workspace)';
      const pattern = stringField(args, 'pattern');
      return pattern !== null ? `grepped path: ${path} (${pattern})` : `grepped path: ${path}`;
    }
    case 'glob': {
      const pattern = stringField(args, 'pattern');
      return pattern !== null ? `globbed: ${pattern}` : 'called tool: glob';
    }
    case 'list':
    case 'ls': {
      const path = stringField(args, 'path') ?? '.';
      return `listed: ${path}`;
    }
    case 'web_fetch':
    case 'webfetch': {
      const url = stringField(args, 'url');
      return url !== null ? `webfetched: ${url}` : `called tool: ${cleanName}`;
    }
    case 'pwsh': {
      const description = stringField(args, 'description');
      if (description !== null) return `ran pwsh: ${description}`;
      const command = stringField(args, 'command');
      if (command !== null) return `ran pwsh: ${command}`;
      return 'called tool: pwsh';
    }
    case 'bash': {
      const description = stringField(args, 'description');
      if (description !== null) return `ran bash: ${description}`;
      const command = stringField(args, 'command');
      if (command !== null) return `ran bash: ${command}`;
      return 'called tool: bash';
    }
    case 'todowrite': {
      const todos = args['todos'];
      return Array.isArray(todos) ? `updated todos (${String(todos.length)} items)` : 'updated todos';
    }
    case 'task': {
      const description = stringField(args, 'description');
      if (description !== null) return `spawned task: ${description}`;
      const prompt = stringField(args, 'prompt');
      if (prompt !== null) return `spawned task: ${prompt}`;
      const subagent = stringField(args, 'subagent_type');
      if (subagent !== null) return `spawned task: ${subagent}`;
      return 'called tool: task';
    }
    case 'skill': {
      const skillName = stringField(args, 'name', 'skill');
      return skillName !== null ? `loaded skill: ${skillName}` : 'called tool: skill';
    }
    default:
      return `called tool: ${cleanName}`;
  }
}

/** The synthetic T3 id every replayed summary message carries. */
const TIER_SUMMARY_ID_PREFIX = `${TIER_SYNTHETIC_ID_PREFIX}summary:`;

/**
 * True when this user message is a T3 checkpoint (`<cremator-summary part="k">`).
 * A T2 folded message does not match, so a later T2 or T3 can absorb it.
 *
 * The message must carry the synthetic summary id this adapter splices
 * (`racoons-tier:summary:…`). Without that guard the text alone would decide:
 * a raw user message that merely quotes `<cremator-summary part="1">` would
 * read as a checkpoint, and the cut would silently start after `messages[0]`.
 */
export function isPriorSummaryMessage(message: OpencodeMessage): boolean {
  if (message.role !== 'user') return false;
  if (typeof message.id !== 'string'
    || !message.id.startsWith(TIER_SUMMARY_ID_PREFIX)) return false;
  return summaryPartOf(textOfContent(contentOf(message))) !== null;
}

/**
 * The next checkpoint's `part`: one past the largest summary, else `1`. Only
 * synthetic summary messages count, for the same reason as
 * `isPriorSummaryMessage`.
 */
export function nextSummaryPart(messages: readonly OpencodeMessage[]): number {
  let maxPart = 0;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    if (typeof message.id !== 'string'
      || !message.id.startsWith(TIER_SUMMARY_ID_PREFIX)) continue;
    const part = summaryPartOf(textOfContent(contentOf(message)));
    if (part !== null && part > maxPart) maxPart = part;
  }
  return maxPart + 1;
}

export interface OpencodeTierCutOptions {
  /**
   * Assistant message ids whose reasoning block an earlier T1 removed. A
   * stripped block still counts toward `keepReasoningTurns` (ADR-0091's rule
   * carried onto the request array).
   */
  readonly extraReasoningMessageIds?: ReadonlySet<string>;
}

export type OpencodeTierCutRefusal = 'not-enough-turns' | 'cut-empty' | 'span-unbalanced';

export type OpencodeTierCutPlan =
  | {
    readonly ok: true;
    /** First message the T2/T3 replacement shadows. */
    readonly startMsgIdx: number;
    /** First message after the replacement; the span is `[startMsgIdx, cutMsgIdx)`. */
    readonly cutMsgIdx: number;
    readonly cutBasis: 'reasoning-turns' | 'assistant-turns';
    readonly keptTurns: number;
  }
  | { readonly ok: false; readonly reason: OpencodeTierCutRefusal };

interface NodeMapping {
  readonly nodes: CutNode[];
  readonly nodeToMessageIndex: number[];
}

function toolResultIdsOf(messages: readonly OpencodeMessage[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    for (const part of contentOf(message)) {
      const id = part['id'];
      if (part.type === 'tool-result' && typeof id === 'string' && id.length > 0) ids.add(id);
    }
  }
  return ids;
}

function mapMessagesToNodes(
  messages: readonly OpencodeMessage[],
  extraReasoningMessageIds: ReadonlySet<string> | undefined,
): NodeMapping {
  const resultIds = toolResultIdsOf(messages);
  const nodes: CutNode[] = [];
  const nodeToMessageIndex: number[] = [];
  const push = (messageIndex: number, node: Omit<CutNode, 'seq'>): void => {
    nodes.push({ seq: messageIndex, ...node });
    nodeToMessageIndex.push(messageIndex);
  };

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const content = contentOf(message);

    if (message.role === 'system') {
      push(index, {
        type: 'system/message', hasReasoning: false,
        contentBlocks: content.length, advertisedCalls: 0,
      });
      continue;
    }

    if (message.role === 'user') {
      push(index, {
        type: 'user/message', hasReasoning: false,
        contentBlocks: content.length, advertisedCalls: 0,
        isPriorSummary: isPriorSummaryMessage(message),
      });
      continue;
    }

    if (message.role === 'assistant') {
      let advertisedCalls = 0;
      for (const part of content) {
        const id = part['id'];
        if (part.type === 'tool-call' && typeof id === 'string' && resultIds.has(id)) {
          advertisedCalls += 1;
        }
      }
      const id = message.id;
      const hasReasoning = hasNonBlankReasoning(message)
        || (id !== undefined && extraReasoningMessageIds?.has(id) === true);
      push(index, {
        type: 'assistant/message', hasReasoning,
        contentBlocks: content.length, advertisedCalls,
      });
      // Inline results in the same message are result nodes like any other,
      // emitted after the call node so the call's advertisement precedes them.
      for (const part of content) {
        if (part.type === 'tool-result') {
          push(index, {
            type: 'tool/result', hasReasoning: false, contentBlocks: 1, advertisedCalls: 0,
          });
        }
      }
      continue;
    }

    // role 'tool': one node per result part. A tool message with no result
    // keeps one neutral node so the message index map stays exact.
    let emitted = 0;
    for (const part of content) {
      if (part.type === 'tool-result') {
        push(index, {
          type: 'tool/result', hasReasoning: false, contentBlocks: 1, advertisedCalls: 0,
        });
        emitted += 1;
      }
    }
    if (emitted === 0) {
      push(index, {
        type: 'user/message', hasReasoning: false,
        contentBlocks: content.length, advertisedCalls: 0, isPriorSummary: false,
      });
    }
  }

  return { nodes, nodeToMessageIndex };
}

/** The first node of the message that owns `nodeIndex`. */
function alignToMessageStart(
  nodeToMessageIndex: readonly number[], nodeIndex: number,
): number {
  const messageIndex = nodeToMessageIndex[nodeIndex];
  if (messageIndex === undefined) return nodeIndex;
  let aligned = nodeIndex;
  while (aligned > 0 && nodeToMessageIndex[aligned - 1] === messageIndex) aligned -= 1;
  return aligned;
}

function messageToolDelta(
  message: OpencodeMessage, resultIds: ReadonlySet<string>,
): number {
  const content = contentOf(message);
  let delta = 0;
  // Subtract results exactly where the node mapper emits a result node.
  if (message.role === 'assistant' || message.role === 'tool') {
    for (const part of content) {
      if (part.type === 'tool-result') delta -= 1;
    }
  }
  if (message.role === 'assistant') {
    for (const part of content) {
      const id = part['id'];
      if (part.type === 'tool-call' && typeof id === 'string' && resultIds.has(id)) delta += 1;
    }
  }
  return delta;
}

/** Core's prefix-wide pairing check, re-run at message boundaries after a move. */
function isMessageSpanBalanced(
  messages: readonly OpencodeMessage[],
  startMsgIdx: number,
  cutMsgIdx: number,
  resultIds: ReadonlySet<string>,
): boolean {
  let prefixDelta = 0;
  for (let index = 0; index < cutMsgIdx; index += 1) {
    prefixDelta += messageToolDelta(messages[index]!, resultIds);
  }
  if (prefixDelta !== 0) return false;

  let spanDelta = 0;
  for (let index = startMsgIdx; index < cutMsgIdx; index += 1) {
    spanDelta += messageToolDelta(messages[index]!, resultIds);
    if (spanDelta < 0) return false;
  }
  return spanDelta === 0;
}

/**
 * Plans the T2/T3 span: maps every message and part onto `CutNode`s, calls
 * core's `planEarlyCompactCut`, then converts node indexes to message indexes.
 * `messages[0]` is normally `user` (the system prompt is `event.system`), so
 * the fold starts at 0 and keeps the initial task inside `[user]`.
 */
export function planOpencodeTierCut(
  messages: readonly OpencodeMessage[],
  keepReasoningTurns: number,
  options?: OpencodeTierCutOptions,
): OpencodeTierCutPlan {
  const { nodes, nodeToMessageIndex } = mapMessagesToNodes(
    messages, options?.extraReasoningMessageIds,
  );
  const result = planEarlyCompactCut({ nodes, keepReasoningTurns });
  if (!result.ok) return result;

  const startIdx = alignToMessageStart(nodeToMessageIndex, result.startIdx);
  const cutIdx = alignToMessageStart(nodeToMessageIndex, result.cutIdx);
  if (cutIdx <= startIdx) return { ok: false, reason: 'cut-empty' };

  const startMsgIdx = nodeToMessageIndex[startIdx] ?? messages.length;
  const cutMsgIdx = nodeToMessageIndex[cutIdx] ?? messages.length;
  if (cutMsgIdx <= startMsgIdx) return { ok: false, reason: 'cut-empty' };

  if (!isMessageSpanBalanced(messages, startMsgIdx, cutMsgIdx, toolResultIdsOf(messages))) {
    return { ok: false, reason: 'span-unbalanced' };
  }

  return {
    ok: true,
    startMsgIdx,
    cutMsgIdx,
    cutBasis: result.cutBasis,
    keptTurns: result.keptTurns,
  };
}

export interface OpencodeFoldCounts {
  readonly reasoning: number;
  readonly user: number;
  readonly skill: number;
  readonly folded: number;
  readonly action: number;
  /** The `kept` items a T1 keep carried (ADR-0101; ISSUE-990, ISSUE-1004). */
  readonly kept: number;
}

export interface OpencodeFoldResult {
  readonly text: string;
  readonly counts: OpencodeFoldCounts;
}

/**
 * True when `text` is one complete receipt line — the product's own line
 * (`receiptLine` or `shapeMarker`), with nothing around it. A bare prefix is
 * not a receipt: a user message or a skill result that merely opens with one
 * keeps its bytes (ISSUE-923).
 */
function isReceiptText(text: string): boolean {
  const line = text.trim();
  if (!line.startsWith(NOT_RETAINED_PREFIX) && !line.startsWith(SHAPE_MARKER_PREFIX)) {
    return false;
  }
  if (/[\r\n\u2028\u2029]/u.test(line)) return false;
  const at = line.indexOf(RECEIPT_RECALL_MARKER);
  if (at < 0 || at !== line.lastIndexOf(RECEIPT_RECALL_MARKER)) return false;
  return /^\S+$/u.test(line.slice(at + RECEIPT_RECALL_MARKER.length));
}

function isAdapterReceipt(message: OpencodeMessage): boolean {
  if (typeof message.racoonsRecordId === 'string') return true;
  const id = message.id;
  if (typeof id === 'string'
    && (id.startsWith(RECORD_ID_PREFIX) || id.startsWith(WINDOW_ID_PREFIX))) return true;
  const content = contentOf(message);
  if (content.length === 1) {
    const part = content[0]!;
    const text = part['text'];
    if (part.type === 'text' && typeof text === 'string'
      && isReceiptText(text)) return true;
  }
  return false;
}

function isFoldedMessage(message: OpencodeMessage): boolean {
  const id = message.id;
  if (typeof id === 'string' && id.startsWith(TIER_FOLDED_ID_PREFIX)) return true;
  return textOfContent(contentOf(message)).trim().startsWith(FOLDED_PREAMBLE_PREFIX);
}

/**
 * A prior fold's body without its own preamble line, so re-folding it into a
 * later T2 keeps exactly one preamble (the one the new render adds).
 */
function foldedBodyOf(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith(FOLDED_PREAMBLE_PREFIX)) return text;
  const boundary = trimmed.indexOf('\n');
  const body = boundary === -1 ? '' : trimmed.slice(boundary).trim();
  return body.length > 0 ? body : trimmed;
}

function isToolResultPart(part: OpencodeContentPart): part is OpencodeToolResultPart {
  const id = part['id'];
  const result = part['result'];
  return part.type === 'tool-result' && typeof id === 'string' && id.length > 0
    && typeof part['name'] === 'string' && isRecord(result)
    && typeof result['type'] === 'string';
}

function toolResultText(part: OpencodeToolResultPart): string {
  const result: OpencodeToolResultValue = part.result;
  if (result.type === 'content') {
    const value = result.value;
    if (!Array.isArray(value)) return '';
    const texts: string[] = [];
    for (const entry of value) {
      if (entry.type === 'text' && typeof entry.text === 'string' && entry.text !== '') {
        texts.push(entry.text);
      }
    }
    return texts.join('\n');
  }
  if (result.type === 'error') return '';
  if (typeof result.value === 'string') return result.value;
  return JSON.stringify(result.value) ?? '';
}

/**
 * The T1 keeps a fold resolves against (ADR-0101; ISSUE-990). `nodeIds` are the
 * rows the durable keep record holds; the session id is the half they were
 * minted with, so a call's node id is looked up exactly, never by parsing.
 */
export interface OpencodeKeptUnits {
  /**
   * The host session id the durable keep rows were minted with
   * (`oc:<sessionId>:tool:<callId>`, `oc:<sessionId>:args:<callId>`), so a
   * call's node id can be looked up exactly.
   */
  readonly sessionId: string;
  /** The node ids of the units a T1 pass kept whole. */
  readonly nodeIds: ReadonlySet<string>;
}

/**
 * Renders `[startMsgIdx, cutMsgIdx)` chronologically through core's
 * `renderFoldedContext`: receipts are skipped, a prior folded block is kept as
 * one `folded` item, reasoning and user text are kept, assistant prose and
 * ordinary results are dropped, a loaded skill's unpruned result is kept whole
 * at its call site (ADR-0095 decision 2), and a unit a T1 pass kept whole is
 * carried verbatim as text (ADR-0101).
 */
export function foldOpencodeMessages(
  messages: readonly OpencodeMessage[],
  startMsgIdx: number,
  cutMsgIdx: number,
  keptUnits?: OpencodeKeptUnits,
): OpencodeFoldResult {
  const span = messages.slice(startMsgIdx, cutMsgIdx);

  const resultParts = new Map<string, OpencodeToolResultPart>();
  for (const message of span) {
    for (const part of contentOf(message)) {
      if (isToolResultPart(part)) resultParts.set(part.id, part);
    }
  }
  /** The call each result names, for a kept result's label (ADR-0101). */
  const callParts = new Map<string, { readonly name: string; readonly input: unknown }>();
  for (const message of messages) {
    for (const part of contentOf(message)) {
      if (part.type === 'tool-call' && typeof part['id'] === 'string'
        && typeof part['name'] === 'string') {
        callParts.set(part['id'], { name: part['name'], input: part['input'] });
      }
    }
  }
  /**
   * A skill step carries its body or its stub at the call site; its result part
   * must not also become a kept result (ADR-0102).
   */
  const skillCallIds = new Set<string>();
  const isKept = (kind: 'tool' | 'args', callId: string): boolean =>
    keptUnits !== undefined
    && keptUnits.nodeIds.has(kind === 'tool'
      ? opencodeToolNodeId(keptUnits.sessionId, callId)
      : opencodeArgumentsNodeId(keptUnits.sessionId, callId));
  /**
   * The live text of a kept result, or null when no keep names the unit, or its
   * live form is a receipt, an error or blank (ADR-0101 decision 4). One read
   * decides both the call site's stub suppression and the result's carried
   * block, so the two can never disagree.
   */
  const keptResultTextOf = (callId: string): string | null => {
    if (!isKept('tool', callId)) return null;
    const part = resultParts.get(callId);
    if (part === undefined || opencodeIsErrorResult(part)) return null;
    const text = toolResultText(part);
    return text.trim() !== '' && !isReceiptText(text) ? text : null;
  };
  /** The `kept` item a kept result renders, at the result part's own position. */
  const resultItemOf = (callId: string): FoldItem | null => {
    const text = keptResultTextOf(callId);
    if (text === null) return null;
    const call = callParts.get(callId);
    return {
      kind: 'kept',
      label: call === undefined
        ? 'tool result' : opencodeActionLineFor(call.name, call.input),
      text,
    };
  };

  const items: FoldItem[] = [];
  for (const message of span) {
    if (message.role === 'user') {
      if (isAdapterReceipt(message)) continue;
      const text = textOfContent(contentOf(message));
      if (text.trim() === '') continue;
      if (isFoldedMessage(message)) items.push({ kind: 'folded', text: foldedBodyOf(text) });
      else items.push({ kind: 'user', text });
      continue;
    }

    if (message.role === 'tool') {
      // A kept result is carried at its own part, never as a tool row.
      for (const part of contentOf(message)) {
        if (!isToolResultPart(part) || skillCallIds.has(part.id)) continue;
        const item = resultItemOf(part.id);
        if (item !== null) items.push(item);
      }
      continue;
    }

    if (message.role !== 'assistant') continue;
    for (const part of contentOf(message)) {
      if (part.type === 'reasoning') {
        const text = part['text'];
        if (typeof text === 'string' && text.trim() !== '') {
          items.push({ kind: 'reasoning', text });
        }
        continue;
      }
      if (part.type === 'tool-result') {
        // Inline results sit at their own position in the content order.
        if (!isToolResultPart(part) || skillCallIds.has(part.id)) continue;
        const item = resultItemOf(part.id);
        if (item !== null) items.push(item);
        continue;
      }
      if (part.type !== 'tool-call') continue;
      const toolName = part['name'];
      if (typeof toolName !== 'string') continue;
      const rawId = part['id'];
      const callId = typeof rawId === 'string' && rawId.length > 0 ? rawId : null;
      if (toolName === 'skill' && callId !== null) {
        skillCallIds.add(callId);
        const result = resultParts.get(callId);
        if (result !== undefined && !opencodeIsErrorResult(result)) {
          const resultText = toolResultText(result);
          if (resultText.trim() !== '' && !isReceiptText(resultText)) {
            const args = parseToolArgs(part['input']);
            const skillName = (args !== null ? stringField(args, 'name', 'skill') : null) ?? 'skill';
            items.push({ kind: 'skill', name: skillName, text: resultText });
            continue;
          }
        }
        // ADR-0102 decision 2 / ISSUE-1005: a skill whose body is pruned,
        // blank, an error or missing is this mount's stub and nothing else.
        // The kept-arguments branch below never runs for it, so a forgotten
        // skill's raw argument payload cannot come back through the fold.
        items.push({ kind: 'action', line: opencodeActionLineFor(toolName, part['input']) });
        continue;
      }
      // ADR-0101: a kept arguments unit is carried verbatim, never reduced to
      // an action stub. A receipt marker is a removal, so it keeps the stub.
      if (callId !== null && isKept('args', callId)) {
        const args = parseToolArgs(part['input']);
        const raw = args === null ? undefined : JSON.stringify(part['input']);
        if (raw !== undefined && raw !== '') {
          items.push({
            kind: 'kept',
            label: `arguments of ${opencodeActionLineFor(toolName, part['input'])}`,
            text: raw,
          });
          continue;
        }
      }
      // A kept result is carried at its own part; the call site emits no stub.
      if (callId !== null && keptResultTextOf(callId) !== null) continue;
      items.push({ kind: 'action', line: opencodeActionLineFor(toolName, part['input']) });
    }
  }

  let reasoning = 0;
  let user = 0;
  let skill = 0;
  let folded = 0;
  let action = 0;
  let kept = 0;
  for (const item of items) {
    switch (item.kind) {
      case 'reasoning': reasoning += 1; break;
      case 'user': user += 1; break;
      case 'skill': skill += 1; break;
      case 'folded': folded += 1; break;
      case 'action': action += 1; break;
      case 'kept': kept += 1; break;
    }
  }

  return {
    text: renderFoldedContext(items),
    counts: { reasoning, user, skill, folded, action, kept },
  };
}