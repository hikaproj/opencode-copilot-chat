import * as vscode from "vscode";
import { registerInlineCompletions } from "./autocomplete";
import { INLINE_SUGGESTIONS_ACCOUNT_SETTING } from "./autocomplete/config";
import { DEFAULT_CONSOLE_PROFILE, OpenCodeAuth } from "./auth/auth";
import { registerCommands } from "./commands/commands";
import { LastErrorStore } from "./error-translation";
import { OpenCodeProvider } from "./provider";
import { ModelCatalog } from "./models/catalog";
import { ModelsDevMetadata } from "./models/metadata";
import { OPENCODE_PROVIDER_DEFINITIONS } from "./provider/definitions";
import { formatUsageStatus, formatUsageTooltip, type StatusBarFormat } from "./usage/presentation";
import { estimateSnapshotCostUsd } from "./usage/report";
import { DailyTokenUsageTracker } from "./usage/limits";
import type { OpenCodeUsageSnapshot } from "./usage/domain";
import { activeConsoleProfileFromState } from "./provider-profile";

const USAGE_STATE_KEY = "opencode.usageSnapshots.v2";
const DAILY_USAGE_STATE_KEY = "opencode.dailyTokenUsage.v1";
const ACTIVE_CONSOLE_PROFILE_STATE_KEY = "opencode.activeConsoleProfile.v1";

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("OpenCode");
  const auth = new OpenCodeAuth(context.secrets);
  const version = context.extension.packageJSON.version as string;
  const userAgent = `opencode-copilot-chat/${version} VSCode/${vscode.version}`;
  const initialUsage = context.globalState.get<Readonly<Record<string, OpenCodeUsageSnapshot>>>(USAGE_STATE_KEY) ?? {};
  const dailyUsage = new DailyTokenUsageTracker(context.globalState.get<unknown>(DAILY_USAGE_STATE_KEY));
  const activeConsoleProfile = activeConsoleProfileFromState(context.globalState.get<unknown>(ACTIVE_CONSOLE_PROFILE_STATE_KEY));
  const lastErrors = new LastErrorStore();
  const metadata = new ModelsDevMetadata(context.globalState);
  const providers = Object.fromEntries(Object.values(OPENCODE_PROVIDER_DEFINITIONS).map((definition) => [
    definition.mode,
    new OpenCodeProvider(
      auth,
      output,
      userAgent,
      definition.mode,
      () => new ModelCatalog(fetch, context.globalState, metadata),
      initialUsage,
      activeConsoleProfile,
      context.globalState,
      lastErrors,
      dailyUsage,
    ),
  ])) as Record<keyof typeof OPENCODE_PROVIDER_DEFINITIONS, OpenCodeProvider>;
  const usageStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  usageStatus.name = "OpenCode 使用量";
  usageStatus.command = "opencodeCopilot.showUsage";
  let activeUsageProvider = providers.console;
  renderUsageStatus(usageStatus, activeUsageProvider.getUsageSnapshot(), activeUsageProvider);
  updateUsageStatusVisibility(usageStatus);
  context.subscriptions.push(
    output,
    usageStatus,
    // Credential changes re-provision every entry: VS Code re-asks each
    // model entry for information, which re-derives catalogs from the
    // gateway with the updated credential.
    auth.onDidChange(() => {
      for (const provider of Object.values(providers)) provider.fireDidChange();
    }),
    providers.console.onDidChangeActiveConsoleProfile((profile) => {
      providers.go.setActiveConsoleProfile(profile);
      void context.globalState.update(ACTIVE_CONSOLE_PROFILE_STATE_KEY, profile);
    }),
    ...Object.values(providers).map((provider) => provider.onDidChangeUsage(({ scope, usage }) => {
      if (scope === provider.getActiveScope()) {
        activeUsageProvider = provider;
        renderUsageStatus(usageStatus, usage, provider);
      }
      updateUsageStatusVisibility(usageStatus);
      void context.globalState.update(USAGE_STATE_KEY, Object.assign(
        {},
        ...Object.values(providers).map((item) => item.getUsageSnapshots()),
      ));
      void context.globalState.update(DAILY_USAGE_STATE_KEY, dailyUsage.get());
    })),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("opencode.freeOnly")) providers.console.fireDidChange();
      if (event.affectsConfiguration("opencode.reasoningEffort")
        || event.affectsConfiguration("opencode.thinking")
        || event.affectsConfiguration("opencode.maxOutputTokens")
        || event.affectsConfiguration("opencode.catalogCacheMinutes")
        || event.affectsConfiguration("opencode.favoriteModels")
        || event.affectsConfiguration("opencode.hiddenModels")
        || event.affectsConfiguration("opencode.autoModels")) {
        for (const provider of Object.values(providers)) provider.fireDidChange();
      }
      if (event.affectsConfiguration("opencode.statusBarFormat")
        || event.affectsConfiguration("opencode.jpyPerUsd")
        || event.affectsConfiguration("opencode.dailyTokenLimit")
        || event.affectsConfiguration("opencode.tokenLimitWarningPercent")) {
        renderUsageStatus(usageStatus, activeUsageProvider.getUsageSnapshot(), activeUsageProvider);
      }
      if (event.affectsConfiguration("opencode.showUsageStatusBar")) updateUsageStatusVisibility(usageStatus);
    }),
    ...Object.values(OPENCODE_PROVIDER_DEFINITIONS).map((definition) =>
      vscode.lm.registerLanguageModelChatProvider(definition.vendor, providers[definition.mode])),
    ...registerCommands(auth, providers, output, () => activeUsageProvider, context.globalState, version, lastErrors),
    registerInlineCompletions(context, {
      resolveApiKey: async (gateway) => {
        // Only device sessions are managed here; inline completions reuse the
        // chosen account's session token, which authenticates both gateways.
        const profile = vscode.workspace.getConfiguration("opencode").get<string>(INLINE_SUGGESTIONS_ACCOUNT_SETTING, DEFAULT_CONSOLE_PROFILE);
        return (await auth.getCredential(gateway, false, profile || DEFAULT_CONSOLE_PROFILE))?.token;
      },
      output,
      userAgent,
    }),
  );
  output.appendLine(`[起動] OpenCode Bridge for Copilot Chat ${version} (VS Code ${vscode.version})`);
}

function renderUsageStatus(item: vscode.StatusBarItem, snapshot: OpenCodeUsageSnapshot, provider: OpenCodeProvider): void {
  const format = vscode.workspace.getConfiguration("opencode").get<StatusBarFormat>("statusBarFormat", "tokens");
  const estimatedCost = format === "cost"
    ? estimateSnapshotCostUsd(snapshot, (id) => provider.findModelCost(id))
    : undefined;
  const dailyStatus = provider.getDailyLimitStatus();
  item.text = formatUsageStatus(snapshot, format, estimatedCost);
  item.tooltip = formatUsageTooltip(snapshot, dailyStatus);
}

function updateUsageStatusVisibility(item: vscode.StatusBarItem): void {
  if (vscode.workspace.getConfiguration("opencode").get("showUsageStatusBar", true)) item.show();
  else item.hide();
}

/** Maps pre-Console usage scopes (`zen:*`) onto Console equivalents. */
