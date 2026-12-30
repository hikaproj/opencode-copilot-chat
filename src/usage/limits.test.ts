import assert from "node:assert/strict";
import test from "node:test";
import {
  DailyTokenUsageTracker,
  addDailyUsage,
  evaluateDailyTokenLimit,
  formatDailyTokenLimitExceededError,
  normalizeDailyUsage,
  resolveEffectiveInputTokenCap,
} from "./limits";

test("resets daily usage automatically when the date changes", () => {
  const yesterday = { date: "2026-12-28", requests: 5, inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 };
  const normalized = normalizeDailyUsage(yesterday, "2026-12-29");
  assert.deepEqual(normalized, { date: "2026-12-29", requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
});

test("accumulates daily usage and evaluates disabled, ok, warning, and exceeded states", () => {
  let usage = normalizeDailyUsage(undefined, "2026-12-29");
  assert.equal(evaluateDailyTokenLimit(usage, 0, 80, "2026-12-29").state, "disabled");

  usage = addDailyUsage(usage, { inputTokens: 30_000, outputTokens: 10_000, totalTokens: 40_000 }, "2026-12-29");
  const ok = evaluateDailyTokenLimit(usage, 100_000, 80, "2026-12-29");
  assert.equal(ok.state, "ok");
  assert.equal(ok.remaining, 60_000);
  assert.equal(ok.percent, 40);

  usage = addDailyUsage(usage, { inputTokens: 35_000, outputTokens: 10_000, totalTokens: 45_000 }, "2026-12-29");
  const warn = evaluateDailyTokenLimit(usage, 100_000, 80, "2026-12-29");
  assert.equal(warn.state, "warning");
  assert.equal(warn.percent, 85);

  usage = addDailyUsage(usage, { inputTokens: 10_000, outputTokens: 10_000, totalTokens: 20_000 }, "2026-12-29");
  const exceeded = evaluateDailyTokenLimit(usage, 100_000, 80, "2026-12-29");
  assert.equal(exceeded.state, "exceeded");
  assert.equal(exceeded.remaining, 0);
  assert.ok(formatDailyTokenLimitExceededError(exceeded).includes("105,000"));
});

test("chooses the stricter input token cap when global maxInputTokens is configured", () => {
  assert.equal(resolveEffectiveInputTokenCap(undefined, 0), undefined);
  assert.equal(resolveEffectiveInputTokenCap(64_000, 0), 64_000);
  assert.equal(resolveEffectiveInputTokenCap(undefined, 32_000), 32_000);
  assert.equal(resolveEffectiveInputTokenCap(64_000, 32_000), 32_000);
  assert.equal(resolveEffectiveInputTokenCap(32_000, 64_000), 32_000);
});

test("emits daily warning only once per day and resets cleanly", () => {
  let now = new Date("2026-12-29T10:00:00");
  const tracker = new DailyTokenUsageTracker(undefined, () => now);
  tracker.record({ inputTokens: 80_000, outputTokens: 5_000, totalTokens: 85_000 });
  const first = tracker.evaluate(100_000, 80);
  assert.equal(tracker.consumeWarning(first), true);
  assert.equal(tracker.consumeWarning(first), false);

  tracker.reset();
  assert.equal(tracker.get().totalTokens, 0);

  tracker.record({ inputTokens: 90_000, outputTokens: 0, totalTokens: 90_000 });
  assert.equal(tracker.consumeWarning(tracker.evaluate(100_000, 80)), true);

  now = new Date("2026-12-30T00:01:00");
  assert.equal(tracker.get().totalTokens, 0);
});
