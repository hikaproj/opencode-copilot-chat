import assert from "node:assert/strict";
import test from "node:test";
import {
  containsJapanese,
  diagnoseErrorTroubleshooting,
  formatBilingualError,
  LastErrorStore,
  sanitizeErrorMessage,
} from "./error-translation";

test("detects Japanese text correctly", () => {
  assert.equal(containsJapanese("エラーが発生しました"), true);
  assert.equal(containsJapanese("Rate limit exceeded"), false);
  assert.equal(containsJapanese("モデル: gpt-5"), true);
});

test("keeps pure Japanese errors unchanged", () => {
  const original = "先に OpenCode Console にサインインしてください";
  assert.equal(formatBilingualError(original), original);
});

test("appends Japanese translation after original English errors", () => {
  const result = formatBilingualError("Rate limit exceeded. Try again in 30 seconds.", 429);
  assert.ok(result.startsWith("Rate limit exceeded. Try again in 30 seconds.\n日本語訳:"));
  assert.ok(result.includes("30 秒"));
});

test("translates mixed Japanese prefix with English upstream detail", () => {
  const mixed = "OpenCode のリクエストに失敗しました (gpt-5) (400): maximum context length is 128,000 tokens. you requested 140,000 tokens";
  const result = formatBilingualError(mixed);
  assert.ok(result.startsWith(mixed));
  assert.ok(result.includes("\n日本語訳:"));
  assert.ok(result.includes("128,000"));
  assert.ok(result.includes("140,000"));
});

test("does not double-append translation when already translated", () => {
  const already = "Bad request\n日本語訳: リクエストの形式またはパラメータが無効です（HTTP 400）。";
  assert.equal(formatBilingualError(already), already);
});

test("provides fallback Japanese note for unknown non-Japanese error", () => {
  const result = formatBilingualError("Something totally custom broke", 418);
  assert.ok(result.startsWith("Something totally custom broke\n日本語訳:"));
  assert.ok(result.includes("HTTP 418"));
});

test("redacts tokens and API keys from stored errors", () => {
  const store = new LastErrorStore();
  const recorded = store.record("console", new Error("Authorization failed for Bearer secret_token_12345678 and oc_sk_abcdefghijkl"), "gpt-5", 401);
  assert.equal(recorded.message.includes("secret_token_12345678"), false);
  assert.equal(recorded.message.includes("oc_sk_abcdefghijkl"), false);
  assert.ok(recorded.message.includes("[REDACTED]"));
  assert.equal(sanitizeErrorMessage("api_key=my_secret_value_123"), "api_key=[REDACTED]");
});

test("diagnoses troubleshooting causes and actions", () => {
  const diag = diagnoseErrorTroubleshooting("Invalid API key provided", 401);
  assert.equal(diag.category, "認証エラー");
  assert.ok(diag.translation.includes("認証"));
  assert.ok(diag.actions.length > 0);
});
