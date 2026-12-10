/**
 * The model-facing copy of the core, as constants: the marker, receipt and
 * inventory strings, the bulk table's ask blocks, plus the shipped prompts.
 *
 * Pure data, no imports. `assets.ts` re-exports every name here, so callers keep
 * importing from `rules/assets.js`; the split exists only to keep each file
 * under the line cap.
 */

// The cap marker left with the cap rule (ADR-0014 deleted it 2026-10-23). Its
// literal is gone from the inventory on purpose: the vocabulary test bans "cap"
// from shipped copy, and an unused member cannot be kept "just in case" without
// it.
const NEGATIVE_FACT_TEMPLATE =
  "[search: <target>] not found in: <path> · <title or first heading> · <lines> · <size>, …";
export const NONE_MATCHED =
  "No match in these files for this target. Do not re-read them.";
const EMPTY_NEGATIVE_FACT_TEMPLATE = `[search: <target>] ${NONE_MATCHED}`;
const SPAN_MARKER_TEMPLATE =
  "[Showing lines X–Y of N in <path>. Full content restorable via necromancy id.]";
// Receipts, one shape per forgetting verdict kind (ISSUE-017 §3). A `forgetall`
// receipt carries the answer's descriptor in the label slot; a `keeplines`
// receipt names the line ranges the answer gave up and carries no descriptor,
// so it ships the floor shape. Which template applies follows from whether a
// label exists, never from the caller claiming a verdict kind.
const RECEIPT_TEMPLATE =
  "[not retained] <path> <ranges> — about: <label> · necromancy <id>";
const RECEIPT_FLOOR_TEMPLATE =
  "[not retained] <path> <ranges> · necromancy <id>";

export const RECALL_TOOL_DESCRIPTION =
  "Injects your memory with a toolcall result you choose to forget earlier. DO NOT use"
  + " unless you need that exact result AND the tool can no longer be re-run normally.";

/**
 * The shipped system prompt for the big prune's batched ask (ISSUE-022 chunk 3;
 * ADR-0009; rewritten to the owner-approved text by ISSUE-110, 2026-10-29).
 * One ask addresses every unit still in memory, so the answer is one object
 * keyed by the indices we assigned, not one verdict for one result.
 *
 * It is byte-identical across every ask of a run, so a provider can cache it for
 * the run, and it is pinned byte for byte by `test/assets.test.ts`. It is
 * deliberately absent from `MODEL_FACING_STRINGS`: that inventory is the receipt
 * and marker copy, and this asset must name the `summary` field the owner ruling
 * kept.
 *
 * ISSUE-110 replaced the shipped table prompt with the owner's approved
 * reshape: one sentence saying the row shape, then real answers a model can
 * copy. Every `{"` line below is a whole readable answer and
 * `test/assets.test.ts` parses it through `parsePruneAnswer` verbatim — a
 * prompt whose example does not parse is a broken ask. Two paragraphs of the old prompt are
 * deliberately gone: the anchor-unavailable "keep it when in doubt" bias (the
 * recall net replaces the doubt clause) and the ~120-word row-format walk
 * (replaced by one sentence in the opener).
 */
const PRUNE_ASK_PROMPT_LINES: readonly string[] = [
  "Memory management: decide what tool results above stay in your memory. Answer about every result listed in the table below. Each row starts with the index you answer with, then the call that made it and quotes from that unit's own lines.",
  "",
  "Answer with exactly one JSON object and no other text. Each key is a row's index; its value is that unit's decision:",
  "",
  '{"keepall":true}',
  '{"keeplines":[[2,3],"stale run notes: the superseded TODO and the old deploy host"]}',
  '{"forgetall":"a stale build log from the old host"}',
  "",
  "Assembled by row index:",
  "",
  '{"1":{"keepall":true},"2":{"forgetall":"a stale build log from the old host"},"3":{"keeplines":[[2,3],"stale run notes: the superseded TODO and the old deploy host"]}}',
  "",
  "keeplines keeps the named ranges (1-based, counted on that unit's own lines); the rest is replaced by a required summary, a few words, aim under 15, never over 25. forgetall replaces the whole unit with its summary. Answer every index exactly once; a missing, unknown or repeated key refuses that unit, and a refused unit keeps.",
  "",
  "Forget aggressively: drop anything no longer needed for work ahead; if you drop too much, the necromancy tool restores the exact bytes.",
];

/** Joined for the same purity-gate reason as the judge prompt above. */
export const PRUNE_ASK_SYSTEM_PROMPT = PRUNE_ASK_PROMPT_LINES.join("\n");

/**
 * The shipped prompt's opener and its last line, read from the asset itself so a
 * variant can never silently drop, reword or reorder either (ISSUE-129).
 */
const PRUNE_ASK_OPENER = PRUNE_ASK_PROMPT_LINES[0] ?? "";
const PRUNE_ASK_AGGRESSIVELY = PRUNE_ASK_PROMPT_LINES[PRUNE_ASK_PROMPT_LINES.length - 1] ?? "";

/**
 * The batch ask's two-option contract (ISSUE-129; the phase-3 A1 winner, the
 * live run's grammar). The shipped table contract above minus its line-level
 * option: the `keeplines` example, its assembled entry and the ranges teaching
 * are gone, replaced by one sentence saying plainly that a row is kept whole or
 * replaced whole. The opener, the assembled-answer form and the final "Prune
 * aggressively" line are the shipped prompt's own bytes.
 *
 * The text is the sim's `TWO_OPTION_PROMPT_LINES` word for word
 * (`dev/sim/sim-batch-grammar.mjs`), which was derived from this same asset.
 * Each `{"` line is a whole readable answer. Selected by
 * `pruneAskGrammar: "two-option"`, the bulk table's second contract. It is NOT
 * the opencode table: that adapter sends the same `jsonl-20-nokeepall`
 * three-piece message dsh sends, and it applies a partial `keeplines` by
 * re-emitting the kept lines inside the typed result part (ISSUE-509;
 * ADR-0053 §Amendment 2026-11-23; ADR-0054 §Amendment 2026-11-19, corrected
 * 2026-11-23). Under this contract a row that names lines is refused
 * (`action-not-in-grammar`) and keeps, so the contract it teaches is the one
 * the parser admits.
 */
const PRUNE_ASK_TWO_OPTION_PROMPT_LINES: readonly string[] = [
  PRUNE_ASK_OPENER,
  "",
  "Answer with exactly one JSON object and no other text. Each key is a row's index; "
    + "its value is that unit's decision:",
  "",
  '{"keepall":true}',
  '{"forgetall":"a stale build log from the old host"}',
  "",
  "Assembled by row index:",
  "",
  '{"1":{"keepall":true},"2":{"forgetall":"a stale build log from the old host"}}',
  "",
  "keepall keeps the whole result. forgetall replaces the whole result with its summary: a few "
    + "words, aim under 15, never over 25. There is no line-level option: a row is kept whole or "
    + "replaced whole, never partially. Answer every index exactly once; a missing, unknown or "
    + "repeated key refuses that unit, and a refused unit keeps.",
  "",
  PRUNE_ASK_AGGRESSIVELY,
];

/** Joined like the two prompts above; the batch ask reads it under `two-option`. */
export const PRUNE_ASK_TWO_OPTION_SYSTEM_PROMPT = PRUNE_ASK_TWO_OPTION_PROMPT_LINES.join("\n");

/**
 * The two-verdict grammar's whole-result note (ISSUE-221). `keepall` is not an
 * action there, so a whole result is stated as a `keeplines` over its whole
 * range with this exact forgotten value.
 */
export const KEEP_WHOLE_SUMMARY = "None";

/**
 * The one sentence both two-verdict prompts use to teach the keep-whole form.
 * It names no fixed range: the examples use small counts, and the rule says the
 * range ends at that row's own L, the count its `[L line(s)]` suffix shows.
 */
export const KEEP_WHOLE_RULE =
  "A whole result is kept by a keeplines answer over its whole range with forgotten "
  + `${KEEP_WHOLE_SUMMARY}; the range ends at that row's own L, the count its`
  + " [L line(s)] suffix shows.";

/**
 * The bulk prune ask's two-verdict contract (`pruneAskGrammar: "nokeepall"`):
 * the shipped index-keyed table ask with `keepall` removed. A row answers
 * `{"forgetall":"…"}` or `{"keeplines":[[start,end],"…"]}`; a whole unit is a
 * `keeplines` over its whole range with forgotten `None`. The opener names the
 * `[L line(s)]` count each row carries, because rule-free `keeplines` cannot
 * state a whole range without it. Every `{"` line is a whole readable answer
 * and `test/assets.test.ts` reads each one through `parsePruneAnswer`.
 */
const PRUNE_ASK_NOKEEPALL_PROMPT_LINES: readonly string[] = [
  "Memory management: decide what tool results above stay in your memory. Answer about every result listed in the table below. Each row starts with the index you answer with, then the call that made it and quotes from that unit's own lines, and ends with that unit's line count in [L line(s)] form.",
  "",
  "Answer with exactly one JSON object and no other text. Each key is a row's index; its value is that unit's decision:",
  "",
  '{"forgetall":"a stale build log from the old host"}',
  '{"keeplines":[[2,3],"stale run notes: the superseded TODO and the old deploy host"]}',
  "Whole row (the example row has 6 lines; use that row's own [L]):",
  `{"keeplines":[[1,6],"${KEEP_WHOLE_SUMMARY}"]}`,
  "",
  "Assembled by row index (row 2 is six lines here):",
  "",
  `{"1":{"forgetall":"a stale build log from the old host"},"2":{"keeplines":[[1,6],"${KEEP_WHOLE_SUMMARY}"]}}`,
  "",
  "keeplines keeps the named ranges (1-based, counted on that unit's own lines, inside 1..L); the rest is replaced by a required forgotten value, a few words, aim under 15, never over 25. forgetall replaces the whole unit with its forgotten value. "
    + KEEP_WHOLE_RULE
    + " Answer every index exactly once; a missing, unknown or repeated key refuses that unit, and a refused unit keeps.",
  "",
  "Forget aggressively: drop anything no longer needed for work ahead; if you drop too much, the necromancy tool restores the exact bytes.",
];

/** Joined like the shipped prompts; the bulk ask reads it under `nokeepall`. */
export const PRUNE_ASK_NOKEEPALL_SYSTEM_PROMPT =
  PRUNE_ASK_NOKEEPALL_PROMPT_LINES.join("\n");

/**
 * The end anchor a bench or rig matcher keys on (ISSUE-056 C9a): a
 * random-looking literal, the LAST text of every table ask, so a matcher anchors
 * on the message's end instead of searching for a phrase a result body could
 * also carry.
 */
export const ENTRY_ASK_END_ANCHOR = "[[entry-ask-end:3f8b2d71c04e4a9db6e05c17]]";

/**
 * The one line of the `jsonl-20-nokeepall` pre-table prompt that is a
 * placeholder: the rendered row table lands where this line stood, and the
 * post-table repeat follows it. The product's renderer, not the model, replaces
 * it.
 */
export const PRUNE_ASK_JSONL_20_SLOT =
  "<rows: the table, one line per unit, each beginning with its index>";

/**
 * `jsonl-20-nokeepall`'s forgetting-share line, verbatim (owner edit
 * 2026-12-09, ISSUE-1348; it replaced the 2026-11-06 line of ISSUE-221). It is
 * a PAIR: the session's first table ask states the 70 percent share, and every
 * later ask states the 40 percent share. Nothing enforces either number: the
 * reader accepts forgetall and keeplines freely. One fire picks one variant and
 * states it in BOTH the pre-table prompt and the post-table repeat, in these
 * same bytes.
 */
export const PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET =
  "Drop anything future you no longer needed for work ahead; they can be restored anyway, but don't "
  + "wipe your memory empty, at least keep some reasoning lines that allows future you to know current "
  + "progress and task ahead. Across all rows, keep at most 70 percent of total lines.";
export const PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET =
  "Drop anything future you no longer needed for work ahead; they can be restored anyway, but don't "
  + "wipe your memory empty, at least keep some reasoning lines that allows future you to know current "
  + "progress and task ahead. Across all rows, keep at most 40 percent of total lines.";

/**
 * The core port of the line-per-row two-verdict prompt (ISSUE-221): one JSON
 * object per row per line, with `keepall` absent from the action list, the
 * formats and the worked example. A whole row is the full-range `keeplines`
 * with forgotten `None`. Every `{"` line is a whole readable answer with real
 * numbers, and `test/assets.test.ts` reads each one through
 * `readJsonl20NoKeepallAnswer` with the row's own L.
 */
const PRUNE_ASK_JSONL_20_NOKEEPALL_PROMPT_LINES = (target: string): readonly string[] => [
  "Memory management: decide which tool arguments, results, and reasoning blocks below stay in your "
    + "memory. Forgotten items are "
    + "purged from your memory, you will no longer remember it, but can be restored later with a "
    + "memory tool. Answer for every result in the table: "
    + "each row starts with the index you answer with, then the call that produced it, then quotes "
    + "from its own lines.",
  "",
  "Answer with one JSON object per row, one per line, and nothing else: no array, no commas "
    + "between lines, no markdown, no commentary. The key is that row's index as a string; the "
    + "value is that row's decision, an object with exactly one action key.",
  "",
  "Rules:",
  "1. One object per line. One row per object. Nothing else on the line.",
  "2. Exactly one action key per row: forgetall, or keeplines.",
  "3. forgetall and keeplines must also include 'forgotten': tombstone for what is being dropped and why.",
  "4. forgetall forgets the whole row. keeplines keeps the listed lines and forgets every line "
    + "not listed.",
  "5. keeplines is an ascending array of non-overlapping [start,end] pairs, integers, inside 1..L, "
    + "where L is that row's line count shown in the table. Use that row's own 1..L numbering, not "
    + "the line numbers printed inside the quoted content.",
  "6. forgotten is one line of plain text tombstone, try to keep it less than 50 words. It names "
    + "what is being dropped and why. It never describes the lines you keep. Use no raw newline. "
    + "Escape a double quote as \\\".",
  "7. Every row in the table appears exactly once. Add no other rows, keys, or text.",
  "8. Before sending, check each line: one object, one action key, 'forgotten' present when "
    + "forgetting, ranges ascending and inside the row, and each line parses as JSON on its own, "
    + "with both closing braces — the row object and its decision object.",
  `9. ${KEEP_WHOLE_RULE}`,
  "",
  "Answer format:",
  '{"1":{"forgetall":true,"forgotten":"stale build log from the old host"}}',
  "Row 2 has 6 lines here; a whole row uses its own L:",
  `{"2":{"keeplines":[[1,6]],"forgotten":"${KEEP_WHOLE_SUMMARY}"}}`,
  '{"3":{"keeplines":[[1,3],[11,18]],"forgotten":"the stale build log and the old host block"}}',
  "Answer Example:",
  "Row 1 has 6 lines here; a whole row uses its own L:",
  `{"1":{"keeplines":[[1,6]],"forgotten":"${KEEP_WHOLE_SUMMARY}"}}`,
  '{"2":{"forgetall":true,"forgotten":"stale build log from the old host"}}',
  '{"3":{"keeplines":[[1,3],[11,18],[37,40]],"forgotten":"the stale build log and the old host block"}}',
  '{"4":{"keeplines":[[5,12]],"forgotten":"the imports and the stale fixture setup"}}',
  'Never: {"1":{"forgetall":true},"2":{"forgetall":true}} — one object naming two rows is invalid.',
  "Each row is its own line.",
  "",
  target,
  "",
  PRUNE_ASK_JSONL_20_SLOT,
];

/** The first trigger's pre-table half, joined as the batch ask joins it. */
export const PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT =
  PRUNE_ASK_JSONL_20_NOKEEPALL_PROMPT_LINES(PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET).join("\n");

/** Every later trigger's pre-table half, same layout and bytes. */
export const PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_SYSTEM_PROMPT =
  PRUNE_ASK_JSONL_20_NOKEEPALL_PROMPT_LINES(PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET).join("\n");

/**
 * The post-table half of the two-verdict ask: the same two verdicts, restated
 * after the table, with the closing anchor last.
 */
const PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT_LINES = (target: string): readonly string[] => [
  "Answer format:",
  '{"1":{"forgetall":true,"forgotten":"stale build log from the old host"}}',
  "Row 2 has 6 lines here; a whole row uses its own L:",
  `{"2":{"keeplines":[[1,6]],"forgotten":"${KEEP_WHOLE_SUMMARY}"}}`,
  '{"3":{"keeplines":[[1,3],[11,18]],"forgotten":"the stale build log and the old host block"}}',
  "Answer Example:",
  "Row 1 has 6 lines here; a whole row uses its own L:",
  `{"1":{"keeplines":[[1,6]],"forgotten":"${KEEP_WHOLE_SUMMARY}"}}`,
  '{"2":{"forgetall":true,"forgotten":"stale build log from the old host"}}',
  '{"3":{"keeplines":[[1,3],[11,18],[37,40]],"forgotten":"the stale build log and the old host block"}}',
  '{"4":{"keeplines":[[5,12]],"forgotten":"the imports and the stale fixture setup"}}',
  'Never: {"1":{"forgetall":true},"2":{"forgetall":true}} — one object naming two rows is invalid.',
  "Each row is its own line.",
  "",
  target,
  "",
  ENTRY_ASK_END_ANCHOR,
];

/** The first trigger's post-table repeat. */
export const PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT =
  PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT_LINES(PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET).join("\n");

/** Every later trigger's post-table repeat. */
export const PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT =
  PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT_LINES(PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET).join("\n");

export const MODEL_FACING_STRINGS: readonly string[] = [
  NEGATIVE_FACT_TEMPLATE,
  NONE_MATCHED,
  EMPTY_NEGATIVE_FACT_TEMPLATE,
  SPAN_MARKER_TEMPLATE,
  RECEIPT_TEMPLATE,
  RECEIPT_FLOOR_TEMPLATE,
  RECALL_TOOL_DESCRIPTION,
  " lines",
  " bytes",
  // ADR-0079's scope rows name their kind in the row's `[kind]` slot: an
  // arguments row marks the call `arguments`, a reasoning row reads
  // `reasoning` and never a tool name. The words are model-facing copy, so the
  // inventory carries them (the no-end-anchor rule applies to every block).
  "arguments",
  "reasoning",
];
