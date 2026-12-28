import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { fetchAPI } from "$lib/api";
import { Button } from "$lib/components/ui/button";
import { ROUTES } from "$lib/router";
import { ArchiveRow } from "./ArchiveRow";
import { ReindexRow } from "./ReindexRow";
import { ForgetRow } from "./ForgetRow";
import { ForgetFragments } from "./ForgetFragments";

type Stats = { sources: number; chunks: number; vectors: number; wiki: number; embedReady?: boolean };
const sections = ["索引维护", "归档与恢复", "按会话遗忘"];

export function ManageView() {
  const [active, setActive] = useState(0);
  const [forget, setForget] = useState(false);
  const [stats, setStats] = useState<Stats>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [stamp, setStamp] = useState("");
  const load = useCallback(async () => {
    setBusy(true);
    const result = await fetchAPI<Stats>("/api/stats", { cache: "no-store" });
    if (result.success && result.data) {
      setStats(result.data); setError(""); setStamp(new Date().toLocaleTimeString("zh-CN"));
    } else setError(result.error ?? "无法读取索引状态。");
    setBusy(false);
  }, []);
  useEffect(() => { void load(); }, [load]);
  return <section className="settings-workspace manage">
    <div className="settings-filebar">
      <nav className="settings-switch" aria-label="管理操作">
        {sections.map((name, index) => <button key={name} type="button" aria-pressed={active === index} onClick={() => setActive(index)}>{name}</button>)}
        <button type="button" aria-haspopup="dialog" onClick={() => setForget(true)}>精准遗忘</button>
      </nav>
      <span className="settings-file-meta">所有项目</span>
    </div>
    {forget && <ForgetFragments onClose={() => setForget(false)} onComplete={load} />}
    <div className="reader-body">
      <div className="manage-section" hidden={active !== 0}>
        <header><h2>本地索引</h2><span>{stamp && `${stamp} 更新`}</span>
          <Button size="icon" variant="ghost" onClick={load} disabled={busy} aria-label="刷新索引状态"><RefreshCw size={16} className={busy ? "animate-spin" : ""} /></Button>
        </header>
        {error ? <p role="alert">{error}</p> : stats ? <dl className="index-stats">
          {[["已索引文件", stats.sources], ["可检索片段", stats.chunks], ["已有向量", stats.vectors], ["文档片段", stats.wiki]].map(([label, count]) =>
            <div key={label}><dt>{label}</dt><dd>{count.toLocaleString()}</dd></div>)}
        </dl> : <p>正在读取索引…</p>}
        <ReindexRow embedEnabled={stats?.embedReady === true} onComplete={load} />
      </div>
      <div className="manage-section" hidden={active !== 1}>
        <header><h2>归档与恢复</h2><a href={`${ROUTES.config}#保留期限`}>设置保留期限</a></header>
        <ArchiveRow onComplete={load} />
      </div>
      <div className="manage-section" hidden={active !== 2}>
        <header><h2>按会话遗忘</h2></header>
        <ForgetRow onComplete={load} />
      </div>
    </div>
  </section>;
}
