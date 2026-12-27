# 仓库结构与文件归类

mem-plus 分为 OpenCode 插件、记忆组件、上游依赖、网页、安装器和开发验证六部分。
先按职责找目录，再看该目录的入口。运行源码沿用现有导入布局，验证代码集中在 `qa/`。

```text
.
├── index.ts, bootstrap.ts       包入口、插件发现与安装自修复
├── node-*.mjs, cli-root-options.mjs
│                               上游根级兼容入口
├── plugin/                     mem-plus 的 OpenCode 适配与产品行为
│   ├── src/                    hooks、工具、捕获适配、索引、召回、偏好与路径
│   │   ├── model/              本地嵌入服务客户端、模型配置与启动管理
│   │   ├── web/                记忆管理中心的 HTTP 服务、API 与配置读写
│   │   └── wiki/               文档语料导入、扫描与分块
│   ├── serve/                  嵌入服务进程、推理引擎清单与版本保留
│   └── scripts/                安装时使用的 OpenClaw 别名生成器与别名清单
├── extensions/                 记忆组件及其宿主契约
│   ├── memory-core/src/        dreaming、晋升、来源、遗忘与常驻意图
│   │   ├── capture/            对话条目抽取、重试与落盘流程
│   │   └── memory/             记忆引擎与 CPU 管理入口
│   └── active-memory/          主动记忆配置、类型与升级契约
├── src/                        裁剪后的 OpenClaw 宿主源码与兼容层
├── packages/                   裁剪后的 OpenClaw 内部包与公共契约
├── web/                        记忆管理中心前端，独立 package.json 与锁文件
│   ├── src/                    React 页面、样式与 lib/ 工具
│   └── dist/                   生成的网页包；不进 Git，进入发布载荷
├── installer/nsis/             Windows 安装器、构建、升级同步与安装冒烟
├── scripts/                    构建、审计、依赖测量及手动开发工具
│   └── lib/                    被 src/ 直接导入的运行时目录数据
├── qa/                         开发验证，入口见 qa/README.md
│   ├── probes/                 隔离回归探针、校准脚本与配套构建入口
│   ├── eval/                   检索质量评估程序
│   └── scenarios/memory/       声明式记忆验收场景
├── docs/                       本地设计、参考研究与验证记录
│   └── benchmarks/             已有 Git 跟踪的基线报告与 truth 数据
└── package.json, tsconfig*.json, README.md, LICENSE, ...
```

## 新文件放在哪里

| 文件职责 | 位置 | 判断依据 |
|---|---|---|
| OpenCode hooks、工具注册、捕获适配、存储路径和产品配置 | `plugin/src/` | 依赖 OpenCode 或 mem-plus 的运行约定 |
| 记忆抽取、dreaming、晋升、遗忘等共用逻辑 | `extensions/memory-core/src/` | 宿主通过明确接口提供模型、存储等能力 |
| 主动记忆公共类型与配置 | `extensions/active-memory/` | 主动记忆组件间的契约 |
| 页面、样式、浏览器端逻辑 | `web/src/` | 在浏览器中执行 |
| HTTP 路由、服务端读写与设置校验 | `plugin/src/web/` | 在插件进程中执行 |
| 嵌入服务与引擎管理 | `plugin/serve/`、`plugin/src/model/` | 独立服务进程与插件侧客户端各归其位 |
| 安装器、安装载荷同步、安装器冒烟 | `installer/nsis/` | 与安装流程共用路径和构建上下文 |
| 直接调用生产模块的回归、探针和校准入口 | `qa/probes/` | 用来证明行为或复现问题 |
| 检索评估器与评分程序 | `qa/eval/` | 用来衡量质量；评估器自身回归仍放 `qa/probes/` |
| 声明式验收场景 | `qa/scenarios/` | 描述输入、流程和验收条件 |
| 构建、包审计、上游差异审计、依赖测量 | `scripts/` | 维护仓库或生成产物，见 [脚本导航](scripts/README.md) |
| 设计依据、研究结论与验证记录 | `docs/` | 受现有本地文档策略约束；提交前确认是否被 Git 跟踪 |
| 上游来源的必要实现 | `src/`、`packages/` 原有对应目录 | 先查参考与实际导入关系，保留上游布局 |

临时实验、日志、数据库副本与评估输出写到临时目录，不混入源码目录。
Windows 本机验证使用 `%LOCALAPPDATA%\Temp\opencode\` 下独立的测试子目录。
新增 mem-plus 产品功能优先放入 `plugin/` 或 `extensions/`；上游依赖树按实际需要维护。

## 入口与路径约束

- `index.ts` 是插件发现与包入口；`bootstrap.ts` 负责安装依赖的别名自修复。
- `plugin/src/index.ts` 组装插件生命周期；`plugin/src/opencode.ts` 定义适配契约。
- 根 `package.json` 管理发货清单和打包钩子；`plugin/package.json` 描述适配层依赖；
  `web/package.json` 管理前端构建。三者职责不同。
- 根 `tsconfig.json` 保留上游路径映射；`tsconfig.plugin.json`、
  `tsconfig.capture.json`、`tsconfig.extensions.json` 分别提供局部类型检查入口。
- `src/`、`packages/` 与根兼容文件存在相对导入；保持目录深度与文件锚点。
- `scripts/lib/*.json` 被 `src/plugins/` 导入，属于运行依赖。目录名虽含 scripts，
  也不能作为开发杂项搬走。
- `plugin/scripts/link-openclaw-alias.mjs` 同时被 `postinstall` 和 `bootstrap.ts`
  调用；其位置属于安装契约。
- 探针移动时同步相对导入、`import.meta.url`、构建辅助入口和命令引用。
  发布清单变动必须核对闭包与别名；只移动未发货的开发探针也要运行包审计。

## 源码、产物与个人数据

| 类别 | 位置 | 管理方式 |
|---|---|---|
| 依赖安装结果 | 根、`plugin/`、`web/` 下的 `node_modules/` | 各自安装生成，不提交 |
| 安装器暂存载荷、安装包与推理引擎缓存 | `installer/nsis/payload/`、`dist/`、`runtime/` | `build.ps1` 生成，Git 忽略 |
| 安装器版本、路径与载荷清单 | `installer/nsis/` 下被忽略的 `.nsh` 与 `payload-*.txt` | 构建生成，不手工维护 |
| 前端载荷 | `web/dist/` | 由前端构建生成，打包时纳入 |
| npm 压缩包 | 根目录 `mem-plus-*.tgz` | 可再生的发布产物，Git 忽略 |
| 本地模型、会话样本与历史记忆 | 根 `models/`、`training/`、`memory/` | 本机数据，保留原位，不当源码整理或清空 |
| 工作区上下文 | `AGENTS.md`、`USER.md`、`MEMORY.md` 等 | 按现有忽略规则保留本地 |
| 本地开发计划与历史 | `docs/roadmap.md`、`docs/history.md` | 当前任务集中在路线图；旧 TODO、裁剪方案、陪伴者原计划和旧版验证步骤已归档。现行验证见 [QA](qa/README.md) |
| 研究文档 | `docs/` | 根忽略规则覆盖此目录；已有跟踪文件仍受 Git 管理 |

插件日常记忆实际位于全局数据目录，具体布局见 [README：数据位置](README.md#数据位置)。
仓库中的历史数据、已安装插件和全局用户记忆均有独立边界。
