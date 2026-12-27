# CREMATOR · 记忆焚化工

Compaction Reinvented, Erase Meaningless Agent Token Overhead Reversibly.

CREMATOR is a TypeScript library for coding agents. It removes tool output that is provably dead, or
that the agent marks as forgotten, soon after it lands. It works by subtraction: it removes what is
dead or marked forgotten and leaves a short record — a negative fact for a failed search — rather
than rewriting history into summaries.

[English](README.md) · [中文](README.zh-CN.md)

## Why

A coding agent's context fills with tool output that may no longer matter. Traditional compaction, which is basically asking the agent to summarize, is lossy and often causes needless re-reads of the same files, filling up agent context with junk again. Some existing tools attempt deterministic tool-result removal or truncation, but that cannot tell useful results from true garbage, and can incur the same lossy result.

CREMATOR favors choice-driven forgetting over summarization, letting the agent decide what memory to burn away when no longer needed.

## How it works

CREMATOR works primarily by scheduling judgement passes (Tier 1) when new context reaches a preset threshold. It sends the agent a table with one row per memory candidate and asks which rows it can safely forget. Each forgotten row is replaced by a tombstone saying what and why was deleted, preventing re-reading, and carries a recall id, which the agent can use to get the text back.

If the context is still too large after the pass (usually several hundred turns into the session), a more aggressive step (Tier 2) takes compaction's place: folds older history but preserving user messages, key reasoning and tool-results, and skills evoked, so the agent still remembers the complete journey of how it got here, but with details about the first few hundred steps simplified. Tier 3 is a summary-based fallback, expected to be useful only when turn numbers rise into the thousands.

Two illustrative ask-table rows; below them, one tombstone. That forget drops a whole result, so the
tombstone names no line ranges:

```text
1. [Read] src/needle.ts (call #1) — line 1 of 3 ends with "first line" · line 3 of 3 ends with "third line" [3 lines]
2. [Read] config.ts (call #1) — line 60 of 201 ends with "retries: 3" · line 140 of 201 ends with "exit 1" [201 lines]

[not retained] src/needle.ts — about: auth retry path · necromancy recall:sha256:…
```

The session settings are in the CREMATOR popover. By default every model uses one set of settings: whether CREMATOR runs on its own, and the size at which the Tier 1 pass starts.

- To give a model its own settings, turn on "differentiate settings for different models", pick the model, then set "Auto cremate for this model" and "T1 trigger size for this model" (a percent of the model's context window, or a token count).
- "subagents always inherit parent session's settings" is a second switch. On, a subagent uses the parent session's settings, whatever model it runs. A forked session is not changed by it.
- With the first switch off, every model uses the one set of settings, as before.
- On OpenCode the same settings are written in its JSON config.

## Install

Requires Node `>=22.16.0 <23.0.0 || >=24.0.0`.

On dsh, install the bundle:

```sh
dsh plugin --profile web add cremator-dsh
```

The Plugins page then lists CREMATOR and the slash menu shows `/cremate`; a typed `/cremate` message
triggers the same pass.

For OpenCode, or to use either adapter as a library without the dsh mount:

```sh
npm install cremator-dsh
npm install cremator-opencode
```

`@cremator/core` installs automatically.

### OpenCode settings

For OpenCode 2.6 and later, list both packages in the `plugins` list of `opencode.json`; a local path
must be a folder, not a package file. Options go under the plugin's `options`.

```json
{
  "plugins": [
    { "package": "cremator-opencode", "options": { "crematorAskGrammar": "prune-two-option" } },
    "cremator-opencode-gui"
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `crematorStorageRoot` | `<home>/.cremator/opencode` | Folder for each session's ledger, saved bytes and settings files; an absolute path. |
| `excludeTools` | none | Tool names whose definitions CREMATOR drops from the model's request. |
| `crematorAskGrammar` | none | `"prune-two-option"`, the only value, turns on the Tier 1 ask: the table that asks the agent what to forget. |
| `crematorAskScope` | `results` | `results` asks about tool results only; `expanded` also about tool-call arguments and the agent's reasoning blocks. `expanded` when `crematorTieredCompaction` is on. |
| `crematorContextWindowTokens` | none | The context window in tokens. Unset, the window OpenCode reports for the model is used; with no window, automatic passes stay off. |
| `crematorPruneThresholdTokens` | none | New tokens that start a Tier 1 pass; `100000` when `crematorTieredCompaction` is on. |
| `crematorDedupeClasses` | both off | `supersededByReread` and `callEcho`: removals CREMATOR proves without asking the agent; set a class to `true` to turn it on. |
| `crematorAskTimeoutMs` | `300000` | Milliseconds CREMATOR waits for the agent's answer to the ask; `0` is the default. |
| `crematorTieredCompaction` | off | `true` turns on the Tier 2 fold and the Tier 3 summary with their defaults; an object sets `pruneThresholdTokens`, `t2PostPassRatio`, `tierLineRatio` and `keepReasoningTurns`. |
| `crematorModelSettings` | none | `differentiateModels`, `subagentsInheritParent`, and per-model `enabled`, `t1Percent` and `t1Tokens` under `models`. |

## Packages

| Package | What it carries |
| --- | --- |
| `@cremator/core` | Meter, episodes, rules, cremation families, guard, ledger, revert planner, engine; the core never imports harness code. |
| `cremator-dsh` | dsh adapter: seam mapping, the mount entry, the `forget` and `necromancy` tools (`necromancy` restores forgotten bytes by recall id). |
| `cremator-opencode` | OpenCode adapter: a thin seam mapping over OpenCode 2.4.0's context hooks and menu parts. |
| `cremator-opencode-gui` | OpenCode 2.6.0 and later panel: the CREMATOR pill and the session settings popover; it drives `cremator-opencode`. |

Install with `npm install cremator-dsh` or `npm install cremator-opencode`;
`@cremator/core` installs as a dependency.

## Performance

Both columns used the same model and the same 105 SWE tasks; each number is the median of three
runs, the library's runs on 2026-12-09 and the unmodified runs on 2026-12-10, one day apart.

| | Unmodified harness | With CREMATOR | Saving |
| --- | --- | --- | --- |
| Tasks solved (of 105) | 71 | 70 | one fewer |
| Cost per run | $1.317 | $0.793 | 40% |
| Tokens per run | 201.76M | 128.43M | 36% |
| Host compactions per run | 4 | 0 (1 fold) | all four |
| Turns per run | 935 | 817 | 13% |

The cost saving does not depend on this model's cheap cache. Cache hits here cost about two percent
of the raw input price, and the same runs, priced at any cache price from there to one as dear as
raw input, keep the cost saving between about 36 and 39 percent, with output at four times input.
On GLM 5.3, whose cache hits cost about a fifth of its input price, the saving is about 37
percent. That is because CREMATOR removed more of the input paid at full price than of the input
re-sent from the cache. The model behind the API changes over time, so runs from different weeks
are not compared with each other.

## Limitations

CREMATOR needs four seams: result interception, history rewrite or programmatic revert, additive
tool registration, and an at-rest hook (a hook that runs between model calls). A harness missing any
of them is unsupported. Making it work on a harness it does not support today, such as Claude Code,
Codex or WorkBuddy, is possible in principle, by intercepting and routing the model's requests
before and after they reach the harness, but that is future work.
