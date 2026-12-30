import {
  buildMultipartFormData,
  CorsOrNetworkError,
  requestJson,
  streamSSE,
  withTransientRetry,
  type RequestUrlFn,
} from "./http";
import { normalizeGeminiAudioMime } from "../audio/mime";
import type {
  ChatMessage,
  ChatProvider,
  ChatTurnResult,
  NetworkSettings,
  OpenAICompatibleSettings,
  StreamCallbacks,
  TokenUsage,
  ToolCall,
  ToolDefinition,
  TranscriptionResult,
} from "../types";

export function normalizeOpenAIBaseUrl(rawBaseUrl: string): string {
  const url = (rawBaseUrl || "https://api.openai.com/v1").trim();
  return url.replace(/\/+$/, "");
}

function messagesToOpenAIMessages(
  messages: ChatMessage[],
  systemInstruction: string
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (systemInstruction) {
    out.push({ role: "system", content: systemInstruction });
  }
  for (const msg of messages) {
    if (msg.role === "user") {
      out.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      const assistantMsg: Record<string, unknown> = {
        role: "assistant",
        content: msg.content || (msg.toolCalls?.length ? null : ""),
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        assistantMsg.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments ?? {}),
          },
        }));
      }
      out.push(assistantMsg);
    } else if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId ?? "",
        content: msg.content,
      });
    }
  }
  return out;
}

function parseOpenAIUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens =
    typeof u.prompt_tokens === "number" ? u.prompt_tokens : undefined;
  const outputTokens =
    typeof u.completion_tokens === "number" ? u.completion_tokens : undefined;
  const totalTokens =
    typeof u.total_tokens === "number" ? u.total_tokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return { inputTokens, outputTokens, totalTokens };
}

function safeParseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface OpenAIClientDeps {
  fetchImpl?: typeof fetch;
  requestUrlImpl?: RequestUrlFn;
  retryDelaysMs?: number[];
}

export class OpenAICompatibleProvider implements ChatProvider {
  readonly kind = "openai-compatible" as const;

  constructor(
    private readonly openaiSettings: OpenAICompatibleSettings,
    private readonly networkSettings: NetworkSettings,
    private readonly deps: OpenAIClientDeps = {}
  ) {}

  get model(): string {
    return this.openaiSettings.model.trim() || "gpt-4.1-mini";
  }

  async runTurn(params: {
    messages: ChatMessage[];
    systemInstruction: string;
    tools: ToolDefinition[];
    signal?: AbortSignal;
    callbacks?: StreamCallbacks;
  }): Promise<ChatTurnResult> {
    if (!this.openaiSettings.apiKey.trim()) {
      throw new Error("请先在设置中填写 OpenAI 兼容接口的 API Key。");
    }

    const baseUrl = normalizeOpenAIBaseUrl(this.openaiSettings.baseUrl);
    const url = `${baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.openaiSettings.apiKey.trim()}`,
    };

    const payload: Record<string, unknown> = {
      model: this.model,
      messages: messagesToOpenAIMessages(params.messages, params.systemInstruction),
    };

    if (params.tools.length > 0) {
      payload.tools = params.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      payload.tool_choice = "auto";
    }

    const shouldStream =
      this.networkSettings.enableStreaming && !this.networkSettings.forceRequestUrl;

    if (shouldStream) {
      try {
        return await withTransientRetry(
          () => this.runStreamingTurn(url, headers, payload, params.signal, params.callbacks),
          { signal: params.signal, delaysMs: this.deps.retryDelaysMs }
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

    const choices = Array.isArray(response.choices)
      ? (response.choices as Record<string, unknown>[])
      : [];
    const first = choices[0] ?? {};
    const message = (first.message ?? {}) as Record<string, unknown>;
    const content = typeof message.content === "string" ? message.content : "";
    const thinking =
      typeof message.reasoning_content === "string"
        ? message.reasoning_content
        : undefined;

    const rawToolCalls = Array.isArray(message.tool_calls)
      ? (message.tool_calls as Record<string, unknown>[])
      : [];
    const toolCalls: ToolCall[] = rawToolCalls.map((tc, idx) => {
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      return {
        id: typeof tc.id === "string" ? tc.id : `call_${idx + 1}`,
        name: typeof fn.name === "string" ? fn.name : "",
        arguments:
          typeof fn.arguments === "string"
            ? safeParseArgs(fn.arguments)
            : fn.arguments && typeof fn.arguments === "object"
            ? (fn.arguments as Record<string, unknown>)
            : {},
      };
    }).filter((tc) => Boolean(tc.name));

    if (thinking) callbacks?.onThinkingDelta?.(thinking);
    if (content) callbacks?.onTextDelta?.(content);

    return {
      content,
      thinking,
      toolCalls,
      providerKind: "openai-compatible",
      usage: parseOpenAIUsage(response.usage),
    };
  }

  private async runStreamingTurn(
    url: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    callbacks?: StreamCallbacks
  ): Promise<ChatTurnResult> {
    let content = "";
    let thinking = "";
    let usage: TokenUsage | undefined;

    interface ToolAccum {
      id: string;
      name: string;
      argsJson: string;
    }
    const toolMap = new Map<number, ToolAccum>();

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
        if (data.usage) {
          usage = parseOpenAIUsage(data.usage);
        }
        const choices = Array.isArray(data.choices)
          ? (data.choices as Record<string, unknown>[])
          : [];
        const first = choices[0];
        if (!first) return;
        const delta = (first.delta ?? {}) as Record<string, unknown>;

        if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
          thinking += delta.reasoning_content;
          callbacks?.onThinkingDelta?.(delta.reasoning_content);
        }
        if (typeof delta.content === "string" && delta.content) {
          content += delta.content;
          callbacks?.onTextDelta?.(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const rawTc of delta.tool_calls as Record<string, unknown>[]) {
            const index = typeof rawTc.index === "number" ? rawTc.index : 0;
            let accum = toolMap.get(index);
            if (!accum) {
              accum = { id: `call_${index + 1}`, name: "", argsJson: "" };
              toolMap.set(index, accum);
            }
            if (typeof rawTc.id === "string" && rawTc.id) {
              accum.id = rawTc.id;
            }
            const fn = rawTc.function as Record<string, unknown> | undefined;
            if (fn) {
              if (typeof fn.name === "string" && fn.name) {
                accum.name += fn.name;
              }
              if (typeof fn.arguments === "string" && fn.arguments) {
                accum.argsJson += fn.arguments;
              }
            }
          }
        }
      }
    );

    const toolCalls: ToolCall[] = [...toolMap.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        id: tc.id,
        name: tc.name,
        arguments: safeParseArgs(tc.argsJson),
      }))
      .filter((tc) => Boolean(tc.name));

    return {
      content,
      thinking: thinking || undefined,
      toolCalls,
      providerKind: "openai-compatible",
      usage,
    };
  }
}

export async function transcribeWithOpenAI(
  settings: OpenAICompatibleSettings,
  audioBuffer: ArrayBuffer,
  fileName: string,
  mimeType: string | undefined,
  options: {
    language?: string;
    prompt?: string;
    onProgress?: (status: string) => void;
  } = {},
  deps: OpenAIClientDeps = {}
): Promise<TranscriptionResult> {
  const apiKey = (settings.audioApiKey || settings.apiKey).trim();
  if (!apiKey) {
    throw new Error("请先在设置中填写 OpenAI 兼容接口的 API Key（或独立音频 API Key）。");
  }
  const baseUrl = normalizeOpenAIBaseUrl(settings.audioBaseUrl || settings.baseUrl);
  const model = settings.audioModel.trim() || "whisper-1";
  const cleanedMime = normalizeGeminiAudioMime(mimeType, fileName);

  options.onProgress?.(`正在通过 ${model} 转写录音...`);

  const lang = options.language?.trim() || "";
  const isChineseOrDefault =
    !lang || lang.toLowerCase().startsWith("zh") || lang.toLowerCase().startsWith("cmn");
  const prompt =
    options.prompt?.trim() ||
    (isChineseOrDefault ? "以下是简体中文语音转写，请使用简体中文和准确标点。" : undefined);

  const multipart = buildMultipartFormData(
    {
      model,
      language: lang || undefined,
      prompt,
      response_format: "json",
    },
    {
      fieldName: "file",
      fileName,
      mimeType: cleanedMime,
      data: audioBuffer,
    }
  );

  const response = await withTransientRetry(
    () =>
      requestJson<{ text?: string }>({
        url: `${baseUrl}/audio/transcriptions`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        contentType: multipart.contentType,
        body: multipart.body,
        requestUrlImpl: deps.requestUrlImpl,
      }),
    { delaysMs: deps.retryDelaysMs }
  );

  return {
    text: typeof response.text === "string" ? response.text.trim() : "",
    provider: "openai-compatible",
    model,
    fileName,
  };
}
