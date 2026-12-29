import { useEffect } from "react";
import { AppSidebar } from "$lib/components/explorer/AppSidebar";
import { LibraryView } from "$lib/components/explorer/LibraryView";
import { ManageView } from "$lib/components/explorer/ManageView";
import { PromptFilesView } from "$lib/components/explorer/PromptFilesView";
import { DreamsView } from "$lib/components/explorer/DreamsView";
import { ConfigView } from "$lib/components/explorer/ConfigView";
import { RuntimeView } from "$lib/components/explorer/RuntimeView";
import { Toaster } from "$lib/components/ui/sonner";
import { useI18n } from "$lib/i18n";
import { initRouter, useAppView } from "$lib/router";

// Five tabs: the two surfaces openclaw writes for a person to read (the injected
// prompt files, the dream diary), two takes on the plugin's own settings --
// 设置 is the form, 配置文件 is the same form beside a live preview of the JSON
// it writes -- and the inference engine page for llama.cpp and
// the inference service (status rows plus download / restart / repair actions).
// The transcript view is gone -- openclaw has no browsable session
// record by design, and a page built on the capture snapshots was showing
// something openclaw never meant to expose. The read-only status page went too:
// it was four rows of counters, and the settings page is where a person goes
// looking for what this thing is doing.
export default function App() {
  const { t } = useI18n();
  const currentView = useAppView();

  useEffect(() => {
    // Routing only. There is nothing to poll: every view derives from local state.
    return initRouter();
  }, []);

  const viewTitle = {
    library: "记忆库", manage: "数据管理",
    promptFiles: t("tab-prompt-files"), dreams: t("tab-dreams"),
    config: t("cfg-title"), configFile: t("cfg-title"), runtime: t("tab-runtime"),
  }[currentView];

  const description = {
    library: "查看全局长期记忆，或切换到项目查找日常记录。",
    manage: "恢复归档、维护索引，或按会话、短语清除记忆。",
    promptFiles: t("prompt-page-description"),
    dreams: t("dreams-page-description"),
    config: t("cfg-page-description"),
    configFile: t("cfg-preview-page-description"),
    runtime: t("runtime-page-description"),
  }[currentView];
  useEffect(() => {
    document.title = `${currentView === "configFile" ? t("cfg-view-preview") : viewTitle} · mem-plus`;
  }, [viewTitle, currentView, t]);

  return (
    <>
      <Toaster richColors position="bottom-right" />

      {/* `h-svh` + `overflow-hidden`: the window itself never scrolls. Each view
          owns the scrolling inside itself -- the chrome around the text (title,
          tabs, file header, action bar) is `shrink-0` and stays put, and only the
          body scrolls. `overflow-y-auto` on the column is the fallback for a window
          too short to hold the chrome: then the whole column scrolls instead of the
          bottom being cut off. */}
      <div className="studio flex h-svh overflow-hidden bg-background text-foreground">
        <a href="#content" className="skip-link">跳到正文</a>
        <AppSidebar
          currentView={currentView}
          brand={t("brand")}
          promptFilesLabel={t("tab-prompt-files")}
          dreamsLabel={t("tab-dreams")}
          configLabel={t("cfg-title")}
          runtimeLabel={t("tab-runtime")}
          memoryGroupLabel={t("nav-group-memory")}
          systemGroupLabel={t("nav-group-system")}
        />

        <main className="flex min-h-0 min-w-0 flex-1 flex-col" data-view={currentView}>
          <div className="desk">
            <header className="desk-heading">
              <div className="min-w-0">
                <h1 id="content" tabIndex={-1}>{viewTitle}</h1>
                <p>{description}</p>
              </div>
            </header>

            <div className="flex min-h-0 flex-1 flex-col">
              {currentView === "library" ? (
                <LibraryView />
              ) : currentView === "manage" ? (
                <ManageView />
              ) : currentView === "dreams" ? (
                <DreamsView />
              ) : currentView === "config" || currentView === "configFile" ? (
                <ConfigView preview={currentView === "configFile"} />
              ) : currentView === "runtime" ? (
                <RuntimeView />
              ) : (
                <PromptFilesView />
              )}
            </div>
          </div>
        </main>
      </div>
    </>
  );
}
