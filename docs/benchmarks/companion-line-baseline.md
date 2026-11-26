# 行级召回评估（2026-11-26）

评估时间固定为 `2026-11-26T00:00:00Z`，使用既有 `eval-snap.db`、当前仓库的规范项目键
`github.com/GuzhouYiyun/mem-plus` 和生产 `search()` 入口。所有半衰期消融保留相同权重、
项目上下文、来源 mtime、MMR 与分数门槛。生产默认参数没有调整。

## 标签与证据范围

原 `companion-truth.json` 的 25 条标签保持原样：11 条来源和索引缺失；可测的 14 条仅覆盖
3 个文件。2026-11-26、当前项目口径下，hybrid 为 recall@1 9/14、recall@8 10/14、
MRR@8 0.6518；vector 为 12/14、14/14、0.9286。

`companion-line-truth.json` 新增 10 条人工改写问句，分别对应 10 个日期文件的明确答案行。
这些问句依据已读过的捕获记录编写，不冒充真实用户历史提问或独立盲测集。原文件内容与快照的
`memory_index_sources.hash` 均逐项相同，标签还携带各文件的 SHA-256；后续任何一方内容改变，
评估器会拒绝沿用该标签。10 个来源均存在且对应答案行已入索引。

原始来源集 SHA-256：`d9e08edeb29d1b595ebc7ce1ee5b112a0ed25dd66ae202ca86a6f0a924b25ff3`。
行范围采用返回段落与标签重叠判定。这衡量证据段落定位，不验证最终生成答案、捕获记录的
真实性或原始宿主消息。所有样本仍来自同一项目，不能作为全局排序策略的充分依据。

## 原始来源定位结果

| 模式或诊断 | recall@1 | recall@8 | MRR@8 |
|---|---|---|---|
| text | 0/10 | 0/10 | 0.0000 |
| vector | 7/10 | 10/10 | 0.8500 |
| hybrid，30 天半衰期 | 1/10 | 8/10 | 0.2777 |
| hybrid，60 天半衰期 | 3/10 | 9/10 | 0.4635 |
| hybrid，90 天半衰期 | 4/10 | 9/10 | 0.5700 |
| hybrid，120 天半衰期 | 5/10 | 9/10 | 0.6500 |
| hybrid，180 天半衰期 | 7/10 | 9/10 | 0.7667 |
| hybrid，365 天半衰期 | 7/10 | 9/10 | 0.7625 |
| hybrid，近似无衰减（1e12 天） | 8/10 | 8/10 | 0.8000 |

10 条改写问句在 text 模式没有命中标签所指的段落，反映本组问句的词面召回缺口。新旧两组
问句和主题不同，不能把指标差值单独归因于改写。该结果仅适用于本组问句、快照和直接
`search()` 调用，不等同公开工具或实际对话的端到端效果。

## 等价摘要诊断

近似无衰减时两条原始来源排在前八之外。以同一生产入口将诊断返回深度扩到 40 后，
ZIP 变体清理的原始日记位于第 11，`chunkMarkdown` 注解修复的原始日记位于第 22。
两条最终分数分别为 0.53695、0.46376，均高于 0.35 分数门槛，不能归因为门槛过滤。
深度 40 只是排名诊断，不计入 recall@8。

人工逐字复核发现，这两条查询的首位 `MEMORY.md` 摘要分别在第 16、22 行包含完整答案。
摘要文件与快照的 SHA-256 同为
`a59a45e1237910e090f21cbf32238474b1c3c685c2261d33db9cfa7cce3d9ea4`。
因此，这两条“未命中指定原始来源”不能计作“没有召回答案”。

`companion-equivalent-truth.json` 单独保留这两条人工核对过的原始来源和等价摘要标签，
SHA-256 为 `e89b20af45fd0bca2e2e8034242a0f81e2d9b2d71a6bcad7d254bce711ba56b9`。
默认 hybrid 和 vector 的首位命中均为 2/2，近似无衰减 hybrid 也为 2/2；text 为 0/2。
这是对上述两条问句的诊断复测，不是新增的两个独立样本，也不把全部检索结果自动视为正确答案。
原始来源集保持不变；两套结果并列，避免用标签修改掩盖来源定位与答案召回的差异。

## 无答案样本与回归

评估器以显式 `noAnswer: true`、`expected: []` 表示无答案标签，分别报告各模式的空结果数、
误返查询数和拒绝率，不混入正例的 recall/MRR 分母。这里的“拒绝”只指检索返回空结果，
不证明生成模型会拒答。

隔离 writer 探针使用已知向量，覆盖真实检索路径的正确空返回和误返计数。真实记忆语料尚无
人工审定的无答案真值，本轮不报告真实模型的负例拒绝能力。样本不足仍是生产调参的限制。

`probe-memory-eval.mts` 14/14、既有 `probe-memory-retrieval.mts` 20/20 通过；包审计
`--check` 无漂移，服务脚本语法检查通过。针对评估脚本的临时类型配置报告 2453 条已知裁剪树
错误，评估脚本、`plugin/`、`extensions/`、`bootstrap.ts` 路径均为 0 错，不能表述为全程序类型检查通过。

## 关键词补查与剩余漏召回（2026-11-26）

以上表格保留为补查修复前的基线。`companion-answer-truth.json` 使用相同的十个问题，仅把
前述两条已逐字核对的 `MEMORY.md` 摘要列为等价答案；没有增加独立样本，也没有改写原始来源集。
该答案集 SHA-256 为 `3e378586cbd6edd06f61bdf01f510f675d35611a58352bb87ccbeb3ed2117bb9`。
修复前后使用完全相同的答案标签、快照、缓存、项目、时钟和参数。

| 口径与模式 | 修复前首位 / 前八 | 当前首位 / 前八 |
|---|---|---|
| 新十题，原始来源，text | 0/10 / 0/10 | 2/10 / 2/10 |
| 新十题，等价答案，text | 0/10 / 0/10 | 2/10 / 2/10 |
| 新十题，等价答案，hybrid | 3/10 / 8/10 | 3/10 / 8/10 |
| 新十题，等价答案，vector | 9/10 / 10/10 | 9/10 / 10/10 |
| 旧可测十四题，文件级，text | 10/14 / 10/14 | 10/14 / 12/14 |

独立断言核对两套十题和旧二十五题的逐项返回结果：当前 hybrid/vector 与修复前的路径、行号、
分数、顺序均相同，旧集的十一条缺失来源也没有被放宽标签。新十题 text 找回的是
`restore-plan` 和 `chunkMarkdown` 两题。旧十四题 text 的 MRR@8 为 0.7857；原值 0.7143。

**补查边界**：对应记忆链 §5 lane 1b，上游
`manager-keyword-retrieval.ts:361-429` 的薄候选池补查最多使用六个提取词。适配器复用现有
同步正文读取器，按 chunk ID 合并并保留最高 BM25；项目、语料、日期和有效 chunk 条件均由
同一读取器执行。已经匹配且提词后 AND 表达式不变的关键词查询保留严格结果。没有导入上游
路径优先级、额外词面加分或 worker 管理，也没有更换现有生命周期或准入机制。

补查只用于 standalone text。将同样候选接入 hybrid 的独立试验使十题答案的前八命中从
8/10 降为 7/10；旧十四题虽从 10/14 增为 11/14，首位却从 9/14 降为 7/14，因此没有保留
这项 hybrid 接线。不能用关键词模式的一项提升抵销另一模式的已测退化。中文提词的前六项
经常是单字或双字，unicode61 的整段 Han token 不一定匹配；本轮没有自行更换分词规则。

**两条真实缺口**：答案集余下未进前八的是多窗口梦境日记重复，以及主题后缀日期过滤。
固定同一候选池，将上游 merge/select 默认组合的输出逐项对照生产 `search()`，十题全部
路径、行号、分数、顺序一致；随后分别只关闭 MMR、只关闭时间衰减。

| 问题 | 纯向量排名 | 默认候选排名 / 分数 | 仅关闭 MMR | 仅关闭衰减 |
|---|---|---|---|---|
| 多窗口梦境日记重复 | 1 | 11 / 0.344429 | 候选 16，仍被 0.35 门槛排除 | 首位，0.522057 |
| 主题后缀日期过滤 | 2 | 16 / 0.348319 | 候选 18，仍被 0.35 门槛排除 | 首位，0.540293 |

这两条在候选集中，默认衰减后分数低于 0.35；MMR 改变位置，关闭它仍不能过门。仅关闭衰减
时十题答案都首位命中，但这是同一项目的事后消融，不能证明旧记忆全局免衰减安全。默认
30 天半衰期、0.35 门槛、MMR 和生产混合排序均保持原值。

**当前验证**：关键词专用探针 9/9（其中真实 writer→检索的对话句回归在原代码失败）、
评估器探针 14/14、公开检索及来源探针 21/21。包审计无漂移；服务脚本语法、diff 空白检查
通过。plugin/capture 类型门分别报告 2456/254 条裁剪树错误，自有路径均为 0；含评估器和
新关键词探针的专用门 2453 条，自有路径为 0，与先前专用门总数一致。
这些验证没有运行 OpenCode CLI、安装器或重启服务，不代表当前源码已在 live 装载。

报告位于本机 `Temp/opencode/`：`eval-answer-before-2026-11-26.json`、
`eval-answer-final-2026-11-26.json`、`eval-line-final-2026-11-26.json`、
`eval-old-final-2026-11-26.json` 与 `eval-answer-ranking-diagnosis-2026-11-26.json`。
其中试验接入 hybrid 的报告另列为 `eval-answer-after-2026-11-26.json`，不代表当前行为。

## 多项目与限定语料后续评估

同一旧快照的其他三个项目十题、实际跨项目上下文、项目隔离对照和四条限定语料负例，见
[多项目评估记录](companion-cross-project-baseline.md)。该记录区分各自在来源项目中查询与
从 mem-plus 查询其他项目，保留了后者 hybrid 前八 0/10 的真实缺口；不据此调整生产参数。

## 复测

已有快照和向量缓存时可离线重跑。缺少查询向量时要求嵌入服务已经热启动；评估器不启动服务。
PowerShell 的逗号列表须加引号。`--prepare` 仅在目标快照不存在时，以 `VACUUM INTO` 创建独立快照。

```powershell
bun scripts/probe-memory-eval.mts
bun scripts/probe-memory-keywords.mts
bun scripts/probe-memory-retrieval.mts
bun scripts/eval-memory-retrieval.mts --snapshot "$env:LOCALAPPDATA\Temp\opencode\eval-snap.db" --cache "$env:LOCALAPPDATA\Temp\opencode\eval-cache-validated.json" --output "$env:LOCALAPPDATA\Temp\opencode\eval-answer-final-2026-11-26.json" --truth docs/benchmarks/companion-answer-truth.json --now 2026-11-26
bun scripts/eval-memory-retrieval.mts --snapshot "$env:LOCALAPPDATA\Temp\opencode\eval-snap.db" --cache "$env:LOCALAPPDATA\Temp\opencode\eval-cache-validated.json" --output "$env:LOCALAPPDATA\Temp\opencode\eval-line-scoped-2026-11-26.json" --truth docs/benchmarks/companion-line-truth.json --now 2026-11-26 --sweep '60,90,120,180,365'
bun scripts/eval-memory-retrieval.mts --snapshot "$env:LOCALAPPDATA\Temp\opencode\eval-snap.db" --cache "$env:LOCALAPPDATA\Temp\opencode\eval-cache-validated.json" --output "$env:LOCALAPPDATA\Temp\opencode\eval-equivalent-scoped-2026-11-26.json" --truth docs/benchmarks/companion-equivalent-truth.json --now 2026-11-26
```
