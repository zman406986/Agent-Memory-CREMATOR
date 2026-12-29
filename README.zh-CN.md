# CREMATOR · 记忆焚化工

Compaction Reinvented, Erase Meaningless Agent Token Overhead Reversibly.

此 TypeScript 库适配DSH和Opencode, 会劫持harness自带的压缩上下文功能，改成做减法：让模型自主烧掉记忆中的垃圾，实现千轮上下文无需压缩、节省多至3成token。

传统压缩本质上就是等模型的上下文快撑爆了的时候，请它做个总结。此时模型已进入“垃圾时间”，不再聪明了，请它做的总结，往往也是不精准的、有损的，它甚至会忘掉你一开始的指令、重新读取所有文档、再次把自己的脑子撑爆，如此循环往复。

《记忆焚化工》的记忆管理策略更接近人类：查资料时仅记住有用的信息，而非背下全文再开始工作。即，趁着模型注意力还集中，直接判断哪些记忆在接下来干活时要用，那就留下来；哪些没用，那就忘掉。各种无关的批注、代码、指南、之前轮次已经看过不会再用的一次性tool-call结果等，都丢进焚化炉。烧过的上下文中，有效信息密度大幅提高，你的模型可以持续在健康的上下文里工作。也能避免在压缩后反复读取同样的文档、再次把自己的上下文填满，持续在垃圾时间里工作。

[English](README.md) · [中文](README.zh-CN.md)

## 性能

在取自SWE-rebench和SWE-bench-Live的 105 题连续编码会话中，CREMATOR v0.2.0 能稳定实现千轮对话0压缩、计费中位数比对照组低 39.8%。

[![三次运行中每个助手轮次的峰值提示 token：使用本库（黑）与未修改的宿主（灰）对比](runs-vs-unmodified.png)](runs-vs-unmodified.png)

**CREMATOR v0.2.0 与原版dsh运行对比（实验、对照组均用dsh v0.2.3）**

| 条件（n = 3） | 解出题数（中位数） | 首次压缩（中位轮次） | 压缩次数（中位数） | 总 token（M，中位数） | DeepSeek 成本（美元，中位数） | token 节省 | 成本节省 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CREMATOR v0.2.0 | 70 | 466† | 1† | 128.4 | $0.79 | 36.3% | 39.8% |
| 原版dsh | 71 | 238 | 4 | 201.8 | $1.32 | — | — |

**CREMATOR v0.1.3与原版dsh运行对比（实验、对照组均用dsh v0.2.1）**

| 条件（n = 3） | 解出题数（中位数） | 首次压缩（中位轮次） | 压缩次数（中位数） | 总 token（M，中位数） | DeepSeek 成本（美元，中位数） | token 节省 | 成本节省 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CREMATOR v0.1.3（仅工具结果） | 73 | 448 | 2 | 156.3 | $1.29 | 34.5% | 15.3% |
| 原版dsh | 70 | 288 | 4 | 238.6 | $1.52 | — | — |

总 token 与成本均包含主轮次、删除查询、压缩或折叠的全部。† 折叠顶替了压缩的位置。

详见论文（[paper.pdf](https://github.com/zman406986/Agent-Memory-CREMATOR/blob/main/paper.pdf)）。

## 实现方法

CREMATOR 实现有选择的遗忘，来代替传统压缩的总结摘要：每当上下文新增了一定长度时，让模型做一轮决策问答（Tier 1），标记出工具调用结果中需要保留的部分。问答完成后，把未标记保留的部分从上下文里烧掉，再把重构后的上下文还给模型，继续工作。这轮决策问答本身也会被剪枝。而烧掉的内容，会留下一段墓碑记录，比如：“该文档第1行到第80行都是序言，对改bug无用，已焚化。”自然避免了以后再次读取无用的信息。

当T1留下的尾巴依旧过长，达到升级阈值时，更激进的Tier 2会将老旧会话轮次都折叠成墓碑，但同时保留用户 prompt、skill 调用结果、部分推理记录和关键文档（能连续多轮被T1保留的）。这样能保证你的要求，模型还全部记得，它怎么走到这一步的也还记得，但是几百步以前的具体操作可以忘掉了。

当T2留下的尾巴依旧过长，达到升级阈值时（通常要经过数千轮会话），T3会压缩。

决策问答示例：

```text
1. [Read] src/needle.ts (call #1) — line 1 of 3 ends with "first line" · line 3 of 3 ends with "third line" [3 lines]
2. [Read] config.ts (call #1) — line 60 of 201 ends with "retries: 3" · line 140 of 201 ends with "exit 1" [201 lines]

[not retained] src/needle.ts — about: auth retry path · necromancy recall:sha256:…
```

全局设置在 CREMATOR 的插件页面和对话下方的弹出菜单里均可设置。如想给某个模型单独设置，可在配置页里打开“differentiate settings for different models”（按模型区分设置），选中模型，再设“Auto cremate for this model”（这个模型是否自动焚化）和“T1 trigger size for this model”（这个模型的 T1 触发大小，可以填上下文窗口的百分比，也可以填 token 数）。
- “subagents always inherit parent session's settings”（子agent一律沿用父会话的设置）是另一个开关。打开后，子agent不管跑的是哪个模型，都用父会话的设置。分叉出来的会话不受它影响。
- 第一个开关关着时，所有模型仍共用那一套设置，和以前一样。
- 在 OpenCode 上，同样的设置写在它的 JSON 配置里。

## 安装

需要 Node `>=22.16.0 <23.0.0 || >=24.0.0`。

在 dsh 上装插件包，一条命令，挂载（harness 实例化出来的适配器）随包一起来：

```sh
dsh plugin --profile web add cremator-dsh
```

装完之后，dsh 的插件页会列出 CREMATOR，斜杠菜单里会多出 `/cremate`；直接输入 `/cremate` 也能触发一轮T1。

用 OpenCode，或者不挂 dsh、只把任一适配器当库用：

```sh
npm install cremator-dsh
npm install cremator-opencode
```

`@cremator/core` 会自动装上。

### OpenCode 设置

OpenCode 2.6 及之后的版本，把两个包都列进 `opencode.json` 的 `plugins` 列表；本地路径必须是一个文件夹，不能是包文件。选项写在插件的 `options` 下面。

```json
{
  "plugins": [
    { "package": "cremator-opencode", "options": { "crematorAskGrammar": "prune-two-option" } },
    "cremator-opencode-gui"
  ]
}
```

| 选项 | 默认值 | 含义 |
| --- | --- | --- |
| `crematorStorageRoot` | `<home>/.cremator/opencode` | 存放每个会话的账本、保存的字节和设置文件的文件夹；必须是一个绝对路径。 |
| `excludeTools` | 无 | CREMATOR 从发给模型的请求里去掉这些工具的定义。 |
| `crematorAskGrammar` | 无 | 填 `"prune-two-option"`（唯一可填的值）打开 Tier 1 询问：给智能体发一张表，问它哪些行可以放心忘掉。 |
| `crematorAskScope` | `results` | `results` 只问工具结果；`expanded` 还问工具调用的参数和智能体自己的推理块。`crematorTieredCompaction` 打开时默认是 `expanded`。 |
| `crematorContextWindowTokens` | 无 | 上下文窗口的 token 数。不填时用 OpenCode 报告的模型窗口；没有窗口时，自动清理不会触发。 |
| `crematorPruneThresholdTokens` | 无 | 新增多少 token 触发一次 Tier 1 清理；`crematorTieredCompaction` 打开时是 `100000`。 |
| `crematorDedupeClasses` | 两类都关 | `supersededByReread` 和 `callEcho`：不问智能体、只凭证明就能做的删除；把某一类设为 `true` 即打开。 |
| `crematorAskTimeoutMs` | `300000` | 等智能体回答那张表的毫秒数；`0` 表示默认值。 |
| `crematorTieredCompaction` | 关 | `true` 按默认值打开 Tier 2 折叠和 Tier 3 摘要；填对象可以设 `pruneThresholdTokens`、`t2PostPassRatio`、`tierLineRatio` 和 `keepReasoningTurns`。 |
| `crematorModelSettings` | 无 | `differentiateModels`、`subagentsInheritParent`，以及 `models` 下按模型设的 `enabled`、`t1Percent` 和 `t1Tokens`。 |

## 包

| 包 | 内容 |
| --- | --- |
| `@cremator/core` | 计量器、片段、规则、各类焚化规则、守卫、账本、回退规划器、引擎；core 从不导入 harness 代码。 |
| `cremator-dsh` | dsh 适配器：接缝映射、挂载入口、`forget` 和 `necromancy` 两个工具（`necromancy` 按召回 id 把忘掉的字节还原）。 |
| `cremator-opencode` | OpenCode 适配器：在 OpenCode 2.4.0 的上下文钩子和菜单部件上包一层很薄的接缝映射。 |
| `cremator-opencode-gui` | OpenCode 2.6.0 及之后版本的桌面面板：CREMATOR 状态标记和会话设置弹出面板；它驱动 `cremator-opencode`。 |

用 `npm install cremator-dsh` 或 `npm install cremator-opencode` 安装；`@cremator/core` 会作为依赖装上。

## 局限

CREMATOR 并未适配所有harness。其实现需要四条接缝：1结果拦截、2历史重写或程序化回退、3追加式注册工具、4静止期钩子（模型调用之间运行的钩子）。缺任何一条的 harness 都不支持直接安装使用。但经过路由后理论可用于所有目前不支持的 harness 上（比如 Claude Code、Codex 或 WorkBuddy）：在发往模型的请求到达 harness 前后拦截并转发这些请求，可参考Headroom或Billion-Context的实现方法，欢迎自行fork尝试。
