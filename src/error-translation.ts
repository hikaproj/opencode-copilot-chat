export interface ErrorTroubleshooting {
  readonly category: string;
  readonly translation: string;
  readonly causes: readonly string[];
  readonly actions: readonly string[];
}

export interface RecordedError {
  readonly timestamp: number;
  readonly source: string;
  readonly message: string;
  readonly model?: string;
  readonly status?: number;
}

const JAPANESE_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;
const MIXED_DETAIL_RE = /^([\s\S]*?(?:\(\d{3}\)|[：:])\s*)([\s\S]+)$/;
const STATUS_COLON_RE = /\((\d{3})\)\s*:\s*/g;
const HTTP_STATUS_RE = /\((\d{3})\)|HTTP\s+(\d{3})/i;

/** Returns true if the text contains Hiragana, Katakana, or CJK Kanji characters. */
export function containsJapanese(text: string): boolean {
  return JAPANESE_CHAR_RE.test(text);
}

/** Removes credentials, API keys, and bearer tokens before storing or rendering diagnostics. */
export function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b((?:oc_sk|sk|pk|ghp|gho|xoxb|AIza)[-_][A-Za-z0-9._-]{8,})\b/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token)\s*[:=]\s*["']?)[^\s"',&}]+/gi, "$1[REDACTED]");
}

/** Extracts the HTTP status code embedded in an error message, if any. */
export function extractHttpStatus(message: string): number | undefined {
  const match = HTTP_STATUS_RE.exec(message);
  const raw = match?.[1] ?? match?.[2];
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 100 && parsed <= 599 ? parsed : undefined;
}

/**
 * Translates common upstream English error messages (OpenAI / Anthropic / Google /
 * OpenCode / HTTP / network) into concise Japanese.
 */
export function translateErrorDetailToJapanese(text: string, status?: number): string {
  const trimmed = text.trim();
  const effectiveStatus = status ?? extractHttpStatus(trimmed);

  // Context overflow with token numbers
  const ctxMatch = /maximum context length is\s*([\d,]+)\s*tokens?/i.exec(trimmed);
  const reqMatch = /you requested\s*([\d,]+)\s*tokens?/i.exec(trimmed);
  if (ctxMatch && reqMatch) {
    return `コンテキスト長の上限（${ctxMatch[1]} トークン）を超過しています（要求: ${reqMatch[1]} トークン）。会話を /compact するか新しいチャットを開始してください。`;
  }
  if (/context[_ ]length[_ ]exceeded|maximum context length|prompt is too long|input too long|too many tokens|token limit exceeded/i.test(trimmed)) {
    return "入力がモデルのコンテキスト長上限を超えています。添付や履歴を減らすか、/compact を実行してください。";
  }

  // OpenCode free tier limit
  if (/free\s+usage\s+limit|free models work in opencode|subscribe to opencode go/i.test(trimmed)) {
    return "OpenCode の無料モデル利用枠の上限に達しました。別のプロバイダーのモデルを選ぶか、OpenCode Go の利用をご検討ください。";
  }

  // Rate limits
  const retrySec = /try again in\s*([\d.]+)\s*(?:s|sec|seconds?)/i.exec(trimmed);
  if (retrySec) {
    return `レート制限を超過しました。約 ${retrySec[1]} 秒待ってから再試行してください。`;
  }
  const retryMin = /try again in\s*([\d.]+)\s*(?:m|min|minutes?)/i.exec(trimmed);
  if (retryMin) {
    return `レート制限を超過しました。約 ${retryMin[1]} 分待ってから再試行してください。`;
  }
  if (/rate[_ ]limit|too many requests|resource_exhausted|quota exceeded/i.test(trimmed) || effectiveStatus === 429) {
    if (/billing|credit|insufficient_quota|balance|payment/i.test(trimmed)) {
      return "利用枠（クォータ）または残高が不足しています。OpenCode の課金状況・クレジット残高を確認してください。";
    }
    return "リクエストの頻度上限（レート制限）に達しました。しばらく待ってから再試行してください。";
  }

  // Billing / payment
  if (/insufficient[_ ]quota|insufficient credit|billing|payment required|out of credits|balance/i.test(trimmed) || effectiveStatus === 402) {
    return "クレジット残高または利用枠が不足しています。OpenCode Console の課金設定を確認してください。";
  }

  // Auth / permissions
  if (/invalid[_ ]api[_ ]key|incorrect api key|unauthorized|authentication failed|invalid token|expired token|missing.*authorization/i.test(trimmed) || effectiveStatus === 401) {
    return "認証に失敗しました。API キーまたはサインイン状態の有効期限を確認してください。";
  }
  if (/forbidden|permission denied|access denied|not authorized|not allowed for this organization/i.test(trimmed) || effectiveStatus === 403) {
    return "このリソースへのアクセス権限がありません。組織設定や API キーの権限を確認してください。";
  }

  // Model not found / unavailable / protocol mismatch
  if (/model(?:\s+(?:is|are|was))?(?:\s+(?:currently|temporarily|no longer))?\s+(?:unavailable|not\s+available|disabled|deprecated|retired|offline)/i.test(trimmed)) {
    return "指定されたモデルが現在利用できません（上流プロバイダーで一時停止・制限中、または未提供の可能性があります）。別のモデルを選択するか、モデル一覧を更新してください。";
  }
  if (/model[_ ]not[_ ]found|does not exist|no such model|unknown model/i.test(trimmed) || (effectiveStatus === 404 && /model/i.test(trimmed))) {
    return "指定されたモデルが見つからないか、現在のアカウント・組織では利用できません。モデル一覧を更新してください。";
  }
  if (/ModelProtocolUnsupported|unsupported protocol|wrong endpoint/i.test(trimmed)) {
    return "このモデルは要求された API プロトコルに対応していません。モデル一覧を更新して再試行してください。";
  }
  if (effectiveStatus === 404) {
    return "指定されたエンドポイントまたはリソースが見つかりません（HTTP 404）。";
  }

  // Unsupported / invalid parameter
  const fieldMatch = /(?:invalid|unsupported|extra inputs[^.\n]*permitted)[^.\n]*?['"]?([a-z][a-z0-9_]{2,})['"]?/i.exec(trimmed);
  if (/extra inputs are not permitted|unrecognized request argument|unsupported parameter|invalid parameter|validation error|bad request/i.test(trimmed)) {
    if (fieldMatch?.[1] && !["the", "for", "and", "with", "not"].includes(fieldMatch[1].toLowerCase())) {
      return `リクエストのパラメータ（${fieldMatch[1]} 等）がこのモデルに対応していないか、値が無効です。`;
    }
    return "リクエストの形式またはパラメータが無効です（HTTP 400）。";
  }

  // Content filter / safety
  if (/content[_ ]filter|safety|moderation|policy violation|refusal|prohibited/i.test(trimmed)) {
    return "安全ポリシーまたはコンテンツフィルターにより応答が制限されました。入力内容を見直してください。";
  }

  // Timeouts & aborts
  if (/timed? ?out|deadline exceeded|ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/i.test(trimmed) || effectiveStatus === 408 || effectiveStatus === 504) {
    return "リクエストがタイムアウトしました。時間をおいて再試行するか、タイムアウト設定を延ばしてください。";
  }
  if (/aborted|cancelled|canceled/i.test(trimmed)) {
    return "リクエストがキャンセルまたは中断されました。";
  }

  // Network / DNS / TLS
  if (/ENOTFOUND|getaddrinfo/i.test(trimmed)) {
    return "サーバーの名前解決（DNS）に失敗しました。ネットワーク接続やプロキシ設定を確認してください。";
  }
  if (/ECONNREFUSED|ECONNRESET|socket hang up|fetch failed|network error|UND_ERR_CONNECT/i.test(trimmed)) {
    return "サーバーへのネットワーク接続に失敗しました。インターネット接続やプロキシ設定を確認してください。";
  }
  if (/CERT_|certificate|SSL|TLS/i.test(trimmed)) {
    return "SSL/TLS 証明書の検証に失敗しました。社内プロキシやシステム時刻を確認してください。";
  }

  // Server transient errors
  if (/Router[._-]?Unavailable|service unavailable|overloaded|capacity|temporarily unavailable/i.test(trimmed) || effectiveStatus === 503) {
    return "サーバーが一時的に混雑または利用不可の状態です。しばらく待ってから再試行してください。";
  }
  if (/bad gateway/i.test(trimmed) || effectiveStatus === 502) {
    return "ゲートウェイサーバーで一時的な通信エラーが発生しました（HTTP 502）。再試行してください。";
  }
  if (/internal server error/i.test(trimmed) || effectiveStatus === 500) {
    return "サーバー内部でエラーが発生しました（HTTP 500）。時間をおいて再試行してください。";
  }

  // Fallback by HTTP status code
  if (effectiveStatus !== undefined) {
    return `${statusDescriptionJa(effectiveStatus)}（HTTP ${effectiveStatus}）。上記の原文もあわせて確認してください。`;
  }

  // Generic JSON / unexpected non-Japanese message
  if (/unexpected token|invalid json|syntaxerror/i.test(trimmed)) {
    return "サーバーからの応答データの解析（JSON 読み取り）に失敗しました。";
  }

  return "英語などの非日本語エラーが返されました。上記の原文の内容を確認してください。";
}

function extractUpstreamEnglishDetail(sanitized: string, fallbackStatus?: number): { detail: string; status?: number } | undefined {
  let match: RegExpExecArray | null;
  let last: { detail: string; status: number } | undefined;
  STATUS_COLON_RE.lastIndex = 0;
  while ((match = STATUS_COLON_RE.exec(sanitized)) !== null) {
    const tail = sanitized.slice(match.index + match[0].length).trim();
    const parsedStatus = Number(match[1]);
    if (tail && !containsJapanese(tail)) {
      last = { detail: tail, status: parsedStatus };
    }
  }
  if (last) return last;
  const mixed = MIXED_DETAIL_RE.exec(sanitized);
  const detail = mixed?.[2]?.trim();
  if (!detail || containsJapanese(detail)) return undefined;
  return { detail, status: fallbackStatus ?? extractHttpStatus(sanitized) };
}

/**
 * Keeps the original error message first, and appends a Japanese translation
 * whenever the message (or its upstream detail) is not already in Japanese.
 */
export function formatBilingualError(original: string, status?: number): string {
  const sanitized = sanitizeErrorMessage(original).trim();
  if (!sanitized) return original;
  if (sanitized.includes("\n日本語訳:")) return sanitized;

  // Fully Japanese message: no extra translation line needed.
  if (containsJapanese(sanitized)) {
    const extracted = extractUpstreamEnglishDetail(sanitized, status);
    if (!extracted) return sanitized;
    const translated = translateErrorDetailToJapanese(extracted.detail, status ?? extracted.status);
    return `${sanitized}\n日本語訳: ${translated}`;
  }

  const translated = translateErrorDetailToJapanese(sanitized, status ?? extractHttpStatus(sanitized));
  return `${sanitized}\n日本語訳: ${translated}`;
}

/** Produces structured Japanese troubleshooting info for a sanitized error. */
export function diagnoseErrorTroubleshooting(original: string, status?: number): ErrorTroubleshooting {
  const sanitized = sanitizeErrorMessage(original).trim();
  const effectiveStatus = status ?? extractHttpStatus(sanitized);
  const translation = containsJapanese(sanitized)
    ? (() => {
        const extracted = extractUpstreamEnglishDetail(sanitized, effectiveStatus);
        return extracted
          ? translateErrorDetailToJapanese(extracted.detail, status ?? extracted.status)
          : sanitized;
      })()
    : translateErrorDetailToJapanese(sanitized, effectiveStatus);

  if (effectiveStatus === 401 || /invalid[_ ]api[_ ]key|unauthorized|認証|有効期限/i.test(sanitized)) {
    return {
      category: "認証エラー",
      translation,
      causes: ["API キーが間違っている、または失効している", "デバイス認証セッションの期限が切れている"],
      actions: ["「OpenCode: 接続を管理」から再度サインインする", "「言語モデルの管理」で API キーを更新する", "「OpenCode: ヘルスチェックを実行」で状態を確認する"],
    };
  }
  if (effectiveStatus === 403 || /forbidden|permission denied|権限/i.test(sanitized)) {
    return {
      category: "権限・アクセスエラー",
      translation,
      causes: ["選択中の組織（org）にモデル利用権限がない", "API キーのスコープが不足している"],
      actions: ["「OpenCode Console: 接続を管理」→「Console の組織を切り替え」を確認する", "OpenCode Console 側でモデルとキーの権限設定を確認する"],
    };
  }
  if (effectiveStatus === 429 || /rate[_ ]limit|too many requests|quota|レート制限|利用枠/i.test(sanitized)) {
    return {
      category: "レート制限 / 利用枠",
      translation,
      causes: ["短時間に多数のリクエストが送信された", "プランのレート上限やクレジット残高に達した"],
      actions: ["数秒〜数分待ってから再試行する", "インライン補完が有効な場合はデバウンス時間（opencode.inlineSuggestionsDebounceMs）を増やす", "OpenCode Console で使用量・残高を確認する"],
    };
  }
  if (/maximum context length|context[_ ]length|prompt is too long|コンテキスト長/i.test(sanitized)) {
    return {
      category: "コンテキスト長超過",
      translation,
      causes: ["会話履歴・添付ファイル・ツール出力の合計がモデル上限を超えた"],
      actions: ["Copilot Chat で /compact を実行する", "モデル設定の「コンテキスト長」を小さく指定する", "新しいチャットセッションを開始する"],
    };
  }
  if (/timed? ?out|ETIMEDOUT|タイムアウト/i.test(sanitized) || effectiveStatus === 408 || effectiveStatus === 504) {
    return {
      category: "タイムアウト",
      translation,
      causes: ["モデル応答またはストリーミングに時間がかかりすぎた", "ネットワーク経路が不安定"],
      actions: ["`opencode.requestTimeoutSeconds` や `opencode.streamIdleTimeoutSeconds` を延ばす", "思考量（Thinking Effort）を低めに設定して再試行する"],
    };
  }
  if (/ENOTFOUND|ECONN|fetch failed|network|ネットワーク|証明書|SSL|TLS/i.test(sanitized)) {
    return {
      category: "ネットワーク接続エラー",
      translation,
      causes: ["インターネット接続または DNS が不安定", "プロキシやファイアウォールにより遮断されている"],
      actions: ["VS Code のプロキシ設定（http.proxy）を確認する", "「OpenCode: ヘルスチェックを実行」で到達性を確認する"],
    };
  }
  if ((effectiveStatus !== undefined && effectiveStatus >= 500) || /overloaded|unavailable|サーバー/i.test(sanitized)) {
    return {
      category: "サーバー側エラー",
      translation,
      causes: ["OpenCode ゲートウェイまたは上流プロバイダーの一時障害・高負荷"],
      actions: ["少し待ってから再試行する", "別のモデルやプロバイダー（Console / Go）に切り替える"],
    };
  }
  return {
    category: "その他のエラー",
    translation,
    causes: ["モデル固有の制約や予期しない応答形式"],
    actions: ["「OpenCode: モデル一覧を更新」を実行する", "管理メニューの「OpenCode のログを表示」で詳細を確認する", "「OpenCode: ヘルプを表示」でトラブルシューティングを参照する"],
  };
}

function statusDescriptionJa(status: number): string {
  if (status === 400) return "リクエストの内容が無効です";
  if (status === 401) return "認証に失敗しました";
  if (status === 402) return "課金またはクレジット残高の問題があります";
  if (status === 403) return "アクセス権限がありません";
  if (status === 404) return "リソースまたはモデルが見つかりません";
  if (status === 408) return "リクエストがタイムアウトしました";
  if (status === 409) return "リクエストが現在の状態と競合しています";
  if (status === 413) return "送信データが大きすぎます";
  if (status === 422) return "リクエストデータの形式が正しくありません";
  if (status === 429) return "レート制限を超過しました";
  if (status >= 500 && status <= 599) return "サーバー側でエラーが発生しました";
  return "サーバーからエラー応答が返されました";
}

/** Keeps the most recent sanitized error strictly in memory for diagnostics. */
export class LastErrorStore {
  private latest: RecordedError | undefined;

  record(source: string, error: unknown, model?: string, status?: number): RecordedError {
    const raw = error instanceof Error ? error.message : String(error);
    const sanitized = sanitizeErrorMessage(raw);
    const entry: RecordedError = {
      timestamp: Date.now(),
      source,
      message: sanitized,
      ...(model ? { model } : {}),
      ...(status ?? extractHttpStatus(sanitized) ? { status: status ?? extractHttpStatus(sanitized) } : {}),
    };
    this.latest = entry;
    return entry;
  }

  get(): RecordedError | undefined {
    return this.latest;
  }

  clear(): void {
    this.latest = undefined;
  }
}
