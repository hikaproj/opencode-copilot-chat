export interface ThinkingPreset {
  readonly id: "fast" | "balanced" | "quality" | "max" | "off" | "auto";
  readonly label: string;
  readonly description: string;
  readonly detail: string;
  readonly settings: Readonly<Record<string, string>>;
}

export const THINKING_PRESETS: readonly ThinkingPreset[] = [
  {
    id: "fast",
    label: "$(zap) 高速・省コスト",
    description: "推論量を低めに抑えて応答速度を優先",
    detail: "reasoningEffort=low, deepseek/openai/mimo=low, glm=on, kimi/minimax=off, qwen=auto (4096)",
    settings: {
      reasoningEffort: "low",
      "thinking.deepseek": "low",
      "thinking.glm": "on",
      "thinking.kimi": "off",
      "thinking.minimax": "off",
      "thinking.openai": "low",
      "thinking.mimo": "low",
      "thinking.qwen": "auto",
      "thinking.qwenBudget": "4096",
    },
  },
  {
    id: "balanced",
    label: "$(dashboard) バランス",
    description: "速度と推論精度のバランスを重視",
    detail: "reasoningEffort=medium, deepseek/openai/mimo=medium, glm=on, kimi/minimax=on, qwen=auto (16384)",
    settings: {
      reasoningEffort: "medium",
      "thinking.deepseek": "medium",
      "thinking.glm": "on",
      "thinking.kimi": "on",
      "thinking.minimax": "on",
      "thinking.openai": "medium",
      "thinking.mimo": "medium",
      "thinking.qwen": "auto",
      "thinking.qwenBudget": "16384",
    },
  },
  {
    id: "quality",
    label: "$(sparkle) 高精度（既定）",
    description: "複雑なコード設計・デバッグ向け",
    detail: "reasoningEffort=high, deepseek/glm/openai/mimo=high, kimi/minimax=on, qwen=auto (auto)",
    settings: {
      reasoningEffort: "high",
      "thinking.deepseek": "high",
      "thinking.glm": "high",
      "thinking.kimi": "on",
      "thinking.minimax": "on",
      "thinking.openai": "high",
      "thinking.mimo": "high",
      "thinking.qwen": "auto",
      "thinking.qwenBudget": "auto",
    },
  },
  {
    id: "max",
    label: "$(flame) 最大精度",
    description: "対応モデルで最大の思考予算を使用",
    detail: "reasoningEffort=max, deepseek/glm=max, openai=xhigh, mimo=high, kimi/minimax=on, qwen=on (81920)",
    settings: {
      reasoningEffort: "max",
      "thinking.deepseek": "max",
      "thinking.glm": "max",
      "thinking.kimi": "on",
      "thinking.minimax": "on",
      "thinking.openai": "xhigh",
      "thinking.mimo": "high",
      "thinking.qwen": "on",
      "thinking.qwenBudget": "81920",
    },
  },
  {
    id: "off",
    label: "$(circle-slash) 思考オフ",
    description: "任意の思考を可能な限り無効化",
    detail: "すべてのファミリーで off に設定（非思考対応モデル向け）",
    settings: {
      reasoningEffort: "off",
      "thinking.deepseek": "off",
      "thinking.glm": "off",
      "thinking.kimi": "off",
      "thinking.minimax": "off",
      "thinking.openai": "off",
      "thinking.mimo": "off",
      "thinking.qwen": "off",
      "thinking.qwenBudget": "auto",
    },
  },
  {
    id: "auto",
    label: "$(lightbulb-autofix) 自動",
    description: "モデル・プロバイダー既定の自動判断に委ねる",
    detail: "reasoningEffort=auto, qwen=auto (auto), その他は標準の有効設定",
    settings: {
      reasoningEffort: "auto",
      "thinking.deepseek": "high",
      "thinking.glm": "on",
      "thinking.kimi": "on",
      "thinking.minimax": "on",
      "thinking.openai": "medium",
      "thinking.mimo": "medium",
      "thinking.qwen": "auto",
      "thinking.qwenBudget": "auto",
    },
  },
];

export function normalizeModelIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function matchesModelId(model: { id: string; rawModelId: string }, list: readonly string[]): boolean {
  if (!list.length) return false;
  return list.includes(model.id) || list.includes(model.rawModelId);
}

/**
 * Filters out hidden models and floats favorites to the top while preserving
 * relative catalog order within each group.
 */
export function applyModelVisibilityAndFavorites<T extends { id: string; rawModelId: string }>(
  models: readonly T[],
  favorites: readonly string[],
  hidden: readonly string[],
): T[] {
  const visible = hidden.length
    ? models.filter((model) => !matchesModelId(model, hidden))
    : [...models];
  if (!favorites.length) return visible;
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const model of visible) {
    if (matchesModelId(model, favorites)) pinned.push(model);
    else rest.push(model);
  }
  return [...pinned, ...rest];
}

export function toggleModelIdInList(list: readonly string[], modelId: string): { next: string[]; added: boolean } {
  const trimmed = modelId.trim();
  if (!trimmed) return { next: [...list], added: false };
  if (list.includes(trimmed)) {
    return { next: list.filter((item) => item !== trimmed), added: false };
  }
  return { next: [...list, trimmed], added: true };
}
