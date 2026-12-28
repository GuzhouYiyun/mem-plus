// Recall-intent 嵌入兜底门 —— 上游正则门落空时的第二判据。
//
// 为什么存在（memory-chain §Lane 2；docs/port-plan.md 2026-11-08 校准节）：
//   上游 escalation.ts 的 zh-Hans 组实测 13 题只中 4；翻译门（曾为本树插件
//   recall-intent.ts）2026-11-04 已撤——它把一次远端模型调用放上每条消息的
//   关键路径。本门是第三条路：本地 bge-m3 嵌入一次消息（实测 p50≈69ms /
//   p95≈76ms，GPU 常驻，不走网络、不生成），与冻结例句库比 cosine。
//   escalation.ts 保持逐字节不动；正则命中的消息到不了这里。
//
// 判据（qa/probes/probe-recall-gate.mjs 校准，例句库 41 / 锚点 12 / 测试正例 24 /
//   测试负例 22，例句与测试集分离防背书）：
//   max(exemplar cosine) >= 0.65 且 max(exemplar) >= max(anchor)
//   —— 锚点库是现在时/操作型句式，用来挡「这段代码是干什么的」这类与回忆句
//   在嵌入空间天然接近的提问（纯 max 0.65 时它是唯一误报；对比分归零）。
//   实测 22/24 召回（zh 16/18）、0/22 误报。漏的两条是长复合句（0.566/0.610），
//   宁漏不误召：误召的代价是每条普通消息多注入一段无关记忆。
//
// 关键路径纪律（这是撤翻译门的教训，不是建议）：
//   - 绝不自启服务：URL 只来自 probeService（只读探测）；探测不到 = 门静默。
//   - 例句向量在启动时后台 prepare()，缓存落 stateRoot()/intent/exemplars.json，
//     键 = embedderId + 库内容哈希；换模型或改库自动失效重嵌。
//   - 未就绪时 evaluate 立即 false 并踢一次后台 prepare，不等。
//   - 单条嵌入 1200ms 硬超时；超时/失败只回 false，绝不让一轮挂起。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

import { stateRoot } from "./paths.js";
import { probeService, postJson } from "./model/client.js";
import { requireVector, usableVector } from "./model/vector.js";
import { embedderIdFor, type ServiceConfig } from "./model/config.js";
import { isBatteryPaused } from "./model/power.js";
import { createAutoEmbedScheduler, type AutoEmbedOptions } from "./auto-embed.js";

/** 高于此且过锚点对比才升级深召回。0.65 是校准拐点：再降 FP 抬头。 */
const THRESHOLD = 0.65;
/** 一次 /embed 的预算。p95 是 76ms，1200ms 已是 15 倍余量，只兜底 GPU 排队。 */
const EMBED_TIMEOUT_MS = 1_200;

// 例句库：上游 14 条英文正则的句式改写 + 各语言回忆问句模板。冻结；改动会
// 使缓存失效并重嵌（哈希键），所以这里必须是内容即版本。
const EXEMPLARS: readonly string[] = [
  // en —— 上游正则句式的自然拼写
  "what did we decide about this?",
  "do you remember when we chose it?",
  "last time we talked about this",
  "previously we agreed on a plan",
  "what did I ask you to do before?",
  "have we discussed this already?",
  "summarize our past conversations",
  "remind me what we picked",
  "where did we leave off?",
  "earlier you said something about this",
  "what was our original goal?",
  "how did we solve this yesterday?",
  // zh —— 上游组漏掉的句式为主（…来着 / 之前…过的疑问形 / 最开始…什么）
  "我们之前聊了什么？",
  "上次我们是怎么决定的？",
  "你还记得我说过什么吗？",
  "我们最开始是要做什么来着？",
  "我最开始让你做的是什么？",
  "之前的方案是哪个来着？",
  "上次我们做了什么？",
  "这个问题以前怎么讨论的？",
  "昨天我们说到哪了，再说一遍",
  "之前测试结果怎么样？",
  "我们选的是哪个模型？",
  "以前的结论还记得吗？",
  "这个我们之前配置过吗？",
  "刚才说的内容是什么？",
  "之前是怎么解决这个问题的？",
  "这类问题以前是怎么处理的？",
  // ja
  "前回何を話しましたか？",
  "覚えていますか？",
  "前にどう決めましたっけ？",
  // ko
  "지난번에 뭐 논의했죠?",
  "기억나세요?",
  // ru
  "что мы обсуждали вчера?",
  "напомни, что мы решили?",
  // es
  "¿qué hablamos antes?",
  "¿recuerdas lo que elegimos?",
  // fr
  "de quoi on a parlé ?",
  "tu te souviens de la dernière fois ?",
  // pt
  "o que a gente discutiu antes?",
  "você lembra o que decidimos?",
];

// 锚点库：现在时/操作型句式。它们和回忆句共享疑问外壳（这是什么/在哪/为什么），
// 对比分把这类提问从门里剔除。同样冻结，同入哈希。
const ANCHORS: readonly string[] = [
  "what is this code doing?",
  "explain what this regex does",
  "how do I configure this option?",
  "where is git installed?",
  "fix the bug in the login page",
  "run the tests and report failures",
  "这段代码是干什么的？",
  "这个函数怎么写的？",
  "为什么构建失败了？",
  "把这个参数改成另一个",
  "这个选项在哪里设置？",
  "今天有什么安排",
];

export type RecallIntentGate = {
  /** 后台预热：探测服务 + 载缓存 / 排一个例句批次；未就绪返回 false。可重入。 */
  prepare: () => Promise<boolean>;
  /** 正则落空的消息走这里；true = 判为回忆意图，调用方升级深召回。绝不抛。 */
  evaluate: (message: string) => Promise<boolean>;
  /** Stop new embeddings, cancel active HTTP requests and drain preparation. */
  dispose: () => Promise<void>;
};

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = a.length; // Bank and query dimensions validated at admission.
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

function maxCosine(vector: readonly number[], bank: readonly (readonly number[])[]): number {
  let best = -1;
  for (const e of bank) best = Math.max(best, cosine(vector, e));
  return best;
}

function bankHash(): string {
  return createHash("sha256")
    .update(EXEMPLARS.join("\n") + "\n\u0000\n" + ANCHORS.join("\n"), "utf8")
    .digest("hex")
    .slice(0, 16);
}

function cacheFile(): string {
  return path.join(stateRoot(), "intent", "exemplars.json");
}

type CacheShape = {
  key: { embedderId: string; bank: string };
  exemplars: number[][];
  anchors: number[][];
};

function loadCache(embedderId: string): { exemplars: number[][]; anchors: number[][] } | null {
  try {
    const parsed = JSON.parse(readFileSync(cacheFile(), "utf8")) as CacheShape;
    if (parsed.key?.embedderId !== embedderId || parsed.key?.bank !== bankHash()) return null;
    if (!Array.isArray(parsed.exemplars) || !Array.isArray(parsed.anchors)) return null;
    if (parsed.exemplars.length !== EXEMPLARS.length || parsed.anchors.length !== ANCHORS.length) {
      return null;
    }
    const dim = parsed.exemplars[0]?.length ?? 0;
    if (dim === 0) return null;
    const all = [...parsed.exemplars, ...parsed.anchors];
    if (!all.every((v) => usableVector(v, dim))) return null;
    return { exemplars: parsed.exemplars, anchors: parsed.anchors };
  } catch {
    return null;
  }
}

function saveCache(embedderId: string, vectors: { exemplars: number[][]; anchors: number[][] }): void {
  try {
    mkdirSync(path.dirname(cacheFile()), { recursive: true });
    const payload: CacheShape = { key: { embedderId, bank: bankHash() }, ...vectors };
    writeFileSync(cacheFile(), JSON.stringify(payload), "utf8");
  } catch (error) {
    // 缓存只是启动加速，写失败下次重嵌，不在关键路径上报错。
  }
}

export function createRecallIntentGate(params: {
  service: ServiceConfig;
  embedModelPath: string;
  log: (message: string, detail?: unknown) => void;
  /** Bounded preparation policy; production uses the shared automatic defaults. */
  preparation?: Pick<AutoEmbedOptions, "debounceMs" | "budget" | "maxPassMs" | "cooldownMs">;
}): RecallIntentGate {
  const embedderId = embedderIdFor(params.embedModelPath);
  let exemplarVecs: readonly (readonly number[])[] | null = null;
  let anchorVecs: readonly (readonly number[])[] | null = null;
  let url: string | null = params.service.url ?? null;
  let preparing: Promise<boolean> | null = null;
  let lastFailureLogged = false;
  let pauseLogged = false;
  let disposed = false;
  let disposeTask: Promise<void> | null = null;
  let cacheChecked = false;
  const bankVectors: number[][] = [];
  const controller = new AbortController();
  const embeddingTasks = new Set<Promise<readonly number[]>>();

  function embedText(text: string, priority: "query" | "background" = "query", batchSignal?: AbortSignal): Promise<readonly number[]> {
    if (disposed) return Promise.reject(new Error("intent gate disposed"));
    if (!url) return Promise.reject(new Error("intent gate: no service url"));
    const pending = (async () => {
      const signal = batchSignal ? AbortSignal.any([controller.signal, batchSignal]) : controller.signal;
      signal.throwIfAborted();
      if (priority === "background") {
        const found = await probeService(params.service);
        signal.throwIfAborted();
        if (!found || found.health.loaded?.embed !== true) throw new Error("intent gate: inference model is not loaded");
        url = found.url;
      }
      const response = await postJson(`${url}/embed`, { input: text, priority }, EMBED_TIMEOUT_MS, signal);
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`/embed ${response.status}`);
      }
      const vector = (response.json as { vector?: unknown }).vector;
      return requireVector(vector, exemplarVecs?.[0]?.length ?? bankVectors[0]?.length);
    })();
    embeddingTasks.add(pending);
    void pending.finally(() => embeddingTasks.delete(pending)).catch(() => {});
    return pending;
  }

  async function build(budget: number, signal: AbortSignal): Promise<number> {
    if (disposed || !url || (exemplarVecs && anchorVecs)) return 0;
    // 例句库共 53 条，分批保留进度；prepare 的调用方从不在消息路径等待嵌入。
    const texts = [...EXEMPLARS, ...ANCHORS];
    const start = bankVectors.length;
    const end = Math.min(texts.length, start + budget);
    for (let index = start; index < end; index++) {
      signal.throwIfAborted();
      const vector = await embedText(texts[index]!, "background", signal);
      if (disposed || signal.aborted) return bankVectors.length - start;
      bankVectors.push([...vector]);
    }
    if (bankVectors.length < texts.length) return bankVectors.length - start;
    const next = {
      exemplars: bankVectors.slice(0, EXEMPLARS.length),
      anchors: bankVectors.slice(EXEMPLARS.length),
    };
    exemplarVecs = next.exemplars;
    anchorVecs = next.anchors;
    saveCache(embedderId, next);
    params.log("recall-intent gate: exemplar bank embedded", {
      embedderId,
      count: texts.length,
    });
    return bankVectors.length - start;
  }

  const preparation = createAutoEmbedScheduler({
    ...params.preparation,
    enabled: true,
    log: params.log,
    pausedOnBattery: () => isBatteryPaused(params.service),
    serviceReady: async () => {
      const found = await probeService(params.service);
      if (disposed || !found || found.health.loaded?.embed !== true) return false;
      url = found.url;
      return true;
    },
    embedMissing: (budget, signal) => build(budget, signal),
  });

  const prepare = (): Promise<boolean> => {
    if (disposed) return Promise.resolve(false);
    if (exemplarVecs && anchorVecs) return Promise.resolve(true);
    if (preparing) return preparing;
    preparing = (async () => {
      try {
        if (!cacheChecked) {
          const cached = loadCache(embedderId);
          cacheChecked = true;
          if (cached) { exemplarVecs = cached.exemplars; anchorVecs = cached.anchors; }
        }
        // 电池暂停门（model/power.ts，fail-open）：例句库冷建是分批后台
        // GPU 活，不在电池上烧；`evaluate` 的单条消息嵌入不走这里
        // （热服务上 ~70 ms，放行，且它在消息路径上——这里只拦后台 prepare，
        // 每回合一记日志，不逐条刷）。
        if (await isBatteryPaused(params.service)) {
          if (!pauseLogged) {
            pauseLogged = true;
            params.log(
              "recall-intent gate: paused on battery, exemplar bank deferred (service.pauseOnBattery)",
            );
          }
          return false;
        }
        if (disposed) return false;
        pauseLogged = false;
        // A configured URL is not evidence that its model is loaded. Probe it
        // too, so a stopped engine cannot acquire a bank of waiting requests.
        if (!url || !exemplarVecs || !anchorVecs) {
          const found = await probeService(params.service);
          if (disposed) return false;
          if (!found || found.health.loaded?.embed !== true) return false;
          url = found.url;
        }
        if (exemplarVecs && anchorVecs) return true;
        preparation.schedule("intent/exemplars");
        return false;
      } catch (error) {
        if (disposed) return false;
        url = null;
        if (!lastFailureLogged) {
          lastFailureLogged = true;
          params.log("recall-intent gate offline (embed service unreachable)", error);
        }
        return false;
      } finally {
        preparing = null;
      }
    })();
    return preparing;
  };

  return {
    prepare,
    dispose: () => disposeTask ??= (async () => {
      disposed = true;
      controller.abort();
      await Promise.all([preparation.dispose(), preparing?.catch(() => false)]);
      await Promise.allSettled([...embeddingTasks]);
    })(),
    evaluate: async (message: string) => {
      if (disposed) return false;
      // 未就绪：立刻 false，后台再踢一次 prepare。绝不在关键路径上等例句库。
      if (!exemplarVecs || !anchorVecs || !url) {
        void prepare();
        return false;
      }
      try {
        const vector = await embedText(message);
        const pos = maxCosine(vector, exemplarVecs);
        const anchor = maxCosine(vector, anchorVecs);
        const hit = pos >= THRESHOLD && pos >= anchor;
        if (hit) {
          params.log("recall-intent embed gate: escalate", {
            pos: Number(pos.toFixed(3)),
            anchor: Number(anchor.toFixed(3)),
          });
        }
        return hit;
      } catch (error) {
        if (disposed) return false;
        // 服务死了：URL 作废，本条 false，后台重探。
        url = null;
        if (!lastFailureLogged) {
          lastFailureLogged = true;
          params.log("recall-intent gate: embed failed, gate off until re-probe", error);
        }
        void prepare();
        return false;
      }
    },
  };
}
