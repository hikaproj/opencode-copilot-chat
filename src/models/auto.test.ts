import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_ALL_ID,
  AutoCooldownTracker,
  autoProviderId,
  buildAutoModels,
  classifyFailoverError,
  isAutoModelId,
  parseAutoTarget,
  parseRetryAfterMs,
  rankAutoCandidates,
} from "./auto";
import type { OpenCodeModel } from "./catalog";

function makeModel(overrides: Partial<OpenCodeModel> & Pick<OpenCodeModel, "id" | "providerId" | "name">): OpenCodeModel {
  return {
    id: overrides.id,
    rawModelId: overrides.rawModelId ?? overrides.id,
    providerId: overrides.providerId,
    providerName: overrides.providerName ?? (overrides.providerId === "opencode" ? "OpenCode" : overrides.providerId),
    name: overrides.name,
    family: overrides.family ?? "test",
    contextLength: overrides.contextLength ?? 100_000,
    ...(overrides.maxInputTokens !== undefined ? { maxInputTokens: overrides.maxInputTokens } : {}),
    maxOutputTokens: overrides.maxOutputTokens ?? 8_192,
    reasoning: overrides.reasoning ?? true,
    ...(overrides.reasoningOptions !== undefined ? { reasoningOptions: overrides.reasoningOptions } : {}),
    imageInput: overrides.imageInput ?? false,
    toolCalling: overrides.toolCalling ?? true,
    endpoint: overrides.endpoint ?? "chat-completions",
    baseUrl: overrides.baseUrl ?? "https://example.test/v1",
    ...(overrides.headers !== undefined ? { headers: overrides.headers } : {}),
    ...(overrides.body !== undefined ? { body: overrides.body } : {}),
    ...(overrides.cost !== undefined ? { cost: overrides.cost } : {}),
  };
}

test("identifies and parses Auto model IDs", () => {
  assert.equal(isAutoModelId(AUTO_ALL_ID), true);
  assert.equal(isAutoModelId(autoProviderId("console-openai")), true);
  assert.equal(isAutoModelId("gpt-5"), false);
  assert.deepEqual(parseAutoTarget("auto"), { kind: "all" });
  assert.deepEqual(parseAutoTarget("auto:console-openai"), { kind: "provider", providerId: "console-openai" });
  assert.equal(parseAutoTarget("auto:"), undefined);
  assert.equal(parseAutoTarget("gpt-5"), undefined);
});

test("builds Auto (all) and one Auto entry per provider with aggregated capabilities", () => {
  assert.deepEqual(buildAutoModels([], "console"), []);
  const models = [
    makeModel({ id: "free", providerId: "opencode", providerName: "OpenCode", name: "Free (OpenCode)", imageInput: false, contextLength: 32_000 }),
    makeModel({ id: "gpt-5", providerId: "console-openai", providerName: "OpenAI Connection", name: "GPT-5 (OpenAI Connection)", imageInput: true, contextLength: 200_000, maxInputTokens: 180_000 }),
    makeModel({ id: "gpt-5-mini", providerId: "console-openai", providerName: "OpenAI Connection", name: "GPT-5 mini (OpenAI Connection)", imageInput: false, contextLength: 128_000 }),
  ];
  const autos = buildAutoModels(models, "console");
  assert.deepEqual(autos.map((m) => m.id), ["auto", "auto:console-openai", "auto:opencode"]);
  assert.equal(autos[0].name, "Auto (全モデル)");
  assert.equal(autos[0].imageInput, true);
  assert.equal(autos[0].contextLength, 200_000);
  assert.equal(autos[0].maxInputTokens, 180_000);
  assert.equal(autos[1].name, "Auto (OpenAI Connection)");
  assert.equal(autos[2].name, "Auto (OpenCode)");
});

test("ranks candidates respecting requirements, favorites, and cooldowns", () => {
  const models = [
    makeModel({ id: "text-only", providerId: "opencode", name: "Text Only", imageInput: false, contextLength: 64_000 }),
    makeModel({ id: "vision", providerId: "console-openai", name: "Vision", imageInput: true, contextLength: 200_000 }),
    makeModel({ id: "backup-vision", providerId: "console-anthropic", name: "Backup Vision", imageInput: true, contextLength: 200_000 }),
  ];
  const cooldowns = new AutoCooldownTracker();
  const keyFor = (m: OpenCodeModel): string => `k:${m.id}`;

  const forImage = rankAutoCandidates(models, { needsImages: true, favoriteIds: ["text-only"] }, cooldowns, keyFor, 1_000);
  assert.equal(forImage[0].id, "vision");

  cooldowns.markFailure("k:vision", 60_000, "レート制限 (429)", 1_000);
  const afterRateLimit = rankAutoCandidates(models, { needsImages: true }, cooldowns, keyFor, 2_000);
  assert.equal(afterRateLimit[0].id, "backup-vision");

  const afterExpiry = rankAutoCandidates(models, { needsImages: true }, cooldowns, keyFor, 70_000);
  assert.equal(afterExpiry[0].id, "vision");
});

test("falls back to soonest-expiring model when every candidate is in cooldown", () => {
  const models = [
    makeModel({ id: "a", providerId: "opencode", name: "A" }),
    makeModel({ id: "b", providerId: "opencode", name: "B" }),
  ];
  const cooldowns = new AutoCooldownTracker();
  cooldowns.markFailure("k:a", 120_000, "レート制限 (429)", 1_000);
  cooldowns.markFailure("k:b", 20_000, "レート制限 (429)", 1_000);
  const ranked = rankAutoCandidates(models, {}, cooldowns, (m) => `k:${m.id}`, 2_000);
  assert.deepEqual(ranked.map((m) => m.id), ["b", "a"]);
});

test("parses Retry-After header values safely", () => {
  assert.equal(parseRetryAfterMs("45", 1_000), 45_000);
  assert.equal(parseRetryAfterMs("2", 1_000), 10_000);
  assert.equal(parseRetryAfterMs("999999", 1_000), 30 * 60_000);
  assert.equal(parseRetryAfterMs(new Date(31_000).toUTCString(), 1_000), 30_000);
  assert.equal(parseRetryAfterMs("invalid", 1_000), undefined);
});

test("classifies failover errors accurately", () => {
  const rateLimit = Object.assign(new Error("Too many requests"), { status: 429, retryAfterMs: 90_000 });
  assert.deepEqual(classifyFailoverError(rateLimit, 60_000), {
    shouldFailover: true,
    cooldownMs: 90_000,
    label: "レート制限 (429)",
  });

  const quota = new Error("You exceeded your current quota, please check your billing details");
  assert.equal(classifyFailoverError(quota).shouldFailover, true);

  const auth = Object.assign(new Error("Unauthorized"), { status: 401 });
  assert.equal(classifyFailoverError(auth).shouldFailover, false);

  const modelForbidden = Object.assign(new Error("Model access denied for current plan"), { status: 403 });
  assert.equal(classifyFailoverError(modelForbidden).shouldFailover, true);

  const overflow = new Error("maximum context length is 32000 tokens");
  assert.equal(classifyFailoverError(overflow).shouldFailover, true);
  assert.equal(classifyFailoverError(overflow).cooldownMs, 0);

  const overloaded = Object.assign(new Error("Service unavailable"), { status: 503 });
  assert.equal(classifyFailoverError(overloaded).shouldFailover, true);
});
