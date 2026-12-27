import { FileCode2, FileCog, RefreshCw } from "lucide-react";
import {
  ConfigActions,
  ConfigAlerts,
  ConfigFileNotice,
  ConfigFormFields,
  ConfigParseErrors,
  useConfigFile,
} from "$lib/components/explorer/ConfigForm";
import { ConfigFileView } from "$lib/components/explorer/ConfigFileView";
import { UpdateCheck } from "$lib/components/explorer/UpdateCheck";
import { Button } from "$lib/components/ui/button";
import { formatDate } from "$lib/format";
import { useI18n } from "$lib/i18n";
import { navigate, ROUTES, useDraftGuard } from "$lib/router";

// 设置: the form, and nothing but the form. For the same settings with the file
// taking shape beside the form, see ConfigFileView -- the read/save machinery
// they share lives in ConfigForm.tsx, because a write path in two places is a
// write path that can disagree with itself.
//
// Same shape as the other tabs: chrome pinned by layout, body scrolls.
export function ConfigView({ preview = false }: { preview?: boolean }) {
  const { t } = useI18n();
  const cfg = useConfigFile();
  useDraftGuard(cfg.dirty, t("prompt-file-discard-confirm"));

  // Nothing can be edited until the file parses: a settings file with a syntax
  // error is a document we do not fully understand, and writing over it would be
  // a guess.
  const blocked = !cfg.exists || cfg.parseErrors.length > 0 || cfg.loading || cfg.saving || cfg.restarting || cfg.loadFailed;

  return (
    <div className="settings-root flex min-h-0 flex-1 flex-col">
      <ConfigAlerts error={cfg.error} saved={cfg.saved} />

      {!preview ? <UpdateCheck /> : null}

      <section className="settings-workspace">
        <header className="settings-filebar">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {preview ? <FileCode2 size={17} /> : <FileCog size={17} />}
              <span className="text-sm font-semibold">{preview ? t("cfg-own-file") : "记忆设置"}</span>
              {preview && cfg.exists ? <span className="settings-file-meta">{t("cfg-file-meta", {
                bytes: String(cfg.config?.bytes ?? 0),
                when: cfg.config?.modifiedAt ? formatDate(cfg.config.modifiedAt) : "-",
              })}</span> : null}
              {cfg.dirty ? <span className="unsaved-mark">{t("cfg-unsaved")}</span> : null}
            </div>
            {cfg.config?.path ? <details className="file-location"><summary>配置文件位置</summary><code>{cfg.config.path}</code></details> : null}
          </div>
          <div className="flex items-center gap-2">
            <nav className="settings-switch" aria-label="设置视图">
              <a href={ROUTES.config} aria-current={!preview ? "page" : undefined} onClick={event => { event.preventDefault(); navigate(ROUTES.config); }}>{t("cfg-view-form")}</a>
              <a href={ROUTES.configFile} aria-current={preview ? "page" : undefined} onClick={event => { event.preventDefault(); navigate(ROUTES.configFile); }}>{t("cfg-view-preview")}</a>
            </nav>
            <Button variant="ghost" size="icon" disabled={cfg.loading || cfg.saving || cfg.dirty || cfg.restarting} onClick={cfg.load} aria-label="重新读取配置">
              <RefreshCw className={`size-4 ${cfg.loading ? "animate-spin" : ""}`} />
            </Button>
          </div>
        </header>

        {cfg.loadFailed || (!cfg.config && cfg.loading) ? null : !cfg.exists ? (
          <div className="settings-state"><ConfigFileNotice config={cfg.config} saving={cfg.saving} onCreate={() => void cfg.save(true)} /></div>
        ) : cfg.parseErrors.length > 0 ? (
          <div className="settings-state"><ConfigParseErrors parseErrors={cfg.parseErrors} /></div>
        ) : (
          <div className={`settings-columns ${preview ? "has-preview" : ""}`} inert={cfg.restarting}>
            <div className="settings-form-scroll">
              <ConfigFormFields
                draft={cfg.draft}
                secrets={cfg.secrets}
                models={cfg.models}
                defaultModel={cfg.defaultModel}
                modelsAvailable={cfg.modelsAvailable}
                modelFiles={cfg.modelFiles}
                resolvedPaths={cfg.resolvedPaths}
                disabled={blocked}
                onChange={cfg.setField}
              />
            </div>
            {preview ? <ConfigFileView draft={cfg.draft} /> : null}
          </div>
        )}

        {cfg.config?.exists && cfg.parseErrors.length === 0 && !cfg.loadFailed ? (
          <ConfigActions saving={cfg.saving} dirty={cfg.dirty} disabled={blocked}
            config={cfg.config} restarting={cfg.restarting} applied={cfg.applied} onRestart={() => void cfg.restart()}
            onSave={() => void cfg.save()} onDiscard={cfg.discard} />
        ) : null}
      </section>
    </div>
  );
}
