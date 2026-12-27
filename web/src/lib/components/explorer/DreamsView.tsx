import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, Search, Sparkles, Moon, TriangleAlert } from "lucide-react";
import { fetchAPI } from "$lib/api";
import { Alert, AlertDescription } from "$lib/components/ui/alert";
import { Badge } from "$lib/components/ui/badge";
import { Button } from "$lib/components/ui/button";
import { formatDate } from "$lib/format";
import { useI18n } from "$lib/i18n";
import { renderMarkdown } from "$lib/markdown";
import { parseDreams } from "$lib/dream-diary";
import type { PromptFile } from "$lib/types";

// The dream diary, read-only.
//
// `DREAMS.md` is the one surface openclaw writes for a human to read: the
// dreaming sweep appends one dated entry per night saying what it consolidated,
// and the deep phase's summary of what it promoted. Nothing injects it back into
// a prompt and there is no writer here, so this page only shows what is there.
//
// The file is a managed markdown document with two marker-delimited blocks, so it
// is split into entries (`parseDreams`) and each night becomes its own card --
// otherwise a few months of nights is one scroll of undifferentiated prose.
export function DreamsView() {
  const { t } = useI18n();
  const [file, setFile] = useState<PromptFile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [summary, setSummary] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await fetchAPI<{ file: PromptFile }>("/api/dreams");
    setLoading(false);
    if (result.success && result.data) {
      setFile(result.data.file ?? null);
      setSummary(false);
    } else {
      setError(result.error ?? t("toast-update-failed"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const parsed = useMemo(
    () => parseDreams(file?.exists ? (file.content ?? "") : ""),
    [file]
  );
  const needle = query.trim().toLowerCase();
  const entries = parsed.entries.filter(entry => !needle || entry.date.toLowerCase().includes(needle) || entry.narrative.toLowerCase().includes(needle));
  const showDeepSleep = summary && parsed.deepSleep && (!needle || parsed.deepSleep.toLowerCase().includes(needle));
  const exists = file?.exists === true;

  return (
    /* Same shape as PromptFilesView: chrome pinned by layout, body the only
       thing that scrolls. */
    <div className="flex min-h-0 flex-1 flex-col">
      {error ? (
        <Alert variant="destructive" className="mb-3 shrink-0">
          <TriangleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {file ? (
        <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-[0_1px_0_color-mix(in_oklab,var(--border)_55%,transparent)]">
          <div className="reader-header diary-header">
            <div className="flex flex-wrap items-center gap-2">
              <Moon className="size-4 shrink-0 text-muted-foreground" />
                <h2 className="font-semibold tracking-tight" title={file.path}>每日回顾</h2>
                {file.error ? <Badge variant="outline">读取失败</Badge> : exists ? (
                <Badge variant="secondary">{t("dreams-present")}</Badge>
              ) : (
                <Badge variant="outline" className="text-muted-foreground">
                  {t("dreams-absent-short")}
                </Badge>
              )}
              {parsed.entries.length > 0 ? (
                <span className="text-sm tabular-nums text-muted-foreground">
                  {t("text-dream-entries", { count: parsed.entries.length })}
                </span>
              ) : null}
              {exists ? (
                <span className="reader-meta ms-auto text-xs tabular-nums text-muted-foreground">
                  {file.modifiedAt ? `更新于 ${formatDate(file.modifiedAt)}` : formatBytes(file.bytes ?? 0)}
                </span>
              ) : null}
              <Button
                variant="ghost"
                size="icon"
                onClick={load}
                disabled={loading}
                aria-label={t("btn-refresh")}
                className={exists || entries.length > 0 ? "" : "ms-auto"}
              >
                <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
              </Button>
            </div>

            {exists && !file.truncated ? <search className="diary-search">
              <label><Search size={16} /><input type="search" aria-label="搜索日记" placeholder={summary ? "搜索整理摘要" : "搜索日期或日记内容"}
                value={query} onChange={event => setQuery(event.target.value)} /></label>
              {parsed.deepSleep ? <Button type="button" size="sm" variant="outline" aria-pressed={summary} onClick={() => { setQuery(""); setSummary(!summary); }}>{summary ? "返回日记" : "整理摘要"}</Button> : null}
            </search> : null}
          </div>

          <div className="reader-body diary-body" key={`${summary}-${needle}`}>
            {file.error ? <p role="alert" className="py-4 text-destructive">{file.error}</p> : !exists ? (
              <p className="text-[13px] text-muted-foreground">{t("dreams-absent")}</p>
            ) : file.truncated ? (
              <div className="py-4"><p>{t("prompt-file-truncated")}</p><pre className="whitespace-pre-wrap">{file.content}</pre></div>
            ) : (summary ? !showDeepSleep : entries.length === 0) ? (
              <p role="status" className="text-sm text-muted-foreground">{needle ? "没有匹配的日记。试试其他日期或关键词。" : t("dreams-no-entries")}</p>
            ) : (
              <>
                {!summary && entries.map((entry, i) => (
                  <article
                    key={`${entry.date}-${i}`}
                    className="diary-entry"
                  >
                    <h3 className="flex items-center gap-2">
                      <Sparkles className="size-3.5 shrink-0 text-primary/80" />
                      {entry.date ? (
                        <span>{entry.date}</span>
                      ) : (
                        <span className="text-[13px] text-muted-foreground">
                          {t("dreams-undated")}
                        </span>
                      )}
                    </h3>
                    <div
                      className="markdown-content prose max-w-none text-[14px] leading-7"
                      // The markdown is sanitized in renderMarkdown (DOMPurify).
                      dangerouslySetInnerHTML={{ __html: renderMarkdown(entry.narrative) }}
                    />
                  </article>
                ))}

                {showDeepSleep && parsed.deepSleep ? (
                  <article className="diary-entry">
                    <h3 className="flex items-center gap-2">
                      <Moon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="text-[13px] font-medium">{t("dreams-deep-heading")}</span>
                    </h3>
                    <div
                      className="markdown-content prose max-w-none text-[14px] leading-7"
                      // The markdown is sanitized in renderMarkdown (DOMPurify).
                      dangerouslySetInnerHTML={{ __html: renderMarkdown(parsed.deepSleep) }}
                    />
                  </article>
                ) : null}
              </>
            )}
          </div>
          {exists ? <footer className="reader-footer text-xs text-muted-foreground"><details className="file-location"><summary>日记文件位置</summary><code>{file.path}</code></details><span className="shrink-0" role="status">{needle && !summary ? `匹配 ${entries.length} 篇` : "只读"}</span></footer> : null}
        </section>
      ) : null}
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
