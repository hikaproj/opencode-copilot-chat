import type { OpenCodeMode } from "../transport/protocol";
import type { OpenCodeModel } from "./catalog";

export const AUTO_ALL_ID = "auto";
export const AUTO_PROVIDER_PREFIX = "auto:";

export type AutoTarget =
  | { readonly kind: "all" }
  | { readonly kind: "provider"; readonly providerId: string };

export interface AutoRequestRequirements {
  readonly needsImages?: boolean;
  readonly needsTools?: boolean;
  readonly estimatedInputTokens?: number;
  readonly favoriteIds?: readonly string[];
}

export interface AutoCooldownEntry {
  readonly key: string;
  readonly until: number;
  readonly reason: string;
}

export type FailoverScope = "model" | "providerFree" | "provider";

export interface FailoverDecision {
  readonly shouldFailover: boolean;
  readonly cooldownMs: number;
  readonly label: string;
  readonly scope?: FailoverScope;
}

const MIN_COOLDOWN_MS = 10_000;
const MAX_COOLDOWN_MS = 30 * 60_000;

export function isAutoModelId(id: string): boolean {
  return id === AUTO_ALL_ID || id.startsWith(AUTO_PROVIDER_PREFIX);
}

export function autoProviderId(providerId: string): string {
  return `${AUTO_PROVIDER_PREFIX}${providerId}`;
}

export function parseAutoTarget(id: string): AutoTarget | undefined {
  if (id === AUTO_ALL_ID) return { kind: "all" };
  if (id.startsWith(AUTO_PROVIDER_PREFIX)) {
    const providerId = id.slice(AUTO_PROVIDER_PREFIX.length).trim();
    return providerId ? { kind: "provider", providerId } : undefined;
  }
  return undefined;
}

/** Returns true when a model appears to be on a free tier (zero cost or labeled free). */
export function isFreeModel(model: OpenCodeModel): boolean {
  if (model.cost && model.cost.input === 0 && model.cost.output === 0) return true;
  return /(?:^|[-/\s])free\b/i.test(model.rawModelId) || /\bfree\b/i.test(model.name);
}

/**
 * Generates virtual Auto entries:
 * - `Auto (全モデル)` spanning all available models
 * - One `Auto (<プロバイダ名>)` per provider
 */
export function buildAutoModels(models: readonly OpenCodeModel[], mode: OpenCodeMode): OpenCodeModel[] {
  const realModels = models.filter((model) => !isAutoModelId(model.id));
  if (!realModels.length) return [];

  const allEntry = createVirtualAutoModel(
    AUTO_ALL_ID,
    "Auto (全モデル)",
    "auto",
    "Auto",
    realModels,
    mode,
  );

  const byProvider = new Map<string, OpenCodeModel[]>();
  for (const model of realModels) {
    const list = byProvider.get(model.providerId) ?? [];
    list.push(model);
    byProvider.set(model.providerId, list);
  }

  const providerEntries = [...byProvider.entries()]
    .map(([providerId, items]) => {
      const label = items[0].providerName?.trim() || providerId;
      return {
        label,
        model: createVirtualAutoModel(
          autoProviderId(providerId),
          `Auto (${label})`,
          providerId,
          label,
          items,
          mode,
        ),
      };
    })
    .sort((left, right) => left.label.localeCompare(right.label, "ja"));

  return [allEntry, ...providerEntries.map((entry) => entry.model)];
}

function createVirtualAutoModel(
  id: string,
  name: string,
  providerId: string,
  providerName: string,
  candidates: readonly OpenCodeModel[],
  mode: OpenCodeMode,
): OpenCodeModel {
  const lead = candidates[0];
  const contextLength = Math.max(...candidates.map((item) => item.contextLength));
  const maxOutputTokens = Math.max(...candidates.map((item) => item.maxOutputTokens));
  const maxInputValues = candidates
    .map((item) => item.maxInputTokens)
    .filter((value): value is number => typeof value === "number" && value > 0);
  const maxInputTokens = maxInputValues.length ? Math.max(...maxInputValues) : undefined;
  return {
    id,
    rawModelId: id,
    providerId,
    providerName,
    name,
    family: "auto",
    contextLength,
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    maxOutputTokens,
    reasoning: candidates.some((item) => item.reasoning),
    imageInput: candidates.some((item) => item.imageInput),
    toolCalling: candidates.some((item) => item.toolCalling),
    endpoint: lead?.endpoint ?? (mode === "go" ? "chat-completions" : "chat-completions"),
    baseUrl: lead?.baseUrl ?? "",
  };
}

/** Tracks per-credential, per-model cooldowns after rate limits or transient failures. */
export class AutoCooldownTracker {
  private readonly entries = new Map<string, { until: number; reason: string }>();

  markFailure(key: string, cooldownMs: number, reason: string, now = Date.now()): void {
    if (cooldownMs <= 0) return;
    const clamped = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.floor(cooldownMs)));
    this.entries.set(key, { until: now + clamped, reason });
  }

  get(key: string, now = Date.now()): AutoCooldownEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.until <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return { key, ...entry };
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  clearAll(): number {
    const count = this.entries.size;
    this.entries.clear();
    return count;
  }

  listActive(now = Date.now()): AutoCooldownEntry[] {
    const active: AutoCooldownEntry[] = [];
    for (const [key, entry] of this.entries.entries()) {
      if (entry.until <= now) {
        this.entries.delete(key);
        continue;
      }
      active.push({ key, ...entry });
    }
    return active.sort((left, right) => left.until - right.until);
  }
}

/**
 * Ranks candidate models for Auto selection:
 * - Excludes virtual Auto entries
 * - Skips models in cooldown (unless every candidate is in cooldown, in which
 *   case soonest-expiring candidates are tried as a best effort)
 * - Prefers models matching image/tool/context requirements
 * - Respects user `favoriteModels` order, then capability & catalog order
 */
export function rankAutoCandidates(
  candidates: readonly OpenCodeModel[],
  requirements: AutoRequestRequirements,
  cooldowns: AutoCooldownTracker,
  cooldownKeyFor: (model: OpenCodeModel) => string,
  now = Date.now(),
): OpenCodeModel[] {
  const real = candidates.filter((model) => !isAutoModelId(model.id));
  if (!real.length) return [];

  const favoriteIndex = new Map<string, number>();
  (requirements.favoriteIds ?? []).forEach((id, index) => {
    const key = id.trim().toLowerCase();
    if (key && !favoriteIndex.has(key)) favoriteIndex.set(key, index);
  });

  const indexed = real.map((model, order) => {
    const cooldown = cooldowns.get(cooldownKeyFor(model), now);
    const fav = favoriteIndex.get(model.id.toLowerCase()) ?? favoriteIndex.get(model.rawModelId.toLowerCase());
    const effectiveInputLimit = model.maxInputTokens ?? model.contextLength;
    const fitsContext = !requirements.estimatedInputTokens || effectiveInputLimit >= requirements.estimatedInputTokens;
    const matchesImages = !requirements.needsImages || model.imageInput;
    const matchesTools = !requirements.needsTools || model.toolCalling;
    return { model, order, cooldown, fav, fitsContext, matchesImages, matchesTools };
  });

  const available = indexed.filter((item) => !item.cooldown);
  const pool = available.length ? available : indexed;

  const sorted = pool
    .sort((left, right) => {
      if (!available.length) {
        const leftUntil = left.cooldown?.until ?? 0;
        const rightUntil = right.cooldown?.until ?? 0;
        if (leftUntil !== rightUntil) return leftUntil - rightUntil;
      }
      if (left.matchesImages !== right.matchesImages) return left.matchesImages ? -1 : 1;
      if (left.matchesTools !== right.matchesTools) return left.matchesTools ? -1 : 1;
      if (left.fitsContext !== right.fitsContext) return left.fitsContext ? -1 : 1;
      const leftFav = left.fav ?? Number.MAX_SAFE_INTEGER;
      const rightFav = right.fav ?? Number.MAX_SAFE_INTEGER;
      if (leftFav !== rightFav) return leftFav - rightFav;
      if (left.model.toolCalling !== right.model.toolCalling) return left.model.toolCalling ? -1 : 1;
      if (left.model.reasoning !== right.model.reasoning) return left.model.reasoning ? -1 : 1;
      return left.order - right.order;
    });

  if (!available.length) return sorted.map((item) => item.model);
  return interleaveNonFavoritesByProvider(sorted).map((item) => item.model);
}

/**
 * Round-robins non-favorite candidates across providers within each capability
 * tier so Auto tries multiple providers instead of exhausting a single one.
 */
function interleaveNonFavoritesByProvider<T extends {
  readonly model: OpenCodeModel;
  readonly fav: number | undefined;
  readonly matchesImages: boolean;
  readonly matchesTools: boolean;
  readonly fitsContext: boolean;
}>(items: readonly T[]): T[] {
  const result: T[] = [];
  let index = 0;
  while (index < items.length) {
    const first = items[index];
    if (first.fav !== undefined) {
      result.push(first);
      index += 1;
      continue;
    }
    const tierKey = `${first.matchesImages}:${first.matchesTools}:${first.fitsContext}`;
    const byProvider = new Map<string, T[]>();
    const providerOrder: string[] = [];
    while (index < items.length) {
      const current = items[index];
      const currentKey = `${current.matchesImages}:${current.matchesTools}:${current.fitsContext}`;
      if (current.fav !== undefined || currentKey !== tierKey) break;
      const list = byProvider.get(current.model.providerId);
      if (list) list.push(current);
      else {
        byProvider.set(current.model.providerId, [current]);
        providerOrder.push(current.model.providerId);
      }
      index += 1;
    }
    if (providerOrder.length <= 1) {
      for (const providerId of providerOrder) result.push(...(byProvider.get(providerId) ?? []));
      continue;
    }
    let round = 0;
    let emitted = true;
    while (emitted) {
      emitted = false;
      for (const providerId of providerOrder) {
        const list = byProvider.get(providerId);
        if (list && round < list.length) {
          result.push(list[round]);
          emitted = true;
        }
      }
      round += 1;
    }
  }
  return result;
}

/** Parses an HTTP Retry-After header (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(headerValue: string | null | undefined, now = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.ceil(seconds * 1000)));
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  const delta = parsed - now;
  if (delta <= 0) return undefined;
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, delta));
}

/**
 * Determines whether a failed request should automatically switch to another
 * model in Auto mode, and how long to cool down the failing model.
 */
export function classifyFailoverError(
  error: unknown,
  defaultCooldownMs = 60_000,
): FailoverDecision {
  const message = error instanceof Error ? error.message : String(error);
  const status = readErrorStatus(error) ?? extractStatusFromMessage(message);
  const retryAfterMs = readRetryAfterMs(error);

  if (status === 401) {
    return { shouldFailover: false, cooldownMs: 0, label: "認証エラー (401)" };
  }

  if (/free\s+usage\s+limit|free models work in opencode|subscribe to opencode go/i.test(message)) {
    return {
      shouldFailover: true,
      cooldownMs: retryAfterMs ?? Math.max(10 * 60_000, defaultCooldownMs),
      label: "無料利用枠の上限 (429)",
      scope: "model",
    };
  }

  if (status === 429 || /rate[_\s-]?limit|too many requests|quota|resource[_\s-]?exhausted|usage limit|throttl/i.test(message)) {
    return {
      shouldFailover: true,
      cooldownMs: retryAfterMs ?? Math.max(MIN_COOLDOWN_MS, defaultCooldownMs),
      label: status === 429 ? "レート制限 (429)" : "レート制限 / クォータ超過",
    };
  }

  if (status === 402 || /insufficient[_\s-]?(?:balance|credit|funds|quota)|billing|payment required|exceeded your current quota/i.test(message)) {
    return {
      shouldFailover: true,
      cooldownMs: retryAfterMs ?? Math.max(5 * 60_000, defaultCooldownMs),
      label: "残高 / クレジット不足",
    };
  }

  if (/(?:maximum context length|context[_\s-]?length[_\s-]?exceeded|too many tokens|prompt is too long|input exceeds)/i.test(message)) {
    return {
      shouldFailover: true,
      cooldownMs: 0,
      label: "コンテキスト長超過",
    };
  }

  if (status === 403 && /model|access|permission|tier|plan|region|not allowed|not available|disabled|entitle/i.test(message)) {
    return {
      shouldFailover: true,
      cooldownMs: Math.max(5 * 60_000, defaultCooldownMs),
      label: "モデル利用権限なし (403)",
    };
  }

  if (
    status === 404
    || /model[_\s-]?not[_\s-]?found|model(?:\s+(?:is|are|was))?(?:\s+(?:currently|temporarily|no longer))?\s+(?:unavailable|not\s+available|disabled|deprecated|retired|offline|busy|overloaded)|upstream request failed:\s*model\b|does not exist|no such model|unknown model|not supported|unsupported protocol|deprecated|disabled/i.test(message)
  ) {
    return {
      shouldFailover: true,
      cooldownMs: Math.max(5 * 60_000, defaultCooldownMs),
      label: status === 400 ? "モデル利用不可 (400)" : "モデル未対応 / 利用不可",
    };
  }

  if (
    status === 408
    || status === 500
    || status === 502
    || status === 503
    || status === 504
    || status === 529
    || /overload|capacity|temporarily unavailable|service unavailable|bad gateway|gateway timeout|router[._-]?unavailable|timeout|timed out|応答内容が返されませんでした|空の応答ストリーム|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed/i.test(message)
  ) {
    return {
      shouldFailover: true,
      cooldownMs: retryAfterMs ?? Math.min(defaultCooldownMs, 30_000),
      label: status ? `一時エラー / 混雑 (${status})` : "一時障害 / タイムアウト",
    };
  }

  return { shouldFailover: false, cooldownMs: 0, label: status ? `HTTP ${status}` : "エラー" };
}

function readErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as { status?: unknown }).status;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function extractStatusFromMessage(message: string): number | undefined {
  const match = /\(([45]\d{2})\)/.exec(message);
  return match ? Number(match[1]) : undefined;
}
