// live-judge-seam.mjs — ISSUE-796. The model seam for ONE live judge call: step T4 of
// docs/plans/2026-11-29-dsh-stored-rebuild/vanilla-moments.md (section 4; the cost in section 6).
// dev/sim/stored-rebuild-judge.mjs (ISSUE-795) wires it into dev/sim/stored-rebuild-send.mjs;
// this file is the send alone.
//
//   const reply = await askJudgeLive({ askPrompt, route, grant, killMs, credentialsFile, evidenceDir,
//     moment, allowedBaseUrl });
//   askPrompt        the request body the sim's own builder captured (stored-rebuild-send.mjs:686-713),
//                    sent as it stands. Nothing here builds a body.
//   route, grant     the sim's route `{ provider, model, baseURL, ... }` and grant state `{ granted, used, remaining }`.
//   allowedBaseUrl   the one base URL a send may go to; `route.baseURL` must equal it.
//   killMs           the kill timer's delay: the value the caller armed the process timer with.
//   credentialsFile  the file `DEEPSEEK_API_KEY` is read from. The path comes from this argument
//                    and nothing else: no environment variable, no home default.
//   evidenceDir      an existing folder. The reply lands in <moment>-judge-reply.txt under it.
//   moment           a file-name-safe word.     timeoutMs: a test seam; it may only lower the ceiling.
// A refusal is a thrown `Refusal`; `error.reason` is its name. Every guard is checked before the key
// file is opened and before a byte leaves, in this order:
//   kill-timer        killMs is not a positive integer of ms inside the platform timer range.
//   grant-missing     grant.remaining is not a non-negative integer.
//   base-url          the route's base URL is not allowedBaseUrl.
//   evidence-missing  evidenceDir is not an existing folder.
//   argument          moment is not a file-name-safe word, askPrompt is not a request body, or timeoutMs
//                     is not a positive integer of ms up to the ceiling.
//   evidence-exists   <moment>-judge-reply.txt is already there; a kept reply is never replaced.
//   grant-exhausted   the ask's prompt, at 4 characters a token and billed 1.2 times, does not fit
//                     the grant's remainder.
//   key-missing       the credentials file holds no DEEPSEEK_API_KEY.
// Then one send, no retry: ask-timeout when no reply comes within the ceiling; send-error when the
// send fails under it (a refused connection, a dead socket, a redirect).
// The record holds the HTTP status, the reply text redacted (the file's content), the reply text
// as it came for the caller's own reader (in the return only, never written anywhere), the usage
// as the provider reports it (null when it reported none), the finish reason, the tokens to take
// off the grant, and whether the redaction step changed anything. The caller reads the answer
// with the product's own reader and debits the grant. Nothing here decides a verdict.
// The raw reply is kept: earlier runs recorded only its length and lost 17 to 36 percent of their
// asks (plan section 4). It is written verbatim, after one redaction step, into
// <evidenceDir>/<moment>-judge-reply.txt: the key's exact bytes, anything shaped like a provider
// key, an `authorization` value and a `bearer` token each become `[redacted]`.
// The client, the headers, the reply reader and the refusal style are the sim's own
// (stored-rebuild-send.mjs:109-130, :149-163, :183-264). None is exported there and that file is not
// changed by this work, so the smallest copy sits here in the same style. The timer range is
// imported from dev/shared/timer-ms.mjs.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_PLATFORM_TIMER_MS } from '../shared/timer-ms.mjs';

/** One send's ceiling: the plan's value (section 6, judge ask 120 s). It is the audit's guard. */
const CALL_TIMEOUT_MS = 120_000;
/** The plan's estimate of the ask (sections 4 and 6): 4 characters a token, billed 1.2 times. */
const CHARS_PER_TOKEN = 4;
const BILLED_FACTOR = 1.2;
const REDACTED = '[redacted]';
/** Anything shaped like a provider key: the provider's own `sk-` shape. */
const KEY_SHAPE = /\bsk-[A-Za-z0-9_-]{16,}\b/gu;
const isDirectory = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };
const trimSlashes = (url) => String(url ?? '').replace(/\/+$/u, '');
const utf8 = (value) => Buffer.byteLength(value, 'utf8');
const errorText = (error) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

/**
 * The one redaction step every recorded string passes through before it is returned or written:
 * an `authorization` header value, a `bearer` token, a key shape and the key's own bytes each
 * become `[redacted]`. Before the key is read, the first three hold.
 */
function redactorOf(key) {
  return (text) => {
    if (text === null || text === undefined) return text;
    let out = String(text);
    out = out.replace(/authorization\s*[:=].*/giu, `authorization: ${REDACTED}`);
    out = out.replace(/bearer\s+\S+/giu, `bearer ${REDACTED}`);
    out = out.replace(KEY_SHAPE, REDACTED);
    if (key !== null && key !== '') out = out.split(key).join(REDACTED);
    return out;
  };
}

/** A named refusal. The detail is redacted before it exists anywhere. */
export class Refusal extends Error {
  constructor(reason, detail, redact = redactorOf(null)) {
    const safe = redact(detail);
    super(`${reason}: ${safe}`); this.reason = reason; this.detail = safe;
  }
}
const refuse = (reason, detail, redact) => { throw new Refusal(reason, detail, redact); };

/** `DEEPSEEK_API_KEY` from the `refs:` block of the file the caller named, in-process only. The
 * return value is the only place the secret exists: never printed, never written, never on a
 * command line. */
function readKey(file) {
  if (typeof file !== 'string' || file === '' || !existsSync(file)) return { key: null };
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return { key: null }; }
  let inRefs = false;
  for (const line of text.split('\n')) {
    if (/^refs:\s*$/.test(line)) { inRefs = true; continue; }
    if (inRefs && /^\S/.test(line)) inRefs = false;
    if (!inRefs) continue;
    const match = /^\s+DEEPSEEK_API_KEY:\s*(\S+)\s*$/.exec(line);
    if (match !== null) return { key: match[1] };
  }
  return { key: null };
}

/** The text a message carries: a string, or the text parts of an array of parts. */
const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('') : '');

/**
 * The ask's prompt size the plan's way (section 4's table): the text of every message, the system
 * prompt and the tool list, at 4 characters a token, billed 1.2 times, each step rounded up. Wire
 * fields are not counted; the characters the provider reads are. Exported for the chain's dry
 * twin (ISSUE-805 S2, dev/sim/increment-chain-live.mjs) so its estimate is the live grant
 * check's own number, never a second arithmetic.
 */
export function billedEstimateOf(body) {
  const text = (typeof body.system === 'string' ? body.system : '')
    + body.messages.map((message) => textOf(message?.content)).join('');
  const tools = Array.isArray(body.tools) && body.tools.length > 0 ? utf8(JSON.stringify(body.tools)) : 0;
  return Math.ceil(Math.ceil((utf8(text) + tools) / CHARS_PER_TOKEN) * BILLED_FACTOR);
}

/** The guards, each before the key is opened. Returns what the send needs. */
function guardOf({ askPrompt, route, grant, killMs, evidenceDir, moment, allowedBaseUrl, timeoutMs }) {
  if (!Number.isSafeInteger(killMs) || killMs <= 0 || killMs > MAX_PLATFORM_TIMER_MS) {
    refuse('kill-timer', 'killMs must be a positive integer of ms inside the platform timer range, the value the caller armed the kill timer with');
  }
  const remaining = grant?.remaining;
  if (!Number.isSafeInteger(remaining) || remaining < 0) {
    refuse('grant-missing', 'grant.remaining must be a non-negative integer: the tokens left');
  }
  const base = trimSlashes(route?.baseURL);
  const allowed = trimSlashes(allowedBaseUrl);
  if (base === '' || allowed === '' || base !== allowed) {
    refuse('base-url', `the route's base URL ${base || '(absent)'} is not the allowed one ${allowed || '(absent)'}`);
  }
  if (typeof evidenceDir !== 'string' || evidenceDir === '' || !isDirectory(evidenceDir)) {
    refuse('evidence-missing', 'evidenceDir must name an existing folder; the raw reply is saved in it');
  }
  if (typeof moment !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(moment)) {
    refuse('argument', 'moment must be a word of letters, digits, - and _; it names the reply file');
  }
  if (askPrompt === null || typeof askPrompt !== 'object' || !Array.isArray(askPrompt.messages)) {
    refuse('argument', 'askPrompt must be the request body the sim\'s builder captured: an object with a messages array');
  }
  const ceiling = timeoutMs === undefined ? CALL_TIMEOUT_MS : timeoutMs;
  if (!Number.isSafeInteger(ceiling) || ceiling <= 0 || ceiling > CALL_TIMEOUT_MS) {
    refuse('argument', `timeoutMs must be a positive integer of ms, at most the ceiling of ${CALL_TIMEOUT_MS}`);
  }
  return { remaining, base, ceiling };
}

/** The usage fields under the sim's names, as the provider reports them; null when it reported none. */
function usageOf(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const int = (value) => (Number.isSafeInteger(value) ? value : null);
  const prompt = int(raw.prompt_tokens);
  const cached = int(raw.prompt_cache_hit_tokens) ?? int(raw.prompt_tokens_details?.cached_tokens);
  let uncached = int(raw.prompt_cache_miss_tokens);
  if (uncached === null && prompt !== null && cached !== null) uncached = prompt - cached;
  return { prompt, cached, uncached, completion: int(raw.completion_tokens) };
}

/** One reply, JSON or SSE, read into its text, finish and usage. */
function parseReply(text, contentType) {
  const whole = { text: '', finish: null, usage: null };
  if (!String(contentType).includes('text/event-stream') && !text.trimStart().startsWith('data:')) {
    let json; try { json = JSON.parse(text); } catch { return whole; }
    const choice = json?.choices?.[0];
    const content = choice?.message?.content;
    whole.text = typeof content === 'string' ? content
      : Array.isArray(content) ? content.map((part) => part.text ?? '').join('') : '';
    whole.finish = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
    whole.usage = json?.usage ?? null;
    return whole;
  }
  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (payload === '' || payload === '[DONE]') continue;
    let chunk; try { chunk = JSON.parse(payload); } catch { continue; }
    if (chunk?.usage !== undefined && chunk.usage !== null) whole.usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (choice === undefined) continue;
    const delta = choice.delta?.content;
    if (typeof delta === 'string') whole.text += delta;
    if (typeof choice.finish_reason === 'string') whole.finish = choice.finish_reason;
  }
  return whole;
}

/**
 * One live judge call: the guards in the header's order, each before the key is opened; then the
 * grant check, the key, one send, and the redacted raw reply on disk with the usage.
 */
export async function askJudgeLive({ askPrompt, route, grant, killMs, credentialsFile, evidenceDir,
  moment, allowedBaseUrl, timeoutMs } = {}) {
  const { remaining, base, ceiling } = guardOf({ askPrompt, route, grant, killMs, evidenceDir, moment,
    allowedBaseUrl, timeoutMs });
  const file = join(evidenceDir, `${moment}-judge-reply.txt`);
  if (existsSync(file)) refuse('evidence-exists', `${file} is already there; a kept reply is not replaced, so name this ask differently`);

  // 1. the token grant, before the send
  const estimate = billedEstimateOf(askPrompt);
  if (estimate > remaining) refuse('grant-exhausted', `the ask estimates ${estimate} billed prompt tokens; the grant has ${remaining} left`);

  // 2. the key, in-process, from the file the caller named
  const { key } = readKey(credentialsFile);
  if (key === null || key === '') refuse('key-missing', 'no DEEPSEEK_API_KEY in the credentials file');
  const redact = redactorOf(key);

  // 3. one send, no retry. A redirect is an error here, never a second request.
  const started = Date.now();
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), ceiling);
  let status = null; let contentType = ''; let raw = '';
  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(askPrompt),
      signal: controller.signal,
      redirect: 'error',
    });
    status = response.status;
    contentType = response.headers.get('content-type') ?? '';
    raw = await response.text();
  } catch (error) {
    if (controller.signal.aborted) refuse('ask-timeout', `no reply within ${ceiling} ms`, redact);
    refuse('send-error', errorText(error), redact);
  } finally {
    clearTimeout(abort);
  }

  // 4. the reply kept: the judge's answer text on a 2xx, the provider's error body otherwise
  const ok = status >= 200 && status < 300;
  const reply = ok ? parseReply(raw, contentType) : { text: '', finish: null, usage: null };
  const rawText = ok ? reply.text : raw;
  const rawReplyText = redact(rawText);
  const finishReason = redact(reply.finish);
  writeFileSync(file, rawReplyText);
  const usage = usageOf(reply.usage);
  return {
    status, ok, rawReplyText, usage, finishReason,
    /** The reply as it came: the product's reader reads this; only the file and the
     * recorded excerpts are redacted. Return-only, never written anywhere. */
    replyText: rawText,
    /** The number to take off the grant: the provider's prompt and completion tokens. */
    billedTokens: usage === null ? 0 : (usage.prompt ?? 0) + (usage.completion ?? 0),
    /** True when the redaction step replaced something in the text or the finish reason. */
    redacted: rawReplyText !== rawText || finishReason !== reply.finish,
    error: ok ? null : `http ${status}`,
    estimate, latencyMs: Date.now() - started, file,
  };
}
