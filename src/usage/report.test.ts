import assert from "node:assert/strict";
import test from "node:test";
import { buildUsageReportMarkdown, estimateModelCost, formatJpy, formatUsd } from "./report";

test("estimates USD and JPY cost accurately", () => {
  const est = estimateModelCost({ input: 1, output: 4, cacheRead: 0.2 }, 500_000, 250_000, 1_000_000, 150);
  assert.equal(est.inputUsd, 0.5);
  assert.equal(est.outputUsd, 1);
  assert.equal(est.cacheReadUsd, 0.2);
  assert.equal(est.totalUsd, 1.7);
  assert.equal(est.totalJpy, 255);
  assert.equal(formatUsd(0), "$0");
  assert.equal(formatJpy(255), "¥255");
});

test("builds a Japanese Markdown usage report with per-model breakdown", () => {
  const report = buildUsageReportMarkdown(
    [{
      scope: "console:profile-default",
      label: "OpenCode Console",
      snapshot: {
        updatedAt: 1_700_000_000_000,
        model: "gpt-5",
        tracked: { requests: 2, inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
        byModel: { "gpt-5": { requests: 2, inputTokens: 1000, outputTokens: 500, totalTokens: 1500 } },
      },
    }],
    (id) => (id === "gpt-5" ? { input: 2, output: 10 } : undefined),
    150,
    new Date(1_700_000_000_000),
  );
  assert.ok(report.includes("ローカル使用量レポート"));
  assert.ok(report.includes("`gpt-5`"));
  assert.ok(report.includes("$0.0070"));
});
