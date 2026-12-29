import * as vscode from "vscode";

export function buildHelpDocument(version?: string): string {
  const heading = version
    ? `# OpenCode Bridge for Copilot Chat ヘルプ (v${version})`
    : "# OpenCode Bridge for Copilot Chat ヘルプ";

  return [
    heading,
    "",
    "OpenCode Console および OpenCode Go に登録されたモデルを、GitHub Copilot Chat のモデル選択画面からそのまま使うための拡張機能です。",
    "",
    "## クイックスタート",
    "",
    "1. Copilot Chat のモデル選択画面から **言語モデルの管理（Manage Language Models）** → **モデルを追加（Add Models）** を開きます。",
    "2. **OpenCode Console** または **OpenCode Go** を選び、接続名を入力します。",
    "3. 認証方法は次の 2 通りから選べます。",
    "   - **サービスアカウント API キー**: フォームの API キー欄にキーを直接貼り付けます（VS Code のシークレット領域に保存されます）。",
    "   - **デバイスコード認証（Console アカウント）**: コマンドパレットから `OpenCode: Console アカウントを追加` を実行してプロファイル ID（例: `default`、`personal`、`work`）でサインインし、API キー欄は空のまま同じプロファイル ID を指定します。",
    "4. 追加後に使いたいモデルを有効化すると、チャットで利用できます。",
    "",
    "## Console に登録した全モデルの利用",
    "",
    "- 認証済みの Console エントリー（API キー・デバイスコード認証の両方）は、`https://opencode.ai/console/api/v1/models` から登録済みの全プロバイダー（`opencode`、`opencode-go`、`console-*` のカスタム接続）を取得します。",
    "- 旧 Console サーバーで `/api/v1/models` が `404` を返した場合は、自動的に `/api/config` へフォールバックします。",
    "- 複数のプロバイダー間でモデル ID が重複する場合は、`<プロバイダーID>/<モデルID>` の形式で区別して表示されます。",
    "- 設定 `opencode.freeOnly`（既定: `true`）は、`opencode` の従量課金モデルにのみ適用されます。カスタム接続（`console-*`）や `opencode-go` のモデルは非表示になりません。",
    "",
    "## 主なコマンド",
    "",
    "| コマンド | 内容 |",
    "| --- | --- |",
    "| `OpenCode: ヘルプを表示` | このヘルプガイドを表示します |",
    "| `OpenCode: 接続を管理` | 既定プロバイダーの接続・使用量・テスト・サインアウトを管理します |",
    "| `OpenCode Console: 接続を管理` | Console の接続・組織切替・プロファイル管理を行います |",
    "| `OpenCode Go: 接続を管理` | Go の接続・テスト・モデル更新を行います |",
    "| `OpenCode: Console アカウントを追加` | デバイスコード認証で名前付き Console アカウントを追加します |",
    "| `OpenCode: 使用量・管理対象の Console プロファイルを選択` | 使用量表示や管理コマンドの対象プロファイルを切り替えます |",
    "| `OpenCode: モデル一覧を更新（アクティブな Console プロファイル）` | モデルカタログを再取得します |",
    "| `OpenCode: 接続テスト（アクティブな Console プロファイル）` | モデル取得とテスト推論を実行します |",
    "| `OpenCode: 使用量を表示` | ローカル集計されたトークン使用量を確認します |",
    "| `OpenCode: 診断情報を表示` | プロファイル・モデル数・ジャーナル等の診断レポートを開きます |",
    "| `OpenCode: インライン補完モデルを設定` | 実験的なゴーストテキスト補完に使うモデルを選びます |",
    "",
    "## 思考（Thinking）とコンテキスト上限",
    "",
    "- 推論対応モデルはモデル選択画面に **思考** / **思考量** メニューを表示します（Qwen 系は **思考予算** も設定可能です）。",
    "- 設定画面の `opencode.thinking.*` でモデルファミリーごとの既定値を指定できます。モデルごとの選択が優先されます。",
    "- **コンテキスト長** を `64K` / `128K` / `200K` に設定すると、上限を超えた古い会話履歴を自動トリミングして送信します。",
    "",
    "## インライン補完（実験的）",
    "",
    "- 既定では無効です。`opencode.inlineSuggestions` を有効にすると、入力中にゴーストテキスト補完を行います。",
    "- 思考を無効化できる高速モデル（例: Go の `qwen3.7-plus`、Console の `qwen3.6-plus`）を推奨します。",
    "- `opencode.inlineSuggestionsChatInput` を有効にしない限り、チャット入力欄では補完しません。",
    "",
    "## トラブルシューティング",
    "",
    "- **モデルが表示されない**: `OpenCode: モデル一覧を更新` を実行し、`opencode.freeOnly` が有料モデルを隠していないか確認してください。Console で無効化（`disabled`）されたモデルは除外されます。",
    "- **認証エラー（401）**: デバイスコード認証は自動で 1 回トークンを更新して再試行します。解決しない場合は再度サインインするか、API キーを更新してください。",
    "- **リクエストが途中で止まる**: `opencode.requestTimeoutSeconds` や `opencode.streamIdleTimeoutSeconds` を調整してください。",
    "- **詳しい状況を確認したい**: `OpenCode: 診断情報を表示` と、管理メニューの **OpenCode のログを表示** を確認してください。`opencode.debugLogging` を有効にすると、秘密情報を含まない通信メタデータを出力できます。",
    "",
    "## セキュリティとプライバシー",
    "",
    "- デバイス認証のセッション（アクセストークン・リフレッシュトークン）は VS Code の `SecretStorage` にのみ保存されます。",
    "- サービスアカウント API キーは VS Code のプロバイダー設定に保管され、拡張機能側では保存・ログ出力しません。",
    "- プロンプト、応答本文、認証トークンは出力ログに記録されません。",
    "",
  ].join("\n");
}

export async function showHelp(version?: string): Promise<void> {
  const document = await vscode.workspace.openTextDocument({
    content: buildHelpDocument(version),
    language: "markdown",
  });
  await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
}
