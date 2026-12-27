import { useCallback, useEffect, useMemo, useState } from "react";
import { FilePlus2, FileText, PencilLine, RefreshCw, Save, TriangleAlert, X } from "lucide-react";
import { toast } from "sonner";
import { fetchAPI } from "$lib/api";
import { Alert, AlertDescription } from "$lib/components/ui/alert";
import { Badge } from "$lib/components/ui/badge";
import { Button } from "$lib/components/ui/button";
import { Textarea } from "$lib/components/ui/textarea";
import { formatDate } from "$lib/format";
import { useI18n } from "$lib/i18n";
import { renderMarkdown } from "$lib/markdown";
import { useDraftGuard } from "$lib/router";
import type { PromptFile } from "$lib/types";

const purposes: Record<string, string> = {
  "USER.md": "我的偏好", "AGENTS.md": "项目规则", "MEMORY.md": "长期记忆",
  "SOUL.md": "表达风格", "IDENTITY.md": "助手身份", "BOOTSTRAP.md": "会话引导",
};
const fileOrder = Object.keys(purposes);

// The prompt-injected files: one browser-style tab each, the selected file's
// content below, and an action bar pinned to the bottom of the visible page
// (sticky) -- EDIT alone, or SAVE + CANCEL once editing.
//
// Every user-facing string comes from the i18n table; this file is ASCII.
//
// Saves go through the plugin's write path: it sends the hash it read and
// refuses to overwrite a file that changed underneath.
export function PromptFilesView() {
  const { t } = useI18n();
  const [files, setFiles] = useState<PromptFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await fetchAPI<{ files: PromptFile[] }>("/api/prompt-files");
    setLoading(false);
    if (result.success && result.data) {
      const loaded = [...(result.data.files ?? [])].sort((a, b) => fileOrder.indexOf(a.name) - fileOrder.indexOf(b.name));
      setFiles(loaded);
      // Land on something useful: the first file that exists, else the first one.
      setSelected((prev) =>
        prev && loaded.some((file) => file.name === prev)
          ? prev
          : (loaded.find((file) => file.exists)?.name ?? loaded[0]?.name ?? null)
      );
    } else {
      setError(result.error ?? t("toast-update-failed"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const current = useMemo(
    () => files.find((file) => file.name === selected) ?? null,
    [files, selected]
  );
  const present = files.filter((file) => file.exists).length;
  const dirty = editing && draft !== (current?.content ?? "");
  useDraftGuard(dirty, t("prompt-file-discard-confirm"));

  function selectTab(name: string) {
    if (saving || current?.name === name) return;
    // Leaving a dirty editor silently would lose the edit; that is what CANCEL is for.
    if (dirty && !confirm(t("prompt-file-discard-confirm"))) return;
    setSelected(name);
    setEditing(false);
    setDraft("");
  }

  function startEdit() {
    if (!current || current.truncated || current.error) return;
    setDraft(current.content ?? "");
    setEditing(true);
  }

  function cancelEdit() {
    setEditing(false);
    setDraft("");
  }

  async function save() {
    if (!current) return;
    setSaving(true);
    const result = await fetchAPI<{ bytes: number; unchanged?: boolean }>(
      "/api/prompt-files",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: current.name,
          content: draft,
          baseSha256: current.sha256 ?? "",
        }),
      }
    );
    setSaving(false);
    if (result.success) {
      setEditing(false);
      toast.success(
        result.data?.unchanged
          ? t("prompt-file-save-noop")
          : t("prompt-file-save-ok", { bytes: result.data?.bytes ?? draft.length })
      );
      await load();
    } else {
      // 409 is the concurrency guard: reload and let the user re-apply.
      toast.error(result.error ?? t("toast-update-failed"));
    }
  }

  return (
    /* Flex column that fills the app's content area: the chrome (error alert, tab
       strip, file header, paths, note) is `shrink-0` so it never moves, the body
       takes the slack and is the only thing that scrolls, and the action bar sits
       at the bottom of the column. Nothing here needs `position: sticky` -- the
       window does not scroll at all (App gives the app `h-svh`). */
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {error ? (
        <Alert variant="destructive" className="shrink-0">
          <TriangleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <div className="file-workspace" aria-busy={loading}>
      <div className="file-index">
        <div className="file-index-title">
          <span>{t("text-prompt-files-present", { present, total: files.length })}</span>
          <Button variant="ghost" size="icon" onClick={load} disabled={loading || editing} aria-label={t("btn-refresh")}>
            <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
        </div>
        <select aria-label={t("tab-prompt-files")} value={selected ?? ""} disabled={saving || loading}
          onChange={event => selectTab(event.target.value)}>
          {files.map(file => <option key={file.name} value={file.name}>{purposes[file.name]} · {file.name}{file.error ? "（读取失败）" : file.exists ? "" : `（${t("prompt-file-missing")}）`}</option>)}
        </select>
        <div
          role="group"
          aria-label={t("tab-prompt-files")}
          className="file-list"
        >
          {files.map((file) => {
            const active = file.name === current?.name;
            return (
              <button
                key={file.name}
                type="button"
                aria-pressed={active}
                disabled={saving || loading}
                onClick={() => selectTab(file.name)}
                title={file.path}
                className="file-entry"
              >
                {file.exists ? <FileText size={18} /> : <FilePlus2 size={18} />}
                <span>{purposes[file.name]}</span>
                <small>{file.name}{file.error ? " · 读取失败" : !file.exists ? " · 未创建" : ""}</small>
              </button>
            );
          })}
        </div>
      </div>

      {current ? (
        <section
          aria-labelledby="file-heading"
          className="file-reader flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <div className="reader-header">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="file-heading" className="font-semibold">{purposes[current.name]}</h2>
              <Badge variant="outline">{current.name === "MEMORY.md" ? "全局文件" : "当前项目"}</Badge>
              {current.error ? <Badge variant="outline">读取失败</Badge> : current.exists ? (
                <Badge variant="secondary">{t("prompt-file-present")}</Badge>
              ) : (
                <Badge variant="outline" className="text-muted-foreground">
                  {t("prompt-file-missing")}
                </Badge>
              )}
              {current.exists ? (
                <span className="reader-meta ms-auto text-xs tabular-nums text-muted-foreground">
                  {formatBytes(current.bytes ?? 0)}
                  {current.modifiedAt ? ` / ${formatDate(current.modifiedAt)}` : ""}
                </span>
              ) : null}
            </div>

            <p className="text-sm leading-6 text-muted-foreground">
              {t(`prompt-file-note-${current.name.replace(/\.md$/i, "").toLowerCase()}`)}
            </p>
          </div>

          <div key={current.name} className="reader-body">
            {editing ? (
              <Textarea
                value={draft}
                disabled={saving}
                onChange={(e) => setDraft(e.target.value)}
                spellCheck={false}
                className="h-full min-h-[20rem] resize-none border-border/80 bg-background/50 font-mono text-[13px] leading-relaxed"
                aria-label={current.name}
              />
            ) : current.error ? <p role="alert" className="text-destructive">{current.error}</p> : current.exists ? (
              current.truncated ? <pre className="whitespace-pre-wrap break-all text-sm">{current.content}</pre> : (
                <div
                  className="markdown-content prose max-w-none text-[14px] leading-7"
                  // The markdown is sanitized in renderMarkdown (DOMPurify).
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(current.content ?? "") }}
                />
              )
            ) : (
              <div className="file-empty"><h3>尚未创建 {current.name}</h3>
                <p>{current.name === "MEMORY.md" ? "日常记录经整理后会写入此处，也可以手动补充需要长期保留的内容。" : "这个文件是可选的。点击下方的创建按钮，填写内容并保存到当前项目。"}</p>
              </div>
            )}
          </div>

          <div className="reader-footer">
            {current.truncated ? (
              <span className="text-xs text-muted-foreground">{t("prompt-file-truncated")}</span>
            ) : editing ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {t("prompt-file-draft-bytes", { bytes: new TextEncoder().encode(draft).length })}
              </span>
            ) : (
              <details className="file-location"><summary>文件位置</summary><code>{current.path}</code></details>
            )}
            {editing ? (
              <>
                <Button size="sm" className="ms-auto" onClick={save} disabled={saving || !dirty}>
                  <Save className="size-3.5" />
                  {saving ? t("prompt-file-saving") : t("btn-save")}
                </Button>
                <Button size="sm" variant="outline" onClick={cancelEdit} disabled={saving}>
                  <X className="size-3.5" />
                  {t("btn-cancel")}
                </Button>
              </>
            ) : (
              <Button size="sm" className="ms-auto" disabled={loading || current.truncated || !!current.error} onClick={startEdit}>
                <PencilLine className="size-4" />
                {current.exists || current.error ? t("btn-edit") : "创建文件"}
              </Button>
            )}
          </div>
        </section>
      ) : null}
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
