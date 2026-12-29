import { apiBaseForMode, consoleModelsUrl, modelsUrlForMode, resolveEndpointKind, type EndpointKind, type OpenCodeMode } from "../transport/protocol";
import type { Credential } from "../auth/auth";
import { ALIAS_MODELS, ModelsDevMetadata, type MetadataCache, type ModelSource, type ProviderSource } from "./metadata";
import type { ModelCost } from "./pricing";
export interface OpenCodeModel {
  id: string;
  rawModelId: string;
  providerId: string;
  name: string;
  family: string;
  contextLength: number;
  maxInputTokens?: number;
  maxOutputTokens: number;
  reasoning: boolean;
  reasoningOptions?: ReasoningOption[];
  imageInput: boolean;
  toolCalling: boolean;
  endpoint: EndpointKind;
  baseUrl: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  cost?: ModelCost;
}

export interface ReasoningOption {
  type?: string;
  values?: string[];
  min?: number;
  max?: number;
}

type Fetcher = typeof fetch;
type CatalogCache = MetadataCache;

interface CachedCatalog {
  updatedAt: number;
  models: OpenCodeModel[];
}

const CACHE_KEY_PREFIX = "opencode.modelCatalog.v1";
const CACHE_MAX_AGE_MS = 24 * 60 * 60_000;

export class ModelCatalog {
  private readonly current = new Map<OpenCodeMode, OpenCodeModel[]>();
  private readonly refreshedAt = new Map<OpenCodeMode, number>();
  private readonly scopes = new Map<OpenCodeMode, string>();

  private readonly metadata: ModelsDevMetadata;

  constructor(
    private readonly fetcher: Fetcher = fetch,
    private readonly cache: CatalogCache = memoryCache(),
    metadata?: ModelsDevMetadata,
  ) {
    this.metadata = metadata ?? new ModelsDevMetadata(cache, fetcher);
  }

  list(mode: OpenCodeMode): readonly OpenCodeModel[] {
    return this.current.get(mode) ?? fallbackModels(mode);
  }

  get(mode: OpenCodeMode, id: string): OpenCodeModel | undefined {
    return this.list(mode).find((model) => model.id === id);
  }

  isFresh(mode: OpenCodeMode, maxAgeMs: number, scope?: string): boolean {
    const at = this.refreshedAt.get(mode) ?? 0;
    return at > 0 && Date.now() - at < maxAgeMs && (!scope || this.scopes.get(mode) === scope);
  }

  async refresh(mode: OpenCodeMode, credential: Credential | undefined, freeOnly: boolean, signal?: AbortSignal): Promise<OpenCodeModel[]> {
    const orgScoped = mode === "console" && credential !== undefined && !credentialIsApiKey(credential);
    const models = mode === "console" && credential?.server && !credentialIsApiKey(credential)
      ? await this.loadConsole(credential, signal)
      : await this.loadPublic(mode, credential, freeOnly, signal);
    if (!models.length) throw new Error(`OpenCode ${mode} から利用可能なモデルが返されませんでした`);
    this.current.set(mode, models);
    this.refreshedAt.set(mode, Date.now());
    this.scopes.set(mode, catalogScope(mode, credential, freeOnly));
    if (!orgScoped) {
      try { await this.cache.update(cacheKey(mode, credential, freeOnly), { updatedAt: Date.now(), models }); }
      catch { /* Catalog availability must not depend on persistence. */ }
    }
    return [...models];
  }

  async refreshSafely(mode: OpenCodeMode, credential: Credential | undefined, freeOnly: boolean, signal?: AbortSignal): Promise<readonly OpenCodeModel[]> {
    try {
      return await this.refresh(mode, credential, freeOnly, signal);
    } catch {
      if (mode === "console" && credential && credentialIsApiKey(credential) === false) {
        // Never expose a public or stale model list for an organization-scoped
        // catalog. An empty picker is safer than showing models from another
        // organization when the selected organization's config is unavailable.
        this.current.delete(mode);
        this.refreshedAt.delete(mode);
        this.scopes.delete(mode);
        return [];
      }
      const cached = this.cache.get<CachedCatalog>(cacheKey(mode, credential, freeOnly));
      if (cached && Date.now() - cached.updatedAt < CACHE_MAX_AGE_MS && Array.isArray(cached.models) && cached.models.length) {
        this.current.set(mode, cached.models);
        this.refreshedAt.set(mode, cached.updatedAt);
        this.scopes.set(mode, catalogScope(mode, credential, freeOnly));
        return cached.models;
      }
      return this.list(mode);
    }
  }

  private async loadPublic(mode: OpenCodeMode, credential: Credential | undefined, freeOnly: boolean, signal?: AbortSignal): Promise<OpenCodeModel[]> {
    const providerId = mode === "go" ? "opencode-go" : "opencode";
    const snapshot = await this.metadata.getOrRefresh();
    const provider = snapshot.providers[providerId];
    const url = modelsUrlForMode(mode, credential?.server, Boolean(credential?.token));
    const headers: Record<string, string> = { Accept: "application/json" };
    if (credential?.token) headers.Authorization = `Bearer ${credential.token}`;
    if (credential?.orgId) headers["x-org-id"] = credential.orgId;
    const response = await this.fetcher(url, { headers, signal });
    if (!response.ok) throw new Error(`OpenCode ${mode} のモデル一覧の取得に失敗しました (${response.status})`);
    const payload = await response.json() as unknown;
    if (mode === "console" && credential?.token) {
      const consoleProviders = extractConsoleProviders(payload);
      if (consoleProviders) {
        return modelsFromConsoleProviders(consoleProviders, snapshot.providers, freeOnly);
      }
    }
    const liveModels = parseOpenAiModelList(mode, payload);
    const combined = Object.fromEntries(Object.entries(liveModels).map(([id, live]) => {
      const cached = provider?.models?.[id] ?? provider?.models?.[live.id ?? ""];
      return [id, mergeModelSources(cached, live, id)];
    }));
    for (const [alias, canonical] of Object.entries(ALIAS_MODELS[providerId])) {
      if (alias in combined && canonical in combined) delete combined[alias];
    }
    return modelsFromProvider(mode, providerId, provider ?? { id: providerId }, combined, freeOnly && mode === "console");
  }

  private async loadConsole(credential: Credential, signal?: AbortSignal): Promise<OpenCodeModel[]> {
    if (!credential.token || !credential.server) throw new Error("組織のモデルを読み込む前に OpenCode Console にサインインしてください");
    if (!credential.orgId) throw new Error("モデルを読み込む前に OpenCode Console の組織を選択してください");
    let metadataProviders: Readonly<Record<"opencode" | "opencode-go", ProviderSource | undefined>> | undefined;
    try {
      metadataProviders = (await this.metadata.getOrRefresh()).providers;
    } catch {
      // Organization model availability must not depend on models.dev reachability.
    }
    const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${credential.token}` };
    headers["x-org-id"] = credential.orgId;
    let response = await this.fetcher(consoleModelsUrl(credential.server), { headers, signal });
    if (response.status === 404) {
      // Legacy Console servers expose the same provider map at /api/config.
      response = await this.fetcher(`${credential.server.replace(/\/+$/, "")}/api/config`, { headers, signal });
    }
    if (response.status === 404) throw new Error("この OpenCode Console サーバーは組織設定を公開していません");
    if (!response.ok) throw new Error(`OpenCode Console のモデル設定の取得に失敗しました (${response.status})`);
    const payload = await response.json() as unknown;
    const providers = extractConsoleProviders(payload);
    if (!providers) return [];
    return modelsFromConsoleProviders(providers, metadataProviders, false);
  }
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseOpenAiModelList(mode: OpenCodeMode, payload: unknown): Record<string, ModelSource> {
  const data = isPlainObject(payload) && Array.isArray(payload.data) ? payload.data : [];
  const models = Object.fromEntries(data.flatMap((item): Array<[string, ModelSource]> => {
    if (typeof item === "string" && item) return [[item, { id: item }]];
    if (!isPlainObject(item)) return [];
    const source = item as ModelSource;
    return typeof source.id === "string" && source.id ? [[source.id, source]] : [];
  }));
  if (!Object.keys(models).length) throw new Error(`OpenCode ${mode} から利用可能なモデルが返されませんでした`);
  return models;
}

/**
 * Extracts a provider map from either the Console Model List API
 * (`{ opencode: { models }, "opencode-go": { models }, "console-*": { models } }`)
 * or the legacy `/api/config` envelope (`{ config: { provider: ... } }`).
 * Returns `undefined` for OpenAI-style `{ data: [...] }` responses.
 */
export function extractConsoleProviders(payload: unknown): Record<string, ProviderSource> | undefined {
  if (!isPlainObject(payload)) return undefined;
  let candidate: Record<string, unknown> | undefined;
  if (isPlainObject(payload.config) && isPlainObject(payload.config.provider)) {
    candidate = payload.config.provider;
  } else if (isPlainObject(payload.provider)) {
    candidate = payload.provider;
  } else if (Array.isArray(payload.data)) {
    return undefined;
  } else {
    candidate = payload;
  }
  const providers: Record<string, ProviderSource> = {};
  for (const [providerId, value] of Object.entries(candidate)) {
    if (UNSAFE_KEYS.has(providerId) || !isProviderSource(value)) continue;
    providers[providerId] = value;
  }
  return Object.keys(providers).length ? providers : undefined;
}

function modelsFromConsoleProviders(
  providers: Readonly<Record<string, ProviderSource>>,
  metadataProviders: Readonly<Record<"opencode" | "opencode-go", ProviderSource | undefined>> | undefined,
  freeOnly: boolean,
): OpenCodeModel[] {
  const entries: OpenCodeModel[] = [];
  for (const [providerId, provider] of Object.entries(providers)) {
    const providerMode: OpenCodeMode = providerId === "opencode-go" ? "go" : "console";
    const metaKey = providerId === "opencode" || providerId === "opencode-go" ? providerId : undefined;
    const metaProvider = metaKey ? metadataProviders?.[metaKey] : undefined;
    const rawSources = provider.models ?? {};
    const merged: Record<string, ModelSource> = {};
    for (const [id, live] of Object.entries(rawSources)) {
      if (UNSAFE_KEYS.has(id) || !live || typeof live !== "object" || Array.isArray(live)) continue;
      const liveId = typeof live.id === "string" ? live.id : "";
      const cached = metaProvider?.models?.[id] ?? metaProvider?.models?.[liveId];
      merged[id] = cached ? mergeModelSources(cached, live, id) : live;
    }
    if (metaKey) {
      for (const [alias, canonical] of Object.entries(ALIAS_MODELS[metaKey])) {
        if (alias in merged && canonical in merged) delete merged[alias];
      }
    }
    const effectiveProvider: ProviderSource = metaProvider
      ? { ...metaProvider, ...provider, options: { ...(metaProvider.options ?? {}), ...(provider.options ?? {}) } }
      : provider;
    // Apply free-only filtering only to OpenCode pay-as-you-go (`opencode`)
    // models; custom Console connections (`console-*`) and Go keep all models.
    entries.push(...modelsFromProvider(providerMode, providerId, effectiveProvider, merged, freeOnly && providerId === "opencode"));
  }
  return disambiguateModelIds(entries);
}

function disambiguateModelIds(entries: OpenCodeModel[]): OpenCodeModel[] {
  const counts = new Map<string, number>();
  for (const model of entries) counts.set(model.rawModelId, (counts.get(model.rawModelId) ?? 0) + 1);
  return entries.map((model) => counts.get(model.rawModelId)! > 1 ? { ...model, id: `${model.providerId}/${model.rawModelId}` } : model);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isProviderSource(value: unknown): value is ProviderSource {
  return isPlainObject(value) && isPlainObject(value.models);
}

/**
 * Device-flow Console credentials carry the Console server and organization
 * metadata; service-account API keys are bare tokens. Only session
 * credentials can load the organization-scoped config catalog.
 */
function credentialIsApiKey(credential: Credential | undefined): boolean {
  return !credential?.server;
}

export function modelsFromProvider(
  mode: OpenCodeMode,
  providerId: string,
  provider: ProviderSource,
  sources: Record<string, ModelSource>,
  freeOnly: boolean,
): OpenCodeModel[] {
  return Object.entries(sources).flatMap(([rawId, source]) => {
    if (source.status === "deprecated" || source.disabled === true) return [];
    if (isInternalTestModel(rawId)) return [];
    if (freeOnly && (source.cost?.input ?? 1) > 0) return [];
    const packageName = source.provider?.npm ?? provider.npm;
    const baseUrl = source.provider?.api ?? provider.api ?? apiBaseForMode(mode);
    const contextLength = positive(source.limit?.context, 32768);
    const maxOutputTokens = positive(source.limit?.output, Math.min(contextLength, 8192));
    const modelId = source.id ?? rawId;
    const cost = completeCost(source.cost);
    return [{
      id: rawId,
      rawModelId: modelId,
      providerId,
      name: source.name ?? rawId,
      family: source.family ?? familyOf(rawId),
      contextLength,
      maxOutputTokens,
      reasoning: source.reasoning === true,
      ...(Array.isArray(source.reasoning_options) ? { reasoningOptions: source.reasoning_options } : {}),
      ...(source.limit?.input ? { maxInputTokens: positive(source.limit.input, contextLength) } : {}),
      imageInput: Array.isArray(source.modalities?.input)
        ? source.modalities.input.includes("image")
        : source.attachment === true,
      toolCalling: source.tool_call === true,
      endpoint: resolveEndpointKind(modelId, mode, packageName),
      baseUrl,
      ...(cost ? { cost } : {}),
      ...(provider.options?.headers && isStringRecord(provider.options.headers) ? { headers: provider.options.headers } : {}),
      ...((provider.options || source.options) ? { body: withoutCredentials({ ...provider.options, ...source.options }) } : {}),
    }];
  });
}

function completeCost(cost: ModelSource["cost"]): ModelCost | undefined {
  if (cost?.input === undefined || cost.output === undefined) return undefined;
  return {
    input: cost.input,
    output: cost.output,
    ...(cost.cacheRead === undefined && cost.cache_read === undefined
      ? {}
      : { cacheRead: cost.cacheRead ?? cost.cache_read }),
  };
}

export function catalogScope(mode: OpenCodeMode, credential: Credential | undefined, freeOnly: boolean): string {
  if (mode === "console" && credential?.server) return `${mode}:${credential.server}:${credential.orgId ?? ""}`;
  return `${mode}:${freeOnly ? "free" : "all"}:${credential?.token ? tokenFingerprint(credential.token) : "anonymous"}`;
}

function cacheKey(mode: OpenCodeMode, credential: Credential | undefined, freeOnly: boolean): string {
  return `${CACHE_KEY_PREFIX}:${catalogScope(mode, credential, freeOnly)}`;
}

function tokenFingerprint(token: string): string {
  let hash = 2166136261;
  for (let index = 0; index < token.length; index += 1) hash = Math.imul(hash ^ token.charCodeAt(index), 16777619);
  return `authenticated-${(hash >>> 0).toString(16)}`;
}

function mergeModelSources(cached: ModelSource | undefined, live: ModelSource, id: string): ModelSource {
  return {
    ...(cached ?? {}),
    ...live,
    id: live.id ?? cached?.id ?? id,
    limit: { ...(cached?.limit ?? {}), ...(live.limit ?? {}) },
    modalities: { ...(cached?.modalities ?? {}), ...(live.modalities ?? {}) },
    provider: { ...(cached?.provider ?? {}), ...(live.provider ?? {}) },
    cost: { ...(cached?.cost ?? {}), ...(live.cost ?? {}) },
    options: { ...(cached?.options ?? {}), ...(live.options ?? {}) },
  };
}

function memoryCache(): CatalogCache {
  const values = new Map<string, unknown>();
  return {
    get<T>(key: string): T | undefined { return values.get(key) as T | undefined; },
    async update(key: string, value: unknown): Promise<void> { values.set(key, value); },
  };
}

export function fallbackModels(mode: OpenCodeMode): OpenCodeModel[] {
  if (mode === "console") return [];
  const ids = mode === "go"
    ? [["kimi-k3.1-pro", "Kimi K3.1 Pro", 1048576], ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash", 1000000], ["minimax-m3", "MiniMax-M3", 1000000], ["qwen3.7-plus", "Qwen3.7 Plus", 1000000], ["glm-5.3", "GLM-5.3", 1000000], ["kimi-k3", "Kimi K3", 1048576]]
    : [["deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash Free", 200000], ["nemotron-3.5-super-vl-free", "Nemotron 3.5 Super VL Free", 1000000], ["big-pickle", "Big Pickle", 200000], ["kimi-k2.5", "Kimi K2.5", 262144]];
  return ids.map(([id, name, context]) => ({
    id: String(id), rawModelId: String(id), providerId: mode === "go" ? "opencode-go" : "opencode", name: String(name), family: familyOf(String(id)), contextLength: Number(context), maxOutputTokens: Math.min(Number(context), 32768), reasoning: true, imageInput: false, toolCalling: true, endpoint: resolveEndpointKind(String(id), mode), baseUrl: apiBaseForMode(mode),
  }));
}

function withoutCredentials(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "apiKey" && key !== "headers"));
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((item) => typeof item === "string"));
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** Internal OpenCode smoke-test ids that leak into authenticated discovery. */
function isInternalTestModel(id: string): boolean {
  return /^test(?:[-_.]|$)/i.test(id.trim());
}

function familyOf(id: string): string {
  return id.split(/[/:.-]/)[0].toLowerCase() || "opencode";
}
