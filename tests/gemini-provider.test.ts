import { describe, expect, it, vi } from "vitest";
import {
  GEMINI_API_REVISION,
  GeminiChatProvider,
  normalizeGeminiLanguageCodes,
  transcribeWithGemini,
  transcribeWithGeminiMultimodal,
} from "../src/providers/gemini";
import { DEFAULT_SETTINGS } from "../src/types";

function makeSSEResponse(events: Array<{ event: string; data: unknown }>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) {
        const block = `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`;
        // Split mid-line to exercise incremental SSE assembly.
        const mid = Math.floor(block.length / 2);
        controller.enqueue(encoder.encode(block.slice(0, mid)));
        controller.enqueue(encoder.encode(block.slice(mid)));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("GeminiChatProvider", () => {
  it("streams thought summary/signature, text, and function_call and sends Interactions headers without temperature/top_k", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return makeSSEResponse([
        {
          event: "interaction.created",
          data: { event_type: "interaction.created", interaction: { id: "int_1" } },
        },
        {
          event: "step.start",
          data: { event_type: "step.start", index: 0, step: { type: "thought" } },
        },
        {
          event: "step.delta",
          data: {
            event_type: "step.delta",
            index: 0,
            delta: { type: "thought_summary", content: { type: "text", text: "Need to search notes." } },
          },
        },
        {
          event: "step.delta",
          data: {
            event_type: "step.delta",
            index: 0,
            delta: { type: "thought_signature", signature: "sig_abc123" },
          },
        },
        { event: "step.stop", data: { event_type: "step.stop", index: 0 } },
        {
          event: "step.start",
          data: { event_type: "step.start", index: 1, step: { type: "model_output" } },
        },
        {
          event: "step.delta",
          data: { event_type: "step.delta", index: 1, delta: { type: "text", text: "我来查一下。" } },
        },
        { event: "step.stop", data: { event_type: "step.stop", index: 1 } },
        {
          event: "step.start",
          data: {
            event_type: "step.start",
            index: 2,
            step: { type: "function_call", id: "fc_1", name: "search_notes", arguments: {} },
          },
        },
        {
          event: "step.delta",
          data: {
            event_type: "step.delta",
            index: 2,
            delta: { type: "arguments_delta", arguments: '{"query":"会议"}' },
          },
        },
        { event: "step.stop", data: { event_type: "step.stop", index: 2 } },
        {
          event: "interaction.completed",
          data: {
            event_type: "interaction.completed",
            interaction: { status: "requires_action", usage: { total_tokens: 42 } },
          },
        },
      ]);
    });

    const provider = new GeminiChatProvider(
      { ...DEFAULT_SETTINGS.gemini, apiKey: "test-key", baseUrl: "https://generativelanguage.googleapis.com/v1" },
      { ...DEFAULT_SETTINGS.network, enableStreaming: true, forceRequestUrl: false },
      { fetchImpl: fetchMock }
    );

    const textDeltas: string[] = [];
    const thinkingDeltas: string[] = [];

    const result = await provider.runTurn({
      messages: [{ id: "u1", role: "user", content: "查找会议笔记", timestamp: 1 }],
      systemInstruction: "You are Vault Agent.",
      tools: [
        {
          name: "search_notes",
          description: "Search notes",
          kind: "read",
          parameters: { type: "object", properties: { query: { type: "string" } } },
        },
      ],
      callbacks: {
        onTextDelta: (d) => textDeltas.push(d),
        onThinkingDelta: (d) => thinkingDeltas.push(d),
      },
    });

    expect(capturedUrl).toBe("https://generativelanguage.googleapis.com/v1/interactions");
    expect(capturedHeaders["x-goog-api-key"]).toBe("test-key");
    expect(capturedHeaders["Api-Revision"]).toBe(GEMINI_API_REVISION);
    expect(capturedBody.store).toBe(false);
    expect(capturedBody.system_instruction).toBe("You are Vault Agent.");
    expect(capturedBody.generation_config).toEqual({ thinking_summaries: "auto" });
    expect("temperature" in capturedBody).toBe(false);
    expect("top_k" in capturedBody).toBe(false);

    expect(textDeltas.join("")).toBe("我来查一下。");
    expect(thinkingDeltas.join("")).toBe("Need to search notes.");
    expect(result.toolCalls).toEqual([
      { id: "fc_1", name: "search_notes", arguments: { query: "会议" } },
    ]);
    expect(result.rawSteps?.[0]).toEqual({
      type: "thought",
      signature: "sig_abc123",
      summary: [{ type: "text", text: "Need to search notes." }],
    });
    expect(result.rawSteps?.[2]).toEqual({
      type: "function_call",
      id: "fc_1",
      name: "search_notes",
      arguments: { query: "会议" },
    });
    expect(result.usage?.totalTokens).toBe(42);
  });

  it("falls back to requestUrl when fetch throws a CORS/network error", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    const requestUrlMock = vi.fn(async () => ({
      status: 200,
      headers: {},
      arrayBuffer: new ArrayBuffer(0),
      text: "",
      json: {
        steps: [
          { type: "model_output", content: [{ type: "text", text: "fallback ok" }] },
        ],
      },
    }));

    const provider = new GeminiChatProvider(
      { ...DEFAULT_SETTINGS.gemini, apiKey: "test-key" },
      { ...DEFAULT_SETTINGS.network, enableStreaming: true, forceRequestUrl: false },
      { fetchImpl: fetchMock, requestUrlImpl: requestUrlMock }
    );

    const onFallbackNotice = vi.fn();
    const res = await provider.runTurn({
      messages: [{ id: "u1", role: "user", content: "hi", timestamp: 1 }],
      systemInstruction: "sys",
      tools: [],
      callbacks: { onFallbackNotice },
    });

    expect(res.content).toBe("fallback ok");
    expect(res.usedFallback).toBe(true);
    expect(onFallbackNotice).toHaveBeenCalledTimes(1);
    expect(requestUrlMock).toHaveBeenCalledTimes(1);
  });
});

describe("transcribeWithGemini", () => {
  it("uses v1beta/interactions with inline audio and smart mode without diarization", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const requestUrlMock = vi.fn(async (param: { url: string; body?: string | ArrayBuffer }) => {
      capturedUrl = param.url;
      capturedBody = JSON.parse(String(param.body ?? "{}"));
      return {
        status: 200,
        headers: {},
        arrayBuffer: new ArrayBuffer(0),
        text: "",
        json: {
          steps: [
            { type: "model_output", content: [{ type: "text", text: "你好，这是测试转写。" }] },
          ],
        },
      };
    });

    const audio = new Uint8Array([1, 2, 3, 4]).buffer;
    const res = await transcribeWithGemini(
      {
        ...DEFAULT_SETTINGS.gemini,
        apiKey: "test-key",
        transcribeMode: "smart",
        transcribeLanguages: "zh-CN, en-US",
        customVocabulary: "Obsidian, Gemini",
      },
      audio,
      "memo.m4a",
      "audio/mp4",
      {},
      { requestUrlImpl: requestUrlMock }
    );

    expect(capturedUrl).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(capturedBody.model).toBe("gemini-transcribe-1");
    const input = capturedBody.input as Array<Record<string, unknown>>;
    expect(input[0].mime_type).toBe("audio/m4a");
    expect(typeof input[0].data).toBe("string");

    const tc = (capturedBody.generation_config as Record<string, unknown>)
      .transcription_config as Record<string, unknown>;
    expect(tc.mode).toBe("smart");
    expect(tc.diarization_mode).toBeUndefined();
    expect(tc.timestamp_granularities).toBeUndefined();
    expect(tc.language_codes).toEqual(["cmn-Hans-CN", "en-US"]);
    expect(tc.custom_vocabulary).toEqual(["Obsidian", "Gemini"]);
    expect(res.text).toBe("你好，这是测试转写。");
  });

  it("uses Files API resumable upload for audio larger than 15 MB and supports speaker diarization", async () => {
    const calls: string[] = [];
    let finalBody: Record<string, unknown> = {};
    const requestUrlMock = vi.fn(async (param: { url: string; body?: string | ArrayBuffer }) => {
      calls.push(param.url);
      if (param.url.includes("/upload/v1beta/files")) {
        return {
          status: 200,
          headers: { "X-Goog-Upload-URL": "https://upload.example/session-1" },
          arrayBuffer: new ArrayBuffer(0),
          text: "",
          json: {},
        };
      }
      if (param.url === "https://upload.example/session-1") {
        return {
          status: 200,
          headers: {},
          arrayBuffer: new ArrayBuffer(0),
          text: "",
          json: { file: { uri: "https://generativelanguage.googleapis.com/v1beta/files/abc", mimeType: "audio/mp3" } },
        };
      }
      finalBody = JSON.parse(String(param.body ?? "{}"));
      return {
        status: 200,
        headers: {},
        arrayBuffer: new ArrayBuffer(0),
        text: "",
        json: {
          steps: [{ type: "model_output", content: [{ type: "text", text: "spk:0 你好" }] }],
        },
      };
    });

    const largeBuffer = new ArrayBuffer(15 * 1024 * 1024 + 1024);
    const res = await transcribeWithGemini(
      { ...DEFAULT_SETTINGS.gemini, apiKey: "test-key" },
      largeBuffer,
      "long.mp3",
      "audio/mp3",
      { mode: "verbatim_diarize" },
      { requestUrlImpl: requestUrlMock }
    );

    expect(calls).toEqual([
      "https://generativelanguage.googleapis.com/upload/v1beta/files",
      "https://upload.example/session-1",
      "https://generativelanguage.googleapis.com/v1beta/interactions",
    ]);
    const input = finalBody.input as Array<Record<string, unknown>>;
    expect(input[0].uri).toBe("https://generativelanguage.googleapis.com/v1beta/files/abc");
    const tc = (finalBody.generation_config as Record<string, unknown>)
      .transcription_config as Record<string, unknown>;
    expect(tc.mode).toEqual({ type: "verbatim", diarization_mode: "speaker" });
    expect(res.text).toBe("spk:0 你好");
  });
});

describe("normalizeGeminiLanguageCodes", () => {
  it("maps zh-CN/zh/cmn to cmn-Hans-CN, zh-HK/yue to yue-Hant-HK, and auto to []", () => {
    expect(normalizeGeminiLanguageCodes("zh-CN")).toEqual(["cmn-Hans-CN"]);
    expect(normalizeGeminiLanguageCodes("zh, en-US, cmn")).toEqual(["cmn-Hans-CN", "en-US"]);
    expect(normalizeGeminiLanguageCodes("zh-HK")).toEqual(["yue-Hant-HK"]);
    expect(normalizeGeminiLanguageCodes("auto")).toEqual([]);
    expect(normalizeGeminiLanguageCodes("自动")).toEqual([]);
  });
});

describe("transcribeWithGeminiMultimodal & transient retry", () => {
  it("hits /v1/interactions with Chinese prompt, inline audio, custom vocab, and strips outer fences", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const requestUrlMock = vi.fn(async (param: { url: string; body?: string | ArrayBuffer }) => {
      capturedUrl = param.url;
      capturedBody = JSON.parse(String(param.body ?? "{}"));
      return {
        status: 200,
        headers: {},
        arrayBuffer: new ArrayBuffer(0),
        text: "",
        json: {
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: "```text\n今天我们讨论 Obsidian 插件优化。\n```" }],
            },
          ],
        },
      };
    });

    const res = await transcribeWithGeminiMultimodal(
      {
        ...DEFAULT_SETTINGS.gemini,
        apiKey: "test-key",
        model: "gemini-helium",
        customVocabulary: "Obsidian, Gemini",
      },
      new Uint8Array([1, 2, 3, 4]).buffer,
      "voice.m4a",
      "audio/mp4",
      { mode: "smart" },
      { requestUrlImpl: requestUrlMock, retryDelaysMs: [0, 0] }
    );

    expect(capturedUrl).toBe("https://generativelanguage.googleapis.com/v1/interactions");
    expect(capturedBody.model).toBe("gemini-helium");
    const input = capturedBody.input as Array<Record<string, unknown>>;
    expect(input[0].type).toBe("text");
    expect(String(input[0].text)).toContain("简体中文");
    expect(String(input[0].text)).toContain("Obsidian、Gemini");
    expect(input[1].mime_type).toBe("audio/m4a");
    expect(res.text).toBe("今天我们讨论 Obsidian 插件优化。");
    expect(res.model).toBe("gemini-helium");
  });

  it("retries transient 503 and falls back to gemini-3.5-flash-lite if primary stays unavailable", async () => {
    const modelsTried: string[] = [];
    const requestUrlMock = vi.fn(async (param: { url: string; body?: string | ArrayBuffer }) => {
      const body = JSON.parse(String(param.body ?? "{}"));
      modelsTried.push(String(body.model));
      if (body.model === "gemini-helium") {
        return {
          status: 503,
          headers: {},
          arrayBuffer: new ArrayBuffer(0),
          text: '{"error":{"message":"high demand","code":"service_unavailable"}}',
          json: {},
        };
      }
      return {
        status: 200,
        headers: {},
        arrayBuffer: new ArrayBuffer(0),
        text: "",
        json: {
          steps: [{ type: "model_output", content: [{ type: "text", text: "回退成功" }] }],
        },
      };
    });

    const res = await transcribeWithGeminiMultimodal(
      { ...DEFAULT_SETTINGS.gemini, apiKey: "test-key", model: "gemini-helium" },
      new Uint8Array([1, 2, 3]).buffer,
      "voice.m4a",
      "audio/m4a",
      {},
      { requestUrlImpl: requestUrlMock, retryDelaysMs: [0] }
    );

    expect(modelsTried).toEqual(["gemini-helium", "gemini-helium", "gemini-3.5-flash-lite"]);
    expect(res.model).toBe("gemini-3.5-flash-lite");
    expect(res.text).toBe("回退成功");
  });

  it("succeeds when transient 503 clears on second attempt", async () => {
    let calls = 0;
    const requestUrlMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 503,
          headers: {},
          arrayBuffer: new ArrayBuffer(0),
          text: '{"error":{"message":"busy"}}',
          json: {},
        };
      }
      return {
        status: 200,
        headers: {},
        arrayBuffer: new ArrayBuffer(0),
        text: "",
        json: {
          steps: [{ type: "model_output", content: [{ type: "text", text: "OK" }] }],
        },
      };
    });

    const provider = new GeminiChatProvider(
      { ...DEFAULT_SETTINGS.gemini, apiKey: "test-key" },
      { ...DEFAULT_SETTINGS.network, forceRequestUrl: true },
      { requestUrlImpl: requestUrlMock, retryDelaysMs: [0, 0] }
    );

    const res = await provider.runTurn({
      messages: [{ id: "u1", role: "user", content: "hi", timestamp: 1 }],
      systemInstruction: "sys",
      tools: [],
    });

    expect(calls).toBe(2);
    expect(res.content).toBe("OK");
  });
});
