import * as vscode from "vscode";
import { DEFAULT_INLINE_GATEWAY, DEFAULT_INLINE_MODEL, INLINE_SUGGESTIONS_GATEWAY_SETTING, INLINE_SUGGESTIONS_MODEL_SETTING, parseInlineGateway, type InlineGateway } from "../autocomplete/config";
import { inlineModelChoicesForGateway } from "../autocomplete/models";
import { DEFAULT_CONSOLE_PROFILE, normalizeConsoleProfile, OpenCodeAuth, type ConsoleOrg } from "../auth/auth";
import { formatBilingualError, type LastErrorStore } from "../error-translation";
import { messageOf } from "../kit/errors";
import { OpenCodeProvider } from "../provider";
import { OPENCODE_PROVIDER_DEFINITIONS } from "../provider/definitions";
import { readJournal, reconcile, type StoredAccount } from "../provider-journal";
import type { OpenCodeMode } from "../transport/protocol";
import { formatUsageRows, type UsageDisplayRow } from "../usage/presentation";
import { clearCache, explainLastError, exportUsageReport, openSettings, resetAutoCooldowns, resetUsage, runHealthCheck } from "./diagnostics-tools";
import { showHelp } from "./help";
import { browseModels, estimateCost, manageModelVisibility, setThinkingPreset } from "./model-tools";

export type OpenCodeProviders = Readonly<Record<OpenCodeMode, OpenCodeProvider>>;

const OPEN_MODEL_PICKER_COMMAND = "workbench.action.chat.openModelPicker";

export function registerCommands(
  auth: OpenCodeAuth,
  providers: OpenCodeProviders,
  output: vscode.OutputChannel,
  usageProvider: () => OpenCodeProvider = () => providers[currentMode()],
  journal?: vscode.Memento,
  extensionVersion?: string,
  lastErrors?: LastErrorStore,
): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand("opencodeCopilot.manage", () => manage(auth, providers, output, undefined, journal, extensionVersion, lastErrors)),
    vscode.commands.registerCommand("opencodeCopilot.manageConsole", () => manage(auth, providers, output, "console", journal, extensionVersion, lastErrors)),
    vscode.commands.registerCommand("opencodeCopilot.manageGo", () => manage(auth, providers, output, "go", journal, extensionVersion, lastErrors)),
    vscode.commands.registerCommand("opencodeCopilot.addConsoleAccount", () => addConsoleAccount(auth, providers.console, output, lastErrors)),
    vscode.commands.registerCommand("opencodeCopilot.selectConsoleProfile", () => selectConsoleProfile(auth, providers.console)),
    vscode.commands.registerCommand("opencodeCopilot.setInlineSuggestionsModel", () => setInlineSuggestionsModel()),
    vscode.commands.registerCommand("opencodeCopilot.refreshModels", () => refreshModels(providers[currentMode()], lastErrors)),
    vscode.commands.registerCommand("opencodeCopilot.testConnection", () => testConnection(providers[currentMode()], currentMode(), output, lastErrors)),
    vscode.commands.registerCommand("opencodeCopilot.showUsage", () => showUsage(usageProvider())),
    vscode.commands.registerCommand("opencodeCopilot.diagnostics", () => diagnostics(auth, providers, journal)),
    vscode.commands.registerCommand("opencodeCopilot.showHelp", () => showHelp(extensionVersion)),
    vscode.commands.registerCommand("opencodeCopilot.browseModels", () => browseModels(providers)),
    vscode.commands.registerCommand("opencodeCopilot.manageModelVisibility", () => manageModelVisibility(providers)),
    vscode.commands.registerCommand("opencodeCopilot.estimateCost", () => estimateCost(providers)),
    vscode.commands.registerCommand("opencodeCopilot.setThinkingPreset", () => setThinkingPreset()),
    vscode.commands.registerCommand("opencodeCopilot.runHealthCheck", () => runHealthCheck(auth, providers, journal)),
    vscode.commands.registerCommand("opencodeCopilot.exportUsageReport", () => exportUsageReport(providers)),
    vscode.commands.registerCommand("opencodeCopilot.resetUsage", () => resetUsage(providers)),
    vscode.commands.registerCommand("opencodeCopilot.clearCache", () => journal ? clearCache(providers, journal) : Promise.resolve()),
    vscode.commands.registerCommand("opencodeCopilot.resetAutoCooldowns", () => resetAutoCooldowns(providers)),
    vscode.commands.registerCommand("opencodeCopilot.explainLastError", () => lastErrors ? explainLastError(lastErrors) : Promise.resolve()),
    vscode.commands.registerCommand("opencodeCopilot.openSettings", () => openSettings()),
  ];
}

async function manage(
  auth: OpenCodeAuth,
  providers: OpenCodeProviders,
  output: vscode.OutputChannel,
  requestedMode?: OpenCodeMode,
  journal?: vscode.Memento,
  extensionVersion?: string,
  lastErrors?: LastErrorStore,
): Promise<void> {
  const mode = requestedMode ?? currentMode();
  const provider = providers[mode];
  const profile = mode === "console" ? provider.getActiveProfile() : DEFAULT_CONSOLE_PROFILE;
  const signedIn = await auth.hasCredential(profile);
  const choices: Array<vscode.QuickPickItem & { action?: string }> = signedIn
    ? [
        { label: "よく使う操作", kind: vscode.QuickPickItemKind.Separator },
        { label: "$(search) モデルカタログを検索・比較", action: "browseModels" },
        { label: "$(star-full) モデルのお気に入り・非表示を管理", action: "visibility" },
        { label: "$(sparkle) 思考（Thinking）プリセットを切り替え", action: "thinkingPreset" },
        { label: "$(calculator) トークン料金を試算", action: "estimateCost" },
        { label: `$(pulse) ${label(mode)} の使用量を表示`, action: "usage" },
        { label: `$(check) ${label(mode)} の接続テストを実行`, action: "test" },
        { label: `$(refresh) ${label(mode)} のモデル一覧を更新`, action: "refresh" },
        { label: "$(zap) インライン補完モデルを設定", action: "inlineModel" },
        { label: "アカウントと接続", kind: vscode.QuickPickItemKind.Separator },
        ...(mode === "console" ? [{ label: "$(organization) Console の組織を切り替え", action: "org" }] : []),
        ...(mode === "console" ? [{ label: "$(account) 使用量・管理対象の Console プロファイルを選択", action: "profile" }, { label: "$(add) Console アカウントを追加", action: "addConsole" }] : []),
        { label: "$(device-mobile) 別の OpenCode Console アカウントでサインイン（デバイスコード）", action: "console-device" },
        { label: "$(eye) エントリーとアカウントの整合性を確認", action: "sync" },
        { label: "$(sign-out) サインアウト", action: "signout" },
        { label: "診断・保守", kind: vscode.QuickPickItemKind.Separator },
        { label: "$(heart) ヘルスチェックを実行", action: "health" },
        { label: "$(graph) 使用量レポートを表示", action: "report" },
        { label: "$(warning) 直近エラーの詳細・翻訳を表示", action: "lastError" },
        { label: "$(debug-restart) Auto の一時除外（クールダウン）を解除", action: "resetAutoCooldowns" },
        { label: "$(trash) モデルキャッシュを削除して更新", action: "clearCache" },
        { label: "$(gear) OpenCode の設定を開く", action: "settings" },
        { label: "$(output) OpenCode のログを表示", action: "logs" },
        { label: "$(question) ヘルプを表示", action: "help" },
      ]
    : [
        { label: "$(device-mobile) OpenCode Console アカウントでサインイン（デバイスコード）", action: "console-device" },
        { label: "$(add) 名前付き Console アカウントを追加", action: "addConsole" },
        { label: "$(account) 使用量・管理対象の Console プロファイルを選択", action: "profile" },
        { label: "ツール・診断", kind: vscode.QuickPickItemKind.Separator },
        { label: "$(search) モデルカタログを検索・比較", action: "browseModels" },
        { label: "$(sparkle) 思考（Thinking）プリセットを切り替え", action: "thinkingPreset" },
        { label: "$(heart) ヘルスチェックを実行", action: "health" },
        { label: "$(warning) 直近エラーの詳細・翻訳を表示", action: "lastError" },
        ...(journal ? [{ label: "$(eye) エントリーとアカウントの整合性を確認", action: "sync" }] : []),
        { label: "$(gear) OpenCode の設定を開く", action: "settings" },
        { label: "$(output) OpenCode のログを表示", action: "logs" },
        { label: "$(question) ヘルプを表示", action: "help" },
      ];
  const picked = await vscode.window.showQuickPick(choices, {
    title: `OpenCode — ${signedIn ? `${label(mode)} 接続済み` : "未接続"}${mode === "console" ? ` [${profile}]` : ""}`,
  });
  if (!picked?.action) return;
  if (picked.action === "logs") output.show(true);
  else if (picked.action === "help") await showHelp(extensionVersion);
  else if (picked.action === "browseModels") await browseModels(providers);
  else if (picked.action === "visibility") await manageModelVisibility(providers);
  else if (picked.action === "thinkingPreset") await setThinkingPreset();
  else if (picked.action === "estimateCost") await estimateCost(providers);
  else if (picked.action === "health") await runHealthCheck(auth, providers, journal);
  else if (picked.action === "report") await exportUsageReport(providers);
  else if (picked.action === "lastError" && lastErrors) await explainLastError(lastErrors);
  else if (picked.action === "resetAutoCooldowns") await resetAutoCooldowns(providers);
  else if (picked.action === "clearCache" && journal) await clearCache(providers, journal);
  else if (picked.action === "settings") await openSettings();
  else if (picked.action === "usage") await showUsage(provider, true);
  else if (picked.action === "test") await testConnection(provider, mode, output, lastErrors);
  else if (picked.action === "refresh") await refreshModels(provider, lastErrors);
  else if (picked.action === "inlineModel") await setInlineSuggestionsModel();
  else if (picked.action === "org") await switchOrganization(auth, provider, output, profile, lastErrors);
  else if (picked.action === "profile") await selectConsoleProfile(auth, providers.console);
  else if (picked.action === "addConsole") await addConsoleAccount(auth, providers.console, output, lastErrors);
  else if (picked.action === "signout") await signOut(auth, provider, mode, profile, journal);
  else if (picked.action === "sync" && journal) await showReconciliation(auth, journal);
  else if (picked.action === "console-device") await signInWithConsole(auth, providers.console, output, profile, lastErrors);
  else if (picked.action === "go-device") await signInWithConsoleForMode(auth, providers.go, output, "go", lastErrors);
}

async function signInWithConsole(
  auth: OpenCodeAuth,
  provider: OpenCodeProvider,
  output: vscode.OutputChannel,
  profile = DEFAULT_CONSOLE_PROFILE,
  lastErrors?: LastErrorStore,
): Promise<void> {
  try {
    await runDeviceSignIn(auth, output, profile);
    await chooseOrganizationForSession(auth, profile);
    await setMode("console");
    provider.setActiveConsoleProfile(profile);
    const models = await provider.refreshModels();
    const selected = await auth.getConsoleSession(profile);
    await offerEntrySetup(
      `OpenCode Console プロファイル「${profile}」を接続しました${selected?.orgName ? `（組織: ${selected.orgName}）` : ""}。利用可能なモデル: ${models.length} 件。`,
      profile,
    );
  } catch (error) {
    reportCommandError("OpenCode Console へのサインインに失敗しました", "console", error, output, lastErrors);
  }
}

/** Completes sign-in by steering the user to add a model entry that uses the account. */
async function offerEntrySetup(message: string, profile: string): Promise<void> {
  const chosen = await vscode.window.showInformationMessage(message, "OpenCode エントリーを追加", "プロファイル ID をコピー");
  if (chosen === "OpenCode エントリーを追加") await vscode.commands.executeCommand(OPEN_MODEL_PICKER_COMMAND);
  else if (chosen === "プロファイル ID をコピー") await vscode.env.clipboard.writeText(profile);
}

/** Runs the Console device flow end to end and stores the session for one account. */
async function runDeviceSignIn(auth: OpenCodeAuth, _output: vscode.OutputChannel, profile: string): Promise<void> {
  const device = await auth.requestDeviceCode();
  await vscode.env.clipboard.writeText(device.userCode);
  const opened = await vscode.env.openExternal(vscode.Uri.parse(device.verificationUrl));
  if (!opened) throw new Error(`${device.verificationUrl} を開き、コード ${device.userCode} を入力してください`);
  vscode.window.showInformationMessage(`OpenCode Console の確認コード ${device.userCode} をクリップボードにコピーしました。`);
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "OpenCode Console のサインイン完了を待機中…", cancellable: true },
    async (_progress, cancellation) => {
      const controller = new AbortController();
      const listener = cancellation.onCancellationRequested(() => controller.abort());
      try { await auth.completeDeviceSignIn(device!, controller.signal, profile); }
      finally { listener.dispose(); }
    },
  );
  const session = await auth.getConsoleSession(profile);
  if (!session) throw new Error("OpenCode Console のサインインは完了しましたが、セッションが保存されませんでした");
}

/** Chooses an organization for an existing account session, if any are available. */
async function chooseOrganizationForSession(auth: OpenCodeAuth, profile: string): Promise<void> {
  const session = await auth.getConsoleSession(profile);
  if (!session) throw new Error("OpenCode Console のサインインは完了しましたが、セッションが保存されませんでした");
  // Server-scoped sessions keep the organization bound during browser
  // authorization, and single-org accounts self-select; only multi-org
  // accounts without a server scope need an explicit pick.
  if (session.scopedOrgId || session.orgs.length <= 1) return;
  await chooseOrganization(auth, session.orgs, profile);
}

/**
 * Device-code sign-in that targets the Go gateway: the OpenCode Console
 * account authenticates the user, then the Go provider refreshes models with
 * the account's Console session token, which authenticates both gateways.
 */
async function signInWithConsoleForMode(
  auth: OpenCodeAuth,
  provider: OpenCodeProvider,
  output: vscode.OutputChannel,
  mode: "go",
  lastErrors?: LastErrorStore,
): Promise<void> {
  try {
    const account = await promptAccount(`Console アカウントで OpenCode ${label(mode)} にサインイン`, "default, personal, work");
    if (!account) return;
    await runDeviceSignIn(auth, output, account);
    await chooseOrganizationForSession(auth, account);
    await setMode("go");
    const models = await provider.refreshModels();
    const selected = await auth.getConsoleSession(account);
    await offerEntrySetup(`OpenCode ${label(mode)} を Console アカウント「${account}」で接続しました${selected?.orgName ? `（組織: ${selected.orgName}）` : ""}。モデル数: ${models.length} 件。`, account);
  } catch (error) {
    reportCommandError(`OpenCode ${label(mode)} へのサインインに失敗しました`, mode, error, output, lastErrors);
  }
}

/** Prompts for an account profile ID shared by provider entries and stored credentials. */
async function promptAccount(title: string, placeHolder = "default, personal, work"): Promise<string | undefined> {
  const value = await vscode.window.showInputBox({
    title,
    prompt: "アカウントのプロファイル ID を入力してください（言語モデル設定の profile 欄と紐付きます）。",
    placeHolder,
    ignoreFocusOut: true,
    validateInput: (input) => {
      try { normalizeConsoleProfile(input); return undefined; } catch (error) { return messageOf(error); }
    },
  });
  return value ? normalizeConsoleProfile(value) : undefined;
}

async function addConsoleAccount(auth: OpenCodeAuth, provider: OpenCodeProvider, output: vscode.OutputChannel, lastErrors?: LastErrorStore): Promise<void> {
  const account = await promptAccount("OpenCode Console アカウントを追加", "personal または work");
  if (!account) return;
  const profile = account;
  if (await auth.hasCredential(profile)) {
    const replace = await vscode.window.showWarningMessage(
      `プロファイル「${profile}」に保存されている OpenCode Console セッションを置き換えますか？`,
      { modal: true },
      "置き換える",
    );
    if (replace !== "置き換える") return;
  }
  await signInWithConsole(auth, provider, output, profile, lastErrors);
}

async function selectConsoleProfile(auth: OpenCodeAuth, provider: OpenCodeProvider): Promise<void> {
  const profiles = await auth.listConsoleProfiles();
  if (!profiles.length) {
    vscode.window.showInformationMessage("サインイン済みの OpenCode Console プロファイルはまだありません。");
    return;
  }
  const picked = await vscode.window.showQuickPick(
    await Promise.all(profiles.map(async (profile) => {
      const session = await auth.getConsoleSession(profile);
      return { label: profile, description: session?.email ?? "サインイン済み", detail: session?.orgName, profile };
    })),
    { title: "使用量と管理の対象にする OpenCode Console プロファイルを選択" },
  );
  if (!picked) return;
  provider.setActiveConsoleProfile(picked.profile);
  const choose = await vscode.window.showInformationMessage(
    `使用量と管理の対象を OpenCode Console プロファイル「${picked.profile}」に切り替えました。チャット時の認証には各モデルエントリーに設定されたアカウントが使用されます。`,
    "チャットモデルを選択",
  );
  if (choose === "チャットモデルを選択") await vscode.commands.executeCommand(OPEN_MODEL_PICKER_COMMAND);
}

async function chooseOrganization(auth: OpenCodeAuth, orgs: readonly ConsoleOrg[], profile = DEFAULT_CONSOLE_PROFILE): Promise<void> {
  // Single-org accounts self-select; only show the picker when there is a
  // real choice to make.
  if (orgs.length <= 1) return;
  const picked = await vscode.window.showQuickPick(orgs.map((org) => ({ label: org.name, description: org.id, org })), { title: "OpenCode Console の組織を選択" });
  if (!picked) throw new Error("OpenCode Console の組織選択がキャンセルされました");
  await auth.selectOrganization(picked.org, profile);
}

async function switchOrganization(auth: OpenCodeAuth, provider: OpenCodeProvider, output: vscode.OutputChannel, profile = DEFAULT_CONSOLE_PROFILE, lastErrors?: LastErrorStore): Promise<void> {
  try {
    const session = await auth.getConsoleSession(profile);
    if (!session) throw new Error("先に OpenCode Console にサインインしてください");
    await chooseOrganization(auth, session.orgs, profile);
    const models = await provider.refreshModels();
    vscode.window.showInformationMessage(`OpenCode Console の組織を更新しました。利用可能なモデル: ${models.length} 件。`);
  } catch (error) {
    reportCommandError("OpenCode Console の組織を切り替えられませんでした", "console", error, output, lastErrors);
  }
}

async function signOut(auth: OpenCodeAuth, provider: OpenCodeProvider, mode: OpenCodeMode, profile = DEFAULT_CONSOLE_PROFILE, journal?: vscode.Memento): Promise<void> {
  // Sign-out always clears the account's device session; the gateway label
  // only affects the message. Key entries remain valid — keys are user-
  // managed in VS Code provider configuration.
  await auth.signOut(profile);
  if (mode === "console") provider.invalidateConsoleProfile(profile);
  provider.clearUsage();
  provider.fireDidChange();
  const orphans = journal ? await entriesReferencingProfile(journal, profile) : [];
  const message = `OpenCode アカウント「${profile}」からサインアウトしました。`;
  if (orphans.length) {
    const chosen = await vscode.window.showInformationMessage(
      `${message} ${orphans.length} 件のモデルエントリーがこのアカウントを参照したままです。`,
      "言語モデルの管理を開く",
    );
    if (chosen === "言語モデルの管理を開く") await vscode.commands.executeCommand(OPEN_MODEL_PICKER_COMMAND);
    return;
  }
  vscode.window.showInformationMessage(message);
}

/** Journal entries (model entries VS Code asked about) that reference one account profile. */
async function entriesReferencingProfile(state: vscode.Memento, profile: string): Promise<string[]> {
  return Object.entries(readJournal(state))
    .filter(([_key, record]) => record.profile === profile)
    .map(([key]) => key);
}

async function refreshModels(provider: OpenCodeProvider, lastErrors?: LastErrorStore): Promise<void> {
  try {
    const models = await provider.refreshModels();
    vscode.window.showInformationMessage(`OpenCode のモデル一覧を更新しました（${models.length} 件）。`);
  } catch (error) {
    reportCommandError("OpenCode のモデル更新に失敗しました", "models", error, undefined, lastErrors);
  }
}

interface InlineModelPickItem extends vscode.QuickPickItem {
  readonly action?: { readonly id: string; readonly gateway: InlineGateway } | "custom";
}

async function setInlineSuggestionsModel(): Promise<void> {
  const configuration = vscode.workspace.getConfiguration("opencode");
  const gateway = parseInlineGateway(configuration.get(INLINE_SUGGESTIONS_GATEWAY_SETTING, DEFAULT_INLINE_GATEWAY));
  const current = configuration.get<string>(INLINE_SUGGESTIONS_MODEL_SETTING, DEFAULT_INLINE_MODEL) ?? DEFAULT_INLINE_MODEL;
  const items: InlineModelPickItem[] = inlineModelChoicesForGateway(gateway, current).map((choice) => ({
    label: choice.label,
    description: choice.description,
    detail: choice.detail,
    action: { id: choice.id, gateway: choice.gateway },
  }));
  const picked = await vscode.window.showQuickPick<InlineModelPickItem>([
    ...items,
    { label: "", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(pencil) カスタムモデル ID を入力…", detail: "選択中のゲートウェイで利用可能な任意のモデル ID を指定できます。", action: "custom" },
  ], {
    title: "OpenCode — インライン補完モデルを設定",
    placeHolder: `現在: ${current}（OpenCode ${gateway === "console" ? "Console" : "Go"}）`,
  });
  if (!picked) return;
  if (picked.action === "custom") {
    const value = await vscode.window.showInputBox({
      title: "カスタムのインライン補完モデル ID",
      value: current,
      prompt: "選択中のゲートウェイで利用できるモデル ID を入力してください（一覧は推奨候補の目安です）。",
    });
    if (value === undefined || !value.trim()) return;
    await configuration.update(INLINE_SUGGESTIONS_MODEL_SETTING, value.trim(), vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(`OpenCode のインライン補完モデルを「${value.trim()}」に設定しました。`);
    return;
  }
  if (!picked.action) return;
  await configuration.update(INLINE_SUGGESTIONS_MODEL_SETTING, picked.action.id, vscode.ConfigurationTarget.Global);
  let suffix = "";
  if (picked.action.gateway !== gateway) {
    await configuration.update(INLINE_SUGGESTIONS_GATEWAY_SETTING, picked.action.gateway, vscode.ConfigurationTarget.Global);
    suffix = `（ゲートウェイも OpenCode ${picked.action.gateway === "console" ? "Console" : "Go"} に切り替えました）`;
  }
  void vscode.window.showInformationMessage(`OpenCode のインライン補完モデルを「${picked.action.id}」に設定しました${suffix}。次の入力から反映されます。`);
}

async function testConnection(provider: OpenCodeProvider, mode: OpenCodeMode, output: vscode.OutputChannel, lastErrors?: LastErrorStore): Promise<void> {
  try {
    const result = await provider.testConnection();
    output.appendLine(`[test] mode=${mode} model=${result.model} responseLength=${String(result.text.length)}`);
    vscode.window.showInformationMessage(`OpenCode ${label(mode)} の推論接続を確認しました（${result.model}）: ${result.text.slice(0, 80)}`);
  } catch (error) {
    reportCommandError("OpenCode の接続テストに失敗しました", `test:${mode}`, error, output, lastErrors);
  }
}

interface UsageQuickPickItem extends vscode.QuickPickItem {
  action?: "manage" | "diagnostics" | "help" | "report" | "resetUsage" | "browseModels" | "estimateCost" | "health" | "lastError";
}

async function showUsage(provider: OpenCodeProvider, management = false): Promise<void> {
  const snapshot = management ? provider.getManagementUsageSnapshot() : provider.getUsageSnapshot();
  const dailyStatus = provider.getDailyLimitStatus();
  const picked = await vscode.window.showQuickPick<UsageQuickPickItem>([
    ...formatUsageRows(snapshot, dailyStatus).map(toUsageQuickPickItem),
    { label: "操作", kind: vscode.QuickPickItemKind.Separator },
    { label: "$(graph) 使用量レポートを表示（モデル別・推定料金）", action: "report", alwaysShow: true },
    { label: "$(calculator) トークン料金を試算", action: "estimateCost", alwaysShow: true },
    { label: "$(search) モデルカタログを検索・比較", action: "browseModels", alwaysShow: true },
    { label: "$(heart) ヘルスチェックを実行", action: "health", alwaysShow: true },
    { label: "$(warning) 直近エラーの詳細・翻訳を表示", action: "lastError", alwaysShow: true },
    { label: "$(account) OpenCode の接続を管理", action: "manage", alwaysShow: true },
    { label: "$(info) 診断情報を表示", action: "diagnostics", alwaysShow: true },
    { label: "$(trash) ローカル使用量をリセット", action: "resetUsage", alwaysShow: true },
    { label: "$(question) ヘルプを表示", action: "help", alwaysShow: true },
  ], {
    title: snapshot.updatedAt ? `OpenCode 使用量 — 最終更新 ${new Date(snapshot.updatedAt).toLocaleTimeString("ja-JP")}` : "OpenCode 使用量",
    placeHolder: "ローカルで集計した OpenCode の推論トークン数",
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (picked?.action === "manage") await vscode.commands.executeCommand("opencodeCopilot.manage");
  else if (picked?.action === "diagnostics") await vscode.commands.executeCommand("opencodeCopilot.diagnostics");
  else if (picked?.action === "report") await vscode.commands.executeCommand("opencodeCopilot.exportUsageReport");
  else if (picked?.action === "estimateCost") await vscode.commands.executeCommand("opencodeCopilot.estimateCost");
  else if (picked?.action === "browseModels") await vscode.commands.executeCommand("opencodeCopilot.browseModels");
  else if (picked?.action === "health") await vscode.commands.executeCommand("opencodeCopilot.runHealthCheck");
  else if (picked?.action === "lastError") await vscode.commands.executeCommand("opencodeCopilot.explainLastError");
  else if (picked?.action === "resetUsage") await vscode.commands.executeCommand("opencodeCopilot.resetUsage");
  else if (picked?.action === "help") await vscode.commands.executeCommand("opencodeCopilot.showHelp");
}

function toUsageQuickPickItem(row: UsageDisplayRow): UsageQuickPickItem {
  const icon = { tracked: "$(symbol-numeric)", request: "$(history)", empty: "$(circle-slash)" }[row.kind];
  return { label: `${icon} ${row.label}`, description: row.description, detail: row.detail, alwaysShow: true };
}

async function diagnostics(auth: OpenCodeAuth, providers: OpenCodeProviders, journal?: vscode.Memento): Promise<void> {
  const modes: readonly OpenCodeMode[] = ["console", "go"];
  const modelGroups = await Promise.all(modes.map(async (mode) => ({
    mode,
    models: await vscode.lm.selectChatModels({ vendor: OPENCODE_PROVIDER_DEFINITIONS[mode].vendor }),
  })));
  const profiles = await auth.listConsoleProfiles();
  const activeConsole = providers.console.getActiveProfile();
  const session = await auth.getConsoleSession(activeConsole);
  const accounts = await storedAccounts(auth);
  const journalLines = journal ? await describeJournal(journal) : [];
  const lines = [
    "# OpenCode Bridge for Copilot Chat 診断レポート", "", `- VS Code バージョン: ${vscode.version}`,
    `- Console アカウント（保存済みセッションから取得）: ${profiles.length ? profiles.join(", ") : "なし"}`,
    `- アクティブな Console プロファイル: ${activeConsole}`,
    `- アクティブな Console セッション: ${session ? "あり" : "なし"}`,
    `- Console 組織の選択状態: ${session?.orgId ? (session.scopedOrgId ? "選択済み（サインイン時にサーバーで固定）" : "選択済み") : "未選択"}`,
    `- アカウント一覧: ${accounts.length ? accounts.map((account) => `${account.profile}${account.email ? ` (${account.email})` : ""}`).join(", ") : "なし"}`,
    ...journalLines, "",
    ...(await Promise.all(modelGroups.map(async ({ mode, models }) => [
      `## OpenCode ${label(mode)}`,
      "",
      `- コマンド管理の認証情報: ${(await auth.hasCredential(mode === "console" ? activeConsole : DEFAULT_CONSOLE_PROFILE)) ? "あり" : "なし"}`,
      `- 登録済みモデル数: ${models.length}`,
      `- 管理対象エントリーの集計使用量: ${providers[mode].getManagementUsageSnapshot().tracked?.totalTokens ?? 0} トークン`,
      `- Auto クールダウン中のモデル: ${providers[mode].getAutoCooldowns().length} 件`,
      "",
      ...models.map((model) => `- ${model.id}（最大入力 ${model.maxInputTokens} トークン）`),
      "",
    ]))).flat(),
  ];
  const document = await vscode.workspace.openTextDocument({ content: lines.join("\n"), language: "markdown" });
  await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
}

/** Summarizes stored device sessions for reconciliation. */
async function storedAccounts(auth: OpenCodeAuth): Promise<StoredAccount[]> {
  const profiles = await auth.listConsoleProfiles();
  const sessions = await Promise.all(profiles.map(async (profile) => ({ profile, session: await auth.getConsoleSession(profile) })));
  return sessions.map(({ profile, session }) => ({
    profile,
    session: true,
    ...(session?.email ? { email: session.email } : {}),
    ...(session?.orgName ? { orgName: session.orgName } : {}),
  }));
}

/** Human-readable journal summary for diagnostics. */
async function describeJournal(state: vscode.Memento): Promise<string[]> {
  const journal = readJournal(state);
  if (!Object.keys(journal).length) return ["- モデルエントリー履歴: 空（VS Code からのモデル照会がまだありません）"];
  const rows = Object.entries(journal).map(([key, record]) => {
    const details = [record.origin, record.profile ? `profile=${record.profile}` : undefined, record.label ? `label=${record.label}` : undefined]
      .filter(Boolean).join(", ");
    return `  - ${key}: ${details}, ${record.modelCount} モデル, 最終照会 ${new Date(record.updatedAt).toLocaleString("ja-JP")}`;
  });
  return [`- モデルエントリー履歴（VS Code 側）:`, ...rows];
}

/** Reconciles stored accounts against the model-entry journal and offers fixes. */
async function showReconciliation(auth: OpenCodeAuth, journal: vscode.Memento): Promise<void> {
  const accounts = await storedAccounts(auth);
  const state = readJournal(journal);
  const { entriesWithoutCredentials, accountsWithoutEntries } = reconcile(state, accounts);
  if (!entriesWithoutCredentials.length && !accountsWithoutEntries.length) {
    const chosen = await vscode.window.showInformationMessage(
      "OpenCode は同期されています。すべてのサインイン済みアカウントがモデルエントリーから参照されており、認証情報切れのエントリーもありません。",
      "診断情報を表示",
    );
    if (chosen === "診断情報を表示") await vscode.commands.executeCommand("opencodeCopilot.diagnostics");
    return;
  }
  const actions: Array<{ label: string; description?: string; run: () => Promise<void> }> = [];
  const staleLabels = entriesWithoutCredentials.map(({ key }) => key).join(", ");
  const orphanAccounts = accountsWithoutEntries.filter((account) => account.session).map((account) => account.profile);
  if (orphanAccounts.length) {
    actions.push({
      label: `$(add) プロファイル ${orphanAccounts.join(", ")} のエントリーを追加`,
      description: "サインイン済みですが、モデルエントリーから参照されていません",
      run: async () => { await vscode.commands.executeCommand(OPEN_MODEL_PICKER_COMMAND); },
    });
  }
  if (staleLabels) {
    actions.push({
      label: "$(trash) 認証情報が見つからないエントリーを確認",
      description: staleLabels,
      run: async () => { await vscode.commands.executeCommand(OPEN_MODEL_PICKER_COMMAND); },
    });
  }
  actions.push({ label: "$(info) 詳細な診断情報を表示", run: async () => { await vscode.commands.executeCommand("opencodeCopilot.diagnostics"); } });
  const picked = await vscode.window.showQuickPick(actions, {
    title: "OpenCode — エントリーとアカウントの整合性確認",
    placeHolder: `認証情報なし: ${entriesWithoutCredentials.length} 件 / 未紐付けアカウント: ${accountsWithoutEntries.length} 件`,
  });
  if (picked) await picked.run();
}

function currentMode(): OpenCodeMode {
  const value = vscode.workspace.getConfiguration("opencode").get<string>("defaultMode", "console");
  // Legacy `zen` persisted values map onto the Console provider.
  return value === "go" ? "go" : "console";
}

async function setMode(mode: OpenCodeMode): Promise<void> {
  await vscode.workspace.getConfiguration("opencode").update("defaultMode", mode, vscode.ConfigurationTarget.Global);
}

function label(mode: OpenCodeMode): string { return mode === "go" ? "Go" : "Console"; }

function reportCommandError(
  prefix: string,
  source: string,
  error: unknown,
  output?: vscode.OutputChannel,
  lastErrors?: LastErrorStore,
): void {
  const formatted = formatBilingualError(`${prefix}: ${messageOf(error)}`);
  lastErrors?.record(source, formatted);
  output?.appendLine(`[${source}] ${formatted}`);
  void vscode.window.showErrorMessage(formatted, "詳細を表示").then((chosen) => {
    if (chosen === "詳細を表示" && lastErrors) void explainLastError(lastErrors);
  });
}
