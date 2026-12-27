# 构建与维护脚本

此目录放仓库构建、审计和依赖测量工具。
回归探针在 [`qa/probes/`](../qa/probes/)，检索质量评估器在
[`qa/eval/`](../qa/eval/)，命令见 [开发验证导航](../qa/README.md)。

以下命令均从仓库根目录执行。

| 文件 | 职责 | 命令或使用边界 |
|---|---|---|
| `audit-npm-pack.mjs` | 核对发布载荷、实际导入闭包与别名规格 | `node scripts/audit-npm-pack.mjs --check` |
| `audit-upstream-drift.mjs` | 比较移植源码与上游参考的差异 | 先看 `node scripts/audit-upstream-drift.mjs --help` |
| `audit-legacy-flush.mts` | 只读盘点旧 flush，核对精确宿主身份与跨项目撞键 | 显式传入 `--home`、`--inventory` 绝对文件路径数组、`--host-db` 一致性快照；不补写来源、不修改记忆，规则见 [`docs/legacy-flush-origins.md`](../docs/legacy-flush-origins.md) |
| `measure-reach.mjs` | 测量实际导入图与外部依赖 | `node scripts/measure-reach.mjs` |
| `build-web.mjs` | 打包前准备网页载荷 | `npm run build:web`；前端显式重建用 `npm --prefix web run build` |
| `lib/*.json` | 被 `src/plugins/` 导入的运行时目录数据 | 属于发货依赖，保留现有路径 |

安装时使用的别名生成器在 `plugin/scripts/`；安装器构建与冒烟在
`installer/nsis/`。它们与各自运行或构建契约绑定，保持原位。

本目录不收纳临时数据库、日志、模型、评估结果或一次性排查文件。
