/**
 * Vetted inline-completion model candidates, ordered cheap-and-fast first.
 *
 * Badges carry the live-measured (2026-09-06) latency and hidden-reasoning
 * results; unmeasured compatible models are listed after the measured ones and
 * marked as such. The QuickPick command renders this list and writes the
 * selected id to `opencode.inlineSuggestionsModel` (and, when needed, the
 * matching gateway), so choices need no reload. Unknown model ids stay
 * reachable through the command's custom entry and the raw setting.
 *
 * Pure and unit-tested.
 */

import type { InlineGateway } from "./config";

export interface InlineModelCandidate {
  readonly id: string;
  /** Short measured/compatibility badge, e.g. "★ おすすめ · 実測 1.4s TTFB". */
  readonly badge: string;
  /** One-line rationale shown under the model id. */
  readonly detail: string;
}

const GO_CANDIDATES: readonly InlineModelCandidate[] = [
  {
    id: "qwen3.7-plus",
    badge: "★ おすすめ · 実測 1.4s TTFB",
    detail: "enable_thinking: false で隠し思考がゼロ。Go 標準利用枠で最も安価で高速です。",
  },
  {
    id: "mimo-v2.5",
    badge: "実測 1.4s TTFB",
    detail: "思考無効時に隠し思考がゼロ。標準速度で安定した補完を返します。",
  },
  {
    id: "kimi-k2.6",
    badge: "実測 1.6s TTFB",
    detail: "思考無効時に隠し思考がゼロ。既定モデルよりわずかに遅めです。",
  },
  {
    id: "hy3",
    badge: "実測 2.0s TTFB",
    detail: "reasoning_effort: none に対応。思考なしで正確ですが Qwen より遅めです。",
  },
  {
    id: "qwen3.7-max",
    badge: "⚠ 実測: スケーリング不具合",
    detail: "min-max 正規化ではなく最大値のみで割る傾向があり、補完用途には非推奨です。",
  },
  {
    id: "qwen3.8-flash",
    badge: "⚠ 実測: スケーリング不具合",
    detail: "min-max 正規化ではなく固定定数を使う傾向があり、非推奨です。",
  },
  {
    id: "kimi-k3",
    badge: "⚠ 実測: 思考が残存",
    detail: "思考を無効にしても隠し思考が約 500 文字消費されるため非推奨です。",
  },
  {
    id: "minimax-m2.7",
    badge: "⚠ 実測: リクエスト失敗",
    detail: "思考を無効にすると上流から内部サーバーエラーが返ります。",
  },
  {
    id: "glm-5.1",
    badge: "⚠ 思考専用モデル",
    detail: "上流が思考無効化を拒否するため、思考なしで実行できません。",
  },
  {
    id: "glm-5.2",
    badge: "⚠ 思考専用モデル",
    detail: "glm-5.1 と同様に思考無効化が拒否されます。",
  },
];

const ZEN_CANDIDATES: readonly InlineModelCandidate[] = [
  {
    id: "qwen3.6-plus",
    badge: "★ おすすめ · 実測 1.4s TTFB",
    detail: "enable_thinking: false で隠し思考がゼロ。Console の従量課金残高が必要です。",
  },
  {
    id: "kimi-k2.5",
    badge: "実測 1.2s TTFB",
    detail: "思考無効時に隠し思考がゼロ。Console では既定モデルより高速です。",
  },
  {
    id: "qwen3.5-plus",
    badge: "実測 1.8s TTFB",
    detail: "従来の既定モデル。隠し思考はゼロで、Console の従量課金残高が必要です。",
  },
  {
    id: "glm-5.2",
    badge: "⚠ 思考専用モデル",
    detail: "上流が思考無効化を拒否するため、思考なしで実行できません。",
  },
];

export const INLINE_MODEL_CANDIDATES: Readonly<Record<InlineGateway, readonly InlineModelCandidate[]>> = {
  go: GO_CANDIDATES,
  console: ZEN_CANDIDATES,
};

export interface InlineModelChoice {
  readonly id: string;
  readonly gateway: InlineGateway;
  readonly label: string;
  readonly description: string;
  readonly detail: string;
}

/** Build QuickPick-shaped choices, pinning an unlisted current id to the top. */
export function inlineModelChoicesForGateway(gateway: InlineGateway, currentId: string): InlineModelChoice[] {
  const candidates = INLINE_MODEL_CANDIDATES[gateway];
  const listed = candidates.map((candidate) => ({
    id: candidate.id,
    gateway,
    label: candidate.id === currentId ? `$(check) ${candidate.id}` : candidate.id,
    description: candidate.badge,
    detail: candidate.detail,
  }));
  const pinned = !candidates.some((candidate) => candidate.id === currentId)
    ? [{
      id: currentId,
      gateway,
      label: `$(check) ${currentId}`,
      description: "現在の設定値",
      detail: "推奨一覧外のモデルですが、現在の設定値をそのまま保持します。",
    }]
    : [];
  return [...pinned, ...listed];
}
