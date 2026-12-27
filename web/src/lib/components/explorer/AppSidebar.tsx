import type { MouseEvent } from "react";
import { Cpu, Database, Library, Moon, MoonStar, Settings2, Sun, UserRound } from "lucide-react";
import { GithubIcon } from "$lib/components/icons/GithubIcon";
import { navigate, ROUTES, type AppView } from "$lib/router";
import { toggleTheme, useTheme } from "$lib/theme";
import { cn } from "$lib/utils";

type Props = {
  currentView: AppView;
  brand: string;
  promptFilesLabel: string;
  configLabel: string;
  dreamsLabel: string;
  runtimeLabel: string;
  memoryGroupLabel: string;
  systemGroupLabel: string;
};

export function AppSidebar({
  currentView,
  brand,
  promptFilesLabel,
  configLabel,
  dreamsLabel,
  runtimeLabel,
  memoryGroupLabel,
  systemGroupLabel,
}: Props) {
  const theme = useTheme();
  const isDark = theme === "dark";
  const settingsActive = currentView === "config" || currentView === "configFile";

  function onNavClick(event: MouseEvent, to: string) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    navigate(to);
  }

  function link(view: AppView, label: string, compact: string, Icon: typeof Library) {
    const active = view === "config" ? settingsActive : currentView === view;
    return (
      <a key={view} href={ROUTES[view]} aria-current={active ? "page" : undefined}
        className={cn("rail-link flex items-center gap-2.5 transition-colors", active && "active-link")}
        onClick={event => onNavClick(event, ROUTES[view])}>
        <Icon className="size-4 shrink-0 opacity-80" aria-hidden="true" />
        <span className="rail-full">{label}</span><span className="rail-short">{compact}</span>
      </a>
    );
  }

  function groupLabel(text: string) {
    return (
      <div className="rail-group">
        {text}
      </div>
    );
  }

  return (
    <>
      <aside className="rail">
        <div className="rail-brand">
          <a
            href={ROUTES.home}
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg transition-opacity hover:opacity-90"
            onClick={(e) => onNavClick(e, ROUTES.home)}
          >
            <img className="brand-mark" src="/mem-plus.svg" alt="" width="40" height="40" />
            <span className="text-lg font-semibold tracking-tight">
              {brand}
            </span>
            <span className="shrink-0 text-xs text-sidebar-foreground/70">
              v{__APP_VERSION__}
            </span>
          </a>
        </div>


        <nav className="rail-nav" aria-label="主要导航">
          {groupLabel(memoryGroupLabel)}
          {link("library", "记忆库", "记忆", Library)}
          {link("promptFiles", promptFilesLabel, "偏好", UserRound)}
          {link("dreams", dreamsLabel, "日记", MoonStar)}

          {groupLabel(systemGroupLabel)}
          {link("manage", "数据管理", "管理", Database)}
          {link("config", configLabel, "设置", Settings2)}
          {/* Runtime diagnostics: route/view unchanged. */}
          {link("runtime", runtimeLabel, "引擎", Cpu)}
        </nav>

        <svg className="rail-art" viewBox="0 0 240 158" fill="none" aria-hidden="true">
          <path d="M-10 122Q47 74 111 106T258 76V160H-10Z" fill="#8479fa" opacity=".08" />
          <g stroke="#a29aff" strokeWidth="1" opacity=".33">
            {Array.from({ length: 9 }, (_, i) => (
              <path key={i} d={`M-8 ${88+i*7} C65 ${155+i*5} 140 ${10+i*14} 249 ${85+i*8}`} />
            ))}
          </g>
          <path d="M-6 110C84 58 164 163 246 92" stroke="#bbb7ff" opacity=".5" />
          <circle cx="71" cy="95" r="3.6" fill="#ffb898" />
          <path fill="#d6d1ff" d="M167 21q0 11 10 11-10 0-10 11 0-11-10-11 10 0 10-11M44 47q0 6 6 6-6 0-6 6 0-6-6-6 6 0 6-6" />
          <circle cx="191" cy="50" r="1.5" fill="#a29aff" /><circle cx="102" cy="37" r="1.2" fill="#bfb8ff" />
        </svg>
        <div className="rail-tools">
          <div className="flex items-center">
            <button
              type="button"
              className="theme-toggle"
              onClick={() => toggleTheme()}
              aria-label={isDark ? "切换浅色模式" : "切换深色模式"}
            >
              {isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
              <span>{isDark ? "浅色模式" : "深色模式"}</span>
            </button>
            <a
              href="https://github.com/GuzhouYiyun/mem-plus"
              target="_blank"
              rel="noopener noreferrer"
              className="github-link"
              title="GitHub"
              aria-label="GitHub"
            >
              <GithubIcon className="size-4" />
            </a>
          </div>
        </div>
      </aside>
    </>
  );
}
