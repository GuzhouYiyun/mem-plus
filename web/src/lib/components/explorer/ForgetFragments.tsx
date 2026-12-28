import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { fetchAPI } from "$lib/api";
import { Button } from "$lib/components/ui/button";

type Report = { token: string; files: { path: string; lines: number }[]; changed: number; refusals: string[] };
type Props = { selection?: string; onClose: () => void; onComplete: () => void };
const endpoint = "/api/forget-fragments";
const copyKinds = new Set(["[捕获原文]", "[短期召回]", "[整合备份]"]);

function summarize(files: Report["files"]) {
  const copies = files.filter(file => copyKinds.has(file.path)).length;
  const count = files.length - copies;
  const label = [count && `${count} 个文件`, copies && `${copies} 类副本`].filter(Boolean).join("和 ");
  return { copies, label };
}

function changedLabel(report: Report) {
  const { copies, label } = summarize(report.files);
  if (!copies) return `${report.changed} 个文件`;
  // Partial reports only provide an aggregate, not a breakdown of completed writes.
  return report.changed === report.files.length ? label : `${report.changed} 项（按文件或副本类别计）`;
}

export function ForgetFragments({ selection, onClose, onComplete }: Props) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [fields, setFields] = useState([""]);
  const [visible, setVisible] = useState(false);
  const [scope, setScope] = useState(false);
  const [preview, setPreview] = useState<Report>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const terms = [...new Set(fields.map(value => value.trim()))];
  const lines = preview?.files.reduce((sum, file) => sum + file.lines, 0) ?? 0;
  const { copies, label } = summarize(preview?.files ?? []);

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => { if (preview || error) heading.current?.focus(); }, [preview, error]);

  function edit(next: string[]) {
    setError(""); setConfirmed(false); setPreview(undefined); setFields(next);
  }

  async function run(dryRun: boolean) {
    if (busy || !scope || (!dryRun && (!confirmed || !preview?.token || !lines))) return;
    if (terms.some(term => term.length > 256 || /[\p{Cc}\u2028\u2029]/u.test(term) ||
      (term.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 3)) {
      setError("请检查每个短语：至少包含 3 个汉字、字母或数字，最多 256 个字符，不能包含控制字符。");
      return;
    }
    setBusy(true); setVisible(false); setError(""); setConfirmed(false);
    const { success, data, httpStatus } = await fetchAPI<Report>(endpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ terms, dryRun, token: dryRun ? undefined : preview?.token }),
    });
    setBusy(false);
    setPreview(undefined);
    // Never echo arbitrary server errors or refusal text into this privacy-sensitive dialog.
    if (httpStatus === 409) {
      setError("预览令牌无效或记忆已变化，请重新预览。");
      return;
    }
    if (httpStatus || !success || !data || !Array.isArray(data.refusals) || !Array.isArray(data.files)) {
      setError(dryRun ? "预览失败，请检查服务状态后重试。" : "无法确认清理结果。请刷新记忆库并重新预览。");
    } else if (data.refusals.length) {
      setError(data.refusals.includes("PREVIEW_CHANGED") ? "文件已变化，请重新预览。" :
        `有 ${data.refusals.length} 项被拒绝，已修改 ${changedLabel(data)}。请检查短语和文件访问权限后重新预览。`);
    } else if (dryRun) {
      if (data.files.length && !data.token) setError("预览缺少确认令牌，请重新预览。");
      else setPreview(data);
    } else {
      dialog.current?.close();
      toast.success(`精准遗忘完成，已修改 ${changedLabel(data)}。`);
    }
    if (!dryRun) onComplete(); // A failed write can also have changed some files.
  }

  return <dialog ref={dialog} aria-labelledby={id} onClose={onClose} onCancel={event => { if (busy) event.preventDefault(); }}
    className="fragment-dialog rounded-xl border border-border bg-card p-5 text-sm leading-relaxed text-foreground shadow-xl">
    <form method="post" action={endpoint} aria-labelledby={id} autoComplete="off" className="grid min-w-0 gap-4"
      onSubmit={event => { event.preventDefault(); if (!preview) void run(true); }}>
      <h1 ref={heading} tabIndex={-1} id={id} className="text-lg font-semibold">{preview ? "精准遗忘 · 核对范围" : "精准遗忘"}</h1>
      <p>在 mem-plus 所有项目的记忆、快照、归档、整理日记、长期记忆、USER.md、捕获原文和整合备份中，<strong>匹配任一短语就清除整行正文，行内其他内容也将清除。</strong>快照可能包含工具结果。短期召回会移除整条命中记录及关联信号。此操作不可撤销，不清除 OpenCode 聊天历史和外部副本。</p>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {preview ? <>
        <p role="status">{lines ? `${terms.length} 个短语命中 ${label}，共 ${lines} 行。尚未修改${copies ? "数据" : "文件"}。` : "没有命中任何行，未修改文件。"}</p>
        {lines > 0 && <>
          <ul className="min-w-0 divide-y divide-border rounded-lg bg-muted px-3">
            {preview.files.map((file, index) => <li key={index} className="flex items-baseline justify-between gap-3 py-2">
              <code className="text-xs [overflow-wrap:anywhere]">{terms.some(term => file.path.includes(term)) ? `已遮掩路径 ${index + 1}` : file.path}</code><span className="shrink-0 tabular-nums">{file.lines} 行</span>
            </li>)}
          </ul>
          <label htmlFor={`${id}-confirm`}><input id={`${id}-confirm`} type="checkbox" disabled={busy} checked={confirmed}
            onChange={event => setConfirmed(event.target.checked)} />{copies ? `我已核对清理范围，确认跨项目清除以上 ${lines} 行涉及的数据，操作不可撤销。` : `我已核对文件，确认跨项目清除以上 ${lines} 行，操作不可撤销。`}</label>
        </>}
      </> : <>
        <fieldset disabled={busy} className="min-w-0 space-y-2">
          <legend className="font-semibold">要清理的短语</legend>
          <p id={`${id}-hint`} className="text-muted-foreground">每框一个短语，至少含 3 个汉字、字母或数字。按原样匹配，区分大小写，忽略首尾空格。{selection === "" && "也可以先在这条记忆中选中单行文字，再点精准遗忘。"}</p>
          {fields.map((value, index) => <div className="flex items-center gap-2" key={index}>
            <label htmlFor={`${id}-${index}`} className="shrink-0">短语 {index + 1}</label>
            <input id={`${id}-${index}`} name="terms" type="text" data-masked={!visible} required value={value}
              autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} aria-describedby={`${id}-hint`}
              className="min-w-0 flex-1 rounded-md border border-muted-foreground px-2 py-1.5 text-base"
              onChange={event => edit(fields.map((field, i) => i === index ? event.target.value : field))} />
            {fields.length > 1 && <Button type="button" variant="ghost" size="sm" aria-label={`移除短语 ${index + 1}`}
              onClick={() => edit(fields.filter((_, i) => i !== index))}>移除</Button>}
          </div>)}
          <div className="flex flex-wrap gap-2">
            {selection && !fields.includes(selection) && <Button type="button" variant="outline" disabled={fields.length >= 32 && !fields.includes("")}
              onClick={() => { setVisible(false); const next = [...fields]; next[fields.includes("") ? fields.indexOf("") : fields.length] = selection; edit(next); }}>
              使用选区（{[...selection].length} 字符）</Button>}
            <Button type="button" variant="outline" disabled={fields.length >= 32} onClick={() => edit([...fields, ""])}>添加短语</Button>
            <Button type="button" variant="ghost" aria-pressed={visible} onClick={() => setVisible(!visible)}>{visible ? "隐藏短语" : "显示短语"}</Button>
          </div>
        </fieldset>
        <label htmlFor={`${id}-scope`}><input id={`${id}-scope`} type="checkbox" required checked={scope} disabled={busy}
          onChange={event => setScope(event.target.checked)} />我确认范围包括所有项目，不受当前搜索筛选限制。</label>
      </>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" disabled={busy} onClick={() => dialog.current?.close()}>取消</Button>
        {preview ? <>
          <Button type="button" variant="outline" disabled={busy} onClick={() => edit(fields)}>修改短语</Button>
          {lines > 0 && <Button type="button" variant="destructive" disabled={busy || !confirmed} onClick={() => run(false)}>{busy ? "正在清除…" : "永久清除"}</Button>}
        </> : <Button type="submit" disabled={busy || !scope}>{busy ? "正在预览…" : "预览命中行"}</Button>}
      </div>
    </form>
  </dialog>;
}
