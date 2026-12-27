import { useSyncExternalStore } from "react";

export type Theme = "dark" | "light";

// Renamed from upstream's `opencode-mem-theme`: this is mem-plus's page. The old
// key is not migrated -- dark is the default and `index.html` ships `class="dark"`,
// so the worst a returning visitor gets is one visit in the wrong theme.
const STORAGE_KEY = "mem-plus-theme";
const system = typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function readOverride(): Theme | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : null;
  } catch {
    return null;
  }
}

// Existing explicit choices survive upgrades. New visitors follow the system.
let override = readOverride();

function readTheme(): Theme {
  return override ?? (system?.matches ? "dark" : "light");
}

let currentTheme: Theme = readTheme();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function applyTheme(theme: Theme) {
  currentTheme = theme;
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", theme === "dark");
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) meta.content = override ?? "light dark";
  }
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return currentTheme;
}

function getServerSnapshot(): Theme {
  return "dark";
}

export function getTheme(): Theme {
  return currentTheme;
}

export function setTheme(theme: Theme) {
  override = theme === (system?.matches ? "dark" : "light") ? null : theme;
  try {
    if (override) localStorage.setItem(STORAGE_KEY, override);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be disabled. Keep the choice for this tab.
  }
  applyTheme(theme);
}

export function toggleTheme(): Theme {
  const next: Theme = currentTheme === "dark" ? "light" : "dark";
  setTheme(next);
  return next;
}

export function initTheme(): void {
  applyTheme(readTheme());
  system?.addEventListener("change", () => { if (!override) applyTheme(readTheme()); });
  window.addEventListener("storage", event => {
    if (event.key === STORAGE_KEY || event.key === null) {
      override = readOverride();
      applyTheme(readTheme());
    }
  });
}

export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

// Apply on module load so first paint matches stored preference.
if (typeof document !== "undefined") {
  applyTheme(currentTheme);
}
