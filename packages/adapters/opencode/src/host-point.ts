/**
 * ADR-0106 decision 6: the OpenCode adapter's own host compaction point.
 *
 * The host config exposes two fields that matter here (`@opencode/schema`,
 * `dist/config/compaction.js:12-20`):
 *
 * - `compaction.buffer` — room kept free below the model's context window
 *   before automatic compaction, as a share of the window (`"20%"` compacts at
 *   80% full) or as a token count.
 * - `compaction.auto` — whether the host compacts on its own. It does not move
 *   the cap: the rule is config only, and the number must exist whether or not
 *   the host will act on it.
 *
 * The point is `window − buffer`. The cap the ladder uses is
 * `min(point if lower, floor(0.6666 × window))`, so a resolved point can only
 * move the cap EARLIER than the 66.66% default, never later, and a window whose
 * buffer is missing or unusable keeps the default. The default exists because
 * the host's runtime compaction point is not a seam this adapter can read; the
 * number is a conservative line, not a claim of parity with the host.
 *
 * Nothing here is a CREMATOR adapter option: the values come only from the
 * host's own config files, in the host's own precedence: the global config
 * (`$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`), then `OPENCODE_CONFIG`
 * (a custom file), then the project `opencode.json`/`.jsonc` at the
 * activation's location, then the `OPENCODE_CONFIG_DIR` custom directory's
 * `opencode.jsonc`/`opencode.json`. Each later source overrides an earlier one,
 * so the custom directory is the last layer and can override the project. The
 * custom directory is additive, not an override for the global config
 * directory. `.opencode` directories are the host's other later JSON layer and
 * are not modeled here (that needs the project worktree and the home walk).
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The 66.66% default, as the integer ratio the floor is computed with. */
export const HOST_POINT_CAP_NUMERATOR = 6666;
export const HOST_POINT_CAP_DENOMINATOR = 10_000;

/** The host's `compaction.buffer` as it resolves: a window share or a token count. */
export type CompactionBuffer =
  | { readonly kind: 'percent'; readonly percent: number }
  | { readonly kind: 'tokens'; readonly tokens: number };

/** One config document's compaction settings. */
export interface ParsedCompactionConfig {
  /** The buffer the document declares, or null when it declares none usable. */
  readonly buffer: CompactionBuffer | null;
  /** `compaction.auto` when the document names it, else true (the schema default). */
  readonly auto: boolean;
  /** Whether this document actually named `compaction.auto`. */
  readonly autoDeclared: boolean;
}

/** The buffer the host config resolves, and the file it came from. */
export interface ResolvedHostCompaction {
  readonly buffer: CompactionBuffer | null;
  readonly auto: boolean;
  /** The config file that supplied the buffer, or `'none'` when no file did. */
  readonly source: string;
}

/** A resolved point for one window: `window − buffer`, or null when none resolves. */
export interface ResolvedHostPoint {
  readonly pointTokens: number | null;
  readonly auto: boolean;
  /** The config file that supplied the buffer, or `'none'` when no file did. */
  readonly source: string;
}

export interface HostConfigLookup {
  /** The activation's location directory (`context.location.directory`). */
  readonly directory: string | null;
  /** Environment to read; the mount passes `process.env`, a test passes a map. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** File reader; the mount uses the filesystem, a test passes a map. */
  readonly readText?: (path: string) => string | null;
}

/**
 * Words the host's percent pattern accepts: 1 to 99, with an optional decimal
 * share (`"20%"`, `"12.5%"`). 100% would leave no room and is not a point.
 */
const PERCENT_PATTERN = /^([1-9]\d?(?:\.\d+)?)%$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Minimal JSONC: strip `//` and block comments outside strings and drop trailing
 * commas, then hand the text to `JSON.parse`. A host config may use either
 * extension; the parser never sees a comment or a trailing comma. No dependency
 * and no partial grammar: a document that still fails to parse is treated as
 * "declares nothing" by the caller.
 */
export function stripJsonc(text: string): string {
  // A host config saved on Windows may carry a UTF-8 BOM; JSON.parse rejects it.
  text = text.replace(/^\uFEFF/u, '');
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      i += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      i += 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = Math.min(text.length, i + 2);
      continue;
    }
    out += char;
    i += 1;
  }
  // Drop a comma that only whitespace separates from a closing brace/bracket.
  return out.replace(/,(\s*[}\]])/gu, '$1');
}

function bufferOf(value: unknown): CompactionBuffer | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0
      ? { kind: 'tokens', tokens: value } : null;
  }
  if (typeof value !== 'string') return null;
  const match = PERCENT_PATTERN.exec(value);
  if (match === null) return null;
  const percent = Number(match[1]);
  if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) return null;
  return { kind: 'percent', percent };
}

/**
 * Read one config document's `compaction` block. A document that is not JSON
 * (after the JSONC pass) or not an object declares nothing; a `compaction` that
 * is not an object declares nothing. A malformed buffer is `null` (unusable),
 * not a guessed substitute.
 */
export function parseHostCompactionConfig(text: string): ParsedCompactionConfig | null {
  let root: unknown;
  try {
    root = JSON.parse(stripJsonc(text));
  } catch {
    return null;
  }
  if (!isRecord(root)) return null;
  const compaction = root['compaction'];
  if (compaction === undefined) return { buffer: null, auto: true, autoDeclared: false };
  if (!isRecord(compaction)) return { buffer: null, auto: true, autoDeclared: false };
  const auto = typeof compaction['auto'] === 'boolean' ? compaction['auto'] : true;
  return {
    buffer: bufferOf(compaction['buffer']),
    auto,
    autoDeclared: typeof compaction['auto'] === 'boolean',
  };
}

interface ConfigCandidate {
  readonly path: string;
}

/**
 * The host's standard config files, lowest precedence first: the later source
 * overrides the earlier one, field by field. The host's documented order is
 * global -> `OPENCODE_CONFIG` custom file -> project, and the project wins
 * among the standard files. `OPENCODE_CONFIG_DIR` is the host's additive
 * custom *directory* (agents, commands, modes, plugins; loaded after the
 * global and `.opencode` directories), not an override for the global config
 * directory, so it never hides the global JSON config. The host merges its
 * `opencode.jsonc`/`opencode.json` after the project, in the same pass over
 * `result`, so the custom directory is modeled as the last layer here.
 * `.opencode` directories are the host's other later JSON layer; this resolver
 * does not model them (the host walks from the activation directory to the
 * project worktree and adds the home `.opencode`, which needs inputs this
 * resolver does not receive).
 *
 * Within a source the host's own file order applies: the global directory
 * merges `.json` then `.jsonc` (so `.jsonc` wins), the project merges `.jsonc`
 * then `.json` (so `.json` wins).
 */
function configCandidates(input: HostConfigLookup): ConfigCandidate[] {
  const env = input.env ?? {};
  const candidates: ConfigCandidate[] = [];
  const xdg = env['XDG_CONFIG_HOME'];
  const home = env['HOME'] ?? env['USERPROFILE'] ?? homedir();
  const globalDir = xdg !== undefined && xdg.length > 0 ? join(xdg, 'opencode')
    : home.length > 0 ? join(home, '.config', 'opencode') : null;
  if (globalDir !== null) {
    candidates.push({ path: join(globalDir, 'opencode.json') });
    candidates.push({ path: join(globalDir, 'opencode.jsonc') });
  }
  const explicit = env['OPENCODE_CONFIG'];
  if (explicit !== undefined && explicit.length > 0) candidates.push({ path: explicit });
  if (input.directory !== null && input.directory.length > 0) {
    candidates.push({ path: join(input.directory, 'opencode.jsonc') });
    candidates.push({ path: join(input.directory, 'opencode.json') });
  }
  const customDir = env['OPENCODE_CONFIG_DIR'];
  if (customDir !== undefined && customDir.length > 0) {
    candidates.push({ path: join(customDir, 'opencode.jsonc') });
    candidates.push({ path: join(customDir, 'opencode.json') });
  }
  return candidates;
}

function defaultReadText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Resolve the host's compaction settings in the host's precedence. The host
 * merges the sources in order and the later value wins for each key, so the
 * last document that declares a usable buffer supplies it and the last
 * document that names `compaction.auto` supplies that switch. A malformed or
 * unusable later value declares nothing and does not erase an earlier value.
 * A directory-only lookup is enough; no window is needed yet, so a mount reads
 * this once and recomputes the point against each window it later resolves.
 */
export function resolveHostCompactionConfig(input: HostConfigLookup): ResolvedHostCompaction {
  const readText = input.readText ?? defaultReadText;
  let auto = true;
  let buffer: CompactionBuffer | null = null;
  let source = 'none';
  for (const candidate of configCandidates(input)) {
    const text = readText(candidate.path);
    if (text === null) continue;
    const parsed = parseHostCompactionConfig(text);
    if (parsed === null) continue;
    if (parsed.autoDeclared) auto = parsed.auto;
    if (parsed.buffer !== null) {
      buffer = parsed.buffer;
      source = candidate.path;
    }
  }
  return { buffer, auto, source };
}

/**
 * `window − buffer`, the host's own compaction point. A buffer that leaves no
 * positive room (a token count at or above the window) resolves no point; the
 * caller then uses the 66.66% default. A percent reserves `ceil(percent × W)`
 * so a fractional share never reserves less than it names.
 */
export function hostPointTokensOf(
  windowTokens: number, buffer: CompactionBuffer | null,
): number | null {
  if (!Number.isSafeInteger(windowTokens) || windowTokens < 1) {
    throw new Error('cremator: windowTokens must be a positive safe integer');
  }
  if (buffer === null) return null;
  const reserve = buffer.kind === 'percent'
    ? Math.ceil(windowTokens * buffer.percent / 100)
    : buffer.tokens;
  const point = windowTokens - reserve;
  return point > 0 ? point : null;
}

/**
 * The effective cap: the earlier of the resolved point and the 66.66% default.
 * A resolved point LATER than the default leaves the default; an absent one
 * leaves it too. This always answers a number in `(0, W]`, so there is no
 * null/unknown path from a resolved window (the owner's no-null rule). The
 * clamp is positive because a cap of zero would fire every observation.
 */
export function capTokensFromHostPoint(
  windowTokens: number, pointTokens: number | null,
): number {
  if (!Number.isSafeInteger(windowTokens) || windowTokens < 1) {
    throw new Error('cremator: windowTokens must be a positive safe integer');
  }
  const fallback = Math.floor(
    windowTokens * HOST_POINT_CAP_NUMERATOR / HOST_POINT_CAP_DENOMINATOR);
  const cap = pointTokens !== null && pointTokens < fallback ? pointTokens : fallback;
  return Math.min(windowTokens, Math.max(1, cap));
}

/**
 * One call for a mount that wants the whole answer: which file supplied the
 * buffer (`source`), the point for this window (null when no usable buffer), and
 * the host's `auto` switch. The mount passes `pointTokens` through
 * {@link capTokensFromHostPoint}; `auto === false` changes nothing, because the
 * cap is a CREMATOR line, not a claim about when the host will compact.
 */
export function resolveHostPoint(
  input: HostConfigLookup & { readonly windowTokens: number },
): ResolvedHostPoint {
  const resolved = resolveHostCompactionConfig(input);
  return {
    pointTokens: hostPointTokensOf(input.windowTokens, resolved.buffer),
    auto: resolved.auto,
    source: resolved.source,
  };
}
