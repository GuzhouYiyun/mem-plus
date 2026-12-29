import { useEffect, useRef, useState } from "react";
import { BookOpen, ChevronDown, FileSearch, RefreshCw, Search } from "lucide-react";
import { fetchAPI } from "$lib/api";
import { Button } from "$lib/components/ui/button";
import { formatDate } from "$lib/format";
import { ROUTES } from "$lib/router";
import { ForgetFragments } from "./ForgetFragments";

type Library = { current: string; projects: string[]; workspace: string };
type Capture = {
  current: string; waiting: number; retrying: number; exhausted: number;
  historyBackoff?: number; pausedDeleted?: number; pausedMissing?: number;
};
type RecordHit = { id: string; path: string; hash: string; start: number; end: number; preview: string; mtime: number };
type Page = { items: RecordHit[]; offset: number; limit: number; more: boolean; unavailable: number };
type Source = { text: string; truncated: boolean };
const post = (body: object) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
function projectName(slug: string, projects: string[]) {
  const name = slug.slice(0, -8);
  return projects.some(other => other !== slug && other.slice(0, -8) === name) ? `${name} · ${slug.slice(-6)}` : name;
}

function CaptureSummary({ capture }: { capture: Capture }) {
  const { waiting, retrying, exhausted, historyBackoff = 0, pausedDeleted = 0, pausedMissing = 0 } = capture;
  const counts = [
    waiting > 0 && `等待处理 ${waiting} 条`,
    retrying > 0 && `提炼待重试 ${retrying} 条`,
    historyBackoff > 0 && `稍后自动重读会话 ${historyBackoff} 条`,
    pausedDeleted > 0 && `会话已删除，暂停 ${pausedDeleted} 条`,
    pausedMissing > 0 && `连续找不到原消息或会话，暂停 ${pausedMissing} 条`,
    exhausted > 0 && `提炼重试已用尽 ${exhausted} 条`,
  ].filter(Boolean);
  if (!counts.length) return null;
  return <div className="capture-summary">
    <h2 className="font-semibold">本项目提炼进度</h2>
    <span>{counts.join(" · ")}</span>
    {pausedDeleted + pausedMissing > 0 ? <p className="basis-full">
      暂停后不再主动读取会话。待处理记录过期前，若完整快照能匹配到原对话轮次，系统可继续提炼。
    </p> : null}
    {exhausted > 0 ? <p>重试次数用尽的记录不会自动重试。<a href={ROUTES.config}>检查记忆生成模型</a></p> : null}
  </div>;
}

function selectedPhrase(button: HTMLButtonElement) {
  const selection = window.getSelection();
  const article = button.closest("article");
  if (!article || !selection || selection.isCollapsed || selection.rangeCount !== 1) return "";
  const range = selection.getRangeAt(0);
  if (![...article.querySelectorAll(":scope > p, details[open] pre code")].some(node => node.contains(range.commonAncestorContainer))) return "";
  const text = range.toString().trim();
  return /[\r\n]/.test(text) ? "" : text;
}

function LibraryEntry({ hit, project, onForget }: { hit: RecordHit; project: string; onForget: (selection: string) => void }) {
  const pressed = useRef("");
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<Source | null>(null);
  const [error, setError] = useState("");
  const excerpt = hit.preview.replace(/^## [^\n]+ · auto-capture · [^\n]+$/gm, "")
    .replace(/^## (Request|Outcome|Context|Summary)\s*$/gm, "").replace(/^Tags: .*$/gm, "")
    .replace(/^#{1,6}\s+|^[-*] /gm, "").replace(/\s+/g, " ").trim();
  const range = hit.start === hit.end ? `第 ${hit.start} 行` : `第 ${hit.start}–${hit.end} 行`;
  const date = project === "longTerm" ? "长期记忆" : hit.path.split("/").pop()?.slice(0, 10);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void fetchAPI<Source>("/api/library/source", { ...post({ project, id: hit.id, hash: hit.hash }), signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        if (result.success && result.data) setSource(result.data);
        else setError(result.error ?? "无法读取原文，请刷新记忆库。");
      });
    return () => controller.abort();
  }, [open, hit, project]);

  return <article className="memory-entry">
    <header><BookOpen aria-hidden="true" size={16} /><h3>{date}</h3>
      <Button type="button" variant="ghost" size="sm" className="ms-auto text-muted-foreground" aria-haspopup="dialog"
        aria-label={`精准遗忘：${date} ${range}`}
        onPointerDown={event => { pressed.current = event.button === 0 ? selectedPhrase(event.currentTarget) : ""; }}
        onPointerCancel={() => { pressed.current = ""; }}
        onPointerLeave={() => { pressed.current = ""; }}
        onClick={event => {
          // Pointer focus can collapse the range before click; keyboard activation has no pointerdown.
          const selected = event.detail && pressed.current ? pressed.current : selectedPhrase(event.currentTarget);
          pressed.current = "";
          window.getSelection()?.removeAllRanges();
          onForget(selected);
        }}>精准遗忘</Button>
    </header>
    <p>{excerpt || "此段只含文件标记，可查看原文。"}</p>
    <details onToggle={event => { setSource(null); setError(""); setOpen(event.currentTarget.open); }}>
      <summary><ChevronDown aria-hidden="true" size={15} />核对原文</summary>
      <p className="source-caption"><code>{hit.path}</code> · {range}</p>
      {error ? <p role="alert" className="text-destructive">{error}</p> : source ? <>
        <p className="source-caption">已核对文件内容 · 文件更新于 {formatDate(new Date(hit.mtime).toISOString())}</p>
        <pre tabIndex={0} role="region" aria-label={`${hit.path} ${range}`}><code>{source.text}</code></pre>
        {source.truncated ? <p>原文较长，仅显示开头部分。</p> : null}
      </> : open ? <p>正在核对原文…</p> : null}
    </details>
  </article>;
}

export function LibraryView() {
  const [catalog, setCatalog] = useState<Library>();
  const [capture, setCapture] = useState<Capture>();
  const [queueError, setQueueError] = useState("");
  const [project, setProject] = useState("longTerm");
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [day, setDay] = useState("");
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState<string>();
  const [result, setResult] = useState<{ key: string; page: Page }>();
  const [error, setError] = useState("");
  const reader = useRef<HTMLDivElement>(null);
  const scope = catalog && (project || catalog.current);
  // A new heading must never expose the previous request's selectable DOM, even before effects run.
  const searchKey = JSON.stringify([scope, query, day, offset, refresh]);
  const page = result?.key === searchKey ? result.page : undefined;
  const global = project === "longTerm";
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setQueueError(""); setCapture(undefined);
    void fetchAPI<Library>("/api/library", { signal }).then(result => {
      if (signal.aborted) return;
      if (result.success && result.data) {
        const next = result.data;
        setCatalog(next);
        setProject(previous => previous === "longTerm" || next.projects.includes(previous) ? previous : "");
      }
      else setError(result.error ?? "无法读取项目列表。");
    });
    void fetchAPI<Capture>("/api/library/capture", { signal }).then(result => {
      if (signal.aborted) return;
      if (result.success && result.data) setCapture(result.data);
      else setQueueError(result.error ?? "提炼队列暂不可用。");
    });
    return () => controller.abort();
  }, [refresh]);
  useEffect(() => {
    if (!scope) return;
    const controller = new AbortController();
    setResult(undefined); setError("");
    void fetchAPI<Page>("/api/library/search", { ...post({ project: scope, query, day, offset }), signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        if (result.success && result.data) setResult({ key: searchKey, page: result.data });
        else setError(result.error ?? "搜索失败，请重试。");
        reader.current?.scrollTo(0, 0);
      });
    return () => controller.abort();
  }, [scope, query, day, offset, searchKey]);
  function reset() { setInput(""); setQuery(""); setDay(""); setOffset(0); }
  const current = catalog && scope === catalog.current;
  return <section className="library flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card">
    {selection !== undefined && <ForgetFragments selection={selection} onClose={() => setSelection(undefined)}
      onComplete={() => { reset(); setRefresh(n => n + 1); }} />}
    <div className="reader-header">
      <div className="library-scope">
        <select aria-label="记忆范围" value={scope ?? ""} disabled={!catalog} onChange={event => {
          setProject(event.target.value); setOffset(0); setDay("");
        }}>
          {catalog?.projects.map(item => <option key={item} value={item}>{item === catalog.current ? "当前项目 · " : ""}{projectName(item, catalog.projects)}</option>)}
          <option value="longTerm">长期记忆 · 全局</option>
        </select>
        <span>{global ? "全局文件包含不同项目的记录。" : "仅搜索所选项目的日常记忆"}</span>
        <Button variant="ghost" size="icon" aria-label="刷新记忆库" onClick={() => { setError(""); setOffset(0); setRefresh(n => n + 1); }}>
          <RefreshCw aria-hidden="true" size={16} />
        </Button>
      </div>
      <search><form className="library-search" method="post" action="/api/library/search" onSubmit={event => {
        event.preventDefault(); setQuery(input.trim()); setOffset(0);
      }}>
        <label><Search size={17} aria-hidden="true" /><input type="search" name="query" aria-label="搜索记忆" maxLength={160}
          value={input} placeholder="搜索记忆中的关键词" onChange={event => { setInput(event.target.value); if (!event.target.value) { setQuery(""); setOffset(0); } }} /></label>
        {!global ? <input type="date" name="day" aria-label="记录日期" value={day} onChange={event => { setDay(event.target.value); setOffset(0); }} /> : null}
        <Button type="submit" size="sm" disabled={!scope}>搜索</Button>
      </form></search>
    </div>
    <div className="reader-body library-body" ref={reader} aria-busy={!page && !error}>
      <div role="status">
        {current && (queueError ? <p className="capture-summary">{queueError}</p> :
          capture && capture.current === scope ? <CaptureSummary capture={capture} /> : null)}
      </div>
      {error ? <p role="alert" className="text-destructive">{error}</p> : !page ? <p>正在读取记忆…</p> : <>
        <div className="results-heading">
          <h2>{query ? `“${query}” 的搜索结果` : global ? "已整理的长期记忆" : day ? `${day} 的记忆` : "最近记录"}</h2>
          <span role="status">本页 {page.items.length} 个片段</span>
          {query || day ? <Button size="sm" variant="ghost" onClick={reset}>清除筛选</Button> : null}
        </div>
        {page.unavailable > 0 ? <p className="capture-summary" role="status">{page.unavailable} 个片段无法核对，已隐藏。<a href={ROUTES.manage}>检查索引</a></p> : null}
        {page.items.map(hit => <LibraryEntry key={hit.id} hit={hit} project={scope!} onForget={setSelection} />)}
        {!page.items.length && !page.unavailable ? <div className="library-empty">
          <FileSearch size={29} aria-hidden="true" />
          <h3>{query || day ? "没有匹配的记忆" : global ? "还没有长期记忆" : "这个项目还没有可读的日常记录"}</h3>
          <p>{query || day ? "试试更短的关键词，或换个日期。" : global ? "日常记录经整理并达到保留条件后，会出现在这里。" : "完成一轮对话后，插件会提炼值得保留的内容。也可以切换项目或查看全局长期记忆。"}</p>
          {query || day ? <Button variant="outline" onClick={reset}>查看最近记录</Button> : <a href={global ? ROUTES.dreams : ROUTES.config}>{global ? "查看整理日记" : "查看记忆生成设置"}</a>}
        </div> : null}
      </>}
    </div>
    {page ? <footer className="reader-footer">
      <details className="file-location"><summary>{global ? "全局文件" : "项目位置"}</summary>
        <code>{global ? "MEMORY.md" : current ? catalog.workspace : `memory/${scope}/`}</code>
      </details>
      {query ? <span className="text-xs text-muted-foreground">按相关性排序，最多 100 个片段</span> : null}
      {page.more || offset > 0 ? <div className="flex shrink-0 items-center gap-2 text-sm">
        <Button variant="outline" size="sm" disabled={!offset} onClick={() => setOffset(offset - page.limit)}>上一页</Button>
        {1 + offset / page.limit}
        <Button variant="outline" size="sm" disabled={!page.more} onClick={() => setOffset(offset + page.limit)}>下一页</Button>
      </div> : null}
    </footer> : null}
  </section>;
}
