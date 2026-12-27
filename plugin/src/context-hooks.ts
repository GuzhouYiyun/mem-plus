// OpenCode owns AGENTS.md. The plugin appends workspace context and scoped home memory.

import path from "node:path";
import {
  filterProjectScopedCuratedContext,
  resolveProjectKey,
} from "./project-key.js";
import {
  buildProjectContextSection,
  fitCuratedToBudget,
  isHomeMemoryInjectionAllowed,
  loadBootstrapContextFiles,
  readContextFile,
  remainingContextBudget,
} from "./bootstrap-context.js";
import { memoryHomeDir } from "./paths.js";
import { renderCuratedContext } from "./curated-context.js";
import { classifyLegacyPreferences, filterLegacyPreferences } from "./semantic-preference-scope.js";
import type { HostedModelRef } from "./model/config.js";
import { scrubForgottenMemoryContent } from "../../extensions/memory-core/src/memory-forget-guards.js";
import type { PluginContext } from "./opencode.js";

export type ContextHooksParams = {
  readonly ctx: PluginContext;
  readonly workspaceDir: string;
  readonly log: (message: string, detail?: unknown) => void;
  readonly model?: HostedModelRef;
};

export async function createContextHooks(params: ContextHooksParams): Promise<void> {
  const { ctx, workspaceDir, log } = params;
  const DEFAULT_MEMORY_FILENAME = "MEMORY.md";
  // One-shot, not per request: see the branch in the hook below. The `context` hook
  // fires on every model request, and a missing session id is a property of how the
  // host wired the hook rather than of any one turn.
  let warnedMissingSessionID = false;

  await ctx.session.hook("context", async (event) => {
    const sessionID = (event as { sessionID?: string }).sessionID;
    try {
      const files = await loadBootstrapContextFiles(workspaceDir, log);
      const homeMemoryPath = path.join(memoryHomeDir(), DEFAULT_MEMORY_FILENAME);
      if (typeof sessionID === "string" && sessionID.length > 0) {
        // Upstream's `filterProjectScopedCuratedContextFiles`, applied to the file
        // rather than to a provider's hits. Entries carrying `<!-- project: ... -->`
        // keys survive only when every key is active for this session; unannotated
        // ones stay, because upstream defines an unannotated entry as global.
        //
        // This is the seam the cross-session leak actually crossed. Dropping this
        // filter is what let a curated entry written while working in one repository
        // sit verbatim in the system prompt of a session working in another.
        const projectKey = await resolveProjectKey(workspaceDir);
        try {
          // Through upstream's identity cache (`readContextFile`): a stat per model
          // request, a read only when the file actually changed.
          const rawMemory = await readContextFile(homeMemoryPath);
          // Provenance gate (openclaw PR #189727; chain §8): when the
          // ratchet has downgraded the home MEMORY.md to `untrusted`, it
          // stays out of the prompt -- searchable, but never injected
          // automatically. Warned once per process inside the helper.
          const allowed =
            rawMemory === undefined ||
            (await isHomeMemoryInjectionAllowed({
              absolutePath: homeMemoryPath,
              memoryHome: memoryHomeDir(),
              log,
            }));
          // Upstream's #45415 -- a global MEMORY.md past the injection budget was
          // silently cut mid-entry. The whole file used to ride into the prompt
          // unfiltered here; now it is fitted the same block-safe way the
          // workspace files are (see `fitCuratedToBudget`).
          // Cache file bytes, never admission. Check the durable fence after the
          // awaited classification, before project/budget filters can erase a reference.
          const scrubbed = !allowed || rawMemory === undefined ? undefined : scrubForgottenMemoryContent(rawMemory, {
            home: memoryHomeDir(), relativePath: DEFAULT_MEMORY_FILENAME,
          });
          const preferences = scrubbed !== rawMemory || rawMemory === undefined ? undefined
            : await classifyLegacyPreferences({
              ctx, sessionID, workspaceDir, memory: rawMemory, messages: event.messages ?? [], model: params.model, log,
            });
          // Classification yields to other turns. Recheck source identity and the
          // durable forget fence immediately before publishing any file context.
          const unchanged = rawMemory === await readContextFile(homeMemoryPath);
          const visibleMemory =
            !allowed || !unchanged || rawMemory === undefined
              ? undefined
              : scrubForgottenMemoryContent(rawMemory, {
                  home: memoryHomeDir(),
                  relativePath: DEFAULT_MEMORY_FILENAME,
                });
          const filtered = rawMemory === undefined ? "" : filterLegacyPreferences(rawMemory, preferences);
          const memoryContent = visibleMemory === undefined ? "" : fitCuratedToBudget(
              DEFAULT_MEMORY_FILENAME,
              filterProjectScopedCuratedContext(
                // Filter on the original line spans before project filtering.
                scrubForgottenMemoryContent(filtered, {
                  home: memoryHomeDir(), relativePath: DEFAULT_MEMORY_FILENAME,
                }), [projectKey], workspaceDir),
              log,
              remainingContextBudget(files),
            );
          const rendered = renderCuratedContext(memoryContent, event.system);
          if (rendered.length > 0) {
            files.push({
              name: DEFAULT_MEMORY_FILENAME,
              path: homeMemoryPath,
              content: rendered,
            });
          }
        } catch (error) {
          log("home memory injection failed", error);
        }
      } else if (!warnedMissingSessionID) {
        // This branch is mem-plus-specific and was previously silent. Upstream cannot
        // reach it: `prepareAgentPromptProjects` takes `sessionId` as a required
        // parameter (`prompt-projects.ts:6`), so there is no "no session id" state to
        // arrive with. Here the host's `context` event carries an optional
        // `sessionID`, and when it is absent every curated entry would be unfiltered
        // -- so the whole file is withheld instead. That is the right call (see
        // `filterProjectScopedCuratedContext`), but it must not be invisible: the
        // symptom is all long-term memory silently disappearing from every prompt.
        // openclaw's convention on this path is to warn and carry on
        // (`bootstrap-files.ts:254`), so this does too, once per process.
        warnedMissingSessionID = true;
        log(`${DEFAULT_MEMORY_FILENAME} withheld: context hook carried no session id`);
      }
      const lines = buildProjectContextSection(files);
      if (lines.length > 0) {
        event.system.push({ type: "text", text: lines.join("\n") });
      }
    } catch (error) {
      log("bootstrap injection failed", error);
    }
  });
}
