// The fields the config form shows, and what each one does.
//
// WHERE THIS TABLE COMES FROM
//   Every entry mirrors a key that a `read*Config()` in the plugin actually
//   reads, with that function's own default and bounds:
//
//     web.*      plugin/src/web/config.ts        readWebConfig
//     model.*    plugin/src/model/config.ts     readModelConfig
//     service.*  plugin/src/model/config.ts     readServiceConfig
//     wiki.*     plugin/src/wiki/config.ts      readWikiConfig
//
//   That is the whole documented configuration surface -- there is no other place
//   the plugin looks for a setting. A field that is not in one of those functions
//   does not belong here, and a key the form does not know is still preserved on
//   save (the write merges; it never rebuilds the object from this table), so the
//   table being incomplete would lose nothing. It is a view, not a schema.
//
// THE CONTRACT WITH THE CONFIG FILE
//   A field absent from the file is running on its default. The form shows the
//   effective value and marks it as a default; changing it writes the key
//   explicitly, and "恢复默认" deletes the key again. So the file stays as small
//   as the user keeps it.

export type FieldKind =
  | "boolean"
  | "number"
  | "text"
  | "secret"
  | "enum"
  | "modelRef"
  /** A dropdown over the model files the resolved directory actually holds. */
  | "modelFile"
  /** A text box with a native OS folder picker beside it. */
  | "directory";

export type ConfigField = {
  /** Path inside the options object, e.g. `web.port`. */
  key: string;
  /**
   * Short. The row already prints `key` beside it in code, so the label only has
   * to name the thing -- not spell out the namespace the key is showing anyway.
   * `嵌入模型` + `model.embedPath` says it once; `嵌入模型文件` says it twice.
   */
  label: string;
  kind: FieldKind;
  /** The plugin's own default, as its reader spells it. `null` names a field whose default is the absent key: the file may omit it, and the reader falls back to what the engine does on its own. */
  defaultValue: string | number | boolean | null;
  /** One line on what it does and why it exists. Long is fine here. */
  help?: string;
  choices?: readonly string[];
  /**
   * A Chinese gloss for each `choices` value, shown after the identifier in muted
   * text. The identifier stays the primary text on the row: it is what goes in the
   * config file and what the plugin's reader matches on, so it is what you want in
   * front of you. A choice with no entry here is shown bare, so a field can be
   * glossed one value at a time.
   */
  choiceLabels?: Readonly<Record<string, string>>;
  min?: number;
  max?: number;
  decimal?: boolean;
  /** Numeric fields where the empty string is meaningful (0 = auto). */
  allowZero?: boolean;
};

export type ConfigSection = {
  /**
   * Namespace, used to key React lists. Not shown: there is one section and it has
   * no header, so a title for it would be a string nobody reads. `label` and
   * `summary` used to live here for the collapsible header that wrapped it; both
   * went with the header, and adding a second namespace is the moment to decide
   * what its header says.
   */
  id: string;
  fields: readonly ConfigItem[];
};

/**
 * One entry in a section's list: a setting, a heading that divides the settings
 * above it from the ones below, or a control the page supplies itself.
 *
 * A heading is data rather than styling so the grouping is written once, next to
 * the fields it groups. The alternative -- deriving the groups from adjacent
 * keys, or from a parallel `groups` list -- puts the order in two places, and the
 * two places are free to disagree. An action is here for the same reason: where
 * the "rebuild with vectors" button sits is a decision about the form's reading
 * order, so it belongs beside the switch it depends on.
 */
export type ConfigItem = ConfigField | ConfigHeading | ConfigAction;

export type ConfigHeading = { readonly heading: string };

/** A control the page renders itself. Not a setting: there is no key and no value. */
export type ConfigAction = {
  /**
   * A control the page draws itself.
   *
   * `reindexWithVectors` rebuilds the index and embeds everything, via the same
   * path `memory_reindex` takes. `forgetSessions` is upstream's `memory forget`
   * on the surface mem-plus has; it sits in the promotion group because what it
   * deletes is exactly what that group writes.
   */
  readonly action: "reindexWithVectors" | "forgetSessions" | "archiveMemory";
};

/** True for a heading entry, which carries no setting. */
export function isHeading(item: ConfigItem): item is ConfigHeading {
  return "heading" in item;
}

/** True for a page-supplied control. */
export function isAction(item: ConfigItem): item is ConfigAction {
  return "action" in item;
}

export const CONFIG_SECTIONS: readonly ConfigSection[] = [
  {
    id: "settings",
    // Ordered by what you have to decide before what: which model does the thinking,
    // then the file the one local model loads from, and only then how the machine runs
    // it. The hardware settings used to sit above the file paths, which reads backwards.
    fields: [
      { heading: "记忆生成" },
      {
        key: "model.hostedModel",
        label: "记忆生成模型",
        // A picker, not a text box: the value is `providerID/modelID`, and there
        // is no way to guess it. OpenCode can list what it has, so the page asks.
        kind: "modelRef",
        defaultValue: "",
        // One picker, two consumers: extraction and the pre-compaction flush both
        // run through `captureDeps`, which is built from this key. The flush used
        // to have its own `flush.model`; see plugin/src/flush-config.ts.
        help: "用于提炼对话和整理日记。默认跟随 OpenCode。使用云端模型时，相关内容会发给提供商，可能产生费用。",
      },
      { heading: "向量检索" },
      {
        key: "model.dir",
        label: "模型目录",
        kind: "directory",
        defaultValue: "",
        help: "",
      },
      {
        key: "model.embedPath",
        label: "向量模型文件",
        // A dropdown over the files the resolved models directory actually holds,
        // not a free-text path: the file has to exist for vectors to work, so
        // picking one that is really there beats typing a path from memory.
        // The box shows the file NAME; the muted line under it is the FOLDER
        // `/api/model-files` listed -- the bare path, no advice.
        kind: "modelFile",
        defaultValue: "",
        // Only reached when the directory listing is unavailable (old server,
        // missing folder): the fallback is typing, and this line then explains
        // what the box takes.
        help: "留空则用模型目录下的 bge-m3-Q8_0.gguf。指定的文件不存在时向量检索不可用。",
      },
      {
        key: "model.embed",
        label: "按语义查找记忆",
        kind: "boolean",
        defaultValue: true,
        help: "需要本地向量模型，可在「高级设置 → 向量检索」选择。关闭后仍能用关键词搜索，已有向量会保留。",
      },
      {
        // Not a setting: a control the page draws, placed right after the switch that
        // decides whether it can work. In the 文件 group because that is where the
        // embedding model lives, and a button about the model belongs next to it.
        action: "reindexWithVectors",
      },
      { heading: "硬件与日志" },
      {
        key: "model.gpu",
        label: "显卡偏好",
        kind: "enum",
        choices: ["auto", "discrete", "integrated"],
        // The values name the class of card, not a backend: "do I have a discrete
        // GPU" is answerable at a glance, "is this machine CUDA or Vulkan" is not.
        // `GPU_PRIORITY` in plugin/serve/server.mjs turns each into the backend
        // chain to try, so the server -- not this table -- is where the mapping
        // lives.
        choiceLabels: {
          auto: "自动",
          discrete: "独显",
          integrated: "核显",
        },
        defaultValue: "auto",
        help: "一般选自动。没有可用显卡时，请在「向量引擎」中选择 CPU。",
      },
      {
        key: "model.gpuLayers",
        label: "GPU 层数",
        // A number box, not a text box. The reader (`readGpuLayers`) accepts the
        // string `"auto"` or a number clamped to 0-999, and demotes *everything
        // else* to `"auto"` without a word. A free-text box therefore wrote `abc`
        // or `"800"` or `1500` into the file and ran something else entirely --
        // the file said one thing, the service did another, silently. `type=
        // "number"` rejects the letters and the clamp below matches the reader's
        // own, so the file can only ever hold what the reader will honour.
        //
        // `defaultValue` is the string `"auto"`, which is how the one non-numeric
        // value this field takes is declared: a number field with a string default
        // has exactly one sentinel and it is the default. The box reads empty with
        // `auto` as its placeholder, which is the same as an absent key.
        kind: "number",
        defaultValue: "auto",
        min: 0,
        max: 999,
        help: "留空则为 auto，按当前显存自动决定。也可直接填 0–999 的整数。",
      },
      {
        key: "model.vramPadding",
        decimal: true,
        label: "预留显存（GB）",
        // `null` is the first defaultValue of its kind: the default here is not a
        // value the file can hold, it is "the key is absent and the engine does
        // what it always does" (llama-server's own --fit target, a 1024 MiB margin;
        // before the 2026-11-04 engine switch it was node-llama-cpp 3.22.1's 8% of
        // total VRAM capped at 1.6GB). The number box renders that as an empty box and
        // an 恢复默认 press deletes the key rather than writing `null` into it.
        // 0 remains its own value -- "reserve nothing" is a real setting, and the
        // cheapest way to reintroduce the crash this knob exists to prevent.
        kind: "number",
        defaultValue: null,
        min: 0,
        max: 64,
        help: "留空由引擎决定。显卡还要运行其他程序时，可适当调高。",
      },
      {
        key: "model.threads",
        label: "CPU 线程",
        kind: "number",
        defaultValue: 0,
        min: 0,
        max: 128,
        allowZero: true,
        help: "填 0 由向量引擎自动分配。",
      },
      {
        key: "model.logLevel",
        label: "日志级别",
        kind: "enum",
        choices: ["silent", "warn", "info", "debug"],
        choiceLabels: { silent: "静默", warn: "警告", info: "一般信息", debug: "调试" },
        defaultValue: "warn",
      },
      // The other three namespaces, in the same form. They were config-file-only
      // edits for as long as the page drew one section, but there was never a
      // structural reason for that: a save merges per key, so a key this table
      // does not draw has always been *writable*, just un-formatted. What the
      // page adds is the same thing it added for `model.*` -- the reader's own
      // default and bounds, an is-default badge, and no way to typo a key name
      // into the file and have it silently mean nothing.
      { heading: "向量服务" },
      {
        key: "service.url",
        label: "服务地址",
        kind: "text",
        defaultValue: "",
        help: "使用插件自带服务时留空。填写地址后，将连接你自行管理的向量服务。",
      },
      {
        key: "service.host",
        label: "监听地址",
        kind: "text",
        defaultValue: "127.0.0.1",
      },
      {
        key: "service.port",
        label: "端口",
        kind: "number",
        defaultValue: 4748,
        min: 1,
        max: 65535,
        help: "默认从 4748 开始查找可用端口。",
      },
      {
        key: "service.autostart",
        label: "自动启动",
        kind: "boolean",
        defaultValue: true,
        help: "允许在需要向量检索时启动本地服务。",
      },
      {
        key: "service.idleMinutes",
        label: "空闲退出（分钟）",
        kind: "number",
        defaultValue: 30,
        min: 0,
        max: 1440,
        help: "空闲多少分钟后推理进程退出。0 表示不退出。",
      },
      {
        key: "service.startTimeoutMs",
        label: "启动超时（毫秒）",
        kind: "number",
        defaultValue: 30000,
        min: 1000,
        max: 300000,
        help: "等待本地服务就绪的最长时间。模型加载较慢时可以调高。",
      },
      {
        key: "service.pauseOnBattery",
        label: "使用电池时暂停后台计算",
        kind: "boolean",
        defaultValue: true,
        help: "Windows 使用电池时暂停后台向量任务，也不自动启动引擎。已加载的模型仍可响应查询。",
      },
      { heading: "记忆管理中心" },
      {
        key: "web.port",
        label: "端口",
        kind: "number",
        defaultValue: 4747,
        min: 1,
        max: 65535,
        help: "默认 4747。端口被占用时会顺延，实际地址记录在 mem-plus.log 中。",
      },
      {
        key: "web.host",
        label: "监听地址",
        kind: "text",
        defaultValue: "127.0.0.1",
        help: "仅监听本机。改为非回环地址时必须同时设置密码，否则任何能连接该端口的人都可读取记忆并修改注入文件。",
      },
      {
        key: "web.dir",
        label: "前端目录",
        kind: "directory",
        defaultValue: "",
        help: "",
      },
      { heading: "参考文档" },
      {
        key: "wiki.enabled",
        label: "索引参考文档",
        kind: "boolean",
        defaultValue: true,
        help: "让助手按需检索文档目录里的资料。文档与对话记忆分开存放。",
      },
      {
        key: "wiki.dir",
        label: "目录",
        kind: "directory",
        defaultValue: "",
        help: "",
      },
      // No `flush.*` fields. Pre-compaction flush is always on -- it is the memory
      // organ's own function, not a feature to toggle (owner's decision, 2026-11-04;
      // upstream's `agents.defaults.compaction.memoryFlush.enabled` is not exposed).
      // `flush.model` is likewise gone: the flush turn runs on `model.hostedModel`
      // like every other hosted turn. `flush.contextRatio` stays out of the UI for
      // the reason the form's number kind cannot express a fraction. See the header
      // of plugin/src/flush-config.ts.
      { heading: "深度召回" },
      {
        key: "recall.enabled",
        label: "回答前查找过往记忆",
        kind: "boolean",
        defaultValue: true,
        help: "允许助手在回答前额外查找相关记忆，例如你问“上次是怎么解决的？”时。",
      },
      {
        key: "recall.mode",
        label: "何时查找",
        kind: "enum",
        choices: ["escalate", "always", "off"],
        choiceLabels: {
          escalate: "按意图（默认）",
          always: "总是召回",
          off: "关闭",
        },
        defaultValue: "escalate",
        help: "按意图只在需要回忆时查找。每轮都查会增加等待时间和模型用量。",
      },
      {
        key: "recall.promptStyle",
        label: "提示风格",
        kind: "enum",
        choices: ["balanced", "strict", "contextual", "recall-heavy", "precision-heavy", "preference-only"],
        choiceLabels: { balanced: "均衡", strict: "只看当前问题", contextual: "结合上下文", "recall-heavy": "扩大范围", "precision-heavy": "优先准确", "preference-only": "只找偏好" },
        defaultValue: "balanced",
        help: "决定哪些历史信息值得带入本轮对话。",
      },
      {
        key: "recall.timeoutMs",
        label: "查找超时（毫秒）",
        kind: "number",
        defaultValue: 15000,
        min: 250,
        max: 120000,
        help: "超过等待时间后，本轮跳过深度召回。",
      },
      {
        key: "recall.maxSummaryChars",
        label: "摘要上限",
        kind: "number",
        defaultValue: 220,
        min: 40,
        max: 1000,
        help: "召回结果摘要的最大字符数。",
      },
      {
        key: "recall.circuitBreakerMaxTimeouts",
        label: "连续超时次数",
        kind: "number",
        defaultValue: 3,
        min: 1,
        max: 20,
        help: "连续超时达到该次数后暂停深度召回一段时间。",
      },
      {
        key: "recall.circuitBreakerCooldownMs",
        label: "暂停时长（毫秒）",
        kind: "number",
        defaultValue: 60000,
        min: 5000,
        max: 600000,
        help: "同一模型连续超时后，暂停使用它查找记忆的时间。",
      },
      { heading: "自动带入" },
      // `recallPush.*` 读的是配置根的 `recallPush` 对象（plugin/src/recall-push.ts 的
      // readRecallPushConfig 一级合并），不是 `recall.*` 的子键。
      {
        key: "recallPush.enabled",
        label: "自动补充相关记忆",
        kind: "boolean",
        defaultValue: true,
        help: "向量模型已加载时，按当前话题补充相关的长期记忆。已有其他召回结果时跳过。",
      },
      {
        key: "recallPush.minScore",
        label: "最低相关度",
        kind: "number",
        decimal: true,
        defaultValue: 0.45,
        min: 0,
        max: 1 - Number.EPSILON / 2,
        help: "可填 0 到 1 之间的小数，不含 1。调高会减少无关推送，调低会召回更多记忆。",
      },
      {
        key: "recallPush.maxItems",
        label: "单轮上限",
        kind: "number",
        defaultValue: 3,
        min: 1,
        max: 8,
        help: "每轮最多推送 1 到 8 条记忆。",
      },
      { heading: "长期记忆" },
      {
        key: "promotion.enabled",
        label: "自动整理长期记忆",
        kind: "boolean",
        defaultValue: true,
        help: "每日整理时，将符合条件的记录保存为长期记忆，供所有项目使用。",
      },
      {
        key: "promotion.minScore",
        label: "最低分",
        kind: "number",
        decimal: true,
        defaultValue: 0.5,
        min: 0,
        max: 1,
        // mem-plus's own calibration, not upstream's: `readPromotionConfig` falls back to
        // MEM_PLUS_PROMOTION_MIN_SCORE (0.5), measured against the live store where 0.75
        // rejected 82/82 entries and no promotion ever ran. The count gates below still
        // carry upstream's 3/3.
        help: "达到这个分数后，还要满足召回次数和不同查询数的要求，才会写入长期记忆。",
      },
      {
        key: "promotion.minRecallCount",
        label: "最少召回次数",
        kind: "number",
        defaultValue: 3,
        min: 0,
        max: 100,
        allowZero: true,
      },
      {
        key: "promotion.minUniqueQueries",
        label: "最少不同提问",
        kind: "number",
        defaultValue: 3,
        min: 0,
        max: 100,
        allowZero: true,
        help: "同一条被重复召回但总是同一个问题，不算证据。",
      },
      {
        key: "promotion.limit",
        label: "每轮上限",
        kind: "number",
        defaultValue: -1,
        min: -1,
        max: 1000,
        help: "留空或填 -1 均表示不限。",
      },
      {
        key: "promotion.maxAgeDays",
        label: "候选记录最长天数",
        kind: "number",
        defaultValue: -1,
        min: -1,
        max: 3650,
        help: "早于这个期限的记录不再进入长期记忆。填 -1 不限时间。",
      },
      { heading: "保留期限" },
      {
        key: "archive.retentionDays", label: "保留自然日", kind: "number", defaultValue: 0,
        min: 0, max: 36500, allowZero: true,
        help: "填 0 关闭自动归档，启用时至少保留 3 天。每个项目至少保留最近 50 条快照和 20 条提炼记录。归档可在数据管理中恢复。",
      },
      {
        key: "archive.runAt", label: "每日检查时间", kind: "text", defaultValue: "03:00",
        help: "使用本机的 24 小时制时间，例如 03:00。",
      },
      { heading: "查找与排序" },
      { key: "search.timeExpansion", label: "识别相对日期", kind: "boolean", defaultValue: true,
        help: "助手搜索时，把“上周”“昨天”等说法换算为日期范围。" },
      { key: "search.halfLifeDays", label: "时间权重半衰期（天）", kind: "number", min: 1, defaultValue: 30,
        help: "混合检索中，普通记录每经过这段时间，时间权重减半。调大可让旧记录更容易被找到。" },
    ],
  },
];

// One section, six groups. The form used to draw `model.*` only: the other three
// namespaces still worked, still had real defaults, and were still preserved on
// save -- they were simply not editable here, and `web.*` in particular was
// config-file-only. They are in the form now. The section id stays a single
// React-key prefix (`${section.id}:${item.key}`); it is not a namespace symbol
// and is not persisted anywhere, so it names the form, not the fields under it.

/** Every key the form knows, for the "no such key" check on save. */
export const CONFIG_KEYS: readonly string[] = CONFIG_SECTIONS.flatMap((s) =>
  s.fields.filter((f): f is ConfigField => !isHeading(f) && !isAction(f)).map((f) => f.key)
);

/** Read a dotted path out of an object, or `undefined`. */
export function readPath(
  source: Record<string, unknown> | null,
  dotted: string
): unknown {
  if (!source) return undefined;
  let current: unknown = source;
  for (const part of dotted.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * Write a dotted path, creating the objects on the way, and **delete** the key
 * when `value` is `undefined` -- that is how "恢复默认" works: remove the key and
 * the plugin's reader falls back to its own default again.
 */
export function writePath(
  source: Record<string, unknown>,
  dotted: string,
  value: unknown
): Record<string, unknown> {
  const parts = dotted.split(".");
  const out: Record<string, unknown> = { ...source };
  let cursor = out;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i] as string;
    const existing = cursor[part];
    const next: Record<string, unknown> =
      typeof existing === "object" && existing !== null && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>) }
        : {};
    cursor[part] = next;
    cursor = next;
  }
  const last = parts[parts.length - 1] as string;
  if (value === undefined) delete cursor[last];
  else cursor[last] = value;
  return out;
}
