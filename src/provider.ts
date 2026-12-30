import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { trimChatHistoryToFit, trimResponsesInputToFit } from "./kit/history-trim";
import { messageOf, withContextOverflowHint } from "./kit/errors";
import { isTransientNetworkError, retryDelayMs, waitForRetry } from "./kit/retry";
import { readTextStream, RequestDeadline } from "./kit/stream";
import { estimateChatTokens } from "./kit/token-count";
import { stringifyWellFormedJson } from "./kit/unicode";
import { DEFAULT_CONSOLE_PROFILE, normalizeConsoleProfile, OpenCodeAuth, type Credential } from "./auth/auth";
import { responseError, withBilingualErrorTranslation } from "./errors";
import { LastErrorStore } from "./error-translation";
import { AutoCooldownTracker, buildAutoModels, classifyFailoverError, isAutoModelId, isFreeModel, parseAutoTarget, rankAutoCandidates, type AutoCooldownEntry } from "./models/auto";
import { catalogScope, ModelCatalog, type OpenCodeModel } from "./models/catalog";
import { advertisedModelLimits, requestOutputLimit } from "./models/limits";
import { modelConfigurationSchema, requestModelConfiguration, resolveThinkingSelection, thinkingFamilyForModel, type ReasoningEffort } from "./models/options";
import { applyModelVisibilityAndFavorites, normalizeModelIdList } from "./models/preferences";
import { resolveContextCap, resolveContextSize } from "./kit/context-size";
import { convertChatMessages, convertResponsesMessages } from "./provider/messages";
import { buildRequestBody, mergeRequestBody } from "./provider/request";
import { analyzeHttp400ForRetry, isTransientServerError } from "./provider/retry";
import { StreamResponseReporter } from "./provider/response";
import { buildFunctionTools, buildResponsesTools, originalToolName } from "./tools/client-tools";
import { endpointUrl, buildRequestHeaders, type OpenCodeMode } from "./transport/protocol";
import { OpenCodeStreamParser, validateStreamCompletion } from "./transport/sse";
import { recordRequestUsage, type OpenCodeUsageSnapshot } from "./usage/domain";
import { DailyTokenUsageTracker, formatDailyTokenLimitExceededError, resolveEffectiveInputTokenCap, type DailyTokenLimitStatus, type DailyTokenUsage } from "./usage/limits";
import { modelPricingFields } from "./kit/pricing";
import { openCodeModelCost, type ModelCost } from "./models/pricing";
import { apiKeyCredentialId, activeConsoleProfileFromState, consoleProfileFromConfiguration, type CredentialOrigin } from "./provider-profile";
import { NativeKeyEntries } from "./provider-credentials";
import { journalKey, type EntryJournalRecord, updateJournalEntry } from "./provider-journal";

export interface OpenCodeModelInformation extends vscode.LanguageModelChatInformation {
  readonly rawModelId: string;
  readonly catalogId: string;
  readonly mode: OpenCodeMode;
  readonly credentialId: string;
  readonly credentialRef: string;
  readonly origin?: CredentialOrigin;
  readonly profile?: string;
}

export class OpenCodeProvider implements vscode.LanguageModelChatProvider<OpenCodeModelInformation> {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly usageEmitter = new vscode.EventEmitter<{ scope: string; usage: OpenCodeUsageSnapshot }>();
  private readonly activeConsoleProfileEmitter = new vscode.EventEmitter<string>();
  private readonly catalogs = new Map<string, ModelCatalog>();
  private readonly credentials = new Map<string, Credential>();
  private readonly keyEntries = new NativeKeyEntries();
  private readonly usageByScope = new Map<string, OpenCodeUsageSnapshot>();
  private readonly autoCooldowns = new AutoCooldownTracker();
  private activeCredentialId = `profile-${DEFAULT_CONSOLE_PROFILE}`;
  private lastUsedCredentialId = `profile-${DEFAULT_CONSOLE_PROFILE}`;
  private activeProfile: string;

  readonly onDidChangeLanguageModelChatInformation = this.changeEmitter.event;
  readonly onDidChangeUsage = this.usageEmitter.event;
  readonly onDidChangeActiveConsoleProfile = this.activeConsoleProfileEmitter.event;

  constructor(
    private readonly auth: OpenCodeAuth,
    private readonly output: vscode.OutputChannel,
    private readonly userAgent: string,
    private readonly mode: OpenCodeMode,
    private readonly catalogFactory: () => ModelCatalog = () => new ModelCatalog(),
    initialUsage: Readonly<Record<string, OpenCodeUsageSnapshot>> = {},
    initialActiveConsoleProfile: unknown = DEFAULT_CONSOLE_PROFILE,
    private readonly journal?: vscode.Memento,
    private readonly lastErrors?: LastErrorStore,
    private readonly dailyUsage: DailyTokenUsageTracker = new DailyTokenUsageTracker(),
  ) {
    for (const [scope, usage] of Object.entries(initialUsage)) {
      if (scope.startsWith(`${mode}:`)) this.usageByScope.set(scope, usage);
    }
    this.activeProfile = activeConsoleProfileFromState(initialActiveConsoleProfile);
  }

  fireDidChange(): void { this.changeEmitter.fire(); }
  getActiveScope(): string { return this.scopeFor(this.lastUsedCredentialId); }
  getActiveCredentialId(): string { return this.activeCredentialId; }
  getActiveProfile(): string { return this.activeProfile; }
  setActiveConsoleProfile(profile: string): void {
    this.activeProfile = normalizeConsoleProfile(profile);
    this.activeCredentialId = `profile-${this.activeProfile}`;
    this.activeConsoleProfileEmitter.fire(this.activeProfile);
  }
  getUsageSnapshot(): OpenCodeUsageSnapshot { return this.usageByScope.get(this.getActiveScope()) ?? {}; }
  getManagementUsageSnapshot(): OpenCodeUsageSnapshot { return this.usageByScope.get(this.scopeFor(this.activeCredentialId)) ?? {}; }
  getUsageSnapshots(): Readonly<Record<string, OpenCodeUsageSnapshot>> { return Object.fromEntries(this.usageByScope); }
  getDailyUsage(): DailyTokenUsage { return this.dailyUsage.get(); }
  getDailyLimitStatus(): DailyTokenLimitStatus {
    const config = vscode.workspace.getConfiguration("opencode");
    return this.dailyUsage.evaluate(config.get<number>("dailyTokenLimit", 0), config.get<number>("tokenLimitWarningPercent", 80));
  }
  clearUsage(): void { this.setUsageSnapshot(this.scopeFor(this.activeCredentialId), {}); }
  clearDailyUsage(): void {
    this.dailyUsage.reset();
    this.usageEmitter.fire({ scope: this.getActiveScope(), usage: this.getUsageSnapshot() });
  }

  invalidateConsoleProfile(profile: string): void {
    this.credentials.delete(`profile-${normalizeConsoleProfile(profile)}`);
  }

  /** Returns all currently cached models across credential catalogs without making network requests. */
  getCachedModels(): OpenCodeModel[] {
    const byId = new Map<string, OpenCodeModel>();
    for (const catalog of this.catalogs.values()) {
      for (const model of catalog.list(this.mode)) {
        if (!byId.has(model.id)) byId.set(model.id, model);
      }
    }
    return [...byId.values()];
  }

  /** Looks up the discovered/official pricing for a model ID across active catalogs. */
  findModelCost(modelId: string): ModelCost | undefined {
    for (const catalog of this.catalogs.values()) {
      const hit = catalog.list(this.mode).find((item) => item.rawModelId === modelId || item.id === modelId);
      if (hit) return openCodeModelCost(hit.rawModelId, hit.cost);
    }
    return openCodeModelCost(modelId);
  }

  /** Drops in-memory catalogs so the next refresh/lookup re-fetches live data. */
  clearCatalogCaches(): void {
    this.catalogs.clear();
    this.autoCooldowns.clearAll();
    this.changeEmitter.fire();
  }

  /** Clears temporary rate-limit/error cooldowns used by Auto model routing. */
  clearAutoCooldowns(): number {
    return this.autoCooldowns.clearAll();
  }

  /** Lists currently active Auto model cooldowns for diagnostics. */
  getAutoCooldowns(): AutoCooldownEntry[] {
    return this.autoCooldowns.listActive();
  }

  async refreshModels(): Promise<readonly OpenCodeModel[]> {
    const mode = this.mode;
    const credentialId = `profile-${this.activeProfile}`;
    this.activeCredentialId = credentialId;
    // Command-managed refresh always targets one signed-in account: the
    // active profile for both gateways. Native model
    // entries resolve their own credentials through VS Code configuration.
    const credential = await this.auth.getCredential(mode, false, this.activeProfile);
    if (!credential) {
      throw new Error(`先に OpenCode Console アカウント${mode === "go" ? "（Go ゲートウェイ用）" : `（プロファイル「${this.activeProfile}」）`}にサインインしてください`);
    }
    this.credentials.set(this.activeCredentialId, credential);
    const models = await this.catalogFor(this.activeCredentialId).refresh(mode, credential, this.freeOnly());
    this.changeEmitter.fire();
    return models;
  }

  async provideLanguageModelChatInformation(
    options: vscode.PrepareLanguageModelChatModelOptions,
    token: vscode.CancellationToken,
  ): Promise<OpenCodeModelInformation[]> {
    if (token.isCancellationRequested) return [];
    if (!options.configuration) return [];
    const mode = this.mode;
    let entry: Awaited<ReturnType<OpenCodeProvider["entryFromConfiguration"]>>;
    try {
      entry = await this.entryFromConfiguration(options.configuration);
    } catch (error) {
      const translated = withBilingualErrorTranslation(error);
      this.lastErrors?.record(this.mode, translated);
      const message = messageOf(translated);
      this.output.appendLine(`[models] ${message}`);
      if (!options.silent) void vscode.window.showErrorMessage(message);
      return [];
    }
    if (!entry) return [];
    const { credential, credentialId, credentialRef, profile, origin, label } = entry;
    if (origin === "key") this.keyEntries.register(credentialRef, credential);
    else this.credentials.set(credentialRef, credential);
    const catalog = this.catalogFor(credentialRef);
    const maxAge = Math.max(1, vscode.workspace.getConfiguration("opencode").get<number>("catalogCacheMinutes", 5)) * 60_000;
    if (!catalog.isFresh(mode, maxAge, catalogScope(mode, credential, this.freeOnly()))) {
      const controller = new AbortController();
      const listener = token.onCancellationRequested(() => controller.abort());
      try { await catalog.refreshSafely(mode, credential, this.freeOnly(), controller.signal); }
      catch (error) { this.output.appendLine(`[models] ${messageOf(error)}`); }
      finally { listener.dispose(); }
    }
    const config = vscode.workspace.getConfiguration("opencode");
    const favorites = normalizeModelIdList(config.get("favoriteModels", []));
    const hidden = normalizeModelIdList(config.get("hiddenModels", []));
    const visibleModels = applyModelVisibilityAndFavorites(catalog.list(mode), favorites, hidden);
    const autoEnabled = config.get<boolean>("autoModels", true);
    const models = autoEnabled
      ? [...buildAutoModels(visibleModels, mode), ...visibleModels]
      : visibleModels;
    await this.recordJournalEntry(credentialId, credential, { profile, label, modelCount: visibleModels.length });
    this.lastUsedCredentialId = credentialRef;
    return models.map((model) => this.toInformation(model, mode, credentialId, origin, profile, credentialRef));
  }

  async provideLanguageModelChatResponse(
    information: OpenCodeModelInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart2>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const mode = information.mode;
    // Key-backed entries keep their in-memory credential; session-backed
    // entries re-resolve from SecretStorage on every request so refreshes and
    // account changes apply live for both vendors.
    let credential = information.origin === "key"
      ? this.keyEntries.get(information.credentialRef)
      : await this.auth.getCredential(mode, false, information.profile ?? DEFAULT_CONSOLE_PROFILE);
    if (!credential) throw new Error("この OpenCode プロバイダーエントリの認証情報が利用できません。「言語モデルの管理」で更新してください。");
    if (information.origin !== "key") this.credentials.set(information.credentialRef, credential);
    this.assertWithinDailyTokenLimit();
    const catalog = this.catalogFor(information.credentialRef);
    const autoTarget = parseAutoTarget(information.catalogId);
    if (autoTarget) {
      await this.provideAutoResponse(information, autoTarget, catalog, credential, messages, options, progress, token);
      return;
    }
    const model = catalog.get(mode, information.catalogId) ?? catalog.list(mode).find((item) => item.rawModelId === information.rawModelId);
    if (!model) throw new Error(`OpenCode モデルは現在利用できません: ${information.rawModelId}`);
    const sawOutput = { value: false };
    await this.executeModelRequest(
      information,
      model,
      credential,
      messages,
      options,
      progress,
      token,
      sawOutput,
      true,
    );
  }

  private async provideAutoResponse(
    information: OpenCodeModelInformation,
    target: { readonly kind: "all" } | { readonly kind: "provider"; readonly providerId: string },
    catalog: ModelCatalog,
    initialCredential: Credential,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart2>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const mode = information.mode;
    const config = vscode.workspace.getConfiguration("opencode");
    const favorites = normalizeModelIdList(config.get("favoriteModels", []));
    const hidden = normalizeModelIdList(config.get("hiddenModels", []));
    const maxSwitches = Math.max(1, Math.min(15, config.get<number>("autoMaxFailovers", 6)));
    const cooldownMs = Math.max(10, Math.min(1800, config.get<number>("autoCooldownSeconds", 60))) * 1000;
    const notifySwitch = config.get<boolean>("autoNotifySwitch", true);

    const allReal = catalog.list(mode).filter((item) => !isAutoModelId(item.id));
    const scoped = target.kind === "provider"
      ? allReal.filter((item) => item.providerId === target.providerId)
      : allReal;
    const visible = applyModelVisibilityAndFavorites(scoped, favorites, hidden);
    const basePool = visible.length ? visible : scoped;
    if (!basePool.length) {
      throw new Error(target.kind === "provider"
        ? `Auto (${target.providerId}) に利用可能なモデルがありません`
        : "Auto (全モデル) に利用可能なモデルがありません");
    }

    const needsImages = messagesHaveImages(messages);
    const needsTools = (options.tools?.length ?? 0) > 0;
    const estimatedInputTokens = estimateInputTokens(messages, options.tools);
    const cooldownKeyFor = (candidate: OpenCodeModel): string => `${information.credentialRef}:${candidate.id}`;
    const ranked = rankAutoCandidates(
      basePool,
      { needsImages, needsTools, estimatedInputTokens, favoriteIds: favorites },
      this.autoCooldowns,
      cooldownKeyFor,
    );
    const tried: string[] = [];
    const skippedProviderFree = new Set<string>();
    let attemptsUsed = 0;
    let credential = initialCredential;
    let lastError: unknown;
    let lastReason = "";
    let lastModelName = "";

    for (const candidate of ranked) {
      if (attemptsUsed >= maxSwitches) break;
      if (token.isCancellationRequested) return;
      if (skippedProviderFree.has(candidate.providerId) && isFreeModel(candidate)) continue;
      const key = cooldownKeyFor(candidate);
      attemptsUsed += 1;
      tried.push(candidate.name);
      this.output.appendLine(`[auto] target=${information.catalogId} try=${attemptsUsed}/${maxSwitches} model=${candidate.id}`);
      if (notifySwitch && attemptsUsed > 1) {
        const notice = `OpenCode Auto: ${lastModelName} で「${lastReason}」が発生したため、${candidate.name} に切り替えました。`;
        const win = vscode.window as Partial<typeof vscode.window> | undefined;
        if (typeof win?.setStatusBarMessage === "function") {
          win.setStatusBarMessage(notice, 5000);
        }
        const ThinkingPart = vscode.LanguageModelThinkingPart as (new (value: string, id?: string, metadata?: Record<string, unknown>) => vscode.LanguageModelResponsePart2) | undefined;
        if (typeof ThinkingPart === "function") {
          const segmentId = `opencode-auto-switch-${information.credentialRef}-${attemptsUsed}`;
          progress.report(new ThinkingPart(`${notice}\n`, segmentId));
          progress.report(new ThinkingPart("", segmentId, { vscode_reasoning_done: true }));
        }
      } else if (notifySwitch) {
        const win = vscode.window as Partial<typeof vscode.window> | undefined;
        if (typeof win?.setStatusBarMessage === "function") {
          win.setStatusBarMessage(`OpenCode Auto: ${candidate.name} を使用中`, 5000);
        }
      }
      const sawOutput = { value: false };
      try {
        credential = await this.executeModelRequest(
          information,
          candidate,
          credential,
          messages,
          options,
          progress,
          token,
          sawOutput,
          false,
        );
        this.autoCooldowns.clear(key);
        return;
      } catch (error) {
        if (token.isCancellationRequested) return;
        if (sawOutput.value) {
          const translated = withBilingualErrorTranslation(withContextOverflowHint(error));
          this.lastErrors?.record(mode, translated, candidate.rawModelId);
          throw translated;
        }
        const decision = classifyFailoverError(error, cooldownMs);
        lastError = error;
        lastReason = decision.label;
        lastModelName = candidate.name;
        if (!decision.shouldFailover) {
          const translated = withBilingualErrorTranslation(withContextOverflowHint(error));
          this.lastErrors?.record(mode, translated, candidate.rawModelId);
          throw translated;
        }
        if (decision.scope === "providerFree") {
          skippedProviderFree.add(candidate.providerId);
          if (decision.cooldownMs > 0) {
            for (const sibling of basePool) {
              if (sibling.providerId === candidate.providerId && isFreeModel(sibling)) {
                this.autoCooldowns.markFailure(cooldownKeyFor(sibling), decision.cooldownMs, decision.label);
              }
            }
          }
        } else if (decision.cooldownMs > 0) {
          this.autoCooldowns.markFailure(key, decision.cooldownMs, decision.label);
        }
        this.output.appendLine(`[auto] failover from=${candidate.id} scope=${decision.scope ?? "model"} reason=${decision.label} cooldownMs=${decision.cooldownMs}`);
      }
    }

    const baseMessage = lastError instanceof Error ? lastError.message : String(lastError ?? "no available models");
    const summary = new Error(`Auto モードで利用可能な全候補モデル（${tried.join(" → ")}）が失敗しました（直近: ${lastReason || "不明"}）: ${baseMessage}`);
    const translated = withBilingualErrorTranslation(withContextOverflowHint(summary));
    this.lastErrors?.record(mode, translated, information.catalogId);
    throw translated;
  }

  private async executeModelRequest(
    information: OpenCodeModelInformation,
    model: OpenCodeModel,
    initialCredential: Credential,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart2>,
    token: vscode.CancellationToken,
    sawOutputRef: { value: boolean },
    wrapErrors: boolean,
  ): Promise<Credential> {
    const mode = information.mode;
    let credential = initialCredential;
    const config = vscode.workspace.getConfiguration("opencode");
    const contextCap = resolveEffectiveInputTokenCap(
      resolveContextCap(resolveContextSize(requestModelConfiguration(options)), advertisedModelLimits(model).maxInputTokens),
      config.get<number>("maxInputTokens", 0),
    );
    const converted = model.endpoint === "responses"
      ? []
      : capHistory(convertChatMessages(messages), contextCap, trimChatHistoryToFit);
    const responsesInput = model.endpoint === "responses"
      ? capHistory(convertResponsesMessages(messages), contextCap, trimResponsesInputToFit)
      : [];
    const tools = model.endpoint === "responses" ? [] : buildFunctionTools(options.tools);
    const responsesTools = model.endpoint === "responses" ? buildResponsesTools(options.tools) : [];
    const family = thinkingFamilyForModel(model);
    const familyEffort = family ? configuredValue<ReasoningEffort>(config, `thinking.${family}`) : undefined;
    const fallbackEffort = familyEffort ?? config.get<ReasoningEffort>("reasoningEffort", "high");
    const fallbackBudget = family === "qwen" ? config.get<string>("thinking.qwenBudget", "auto") : undefined;
    const thinking = resolveThinkingSelection(model, requestModelConfiguration(options), fallbackEffort, fallbackBudget);
    const maxOutput = requestOutputLimit(model, config.get<number>("maxOutputTokens", 0), estimateInputTokens(messages, options.tools));
    const body = buildRequestBody(model, converted, responsesInput, tools, responsesTools, thinking, maxOutput, options.toolMode === vscode.LanguageModelChatToolMode.Required ? "required" : "auto");
    const timeoutSeconds = Math.max(10, config.get<number>("requestTimeoutSeconds", 600));
    const idleSeconds = Math.max(10, config.get<number>("streamIdleTimeoutSeconds", 120));
    // One deadline spans auth refreshes and retries, so retries never extend the total budget.
    const deadline = new RequestDeadline({ totalMs: timeoutSeconds * 1000, idleMs: idleSeconds * 1000, cancellation: token });
    const sessionId = sessionIdFrom(messages, model.rawModelId);
    let requestBody = mergeRequestBody(model.body, body);
    let authRefreshed = false;
    let parameterRetries = 0;
    let transientRetries = 0;
    try {
      if (config.get<boolean>("debugLogging", false)) {
        this.output.appendLine(`[request] mode=${mode} model=${model.rawModelId} endpoint=${model.endpoint} maxOutput=${String(maxOutput)}${contextCap !== undefined ? ` contextCap=${contextCap}` : ""} tools=${String(options.tools?.length ?? 0)} initiator=${options.requestInitiator ?? "unknown"}`);
      }
      while (true) {
        const requestId = randomUUID();
        const headers = buildRequestHeaders(model.endpoint, credential.token, this.userAgent, requestId, sessionId, model.headers);
        if (credential.orgId) headers["x-org-id"] = credential.orgId;
        {
          let response: Response;
          try {
            response = await fetch(endpointUrl(model.baseUrl, model.endpoint, model.rawModelId), { method: "POST", headers, body: stringifyWellFormedJson(requestBody), signal: deadline.signal });
          } catch (error) {
            if (transientRetries < 2 && !deadline.signal.aborted && isTransientNetworkError(error)) {
              const delay = retryDelayMs(transientRetries++);
              this.output.appendLine(`[request] retrying transient network failure for ${model.rawModelId} in ${String(delay)}ms`);
              await waitForRetry(delay, deadline.signal);
              continue;
            }
            throw error;
          }
          if (response.status === 401 && information.origin !== "key" && !authRefreshed) {
            authRefreshed = true;
            const refreshed = await this.auth.getCredential(mode, true, information.profile ?? DEFAULT_CONSOLE_PROFILE);
            if (!refreshed) throw new Error("OpenCode の認証情報の有効期限が切れました。再度サインインしてください");
            credential = refreshed;
            this.credentials.set(information.credentialRef, credential);
            continue;
          }
          if (!response.ok) {
            const error = await responseError(`OpenCode のリクエストに失敗しました (${model.rawModelId})`, response);
            if (response.status === 400 && parameterRetries < 3) {
              const patch = analyzeHttp400ForRetry(error.message, requestBody);
              if (patch) {
                parameterRetries += 1;
                requestBody = patch.body;
                this.output.appendLine(`[request] retrying ${model.rawModelId}: ${patch.reason}`);
                continue;
              }
            }
            if (transientRetries < 2 && isTransientServerError(response.status, error.message)) {
              const delay = retryDelayMs(transientRetries++);
              this.output.appendLine(`[request] retrying transient ${response.status} for ${model.rawModelId} in ${String(delay)}ms`);
              await waitForRetry(delay, deadline.signal);
              continue;
            }
            throw error;
          }
          if (!response.body) throw new Error("OpenCode から空の応答ストリームが返されました");
          const parser = new OpenCodeStreamParser(model.endpoint);
          const reporter = new StreamResponseReporter(progress, model.rawModelId, vscode, requestId, (name) => originalToolName(name, options.tools));
          const report = (event: ReturnType<typeof parser.finish>[number]): void => {
            sawOutputRef.value ||= Boolean(event.text || event.reasoning || event.toolCalls?.length);
            const usage = reporter.report(event);
            if (usage) this.setUsage(usage, information.credentialRef);
          };
          try {
            const completed = await readTextStream(response.body, (text) => {
              for (const event of parser.push(text)) report(event);
            }, { deadline, isCancelled: () => token.isCancellationRequested });
            if (!completed) return credential;
            for (const event of parser.finish()) report(event);
            validateStreamCompletion(model.rawModelId, parser.finishReason);
          } finally {
            if (!token.isCancellationRequested) reporter.finish();
          }
          if (!sawOutputRef.value) throw new Error(`OpenCode から応答内容が返されませんでした (${model.rawModelId})`);
          if (!parser.completed) this.output.appendLine(`[response] model=${model.rawModelId} delivered content without a terminal stream event`);
          if (config.get<boolean>("debugLogging", false)) this.output.appendLine(`[response] mode=${mode} model=${model.rawModelId} completed=true`);
          return credential;
        }
      }
    } catch (error) {
      const timeout = deadline.timeoutError(`OpenCode のリクエスト (${model.rawModelId})`);
      if (timeout) {
        if (!wrapErrors) throw timeout;
        const translated = withBilingualErrorTranslation(timeout, 408);
        this.lastErrors?.record(mode, translated, model.rawModelId, 408);
        throw translated;
      }
      if (token.isCancellationRequested) return credential;
      if (!wrapErrors) throw error;
      const hinted = withContextOverflowHint(error);
      const translated = withBilingualErrorTranslation(hinted);
      this.lastErrors?.record(mode, translated, model.rawModelId);
      throw translated;
    } finally {
      deadline.dispose();
    }
  }

  async provideTokenCount(_model: OpenCodeModelInformation, value: string | vscode.LanguageModelChatRequestMessage, _token: vscode.CancellationToken): Promise<number> {
    return estimateChatTokens(value);
  }

  /** Records which model entries VS Code last asked about, for reconciliation diagnostics. */
  private async recordJournalEntry(
    credentialId: string,
    credential: Credential,
    entry: { profile?: string; label?: string; modelCount: number },
  ): Promise<void> {
    if (!this.journal) return;
    const record: EntryJournalRecord = {
      mode: this.mode,
      origin: credential.origin,
      modelCount: entry.modelCount,
      updatedAt: Date.now(),
      ...(entry.profile ? { profile: entry.profile } : {}),
      ...(entry.label ? { label: entry.label } : {}),
    };
    await updateJournalEntry(this.journal, journalKey(this.mode, credentialId), record);
  }

  private toInformation(
    model: OpenCodeModel,
    mode: OpenCodeMode,
    credentialId: string,
    origin: CredentialOrigin = "session",
    profile?: string,
    credentialRef = credentialId,
  ): OpenCodeModelInformation {
    const config = vscode.workspace.getConfiguration("opencode");
    const family = thinkingFamilyForModel(model);
    const defaultEffort = family ? configuredValue<ReasoningEffort>(config, `thinking.${family}`) : config.get<ReasoningEffort>("reasoningEffort", "high");
    const defaultBudget = family === "qwen" ? config.get<string>("thinking.qwenBudget", "auto") : undefined;
    const configurationSchema = modelConfigurationSchema(model, defaultEffort, defaultBudget);
    return {
      // Raw hosted ids: VS Code namespaces models per provider entry group.
      id: model.id,
      name: model.name,
      version: "4-accounts",
      family: model.family,
      ...advertisedModelLimits(model),
      capabilities: { imageInput: model.imageInput, toolCalling: model.toolCalling },
      ...(configurationSchema ? { configurationSchema } : {}),
      isUserSelectable: true,
      ...(modelPricingFields(openCodeModelCost(model.rawModelId, model.cost)) ?? {}),
      isBYOK: true,
      requiresAuthorization: { label: `OpenCode ${mode === "console" ? `Console (${profile ?? DEFAULT_CONSOLE_PROFILE})` : `Go${profile ? ` (${profile})` : ""}`}` },
      rawModelId: model.rawModelId,
      catalogId: model.id,
      mode,
      credentialId,
      credentialRef,
      origin,
      ...(profile ? { profile } : {}),
    };
  }

  private freeOnly(): boolean { return vscode.workspace.getConfiguration("opencode").get("freeOnly", true); }
  private catalogFor(credentialId: string): ModelCatalog {
    let catalog = this.catalogs.get(credentialId);
    if (!catalog) {
      catalog = this.catalogFactory();
      this.catalogs.set(credentialId, catalog);
    }
    return catalog;
  }

  private async entryFromConfiguration(configuration: Readonly<Record<string, unknown>>): Promise<{
    credential: Credential;
    credentialId: string;
    credentialRef: string;
    origin: CredentialOrigin;
    profile?: string;
    label?: string;
  } | undefined> {
    // Service-account API key entries take precedence over account
    // (device-code) profiles, mirroring the upstream key method's precedence.
    const apiKey = typeof configuration.apiKey === "string" ? configuration.apiKey.trim() : "";
    if (apiKey) {
      const label = typeof configuration.name === "string" && configuration.name.trim() ? configuration.name.trim() : undefined;
      return {
        credential: { mode: this.mode, token: apiKey, origin: "key" },
        credentialId: apiKeyCredentialId(apiKey),
        credentialRef: apiKeyCredentialId(apiKey),
        origin: "key",
        ...(label ? { label } : {}),
      };
    }
    // Device-session entries resolve their explicit account profile on every request.
    const profile = consoleProfileFromConfiguration(configuration);
    const credential = await this.auth.getCredential(this.mode, false, profile);
    return credential ? { credential, credentialId: `profile-${profile}`, credentialRef: `profile-${profile}`, origin: credential.origin, profile } : undefined;
  }
  private scopeFor(credentialId: string): string { return `${this.mode}:${credentialId}`; }

  private assertWithinDailyTokenLimit(): void {
    const status = this.getDailyLimitStatus();
    if (status.state !== "exceeded") return;
    const error = new Error(formatDailyTokenLimitExceededError(status));
    this.lastErrors?.record(this.mode, error);
    throw error;
  }

  private setUsage(usage: OpenCodeUsageSnapshot, credentialId: string): void {
    const scope = this.scopeFor(credentialId);
    this.dailyUsage.record(usage);
    this.setUsageSnapshot(scope, recordRequestUsage(this.usageByScope.get(scope) ?? {}, usage));
    const status = this.getDailyLimitStatus();
    const win = vscode.window as Partial<typeof vscode.window> | undefined;
    if (this.dailyUsage.consumeWarning(status) && typeof win?.showWarningMessage === "function") {
      void win.showWarningMessage(
        `OpenCode の本日のトークン使用量が上限の ${status.percent}% に達しました（${status.used.toLocaleString("ja-JP")} / ${status.limit.toLocaleString("ja-JP")} トークン）。`,
      );
    }
  }

  private setUsageSnapshot(scope: string, usage: OpenCodeUsageSnapshot): void {
    this.usageByScope.set(scope, usage);
    this.usageEmitter.fire({ scope, usage });
  }

  async testConnection(): Promise<{ model: string; text: string }> {
    const models = await this.refreshModels();
    const model = models[0];
    if (!model) throw new Error(`OpenCode ${this.mode} に利用可能なモデルが登録されていません`);
    const credential = this.credentials.get(this.activeCredentialId);
    const information = this.toInformation(
      model,
      this.mode,
      this.activeCredentialId,
      credential?.origin ?? "key",
      this.mode === "console" ? this.activeProfile : undefined,
    );
    let text = "";
    const cancellation = new vscode.CancellationTokenSource();
    try {
      await this.provideLanguageModelChatResponse(
        information,
        [vscode.LanguageModelChatMessage.User("Reply with OK.")],
        { toolMode: vscode.LanguageModelChatToolMode.Auto, requestInitiator: "opencodeCopilot.testConnection" },
        { report: (part) => { if (part instanceof vscode.LanguageModelTextPart) text += part.value; } },
        cancellation.token,
      );
    } finally {
      cancellation.dispose();
    }
    if (!text.trim()) throw new Error(`${model.name} からテキストが返されませんでした`);
    return { model: model.name, text: text.trim() };
  }
}

function configuredValue<T>(config: vscode.WorkspaceConfiguration, key: string): T | undefined {
  const inspected = config.inspect<T>(key);
  return inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
}

/** Applies an opted-in context cap by trimming converted request history. */
function capHistory<T>(
  items: readonly T[],
  cap: number | undefined,
  trim: (items: readonly T[], budgetTokens: number) => { readonly items: readonly T[] },
): T[] {
  return cap === undefined ? [...items] : [...trim(items, cap).items];
}

function estimateInputTokens(messages: readonly vscode.LanguageModelChatRequestMessage[], tools: readonly vscode.LanguageModelChatTool[] | undefined): number {
  let characters = 0;
  let images = 0;
  for (const message of messages) for (const part of message.content) {
    if (part instanceof vscode.LanguageModelTextPart) characters += part.value.length;
    else if (part instanceof vscode.LanguageModelDataPart && part.mimeType.startsWith("image/")) images += 1;
    else if (part instanceof vscode.LanguageModelToolCallPart) characters += JSON.stringify(part.input ?? {}).length + part.name.length;
    else if (part instanceof vscode.LanguageModelToolResultPart) characters += part.content.map((item) => item instanceof vscode.LanguageModelTextPart ? item.value.length : 0).reduce((sum, value) => sum + value, 0);
  }
  characters += (tools ?? []).reduce((sum, tool) => sum + tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema ?? {}).length, 0);
  return Math.ceil(characters / 4) + images * 1_024;
}


function messagesHaveImages(messages: readonly vscode.LanguageModelChatRequestMessage[]): boolean {
  for (const message of messages) {
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelDataPart && part.mimeType.startsWith("image/")) return true;
    }
  }
  return false;
}

function sessionIdFrom(messages: readonly vscode.LanguageModelChatRequestMessage[], model: string): string {
  const text = `${model}:${messages.slice(0, 2).map((message) => message.content.map((part) => part instanceof vscode.LanguageModelTextPart ? part.value : "").join(" ")).join("|")}`;
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  return `vscode-${(hash >>> 0).toString(16)}`;
}
