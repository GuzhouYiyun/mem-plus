import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { fetchAPI } from "$lib/api";
import { Button } from "$lib/components/ui/button";
import { useI18n } from "$lib/i18n";

/**
 * The counts `runReindex` returns, which is what this row reads.
 *
 * Deliberately not the tool's own report text. That text is English and written for
 * the *model* reading a tool result; this page is Chinese-only, and translating it
 * would mean keeping a second phrasing of the same numbers in step by hand. The
 * structured counts come from the same function, so they cannot drift from what the
 * tool would say.
 *
 * There is no standing "N vectors" readout, and `/api/stats` is not consulted here.
 * It was, and it was wrong twice over: it only refreshes when the row mounts or when
 * a rebuild finishes, so a background sweep indexing new memories leaves a number on
 * screen that is quietly out of date -- a stale figure with no marker saying it is
 * stale is worse than no figure. The counts that matter appear in the report below,
 * written at the moment they were true.
 */
type ReindexCounts = {
  scanned?: number;
  indexed?: number;
  skipped?: number;
  pruned?: number;
  embedded?: number;
  sources?: number;
  chunks?: number;
  vectors?: number;
};

/** One Chinese line per thing that happened, skipping the ones that did not. */
function describe(t: (key: string, vars?: Record<string, string>) => string, m: ReindexCounts): string[] {
  const n = (v: unknown) => String(v ?? 0);
  const lines: string[] = [];
  lines.push(t("reindex-scanned", { scanned: n(m.scanned), indexed: n(m.indexed) }));
  if ((m.skipped ?? 0) > 0) lines.push(t("reindex-unchanged", { count: n(m.skipped) }));
  if ((m.pruned ?? 0) > 0) lines.push(t("reindex-pruned", { count: n(m.pruned) }));
  lines.push(t("reindex-embedded", { count: n(m.embedded) }));
  lines.push(t("reindex-index-now", { documents: n(m.sources), units: n(m.chunks), vectors: n(m.vectors) }));
  return lines;
}

/**
 * "Rebuild the index with the embedding model."
 *
 * It calls `/api/reindex`, which runs the *same* code path as the `memory_reindex`
 * tool rather than a page-side reimplementation -- so what the button reports and
 * what an agent would get cannot drift apart.
 *
 * A click with no usable embedding model is refused by the server, which names which
 * of the three reasons applies (switch off / a configured path that does not exist /
 * the default location empty). That message is shown as a toast and kept inline: a
 * toast alone fades before you have read the path out of it.
 */
export function ReindexRow({ embedEnabled, onComplete }: { embedEnabled: boolean; onComplete: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(embed: boolean) {
    if (busy || (embed && !embedEnabled)) return;
    setBusy(true);
    setError(null);
    setReport(null);
    try {
      const result = await fetchAPI<{ content: string; metadata?: ReindexCounts }>("/api/reindex", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The tool defaults to 64 vectors per call to bound an agent's turn. This is
        // one explicit, user-initiated bulk repair with a 30-minute timeout, and a
        // first-time embed on a real store has more than 64 chunks -- at the default
        // it would reindex everything, embed 64, and report a partial success that
        // reads like the rest were impossible. 500 is the tool's cap.
        body: JSON.stringify(embed ? { embed, embedBudget: 500 } : { embed }),
        // The walk plus embedding is minutes of work on a real memory store, well
        // past the 30s default -- and the request must not be cut off halfway,
        // because a half-embedded index is the confusing outcome.
        timeout: 30 * 60_000,
      });
      if (result.success && result.data) {
        setReport(describe(t, result.data.metadata ?? {}).join("\n"));
        onComplete();
      } else {
        const message = result.error ?? t("reindex-failed");
        setError(message);
        toast.error(t("reindex-failed"), { description: message });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-3">
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium">{t("reindex-label")}</span>
        </div>
        <p className="text-sm text-muted-foreground">手动修改文件后，可以重新扫描所有项目和已启用的参考文档。仅更新文本索引时不会调用向量模型。</p>
      </div>

      <div className="min-w-0 space-y-1.5">
        <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy} onClick={() => void run(false)}>
          {busy ? (
            <>
              <RefreshCw className="me-1.5 inline size-3 animate-spin" />
              {t("reindex-running")}
            </>
          ) : (
            "更新文本索引"
          )}
        </Button>
        <Button size="sm" variant="outline" disabled={busy || !embedEnabled} onClick={() => void run(true)}>{t("reindex-run")}</Button>
        </div>
        {embedEnabled ? <p className="text-sm text-muted-foreground">生成向量会使用本地模型，每次最多处理 500 个片段。</p> : null}

        {!embedEnabled ? (
          <p className="text-sm text-muted-foreground">{t("reindex-needs-embed")}</p>
        ) : null}
        {error ? (
          <p className="rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-sm">
            {error}
          </p>
        ) : null}

        {report ? (
          <pre role="status" className="overflow-x-auto rounded-lg border border-border bg-muted/40 p-2.5 text-sm whitespace-pre-wrap">
            {report}
          </pre>
        ) : null}
      </div>
    </div>
  );
}
