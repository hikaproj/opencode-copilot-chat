import * as vscode from "vscode";
import { OpenCodeAuth } from "../auth/auth";
import { diagnoseErrorTroubleshooting, formatBilingualError, type LastErrorStore } from "../error-translation";
import { MODELS_DEV_CACHE_KEY, type ModelsDevSnapshot } from "../models/metadata";
import { CONSOLE_API_BASE_URL, CONSOLE_MODELS_URL, GO_API_BASE_URL } from "../transport/protocol";
import { buildUsageReportMarkdown } from "../usage/report";
import type { ProviderMap } from "./model-tools";

interface CheckResult {
  readonly status: "ok" | "warn" | "fail";
  readonly title: string;
  readonly detail: string;
  readonly hint?: string;
}

const BADGE = { ok: "✅ 正常", warn: "⚠️ 注意", fail: "❌ エラー" } as const;

async function probeEndpoint(url: string, headers: Record<string, string> = {}): Promise<CheckResult> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7_000);
  try {
    const response = await fetch(url, { method: "GET", headers: { Accept: "application/json", ...headers }, signal: controller.signal });
    const ms = Date.now() - start;
    if (response.ok) return { status: "ok", title: url, detail: `HTTP ${response.status}（${ms} ms）` };
    if (response.status === 401 || response.status === 403) {
      return { status: "warn", title: url, detail: `HTTP ${response.status}（${ms} ms）— 認証が必要です`, hint: "認証済みエンドポイントのため、API キーまたはサインイン状態を確認してください。" };
    }
    return { status: "fail", title: url, detail: `HTTP ${response.status}（${ms} ms）`, hint: "一時障害またはプロキシ制限の可能性があります。" };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    return { status: "fail", title: url, detail: formatBilingualError(raw), hint: "ネットワーク接続や VS Code のプロキシ設定を確認してください。" };
  } finally {
    clearTimeout(timer);
  }
}

export async function runHealthCheck(auth: OpenCodeAuth, providers: ProviderMap, state?: vscode.Memento): Promise<void> {
  const results = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "OpenCode ヘルスチェックを実行中…" },
    async () => {
      const checks: CheckResult[] = [];
      const profiles = await auth.listConsoleProfiles();
      const activeProfile = providers.console.getActiveProfile();
      const session = await auth.getConsoleSession(activeProfile);
      checks.push(profiles.length
        ? { status: "ok", title: "保存済みデバイス認証プロファイル", detail: `${profiles.length} 件（アクティブ: ${activeProfile}）` }
        : { status: "warn", title: "保存済みデバイス認証プロファイル", detail: "なし（API キーのみで運用している場合は問題ありません）", hint: "デバイス認証を使う場合は「OpenCode: Console アカウントを追加」を実行してください。" });

      if (session) {
        checks.push(session.orgId
          ? { status: "ok", title: "Console 組織の選択状態", detail: session.orgName ? `選択済み（${session.orgName}）` : "選択済み" }
          : { status: "warn", title: "Console 組織の選択状態", detail: "未選択", hint: "「OpenCode Console: 接続を管理」→「Console の組織を切り替え」で組織を選択してください。" });
      }

      const headers: Record<string, string> = {};
      if (session) {
        try {
          const cred = await auth.getCredential("console", false, activeProfile);
          if (cred?.token) headers.Authorization = `Bearer ${cred.token}`;
          if (cred?.orgId) headers["x-org-id"] = cred.orgId;
        } catch (error) {
          checks.push({ status: "fail", title: "セッショントークン更新", detail: formatBilingualError(error instanceof Error ? error.message : String(error)), hint: "再度サインインしてください。" });
        }
      }

      const [consoleApi, publicModels, goModels] = await Promise.all([
        probeEndpoint(CONSOLE_MODELS_URL, headers),
        probeEndpoint(`${CONSOLE_API_BASE_URL}/models`),
        probeEndpoint(`${GO_API_BASE_URL}/models`),
      ]);
      checks.push(consoleApi, publicModels, goModels);

      const cachedMeta = state?.get<ModelsDevSnapshot>(MODELS_DEV_CACHE_KEY);
      if (cachedMeta?.fetchedAt) {
        const ageMinutes = Math.max(0, Math.round((Date.now() - cachedMeta.fetchedAt) / 60_000));
        checks.push({ status: "ok", title: "models.dev メタデータキャッシュ", detail: `最終取得から約 ${ageMinutes} 分経過` });
      } else {
        checks.push({ status: "warn", title: "models.dev メタデータキャッシュ", detail: "未キャッシュ", hint: "モデル一覧を更新すると自動取得されます。" });
      }

      const activeCooldowns = [...providers.console.getAutoCooldowns(), ...providers.go.getAutoCooldowns()];
      if (activeCooldowns.length) {
        checks.push({
          status: "warn",
          title: "Auto 一時除外（クールダウン）中のモデル",
          detail: `${activeCooldowns.length} 件`,
          hint: "すぐに再試行したい場合は「OpenCode: Auto の一時除外（クールダウン）を解除」を実行してください。",
        });
      }

      const cfg = vscode.workspace.getConfiguration("opencode");
      checks.push({
        status: "ok",
        title: "主要設定",
        detail: `defaultMode=${cfg.get("defaultMode", "console")}, freeOnly=${String(cfg.get("freeOnly", true))}, autoModels=${String(cfg.get("autoModels", true))}, maxInput=${cfg.get("maxInputTokens", 0)}, dailyLimit=${cfg.get("dailyTokenLimit", 0)}, timeout=${cfg.get("requestTimeoutSeconds", 600)}s, idle=${cfg.get("streamIdleTimeoutSeconds", 120)}s`,
      });
      return checks;
    },
  );

  const lines = [
    "# OpenCode ヘルスチェック結果",
    "",
    `- 実行日時: ${new Date().toLocaleString("ja-JP")}`,
    `- VS Code: ${vscode.version}`,
    "",
    "| 状態 | チェック項目 | 詳細 |",
    "| --- | --- | --- |",
    ...results.map((r) => `| ${BADGE[r.status]} | ${r.title} | ${r.detail.replace(/\r?\n/g, " / ")} |`),
    "",
    ...(results.some((r) => r.hint)
      ? ["## 改善のヒント", "", ...results.filter((r) => r.hint).map((r) => `- **${r.title}**: ${r.hint}`)]
      : ["すべての項目が正常です。"]),
  ];
  const doc = await vscode.workspace.openTextDocument({ content: lines.join("\n"), language: "markdown" });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
}

export async function exportUsageReport(providers: ProviderMap): Promise<void> {
  const rate = vscode.workspace.getConfiguration("opencode").get<number>("jpyPerUsd", 150);
  const entries = (["console", "go"] as const).flatMap((mode) =>
    Object.entries(providers[mode].getUsageSnapshots()).map(([scope, snapshot]) => ({
      scope,
      label: mode === "go" ? "OpenCode Go" : "OpenCode Console",
      snapshot,
    })),
  );
  const lookupCost = (modelId: string) => providers.console.findModelCost(modelId) ?? providers.go.findModelCost(modelId);
  const markdown = buildUsageReportMarkdown(entries, lookupCost, rate);
  const doc = await vscode.workspace.openTextDocument({ content: markdown, language: "markdown" });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
}

export async function resetUsage(providers: ProviderMap): Promise<void> {
  const confirm = await vscode.window.showWarningMessage(
    "ローカルに記録された OpenCode の使用量データをリセットしますか？（認証情報や設定は削除されません）",
    { modal: true },
    "リセットする",
  );
  if (confirm !== "リセットする") return;
  providers.console.clearUsage();
  providers.go.clearUsage();
  providers.console.clearDailyUsage();
  void vscode.window.showInformationMessage("OpenCode のローカル使用量をリセットしました。");
}

export async function clearCache(providers: ProviderMap, state: vscode.Memento): Promise<void> {
  const keys = state.keys().filter((key) => key.startsWith("opencode.modelCatalog.v1") || key === MODELS_DEV_CACHE_KEY);
  await Promise.all(keys.map((key) => state.update(key, undefined)));
  providers.console.clearCatalogCaches();
  providers.go.clearCatalogCaches();
  void vscode.window.showInformationMessage(`OpenCode のモデルキャッシュを削除しました（${keys.length} 件）。認証情報は保持されています。`);
}

export async function resetAutoCooldowns(providers: ProviderMap): Promise<void> {
  const count = providers.console.clearAutoCooldowns() + providers.go.clearAutoCooldowns();
  if (count > 0) {
    void vscode.window.showInformationMessage(`Auto モードの一時除外（クールダウン）を解除しました（${count} 件）。`);
  } else {
    void vscode.window.showInformationMessage("現在、Auto モードで一時除外（クールダウン）中のモデルはありません。");
  }
}

export async function explainLastError(lastErrors: LastErrorStore): Promise<void> {
  const latest = lastErrors.get();
  if (!latest) {
    void vscode.window.showInformationMessage("現在、記録されている直近のエラーはありません。");
    return;
  }
  const diag = diagnoseErrorTroubleshooting(latest.message, latest.status);
  const lines = [
    "# OpenCode 直近エラーの詳細・翻訳",
    "",
    `- **発生日時**: ${new Date(latest.timestamp).toLocaleString("ja-JP")}`,
    `- **発生元**: ${latest.source}`,
    ...(latest.model ? [`- **モデル**: \`${latest.model}\``] : []),
    ...(latest.status !== undefined ? [`- **HTTP ステータス**: ${latest.status}`] : []),
    `- **分類**: ${diag.category}`,
    "",
    "## 原文（シークレット自動マスク済み）",
    "",
    "```text",
    latest.message,
    "```",
    "",
    "## 日本語訳",
    "",
    diag.translation,
    "",
    "## 考えられる原因",
    "",
    ...diag.causes.map((cause) => `- ${cause}`),
    "",
    "## 推奨される対処法",
    "",
    ...diag.actions.map((action) => `- ${action}`),
  ];
  const doc = await vscode.workspace.openTextDocument({ content: lines.join("\n"), language: "markdown" });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
}

export async function openSettings(): Promise<void> {
  await vscode.commands.executeCommand("workbench.action.openSettings", "@ext:hikaproj.opencode-copilot-chat-ja");
}
