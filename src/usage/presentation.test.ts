import assert from "node:assert/strict";
import test from "node:test";
import { formatUsageRows, formatUsageStatus, formatUsageTooltip } from "./presentation";

test("formats an OpenCode usage status", () => {
  assert.equal(formatUsageStatus({ tracked: { requests: 2, inputTokens: 1_000, outputTokens: 234, totalTokens: 1_234 } }), "$(pulse) OpenCode 1.2K トークン");
  assert.equal(formatUsageStatus({ tracked: { requests: 2, inputTokens: 1_000, outputTokens: 234, totalTokens: 1_234 } }, "requests"), "$(pulse) OpenCode 2 回");
  assert.equal(formatUsageStatus({ tracked: { requests: 2, inputTokens: 1_000, outputTokens: 234, totalTokens: 1_234 } }, "cost", 0.0123), "$(credit-card) OpenCode $0.0123");
  assert.equal(formatUsageStatus({ tracked: { requests: 2, inputTokens: 1_000, outputTokens: 234, totalTokens: 1_234 } }, "compact"), "$(pulse) 1.2K");
  assert.equal(formatUsageStatus({ totalTokens: 123 }), "$(symbol-numeric) OpenCode 123 トークン");
  assert.equal(formatUsageStatus({}), "$(cloud) OpenCode");
});

test("formats usage tooltip details and the empty state", () => {
  assert.match(formatUsageTooltip({}), /まだ推論の使用量は記録されていません/);
  const tooltip = formatUsageTooltip({ updatedAt: Date.now(), model: "Muse Spark 1.2", inputTokens: 120, outputTokens: 30 });
  assert.match(tooltip, /OpenCode 使用量/);
  assert.match(tooltip, /最終モデル: Muse Spark 1\.2/);
  assert.match(tooltip, /最終リクエスト: 入力 120 · 出力 30/);
});

test("formats tracked and latest-request usage rows", () => {
  const rows = formatUsageRows({
    model: "minimax-m3",
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    tracked: { requests: 3, inputTokens: 300, outputTokens: 120, totalTokens: 420 },
  });
  assert.deepEqual(rows.map((row) => row.kind), ["tracked", "request"]);
  assert.match(rows[0].description, /420 トークン（3 リクエスト）/);
});
