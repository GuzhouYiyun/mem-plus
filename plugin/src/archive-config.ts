// TencentDB-Agent-Memory@1907450f, src/config.ts + memory-cleaner.ts.
// Adaptation: no aggressive 1/2-day bypass; invalid settings disable this lane.
export type ArchiveConfig = { retentionDays: number; runAt: string; error?: string };

export function archiveConfigError(options: unknown): string | undefined {
  const section = (options as { archive?: unknown } | null)?.archive;
  if (section === undefined) return;
  if (!section || typeof section !== "object" || Array.isArray(section)) return "archive must be an object";
  const { retentionDays, runAt } = section as Record<string, unknown>;
  if (retentionDays !== undefined && (typeof retentionDays !== "number" || !Number.isSafeInteger(retentionDays) ||
      (retentionDays !== 0 && (retentionDays < 3 || retentionDays > 36500)))) {
    return "archive.retentionDays must be 0 (disabled) or an integer from 3 to 36500";
  }
  if (runAt !== undefined && (typeof runAt !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(runAt))) {
    return "archive.runAt must be a local time in HH:mm format";
  }
  return undefined;
}

export function readArchiveConfig(options: unknown): ArchiveConfig {
  const error = archiveConfigError(options);
  if (error) return { retentionDays: 0, runAt: "03:00", error };
  const section = (options as { archive?: Partial<ArchiveConfig> } | null)?.archive;
  return { retentionDays: section?.retentionDays ?? 0, runAt: section?.runAt ?? "03:00" };
}

export function archiveLocalDay(nowMs: number): string {
  const date = new Date(nowMs);
  if (!Number.isFinite(date.getTime()) || date.getFullYear() < 2000 || date.getFullYear() > 9999) {
    throw new Error("UNTRUSTED_CLOCK");
  }
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function archiveCutoff(nowMs: number, days: number): number {
  archiveLocalDay(nowMs);
  if (!Number.isSafeInteger(days) || days < 3 || days > 36500) throw new Error("INVALID_RETENTION");
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  // Calendar arithmetic, deliberately not Tencent's (N - 1) * 86400000:
  // local days on either side of a DST transition need not last 24 hours.
  date.setDate(date.getDate() - days + 1);
  if (!Number.isFinite(date.getTime()) || date.getTime() >= nowMs) throw new Error("UNTRUSTED_CLOCK");
  return date.getTime();
}

export function nextArchiveRun(nowMs: number, runAt: string): number {
  archiveLocalDay(nowMs);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(runAt)) throw new Error("INVALID_RUN_TIME");
  const [hour, minute] = runAt.split(":").map(Number);
  let next = new Date(nowMs);
  next.setHours(hour!, minute!, 0, 0);
  if (next.getTime() <= nowMs) {
    // Rebuild from the clock, not today's possibly DST-normalized run time.
    next = new Date(nowMs);
    next.setDate(next.getDate() + 1);
    next.setHours(hour!, minute!, 0, 0);
  }
  return next.getTime();
}
