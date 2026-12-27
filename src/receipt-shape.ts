import { REMOVED_MARKER } from '@cremator/core';

const RECEIPT_LINE = /^\[not retained\] .+(?: · necromancy recall:sha256:[0-9a-f]{64})?$/u;
const CHECKPOINT_HEADER = /^\[checkpoint [^\]]*\]$/u;

export const RECEIPT_LINE_PREFIX = '[not retained] ';

function isTombstoneLine(line: string): boolean {
  return line.includes(RECEIPT_LINE_PREFIX) || line.trim() === REMOVED_MARKER;
}

/** Drops every tombstone line and a checkpoint header the drop leaves empty. */
export function withoutTombstoneLines(text: string): string {
  const lines = text.split('\n');
  if (!lines.some(isTombstoneLine)) return text;
  const rest = lines.filter(line => !isTombstoneLine(line));
  const kept: string[] = [];
  let emptyBelow = true;
  let droppedHeader = false;
  for (let index = rest.length - 1; index >= 0; index -= 1) {
    const line = rest[index] ?? '';
    if (CHECKPOINT_HEADER.test(line) && emptyBelow) {
      droppedHeader = true;
      continue;
    }
    if (droppedHeader && line === '') {
      droppedHeader = false;
      continue;
    }
    droppedHeader = false;
    kept.push(line);
    emptyBelow = line === '';
  }
  return kept.reverse().join('\n');
}

export function isReceiptShapeText(text: string): boolean {
  const lines = text.split('\n');
  while (lines.length > 0 && (lines[lines.length - 1] ?? '') === '') lines.pop();
  if (lines.length !== 1) return false;
  const line = (lines[0] ?? '').endsWith('\r') ? (lines[0] ?? '').slice(0, -1) : lines[0] ?? '';
  return line === REMOVED_MARKER || RECEIPT_LINE.test(line);
}
