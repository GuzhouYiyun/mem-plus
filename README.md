# mem-plus · OpenCode 的本地记忆插件

换一个会话，继续上次的工作。你可以问 OpenCode：「上次为什么把连接池上限改成 20？找到当时的讨论，给我看原文。」mem-plus 可以按项目查找过去的对话、提炼出的决定和长期记忆，再按文件与行号回读来源。

[下载安装包](https://github.com/GuzhouYiyun/mem-plus/releases/latest) · [安装与验证](#安装) · [记忆管理中心](#记忆管理中心) · [工具参数](#工具) · [故障排查](#故障排查)

**先用全文检索就能开始。** 对话快照和记忆保存在本机的 Markdown 文件里，SQLite 负责索引。需要按意思查找时，再配置本地向量模型。这个手册对应仓库源码，已发布版本的功能和安装界面以对应 [Release](https://github.com/GuzhouYiyun/mem-plus/releases) 为准。

> **隐私与费用**：提炼条目、整理日记和部分召回会使用 OpenCode 配置的模型。若使用云端提供商，相关对话和记忆片段可能发给该提供商，并产生费用。向量计算在本机运行。使用前请确认项目允许保存对话与工具输出。

## 运行要求

| 组件 | 要求 |
| --- | --- |
| OpenCode | V2。当前源码使用 `@opencode/plugin` 2.0.20，可用 `opencode --version` 查看宿主版本 |
| Node.js | 22.5 及以上，需要 `node:sqlite`；建议使用较新的 LTS 版本 |
| Windows 安装器 | x64，约 33 MiB。安装依赖可能需要联网，请为依赖、索引和记忆文件预留空间 |
| 语义检索 | 可选。另备约 635 MB 的 GGUF 模型；可选 CPU、Vulkan 或 CUDA 引擎 |

## 安装

### Windows：双击安装器

1. 从 [GitHub Releases](https://github.com/GuzhouYiyun/mem-plus/releases/latest) 下载 `mem-plus-installer-<版本号>.exe`，双击打开。
2. 确认插件位置，点击「安装」或「更新」。通常保留默认位置。勾选「更改安装位置」才会进入目录选择页，已有记忆和模型不会随插件迁移。
3. **正在执行任务时，取消勾选「完成后自动重启正在运行的 OpenCode」。** 默认重启可能中断任务。等任务结束再手动重启；如果 OpenCode 尚未运行，下次启动并打开项目即可。
4. 查看完成页的安装和重启结果，再按下方步骤验证。

安装器包含插件与固定版本的 llama.cpp Vulkan 引擎压缩包。首次准备时会校验和解压。向量模型需另行下载。

### 手动安装：使用发行压缩包

下载 Release 附件 `mem-plus-<版本号>.tgz`。先结束正在运行的任务，停止共享服务，再把压缩包解到**空的插件目录**。以下是首次安装示例，将 `archive` 换成实际文件路径。若已有安装，请先看[更新](#更新)。

**macOS / Linux**

```bash
archive="$HOME/Downloads/mem-plus-0.3.8.tgz"
dest="$HOME/.config/opencode/plugins/mem-plus"
opencode service stop
mkdir -p "$dest"
tar -xzf "$archive" --strip-components=1 -C "$dest"
cd "$dest" && npm install
```

**Windows PowerShell**

```powershell
$archive = "$HOME\Downloads\mem-plus-0.3.8.tgz"
$dest = "$HOME\.config\opencode\plugins\mem-plus"
opencode service stop
New-Item -ItemType Directory -Force $dest | Out-Null
tar -xzf $archive --strip-components=1 -C $dest
Set-Location $dest
npm install
```

确认 `package.json` 和 `index.ts` 都在 `mem-plus` 目录顶层，依赖安装成功后再打开 OpenCode。示例使用默认配置目录和单层根目录压缩包。使用自定义路径时，可参考 [显式注册示例](opencode.example.jsonc)。自动发现和显式注册只选一种。Windows 以外的平台请先确认可用的推理后端，全文检索可以独立使用。

### 确认安装成功

1. 打开项目，在 `~/.config/opencode/mem-plus/mem-plus.log` 中查找**本次安装后**的 `plugin loaded` 和 `retrieval tools ready`。前者表示插件已加载，后者列出可用工具。
2. 打开 [记忆管理中心](http://127.0.0.1:4747/)。如果端口被占用，在日志中搜索 `http://127.0.0.1:`，按管理中心的实际地址访问。
3. 在测试项目完成一轮对话，例如「这次测试的代号是 `cobalt731`，请复述代号」。等快照写入后，在同一项目新开会话，发送：

   > 用 memory_search 搜索 cobalt731，再用 memory_get 读取命中行，告诉我文件名和行号。

能回读原文，说明快照、全文索引和检索工具已连通。简单对话可能不会单独提炼成条目。要验证语义检索，还需检查命中结果中的向量分数。

## 它是怎么工作的

| 时机 | mem-plus 做什么 | 在哪里核对 |
| --- | --- | --- |
| 一轮对话完成后 | 保存会话快照，调用模型提炼值得保留的内容。两者独立，模型可跳过无须记录的轮次 | 记忆库、项目日期文件、日志 |
| 文件写入后 | 更新全文索引。约每 5 分钟扫描一次外部编辑和新增文档 | 数据管理 → 更新文本索引 |
| 新一轮对话开始时 | 读取适用的偏好与项目规则，按当前问题选择相关记忆 | 偏好与规则、检索结果中的来源 |
| 每天首次完成对话时 | 所有工作区共享一次整理机会，汇总可用材料、生成日记、筛选长期记忆 | 梦境日记、`MEMORY.md` |

自动召回有范围和相关性限制。接续任务时，带上项目名、错误码、文件名或构建哈希，比只说「继续」更容易找到正确记录。遇到重要决定，要求模型回读原文，区分当时的计划、实际操作和验证结果。

## 记忆管理中心

在[记忆管理中心](http://127.0.0.1:4747/)可以查证一条记忆的来源、纠正偏好、恢复归档，或让助手忘记指定会话。多个工作区共用一个管理中心，编辑前请核对页面显示的项目。

通过对话纠正偏好时，尽量说出旧规则的完整内容和适用范围。自动提炼会先在同一范围内查找完整匹配，再尝试匹配唯一片段。如果有多条候选无法区分，插件会跳过这条纠正，并在日志中记录 `ambiguous correction`。

| 页面 | 可以做什么 |
| --- | --- |
| 记忆库 | 切换项目、筛选日期、搜索关键词、展开片段查看来源和行号；全局长期记忆单独选择 |
| 偏好与规则 | 编辑个人偏好、项目规则、助手身份与长期记忆。保存前检查目标文件路径 |
| 梦境日记 | 按日期或正文查看跨项目日记和整理摘要 |
| 数据管理 | 查看索引、生成向量、恢复归档、预览并执行按会话遗忘 |
| 设置 | 选择记忆生成模型，开关记忆查找、自动补充、长期整理、语义检索和电池省电功能。底部「高级设置」可调整阈值、保留期限和服务参数。点击「保存更改」写入配置 |
| 向量引擎 | 查看服务状态、切换后端、检查更新、管理已安装版本。引擎选择和开关直接保存 |

### 期限归档与恢复

默认关闭。在「设置 → 高级设置 → 保留期限」填入 `3` 到 `36500` 之间的整数，保留今天及之前的 N−1 个自然日。`0` 表示关闭。默认每天按本地时间 03:00 检查。

归档只处理来源、项目和摄取记录可核对的过期快照与捕获条目。每个项目至少保留最近 50 条快照和 20 条捕获记录；候选超过对应层总数的 80% 时暂停该组。无法安全拆分的混合文件、手写笔记、偏好、长期记忆、日记和 Wiki 会保留。

归档文件移到 `workspace/archive/`，保留原相对路径，退出普通检索和自动注入。可以通过 `memory_get` 按原路径回读，或在「数据管理 → 归档与恢复」中恢复。恢复会校验项目、内容和遗忘记录，遇到同路径不同内容会拒绝覆盖。归档副本没有自动删除期限。

### 按会话遗忘

**此操作不可逆。** 在「数据管理 → 按会话遗忘」填入会话标识，先预览涉及的文件、条目和无法定位的内容，再决定是否确认。预览不会修改文件。

执行时会重新核对来源和文件内容，登记遗忘标记，清理能确认归属的快照、记忆条目、受管归档、暂存副本和索引。共享文件保留其他会话的内容。无法确认归属的旧记录会单独列出，失败项可重试。OpenCode 自身的会话历史、外部备份和手工复制的内容需分别处理。

## 配置

日常修改请打开「记忆管理中心 → 设置」。配置保存在 `~/.config/opencode/mem-plus/config.jsonc`。如果页面提示重启 OpenCode，先等任务结束。以下示例关闭向量计算，保留全文检索；手动编辑时请合并到已有配置，保留其他字段。

```jsonc
{
  "model": { "embed": false },
  "archive": { "retentionDays": 0, "runAt": "03:00" }
}
```

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `web.port` | `4747` | 记忆管理中心起始端口，占用时尝试后续端口 |
| `service.port` | `4748` | 本地推理服务起始端口 |
| `service.idleMinutes` | `30` | 空闲退出时间，`0` 表示不自动退出 |
| `service.pauseOnBattery` | `true` | Windows 使用电池时暂停后台向量任务，避免自动启动推理服务 |
| `wiki.enabled` / `wiki.dir` | `true` / 数据目录下的 `wiki/` | 递归索引 Markdown；关闭后不注册导入工具 |
| `recallPush.enabled` | `true` | 触发召回和深度召回未提供内容时，允许推送相关的长期记忆 |
| `recallPush.minScore` / `recallPush.maxItems` | `0.45` / `3` | 推送分数下限和条数上限 |

## 模型

### 记忆生成

在「设置 → 常用设置」选择 OpenCode 已配置的模型，需要时展开模型下方的「推理强度」。默认跟随 OpenCode；固定模型后，可选「跟随 OpenCode 默认模型」恢复。手填 `model.hostedModel` 时使用 `providerID/modelID` 或 `providerID/modelID#variant`。认证、可用档位和计费取决于提供商。

### 本地向量检索

1. 从 [ModelScope](https://modelscope.cn/models/gpustack/bge-m3-GGUF/resolve/main/bge-m3-Q8_0.gguf) 或 [Hugging Face](https://huggingface.co/gpustack/bge-m3-GGUF/resolve/main/bge-m3-Q8_0.gguf) 下载 `bge-m3-Q8_0.gguf`，约 635 MB。
2. 放入 `~/.config/opencode/mem-plus/models/`。若插件目录已有 `models/`，它会被优先使用。也可以用 `model.embedPath` 指定文件绝对路径。确认 `model.embed` 已启用。
3. 在「向量引擎」确认后端。Windows 安装器提供 Vulkan；NVIDIA 用户也可选 CUDA。没有合适的 GPU 时手动选 CPU。切换引擎可能重启正在运行的向量服务。
4. 首次为旧资料生成向量或更换模型后，在「数据管理」点击「更新并生成向量」。大量历史记录可能需要多批完成，运行期间会占用计算资源。
5. 用 `memory_search` 指定 `mode: "vector"` 和 `explain: true` 查询已生成向量的内容，再按来源回读。管理中心能打开、引擎显示已安装，都无法证明向量已写入。

**后台处理范围**：新提炼的记忆等待 30 秒静默，仅使用已加载的模型。每批最多 8 个分块、10 秒，两批间隔至少 60 秒。前台对话开始会取消后台计算。快照默认保留全文检索，后台不会持续补算历史缺口。

工作区重载后，每个工作区和模型可恢复最近 24 小时内尚未领取的任务，最多 64 个文档，每个文档只恢复最新的一个缺向量分块。新写入或成功的向量查询可唤醒当前工作区的队列。自动推送取得有效查询向量时，即使没有命中，也会通知队列。普通全文查询和重载本身不会启动推理，已领取后中断的任务不会自动重试。

<details>
<summary>引擎更新与高级选项</summary>

「检查更新」只比较版本。开启自动更新后，启动时检查上游 nightly，按需准备引擎。网络慢时可在引擎列表手动安装或重新下载。正在使用的版本不能删除。只更换推理引擎、沿用相同向量模型时，无需重新生成向量。

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `model.dir` | 自动选择 | GGUF 所在目录 |
| `model.embedPath` | 模型目录下的 `bge-m3-Q8_0.gguf` | 显式指定后，文件不存在会记录配置错误 |
| `model.gpu` | `auto` | 也可选 `discrete`、`integrated` |
| `model.gpuLayers` | `auto` | 显存层数，也可填 `0`–`999` |
| `model.vramPadding` | 引擎默认 | 额外预留显存，`0`–`64` GB |
| `model.threads` | `0` | CPU 线程数，`0` 由服务决定 |
| `model.logLevel` | `warn` | `silent`、`warn`、`info`、`debug` |

</details>

## 工具

在 OpenCode 对话中请助手调用以下工具。表中的 JSON 是工具参数，可以直接附在请求后面。

| 工具 | 示例 | 用途 |
| --- | --- | --- |
| `memory_search` | `{"query":"postgres 连接池","maxResults":5}` | 搜索当前项目和适用的全局记忆 |
| `memory_get` | `{"path":"MEMORY.md","from":1,"lines":20,"source":true}` | 读取一段原文，尝试核对可用来源 |
| `memory_reindex` | `{"embed":false}` | 从文件更新文本索引 |
| `memory_wiki_import` | `{"path":"D:/Exports/ChatGPT","dryRun":true}` | 预览 ChatGPT 导出导入结果 |

### memory_search

推荐先搜一个具体标识，再用返回的 `path`、起止行调用 `memory_get`。全文检索优先匹配完整词组组合，结果不足时可能用提取的关键词补查。部分匹配也可能返回无关结果。

如果较长的中文问句只搜到一份重复引用问题的会话快照，项目内的全文检索会在有空位时尝试补充一条日常记忆。首条命中保持不变。请按来源核对，避免把问题本身当成已经执行的决定。

| 参数 | 取值与范围 |
| --- | --- |
| `query` | 必填。文件名、错误码、关键词或问题 |
| `mode` | `text`（默认）、`hybrid`（关键词与语义）、`vector`（仅语义） |
| `scope` | `project`（默认，当前项目和适用的全局记忆）、`all`（全部项目） |
| `corpus` | `memory`（默认）、`wiki`、`all`。搜索所有项目与搜索所有语料是两个独立选项 |
| `kind` | `entry` 提炼条目、`turn` 会话、`memory` 长期记忆、`wiki` 文档；省略则不限制 |
| `type`、`tag`、`project` | 捕获类型、精确标签、项目目录标识（例如 `my-app--4f2a1c`） |
| `since`、`until` | 起止日期均包含当天，格式 `YYYY-MM-DD`。可只填一端；设置任一日期后会排除无日期来源 |
| `maxResults`、`minScore` | 默认返回 8 条，最多 25 条；可指定最低分数 |
| `explain` | `true` 时附加评分和实际排序设置 |

### 重建索引

外部编辑后想立即看到结果，用 `memory_reindex {}`。需要同时补向量时用 `memory_reindex {"embed":true,"embedBudget":64}`。`embedBudget` 限制单次处理的分块数，默认 64，可设为 1–500。重建索引无法恢复已丢失的原始文件。

## 提示词注入

OpenCode 负责读取 `AGENTS.md`。mem-plus 根据项目和可用上下文读取 `SOUL.md`（行为准则）、`IDENTITY.md`（身份）、`USER.md`（偏好）、`BOOTSTRAP.md`（引导）和适用的 `MEMORY.md` 条目。偏好与规则保存后，下一轮对话会重新读取。

自动召回和默认搜索限定在当前项目及适用的全局记忆。长期记忆中带项目标记的标题会约束下属条目。需要跨项目查找时，明确指定 `scope: "all"`。知道文件路径时也可以直接请求 `memory_get`。项目筛选用于控制召回范围，不提供独立用户之间的访问隔离。

## 睡眠整理

每天第一个完成的对话会尝试触发一次跨项目整理。插件按日期写入 `DREAMS.md`，并将符合条件的内容整理到 `MEMORY.md`。当天没有完成的对话时，整理可能延后。日记是模型生成的回顾，核实结论时请查看对应来源。

## 文档语料

将 Markdown 放进 `~/.config/opencode/mem-plus/wiki/`，等待扫描或更新文本索引。检索时指定 `corpus: "wiki"`；需要同时搜索记忆时用 `corpus: "all"`。

导入 ChatGPT 记录时，先解压导出包，把包含 `conversations.json` 的目录传给 `memory_wiki_import`。先用 `dryRun: true` 核对范围，确认后再用 `dryRun: false` 导入。每个会话保留活跃分支，重复导入时跳过未变化的内容。

## 数据位置

默认插件目录是 `~/.config/opencode/plugins/mem-plus/`。下面是独立的**数据目录**，Windows 下 `~` 代表当前用户主目录。

```text
~/.config/opencode/mem-plus/
├── workspace/
│   ├── MEMORY.md                   长期记忆
│   ├── DREAMS.md                   梦境日记
│   ├── memory/<项目名>--<哈希>/
│   │   ├── YYYY-MM-DD.md           当天提炼的条目
│   │   └── YYYY-MM-DD-标题.md      会话快照
│   └── archive/                    可恢复的归档
├── wiki/                           文档语料
├── models/                         向量模型
├── runtime/                        推理引擎
├── config.jsonc                    插件设置
├── index.db                        检索索引
├── mem-plus.log                    运行日志
├── dreaming/                       整理进度
├── state/                          事件与游标
└── agents/                         提醒和记忆来源记录
```

**备份**：只需阅读原文时，复制 `workspace/` 和 `wiki/`。要保留设置、提醒和来源关系，建议在插件停止写入后备份整个数据目录，另存项目中的规则与偏好文件及外部自定义目录。运行中的 SQLite 数据库应使用一致性快照，避免只复制 `.db` 主文件。备份可能含私密对话，请妥善保存。

## 故障排查

先看 `mem-plus.log` 里对应时间和工作区的记录。管理中心的健康接口 [`/api/health`](http://127.0.0.1:4747/api/health) 只报告网页、索引等服务状态。

| 现象 | 先检查什么 |
| --- | --- |
| 没有 `plugin loaded` | 插件目录顶层是否有 `package.json`、`index.ts`，依赖是否安装成功，自定义路径是否正确 |
| 同一工作区工具重复注册 | 是否同时使用自动发现与显式注册。多个工作区分别加载属于正常情况 |
| 有加载记录，缺少 `retrieval tools ready` | 检查后续错误、Node.js 版本和 `node:sqlite` 可用性 |
| 记忆管理中心打不开或项目不对 | 查看日志中的本机地址和页面绑定项目。端口占用者退出后，其他工作区可能需要约半分钟接管 |
| 有快照，没有当天的提炼条目 | 检查生成模型与日志。连接被拒会延后重试；来源缺失或会话已删除时可能暂停。不要反复提交同一段原文 |
| 搜不到已知内容 | 先用具体关键词，核对项目、日期与 `corpus`，再更新文本索引。已归档内容需按原路径读取或恢复 |
| `vector search off` 或向量命中为空 | 核对 GGUF 路径、引擎和已生成向量的数量。新记忆在模型未加载时可能仍在排队 |
| `gpu backend unavailable` | 在「向量引擎」选择 CPU，或确认驱动与所选后端兼容 |
| 引擎启动超时 | 查看「向量引擎」的准备状态，检查下载与校验结果，必要时重新下载对应版本 |

## 更新

Windows 用户双击新版安装器，选择原位置。安装器按哈希更新变化的文件，补齐缺失文件，清理旧清单中已停用的文件。插件版本与推理引擎版本分开管理。

手动安装用户先备份数据并停止服务，把旧插件目录移到自动发现目录之外，再按[安装](#安装)步骤解压新包并安装依赖。确认新版本正常后再清理旧目录。若曾把模型或其他个人文件放进旧插件目录，先迁出这些文件。

## 卸载

Windows 进入「设置 → 应用 → 已安装的应用 → mem-plus → 卸载」。卸载可能重启正在运行的 OpenCode，请先完成任务。默认保留记忆、设置和模型。文件仍被占用时，关闭占用程序后可从原入口重试。

**「同时删除记忆数据（不可恢复）」会永久删除向导显示的数据目录**，包括其中的记忆、归档、文档、设置、索引、日志和模型，以及插件目录中识别出的旧版数据与模型。再次确认前请核对路径和备份。静默卸载默认保留数据，显式指定 `/PURGEDATA=1` 才会删除。

手动安装用户先停止服务，移出插件目录，移除自行添加的 `plugins` 注册项，再打开 OpenCode。数据目录可单独保留。

## 开发与许可证

[仓库结构](STRUCTURE.md) · [开发验证](qa/README.md) · [维护脚本](scripts/README.md) · [MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)

mem-plus 使用 OpenClaw 的记忆模块、opencode-mem 的部分捕获与界面代码，以及 llama.cpp 推理引擎。设计也参考了 TencentDB-Agent-Memory 等项目。各项目的版权、许可和引用范围见第三方声明。
