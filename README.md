# CREMATOR · 记忆焚化工

CREMATOR keeps long coding sessions from filling up with details the agent no longer needs. The
agent decides what to drop and can retrieve the original text if it needs it again. CREMATOR is a
TypeScript library with plugins for dsh and OpenCode.

[English](README.md) · [中文](README.zh-CN.md)

A long coding session can fill up with old logs, file reads, and searches that went nowhere. Built-in
compaction asks the agent to summarize the session when its context window is nearly full. If that
summary loses an instruction or an important finding, the agent may spend the next few turns
reopening files and retracing its steps. CREMATOR asks the agent to make smaller decisions earlier,
while it can still tell which details matter to the task.

## Performance

In a 105-task benchmark drawn from SWE-rebench and SWE-bench-Live, CREMATOR v0.2.0 cut median token
use by **36.3%** and the median DeepSeek bill by **39.8%** compared with stock dsh. Each run took 752
to 855 assistant turns. CREMATOR folded older history when dsh was due to compact, and all three
runs finished without a native dsh compaction.

[![Peak prompt tokens per assistant turn for CREMATOR (black) and stock dsh (gray)](runs-vs-unmodified.png)](runs-vs-unmodified.png)

**CREMATOR v0.2.0 on dsh v0.2.3**

| Setup | Tasks solved | First fold or compaction (turn) | Folds or compactions | Total tokens (M) | DeepSeek cost | Token savings | Cost savings |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CREMATOR v0.2.0 | 70 | 466† | 1† | 128.4 | $0.79 | 36.3% | 39.8% |
| Stock dsh | 71 | 238 | 4 | 201.8 | $1.32 | — | — |

**CREMATOR v0.1.3 on dsh v0.2.1**

| Setup | Tasks solved | First compaction (turn) | Compactions | Total tokens (M) | DeepSeek cost | Token savings | Cost savings |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CREMATOR v0.1.3 (tool results only) | 73 | 448 | 2 | 156.3 | $1.29 | 34.5% | 15.3% |
| Stock dsh | 70 | 288 | 4 | 238.6 | $1.52 | — | — |

Results are medians from three 105-task sessions per setup with a 400,000-token context window.
Totals include regular turns, cleanup requests, folds, and compactions. † Counts CREMATOR folds.

[Read the benchmark paper](https://github.com/zman406986/Agent-Memory-CREMATOR/blob/main/paper.pdf).

## How it works

1. **Tier 1 removes what the agent chooses to forget.** Once enough new tokens accumulate, CREMATOR
   gives the agent a table of items it can drop in whole or in part. It applies the agent's choices
   and leaves the decision turn out of the working context. Removed content leaves a record called
   a tombstone. The agent can use its recall ID to retrieve the original bytes until a later fold or
   summary covers that part of the session.
2. **Tier 2 folds older history.** When the host is about to compact, CREMATOR can turn older tool
   activity into a brief record of what happened, in order. The fold keeps user messages, loaded
   skills, selected reasoning, and key material kept by Tier 1.
3. **Tier 3 summarizes older history.** CREMATOR uses a summary if folding alone can't free enough
   space.

Here are two rows the agent might see in a Tier 1 pass. It drops the entire first result, so the
tombstone needs only the file path, a description, and a recall ID.

```text
1. [Read] src/needle.ts (call #1) — line 1 of 3 ends with "first line" · line 3 of 3 ends with "third line" [3 lines]
2. [Read] config.ts (call #1) — line 60 of 201 ends with "retries: 3" · line 140 of 201 ends with "exit 1" [201 lines]

[not retained] src/needle.ts — about: auth retry path · necromancy recall:sha256:…
```

## Settings

In dsh, use the CREMATOR plugin settings or the popover below the conversation to adjust the shared
settings. By default, all models share the same automatic cleanup setting and Tier 1 trigger size.

- To configure a model separately, turn on **differentiate settings for different models** on the
  plugin settings page. Select the model and set **Auto cremate for this model** and **T1 trigger
  size for this model**. You can enter a token count or a percentage of the model's context window.
- Turn on **subagents always inherit parent session's settings** to make subagents use the parent
  session's settings regardless of their model. The switch applies only to subagents.
- In OpenCode, set these options under `crematorModelSettings` in `opencode.json`.

## Install

Requires Node `>=22.16.0 <23.0.0 || >=24.0.0`.

### dsh

```sh
dsh plugin --profile web add cremator-dsh
```

CREMATOR appears on the Plugins page after installation. Choose `/cremate` from the slash menu or
type it into the conversation to run Tier 1 on demand.

### OpenCode

On OpenCode 2.6 or later, add both packages to `plugins` in `opencode.json`. If you use a local path,
point it at the package directory. Set adapter options under `options`.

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
| `crematorStorageRoot` | `<home>/.cremator/opencode` | Absolute path to the directory for session ledgers, saved content, and settings. |
| `excludeTools` | none | List of tools to hide from the model. |
| `crematorAskGrammar` | none | Set to `"prune-two-option"` to enable Tier 1 decisions. |
| `crematorAskScope` | `results` | `results` covers tool results. `expanded` also covers tool-call arguments and reasoning and is the default when `crematorTieredCompaction` is on. |
| `crematorContextWindowTokens` | none | Overrides the model's context window in tokens. Automatic passes need a window from either this option or OpenCode. |
| `crematorPruneThresholdTokens` | none | Number of new tokens that trigger a Tier 1 pass. Defaults to `100000` when `crematorTieredCompaction` is on. |
| `crematorDedupeClasses` | both off | Set `supersededByReread` or `callEcho` to `true` to remove those duplicates automatically. |
| `crematorAskTimeoutMs` | `300000` | Time in milliseconds to wait for the agent's decision. `0` disables the deadline. |
| `crematorTieredCompaction` | off | Set to `true` to enable Tier 2 and Tier 3. Use an object to configure `pruneThresholdTokens`, `t2PostPassRatio`, `tierLineRatio`, and `keepReasoningTurns`. |
| `crematorModelSettings` | none | `differentiateModels`, `subagentsInheritParent`, and per-model `enabled`, `t1Percent` and `t1Tokens` under `models`. |

## Packages

| Package | What it carries |
| --- | --- |
| `@cremator/core` | The shared engine. It tracks context, applies removals, and backs up forgotten content. |
| `cremator-dsh` | The dsh plugin and the `forget` and `necromancy` tools. `necromancy` restores forgotten bytes by recall ID. |
| `cremator-opencode` | The adapter for OpenCode's context and tool hooks. |
| `cremator-opencode-gui` | The CREMATOR status indicator and session settings popover for OpenCode 2.6 and later. |

To use an adapter as a library, run `npm install cremator-dsh` or `npm install cremator-opencode`.
Both install `@cremator/core` as a dependency.

## Other harnesses

A native adapter needs four capabilities. It must be able to intercept tool results, rewrite or
revert history, register additional tools, and run between model calls. dsh and OpenCode are the
supported harnesses. If you want to try a fork for Claude Code, Codex, or WorkBuddy, one approach is a
proxy between the harness and the model API. Headroom and Billion-Context are examples of how that
can work.
