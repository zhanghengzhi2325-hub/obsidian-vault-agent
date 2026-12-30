import {
  arrayBufferToBase64,
  CorsOrNetworkError,
  getHeaderCaseInsensitive,
  isRetryableHttpError,
  requestJson,
  requestRaw,
  streamSSE,
  withTransientRetry,
  type RequestUrlFn,
} from "./http";
import { normalizeGeminiAudioMime } from "../audio/mime";
import type {
  ChatMessage,
  ChatProvider,
  ChatTurnResult,
  GeminiSettings,
  GeminiThinkingLevel,
  GeminiTranscribeMode,
  NetworkSettings,
  StreamCallbacks,
  TokenUsage,
  ToolCall,
  ToolDefinition,
  TranscriptionResult,
} from "../types";

export const GEMINI_API_REVISION = "2026-05-20";
const INLINE_AUDIO_LIMIT_BYTES = 15 * 1024 * 1024;
const BACKGROUND_AUDIO_THRESHOLD_BYTES = 40 * 1024 * 1024;
const POLL_INTERVAL_MS = 5000;

export function normalizeGeminiBaseUrl(rawBaseUrl: string): string {
  let url = (rawBaseUrl || "https://generativelanguage.googleapis.com").trim();
  url = url.replace(/\/+$/, "");
  url = url.replace(/\/(v1|v1beta)$/i, "");
  return url;
}

function buildHeaders(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey.trim(),
    "Api-Revision": GEMINI_API_REVISION,
  };
}

function supportsMinimalThinking(model: string): boolean {
  const m = model.toLowerCase();
  return m.includes("helium") || m.includes("3.5-flash-lite");
}

function supportsXHighThinking(model: string): boolean {
  const m = model.toLowerCase();
  return !m.includes("carbon") && !m.includes("3.5-flash-lite");
}

function buildGenerationConfig(settings: GeminiSettings): Record<string, unknown> | undefined {
  const config: Record<string, unknown> = {};
  const level: GeminiThinkingLevel = settings.thinkingLevel;

  if (level && level !== "default") {
    if (level === "minimal" && !supportsMinimalThinking(settings.model)) {
      config.thinking_level = "low";
    } else if (level === "xhigh" && !supportsXHighThinking(settings.model)) {
      config.thinking_level = "high";
    } else {
      config.thinking_level = level;
    }
  }

  if (settings.showThinking) {
    config.thinking_summaries = "auto";
  }

  return Object.keys(config).length > 0 ? config : undefined;
}

function messagesToGeminiSteps(messages: ChatMessage[]): Record<string, unknown>[] {
  const steps: Record<string, unknown>[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      steps.push({
        type: "user_input",
        content: [{ type: "text", text: msg.content }],
      });
    } else if (msg.role === "assistant") {
      if (msg.providerKind === "gemini" && msg.geminiRawSteps && msg.geminiRawSteps.length > 0) {
        steps.push(...msg.geminiRawSteps);
      } else {
        if (msg.content) {
          steps.push({
            type: "model_output",
            content: [{ type: "text", text: msg.content }],
          });
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            steps.push({
              type: "function_call",
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments,
            });
          }
        }
      }
    } else if (msg.role === "tool") {
      steps.push({
        type: "function_result",
        call_id: msg.toolCallId ?? "",
        name: msg.toolName ?? "",
        result: [{ type: "text", text: msg.content }],
        ...(msg.isError ? { is_error: true } : {}),
      });
    }
  }
  return steps;
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens =
    typeof u.total_input_tokens === "number" ? u.total_input_tokens : undefined;
  const outputTokens =
    typeof u.total_output_tokens === "number" ? u.total_output_tokens : undefined;
  const totalTokens =
    typeof u.total_tokens === "number" ? u.total_tokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return { inputTokens, outputTokens, totalTokens };
}

function parseGeminiInteractionResponse(data: Record<string, unknown>): {
  content: string;
  thinking: string;
  toolCalls: ToolCall[];
  rawSteps: Record<string, unknown>[];
  usage?: TokenUsage;
} {
  const rawSteps = Array.isArray(data.steps)
    ? (data.steps as Record<string, unknown>[])
    : [];
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: ToolCall[] = [];

  for (const step of rawSteps) {
    if (step.type === "model_output" && Array.isArray(step.content)) {
      for (const item of step.content) {
        if (item && typeof item === "object" && (item as Record<string, unknown>).type === "text") {
          const text = (item as Record<string, unknown>).text;
          if (typeof text === "string") {
            textParts.push(text);
          }
        }
      }
    } else if (step.type === "thought" && Array.isArray(step.summary)) {
      for (const item of step.summary) {
        if (item && typeof item === "object") {
          const text = (item as Record<string, unknown>).text;
          if (typeof text === "string") {
            thinkingParts.push(text);
          }
        }
      }
    } else if (step.type === "function_call") {
      const id = typeof step.id === "string" ? step.id : `call_${toolCalls.length + 1}`;
      const name = typeof step.name === "string" ? step.name : "";
      const args =
        step.arguments && typeof step.arguments === "object"
          ? (step.arguments as Record<string, unknown>)
          : {};
      if (name) {
        toolCalls.push({ id, name, arguments: args });
      }
    }
  }

  return {
    content: textParts.join(""),
    thinking: thinkingParts.join(""),
    toolCalls,
    rawSteps,
    usage: parseUsage(data.usage),
  };
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface GeminiClientDeps {
  fetchImpl?: typeof fetch;
  requestUrlImpl?: RequestUrlFn;
  pollIntervalMs?: number;
  retryDelaysMs?: number[];
}

export class GeminiChatProvider implements ChatProvider {
  readonly kind = "gemini" as const;

  constructor(
    private readonly geminiSettings: GeminiSettings,
    private readonly networkSettings: NetworkSettings,
    private readonly deps: GeminiClientDeps = {}
  ) {}

  get model(): string {
    return this.geminiSettings.model.trim() || "gemini-helium";
  }

  async runTurn(params: {
    messages: ChatMessage[];
    systemInstruction: string;
    tools: ToolDefinition[];
    signal?: AbortSignal;
    callbacks?: StreamCallbacks;
  }): Promise<ChatTurnResult> {
    if (!this.geminiSettings.apiKey.trim()) {
      throw new Error("请先在设置中填写 Gemini API Key。");
    }

    const baseUrl = normalizeGeminiBaseUrl(this.geminiSettings.baseUrl);
    const url = `${baseUrl}/v1/interactions`;
    const headers = buildHeaders(this.geminiSettings.apiKey);

    const payload: Record<string, unknown> = {
      model: this.model,
      store: false,
      input: messagesToGeminiSteps(params.messages),
      system_instruction: params.systemInstruction,
    };

    if (params.tools.length > 0) {
      payload.tools = params.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
    }

    const generationConfig = buildGenerationConfig(this.geminiSettings);
    if (generationConfig) {
      payload.generation_config = generationConfig;
    }

    const shouldStream =
      this.networkSettings.enableStreaming && !this.networkSettings.forceRequestUrl;

    if (shouldStream) {
      try {
        return await withTransientRetry(
          () => this.runStreamingTurn(url, headers, payload, params.signal, params.callbacks),
          {
            signal: params.signal,
            delaysMs: this.deps.retryDelaysMs,
          }
        );
      } catch (err) {
        if (!(err instanceof CorsOrNetworkError)) {
          throw err;
        }
        params.callbacks?.onFallbackNotice?.("流式请求不可用（CORS 或网络限制），已自动切换为 requestUrl 模式。");
        const result = await this.runNonStreamingTurn(url, headers, payload, params.signal, params.callbacks);
        return { ...result, usedFallback: true };
      }
    }

    return await this.runNonStreamingTurn(url, headers, payload, params.signal, params.callbacks);
  }

  private async runNonStreamingTurn(
    url: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    callbacks?: StreamCallbacks
  ): Promise<ChatTurnResult> {
    const response = await withTransientRetry(
      () =>
        requestJson<Record<string, unknown>>({
          url,
          method: "POST",
          headers,
          body: JSON.stringify({ ...payload, stream: false }),
          requestUrlImpl: this.deps.requestUrlImpl,
        }),
      { signal, delaysMs: this.deps.retryDelaysMs }
    );

    const parsed = parseGeminiInteractionResponse(response);
    if (parsed.thinking) {
      callbacks?.onThinkingDelta?.(parsed.thinking);
    }
    if (parsed.content) {
      callbacks?.onTextDelta?.(parsed.content);
    }

    return {
      content: parsed.content,
      thinking: parsed.thinking || undefined,
      toolCalls: parsed.toolCalls,
      rawSteps: parsed.rawSteps,
      providerKind: "gemini",
      usage: parsed.usage,
    };
  }

  private async runStreamingTurn(
    url: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    callbacks?: StreamCallbacks
  ): Promise<ChatTurnResult> {
    interface AccumStep {
      type: string;
      text: string;
      thoughtSummary: string;
      signature?: string;
      callId?: string;
      callName?: string;
      argsJson: string;
      initialArgs?: Record<string, unknown>;
    }

    const stepsByIndex = new Map<number, AccumStep>();
    const stepOrder: number[] = [];
    let usage: TokenUsage | undefined;
    let streamError: string | undefined;

    await streamSSE(
      {
        url,
        method: "POST",
        headers,
        body: JSON.stringify({ ...payload, stream: true }),
        signal,
        timeoutMs: this.networkSettings.timeoutMs,
        fetchImpl: this.deps.fetchImpl,
      },
      (event) => {
        if (!event.data || event.data === "[DONE]") return;
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const eventType =
          typeof data.event_type === "string" ? data.event_type : event.event;

        if (eventType === "error") {
          const errObj = data.error as Record<string, unknown> | undefined;
          streamError =
            typeof errObj?.message === "string"
              ? errObj.message
              : JSON.stringify(data.error ?? data);
          return;
        }

        if (eventType === "step.start") {
          const idx = typeof data.index === "number" ? data.index : stepOrder.length;
          const step = (data.step ?? {}) as Record<string, unknown>;
          const type = typeof step.type === "string" ? step.type : "model_output";
          const accum: AccumStep = {
            type,
            text: "",
            thoughtSummary: "",
            callId: typeof step.id === "string" ? step.id : undefined,
            callName: typeof step.name === "string" ? step.name : undefined,
            argsJson: "",
            initialArgs:
              step.arguments && typeof step.arguments === "object"
                ? (step.arguments as Record<string, unknown>)
                : undefined,
          };
          stepsByIndex.set(idx, accum);
          if (!stepOrder.includes(idx)) {
            stepOrder.push(idx);
          }
          return;
        }

        if (eventType === "step.delta") {
          const idx = typeof data.index === "number" ? data.index : stepOrder[stepOrder.length - 1] ?? 0;
          let accum = stepsByIndex.get(idx);
          if (!accum) {
            accum = {
              type: "model_output",
              text: "",
              thoughtSummary: "",
              argsJson: "",
            };
            stepsByIndex.set(idx, accum);
            stepOrder.push(idx);
          }
          const delta = (data.delta ?? {}) as Record<string, unknown>;
          const deltaType = typeof delta.type === "string" ? delta.type : "";

          if (deltaType === "text" && typeof delta.text === "string") {
            accum.text += delta.text;
            callbacks?.onTextDelta?.(delta.text);
          } else if (deltaType === "thought_summary") {
            const contentObj = delta.content as Record<string, unknown> | undefined;
            const summaryText =
              typeof contentObj?.text === "string"
                ? contentObj.text
                : typeof delta.text === "string"
                ? delta.text
                : "";
            if (summaryText) {
              accum.thoughtSummary += summaryText;
              callbacks?.onThinkingDelta?.(summaryText);
            }
          } else if (deltaType === "thought_signature" && typeof delta.signature === "string") {
            accum.signature = (accum.signature ?? "") + delta.signature;
          } else if (deltaType === "arguments_delta" && typeof delta.arguments === "string") {
            accum.argsJson += delta.arguments;
          }
          return;
        }

        if (eventType === "interaction.completed") {
          const interaction = data.interaction as Record<string, unknown> | undefined;
          usage = parseUsage(interaction?.usage);
        }
      }
    );

    if (streamError) {
      throw new Error(`Gemini 流式响应错误: ${streamError}`);
    }

    const sortedIndices = [...stepOrder].sort((a, b) => a - b);
    const rawSteps: Record<string, unknown>[] = [];
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const toolCalls: ToolCall[] = [];

    for (const idx of sortedIndices) {
      const s = stepsByIndex.get(idx);
      if (!s) continue;

      if (s.type === "thought") {
        const thoughtStep: Record<string, unknown> = { type: "thought" };
        if (s.signature) {
          thoughtStep.signature = s.signature;
        }
        if (s.thoughtSummary) {
          thoughtStep.summary = [{ type: "text", text: s.thoughtSummary }];
          thinkingParts.push(s.thoughtSummary);
        }
        rawSteps.push(thoughtStep);
      } else if (s.type === "function_call") {
        const args = s.argsJson.trim()
          ? safeParseJsonObject(s.argsJson)
          : s.initialArgs ?? {};
        const id = s.callId || `call_${toolCalls.length + 1}`;
        const name = s.callName || "";
        rawSteps.push({
          type: "function_call",
          id,
          name,
          arguments: args,
        });
        if (name) {
          toolCalls.push({ id, name, arguments: args });
        }
      } else if (s.type === "model_output") {
        if (s.text) {
          textParts.push(s.text);
          rawSteps.push({
            type: "model_output",
            content: [{ type: "text", text: s.text }],
          });
        }
      }
    }

    return {
      content: textParts.join(""),
      thinking: thinkingParts.join("") || undefined,
      toolCalls,
      rawSteps,
      providerKind: "gemini",
      usage,
    };
  }
}

export function normalizeGeminiLanguageCodes(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const lowerAll = trimmed.toLowerCase();
  if (lowerAll === "auto" || lowerAll === "自动") return [];

  const tokens = trimmed
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (const token of tokens) {
    const low = token.toLowerCase();
    let normalized = token;
    if (low === "auto" || low === "自动") {
      return [];
    } else if (
      low === "zh" ||
      low === "zh-cn" ||
      low === "zh-hans" ||
      low === "zh-hans-cn" ||
      low === "cmn" ||
      low === "cn"
    ) {
      normalized = "cmn-Hans-CN";
    } else if (low === "zh-hk" || low === "yue" || low === "yue-hk") {
      normalized = "yue-Hant-HK";
    }
    if (!out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function parseVocabulary(vocabRaw: string): string[] {
  return vocabRaw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 1000);
}

function buildTranscriptionConfig(
  mode: GeminiTranscribeMode,
  languagesRaw: string,
  vocabRaw: string
): Record<string, unknown> {
  const config: Record<string, unknown> = {};

  if (mode === "smart") {
    config.mode = "smart";
  } else if (mode === "verbatim_diarize") {
    config.mode = {
      type: "verbatim",
      diarization_mode: "speaker",
    };
  } else {
    config.mode = "verbatim";
  }

  const languageCodes = normalizeGeminiLanguageCodes(languagesRaw);
  if (languageCodes.length > 0) {
    config.language_codes = languageCodes;
  }

  const vocab = parseVocabulary(vocabRaw);
  if (vocab.length > 0) {
    config.custom_vocabulary = vocab;
  }

  return config;
}

function buildMultimodalTranscribePrompt(
  mode: GeminiTranscribeMode,
  languagesRaw: string,
  vocabRaw: string
): string {
  const langs = normalizeGeminiLanguageCodes(languagesRaw);
  const vocab = parseVocabulary(vocabRaw);

  const lines: string[] = [
    "请作为高精度语音转写引擎，将这段音频完整、准确地转写为文字。",
    "",
    "硬性要求：",
    "1. 只输出转写正文，不要添加任何开场白、解释、总结或 Markdown 代码块包裹。",
    "2. 中文普通话一律输出为简体中文（如音频明确为粤语则按粤语习惯准确记录）。",
    "3. 中英文混说时，准确保留英文单词、术语、品牌名和缩写的原始拼写。",
    "4. 结合上下文语境纠正中文同音错别字和断句问题，但绝对不要编造音频中没有说过的内容。",
  ];

  if (langs.length > 0) {
    lines.push(`5. 语言提示：${langs.join(", ")}。`);
  }

  if (mode === "smart") {
    lines.push(
      "6. 模式要求（智能润色）：去掉「嗯、啊、呃、那个、就是说」等无意义口语停顿词与结巴重复；若说话人当场改口，只保留最终修正后的意思；补全自然的中文标点并合理分段。"
    );
  } else if (mode === "verbatim_diarize") {
    lines.push(
      "6. 模式要求（逐字稿 + 说话人）：忠实逐字转写并加上准确标点，每次切换说话人另起一行并标注「说话人 1：」「说话人 2：」等。"
    );
  } else {
    lines.push(
      "6. 模式要求（逐字稿）：尽可能忠实逐字转写说话人的原话，补全准确的中文标点。"
    );
  }

  if (vocab.length > 0) {
    lines.push(
      `7. 专有名词与热词参考（请优先按以下拼写识别）：${vocab.join("、")}。`
    );
  }

  return lines.join("\n");
}

function cleanMultimodalTranscript(text: string): string {
  let out = text.trim();
  // Strip stray outer markdown code fences if a model accidentally wraps the transcript.
  const fenceMatch = out.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
  if (fenceMatch) {
    out = fenceMatch[1].trim();
  }
  return out;
}

async function uploadGeminiFileResumable(
  baseUrl: string,
  apiKey: string,
  audioBuffer: ArrayBuffer,
  fileName: string,
  mimeType: string,
  deps: GeminiClientDeps
): Promise<{ uri: string; mimeType: string }> {
  const startResponse = await requestRaw({
    url: `${baseUrl}/upload/v1beta/files`,
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey.trim(),
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(audioBuffer.byteLength),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: fileName } }),
    requestUrlImpl: deps.requestUrlImpl,
  });

  const uploadUrl = getHeaderCaseInsensitive(startResponse.headers, "x-goog-upload-url");
  if (!uploadUrl) {
    throw new Error("Gemini Files API 未返回上传地址（x-goog-upload-url）。");
  }

  const uploadResponse = await requestJson<{ file?: { uri?: string; mimeType?: string } }>({
    url: uploadUrl,
    method: "POST",
    headers: {
      "Content-Length": String(audioBuffer.byteLength),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    contentType: mimeType,
    body: audioBuffer,
    requestUrlImpl: deps.requestUrlImpl,
  });

  const uri = uploadResponse.file?.uri;
  if (!uri) {
    throw new Error("Gemini Files API 上传完成，但未返回 file.uri。");
  }
  return { uri, mimeType: uploadResponse.file?.mimeType || mimeType };
}

async function prepareGeminiAudioPart(
  baseUrl: string,
  apiKey: string,
  audioBuffer: ArrayBuffer,
  fileName: string,
  normalizedMime: string,
  onProgress: ((status: string) => void) | undefined,
  deps: GeminiClientDeps
): Promise<Record<string, unknown>> {
  if (audioBuffer.byteLength <= INLINE_AUDIO_LIMIT_BYTES) {
    onProgress?.("正在编码音频并发送至 Gemini...");
    return {
      type: "audio",
      data: arrayBufferToBase64(audioBuffer),
      mime_type: normalizedMime,
    };
  }
  onProgress?.("音频较大，正在上传至 Gemini Files API...");
  const uploaded = await uploadGeminiFileResumable(
    baseUrl,
    apiKey,
    audioBuffer,
    fileName,
    normalizedMime,
    deps
  );
  return {
    type: "audio",
    uri: uploaded.uri,
    mime_type: normalizeGeminiAudioMime(uploaded.mimeType, fileName),
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function transcribeWithGeminiMultimodal(
  settings: GeminiSettings,
  audioBuffer: ArrayBuffer,
  fileName: string,
  mimeType: string | undefined,
  options: {
    mode?: GeminiTranscribeMode;
    signal?: AbortSignal;
    onProgress?: (status: string) => void;
  } = {},
  deps: GeminiClientDeps = {}
): Promise<TranscriptionResult> {
  if (!settings.apiKey.trim()) {
    throw new Error("请先在设置中填写 Gemini API Key 以使用录音转写。");
  }

  const baseUrl = normalizeGeminiBaseUrl(settings.baseUrl);
  const headers = buildHeaders(settings.apiKey);
  const normalizedMime = normalizeGeminiAudioMime(mimeType, fileName);
  const primaryModel =
    settings.multimodalTranscribeModel?.trim() ||
    settings.model.trim() ||
    "gemini-helium";
  const mode = options.mode ?? settings.transcribeMode ?? "smart";

  const audioPart = await prepareGeminiAudioPart(
    baseUrl,
    settings.apiKey,
    audioBuffer,
    fileName,
    normalizedMime,
    options.onProgress,
    deps
  );

  const promptText = buildMultimodalTranscribePrompt(
    mode,
    settings.transcribeLanguages,
    settings.customVocabulary
  );

  const runWithModel = async (modelName: string): Promise<Record<string, unknown>> => {
    const payload: Record<string, unknown> = {
      model: modelName,
      store: false,
      input: [{ type: "text", text: promptText }, audioPart],
    };
    return withTransientRetry(
      () =>
        requestJson<Record<string, unknown>>({
          url: `${baseUrl}/v1/interactions`,
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          requestUrlImpl: deps.requestUrlImpl,
        }),
      {
        signal: options.signal,
        delaysMs: deps.retryDelaysMs,
        onRetry: (attempt, status) => {
          options.onProgress?.(`遇到 HTTP ${status} 繁忙，正在第 ${attempt} 次重试...`);
        },
      }
    );
  };

  options.onProgress?.(`Gemini 多模态（${primaryModel}）正在高精度转写...`);
  let usedModel = primaryModel;
  let interaction: Record<string, unknown>;
  try {
    interaction = await runWithModel(primaryModel);
  } catch (err) {
    const fallbackModel = "gemini-3.5-flash-lite";
    if (isRetryableHttpError(err) && primaryModel !== fallbackModel && !options.signal?.aborted) {
      options.onProgress?.(`${primaryModel} 暂时繁忙，已自动切换至 ${fallbackModel} 重试...`);
      usedModel = fallbackModel;
      interaction = await runWithModel(fallbackModel);
    } else {
      throw err;
    }
  }

  const parsed = parseGeminiInteractionResponse(interaction);
  return {
    text: cleanMultimodalTranscript(parsed.content),
    provider: "gemini",
    model: usedModel,
    fileName,
  };
}

export async function transcribeWithGemini(
  settings: GeminiSettings,
  audioBuffer: ArrayBuffer,
  fileName: string,
  mimeType: string | undefined,
  options: {
    mode?: GeminiTranscribeMode;
    signal?: AbortSignal;
    onProgress?: (status: string) => void;
  } = {},
  deps: GeminiClientDeps = {}
): Promise<TranscriptionResult> {
  if (!settings.apiKey.trim()) {
    throw new Error("请先在设置中填写 Gemini API Key 以使用录音转写。");
  }

  const baseUrl = normalizeGeminiBaseUrl(settings.baseUrl);
  const headers = buildHeaders(settings.apiKey);
  const normalizedMime = normalizeGeminiAudioMime(mimeType, fileName);
  const model = settings.transcribeModel.trim() || "gemini-transcribe-1";
  const mode = options.mode ?? settings.transcribeMode ?? "smart";

  const audioPart = await prepareGeminiAudioPart(
    baseUrl,
    settings.apiKey,
    audioBuffer,
    fileName,
    normalizedMime,
    options.onProgress,
    deps
  );

  const useBackground = audioBuffer.byteLength > BACKGROUND_AUDIO_THRESHOLD_BYTES;
  const payload: Record<string, unknown> = {
    model,
    input: [audioPart],
    generation_config: {
      transcription_config: buildTranscriptionConfig(
        mode,
        settings.transcribeLanguages,
        settings.customVocabulary
      ),
    },
    ...(useBackground ? { background: true, store: true } : { store: false }),
  };

  options.onProgress?.(
    useBackground ? "正在后台转写超长录音，请稍候..." : "Gemini Transcribe 1 正在转写音频内容..."
  );

  let interaction = await withTransientRetry(
    () =>
      requestJson<Record<string, unknown>>({
        url: `${baseUrl}/v1beta/interactions`,
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        requestUrlImpl: deps.requestUrlImpl,
      }),
    {
      signal: options.signal,
      delaysMs: deps.retryDelaysMs,
      onRetry: (attempt, status) => {
        options.onProgress?.(`遇到 HTTP ${status} 繁忙，正在第 ${attempt} 次重试...`);
      },
    }
  );

  if (useBackground && typeof interaction.id === "string") {
    const pollMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
    const interactionId = interaction.id;
    let attempts = 0;
    while (
      interaction.status === "in_progress" ||
      interaction.status === "queued"
    ) {
      if (attempts >= 240) {
        throw new Error("后台录音转写轮询超时。");
      }
      attempts += 1;
      await delay(pollMs, options.signal);
      interaction = await requestJson<Record<string, unknown>>({
        url: `${baseUrl}/v1beta/interactions/${interactionId}`,
        method: "GET",
        headers,
        requestUrlImpl: deps.requestUrlImpl,
      });
    }
    if (interaction.status === "failed" || interaction.status === "cancelled") {
      throw new Error(
        `Gemini 转写失败（状态：${String(interaction.status)}）`
      );
    }
  }

  const parsed = parseGeminiInteractionResponse(interaction);
  return {
    text: parsed.content.trim(),
    provider: "gemini",
    model,
    fileName,
  };
}
