/**
 * The count of a folded chat (ADR-0129 decision 5).
 *
 * After the tier-2 fold is written, the hijack needs one number at once: how
 * many tokens the chat the next request will carry holds — the fold text, the
 * kept tail, the system prompt and the tool schemas. The provider's figure is
 * the only exact one and arrives only after a request. The host's own meter
 * (`tokenMeter.measure`) is local, but after a fold it is the last billed usage
 * plus the change of the surface priced at four characters per token: on the
 * seven folds of the 2026-12-09 campaign it read 124,236 to 151,801 where the
 * next billed reading was 46,916 to 103,114.
 *
 * So this module counts what is kept directly. Every row on the surface is read
 * through the host's own message projection (`deriveEventMessage`) and priced
 * by its kind, one fixed density per kind, plus the tool schemas of the last
 * request header and a framing cost per row. Nothing is subtracted from an
 * older reading.
 *
 * The densities were fitted on 2026-12-09 on the 3,689 requests of the three dsh
 * sessions of that day's second campaign (deepseek-flash, 18 tools, a 400,000
 * window): a least-squares fit with no negative density of each request's billed
 * prompt tokens on its characters by kind. The first request after each of the
 * seven folds was left out of the fit. On those seven the count erred by -4.0
 * to +1.2 percent, and by less than 9.6 percent on 19 of every 20 requests made
 * after a fold. They describe one model's tokenizer: another model needs its
 * own fit before the count decides a paid call there.
 */

/**
 * The structural slice of a dsh session the count reads. The mount's own
 * `DshMountSession` satisfies it; a fake supplies the same four members.
 */
export interface FoldedChatSession {
  readonly surface?: { readonly nodes?: readonly number[] } | null;
  eventAt?(seq: number): unknown;
  /** The host's own message projection of one event (`deriveEventMessage`). */
  deriveEventMessage?(event: unknown): unknown;
  /** The last request header; its `tools` are the schemas every request carries. */
  requestHeader?(): { readonly tools?: readonly unknown[] } | undefined;
}

/** The characters the count priced, by kind, and the rows it priced them in. */
export interface FoldedChatChars {
  /** Prose: the system prompt, user text (the fold text and a summary too) and assistant text. */
  readonly text: number;
  /** Assistant reasoning blocks. */
  readonly reasoning: number;
  /** Tool-call names and arguments. */
  readonly call: number;
  /** Tool-result text. */
  readonly result: number;
  /** Any other content block, by its serialized length. */
  readonly other: number;
  /** The tool schemas of the last request header, by their serialized length. */
  readonly tools: number;
  /** The rows on the surface that project to a message. */
  readonly messages: number;
}

/** Why no count could be taken. */
export type FoldedChatCountRefusal =
  | 'no-surface'
  | 'no-event-read'
  | 'no-request-header'
  | 'threw';

export type FoldedChatCount =
  | { readonly ok: true; readonly tokens: number; readonly chars: FoldedChatChars }
  | { readonly ok: false; readonly reason: FoldedChatCountRefusal; readonly detail?: string };

/** A kind of text and the characters one of its tokens takes (fitted, see the header). */
export interface FoldedChatKind {
  readonly key: 'text' | 'reasoning' | 'call' | 'result' | 'other' | 'tools';
  readonly charsPerToken: number;
}

/**
 * The fitted densities, rounded to two significant figures. The host's own is
 * four characters per token for every kind; the fit keeps it for prose and
 * moves the rest.
 */
export const FOLDED_CHAT_KINDS: readonly FoldedChatKind[] = [
  { key: 'text', charsPerToken: 4.1 },
  { key: 'reasoning', charsPerToken: 6.3 },
  { key: 'call', charsPerToken: 1.9 },
  { key: 'result', charsPerToken: 3.2 },
  { key: 'other', charsPerToken: 1.9 },
  { key: 'tools', charsPerToken: 2.6 },
];

/** The framing one row costs whatever its kind (role, wrappers, ids). */
export const FOLDED_CHAT_TOKENS_PER_MESSAGE = 30;

/**
 * The band around the tier-3 line inside which the count decides nothing. It is
 * a share of the line: 10 percent is 16,000 on a 400,000 window. The count's
 * measured error was at most 4.0 percent on the seven folds it was never fitted
 * on and at most 6.5 percent when the densities were fitted without the fold's
 * own run; inside the band the next boundary's billed reading decides.
 */
export const FOLDED_CHAT_BAND_SHARE = 0.1;

/** What a count says next to the tier-3 line. */
export type FoldedChatVerdict = 'over' | 'within-band' | 'under';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lengthOf(value: unknown): number {
  return typeof value === 'string' ? value.length : JSON.stringify(value)?.length ?? 0;
}

function emptyChars(): Record<keyof FoldedChatChars, number> {
  return { text: 0, reasoning: 0, call: 0, result: 0, other: 0, tools: 0, messages: 0 };
}

/**
 * Count the chat the next request will carry: every row on the session's
 * surface plus the tool schemas. Each row is priced by its kind; the answer is
 * a local count, never a reading the host billed. `ok: false` names why: no
 * surface, no way to read an event, no request header, or a session seam that
 * threw.
 */
export function countFoldedChat(session: FoldedChatSession): FoldedChatCount {
  const nodes = session.surface?.nodes;
  if (!Array.isArray(nodes)) return { ok: false, reason: 'no-surface' };
  if (typeof session.eventAt !== 'function' || typeof session.deriveEventMessage !== 'function') {
    return { ok: false, reason: 'no-event-read' };
  }
  const header = session.requestHeader?.();
  if (!isRecord(header) || !Array.isArray(header['tools'])) {
    return { ok: false, reason: 'no-request-header' };
  }
  const chars = emptyChars();
  try {
    chars.tools = JSON.stringify(header['tools'])?.length ?? 0;
    for (const seq of nodes) {
      const message = session.deriveEventMessage?.(session.eventAt?.(seq));
      if (!isRecord(message) || !Array.isArray(message['content'])) continue;
      chars.messages += 1;
      const role = message['role'];
      for (const block of message['content'] as readonly unknown[]) {
        if (!isRecord(block)) { chars.other += lengthOf(block); continue; }
        const type = block['type'];
        if (type === 'text' && typeof block['text'] === 'string') {
          if (role === 'tool') chars.result += block['text'].length;
          else chars.text += block['text'].length;
        } else if (type === 'reasoning') {
          chars.reasoning += lengthOf(block['text']);
        } else if (type === 'tool-call') {
          chars.call += lengthOf(block['name']) + lengthOf(block['arguments']);
        } else {
          chars.other += lengthOf(block);
        }
      }
    }
  } catch (error) {
    return { ok: false, reason: 'threw',
      detail: error instanceof Error ? error.message : String(error) };
  }
  const tokens = FOLDED_CHAT_KINDS.reduce((sum, kind) =>
    sum + (chars[kind.key] <= 0 ? 0 : Math.ceil(chars[kind.key] / kind.charsPerToken)),
  FOLDED_CHAT_TOKENS_PER_MESSAGE * chars.messages);
  return { ok: true, tokens, chars: { ...chars } };
}

/** The band around a tier-3 line: the fitted share of it, whole tokens. */
export function foldedChatBand(line: number): number {
  return Math.round(FOLDED_CHAT_BAND_SHARE * Math.max(0, line));
}

/**
 * Read a count against the tier-3 line. Over the line by more than the band,
 * the summary runs now; under it by more than the band, none runs; inside the
 * band the count decides nothing and the next billed reading does.
 */
export function judgeFoldedChatCount(tokens: number, line: number): {
  readonly band: number; readonly verdict: FoldedChatVerdict;
} {
  const band = foldedChatBand(line);
  const verdict: FoldedChatVerdict = tokens >= line + band ? 'over'
    : tokens < line - band ? 'under' : 'within-band';
  return { band, verdict };
}
