import { useId, useState } from "react";
import { fetchAPI } from "$lib/api";
import { Button } from "$lib/components/ui/button";

type Artifact = {
  path: string; project: string; layer: string; hash: string; originClass: string;
  records: { id: string }[]; archivedAt?: number; reason?: string;
};
type Listing = {
  items: Artifact[]; total: number; offset: number; limit: number;
  refusals: { path: string; code: string }[];
  config: { retentionDays: number; runAt: string; error?: string };
  lastReport?: { day: string; status: string; archivedFiles: number; refusals: { path: string; code: string }[] };
};

export function ArchiveRow({ onComplete }: { onComplete: () => void }) {
  const id = useId();
  const [listing, setListing] = useState<Listing | null>(null);
  const [selected, setSelected] = useState("");
  const [detail, setDetail] = useState<{ meta: Artifact; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function load(offset = 0) {
    setBusy(true); setError(""); setNotice(""); setSelected(""); setDetail(null);
    try {
      const response = await fetchAPI<Listing>(`/api/archive?offset=${offset}`);
      if (!response.success || !response.data) throw new Error(response.error ?? "归档列表读取失败。");
      setListing(response.data);
    } catch (error) { setError(error instanceof Error ? error.message : "归档列表读取失败。"); }
    finally { setBusy(false); }
  }

  async function inspect(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError(""); setNotice(""); setDetail(null);
    try {
      const response = await fetchAPI<{ meta: Artifact; text: string }>(`/api/archive?path=${encodeURIComponent(selected)}`);
      if (!response.success || !response.data) throw new Error(response.error ?? "归档读取失败。");
      setDetail(response.data);
    } catch (error) { setError(error instanceof Error ? error.message : "归档读取失败。"); }
    finally { setBusy(false); }
  }

  async function restore() {
    if (!detail) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetchAPI<{ restoredUntilDay?: string }>("/api/archive/restore", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: detail.meta.path, project: detail.meta.project, hash: detail.meta.hash }),
      });
      if (!response.success || !response.data) throw new Error(response.error ?? "恢复失败。");
      const restored = response.data;
      const previous = listing && listing.offset > 0 && listing.items.length === 1 ? listing.offset - listing.limit : listing?.offset;
      await load(previous);
      setNotice(`已恢复到原路径并更新索引。${restored.restoredUntilDay ? `保留至 ${restored.restoredUntilDay}（含当天）。` : ""}`);
      onComplete();
    } catch (error) { setError(error instanceof Error ? error.message : "恢复失败。"); }
    finally { setBusy(false); }
  }

  return (
    <div className="min-w-0 space-y-3">
      <p className="text-sm text-muted-foreground">归档文件保留在本机，日常搜索会跳过它们。先查看正文，再恢复到原项目。</p>
      <Button type="button" size="sm" disabled={busy} onClick={() => void load(listing?.offset ?? 0)}>
        {busy ? "处理中…" : listing ? "刷新归档" : "查看归档"}
      </Button>
      {listing ? <>
        <p className="text-sm text-muted-foreground">
          {listing.config.retentionDays === 0 ? "自动归档已关闭" : `保留 ${listing.config.retentionDays} 天，每天 ${listing.config.runAt} 检查`}。共 {listing.total} 个归档文件。
        </p>
        {listing.config.error ? <p role="alert">{listing.config.error}</p> : null}
        {listing.lastReport ? <details className="text-sm">
          <summary>最近检查：{listing.lastReport.day}，归档 {listing.lastReport.archivedFiles} 个文件，跳过 {listing.lastReport.refusals.length} 项</summary>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{listing.lastReport.refusals.map(item => `${item.path}: ${item.code}`).join("\n")}</pre>
        </details> : null}
        {listing.items.length ? <form action="/api/archive" method="get" aria-labelledby={`${id}-label`} onSubmit={event => void inspect(event)} className="space-y-2">
          <label id={`${id}-label`} htmlFor={`${id}-file`} className="text-sm font-medium">归档文件</label>
          <select id={`${id}-file`} name="path" required disabled={busy} value={selected}
            onChange={event => { setSelected(event.target.value); setDetail(null); setNotice(""); }}
            className="w-full min-w-0 min-h-12 rounded-md border border-input bg-background p-2 text-base focus-visible:ring-2 focus-visible:ring-ring">
            <option value="">请选择</option>
            {listing.items.map(item => <option key={item.path} value={item.path}>{item.layer === "L0" ? "会话快照" : "日常记忆"} · {item.path} · {item.records.length} 条</option>)}
          </select>
          <Button type="submit" size="sm" disabled={busy}>读取正文</Button>
        </form> : null}
        {listing.refusals.length ? <div className="text-sm" role="status">
          <p>以下归档未通过来源校验，暂不可恢复：</p>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{listing.refusals.map(item => `${item.path}: ${item.code}`).join("\n")}</pre>
        </div> : null}
        {listing.total > listing.limit ? <div className="flex gap-2">
          <Button type="button" size="sm" disabled={busy || listing.offset === 0} onClick={() => void load(Math.max(0, listing.offset - listing.limit))}>上一页</Button>
          <Button type="button" size="sm" disabled={busy || listing.offset + listing.limit >= listing.total} onClick={() => void load(listing.offset + listing.limit)}>下一页</Button>
        </div> : null}
      </> : null}
      {detail ? <div className="space-y-2">
        <p className="break-all text-sm">{detail.meta.project} · {detail.meta.reason === "retention" ? "按期限归档" : "按容量归档"}</p>
        <pre className="max-h-80 overflow-auto rounded-lg border border-border bg-muted/40 p-2.5 text-sm whitespace-pre-wrap break-all">{detail.text}</pre>
        <Button type="button" size="sm" disabled={busy} onClick={() => void restore()}>恢复到原路径</Button>
      </div> : null}
      {error ? <p role="alert" className="break-all text-sm text-destructive">{error}</p> : null}
      <p role="status" aria-live="polite" className="text-sm">{notice}</p>
    </div>
  );
}
