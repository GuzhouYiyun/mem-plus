# 多项目、跨项目与限定语料负例（2026-11-26）

本轮只补评估与证据，不修改生产检索器、配置或排序常量。版本仍为 0.3.8。
使用原有 `eval-snap.db`、同模型查询向量缓存和 `2026-11-26T00:00:00Z`，没有取新活区快照。
只读复核前后的快照 SHA-256 均为
`6169dcfbe5a2f7292e056905566390c65377cc0255595b726ae716b082940f13`。

## 标签和实际查询上下文

`companion-cross-project-truth.json` 的十题依据已读来源编写，答案均有行范围和 SHA-256。
八个来源文件在快照和原路径均存在，正文与快照 hash 相同。先固定问句与答案行，再看本组结果；
这仍是代理依据捕获记录构造的小样本，不是独立盲测或最终回答正确率。

| 来源项目 | workspace | 规范项目键 | 目录 slug | 题数 |
|---|---|---|---|---|
| Harmony_oldman | `C:\Users\21991\Desktop\Harmony_oldman` | `path:C:\Users\21991\Desktop\Harmony_oldman` | `harmony_oldman--6973dd` | 2 |
| C++ | `C:\Users\21991\repos\c++` | `path:C:\Users\21991\repos\c++` | `c--e0ae4a` | 4 |
| 用户目录 | `C:\Users\21991` | `path:C:\Users\21991` | `21991--712362` | 4 |

每题的 workspace 与排序项目键写在标签中，报告逐题保存实际 workspace、目录 slug、排序键和
SQL 过滤条件。上述十题默认仅有 `corpus: memory`，没有项目或日期过滤。
报告顶层的 mem-plus workspace/项目键是未指定逐题上下文时的后备值，不覆盖这些逐题设置。

`activeProjectKeys` 只参与 hybrid 的项目排序，不代表隔离。`filters.project` 使用目录 slug，
只保留该项目目录；`currentProjectOnly` 使用实际 workspace 的 slug，同时保留记忆根目录的
全局文件。standalone text/vector 不经过 hybrid 项目排序。

## 各自在来源项目中查询

| 来源项目 | text 首位 / 前八 | hybrid 首位 / 前八 | vector 首位 / 前八 |
|---|---|---|---|
| Harmony_oldman | 0/2 / 0/2 | 1/2 / 1/2 | 2/2 / 2/2 |
| C++ | 0/4 / 0/4 | 4/4 / 4/4 | 4/4 / 4/4 |
| 用户目录 | 3/4 / 4/4 | 3/4 / 4/4 | 3/4 / 4/4 |
| 合计 | 3/10 / 4/10 | 8/10 / 9/10 | 9/10 / 10/10 |

合计 MRR@8 分别为 text 0.3143、hybrid 0.8500、vector 0.9125。
这衡量多个项目各自上下文中的召回，不能表述成从任意项目跨项目查询也有 9/10 命中。

未命中题为 iot_db 的归属，标签是 Harmony 原始会话记录第 398–404 行。该答案在向量模式首位；
hybrid 严格关键词候选没有它。固定候选池，用上游 merge/select 组合重放默认结果，与生产入口
逐项一致后，再分别只关闭 MMR、只关闭时间衰减：

| 诊断 | 答案候选排名 | 答案分数 | 最终排名 |
|---|---|---|---|
| 默认 | 141 | 0.1881263021 | 未进入结果 |
| 仅关闭 MMR | 175 | 0.1881263021 | 未进入结果 |
| 仅关闭时间衰减 | 1 | 0.4632212916 | 1 |

默认分数低于 0.35 门槛。原始向量相似度为 0.6617447022；该 chunk 没有项目注解，不能用目录
猜补 `projectKey`。60、90 天半衰期下仍未命中，180 天下命中。全十题近似无衰减时首位均命中，
这是事后诊断，不足以支持全局取消衰减。

该来源还有时间语义差异：文件名日期是 **2026-10-18**，但第 396 行的答案消息时间为
**2026-11-14T15:11:23.824Z**，文件头的 updated 为 **2026-11-14T15:33:00.308Z**。
当前 `temporal-decay.ts` 先取 memory 文件名日期，早于 mtime 分支，因此按 39 天计算该段年龄，
不是按答案消息的约 11.37 天。会话快照作为 dated memory 入库时，这种文件日期与消息日期的
适配差异仍未处理；本轮没有改文件名、来源类别或时间依据来迎合样本。

## 从 mem-plus 查询同样的其他项目事实

保留同十条问句、标签、候选池、时钟和缓存，只改变实际查询上下文；不加项目过滤。

| hybrid 排序上下文 | 首位 | 前八 | MRR@8 |
|---|---|---|---|
| 各题自己的项目键 | 8/10 | 9/10 | 0.8500 |
| 空项目键 | 3/10 | 6/10 | 0.4250 |
| mem-plus workspace 与 `github.com/GuzhouYiyun/mem-plus` | 0/10 | 0/10 | 0.0000 |

text/vector 在 mem-plus 上下文中的逐项返回与来源项目上下文相同。hybrid 的跨项目漏召回真实
存在；不能因为查询时所在项目不同，就把这些有明确来源的题改标为无答案。默认的项目乘数、
时间衰减与分数门槛保持原值，本轮没有用测试结果反向调参。

## 显式项目隔离对照

`companion-project-controls-truth.json` 从上述十题中取三个已有问题，每题分别用目录项目过滤
和 `currentProjectOnly` 查询，共六次。它们是重复对照，不是六道独立新题。
hybrid 六次均首位命中；text 为首位/前八 2/6、2/6，vector 为 4/6、6/6。

逐项断言该组与下述负例的全部 110 条 text/hybrid/vector 返回：项目路径和日期均符合过滤条件，
零越界。全局根文件按 `currentProjectOnly` 的既有约定允许出现；项目目录过滤不作该例外。
隔离 writer 探针另用不同排序键验证：排序键不能替代目录过滤，日期过滤会排除无日期根文件。

## 限定语料的四条无答案题

`companion-scoped-negative-truth.json` 只针对两个明确的项目/日期范围：C++ 的 2026-11-16，
以及用户目录的 2026-11-16。前者完整语料一个文件，后者三个文件。代理通读四个完整文件后，
构造了背包实例参数、性能测试硬件、键盘订单和升级包校验值四道题；所问细节在限定正文中未记载。
这些标签尚未经过独立人工审定，也不声称完整记忆库没有相关答案。

每题使用明确的 `project`、`since`、`until`，并以 `reviewedScope` 列出该范围在固定快照中
全部来源的 hash。评估前核对完整索引来源集合、各来源在快照中的 hash 与现存正文 hash；索引新增/删除来源
或已审正文改变时拒绝沿用标签。这验证语料版本，不自动证明语义上的答案缺失。

| 模式 | 空返回 | 非空返回 | 空返回率 |
|---|---|---|---|
| text | 2/4 | 2/4 | 50% |
| hybrid | 0/4 | 4/4 | 0% |
| vector | 0/4 | 4/4 | 0% |

非空结果含相关主题，不能直接回答标签所问的细节。这里仅测严格的检索空返回；不等同于模型
回答时的拒答率、幻觉率，也不证明相关上下文本身不该返回。四题单列，不混入正例分母。

## 中文关键词限制

六道 text 未命中题的前六个补查词均未在前 200 个严格结果中命中答案段。例如 N 皇后题依次为
`皇`、`后`、`逐`、`格`、`回`、`溯`；iot_db 题依次为 `当`、`时`、`查`、`出`、`当时`、`时查`，
尚未轮到后面的 ASCII 标识符。不能把全部词的全文扫描结果当作当前六词上限下的结果。

本机上游 `manager-search.ts:230-263,308-397` 的 unicode61 正文查询仍使用整 token MATCH；
成功执行但零结果时，不自动转子串查询。其 `:293-303` 的 Unicode 子串扩展属于路径检索计划，
不能据此声称上游正文已支持相同能力。更换 tokenizer、增加正文子串扫描或重排提词顺序均需要
单独说明适配差异与质量验证，本轮没有悄悄引入。

## 验证与复测

**快照只读性**：本轮额外的字节 hash 检查发现，旧评估器调用 `openIndexAt()`，会对 undated
来源重复执行 `day = ''` 回填。即使日期值不变，也会触发来源修订与 FTS 维护；早期诊断报告中
的整个数据库文件 hash 因此不能当作后续运行的固定值。捕获此路径的回归在旧评估器上失败，
修订号实测从 9 增至 10。当前评估器直接以 `DatabaseSync(..., {readOnly: true})` 打开已有
生产 schema 的快照；不再在评估时迁移或回填，生产打开逻辑保持原样。

六组共 65 条标签的只读复核中，数据库字节 hash 前后相同，修订号均为 204917；三种模式的
全部路径、行号、分数、顺序和正负例汇总与原报告相同。旧诊断报告的物理 hash 保留为当时记录，
以 `eval-snapshot-readonly-check-2026-11-26.json` 记录本次不变性断言。

评估器隔离探针 17/17、关键词探针 9/9、公开检索与来源探针 21/21。原答案十题、原始行级十题、
旧二十五题的全部 text/hybrid/vector 路径、行号、分数和顺序与既有 final 报告逐项相同。
包审计无漂移，服务脚本语法与 diff 空白检查通过。专用类型门仍为 2453 条裁剪树错误，
评估脚本、plugin、extensions、bootstrap 自有路径错误为 0，不代表全程序类型检查通过。

三个标签文件 SHA-256：

| 文件 | SHA-256 |
|---|---|
| `companion-cross-project-truth.json` | `d579afbc557d2b14d4f11a87a6b94115265a29bad4dfeae12d36a0aa9a3c7790` |
| `companion-project-controls-truth.json` | `7ebe7e2f1651d74f359571f296503aaad695c84fc7968a4209d9f29a3b81d3a4` |
| `companion-scoped-negative-truth.json` | `0113cdfc688ae6bd83e00bb3129433d21c1b87397ebe9ad025b24448ecac4543` |

报告保存在本机 `Temp/opencode/` 下的 `eval-cross-project-final-2026-11-26.json`、
`eval-project-controls-final-2026-11-26.json`、`eval-scoped-negative-final-2026-11-26.json`、
`eval-cross-project-diagnosis-2026-11-26.json`。旧三组复核报告为
`eval-{answer,line,old}-scope-check-2026-11-26.json`。只读复核报告另存为
`eval-{cross-project,project-controls,scoped-negative,answer,line,old}-readonly-2026-11-26.json`。
本轮没有安装、重启服务、重建安装包或发布。

```powershell
bun scripts/probe-memory-eval.mts
foreach ($cohort in @('cross-project', 'project-controls', 'scoped-negative')) {
  bun scripts/eval-memory-retrieval.mts --snapshot "$env:LOCALAPPDATA\Temp\opencode\eval-snap.db" --cache "$env:LOCALAPPDATA\Temp\opencode\eval-cache-validated.json" --output "$env:LOCALAPPDATA\Temp\opencode\eval-$cohort-readonly-2026-11-26.json" --truth "docs/benchmarks/companion-$cohort-truth.json" --now 2026-11-26 --sweep '60,90,180'
}
```
