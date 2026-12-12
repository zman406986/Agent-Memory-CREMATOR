/**
 * The durable proof a recall answer carries when a later fold or summary
 * covers the recalled unit (ISSUE-1315; ADR-0095 decision 7, ADR-0012
 * decision 2).
 *
 * dsh keeps no separate tier record. What survives a restart is the session's
 * own append-only log: a T1 removal leaves its receipt where the unit stood
 * (`[not retained] ... necromancy recall:sha256:<hex>`), and a T2 fold or T3
 * summary leaves the row that shadowed the span, with the shadowed seqs on it
 * (`compaction/summary` and `compaction/prune` both carry `shadowedSeqs` and
 * `shadowedRange`). The covering record is therefore read from that same log,
 * which is why a mount that has never seen the splice — a restart — answers
 * the same coverage notice as the mount that ran it.
 *
 * The walk answers nothing when either half is missing: a unit with no receipt
 * in the log has no known seq, and no fold or summary row covering that seq
 * means uncovered. Every read here is fail-open; a log this build cannot walk
 * leaves the recall answer unchanged, never absent.
 */
import type { RecallId } from '@cremator/core';
import { RECEIPT_LINE_PREFIX } from './receipt-shape.js';
import type { DshMountEvent, DshMountSession } from './plugin.js';
import type { DshRecallCovering } from './tools.js';

/** One covering row's facts, read off the log. */
interface CoveringRow {
  readonly kind: DshRecallCovering['kind'];
  readonly seq: number;
  readonly shadowedSeqs: readonly number[];
  readonly range: { readonly start: number; readonly end: number } | null;
  readonly compactionId: string | null;
}

/**
 * The row's visible text: every \`text\` string its data carries, under \`content\`
 * (the surface message) or under \`message\` (an event that wraps one). The
 * product's own shapes are what is matched, so a receipt or summary tag is read
 * from the text the model could read, never from JSON punctuation. Fail-open:
 * data this build cannot walk answers the empty string.
 */
function visibleTextOf(data: unknown): string {
  const pieces: string[] = [];
  const collect = (value: unknown, depth: number): void => {
    if (depth > 8) return;
    if (typeof value === 'string') { pieces.push(value); return; }
    if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const row = value as Record<string, unknown>;
    if (typeof row['text'] === 'string') pieces.push(row['text']);
    collect(row['content'], depth + 1);
    collect(row['message'], depth + 1);
  };
  collect(data, 0);
  return pieces.join('\n');
}

/**
 * Whether this event is the row that names the id: a receipt line (the unit's
 * live form after a T1 removal) or a removal marker (the in-place form a
 * removable block leaves). Both are product-written shapes, so a model's own
 * text that happens to quote the id is not evidence.
 */
function namesIdOf(event: DshMountEvent, id: RecallId): boolean {
  const text = visibleTextOf(event.data);
  // A receipt line names the id after the tool's name; a removal marker writes
  // the same id under `recall`. Both are checked with their product-written
  // surroundings, so a model that merely quotes the id proves nothing
  // (ISSUE-1315: a false "covered" would be worse than no notice).
  if (text.includes(RECEIPT_LINE_PREFIX) && text.includes(`necromancy ${id}`)) return true;
  return text.includes('"cremator":"removed"') && text.includes(id);
}

/** Whether this value is a JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A non-empty list of seqs, or null when the field is not one. */
function seqsOf(value: unknown): readonly number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.every(seq => typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0)
    ? value as number[] : null;
}

/** A `{start, end}` pair of log seqs, or null when the field is not one. */
function rangeOf(value: unknown): CoveringRow['range'] {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as { readonly start?: unknown; readonly end?: unknown };
  return typeof row.start === 'number' && Number.isSafeInteger(row.start)
    && typeof row.end === 'number' && Number.isSafeInteger(row.end)
    ? { start: row.start, end: row.end } : null;
}

/**
 * The covering row this event carries, or null when it is any other row. Only
 * the two splice rows count: `compaction/summary` is the T2 fold's own row and
 * `compaction/prune` is the T3 summary's price row, and both name the seqs they
 * shadowed. Each is recognised by the product's own tag as well, so a host
 * compaction row this build did not write never becomes a covering record.
 */
function coveringRowOf(event: DshMountEvent): CoveringRow | null {
  const data = typeof event.data === 'object' && event.data !== null
    ? event.data as Record<string, unknown> : {};
  // Only the product's own rows count. A tier-2 fold writes the host's summary
  // row with CREMATOR as its provider, and a tier-3 summary writes the price
  // row with its own byte facts; the host's native compaction and its native
  // tool-result prune write neither, so their rows prove no CREMATOR coverage.
  const kind: DshRecallCovering['kind'] | null =
    event.type === 'compaction/summary' && data['provider'] === 'cremator'
      ? 'tier-2 fold'
      : event.type === 'compaction/prune' && isRecord(data['racoonsBytes'])
        && data['racoonsBytes']['action'] === 'summary' ? 'tier-3 summary' : null;
  if (kind === null) return null;
  const shadowedSeqs = seqsOf(data['shadowedSeqs']);
  if (shadowedSeqs === null) return null;
  const compactionId = data['compactionId'];
  return { kind, seq: event.seq, shadowedSeqs, range: rangeOf(data['shadowedRange']),
    compactionId: typeof compactionId === 'string' && compactionId.length > 0
      ? compactionId : null };
}

/**
 * Every seq this row's span holds: the seqs the row names, and the range it
 * replaced. A receipt sits at a surface seq inside the replaced range, so the
 * two readings agree; reading both keeps a row written before either field was
 * complete from hiding a covered unit.
 */
function spanSeqsOf(row: CoveringRow): readonly number[] {
  const seqs = new Set<number>(row.shadowedSeqs);
  if (row.range !== null) {
    for (let seq = row.range.start; seq <= row.range.end; seq += 1) seqs.add(seq);
  }
  return [...seqs];
}

/**
 * The part number the T3 replacement just after this price row wrote, or null.
 * The summary's own text opens with `<cremator-summary part="<k>">`, which is
 * the only id a summary record carries.
 */
function summaryPartOf(session: DshMountSession, length: number,
  rowSeq: number): number | null {
  for (let seq = rowSeq + 1; seq < length; seq += 1) {
    const event = session.eventAt?.(seq);
    if (event === undefined || event.type !== 'user/message') continue;
    const match = /<cremator-summary\s+part="(\d+)">/u.exec(visibleTextOf(event.data));
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return null;
}

/**
 * The durable covering record for one recall id, or null when the log proves
 * none (ISSUE-1315). The newest covering row wins, because that is the record
 * the transcript the model is reading was built from.
 */
export function recallCoveringOf(session: DshMountSession, id: RecallId): DshRecallCovering | null {
  try {
    const length = typeof session.seq === 'number' && Number.isSafeInteger(session.seq)
      && session.seq > 0 ? session.seq : 0;
    if (length === 0) return null;
    // One metadata pass, then only the shadowed spans are read for text: a
    // recall over a long session pays for the fold rows, not for every row.
    const rows: CoveringRow[] = [];
    for (let seq = 0; seq < length; seq += 1) {
      const event = session.eventAt?.(seq);
      if (event === undefined) continue;
      const row = coveringRowOf(event);
      if (row !== null) rows.push(row);
    }
    // The newest covering row wins, because that is the record the transcript
    // the model is reading was built from.
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row === undefined) continue;
      const holdsUnit = spanSeqsOf(row).some(seq => {
        const event = session.eventAt?.(seq);
        return event !== undefined && namesIdOf(event, id);
      });
      if (!holdsUnit) continue;
      if (row.kind === 'tier-2 fold') {
        return { kind: row.kind,
          recordId: row.compactionId ?? `compaction/summary@${String(row.seq)}` };
      }
      const part = summaryPartOf(session, length, row.seq);
      return { kind: row.kind, recordId: part === null
        ? `compaction/prune@${String(row.seq)}` : `cremator-summary:part:${String(part)}` };
    }
    return null;
  } catch {
    // Fail-open: an unreadable log is no proof, never a refused recall.
    return null;
  }
}