<p align="center">
  <img src="https://raw.githubusercontent.com/grikomsn/opencode-copilot-chat/main/assets/cover.jpg" alt="OpenCode と GitHub Copilot" width="960">
</p>

<h1 align="center">OpenCode Bridge for Copilot Chat（日本語版）</h1>

<p align="center">Visual Studio Code の GitHub Copilot Chat モデルピッカーから、OpenCode Console および OpenCode Go のモデルを直接利用できます。</p>

<p align="center">
  <a href="https://github.com/grikomsn/opencode-copilot-chat/releases/latest"><img src="https://img.shields.io/github/v/release/grikomsn/opencode-copilot-chat?style=flat-square&logo=github&label=Release" alt="最新リリース"></a>
  <a href="https://github.com/grikomsn/opencode-copilot-chat/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/grikomsn/opencode-copilot-chat/ci.yml?branch=main&style=flat-square&label=CI" alt="CI ステータス"></a>
  <a href="https://github.com/grikomsn/opencode-copilot-chat/blob/main/LICENSE"><img src="https://img.shields.io/github/license/grikomsn/opencode-copilot-chat?style=flat-square" alt="MIT ライセンス"></a>
</p>

ローカルプロキシを使わず、VS Code ネイティブの `LanguageModelChatProvider` として Console と Go を別々のプロバイダーグループで登録し、応答を Copilot Chat へ直接ストリーミングします。VS Code 1.125 以降の組み込み「言語モデルの管理」UI に対応しており、提案中（proposed）API は使用していません。

## 主な特徴

- **OpenCode Console / Go を分離して登録**：用途やアカウントごとに使い分け可能
- **`/console/api/v1/models` に対応**：認証済みの Console エントリ（API キー / デバイス認証）で、Console に登録されたすべてのプロバイダー（`opencode`・`opencode-go`・カスタムの `console-*` 接続）のモデルを取得して利用可能
- **重複モデル ID の自動識別**：複数プロバイダー間で同じモデル ID がある場合は `<providerId>/<modelId>` 形式で自動的に区別
- **安全な認証管理**：API キーは VS Code の各プロバイダーエントリに保持され、拡張機能が管理するのはデバイスコード認証のセッション（SecretStorage）のみ
- **共通アカウント利用**：1 つのデバイス認証アカウントで Console と Go の両方に対応
- **models.dev メタデータ補完**：認証情報ごとにモデルを取得し、最大 6 時間キャッシュされたメタデータで詳細情報を補完
- **ストリーミング＆ツール対応**：テキスト・思考プロセス（Reasoning）・画像入力・エージェントモードのツール呼び出しに対応（並列ツール呼び出しの引数と ID を保持）
- **モデル別の思考・コンテキスト制御**：思考の強さ（Thinking Effort）、Qwen 思考バジェット、コンテキスト上限をモデルごとに設定可能
- **モデル選択アイコン（ライト / ダーク対応）**：VS Code のテーマに合わせて公式の OpenCode ライト・ダークアイコンを表示
- **エラー応答の原文＋日本語訳表示**：英語などの非日本語エラーが返った場合、原文の直後に日本語訳を併記し、原因・対処法を確認可能
- **便利な管理・分析ツール**：モデルカタログ検索/比較、お気に入り固定・非表示管理、思考プリセット一括切替、トークン料金試算（USD/JPY）、モデル別使用量レポート、ヘルスチェック、直近エラー詳細、キャッシュ安全削除
- **リトライ＆使用量トラッキング**：一時エラー時の自動リトライ、コンテキストに応じたトークン上限調整、エントリ別・モデル別のトークン使用量記録とシークレットを隠した診断情報

## クイックスタート

1. VS Code 1.125 以降と GitHub Copilot Chat を準備し、Marketplace から [OpenCode Bridge for Copilot Chat](https://marketplace.visualstudio.com/items?itemName=grikomsn.opencode-bridge-for-copilot-chat) をインストールするか、以下を実行します。
   ```bash
   code --install-extension grikomsn.opencode-bridge-for-copilot-chat
   ```
   手動インストールの場合は [GitHub Releases](https://github.com/grikomsn/opencode-copilot-chat/releases/latest) または **Nightly** プレリリースから `.vsix` を取得し、`code --install-extension ./opencode-bridge-for-copilot-chat-nightly.vsix --force` を実行します（VS Code の拡張機能ビュー右上 `...` → **VSIX からのインストール...** からも導入できます）。
2. **API キーで使う場合**：コマンドパレット等から **言語モデルの管理** → **モデルの追加** を開き、Console または Go を選んで名前と API キーを入力します。
3. **デバイス認証で使う場合**：**OpenCode: Console アカウントを追加** を実行してプロファイル ID を作成し、**言語モデルの管理** で同じプロファイル ID を指定（API キーは空欄）してエントリを追加します。
4. **ヘルプを開く**：使い方がわからない場合は、コマンドパレットから **OpenCode: ヘルプを表示** を実行するか、ステータスバーの使用量メニュー・接続管理メニューの「ヘルプを表示」から日本語ヘルプガイドを開けます。

### モデル一覧と `opencode.freeOnly` の挙動

- 認証済みの Console API キーおよびデバイス認証セッションは `https://opencode.ai/console/api/v1/models` からモデルを取得し、Console に登録済みの全プロバイダーのモデルを利用できます（古い Console サーバーでは 404 時に `/api/config` へ自動フォールバックします）。
- `opencode.freeOnly`（既定: `true`）は、OpenCode 従量課金（`opencode`）の無料モデル絞り込みにのみ適用されます。カスタム Console 接続（`console-*`）および Go（`opencode-go`）のモデルは引き続き表示されます。
- 未認証のフォールバック時は公開の `https://opencode.ai/inference/v1/models` を参照し、推論リクエスト本体は引き続き `https://opencode.ai/inference/*` を使用します。

## 旧拡張機能からの移行

v1.0.0 以降は新しい拡張機能 ID `grikomsn.opencode-bridge-for-copilot-chat` を使用しています。重複を避けるため、旧版の `grikomsn.opencode-bridge-copilot-chat` は無効化またはアンインストールしてください。SecretStorage と使用量データは別管理となるため、再度サインインまたは API キーを入力してください。既存の `opencode.*` ワークスペース設定名はそのまま引き継がれます。

## コンテキスト上限について

コンテキストのトークン数は推定値です（ツール結果・ツール引数・思考内容・画像入力を含めて計算されます）。サーバー側からコンテキスト超過エラーが返った場合は、Copilot Chat で `/compact` を実行するか、添付ファイル・ツール出力を減らすか、新しいチャットを開始してください。

## ドキュメント

- [セットアップ・コマンド・設定・トラブルシューティング (docs/setup.md)](https://github.com/grikomsn/opencode-copilot-chat/blob/main/docs/setup.md)
- [モデル一覧と料金 (docs/models.md)](https://github.com/grikomsn/opencode-copilot-chat/blob/main/docs/models.md)
- [認証情報の扱いとセキュリティ (docs/security.md)](https://github.com/grikomsn/opencode-copilot-chat/blob/main/docs/security.md)
- [開発・リリース手順 (docs/development.md)](https://github.com/grikomsn/opencode-copilot-chat/blob/main/docs/development.md)

> **開発時の注意**：このリポジトリは `src/kit/` に git サブモジュール（`copilot-chat-kit`）を含みます。ローカルでテスト・ビルドする場合は `git submodule update --init && npm ci && npm test` を実行してください。

## 関連プロジェクト

- [Codex Bridge for Copilot Chat](https://github.com/grikomsn/openai-oauth-copilot-chat)
- [Grok for GitHub Copilot Chat](https://github.com/grikomsn/grok-copilot-chat)
- [Ollama Cloud for GitHub Copilot Chat](https://github.com/grikomsn/ollama-cloud-copilot-chat)
- [Poolside for GitHub Copilot Chat](https://github.com/grikomsn/poolside-copilot-chat)

非公式プロジェクトであり、OpenCode・GitHub・Microsoft とは提携していません。OpenCode アカウントの上限・料金が適用されます。[MIT](LICENSE) ライセンスで提供されています。
