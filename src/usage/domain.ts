export interface UsageTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface OpenCodeUsageSnapshot {
  updatedAt?: number;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  tracked?: UsageTotals;
  byModel?: Record<string, UsageTotals>;
}

export function usageFromPayload(payload: Record<string, unknown>, model: string, updatedAt = Date.now()): OpenCodeUsageSnapshot {
  const inputTokens = number(payload.prompt_tokens) ?? number(payload.input_tokens) ?? number(payload.promptTokenCount);
  const outputTokens = number(payload.completion_tokens) ?? number(payload.output_tokens) ?? number(payload.candidatesTokenCount);
  const totalTokens = number(payload.total_tokens) ?? number(payload.totalTokenCount) ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  return { updatedAt, model, ...(inputTokens === undefined ? {} : { inputTokens }), ...(outputTokens === undefined ? {} : { outputTokens }), ...(totalTokens === undefined ? {} : { totalTokens }) };
}

export function recordRequestUsage(
  current: OpenCodeUsageSnapshot,
  request: OpenCodeUsageSnapshot,
): OpenCodeUsageSnapshot {
  if (request.inputTokens === undefined && request.outputTokens === undefined && request.totalTokens === undefined) {
    return { ...current, ...request };
  }
  const inputDelta = request.inputTokens ?? 0;
  const outputDelta = request.outputTokens ?? 0;
  const totalDelta = request.totalTokens ?? 0;
  const modelKey = request.model?.trim();
  const byModel = modelKey
    ? {
        ...(current.byModel ?? {}),
        [modelKey]: {
          requests: (current.byModel?.[modelKey]?.requests ?? 0) + 1,
          inputTokens: (current.byModel?.[modelKey]?.inputTokens ?? 0) + inputDelta,
          outputTokens: (current.byModel?.[modelKey]?.outputTokens ?? 0) + outputDelta,
          totalTokens: (current.byModel?.[modelKey]?.totalTokens ?? 0) + totalDelta,
        },
      }
    : current.byModel;
  return {
    ...current,
    ...request,
    tracked: {
      requests: (current.tracked?.requests ?? 0) + 1,
      inputTokens: (current.tracked?.inputTokens ?? 0) + inputDelta,
      outputTokens: (current.tracked?.outputTokens ?? 0) + outputDelta,
      totalTokens: (current.tracked?.totalTokens ?? 0) + totalDelta,
    },
    ...(byModel ? { byModel } : {}),
  };
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
