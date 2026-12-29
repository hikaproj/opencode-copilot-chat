import * as vscode from "vscode";
import { isAutoModelId } from "../models/auto";
import type { OpenCodeModel } from "../models/catalog";
import { normalizeModelIdList, THINKING_PRESETS, toggleModelIdInList } from "../models/preferences";
import { openCodeModelCost } from "../models/pricing";
import type { OpenCodeProvider } from "../provider";
import type { OpenCodeMode } from "../transport/protocol";
import { estimateModelCost, formatJpy, formatUsd } from "../usage/report";

export type ProviderMap = Readonly<Record<OpenCodeMode, OpenCodeProvider>>;

interface ModelEntry {
  readonly mode: OpenCodeMode;
  readonly model: OpenCodeModel;
}

function collectModels(providers: ProviderMap): ModelEntry[] {
  const entries: ModelEntry[] = [];
  for (const mode of ["console", "go"] as const) {
    for (const model of providers[mode].getCachedModels()) {
      if (isAutoModelId(model.id)) continue;
      entries.push({ mode, model });
    }
  }
  return entries;
}

function jpyRate(): number {
  const value = vscode.workspace.getConfiguration("opencode").get<number>("jpyPerUsd", 150);
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 150;
}

function capabilityTags(model: OpenCodeModel): string[] {
  const tags: string[] = [];
  if (model.reasoning) tags.push("思考");
  if (model.imageInput) tags.push("画像");
  if (model.toolCalling) tags.push("ツール");
  return tags;
}

function formatPriceSummary(model: OpenCodeModel): string {
  const cost = openCodeModelCost(model.rawModelId, model.cost);
  if (!cost) return "単価不明";
  if (cost.input === 0 && cost.output === 0) return "無料";
  return `入力 $${cost.input} / 出力 $${cost.output} (/1M)`;
}

export async function browseModels(providers: ProviderMap): Promise<void> {
  const config = vscode.workspace.getConfiguration("opencode");
  const favorites = normalizeModelIdList(config.get("favoriteModels", []));
  const hidden = normalizeModelIdList(config.get("hiddenModels", []));
  const entries = collectModels(providers);
  if (!entries.length) {
    const action = await vscode.window.showInformationMessage(
      "キャッシュ済みのモデル情報がまだありません。モデル一覧を更新するか、チャットで一度モデルを読み込んでください。",
      "モデル一覧を更新",
    );
    if (action === "モデル一覧を更新") await vscode.commands.executeCommand("opencodeCopilot.refreshModels");
    return;
  }

  const picked = await vscode.window.showQuickPick(
    entries.map(({ mode, model }) => {
      const isFav = favorites.includes(model.id) || favorites.includes(model.rawModelId);
      const isHidden = hidden.includes(model.id) || hidden.includes(model.rawModelId);
      const tags = capabilityTags(model).join("・") || "テキスト";
      return {
        label: `${isFav ? "$(star-full) " : ""}${isHidden ? "$(eye-closed) " : ""}${model.name}`,
        description: `${mode === "go" ? "Go" : "Console"} · ${model.providerId} · ${model.id}`,
        detail: `コンテキスト ${(model.contextLength).toLocaleString("ja-JP")} / 最大出力 ${model.maxOutputTokens.toLocaleString("ja-JP")} · ${formatPriceSummary(model)} · ${tags} · ${model.endpoint}${isHidden ? "（非表示中）" : ""}`,
        entry: { mode, model },
      };
    }),
    {
      title: `OpenCode — モデルカタログを検索・比較（${entries.length} 件）`,
      placeHolder: "モデル名・プロバイダー ID・機能（思考/画像/ツール）・プロトコルで絞り込み",
      matchOnDescription: true,
      matchOnDetail: true,
    },
  );
  if (!picked) return;
  const { mode, model } = picked.entry;
  const isFav = favorites.includes(model.id) || favorites.includes(model.rawModelId);
  const isHidden = hidden.includes(model.id) || hidden.includes(model.rawModelId);
  const action = await vscode.window.showQuickPick([
    { label: "$(file-text) 詳細シートを Markdown で開く", id: "detail" },
    { label: "$(copy) モデル ID をコピー", description: model.id, id: "copy" },
    { label: isFav ? "$(star-empty) お気に入りから外す" : "$(star-full) お気に入りに追加", id: "fav" },
    { label: isHidden ? "$(eye) 非表示を解除" : "$(eye-closed) ピッカーから非表示にする", id: "hide" },
    { label: "$(calculator) このモデルで料金を試算", id: "cost" },
  ], { title: `${model.name}（${model.id}）` });
  if (!action) return;

  if (action.id === "detail") {
    const markdown = buildModelDetailMarkdown(mode, model, isFav, isHidden, jpyRate());
    const doc = await vscode.workspace.openTextDocument({ content: markdown, language: "markdown" });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
  } else if (action.id === "copy") {
    await vscode.env.clipboard.writeText(model.id);
    void vscode.window.showInformationMessage(`モデル ID「${model.id}」をクリップボードにコピーしました。`);
  } else if (action.id === "fav") {
    const key = model.id;
    const { next, added } = toggleModelIdInList(favorites, key);
    await config.update("favoriteModels", next, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(`「${model.name}」を${added ? "お気に入りに追加" : "お気に入りから解除"}しました。`);
  } else if (action.id === "hide") {
    const key = model.id;
    const { next, added } = toggleModelIdInList(hidden, key);
    await config.update("hiddenModels", next, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(`「${model.name}」を${added ? "非表示に設定" : "表示状態に戻"}しました。`);
  } else if (action.id === "cost") {
    await estimateCost(providers, model);
  }
}

export function buildModelDetailMarkdown(
  mode: OpenCodeMode,
  model: OpenCodeModel,
  isFav: boolean,
  isHidden: boolean,
  rate: number,
): string {
  const cost = openCodeModelCost(model.rawModelId, model.cost);
  const tags = capabilityTags(model);
  const lines = [
    `# ${model.name}`,
    "",
    `- **モデル ID**: \`${model.id}\`（実 ID: \`${model.rawModelId}\`）`,
    `- **ゲートウェイ / プロバイダー**: OpenCode ${mode === "go" ? "Go" : "Console"} / ${model.providerName ? `${model.providerName} (\`${model.providerId}\`)` : `\`${model.providerId}\``}`,
    `- **ファミリー**: \`${model.family}\``,
    `- **プロトコル**: \`${model.endpoint}\``,
    `- **ベース URL**: \`${model.baseUrl}\``,
    `- **対応機能**: ${tags.length ? tags.join(" / ") : "テキストのみ"}`,
    `- **コンテキスト長**: ${model.contextLength.toLocaleString("ja-JP")} トークン${model.maxInputTokens ? `（最大入力 ${model.maxInputTokens.toLocaleString("ja-JP")}）` : ""}`,
    `- **最大出力トークン**: ${model.maxOutputTokens.toLocaleString("ja-JP")} トークン`,
    `- **ステータス**: ${isFav ? "★ お気に入り" : "通常"} / ${isHidden ? "非表示" : "表示中"}`,
    "",
    "## 料金目安（100 万トークンあたり）",
    "",
  ];
  if (!cost) {
    lines.push("単価情報は公開されていません。");
  } else {
    lines.push(
      `- 入力: ${formatUsd(cost.input)}（約 ${formatJpy(cost.input * rate)}）`,
      `- 出力: ${formatUsd(cost.output)}（約 ${formatJpy(cost.output * rate)}）`,
      ...(cost.cacheRead !== undefined ? [`- キャッシュ読取: ${formatUsd(cost.cacheRead)}（約 ${formatJpy(cost.cacheRead * rate)}）`] : []),
      "",
      "### サンプル試算（1 USD = ¥" + rate.toLocaleString("ja-JP") + "）",
      "",
      "| 規模（入力 / 出力） | 推定 USD | 推定 JPY |",
      "| --- | ---: | ---: |",
      ...[
        ["軽量（2,000 / 500）", 2_000, 500],
        ["標準（10,000 / 2,000）", 10_000, 2_000],
        ["大規模（100,000 / 8,000）", 100_000, 8_000],
      ].map(([label, inp, out]) => {
        const est = estimateModelCost(cost, Number(inp), Number(out), 0, rate);
        return `| ${label} | ${formatUsd(est.totalUsd)} | ${formatJpy(est.totalJpy)} |`;
      }),
    );
  }
  if (model.reasoningOptions?.length) {
    lines.push("", "## 思考オプション", "", ...model.reasoningOptions.map((opt) => `- \`${opt.type ?? "unknown"}\`${opt.values ? `: ${opt.values.join(", ")}` : ""}${opt.max ? `（最大 ${opt.max.toLocaleString("ja-JP")}）` : ""}`));
  }
  return lines.join("\n");
}

export async function manageModelVisibility(providers: ProviderMap): Promise<void> {
  const modePick = await vscode.window.showQuickPick([
    { label: "$(star-full) お気に入りモデルを選択（先頭に固定）", id: "favorites" },
    { label: "$(eye-closed) 非表示にするモデルを選択", id: "hidden" },
  ], { title: "OpenCode — モデルのお気に入り・非表示を管理" });
  if (!modePick) return;

  const config = vscode.workspace.getConfiguration("opencode");
  const settingKey = modePick.id === "favorites" ? "favoriteModels" : "hiddenModels";
  const current = normalizeModelIdList(config.get(settingKey, []));
  const entries = collectModels(providers);
  const allIds = new Map<string, string>();
  for (const { mode, model } of entries) {
    allIds.set(model.id, `${model.name} · ${mode === "go" ? "Go" : "Console"} · ${model.providerId}`);
  }
  for (const id of current) {
    if (!allIds.has(id)) allIds.set(id, "（現在キャッシュ外のモデル ID）");
  }
  if (!allIds.size) {
    void vscode.window.showInformationMessage("対象となるモデルがありません。先にモデル一覧を更新してください。");
    return;
  }
  const picked = await vscode.window.showQuickPick(
    [...allIds.entries()].map(([id, description]) => ({
      label: id,
      description,
      picked: current.includes(id),
    })),
    {
      title: modePick.id === "favorites" ? "お気に入りモデル（複数選択可）" : "非表示にするモデル（複数選択可）",
      canPickMany: true,
      matchOnDescription: true,
    },
  );
  if (!picked) return;
  await config.update(settingKey, picked.map((item) => item.label), vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(
    modePick.id === "favorites"
      ? `お気に入りモデルを更新しました（${picked.length} 件）。`
      : `非表示モデルを更新しました（${picked.length} 件）。`,
  );
}

export async function estimateCost(providers: ProviderMap, preselected?: OpenCodeModel): Promise<void> {
  const rate = jpyRate();
  let model = preselected;
  if (!model) {
    const entries = collectModels(providers).filter(({ model: item }) => Boolean(openCodeModelCost(item.rawModelId, item.cost)));
    if (!entries.length) {
      void vscode.window.showInformationMessage("料金データがあるモデルがキャッシュされていません。先にモデル一覧を更新してください。");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      entries.map(({ mode, model: item }) => ({
        label: item.name,
        description: `${mode === "go" ? "Go" : "Console"} · ${formatPriceSummary(item)}`,
        model: item,
      })),
      { title: "料金を試算するモデルを選択", matchOnDescription: true },
    );
    if (!picked) return;
    model = picked.model;
  }
  const cost = openCodeModelCost(model.rawModelId, model.cost);
  if (!cost) {
    void vscode.window.showInformationMessage(`「${model.name}」の単価情報がありません。`);
    return;
  }

  const preset = await vscode.window.showQuickPick([
    { label: "軽量チャット（1 回）", description: "入力 2,000 / 出力 500", input: 2_000, output: 500, cache: 0 },
    { label: "標準エージェント作業（1 回）", description: "入力 20,000 / 出力 4,000", input: 20_000, output: 4_000, cache: 0 },
    { label: "長文・リファクタリング（1 回）", description: "入力 100,000 / 出力 12,000", input: 100_000, output: 12_000, cache: 0 },
    { label: "キャッシュ活用（入力 100K 中 80K キャッシュ）", description: "入力 20,000 / キャッシュ 80,000 / 出力 4,000", input: 20_000, output: 4_000, cache: 80_000 },
    { label: "$(pencil) カスタムのトークン数を入力…", description: "入力・出力トークンを直接指定", input: -1, output: -1, cache: 0 },
  ], { title: `${model.name} — 試算サイズを選択` });
  if (!preset) return;

  let inputTokens = preset.input;
  let outputTokens = preset.output;
  let cacheTokens = preset.cache;
  if (inputTokens < 0) {
    const inp = await vscode.window.showInputBox({
      title: "入力トークン数",
      value: "10000",
      validateInput: (v) => (/^\d+$/.test(v.trim()) ? undefined : "0 以上の整数を入力してください"),
    });
    if (inp === undefined) return;
    const out = await vscode.window.showInputBox({
      title: "出力トークン数",
      value: "2000",
      validateInput: (v) => (/^\d+$/.test(v.trim()) ? undefined : "0 以上の整数を入力してください"),
    });
    if (out === undefined) return;
    inputTokens = Number(inp.trim());
    outputTokens = Number(out.trim());
    cacheTokens = 0;
  }
  const est = estimateModelCost(cost, inputTokens, outputTokens, cacheTokens, rate);
  const summary = `${model.name}: ${formatUsd(est.totalUsd)}（約 ${formatJpy(est.totalJpy)}） — 入力 ${formatUsd(est.inputUsd)} / 出力 ${formatUsd(est.outputUsd)}${cacheTokens ? ` / キャッシュ ${formatUsd(est.cacheReadUsd)}` : ""}`;
  const action = await vscode.window.showInformationMessage(summary, "結果をコピー");
  if (action === "結果をコピー") await vscode.env.clipboard.writeText(summary);
}

export async function setThinkingPreset(): Promise<void> {
  const picked = await vscode.window.showQuickPick(
    THINKING_PRESETS.map((preset) => ({
      label: preset.label,
      description: preset.description,
      detail: preset.detail,
      preset,
    })),
    { title: "OpenCode — 思考（Thinking）プリセットを切り替え" },
  );
  if (!picked) return;
  const config = vscode.workspace.getConfiguration("opencode");
  for (const [key, value] of Object.entries(picked.preset.settings)) {
    await config.update(key, value, vscode.ConfigurationTarget.Global);
  }
  void vscode.window.showInformationMessage(`OpenCode の思考プリセットを「${picked.preset.description}」に更新しました。`);
}
