import assert from "node:assert/strict";
import test from "node:test";
import {
  applyModelVisibilityAndFavorites,
  normalizeModelIdList,
  THINKING_PRESETS,
  toggleModelIdInList,
} from "./preferences";

test("normalizes model ID lists safely", () => {
  assert.deepEqual(normalizeModelIdList([" gpt-5 ", "gpt-5", "", 123, "claude"]), ["gpt-5", "claude"]);
  assert.deepEqual(normalizeModelIdList("invalid"), []);
});

test("filters hidden models and pins favorites first", () => {
  const models = [
    { id: "a", rawModelId: "a" },
    { id: "opencode/b", rawModelId: "b" },
    { id: "c", rawModelId: "c" },
    { id: "d", rawModelId: "d" },
  ];
  const result = applyModelVisibilityAndFavorites(models, ["b", "d"], ["c"]);
  assert.deepEqual(result.map((m) => m.id), ["opencode/b", "d", "a"]);
});

test("toggles model IDs in a list", () => {
  const added = toggleModelIdInList(["a"], "b");
  assert.deepEqual(added, { next: ["a", "b"], added: true });
  const removed = toggleModelIdInList(added.next, "a");
  assert.deepEqual(removed, { next: ["b"], added: false });
});

test("defines thinking presets covering fast through max and off", () => {
  assert.deepEqual(THINKING_PRESETS.map((p) => p.id), ["fast", "balanced", "quality", "max", "off", "auto"]);
});
