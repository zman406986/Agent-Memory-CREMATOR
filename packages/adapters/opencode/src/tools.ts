/**
 * The additive tool surface (ISSUE-192; plan §2, §7 C5; ISSUE-300 item 19).
 *
 * 2.4.0 registers a tool through `context.tool.transform(editor => editor.add({
 * name, description, input, output?, execute }))`. `input` is JSON Schema
 * (`Tool.ValueSchema` accepts a plain JsonSchema object), so the adapter's
 * existing `ToolSpec.parameters` is passed through and no schema library is
 * imported. The call and its result are the host's own; nothing here replaces a
 * native read (ADR-0007).
 *
 * The one declared tool now has an execution path. `necromancy` restores an
 * archived unit. The manual `forget` tool is gone (ISSUE-518): this adapter
 * offers no tool that schedules a removal.
 */

import type { NodeId, RecallId, RecallRecord, ToolSpec } from '@cremator/core';
import {
  RECALL_TOOL_DESCRIPTION, canonicalManifestBytes, normalizeRecallId, sha256Sync,
} from '@cremator/core';
import type {
  OpencodeToolContent, OpencodeToolContext, OpencodeToolDefinition,
} from './host.js';

/**
 * The core literal names what the tool does. The adapter appends only what a
 * caller must know to read an answer here: one part comes back as the bytes the
 * ledger archived for it, which for a tool-result unit is the decoded result
 * text the unit was recorded under (the exact text of a text or reasoning part
 * is that part's own text). Several parts come back one entry each and never as
 * a joined body.
 */
const RECALL_TOOL_DESCRIPTION_OPENCODE = RECALL_TOOL_DESCRIPTION
  + ' One part returns the bytes the ledger archived for it, verbatim: for a tool-result unit'
  + ' that is the decoded tool-result text the unit was recorded under, and for a text or'
  + ' reasoning part it is that part\'s exact text. Several'
  + ' parts return one entry each in `parts`, and no field holds a joined body (`text` is null).';

/**
 * The whole answer a recall gives when this version holds no copy for the asked
 * id (ADR-0084 decision 4: "The additive tools catch every failure of a recall
 * … and return `no stored copy` as the tool's text. The call never throws into
 * the host"; the ruling is unqualified and exempts no harness).
 *
 * The words are dsh's own, `src/tools.ts` `RECALL_MISSING_LINE`. Core exports no
 * literal for them, so this adapter holds its own copy of the one sentence and
 * a test pins it: the two harnesses answer the model with the same line.
 */
export const OPENCODE_RECALL_MISSING_LINE = 'no stored copy';

/**
 * The one tool the mount registers. A recall is the restore path; the product
 * never caps its answer or any other result body (ADR-0048), so the tool returns
 * the archived bytes the model asked for.
 */
export const OPENCODE_RECALL_TOOL_NAME = 'necromancy';

/**
 * Deep-freeze a tool spec and every object or array under it (ISSUE-269). The
 * inventory is a module constant a host or a test can reach, and a shallow
 * freeze left `parameters.properties.*` mutable: one caller could change the
 * schema the next host request offered. Recursing is the proof the nested
 * objects are as fixed as the outer one.
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value) as T;
}

/**
 * The additive tool the contract names (`ToolSpec`). Nothing replaces a native
 * read (ADR-0007); it sits beside the host's own tools. The inventory and every
 * nested `parameters` object are deep-frozen (ISSUE-269).
 */
export const OPENCODE_TOOL_SPECS: readonly ToolSpec[] = deepFreeze<readonly ToolSpec[]>([
  { name: 'necromancy',
    description: RECALL_TOOL_DESCRIPTION_OPENCODE,
    parameters: {
      type: 'object',
      properties: { id: { type: 'string',
        description: 'the necromancy id a marker or receipt names; a bare 64-character hex id is accepted too' } },
      required: ['id'], additionalProperties: false,
    } },
]);

/** The two lossless readings a recall part's `text` can carry (ISSUE-1240). */
export type OpencodeRecallEncoding = 'utf-8' | 'base64';

export interface OpencodeRecallPart {
  readonly nodeId: NodeId;
  readonly byteLength: number;
  readonly sha256: string;
  /** How to read `text` back to the archived bytes: UTF-8 text or base64. */
  readonly encoding: OpencodeRecallEncoding;
  readonly text: string;
}

/**
 * A restored record, one part at a time. Each entry carries that part's
 * `nodeId`, `sha256`, `byteLength` and its exact archived bytes (`encoding:
 * 'utf-8'` when they are UTF-8 text, otherwise `encoding: 'base64'` with the
 * same bytes encoded); no entry spans two parts. For a tool-result unit those
 * bytes are the decoded result text; for a text or reasoning part they
 * are the part's own text. `text` repeats the body only when the record has
 * exactly one part that is UTF-8 text and is `null` otherwise, so nothing
 * returned ever claims bytes no single part held (ADR-0003), and no decoding
 * ever spends a stored copy (ISSUE-1240).
 */
export interface OpencodeRecallOutput {
  readonly recallId: RecallId;
  readonly text: string | null;
  readonly byteLength: number;
  readonly parts: readonly OpencodeRecallPart[];
}

/**
 * One part's bytes as the answer carries them, byte-exact either way (ISSUE-1240).
 *
 * The strict UTF-8 reader throws instead of substituting a character, so a
 * binary part, a UTF-16 file or a broken sequence is carried as base64 rather
 * than reported as a missing copy. `ignoreBOM` keeps a leading U+FEFF in the
 * text, so the UTF-8 reading re-encodes to the same bytes.
 */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function partAnswerText(
  bytes: Uint8Array,
): { readonly encoding: OpencodeRecallEncoding; readonly text: string } {
  try {
    return { encoding: 'utf-8', text: strictUtf8.decode(bytes) };
  } catch {
    return { encoding: 'base64', text: Buffer.from(bytes).toString('base64') };
  }
}

/**
 * Delegates verification to the core ledger (`ledger.recall` proves the manifest
 * hash, every body and every removed span) and checks only that the record it
 * received is the one asked for: the requested id and the manifest-derived id
 * must name the same archive. Nothing here throws on the bytes: UTF-8 is read
 * strictly and any other bytes are carried as base64, so a model never reads a
 * replacement character and never loses a stored copy (ISSUE-1240).
 *
 * **The mount's own byte proof (ISSUE-269).** The record's id and manifest hash
 * are hash facts over the manifest, not over the bodies: a same-length
 * substitution of `part.bytes` keeps both intact. Every part is therefore
 * re-hashed here and must equal the archived `source.sha256` (and its length
 * must equal `source.byteLength`); a mismatch throws before any text is
 * returned. The `sha256` this function reports is the recomputed digest, so a
 * payload can never claim a hash its bytes do not have.
 */
export function recallText(record: RecallRecord, expected: RecallId): OpencodeRecallOutput {
  const manifestSha = sha256Sync(canonicalManifestBytes(record.manifest));
  if (record.id !== expected || record.id !== `recall:sha256:${manifestSha}`
    || record.manifestSha256 !== manifestSha) {
    throw new Error('recall returned a record that is not the requested archive');
  }
  const parts = record.parts.map((part) => {
    const sha256 = sha256Sync(part.bytes);
    if (sha256 !== part.source.sha256 || part.bytes.length !== part.source.byteLength) {
      throw new Error('recall returned a part whose bytes do not match its archived source');
    }
    return { nodeId: part.source.nodeId,
      byteLength: part.bytes.length, sha256, ...partAnswerText(part.bytes) };
  });
  // Per-part restore: a join would hand back bytes that belong to no single
  // part, so `text` is populated only when there is exactly one body to name,
  // and that body is UTF-8 text.
  const single = parts.length === 1 ? parts[0] : undefined;
  const only = single !== undefined && single.encoding === 'utf-8' ? single.text : undefined;
  return { recallId: record.id, text: only ?? null,
    byteLength: parts.reduce((sum, part) => sum + part.byteLength, 0), parts };
}

/**
 * The one string the host's tool result carries. A single-part record is
 * returned as its archived bytes, so a model reads exactly what the ledger
 * banked: a tool-result unit's decoded result text, or a
 * text/reasoning part's own text. A multi-part record has no single body, so it
 * is returned as JSON naming each part separately — never a join (ADR-0003).
 * Each part names its `encoding`, so a base64 body is read back to the same
 * bytes rather than mistaken for text (ISSUE-1240).
 */
export function recallOutputText(output: OpencodeRecallOutput): string {
  return output.text ?? JSON.stringify({ recallId: output.recallId, text: null,
    byteLength: output.byteLength, parts: output.parts });
}

/**
 * The delimited notice a recall answer adds when a durable tier record proves
 * the unit's span is covered (ADR-0012 decision 2). It names the covering
 * record and states that the bytes are returned unchanged, so a model reads
 * the notice as an annotation, never as part of the restored bytes.
 */
export function recallCoverageNotice(
  kind: 'tier-2 fold' | 'tier-3 summary', recordId: string,
): string {
  return `[cremator-coverage v1] the unit this recall id names is inside the span a durable `
    + `${kind} covers (record ${recordId}). The archived bytes are returned unchanged; coverage `
    + `narrows the restorability guarantee, never the recall path.`;
}

/**
 * The host content of one recall answer. The archived answer is its own text
 * block, and, when a durable record proves coverage, the delimited notice is a
 * second block — the restored block stays the archived bytes. With no notice
 * the content is the one string every earlier answer carried, byte-identical.
 */
export function recallAnswerContent(
  output: OpencodeRecallOutput, notice: string | null,
): string | readonly OpencodeToolContent[] {
  const body = recallOutputText(output);
  return notice === null ? body : [{ type: 'text', text: body }, { type: 'text', text: notice }];
}

/** What the adapter can answer today. */
export interface OpencodeToolSources {
  /**
   * The caller's own session id from the host tool context, or `null` when the
   * context named none (ISSUE-522). It is threaded through, never remembered:
   * the handler refuses an ambiguous multi-session host by name.
   */
  readonly recall: (id: RecallId, sessionId: string | null) => Promise<RecallRecord>;
  /**
   * The delimited coverage notice a durable tier record adds to this recall
   * (ADR-0012 decision 2), or null when no record this mount holds proves
   * coverage. Read after the recall resolved its session; a source that keeps
   * no durable record omits it, and the answer is the one string it always was.
   */
  readonly coverageNotice?: (id: RecallId, sessionId: string | null) => string | null;
}

/**
 * The session the host's tool context names, or `null` (ISSUE-522). A context
 * with no usable id is `null`, and the handler refuses an ambiguous host rather
 * than acting on a guessed session.
 */
function contextSessionId(context: OpencodeToolContext | undefined): string | null {
  const id = context?.sessionID;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * The stated id in its one canonical spelling. The model may write the receipt
 * form, `sha256:<hex>`, or the bare hex; core's reader accepts exactly those
 * three and refuses every other spelling with the ledger's own `not-found`.
 */
function recallIdArg(input: unknown): RecallId {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('recall expects an object with an id');
  }
  const id = (input as Record<string, unknown>)['id'];
  if (typeof id !== 'string' || id.length === 0) throw new Error('recall expects a non-empty id');
  return normalizeRecallId(id);
}

/**
 * The one tool 2.4.0's editor receives. `execute` returns `{content}`: the host
 * wraps it into the model's tool result, and a record that failed its id check
 * never reaches the model. A recall this version holds no copy for answers
 * `no stored copy` as that content (`OPENCODE_RECALL_MISSING_LINE`, ADR-0084
 * decision 4) and never throws into the host. A malformed argument still refuses
 * by name (the id check above; the model's own error, the split
 * `src/forget-tool.ts` draws for its tool), and a record whose bytes fail their
 * own hash proof still throws: a broken payload is not an absent copy.
 *
 * `options.codemode: false` is what makes the tool visible by name. The host
 * splits registered tools: exactly `false` is a direct entry in the request's
 * tool table, anything else joins the code-mode catalog behind the `execute`
 * tool. Without it `editor.add` still succeeds (`editor.list()` shows the tool)
 * and the request never names it.
 */
export function createOpencodeTool(sources: OpencodeToolSources): OpencodeToolDefinition {
  const recallSpec = OPENCODE_TOOL_SPECS.find(spec => spec.name === OPENCODE_RECALL_TOOL_NAME);
  if (recallSpec === undefined) throw new Error('The recall spec left the inventory');
  return Object.freeze({
    name: OPENCODE_RECALL_TOOL_NAME,
    description: recallSpec.description,
    // The clone keeps the spec's own bytes, and the deep freeze makes the host's
    // copy immutable to the same depth as the inventory (ISSUE-269).
    input: deepFreeze(structuredClone(recallSpec.parameters)),
    options: Object.freeze({ codemode: false }),
    execute: async (input: unknown, context: OpencodeToolContext) => {
      const id = recallIdArg(input);
      const sessionId = contextSessionId(context);
      let record: RecallRecord;
      try {
        record = await sources.recall(id, sessionId);
      } catch {
        // ADR-0084 decision 4: every failure of the read this adapter can see —
        // an unknown id, a missing blob, a session with no backup open, no live
        // session, an ambiguous multi-session host — is the one line, so the
        // step continues and nothing throws into the host.
        return { content: OPENCODE_RECALL_MISSING_LINE };
      }
      const output = recallText(record, id);
      // ADR-0012 decision 2: coverage is read after the recall resolved its
      // session, and only a durable record proves it.
      const notice = sources.coverageNotice?.(id, sessionId) ?? null;
      return { content: recallAnswerContent(output, notice) };
    },
  });
}

/** The specs the contract declares, in a stable order, for adapters to advertise. */
export function opencodeToolSpecs(): readonly ToolSpec[] {
  return OPENCODE_TOOL_SPECS.map(spec => deepFreeze<ToolSpec>({
    ...spec, parameters: structuredClone(spec.parameters),
  }));
}
