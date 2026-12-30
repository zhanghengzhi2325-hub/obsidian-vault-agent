import { describe, expect, it, vi } from "vitest";
import {
  OpenAICompatibleProvider,
  transcribeWithOpenAI,
} from "../src/providers/openai";
import { DEFAULT_SETTINGS } from "../src/types";

function makeOpenAISSE(chunks: unknown[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(c)}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

describe("OpenAICompatibleProvider", () => {
  it("streams content, reasoning_content, and incremental tool_calls", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      makeOpenAISSE([
        { choices: [{ delta: { reasoning_content: "think " } }] },
        { choices: [{ delta: { content: "好的，" } }] },
        { choices: [{ delta: { content: "正在搜索。" } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "tc_1", function: { name: "search_", arguments: '{"qu' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, function: { name: "notes", arguments: 'ery":"AI"}' } },
                ],
              },
            },
          ],
        },
      ])
    );

    const provider = new OpenAICompatibleProvider(
      { ...DEFAULT_SETTINGS.openai, apiKey: "sk-test", baseUrl: "https://api.deepseek.com/v1/" },
      { ...DEFAULT_SETTINGS.network, enableStreaming: true },
      { fetchImpl: fetchMock }
    );

    const res = await provider.runTurn({
      messages: [{ id: "u1", role: "user", content: "搜一下 AI", timestamp: 1 }],
      systemInstruction: "sys",
      tools: [],
    });

    expect(res.thinking).toBe("think ");
    expect(res.content).toBe("好的，正在搜索。");
    expect(res.toolCalls).toEqual([
      { id: "tc_1", name: "search_notes", arguments: { query: "AI" } },
    ]);
  });

  it("falls back to requestUrl on network/CORS failure", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError("NetworkError");
    });
    const requestUrlMock = vi.fn(async () => ({
      status: 200,
      headers: {},
      arrayBuffer: new ArrayBuffer(0),
      text: "",
      json: {
        choices: [{ message: { content: "non-stream ok" } }],
      },
    }));

    const provider = new OpenAICompatibleProvider(
      { ...DEFAULT_SETTINGS.openai, apiKey: "sk-test" },
      { ...DEFAULT_SETTINGS.network, enableStreaming: true },
      { fetchImpl: fetchMock, requestUrlImpl: requestUrlMock }
    );

    const res = await provider.runTurn({
      messages: [{ id: "u1", role: "user", content: "hi", timestamp: 1 }],
      systemInstruction: "sys",
      tools: [],
    });
    expect(res.content).toBe("non-stream ok");
    expect(res.usedFallback).toBe(true);
  });
});

describe("transcribeWithOpenAI", () => {
  it("builds valid multipart/form-data body and sends via requestUrl", async () => {
    let capturedContentType = "";
    let capturedBodyText = "";
    let capturedUrl = "";

    const requestUrlMock = vi.fn(
      async (param: { url: string; contentType?: string; body?: string | ArrayBuffer }) => {
        capturedUrl = param.url;
        capturedContentType = param.contentType ?? "";
        capturedBodyText = new TextDecoder().decode(param.body as ArrayBuffer);
        return {
          status: 200,
          headers: {},
          arrayBuffer: new ArrayBuffer(0),
          text: "",
          json: { text: "Transcribed text" },
        };
      }
    );

    const res = await transcribeWithOpenAI(
      { ...DEFAULT_SETTINGS.openai, apiKey: "sk-test", audioModel: "whisper-1" },
      new TextEncoder().encode("AUDIOBYTES").buffer,
      "voice.wav",
      "audio/wav",
      { language: "zh" },
      { requestUrlImpl: requestUrlMock }
    );

    expect(capturedUrl).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(capturedContentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(capturedBodyText).toContain('name="model"');
    expect(capturedBodyText).toContain("whisper-1");
    expect(capturedBodyText).toContain('name="language"');
    expect(capturedBodyText).toContain("zh");
    expect(capturedBodyText).toContain('filename="voice.wav"');
    expect(capturedBodyText).toContain("AUDIOBYTES");
    expect(res.text).toBe("Transcribed text");
  });
});
