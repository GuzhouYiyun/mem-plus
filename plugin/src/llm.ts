// The one place the plugin asks a model to think.
//
// WHY THIS FILE
//   mem-plus is shedding its local GGUF inference path: the content model moves to the
//   user's own OpenCode model, which is `ctx.generate.text`. Three call sites need it --
//   capture extraction, promotion consolidation, dreaming narrative -- and each wants the
//   same three things OpenCode's call does not give them: a system prompt, a timeout, and
//   failure that degrades instead of throwing. That is this wrapper.
//
// WHAT UPSTREAM DOES INSTEAD
//   openclaw runs these through `conversationRecall` / `api.runtime.agent`, i.e. its own
//   agent runtime, which resolves a model from the agent's config. On OpenCode the resolved
//   model *is* whatever the user configured, so `ctx.generate.text` with no `model` argument
//   is the same decision made one layer up. Passing `model` pins it, which is what
//   `model.hostedModel` did before.
//
// THE ONE REAL LIMITATION
//   `ctx.generate.text` takes a single `prompt` and has no system parameter, so the system
//   prompt is folded in ahead of the body. That is not a workaround invented here -- it is
//   what `hostedComplete` already did, and the capture prompts are written for it
//   (`buildBoundedSummaryPrompt` emits the body only precisely because of this).
//
// WHEN THE HOST REFUSES
//   One failure is not like the others: the free-tier gate refuses the request shape
//   itself (last confirmed 2026-10-16), which every plugin call hits no matter what it
//   asks for. That refusal -- and only that one -- is retried once at the wire level;
//   see `wire.ts`. Everything else keeps the degrade-as-data behavior below.
import type { PluginContext } from "./opencode.js";
import { parseRetryAfterErrorSeconds, parseRetryAfterHeadersSeconds } from "../../packages/ai/src/internal/retry-after.js";
// The canonical shape, read from `config.jsonc`'s `model.hostedModel` and already the
// argument `ctx.generate.text` takes. Redefining it here would be a second source of truth
// for the same field.
import type { HostedModelRef } from "./model/config.js";
// The retry path for the one host failure that means "wrong request shape", not "wrong
// request". See the header of `wire.ts` for what it does and when it is reached.
import { isFreeTierRejection, wireText } from "./wire.js";

export type { HostedModelRef };

// OpenCode V2 generate.text accepts a ModelRef, not request settings. Give a
// bare OpenAI effort its own variant so ordinary chat selections are untouched.
export async function registerMemoryVariant(ctx: PluginContext, ref?: HostedModelRef) {
  const unchanged = { model: ref, dispose: async () => {} };
  const effort = ref?.variant ? String(ref.variant) : "";
  if (!ref || !effort || !/^(none|minimal|low|medium|high|xhigh|max)$/.test(effort) || !ctx.model.transform) return unchanged;
  const alias = `mem-plus-${effort}`;
  const registration = await ctx.model.transform(editor => {
    const entry = editor.get(ref.providerID, ref.id);
    if (!entry) return;
    const pkg = entry.package ?? editor.provider.get(ref.providerID)?.provider.package;
    if (!pkg || !["@ai-sdk/openai", "@opencode/ai/providers/openai", "@opencode/ai/providers/openai/responses", "@opencode/ai/providers/openai/chat"].includes(pkg)) return;
    const selected = entry.variants.find(v => String(v.id) === effort);
    if (!selected || entry.variants.some(v => String(v.id) === alias) ||
        [selected.settings, selected.headers, selected.body].some(value => value && Object.keys(value).length)) return;
    editor.update(ref.providerID, ref.id, model => {
      model.variants.push({ id: alias as unknown as typeof selected.id, settings: { reasoningEffort: effort } });
    });
  });
  // Transforms may run lazily. Resolve against the resulting catalog, not the
  // registration callback's timing, and retain any provider-defined mapping.
  try {
    const { data } = await ctx.model.list();
    const variants = data.find(m => m.providerID === ref.providerID && (m.id || m.modelID) === ref.id)?.variants ?? [];
    const selected = variants.find(v => String(v.id) === effort);
    const mapped = selected && ![selected.settings, selected.headers, selected.body].some(value => value && Object.keys(value).length)
      && variants.some(v => String(v.id) === alias && v.settings?.reasoningEffort === effort);
    return { model: mapped ? { ...ref, variant: alias } : ref, dispose: () => registration.dispose() };
  } catch (error) {
    await registration.dispose();
    throw error;
  }
}

/** What a caller gets back: the text, or null when the model could not be reached. */
type UpstreamFailure = { readonly statusCode?: number; readonly retryAfterMs?: number; readonly connectionRefused?: true };
export type LlmResult = { readonly text: string } | ({ readonly text: null; readonly reason: string; readonly modelNotFound?: true } & UpstreamFailure);

export type LlmRequest = {
  /** Instructions. Folded ahead of `prompt` because the host has no system channel. */
  readonly systemPrompt?: string;
  readonly prompt: string;
  /** Pins the model; omitted means "OpenCode's own default". */
  readonly model?: HostedModelRef;
  /** Give up after this long. Recall and dreaming run inside a hook deadline. */
  readonly timeoutMs?: number;
  /** For the log line: what this call was for. */
  readonly purpose: string;
  readonly signal?: AbortSignal;
  /** Generation parameters forwarded to the gateway when the wire fallback runs. */
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
};

/** HTTP status takes precedence over transport hints from nested causes. */
function upstreamFailure(error: unknown): UpstreamFailure {
  let refused = false;
  for (let depth = 0; depth < 4 && error && typeof error === "object"; depth++) {
    const value = error as { statusCode?: unknown; status?: unknown; cause?: unknown; code?: unknown; message?: unknown };
    // OpenCode can flatten Bun's socket error into a plain Error.
    if (value.code === "ECONNREFUSED" || (value.code == null && typeof value.message === "string" && /^ECONNREFUSED(?:[:]|$)/u.test(value.message))) refused = true;
    for (const code of [value.statusCode, value.status]) {
      if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599) {
        if (code === 429) {
          // SDKs expose either headers, response.headers or responseHeaders.
          const seconds = Math.max(parseRetryAfterErrorSeconds(value) ?? 0,
            parseRetryAfterHeadersSeconds(Object.getOwnPropertyDescriptor(value, "responseHeaders")?.value) ?? 0);
          if (seconds > 0 && Number.isSafeInteger(Math.ceil(seconds * 1000))) {
            return { statusCode: code, retryAfterMs: Math.ceil(seconds * 1000) };
          }
        }
        return { statusCode: code };
      }
    }
    error = value.cause;
  }
  return refused ? { connectionRefused: true } : {};
}

/**
 * One model call through OpenCode. Never throws.
 *
 * Every caller here is on a path where a failure must cost recall, not the turn: capture
 * falls back to leaving its record pending, dreaming skips its narrative, promotion skips
 * consolidation. A rejected promise in those places surfaces as an opaque fault instead.
 */
export async function completeThroughHost(
  ctx: PluginContext,
  request: LlmRequest,
  log: (message: string, detail?: unknown) => void,
): Promise<LlmResult> {
  const started = Date.now();
  const prompt = request.systemPrompt
    ? `${request.systemPrompt}\n\n${request.prompt}`
    : request.prompt;

  // 用户未显式指定 model.hostedModel 时，每次调用前都读 OpenCode 当前的默认模型，
  // 而不是沿用插件进程启动时锁死的值。这样用户在 OpenCode 里切换默认模型后，
  // 无需重启插件即可生效；读取失败则回落到让 OpenCode 内部自行决定。
  let modelRef = request.model;
  if (!modelRef) {
    try {
      const def = await ctx.model.default();
      const data = (def as {
        data?: { providerID?: string; modelID?: string; id?: string } | null;
      }).data;
      if (data?.providerID) {
        const id = data.id ?? data.modelID;
        if (id) modelRef = { providerID: data.providerID, id };
      }
    } catch {
      // 保持 modelRef 为 undefined，由 OpenCode 内部自行选择默认模型
    }
  }

  try {
    // `ctx.generate.text` takes no signal, so the timeout races the call rather than
    // aborting it. An abandoned call still costs the provider the tokens; what the timeout
    // buys is that the hook's own deadline is not blown while we wait.
    const call = ctx.generate.text({
      prompt,
      ...(modelRef ? { model: modelRef } : {}),
    });
    const result = request.timeoutMs
      ? await Promise.race([
          call,
          new Promise<never>((_, reject) => {
            const timer = setTimeout(
              () => reject(new Error(`timed out after ${String(request.timeoutMs)}ms`)),
              request.timeoutMs,
            );
            // Do not hold the event loop open for a timer nobody is waiting on any more.
            (timer as unknown as { unref?: () => void }).unref?.();
          }),
        ])
      : await call;
    log(`llm ${request.purpose}: ok in ${String(Date.now() - started)}ms`);
    return { text: result.text };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // The free-tier gate refuses the shape `ctx.generate.text` sends; retry once at the
    // wire level before giving up. When the host path recovers, this branch stops being
    // reached and the log line loses its suffix.
    if (!modelRef?.variant && isFreeTierRejection(error)) {
      try {
        const text = await wireText({
          ctx,
          prompt,
          ...(modelRef ? { ref: modelRef } : {}),
          ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(request.topP !== undefined ? { topP: request.topP } : {}),
          ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
        });
        log(`llm ${request.purpose}: ok in ${String(Date.now() - started)}ms (wire fallback)`);
        return { text };
      } catch (fallbackError) {
        const fallbackReason =
          fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
        log(
          `llm ${request.purpose}: failed after ${String(Date.now() - started)}ms -- ${reason} (wire fallback: ${fallbackReason})`,
        );
        return { text: null, reason, ...upstreamFailure(fallbackError) };
      }
    }
    const failure = upstreamFailure(error);
    const { statusCode } = failure;
    const missing = !statusCode && !failure.connectionRefused && modelRef && reason === `Model not found: ${modelRef.providerID}/${modelRef.id}`;
    log(`llm ${request.purpose}: failed after ${String(Date.now() - started)}ms -- ${reason}${statusCode ? ` [HTTP ${statusCode}]` : ""}`);
    return { text: null, reason, ...failure, ...(missing ? { modelNotFound: true as const } : {}) };
  }
}
