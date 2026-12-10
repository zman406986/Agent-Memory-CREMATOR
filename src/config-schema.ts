/**
 * The plugin's own config row schema (ISSUE-1201, ADR-0114).
 *
 * It declares one field, `sessionDefaults`: the values a session with no saved
 * settings of its own starts from. It is declared volatile, so the host applies
 * a change in place, without remounting the plugin, and the plugin reads the
 * live object through `config.sessionDefaults.get()`. That is what lets the
 * popover's save item and the config page change a running session's start
 * point, and what makes the config page show a save made elsewhere.
 *
 * The node is declared `any` on purpose, and this is the important part. Cordis
 * validates the row's config when it activates the plugin, and schemastery
 * throws on a value outside a declared range or of a declared type. A
 * hand-edited `t1Percent: 150`, or `"25"` as a string, would then stop the whole
 * row: no cleaning, no route, and no config page to repair the value from. The
 * defaults are a convenience, so a wrong one must never do that. The band (whole
 * percents 10 to 99, step 1) therefore lives where it can only refuse a
 * *default* and never the plugin:
 *
 * - the row stores the percent, `t1Percent` and its siblings, and the popover
 *   and the config page step whole percents 10 to 99;
 * - `readSessionDefaults` (src/session-policy.ts) drops a value outside the band
 *   or of the wrong type, names it once in a warning, and keeps the rest;
 * - the config page shows the refused value and lets the operator fix it.
 *
 * Every other key of the row is undeclared too. Schemastery keeps undeclared
 * keys untouched, so `barBytes`, `pruneThresholdTokens`, `tieredCompaction` and
 * the rest reach `resolvePluginConfig` exactly as they did before this schema
 * existed, and a new option needs no change here.
 */
import Schema from '@deepseek-ai/schemastery';

export const racoonsConfigSchema = Schema.object({
  sessionDefaults: Schema.any()
    .description('The values a session starts from when it has no saved settings of its own'
      + ' (enabled, t1Percent, t2Percent, t3Percent; whole percents 10 to 99)')
    .volatile(),
  modelSettings: Schema.any()
    .description('Per-model trigger settings: differentiateModels, subagentsInheritParent,'
      + ' and models keyed provider/model, each with enabled and t1Percent or t1Tokens')
    .volatile(),
});
