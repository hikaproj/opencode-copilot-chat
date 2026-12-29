/**
 * Configuration surface for experimental inline code suggestions.
 *
 * Suggestions are strictly opt-in: `opencode.inlineSuggestions` defaults to
 * false and nothing is registered differently when disabled — the provider
 * checks the setting live on every request so toggling needs no reload.
 */

export const CONFIG_SECTION = "opencode";

export const INLINE_SUGGESTIONS_SETTING = "inlineSuggestions";
export const INLINE_SUGGESTIONS_GATEWAY_SETTING = "inlineSuggestionsGateway";
export const INLINE_SUGGESTIONS_MODEL_SETTING = "inlineSuggestionsModel";
export const INLINE_SUGGESTIONS_ACCOUNT_SETTING = "inlineSuggestionsAccount";
export const INLINE_SUGGESTIONS_CHAT_INPUT_SETTING = "inlineSuggestionsChatInput";
export const INLINE_DEBOUNCE_MS_SETTING = "inlineSuggestionsDebounceMs";
export const INLINE_TIMEOUT_MS_SETTING = "inlineSuggestionsTimeoutMs";
export const INLINE_MAX_TOKENS_SETTING = "inlineSuggestionsMaxTokens";
export const INLINE_PREFIX_LINES_SETTING = "inlineSuggestionsPrefixLines";
export const INLINE_SUFFIX_CHARS_SETTING = "inlineSuggestionsSuffixChars";

/**
 * Gateway used for completion requests; independent of the chat provider.
 * The legacy `zen` value is preserved in settings and resolved to the Console
 * gateway (the former Zen gateway is now Console's pay-as-you-go inference).
 */
export type InlineGateway = "console" | "go";
export type InlineGatewaySetting = InlineGateway | "zen";

export const DEFAULT_INLINE_GATEWAY: InlineGateway = "go";
/** Live-measured non-thinking default (Go gateway, `enable_thinking: false`). */
export const DEFAULT_INLINE_MODEL = "qwen3.7-plus";
export const DEFAULT_INLINE_DEBOUNCE_MS = 300;
export const DEFAULT_INLINE_TIMEOUT_MS = 3_000;
export const DEFAULT_INLINE_MAX_TOKENS = 128;
export const DEFAULT_INLINE_PREFIX_LINES = 10;
export const DEFAULT_INLINE_SUFFIX_CHARS = 300;
export const DEFAULT_INLINE_SUGGESTIONS_CHAT_INPUT = false;

export const INLINE_SUGGESTIONS_DOC = "入力中に実験的なゴーストテキストのインライン補完を表示します。";
export const INLINE_GATEWAY_DESCRIPTION = "チャット用プロバイダーとは独立して、インライン補完に使用する OpenCode ゲートウェイを指定します。";
export const INLINE_MODEL_DESCRIPTION = "インライン補完に使用するモデル ID。Go の qwen3.7-plus や Console の qwen3.6-plus のように非思考モードを持つモデルを推奨します。";
export const INLINE_CHAT_INPUT_DESCRIPTION = "Copilot Chat の入力欄でもインライン補完を表示します。";
export const INLINE_ACCOUNT_DESCRIPTION = "インライン補完の認証に使用するデバイスコード認証アカウントのプロファイル ID。既定は default です。";
export const INLINE_DEBOUNCE_DESCRIPTION = "入力停止からインライン補完リクエストを送るまでの待機時間（ミリ秒）。";
export const INLINE_TIMEOUT_DESCRIPTION = "インライン補完 1 リクエストあたりのタイムアウト時間（ミリ秒）。";
export const INLINE_MAX_TOKENS_DESCRIPTION = "インライン補完で生成する最大トークン数。";
export const INLINE_PREFIX_LINES_DESCRIPTION = "カーソルより前から送信するコンテキスト行数。";
export const INLINE_SUFFIX_CHARS_DESCRIPTION = "カーソルより後から送信するコンテキスト文字数。";

export function parseInlineGateway(value: unknown): InlineGateway {
  return value === "go" || value === "console" || value === "zen" ? resolveInlineGateway(value) : DEFAULT_INLINE_GATEWAY;
}

/** Maps the persisted setting value (including legacy `zen`) to a gateway. */
export function resolveInlineGateway(value: InlineGatewaySetting): InlineGateway {
  return value === "zen" ? "console" : value;
}

export function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
