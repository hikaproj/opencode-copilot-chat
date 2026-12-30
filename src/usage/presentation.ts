import type { OpenCodeUsageSnapshot } from "./domain";
import type { DailyTokenLimitStatus } from "./limits";
import { formatUsd } from "./report";

export interface UsageDisplayRow {
  kind: "tracked" | "request" | "empty";
  label: string;
  description: string;
  detail?: string;
}

export type StatusBarFormat = "tokens" | "requests" | "cost" | "compact";

export function formatUsageStatus(
  snapshot: OpenCodeUsageSnapshot,
  format: StatusBarFormat = "tokens",
  estimatedCostUsd?: number,
): string {
  if (format === "requests" && snapshot.tracked?.requests) {
    return `$(pulse) OpenCode ${snapshot.tracked.requests.toLocaleString()} 回`;
  }
  if (format === "cost" && estimatedCostUsd !== undefined) {
    return `$(credit-card) OpenCode ${formatUsd(estimatedCostUsd)}`;
  }
  if (format === "compact") {
    if (snapshot.tracked?.totalTokens) return `$(pulse) ${compactCount(snapshot.tracked.totalTokens)}`;
    if (snapshot.totalTokens) return `$(symbol-numeric) ${compactCount(snapshot.totalTokens)}`;
    return "$(cloud) OC";
  }
  if (snapshot.tracked?.totalTokens) return `$(pulse) OpenCode ${compactCount(snapshot.tracked.totalTokens)} トークン`;
  if (snapshot.totalTokens) return `$(symbol-numeric) OpenCode ${compactCount(snapshot.totalTokens)} トークン`;
  return "$(cloud) OpenCode";
}

export function formatUsageTooltip(snapshot: OpenCodeUsageSnapshot, dailyStatus?: DailyTokenLimitStatus): string {
  const lines = ["OpenCode 使用量"];
  if (dailyStatus && dailyStatus.state !== "disabled") {
    lines.push(`本日の予算: ${dailyStatus.used.toLocaleString()} / ${dailyStatus.limit.toLocaleString()} トークン (${dailyStatus.percent}%)`);
  } else if (dailyStatus && dailyStatus.used > 0) {
    lines.push(`本日の使用量: ${dailyStatus.used.toLocaleString()} トークン`);
  }
  if (snapshot.tracked) lines.push(`ローカル集計: ${snapshot.tracked.totalTokens.toLocaleString()} トークン（${snapshot.tracked.requests.toLocaleString()} リクエスト）`);
  if (snapshot.model) lines.push(`最終モデル: ${snapshot.model}`);
  if (snapshot.inputTokens !== undefined || snapshot.outputTokens !== undefined) lines.push(`最終リクエスト: 入力 ${(snapshot.inputTokens ?? 0).toLocaleString()} · 出力 ${(snapshot.outputTokens ?? 0).toLocaleString()}`);
  if (snapshot.updatedAt) lines.push(`更新日時: ${new Date(snapshot.updatedAt).toLocaleString("ja-JP")}`);
  else lines.push("まだ推論の使用量は記録されていません");
  lines.push("クリックして詳細を表示");
  return lines.join("\n");
}

export function formatUsageRows(snapshot: OpenCodeUsageSnapshot, dailyStatus?: DailyTokenLimitStatus): UsageDisplayRow[] {
  const rows: UsageDisplayRow[] = [];
  if (dailyStatus && dailyStatus.state !== "disabled") {
    rows.push({
      kind: "tracked",
      label: `本日のトークン予算（${dailyStatus.date}）`,
      description: `${dailyStatus.used.toLocaleString()} / ${dailyStatus.limit.toLocaleString()} トークン（${dailyStatus.percent}%）`,
      detail: dailyStatus.state === "exceeded"
        ? "上限到達済み — リクエストを停止しています（opencode.dailyTokenLimit またはリセットで解除）"
        : `残り ${dailyStatus.remaining.toLocaleString()} トークン`,
    });
  } else if (dailyStatus && dailyStatus.used > 0) {
    rows.push({
      kind: "tracked",
      label: `本日の使用量（${dailyStatus.date}）`,
      description: `${dailyStatus.used.toLocaleString()} トークン`,
      detail: "1 日あたりの上限は未設定です（opencode.dailyTokenLimit で設定可能）",
    });
  }
  if (snapshot.tracked) rows.push({
    kind: "tracked",
    label: "この拡張機能でのローカル集計",
    description: `${snapshot.tracked.totalTokens.toLocaleString()} トークン（${snapshot.tracked.requests.toLocaleString()} リクエスト）`,
    detail: `入力 ${snapshot.tracked.inputTokens.toLocaleString()} · 出力 ${snapshot.tracked.outputTokens.toLocaleString()}`,
  });
  if (snapshot.model) rows.push({
    kind: "request",
    label: "最後の推論",
    description: `${(snapshot.totalTokens ?? 0).toLocaleString()} トークン`,
    detail: `${snapshot.model} · 入力 ${(snapshot.inputTokens ?? 0).toLocaleString()} · 出力 ${(snapshot.outputTokens ?? 0).toLocaleString()}`,
  });
  if (!rows.length) rows.push({ kind: "empty", label: "まだ使用量がありません", description: "OpenCode へリクエストを送信するとローカル集計が始まります" });
  return rows;
}

function compactCount(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return value.toLocaleString();
}
