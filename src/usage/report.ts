import type { ModelCost } from "../models/pricing";
import type { OpenCodeUsageSnapshot } from "./domain";

export interface ModelCostEstimate {
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly cacheReadUsd: number;
  readonly totalUsd: number;
  readonly totalJpy: number;
}

export function estimateModelCost(
  cost: ModelCost,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  jpyPerUsd = 150,
): ModelCostEstimate {
  const safeInput = Math.max(0, Number.isFinite(inputTokens) ? inputTokens : 0);
  const safeOutput = Math.max(0, Number.isFinite(outputTokens) ? outputTokens : 0);
  const safeCache = Math.max(0, Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0);
  const rate = Number.isFinite(jpyPerUsd) && jpyPerUsd > 0 ? jpyPerUsd : 150;
  const inputUsd = (safeInput / 1_000_000) * Math.max(0, cost.input);
  const outputUsd = (safeOutput / 1_000_000) * Math.max(0, cost.output);
  const cacheReadUsd = (safeCache / 1_000_000) * Math.max(0, cost.cacheRead ?? 0);
  const totalUsd = inputUsd + outputUsd + cacheReadUsd;
  return { inputUsd, outputUsd, cacheReadUsd, totalUsd, totalJpy: totalUsd * rate };
}

export function formatUsd(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.001) return `$${value.toFixed(6)}`;
  if (value < 1) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

export function formatJpy(value: number): string {
  if (value === 0) return "¥0";
  if (value < 1) return `¥${value.toFixed(2)}`;
  return `¥${Math.round(value).toLocaleString("ja-JP")}`;
}

export interface UsageReportEntry {
  readonly scope: string;
  readonly label: string;
  readonly snapshot: OpenCodeUsageSnapshot;
}

export function estimateSnapshotCostUsd(
  snapshot: OpenCodeUsageSnapshot,
  lookupCost: (modelId: string) => ModelCost | undefined,
): number | undefined {
  if (!snapshot.byModel) return undefined;
  let total = 0;
  let matched = false;
  for (const [modelId, bucket] of Object.entries(snapshot.byModel)) {
    const cost = lookupCost(modelId);
    if (!cost) continue;
    matched = true;
    total += estimateModelCost(cost, bucket.inputTokens, bucket.outputTokens).totalUsd;
  }
  return matched ? total : undefined;
}

export function buildUsageReportMarkdown(
  entries: readonly UsageReportEntry[],
  lookupCost: (modelId: string) => ModelCost | undefined,
  jpyPerUsd = 150,
  now = new Date(),
): string {
  const rate = Number.isFinite(jpyPerUsd) && jpyPerUsd > 0 ? jpyPerUsd : 150;
  const lines = [
    "# OpenCode Bridge ローカル使用量レポート",
    "",
    `- 作成日時: ${now.toLocaleString("ja-JP")}`,
    `- 換算レート目安: 1 USD = ¥${rate.toLocaleString("ja-JP")}`,
    "",
  ];

  let grandRequests = 0;
  let grandInput = 0;
  let grandOutput = 0;
  let grandTotal = 0;
  let grandCostUsd = 0;
  let hasAnyCost = false;

  for (const entry of entries) {
    const tracked = entry.snapshot.tracked;
    if (tracked) {
      grandRequests += tracked.requests;
      grandInput += tracked.inputTokens;
      grandOutput += tracked.outputTokens;
      grandTotal += tracked.totalTokens;
    }
    const costUsd = estimateSnapshotCostUsd(entry.snapshot, lookupCost);
    if (costUsd !== undefined) {
      grandCostUsd += costUsd;
      hasAnyCost = true;
    }
  }

  lines.push("## 合計サマリー", "");
  lines.push(`- 総リクエスト数: ${grandRequests.toLocaleString("ja-JP")} 回`);
  lines.push(`- 総入力トークン: ${grandInput.toLocaleString("ja-JP")}`);
  lines.push(`- 総出力トークン: ${grandOutput.toLocaleString("ja-JP")}`);
  lines.push(`- 総トークン数: ${grandTotal.toLocaleString("ja-JP")}`);
  lines.push(`- 推定コスト合計: ${hasAnyCost ? `${formatUsd(grandCostUsd)}（約 ${formatJpy(grandCostUsd * rate)}）` : "単価情報なし"}`);
  lines.push("");

  if (!entries.length || entries.every((e) => !e.snapshot.tracked && !e.snapshot.model)) {
    lines.push("まだ推論リクエストのローカル記録はありません。");
    return lines.join("\n");
  }

  lines.push("## スコープ別内訳", "");
  for (const entry of entries) {
    const tracked = entry.snapshot.tracked;
    if (!tracked && !entry.snapshot.model) continue;
    const costUsd = estimateSnapshotCostUsd(entry.snapshot, lookupCost);
    lines.push(`### ${entry.label}（\`${entry.scope}\`）`, "");
    if (tracked) {
      lines.push(`- リクエスト数: ${tracked.requests.toLocaleString("ja-JP")} 回`);
      lines.push(`- トークン: 合計 ${tracked.totalTokens.toLocaleString("ja-JP")}（入力 ${tracked.inputTokens.toLocaleString("ja-JP")} / 出力 ${tracked.outputTokens.toLocaleString("ja-JP")}）`);
    }
    if (costUsd !== undefined) {
      lines.push(`- 推定コスト: ${formatUsd(costUsd)}（約 ${formatJpy(costUsd * rate)}）`);
    }
    if (entry.snapshot.updatedAt) {
      lines.push(`- 最終更新: ${new Date(entry.snapshot.updatedAt).toLocaleString("ja-JP")}`);
    }
    if (entry.snapshot.byModel && Object.keys(entry.snapshot.byModel).length) {
      lines.push("", "| モデル | リクエスト | 入力 | 出力 | 合計 | 推定コスト |", "| --- | ---: | ---: | ---: | ---: | ---: |");
      const sorted = Object.entries(entry.snapshot.byModel).sort((a, b) => b[1].totalTokens - a[1].totalTokens);
      for (const [modelId, bucket] of sorted) {
        const cost = lookupCost(modelId);
        const est = cost ? `${formatUsd(estimateModelCost(cost, bucket.inputTokens, bucket.outputTokens).totalUsd)}` : "—";
        lines.push(`| \`${modelId}\` | ${bucket.requests.toLocaleString("ja-JP")} | ${bucket.inputTokens.toLocaleString("ja-JP")} | ${bucket.outputTokens.toLocaleString("ja-JP")} | ${bucket.totalTokens.toLocaleString("ja-JP")} | ${est} |`);
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}
