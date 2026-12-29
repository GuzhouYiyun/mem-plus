# 开发验证导航

`probes/` 放可执行回归与校准脚本，`eval/` 放质量评估程序，
`scenarios/memory/` 保留声明式验收场景。场景 YAML 不等于已执行的测试。
仓库没有统一测试运行器或 `npm test`；按改动范围执行相应入口。

以下命令均从仓库根目录执行。使用 Bun 的脚本直接运行 TypeScript；
Node 入口保留 `.mjs`。每个探针的注释说明具体隔离方式与依赖。

## 隔离回归

| 范围 | 命令 | 验证内容 |
|---|---|---|
| 对话捕获 | `bun qa/probes/probe-capture-contract.mts` | 真实捕获、落盘和索引，受控宿主与模型；可传离线消息 JSON |
| 偏好语义范围 | `bun qa/probes/probe-preference-scope.mts` | 受控模型下的近期上下文、全局/项目路由、项目注解、隔离注入、不明范围拒绝、范围内纠正及当前消息锚点 |
| 偏好纠正 | `bun qa/probes/probe-preference-corrections.mts` | 合成会话及受控分类结果，验证同范围全文优先、唯一片段回退、歧义跳过和下一会话注入 |
| 无答案检索 | `bun qa/probes/probe-no-answer.mts` | 对照文本搜索和自动推送，使用临时回环服务模拟不可用、正交和同主题向量。`negativePush` 报告无答案时的注入次数，不衡量最终回答 |
| 新旧记录冲突 | `bun qa/probes/probe-retrieval-history-conflict.mts` | 互换入库顺序，向量并列时不得用旧值占据末位；对照唯一最高分、自动召回和单结果 |
| 检索留出样本 | `bun qa/probes/probe-retrieval-holdout.mts` | 两个合成项目，分别记录原始来源行与等价摘要的排名，回读所有引用；保留日期、排序和无答案漏召或误召，不测最终回答 |
| 单侧日期补查 | `bun qa/probes/probe-retrieval-boundary.mts` | 上下限、原有次序与分数、同主题干扰、歧义、候选截断、项目和自动召回边界；`--timing` 增加 1,000 份同主题笔记，交替测量 100 对查询 |
| 重复问句补查 | `bun qa/probes/probe-retrieval-echo.mts` | 覆盖多个快照、带后缀日记、保留原结果排序与分数、项目和日期限制、公开记忆库及自动召回边界；可选 `--timing` 测量合成负载 |
| 旧偏好注入隔离 | `bun qa/probes/probe-semantic-preference-injection.mts [MEMORY.md]` | 归属复用、逐轮相关性、429 冷却与原轮次恢复、原文锚点、超时与并发改源；真实 hook/FTS/文本/向量/混合检索，覆盖跨块工具输出、角色切换、偏好副本、旧索引升级窗口及显式历史访问。可传现场文件，只读复制到隔离环境，模型响应受控 |
| 大快照索引 | `bun qa/probes/probe-index-stall.mts` | worker 线程不阻塞宿主、并发读写和失败回滚；相同快照跳过发布、尾部追加统计触发 FTS 的行操作、等长修改刷新 FTS 与后续补扫 |
| 索引启动锁 | `bun qa/probes/probe-index-open-lock.mts [隔离包目录]` | 三个连接异步等待同线程写锁释放、全文检索、超时、非数据库错误与完整性；插件入口的 `contention` 场景另验重试后注册检索工具 |
| 记忆生成与推理强度 | `bun qa/probes/probe-hosted-variant.mts` | 目录别名、档位设置、JSONC 保存与重置、受控宿主生成，可追加隔离安装副本目录 |
| 记忆库与设置重启 | `bun qa/probes/probe-web-library.mts` | 真实 HTTP、临时 SQLite 索引与文件，覆盖项目范围、日期与中文关键词、来源核对、提炼队列互斥计数、延后重读、删除与缺源暂停、精确恢复、保存与重启状态。提炼结果与重启使用替身，可追加隔离安装副本目录 |
| 压缩前保存 | `bun qa/probes/probe-memory-flush.mts` | 12 项：真实会话身份、会话与压缩周期去重、并发、共享副本遗忘、索引清理及墓碑防回流 |
| 旧摘要来源审计 | `bun qa/probes/probe-legacy-flush-audit.mts` | 精确消息/事件证据、未知与冲突、跨项目撞键、归档身份、围栏排除及只读验证；不执行补登记 |
| 旧摘要迁移与读取围栏 | `bun qa/probes/probe-legacy-flush-migration.mts` | 隔离迁移、恢复、受管副本准入、遗忘、缓存注入及异步检索发布；不迁移真实记忆 |
| 记忆检索 | `bun qa/probes/probe-memory-retrieval.mts` | 写入、召回通道、同一行多块的身份与关键词回退、显式历史排序与自动召回边界、公开工具、来源行号、长段落与中文项目范围、标题改名时的独立连接并发发布，以及 reconcile、auto-embed、repair、召回预热退出等待 |
| 日期过滤与排序 | `bun qa/probes/probe-retrieval-dates.mts` | 公开 `memory_search` 三种模式的单侧与双侧日期边界、无日期文件、跨月和带后缀日记；固定时钟对照时间衰减，核对问句补查的日期和项目范围 |
| 跨日会话快照 | `bun qa/probes/probe-snapshot-turn-day.mts` | 同角色跨本地午夜、围栏示例、长消息续块、三种检索模式及逐行回读；改时间后保留向量，混合搜索发布前复核日期。旧索引定向刷新见记忆检索探针。留出样本中的三次文件日上限查询单列为越界负例 |
| 向量队列重载 | `bun qa/probes/probe-embed-reload.mts` | 两个工作区共用临时索引，分别重载和唤醒；用相同的模拟向量检验项目隔离，再按命中行号用 `memory_get` 核对最新分块原文 |
| 新记忆向量化全链路 | `bun qa/probes/probe-a1-new-memory.mts` | 约 65 秒。模拟宿主和回环向量服务，保留生产静默期；正常会话写入 Markdown，经 FTS、冷态等待、第二次写入唤醒、向量命中，最后逐字回读。同路径 Wiki 不参与向量化 |
| 推送查询唤醒 | `bun qa/probes/probe-push-wake.mts` | 临时回环服务模拟无命中、无效响应、服务加载中、空队列、卸载后迟到响应和通知异常；验证维度不符或正交时，即使阈值为零也不能仅凭关键词推送 |
| 自动向量预算 | `bun qa/probes/probe-embedding-budget.mts` | 可追加隔离安装目录；单批停止、冷服务保留有限路径且不轮询、查询成功与探测竞态、耗时预算、前台让路、跨项目准入及批次冷却 |
| 向量请求调度 | `bun qa/probes/probe-embedding-service.mts` | 真实 HTTP 双跳取消、请求总超时、响应中断、端口发现总预算、查询优先、队列容量、冷服务准入、逐分块并发及迟到写入围栏；不启动真实推理引擎 |
| 推理服务生命周期 | `bun qa/probes/probe-service-lifecycle.mts` | 停止与卸载会取消并排空活动查询/探活；外部服务保留；临时停止后客户端可复用；不启动真实推理引擎 |
| 推理子进程归属 | `node --import tsx qa/probes/probe-service-process.mts` | 准备超时后保留同一进程、启动错误、退出等待、并发停止、强杀失败重试及真实 Node IPC 关停；不启动真实推理引擎，可追加隔离安装目录 |
| 中继进程生命周期 | `node qa/probes/probe-inference-lifecycle.mjs` | 生产启动与关停函数、原生子进程异步失败/强杀/退出确认、并发 shutdown、准备竞态、迟到健康响应及真实 IPC 清理延迟；不启动真实推理引擎，可追加隔离安装目录 |
| 召回例句准备 | `bun qa/probes/probe-recall-preparation.mts` | 分批保留进度、前台取消、总耗时边界、冷服务拒绝及逐条例句暖状态复查 |
| 关键词检索 | `bun qa/probes/probe-memory-keywords.mts` | 严格 FTS、CJK 回退及派生索引修复 |
| 评估器回归 | `bun qa/probes/probe-memory-eval.mts` | 真实索引与评估器的路径、标签、版本、缓存和评分边界 |
| 梦境日记 | `bun qa/probes/probe-dreaming-project-notes.mts` | 跨午夜、晚到补写、失败重试、旧日记保留、并发修改和撤回、补写预算 |
| 长期整合 | `bun qa/probes/probe-scene-consolidation.mts` | 场景提炼、来源门、并发校验、项目边界、手写条目保护和遗忘擦除。隔离样本另测已知合并版本的文件恢复、重复恢复与手写改动冲突；仅恢复文件仍保留晋升状态和日记记录 |
| 复习问答 | `bun qa/probes/probe-rehearsal-source.mts` | 正式遗忘、墓碑过滤、生成期间撤回、同文件独立来源及手写内容保护 |
| 遗忘与归档副本 | `bun qa/probes/probe-memory-forget.mts` | 32 项：全副本清理、共享内容保留、墓碑防回流、冲突与越界拒绝、失败重试和跨进程互斥 |
| 精准遗忘 | `bun qa/probes/probe-forget-fragments.mts`、`bun qa/probes/probe-forget-fragments-http.mts` | 混合换行、大快照、确认令牌、并发修改、索引失效、真实回环 HTTP 与脱敏 |
| 遗忘后重写与回读 | `bun qa/probes/probe-fragment-guard.mts`、`bun qa/probes/probe-memory-source-fragments.mts` | 快照重建、项目移动、采集重投、原文回读及相邻消息保留 |
| 精准遗忘界面 | `node qa/probes/probe-web-fragments-ui.mjs <含 node_modules 的目录>` | 需要 playwright-core、Edge 和 web 依赖；使用模拟接口检查选区、遮掩、确认和窄屏 |
| 精准遗忘联调 | `bun qa/probes/probe-web-fragments-e2e.mts [依赖目录]`、`bun qa/probes/probe-fragment-copies.mts` | 构建 web/dist 后，使用临时 Edge 与真实回环服务；另测暂存、短期召回和整合备份 |
| 精准遗忘后的归档恢复 | `bun qa/probes/probe-fragment-archive.mts` | 验证快照、每日记忆的归档身份与改写后哈希，拒绝冲突 |
| 精准遗忘后的压缩前保存 | `bun qa/probes/probe-flush-forget.mts` | 按回复来源过滤、保留后续消息、抽取期间遗忘、来源不可用时停止 |
| 遗忘候选发现实验 | `bun --no-env-file qa/probes/probe-forget-discovery.mts` | 只在内存中比较字面、模拟向量、会话来源和联合候选；人工复核为理想假设，不验证真实模型或实际删除 |
| 记忆期限归档 | `bun qa/probes/probe-memory-archive.mts` | 归档规则与生命周期、真实捕获/快照、恢复/遗忘、HTTP 鉴权、关停时 64 请求突发拒绝与 8 个在途 reindex 排空、非法配置保留原文件 |
| 六十天负载与共享文件遗忘 | `bun qa/probes/probe-archive-capacity.mts` | 默认缩小容量门槛；`--full` 写入超过五万个真实分块，可能耗时十几分钟；`--shared-forget` 单测即时检索、并发遗忘和刷新失败后的后台恢复 |
| 上游会话冷存储 | `bun qa/probes/probe-host-cold-storage.mts` | 真实 worker 归档与恢复往返；与记忆期限归档分开验收 |
| 上游会话 worker | `bun qa/probes/probe-host-session-worker.mts` | 取消、目标发现及缺失会话处理 |
| 引导注入来源门 | `node qa/probes/probe-bootstrap-gate.mjs` | esbuild 打包入口与来源准入；需 esbuild |
| 嵌入服务健康接口 | `node qa/probes/probe-runtime-health.mjs` | 直接执行生产 `/health` 处理器，不启动服务 |
| 引擎版本保留 | `node qa/probes/probe-runtime-retention.mjs` | 临时文件系统、并发锁、版本与失败清理 |
| 自动引擎准备 | `node qa/probes/probe-runtime-preparation.mjs` | 内置 Vulkan 优先解压、版本查询扩页与临时断网重试、限流及取消、校验解压后发布清单、下载失败及强制退出时保留原清单、本地 HTTP 中断及重定向续传、错误范围与损坏前缀、请求和响应体停滞切换、持续传输、遇锁退出、下载与解压预算、关停取消、锁和暂存清理、真实可控子进程回收；可追加隔离安装目录 |
| 引擎准备日志 | `bun qa/probes/probe-runtime-align.mts` | 真实 Node 子进程双流分段、UTF-8、尾行、超长行、异常和关闭顺序；可用 `node --import tsx` 复测 |
| 引擎保留配置 API | `bun qa/probes/probe-runtime-retention-api.mts` | 隔离设置的校验与配置读写 |
| 安装升级发布 | `node qa/probes/probe-installer-upgrade.mjs` | 新装与增量替换、独立并发读取、输入校验、旧模块清理、用户文件保留、链接边界与 Windows 文件占用；只操作临时夹具 |
| 卸载与可选数据删除 | `node qa/probes/probe-installer-uninstall.mjs` | 原样编译生产卸载段，真实加载原生库的占用与释放、失败报错和重试、默认保留、显式删除、中文路径与 junction 边界，以及实际向导复选框与返回导航；仅 Windows + NSIS，所有数据与注册表隔离 |
| 卸载 UI 探针清理 | `pwsh -NoProfile -File qa/probes/probe-uninstall-ui-cleanup.ps1` | 直接执行 UI 驱动的清理代码，真实 Windows 文件锁验证短暂占用后清理、永久占用有界报错；仅操作临时文件 |

`probe-bootstrap-gate.entry.ts` 与 `probe-recall-push.entry.ts` 是配套构建入口。
宿主冷存储、宿主 worker 和场景整合探针仍包含本机临时路径；其他机器运行前需调整，
不能把这些入口视作跨平台测试套件。环境探针要求系统临时目录下已有 `opencode/`。

安装副本验证需要显式参数，只能指向专用测试副本和独立测试目录：

```text
bun qa/probes/probe-installed-capture.mts <installed-package> <isolated-test-root>
```

此入口会执行插件 setup 和模拟宿主 hooks，验证确认写入失败、进程重启恢复、
事件捕获与索引、模型查找失败后无新消息定时补采（受控时钟）、已提交回退和取消排队的精确消息排除、重复投递与暂存回退、快照退出等待、占用率读取退出等待、flush 模型退出等待，
以及向量已启用时启动、重复 reconcile、真实 HTTP 快照恢复零推理请求，
另以真实事件与延迟定时器验证下一轮未完成回复保持 pending，
以及死进程遗留文件锁与未过期 KV 锁后的落盘、启动补采，活锁超时后同一轮重试落盘并索引，
并验证历史缺口显式报因、不阻断有效提示、原文恢复后只采集一次，重复会话删除事件暂停同会话待采集项，以及快照发布遇到文件锁超时后不重读历史、同轮写入一次。另验模型查找失败及连接拒绝后按时唤醒并写入索引，冷模型排队、重载、查询唤醒、向量命中与原文行回读，共十五个场景；
退出后才关闭 SQLite 宿主状态。
不能把真实插件安装目录当测试副本。

## 新增边界回归

| 范围 | 入口 | 验证边界 |
|---|---|---|
| 会话终止与快照 | `bun qa/probes/probe-session-boundaries.mts` | 同名会话隔离、连续改名和未命名旧路径复用、同时间与入库失败时保留旧索引、历史原文保留、持久历史分页、旧路径所有权、并发快照两种完成顺序、读取或重命名失败恢复、写后登记清理失败时补扫最新回复并核对 FTS 与分块数、未完成回复等待及最终只结算一次 |
| 编辑接口与目录选择 | `bun qa/probes/probe-web-write-boundaries.mts` | 真实鉴权 HTTP 请求、非法正文拒绝且保留字节、显式空串保存、无 UI 子进程等待时宿主继续响应 |
| 安装依赖退出码 | `node qa/probes/probe-installer-dependencies.mjs` | 原样提取生产 SecDeps 编译、npm/Bun 成功与失败组合、命令缺失、失败后不继续；仅 Windows + NSIS |
| 工作区锁恢复 | `bun qa/probes/probe-memory-workspace-lock.mts` | 强制终止遗留锁、PID 复用、四进程接管、活锁与未知所有者保留、恢复中换锁及失败释放；可传隔离安装副本目录 |
| 记忆管理中心端口接管 | `bun qa/probes/probe-web-takeover.mts` | 可追加隔离安装目录；启动和交接时首次 503、持续失败有界回退、其他服务占用与接管地址更新、停用后不再重绑、两窗口竞争时恰好一个服务、忽略 `web.enabled`、`web.dir` 失效回退随包页面 |
| 捕获历史缺口 | `bun qa/probes/probe-capture-history.mts` | 原始锚点缺失、接口失败、分页循环分别报因；记录与抽取次数保留；每轮会话单次扫描、局部读失败隔离、连续失败退避、到期恢复、完整快照提前恢复、跨工作区和会话隔离；HTTP 503 跨轮退避，502、503 后宿主找不到指定模型时的恢复、耗尽与错误分类 |
| 重复分块索引 | `bun qa/probes/probe-index-chunk-conflicts.mts` | 长行重复片段、物理行号与快照投影、FTS 完整性、向量保留及模型隔离、语料隔离、SQL 失败回滚、调用方事务和独立读者可见性 |
| 来源读取边界 | `bun qa/probes/probe-memory-source-boundaries.mts` | 公开 memory_get 的 promotion 分页归属、章节及闭合边界、fenced/quoted/listed/HTML 示例、CRLF、真实消息 ID 与空页；宿主和存储均隔离 |

## 需要已有向量服务的校准

这两项会请求指定服务生成嵌入，不会自行安装模型。服务地址可作为首参数传入；
默认 `http://127.0.0.1:4748`。结果受模型、语料和服务状态影响。

```powershell
node qa/probes/probe-recall-gate.mjs
pwsh -File qa/probes/build-rpush.ps1
node qa/probes/probe-recall-push.mjs
```

`build-rpush.ps1` 的 bundle 写入 `%TEMP%\opencode\rpush-build\`。
生产导入闭包变化后需重建；探针可用 `RPUSH_BUILD` 指向另一份 bundle。

## 检索质量评估

`bun qa/probes/probe-contextual-recall.mts [隔离包目录]` 通过真实 prompt/context 钩子和测试替身比较全文检索候选，不改变正式推送。原有 20 例后再跑三个隔离项目：`development` 的 16 例用于调整规则，`transfer` 的 8 例在规则冻结后单独计分。对照本条消息、最近标识、按意图筛选、同时检查用户原话与轮次状态。`correct` 统计注入正确来源，`wrong` 统计正例注入错误来源，`falsePush` 统计负例收到注入。跨项目、已移除来源回流会直接报错。留出成绩只报告，不能用脚本退出码判断是否适合上线。样本和轮次均为合成数据，没有评估模型最终回答。

`bun qa/probes/probe-task-evidence.mts` 分别测试无标识短句和明确点名的请求，比较最近标识、当前标识、双方共享标识和明确点名加执行状态检查。会话历史由替身提供。关注输出中的 `falsePush`：即使执行成功、标识相同，也可能仍处于计划阶段。脚本只断言检索范围与注入链路，候选规则的错误会保留在报告中。

以下评估命令加 `--text-only` 时不请求服务、不读写向量缓存，仍需提供独立 `--cache` 路径作冲突检查。

加 `--diagnose-text` 时，报告的 `cases[].textDiagnostic` 给出原样包含查询的分块数、命中文件数、单独搜索项目日常记忆的排名和两路交替取前八的排名。额外查询按标签明确指定的项目或当前工作区筛选，不从答案路径推断项目。仅用于排查重复引用，诊断排名不代表正式结果。

程序：[`eval/eval-memory-retrieval.mts`](eval/eval-memory-retrieval.mts)。
默认 truth 为 [`docs/benchmarks/companion-truth.json`](../docs/benchmarks/companion-truth.json)，
已有基线和其他 truth 也留在该目录。

```powershell
bun qa/eval/eval-memory-retrieval.mts --snapshot "$env:LOCALAPPDATA\Temp\opencode\eval-snapshot.db" --cache "$env:LOCALAPPDATA\Temp\opencode\eval-cache.json" --output "$env:LOCALAPPDATA\Temp\opencode\eval-report.json" --truth docs/benchmarks/companion-truth.json
```

快照必须存在；只有显式加 `--prepare` 才通过 `VACUUM INTO` 读取线上索引并创建快照。
评估以只读方式打开快照；缓存缺向量时会请求已就绪的嵌入服务。
输出和缓存不能覆盖快照、线上索引或 truth。需要可比结果时显式固定 `--now`。
合成探针证明评估器边界，真实模型质量仍由绑定来源和版本的 truth 评估。

## 维护与安装验证

包审计、依赖测量等入口见 [`scripts/README.md`](../scripts/README.md)。
安装器冒烟保留在 `installer/nsis/smoke.ps1`，与安装器构建文件共处。
该入口包含新装、独立进程并发读取入口时的覆盖升级、两个发布 helper 均失败时的
非零退出与旧载荷保留，以及最后的卸载与状态恢复；所有安装路径均为隔离副本。
向导驱动 `probes/probe-installer-uninstall-ui.ps1` 只向指定测试进程发送 Win32
消息，不使用全局鼠标或键盘。完整安装包覆盖目录页返回、稍后重启、卸载默认保留、
拒绝删除后重新确认。给 `smoke.ps1` 传入 `-ScreenshotDir` 和临时目录绝对路径可保存向导截图。
涉及安装器时，按项目约定隔离安装路径、注册表与 service 命令。
验证过程中不得调用 `opencode run/serve/service`，也不改动正在使用的插件安装。
