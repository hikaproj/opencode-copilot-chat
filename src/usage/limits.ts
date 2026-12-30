import type { OpenCodeUsageSnapshot } from "./domain";

export interface DailyTokenUsage {
  readonly date: string;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface DailyTokenLimitStatus {
  readonly state: "disabled" | "ok" | "warning" | "exceeded";
  readonly date: string;
  readonly used: number;
  readonly limit: number;
  readonly percent: number;
  readonly remaining: number;
}

/** Returns the local calendar date key in YYYY-MM-DD format. */
export function localDateKey(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function emptyDailyUsage(date = localDateKey()): DailyTokenUsage {
  return { date, requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

/** Validates persisted daily usage and resets automatically when the date changes. */
export function normalizeDailyUsage(raw: unknown, today = localDateKey()): DailyTokenUsage {
  if (!raw || typeof raw !== "object") return emptyDailyUsage(today);
  const value = raw as Partial<Record<keyof DailyTokenUsage, unknown>>;
  if (value.date !== today) return emptyDailyUsage(today);
  const requests = nonNegativeInt(value.requests);
  const inputTokens = nonNegativeInt(value.inputTokens);
  const outputTokens = nonNegativeInt(value.outputTokens);
  const totalTokens = Math.max(nonNegativeInt(value.totalTokens), inputTokens + outputTokens);
  return { date: today, requests, inputTokens, outputTokens, totalTokens };
}

/** Adds one completed request's usage snapshot to the daily counter. */
export function addDailyUsage(
  current: DailyTokenUsage,
  delta: OpenCodeUsageSnapshot,
  today = localDateKey(),
): DailyTokenUsage {
  const base = current.date === today ? current : emptyDailyUsage(today);
  if (delta.inputTokens === undefined && delta.outputTokens === undefined && delta.totalTokens === undefined) {
    return base;
  }
  const inputDelta = nonNegativeInt(delta.inputTokens);
  const outputDelta = nonNegativeInt(delta.outputTokens);
  const totalDelta = Math.max(nonNegativeInt(delta.totalTokens), inputDelta + outputDelta);
  return {
    date: today,
    requests: base.requests + 1,
    inputTokens: base.inputTokens + inputDelta,
    outputTokens: base.outputTokens + outputDelta,
    totalTokens: base.totalTokens + totalDelta,
  };
}

/** Evaluates today's usage against the configured daily token limit. */
export function evaluateDailyTokenLimit(
  usage: DailyTokenUsage,
  rawLimit: number,
  rawWarningPercent = 80,
  today = localDateKey(),
): DailyTokenLimitStatus {
  const limit = nonNegativeInt(rawLimit);
  const normalized = normalizeDailyUsage(usage, today);
  if (limit <= 0) {
    return { state: "disabled", date: today, used: normalized.totalTokens, limit: 0, percent: 0, remaining: Infinity };
  }
  const used = normalized.totalTokens;
  const percent = Math.round((used / limit) * 100);
  const remaining = Math.max(0, limit - used);
  const warningPercent = Math.min(100, Math.max(0, Number.isFinite(rawWarningPercent) ? rawWarningPercent : 80));
  if (used >= limit) {
    return { state: "exceeded", date: today, used, limit, percent, remaining: 0 };
  }
  if (warningPercent > 0 && percent >= warningPercent) {
    return { state: "warning", date: today, used, limit, percent, remaining };
  }
  return { state: "ok", date: today, used, limit, percent, remaining };
}

/** Returns the stricter of per-model context cap and global opencode.maxInputTokens. */
export function resolveEffectiveInputTokenCap(
  modelContextCap: number | undefined,
  globalMaxInputTokens: number,
): number | undefined {
  const globalCap = nonNegativeInt(globalMaxInputTokens);
  if (globalCap <= 0) return modelContextCap;
  if (modelContextCap === undefined) return globalCap;
  return Math.min(modelContextCap, globalCap);
}

export function formatDailyTokenLimitExceededError(status: DailyTokenLimitStatus): string {
  return `本日のトークン上限に達したためリクエストを停止しました（本日 ${status.used.toLocaleString("ja-JP")} / 上限 ${status.limit.toLocaleString("ja-JP")} トークン）。続けるには設定「opencode.dailyTokenLimit」を変更するか、「OpenCode: ローカル使用量をリセット」を実行してください。`;
}

/** Shared in-memory daily token counter used across Console and Go providers. */
export class DailyTokenUsageTracker {
  private current: DailyTokenUsage;
  private warnedDate: string | undefined;

  constructor(initial?: unknown, private readonly clock: () => Date = () => new Date()) {
    this.current = normalizeDailyUsage(initial, localDateKey(this.clock()));
  }

  get(): DailyTokenUsage {
    const today = localDateKey(this.clock());
    if (this.current.date !== today) {
      this.current = emptyDailyUsage(today);
      this.warnedDate = undefined;
    }
    return this.current;
  }

  record(delta: OpenCodeUsageSnapshot): DailyTokenUsage {
    const today = localDateKey(this.clock());
    this.current = addDailyUsage(this.current, delta, today);
    return this.current;
  }

  reset(): DailyTokenUsage {
    this.current = emptyDailyUsage(localDateKey(this.clock()));
    this.warnedDate = undefined;
    return this.current;
  }

  evaluate(limit: number, warningPercent = 80): DailyTokenLimitStatus {
    return evaluateDailyTokenLimit(this.get(), limit, warningPercent, localDateKey(this.clock()));
  }

  /** Returns true only once per local calendar day when a warning should be shown. */
  consumeWarning(status: DailyTokenLimitStatus): boolean {
    if (status.state !== "warning" || this.warnedDate === status.date) return false;
    this.warnedDate = status.date;
    return true;
  }
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
