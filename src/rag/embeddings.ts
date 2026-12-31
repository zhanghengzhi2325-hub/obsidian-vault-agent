import {
  arrayBufferToBase64,
  requestJson,
  withTransientRetry,
  type RequestUrlFn,
} from "../providers/http";
import { normalizeGeminiBaseUrl } from "../providers/gemini";
import { normalizeOpenAIBaseUrl } from "../providers/openai";
import type { PluginSettings, ProviderKind } from "../types";

export interface EmbeddingItem {
  text: string;
  title?: string;
}

export interface EmbeddingDeps {
  requestUrlImpl?: RequestUrlFn;
  retryDelaysMs?: number[];
  signal?: AbortSignal;
}

export interface EmbeddingBatchResult {
  provider: ProviderKind;
  model: string;
  dimensions: number;
  vectors: number[][];
}

const GEMINI_BATCH_SIZE = 20;
const OPENAI_BATCH_SIZE = 24;

export function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (!norm || !Number.isFinite(norm)) {
    return vec.map(() => 0);
  }
  return vec.map((v) => v / norm);
}

/**
 * L2-normalizes and quantizes a float vector into compact little-endian Int16 base64
 * (~2 KB per 768-dim chunk instead of ~8-12 KB JSON float arrays).
 */
export function encodeNormalizedVector(vec: number[]): string {
  const normalized = l2Normalize(vec);
  const buffer = new ArrayBuffer(normalized.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < normalized.length; i++) {
    const clamped = Math.max(-1, Math.min(1, normalized[i]));
    view.setInt16(i * 2, Math.round(clamped * 32767), true);
  }
  return arrayBufferToBase64(buffer);
}

export function decodeNormalizedVector(b64: string): Float32Array {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dim = Math.floor(len / 2);
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    out[i] = view.getInt16(i * 2, true) / 32767;
  }
  return out;
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

export function resolveEmbeddingProvider(settings: PluginSettings): ProviderKind {
  const pref = settings.rag.embeddingProvider;
  if (pref === "gemini") return "gemini";
  if (pref === "openai-compatible") return "openai-compatible";
  if (settings.gemini.apiKey.trim()) return "gemini";
  if ((settings.rag.openaiEmbeddingApiKey || settings.openai.apiKey).trim()) {
    return "openai-compatible";
  }
  return "gemini";
}

export function getTargetEmbeddingSpec(settings: PluginSettings): {
  provider: ProviderKind;
  model: string;
  dimensions: number;
} {
  const provider = resolveEmbeddingProvider(settings);
  if (provider === "gemini") {
    return {
      provider: "gemini",
      model: settings.rag.geminiEmbeddingModel.trim() || "gemini-embedding-001",
      dimensions: settings.rag.embeddingDimensions || 768,
    };
  }
  return {
    provider: "openai-compatible",
    model: settings.rag.openaiEmbeddingModel.trim() || "text-embedding-3-small",
    dimensions: settings.rag.embeddingDimensions || 768,
  };
}

function formatEmbedding2Text(item: EmbeddingItem, kind: "document" | "query"): string {
  if (kind === "query") {
    return `task: question answering | query: ${item.text}`;
  }
  return `title: ${item.title?.trim() || "none"} | text: ${item.text}`;
}

export async function embedTextsWithSettings(
  settings: PluginSettings,
  items: EmbeddingItem[],
  kind: "document" | "query",
  deps: EmbeddingDeps = {}
): Promise<EmbeddingBatchResult> {
  if (items.length === 0) {
    const spec = getTargetEmbeddingSpec(settings);
    return { ...spec, vectors: [] };
  }

  const spec = getTargetEmbeddingSpec(settings);

  if (spec.provider === "gemini") {
    const apiKey = settings.gemini.apiKey.trim();
    if (!apiKey) {
      throw new Error("请先在设置中填写 Gemini API Key 以生成语义向量索引。");
    }
    const baseUrl = normalizeGeminiBaseUrl(settings.gemini.baseUrl);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    };
    const isEmbedding2 = spec.model.toLowerCase().includes("gemini-embedding-2");
    const vectors: number[][] = [];

    if (isEmbedding2) {
      // gemini-embedding-2 does not accept taskType and aggregates multi-part inputs,
      // so embed each item individually with task/title text prefixes.
      for (const item of items) {
        const res = await withTransientRetry(
          () =>
            requestJson<{ embedding?: { values?: number[] } }>({
              url: `${baseUrl}/v1beta/models/${spec.model}:embedContent`,
              method: "POST",
              headers,
              body: JSON.stringify({
                model: `models/${spec.model}`,
                content: {
                  parts: [{ text: formatEmbedding2Text(item, kind) }],
                },
                outputDimensionality: spec.dimensions,
              }),
              requestUrlImpl: deps.requestUrlImpl,
            }),
          { signal: deps.signal, delaysMs: deps.retryDelaysMs }
        );
        const raw = res.embedding?.values;
        if (!Array.isArray(raw) || raw.length === 0) {
          throw new Error(`Gemini Embedding (${spec.model}) 未返回有效向量。`);
        }
        vectors.push(l2Normalize(raw));
      }
    } else if (items.length === 1) {
      const item = items[0];
      const body: Record<string, unknown> = {
        model: `models/${spec.model}`,
        content: { parts: [{ text: item.text }] },
        taskType: kind === "query" ? "QUESTION_ANSWERING" : "RETRIEVAL_DOCUMENT",
        outputDimensionality: spec.dimensions,
      };
      if (kind === "document" && item.title) {
        body.title = item.title;
      }
      const res = await withTransientRetry(
        () =>
          requestJson<{ embedding?: { values?: number[] } }>({
            url: `${baseUrl}/v1beta/models/${spec.model}:embedContent`,
            method: "POST",
            headers,
            body: JSON.stringify(body),
            requestUrlImpl: deps.requestUrlImpl,
          }),
        { signal: deps.signal, delaysMs: deps.retryDelaysMs }
      );
      const raw = res.embedding?.values;
      if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(`Gemini Embedding (${spec.model}) 未返回有效向量。`);
      }
      vectors.push(l2Normalize(raw));
    } else {
      for (let i = 0; i < items.length; i += GEMINI_BATCH_SIZE) {
        const batch = items.slice(i, i + GEMINI_BATCH_SIZE);
        const requests = batch.map((item) => {
          const req: Record<string, unknown> = {
            model: `models/${spec.model}`,
            content: { parts: [{ text: item.text }] },
            taskType: kind === "query" ? "QUESTION_ANSWERING" : "RETRIEVAL_DOCUMENT",
            outputDimensionality: spec.dimensions,
          };
          if (kind === "document" && item.title) {
            req.title = item.title;
          }
          return req;
        });
        const res = await withTransientRetry(
          () =>
            requestJson<{ embeddings?: Array<{ values?: number[] }> }>({
              url: `${baseUrl}/v1beta/models/${spec.model}:batchEmbedContents`,
              method: "POST",
              headers,
              body: JSON.stringify({ requests }),
              requestUrlImpl: deps.requestUrlImpl,
            }),
          { signal: deps.signal, delaysMs: deps.retryDelaysMs }
        );
        const embeddings = res.embeddings ?? [];
        if (embeddings.length !== batch.length) {
          throw new Error(
            `Gemini batchEmbedContents 返回数量不匹配（期望 ${batch.length}，收到 ${embeddings.length}）。`
          );
        }
        for (const emb of embeddings) {
          if (!Array.isArray(emb.values) || emb.values.length === 0) {
            throw new Error(`Gemini Embedding (${spec.model}) 返回了空向量。`);
          }
          vectors.push(l2Normalize(emb.values));
        }
      }
    }

    return {
      provider: spec.provider,
      model: spec.model,
      dimensions: vectors[0]?.length ?? spec.dimensions,
      vectors,
    };
  }

  // OpenAI-compatible path
  const apiKey = (settings.rag.openaiEmbeddingApiKey || settings.openai.apiKey).trim();
  if (!apiKey) {
    throw new Error("请先在设置中填写 OpenAI 兼容 API Key（或独立向量 API Key）。");
  }
  const baseUrl = normalizeOpenAIBaseUrl(
    settings.rag.openaiEmbeddingBaseUrl || settings.openai.baseUrl
  );
  const vectors: number[][] = [];

  for (let i = 0; i < items.length; i += OPENAI_BATCH_SIZE) {
    const batch = items.slice(i, i + OPENAI_BATCH_SIZE);
    const res = await withTransientRetry(
      () =>
        requestJson<{ data?: Array<{ index?: number; embedding?: number[] }> }>({
          url: `${baseUrl}/embeddings`,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: spec.model,
            input: batch.map((it) => it.text),
          }),
          requestUrlImpl: deps.requestUrlImpl,
        }),
      { signal: deps.signal, delaysMs: deps.retryDelaysMs }
    );
    const sorted = [...(res.data ?? [])].sort(
      (a, b) => (a.index ?? 0) - (b.index ?? 0)
    );
    if (sorted.length !== batch.length) {
      throw new Error(
        `OpenAI 兼容向量接口返回数量不匹配（期望 ${batch.length}，收到 ${sorted.length}）。`
      );
    }
    for (const row of sorted) {
      if (!Array.isArray(row.embedding) || row.embedding.length === 0) {
        throw new Error(`OpenAI 兼容向量接口 (${spec.model}) 返回了空向量。`);
      }
      vectors.push(l2Normalize(row.embedding));
    }
  }

  return {
    provider: spec.provider,
    model: spec.model,
    dimensions: vectors[0]?.length ?? spec.dimensions,
    vectors,
  };
}
