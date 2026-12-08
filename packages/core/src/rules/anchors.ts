/**
 * Line anchors: the deterministic numbering aid the bulk prune carries over each
 * table row (ISSUE-058 chunk AN-2; ADR-0022 §5–§8). The mechanics are the
 * binding design at `docs/plans/2026-10-26-anchor/design.md`; this module
 * implements that file and decides nothing new.
 *
 * One anchor names a line's 1-based number out of the result's total `N`, and
 * closes with the tail of that line's content:
 *
 *     line 67 of 201 ends with "148 rows to /var/log/app/ingest.jsonl"
 *
 * One unit per row, so each row states its own total.
 *
 * A blank band of two or more lines is stated plainly instead of quoting a
 * far-away line:
 *
 *     lines 64–67 are blank
 *
 * The tail and not the start, because tool output repeats path prefixes and
 * timestamps on nearly every line; only the end distinguishes one line from its
 * neighbours. Because the anchor is a pure function of the bytes, a replay
 * reproduces the same text with no seed to record.
 *
 * A body that is exactly one line has no second line position to place a second
 * quote at, so ADR-0080 gives it its own entry point: the two quotes of a
 * tabled row come from two byte shares of that one line, and both read
 * `line 1 of 1 ends with "..."`. The fallbacks are the existing ones.
 *
 * Five functions, one rule each:
 *
 * - `quoteLineTail` is the ONE quoting routine: trim the tail, take the last
 *   whole words under the caps, and answer `""` when nothing quotable is left.
 * - `quoteLineEndingAt` is the same routine at a byte offset inside the line:
 *   ADR-0080's second entry point, never a second set of fallbacks.
 * - `oneLineAnchors` is the one-line body's row pair: the two byte shares, each
 *   rendered in the same format with `N = 1`, never de-duplicated.
 * - `anchorsAt` is the ONE fallback-and-render core: one anchor per 1-based
 *   position a seam supplies, with the band notice, the nearest earlier
 *   quotable line, and omission.
 *
 * Pure and total on transcript data: same lines give the same anchors; no I/O,
 * clock, randomness or environment; blank bodies and odd lines return values,
 * never throw. A non-array argument is a caller bug.
 */

import { fromBytes, toBytes } from "../util/bytes.js";

/** Longest quoted span, in words: the last up to six whole words. */
export const ANCHOR_QUOTE_MAX_WORDS = 6;

/** Longest quoted span, in code points; leading words are dropped until it holds. */
export const ANCHOR_QUOTE_MAX_CODE_POINTS = 40;

/** A line with no whitespace quotes its last this many code points. */
export const ANCHOR_NO_SPACE_TAIL_CODE_POINTS = 30;

/** Shorter than this, a quote identifies nothing, so no quote ships. */
export const ANCHOR_QUOTE_MIN_CODE_POINTS = 3;

/** The fewest quoted lines a tabled entry row shows (ADR-0042 Decision 2). */
export const ENTRY_ASK_MIN_QUOTE_LINES = 2;

const SPACE = /\s/u;

/**
 * The ONE whitespace set, serving trimming, word splitting and the blank test,
 * so the three can never disagree: every code point `/\s/u` matches, plus every
 * C0 and C1 control code point, nothing else.
 */
function isAnchorWhitespace(codePoint: number): boolean {
  if (codePoint <= 0x1f) return true;
  if (codePoint >= 0x7f && codePoint <= 0x9f) return true;
  return SPACE.test(String.fromCodePoint(codePoint));
}

/** True when every code point of the line is whitespace, including empty. */
function isBlankLine(line: string): boolean {
  for (const point of line) {
    if (!isAnchorWhitespace(point.codePointAt(0) ?? 0)) return false;
  }
  return true;
}

/** R1: drop every trailing whitespace code point; a CRLF line loses its CR here. */
function trimTail(line: string): string {
  let end = line.length;
  while (end > 0) {
    const unit = line.charCodeAt(end - 1);
    // Every whitespace code point is BMP and below the surrogate range, so a
    // surrogate tail belongs to a non-whitespace code point and stops the trim.
    if (unit >= 0xd800 && unit <= 0xdfff) break;
    if (!isAnchorWhitespace(unit)) break;
    end -= 1;
  }
  return end === line.length ? line : line.slice(0, end);
}

/** R2: maximal runs of non-whitespace code points, in order. */
function splitWords(line: string): string[] {
  const words: string[] = [];
  let current = "";
  for (const point of line) {
    if (isAnchorWhitespace(point.codePointAt(0) ?? 0)) {
      if (current.length > 0) {
        words.push(current);
        current = "";
      }
    } else {
      current += point;
    }
  }
  if (current.length > 0) words.push(current);
  return words;
}

/** Length in code points, never UTF-16 units, so a surrogate pair counts once. */
function codePointLength(value: string): number {
  return Array.from(value).length;
}

/**
 * The code-point-safe tail: the last `count` code points, or the whole value
 * when it is not longer. `Array.from` walks code points, so a CJK character and
 * an emoji each count once and a surrogate pair is never split.
 */
export function tailCodePoints(value: string, count: number): string {
  if (!Number.isSafeInteger(count) || count <= 0) return "";
  const points = Array.from(value);
  return points.length <= count ? value : points.slice(-count).join("");
}

/** R4: a quote under three code points identifies nothing. */
function quotable(quote: string): string {
  return codePointLength(quote) < ANCHOR_QUOTE_MIN_CODE_POINTS ? "" : quote;
}

/**
 * The tail of one line, ready to paste inside an anchor's double quotes.
 * `""` means "nothing quotable on this line".
 *
 * R1 trims trailing whitespace; R2 takes the last up to six whole words joined
 * by one ASCII space and drops leading words while the quote exceeds forty code
 * points, never dropping the last word; R3 answers a line that is one unbroken
 * word with its last thirty code points; R4 refuses a quote under three code
 * points. An inner `"` stays verbatim — the quote is never escaped.
 */
export function quoteLineTail(line: string): string {
  const trimmed = trimTail(line);
  if (trimmed.length === 0) return "";
  const words = splitWords(trimmed);
  const last = words[words.length - 1];
  if (last === undefined) return "";
  if (words.length === 1) {
    return quotable(tailCodePoints(last, ANCHOR_NO_SPACE_TAIL_CODE_POINTS));
  }

  let first = Math.max(0, words.length - ANCHOR_QUOTE_MAX_WORDS);
  let quote = words.slice(first).join(" ");
  while (first < words.length - 1 && codePointLength(quote) > ANCHOR_QUOTE_MAX_CODE_POINTS) {
    first += 1;
    quote = words.slice(first).join(" ");
  }
  if (first === words.length - 1 && codePointLength(quote) > ANCHOR_QUOTE_MAX_CODE_POINTS) {
    quote = tailCodePoints(quote, ANCHOR_NO_SPACE_TAIL_CODE_POINTS);
  }
  return quotable(quote);
}

/**
 * R5 (ADR-0080): the line's own bytes through the byte at `byteOffset`, cut on
 * a character boundary. A share that falls inside a UTF-8 sequence keeps every
 * whole character before it and never half a character; an offset at or past
 * the last byte is the whole line, and a non-finite or negative one is `""`.
 */
function prefixEndingAtByte(line: string, byteOffset: number): string {
  if (!Number.isFinite(byteOffset) || byteOffset < 0) return "";
  const bytes = toBytes(line);
  if (bytes.byteLength === 0) return "";
  // `+ 1` because the byte AT the offset is the quote's last one (the share is
  // read the same way the line placement reads it, `lineHoldingByte`).
  let end = Math.min(Math.trunc(byteOffset) + 1, bytes.byteLength);
  // A UTF-8 continuation byte (0x80–0xBF) opens no character: step back to the
  // lead byte of the character the offset fell inside.
  while (end > 0 && end < bytes.byteLength) {
    const next = bytes[end];
    if (next === undefined || next < 0x80 || next > 0xbf) break;
    end -= 1;
  }
  return end === bytes.byteLength ? line : fromBytes(bytes.subarray(0, end));
}

/**
 * The tail of one line as it stands at a byte offset inside it (ADR-0080
 * Decision 1): `quoteLineTail` applied to the line's own bytes through the byte
 * at `byteOffset` instead of the whole line. It is the second entry point and
 * not a second rule — every fallback (the trim, the last up to six whole words,
 * the forty-code-point bound, the one-word thirty-code-point tail, the
 * three-code-point refusal) is `quoteLineTail`'s.
 *
 * `""` means "nothing quotable through that byte". A word the offset falls
 * inside contributes its prefix only: the quote ends at the offset, and the
 * bytes after it are never read.
 */
export function quoteLineEndingAt(line: string, byteOffset: number): string {
  return quoteLineTail(prefixEndingAtByte(line, byteOffset));
}

/**
 * ADR-0080: the two quotes a one-line body's row shows, both taken from its one
 * line at the given byte shares and both rendered in the existing format with
 * `N = 1`. Each share is placed at
 * `offset = floor(share × byteLength)` clamped to `byteLength − 1` over the
 * LINE's own UTF-8 bytes, and its quote is the last words ending at that offset
 * (`quoteLineEndingAt`). Shares are never de-duplicated, so two identical tails
 * ship two identical lines (Decision 6, the renderer's own rule).
 *
 * A share with no quotable tail contributes no anchor (Decision 6: no fallback
 * fabricates a line or a word); an empty line has none. An invalid share throws
 * `RangeError`, because that is a caller bug, not transcript data.
 */
export function oneLineAnchors(
  line: string,
  byteShares: readonly [number, number],
): string[] {
  const byteLength = toBytes(line).byteLength;
  if (byteLength === 0) return [];
  const anchors: string[] = [];
  for (const share of byteShares) {
    const offset = Math.min(Math.floor(checkedByteShare(share) * byteLength), byteLength - 1);
    const quote = quoteLineEndingAt(line, offset);
    if (quote.length > 0) anchors.push(renderAnchor(1, 1, quote));
  }
  return anchors;
}

/** A finite share in [0, 1]; anything else is a caller bug, not transcript data. */
function checkedByteShare(share: number): number {
  if (!Number.isFinite(share) || share < 0 || share > 1) {
    throw new RangeError(
      `A one-line anchor share must be a finite number in [0, 1], got ${String(share)}.`,
    );
  }
  return share;
}

/** True when one rendered anchor quotes a line's tail rather than naming a blank band. */
function isQuoteAnchor(anchor: string): boolean {
  // The two producers are `renderAnchor` (`line L…ends with "…"`) and
  // `blankBandNotice` (`lines A–B are blank`); the singular/plural opening is
  // what tells them apart, so no third spelling is guessed at here.
  return anchor.startsWith("line ") && anchor.includes(" ends with ");
}

/**
 * How many rendered anchors are quotes. A blank-band notice is a notice, not a
 * quote, and does not count (ADR-0042 Decision 2); order and duplicates are
 * kept, because F4 prints two positions that resolve to one line twice.
 */
export function quoteCountOf(anchors: readonly string[]): number {
  let count = 0;
  for (const anchor of anchors) if (isQuoteAnchor(anchor)) count += 1;
  return count;
}

/** F1: one blank band, stated plainly with its first and last line numbers. */
export function blankBandNotice(firstLine: number, lastLine: number): string {
  return `lines ${String(firstLine)}–${String(lastLine)} are blank`;
}

/**
 * One anchor line: `line L of N ends with "<quote>"`. Every content anchor
 * states the total, because the prune lane reads one unit per row. ASCII, no
 * trailing punctuation.
 */
function renderAnchor(lineNumber: number, lineCount: number, quote: string): string {
  return `line ${String(lineNumber)} of ${String(lineCount)} ends with "${quote}"`;
}

/** One quote per line index, computed at most once per `anchorsAt` call. */
function createQuoteCache(lines: readonly string[]): (index: number) => string {
  const quotes: string[] = [];
  return (index: number): string => {
    const cached = quotes[index];
    if (cached !== undefined) return cached;
    const quote = quoteLineTail(lines[index] ?? "");
    quotes[index] = quote;
    return quote;
  };
}

/**
 * F2's search, amortized: index of the nearest quotable line before a 0-based
 * `before` index, or -1. The table fills forward on demand, so all fallbacks of
 * one call cost one pass over the lines they reach, never one pass each.
 */
function createQuotableLookup(total: number, quoteAt: (index: number) => string): (before: number) => number {
  const nearest: number[] = [];
  let lastQuotable = -1;
  let filled = 0;
  return (before: number): number => {
    const target = Math.min(before, total) - 1;
    if (target < 0) return -1;
    while (filled <= target) {
      if (quoteAt(filled).length > 0) lastQuotable = filled;
      nearest[filled] = lastQuotable;
      filled += 1;
    }
    return nearest[target] ?? -1;
  };
}

/** The maximal blank run containing `index`, as 0-based first and last. */
function blankRunAround(blank: readonly boolean[], index: number): { first: number; last: number } {
  let first = index;
  while (first > 0 && blank[first - 1] === true) first -= 1;
  let last = index;
  while (last < blank.length - 1 && blank[last + 1] === true) last += 1;
  return { first, last };
}

/**
 * One rendered anchor per 1-based position, in the given order, with the
 * fallbacks applied in F1–F4 order:
 *
 * - F1: a blank line inside a run of two or more blank lines yields the band
 *   notice for the whole run, whatever the position.
 * - F2: a lone blank line, or a content line whose quote is `""`, moves to the
 *   nearest earlier line that is content and quotable, showing THAT line's
 *   number, still out of `N`.
 * - F3: no earlier quotable line omits the anchor; nothing is fabricated.
 * - F4: one band ships one notice, at its first position; later positions in
 *   that band are omitted. Quotes are never de-duplicated — two positions that
 *   resolve to the same line both print.
 *
 * A position that is not a safe integer inside `1…N` is ignored, so a seam's
 * clamping bug cannot invent a line. Never throws on transcript data.
 */
export function anchorsAt(
  lines: readonly string[],
  positions: readonly number[],
): string[] {
  const total = lines.length;
  const anchors: string[] = [];
  const noticedBands = new Set<string>();
  const blank = lines.map((line) => isBlankLine(line));
  const quoteAt = createQuoteCache(lines);
  const earlierQuotable = createQuotableLookup(total, quoteAt);

  const fallback = (position: number): string | null => {
    const index = earlierQuotable(position - 1);
    if (index < 0) return null;
    return renderAnchor(index + 1, total, quoteAt(index));
  };

  for (const position of positions) {
    if (!Number.isSafeInteger(position) || position < 1 || position > total) continue;
    const index = position - 1;
    if (blank[index] === true) {
      const band = blankRunAround(blank, index);
      if (band.last - band.first + 1 >= 2) {
        const key = `${String(band.first)}:${String(band.last)}`;
        if (noticedBands.has(key)) continue;
        noticedBands.add(key);
        anchors.push(blankBandNotice(band.first + 1, band.last + 1));
      } else {
        const anchor = fallback(position);
        if (anchor !== null) anchors.push(anchor);
      }
      continue;
    }
    const quote = quoteAt(index);
    if (quote.length > 0) {
      anchors.push(renderAnchor(position, total, quote));
      continue;
    }
    const anchor = fallback(position);
    if (anchor !== null) anchors.push(anchor);
  }
  return anchors;
}
