import { useEffect, useSyncExternalStore } from "react";
import {
  normalizePath,
  pathForView,
  resolveAppPath,
  ROUTES,
  type AppView,
  viewFromPath,
} from "./routes";

let currentPath = resolveAppPath(
  typeof window !== "undefined" ? window.location.pathname : ROUTES.library
);
const listeners = new Set<() => void>();
let allowNavigation: ((next: string) => boolean) | undefined;

/** One editor is mounted at a time. Switching between settings and its preview keeps the same draft. */
export function useDraftGuard(dirty: boolean, message: string) {
  useEffect(() => {
    if (!dirty) return;
    const guard = (next: string) => {
      const settings = (path: string) => path === ROUTES.config || path === ROUTES.configFile;
      return next === currentPath || (settings(currentPath) && settings(next)) || window.confirm(message);
    };
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    allowNavigation = guard;
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      if (allowNavigation === guard) allowNavigation = undefined;
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [dirty, message]);
}

function emit() {
  for (const listener of listeners) listener();
}

function setPath(next: string) {
  if (currentPath === next) return;
  currentPath = next;
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return currentPath;
}

function getServerSnapshot() {
  return ROUTES.library;
}

export function navigate(to: string, replace = false) {
  const next = resolveAppPath(to);
  if (allowNavigation && !allowNavigation(next)) return;
  if (normalizePath(window.location.pathname) === next) {
    setPath(next);
    return;
  }
  if (replace) window.history.replaceState({}, "", next);
  else window.history.pushState({}, "", next);
  setPath(next);
}

export function navigateView(view: AppView, replace = false) {
  navigate(pathForView(view), replace);
}

export function currentView(): AppView {
  return viewFromPath(window.location.pathname);
}

/** Sync store with history; `/` and unknown paths resolve to the memory library. */
export function initRouter(): () => void {
  const sync = () => {
    const current = normalizePath(window.location.pathname);
    const resolved = resolveAppPath(current);
    if (allowNavigation && !allowNavigation(resolved)) {
      window.history.pushState({}, "", currentPath);
      return;
    }
    if (current !== resolved) {
      window.history.replaceState({}, "", resolved);
    }
    setPath(resolved);
  };

  sync();
  window.addEventListener("popstate", sync);
  return () => window.removeEventListener("popstate", sync);
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function useAppView(): AppView {
  return viewFromPath(usePath());
}

export { ROUTES, pathForView, viewFromPath };
export type { AppView };
