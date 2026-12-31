import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { chunkMarkdownNote } from "../src/rag/chunker";
import {
  decodeNormalizedVector,
  dotProduct,
  embedTextsWithSettings,
  encodeNormalizedVector,
  l2Normalize,
} from "../src/rag/embeddings";
import { retrieveVaultKnowledge } from "../src/rag/hybrid-retrieval";
import { VaultVectorStore } from "../src/rag/vector-store";
import { DEFAULT_SETTINGS, type PluginSettings } from "../src/types";

function makeSettings(overrides: Partial<PluginSettings["rag"]> = {}): PluginSettings {
  return {
    ...DEFAULT_SETTINGS,
    gemini: {
      ...DEFAULT_SETTINGS.gemini,
      apiKey: "test-gemini-key",
    },
    openai: {
      ...DEFAULT_SETTINGS.openai,
      apiKey: "test-openai-key",
      baseUrl: "https://api.openai.com/v1",
    },
    rag: {
      ...DEFAULT_SETTINGS.rag,
      ...overrides,
    },
  };
}

function makeFakeResponse(json: unknown, status = 200) {
  const text = JSON.stringify(json);
  return {
    status,
    headers: { "content-type": "application/json" },
    arrayBuffer: new TextEncoder().encode(text).buffer,
    json,
    text,
  };
}

function createFakeRagApp(initialFiles: Record<string, string>) {
  const files = new Map<
    string,
    { file: TFile; content: string; tags: Array<{ tag: string }> }
  >();
  const adapterFiles = new Map<string, string>();
  const adapterDirs = new Set<string>();

  const setNote = (path: string, content: string, mtime = Date.now(), tags: string[] = []) => {
    files.set(path, {
      file: new TFile(path, content.length, mtime),
      content,
      tags: tags.map((tag) => ({ tag })),
    });
  };

  for (const [path, content] of Object.entries(initialFiles)) {
    setNote(path, content, 1000);
  }

  const adapter = {
    exists: vi.fn(async (p: string) => adapterFiles.has(p) || adapterDirs.has(p)),
    mkdir: vi.fn(async (p: string) => {
      adapterDirs.add(p);
    }),
    read: vi.fn(async (p: string) => {
      const val = adapterFiles.get(p);
      if (val === undefined) throw new Error(`Missing file: ${p}`);
      return val;
    }),
    write: vi.fn(async (p: string, data: string) => {
      adapterFiles.set(p, data);
    }),
  };

  const vault = {
    configDir: ".obsidian",
    adapter,
    getMarkdownFiles: () =>
      [...files.values()].map((e) => e.file).filter((f) => f.extension === "md"),
    getAbstractFileByPath: (p: string) => files.get(p)?.file ?? null,
    cachedRead: async (f: TFile) => files.get(f.path)?.content ?? "",
  };

  const metadataCache = {
    getFileCache: (f: TFile) => {
      const entry = files.get(f.path);
      if (!entry) return null;
      return { tags: entry.tags, frontmatter: {} };
    },
  };

  return {
    app: { vault, metadataCache } as never,
    files,
    adapterFiles,
    setNote,
    deleteNote: (path: string) => files.delete(path),
  };
}

describe("chunkMarkdownNote", () => {
  it("strips YAML frontmatter, preserves headings, and returns empty array for empty notes", () => {
    expect(chunkMarkdownNote("Empty.md", "Empty", [], "---\ntitle: X\n---\n   \n")).toEqual([]);

    const note = [
      "---",
      "tags: [reading]",
      "---",
      "# 第一章 认知负荷",
      "",
      "工作记忆容量有限，需要借助外部笔记系统。",
      "",
      "## 第二节 卡片盒笔记",
      "",
      "原子化卡片可以促进跨主题联想。",
    ].join("\n");

    const chunks = chunkMarkdownNote("Reading/认知.md", "认知", ["#reading"], note);
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks.every((c) => !c.text.includes("tags: [reading]"))).toBe(true);
    expect(chunks[0].embedText).toContain("笔记标题：认知");
    expect(chunks[0].embedText).toContain("标签：#reading");
    expect(chunks.some((c) => c.heading.includes("认知负荷"))).toBe(true);
  });

  it("splits long notes into overlapping chunks", () => {
    const paragraph = "这是用于测试分片长度与重叠保留的中文笔记内容。".repeat(28);
    const longNote = `# 长笔记\n\n${paragraph}\n\n${paragraph}\n\n${paragraph}`;
    const chunks = chunkMarkdownNote("Long.md", "Long", [], longNote);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0].id).not.toBe(chunks[1].id);
    // Tail of chunk 0 should overlap the leading block of chunk 1
    const overlapPrefix = chunks[1].text.split("\n\n")[0];
    expect(overlapPrefix.length).toBeGreaterThan(40);
    expect(chunks[0].text.endsWith(overlapPrefix)).toBe(true);
  });
});

describe("embedding math & encoding", () => {
  it("normalizes, encodes to Int16 base64, decodes cleanly, and preserves dot product", () => {
    const a = l2Normalize([3, 4, 0, 0]);
    const b = l2Normalize([6, 8, 0, 0]);
    const c = l2Normalize([0, 0, 5, 0]);

    const encA = decodeNormalizedVector(encodeNormalizedVector(a));
    const encB = decodeNormalizedVector(encodeNormalizedVector(b));
    const encC = decodeNormalizedVector(encodeNormalizedVector(c));

    expect(dotProduct(encA, encB)).toBeCloseTo(1, 3);
    expect(dotProduct(encA, encC)).toBeCloseTo(0, 3);
    expect(l2Normalize([0, 0, 0])).toEqual([0, 0, 0]);
  });
});

describe("embedTextsWithSettings", () => {
  it("calls gemini-embedding-001 :embedContent for single query with taskType & outputDimensionality", async () => {
    const reqMock = vi.fn(async () =>
      makeFakeResponse({ embedding: { values: [3, 4, 0, 0] } })
    );
    const res = await embedTextsWithSettings(
      makeSettings({ geminiEmbeddingModel: "gemini-embedding-001", embeddingDimensions: 768 }),
      [{ text: "什么是双链笔记？" }],
      "query",
      { requestUrlImpl: reqMock, retryDelaysMs: [] }
    );

    expect(reqMock).toHaveBeenCalledTimes(1);
    const call = reqMock.mock.calls[0][0];
    expect(call.url).toContain("/v1beta/models/gemini-embedding-001:embedContent");
    const body = JSON.parse(String(call.body));
    expect(body.taskType).toBe("QUESTION_ANSWERING");
    expect(body.outputDimensionality).toBe(768);
    expect(res.vectors[0][0]).toBeCloseTo(0.6, 5);
  });

  it("calls gemini-embedding-001 :batchEmbedContents for multiple documents with title", async () => {
    const reqMock = vi.fn(async () =>
      makeFakeResponse({
        embeddings: [
          { values: [1, 0, 0, 0] },
          { values: [0, 1, 0, 0] },
        ],
      })
    );
    const res = await embedTextsWithSettings(
      makeSettings({ geminiEmbeddingModel: "gemini-embedding-001", embeddingDimensions: 1536 }),
      [
        { text: "内容A", title: "笔记A" },
        { text: "内容B", title: "笔记B" },
      ],
      "document",
      { requestUrlImpl: reqMock, retryDelaysMs: [] }
    );

    expect(reqMock).toHaveBeenCalledTimes(1);
    const call = reqMock.mock.calls[0][0];
    expect(call.url).toContain(":batchEmbedContents");
    const body = JSON.parse(String(call.body));
    expect(body.requests).toHaveLength(2);
    expect(body.requests[0].taskType).toBe("RETRIEVAL_DOCUMENT");
    expect(body.requests[0].title).toBe("笔记A");
    expect(body.requests[0].outputDimensionality).toBe(1536);
    expect(res.vectors).toHaveLength(2);
  });

  it("calls gemini-embedding-2 individually without taskType/title and with text prefixes", async () => {
    const reqMock = vi.fn(async () =>
      makeFakeResponse({ embedding: { values: [0, 0, 2, 0] } })
    );
    await embedTextsWithSettings(
      makeSettings({ geminiEmbeddingModel: "gemini-embedding-2", embeddingDimensions: 768 }),
      [
        { text: "Doc 1", title: "Title 1" },
        { text: "Doc 2", title: "Title 2" },
      ],
      "document",
      { requestUrlImpl: reqMock, retryDelaysMs: [] }
    );
    expect(reqMock).toHaveBeenCalledTimes(2);
    const docBody = JSON.parse(String(reqMock.mock.calls[0][0].body));
    expect(docBody.taskType).toBeUndefined();
    expect(docBody.title).toBeUndefined();
    expect(docBody.content.parts[0].text).toBe("title: Title 1 | text: Doc 1");

    await embedTextsWithSettings(
      makeSettings({ geminiEmbeddingModel: "gemini-embedding-2", embeddingDimensions: 768 }),
      [{ text: "my question" }],
      "query",
      { requestUrlImpl: reqMock, retryDelaysMs: [] }
    );
    const queryBody = JSON.parse(String(reqMock.mock.calls[2][0].body));
    expect(queryBody.content.parts[0].text).toBe("task: question answering | query: my question");
  });

  it("calls OpenAI-compatible /embeddings and sorts results by index", async () => {
    const reqMock = vi.fn(async () =>
      makeFakeResponse({
        data: [
          { index: 1, embedding: [0, 1, 0, 0] },
          { index: 0, embedding: [1, 0, 0, 0] },
        ],
      })
    );
    const res = await embedTextsWithSettings(
      makeSettings({
        embeddingProvider: "openai-compatible",
        openaiEmbeddingModel: "text-embedding-3-small",
      }),
      [{ text: "first" }, { text: "second" }],
      "document",
      { requestUrlImpl: reqMock, retryDelaysMs: [] }
    );

    const call = reqMock.mock.calls[0][0];
    expect(call.url).toBe("https://api.openai.com/v1/embeddings");
    expect(call.headers?.Authorization).toBe("Bearer test-openai-key");
    expect(res.vectors[0]).toEqual([1, 0, 0, 0]);
    expect(res.vectors[1]).toEqual([0, 1, 0, 0]);
  });
});

describe("VaultVectorStore", () => {
  it("syncs incrementally, skips unchanged files, handles edits/deletes, and resets on model change", async () => {
    const { app, setNote, deleteNote } = createFakeRagApp({
      "Notes/Focus.md": "# 深度工作\n\n保持专注减少上下文切换。",
      "Notes/Sleep.md": "# 睡眠优化\n\n保证规律作息提升记忆力。",
    });
    const store = new VaultVectorStore(app, "vault-agent");

    const reqMock = vi.fn(async (param: { body?: string | ArrayBuffer }) => {
      const parsed = JSON.parse(String(param.body)) as {
        requests?: Array<{ content: { parts: Array<{ text: string }> } }>;
        content?: { parts: Array<{ text: string }> };
      };
      const vectorForText = (txt: string) => {
        const out = new Array<number>(768).fill(0);
        if (txt.includes("专注") || txt.includes("工作") || txt.includes("效率")) {
          out[0] = 1;
        } else {
          out[1] = 1;
        }
        return out;
      };

      if (parsed.requests) {
        return makeFakeResponse({
          embeddings: parsed.requests.map((r) => ({
            values: vectorForText(r.content.parts[0].text),
          })),
        });
      }
      return makeFakeResponse({
        embedding: { values: vectorForText(parsed.content?.parts[0].text ?? "") },
      });
    });

    const settings = makeSettings();
    const first = await store.syncIncremental(settings, {
      deps: { requestUrlImpl: reqMock, retryDelaysMs: [] },
    });
    expect(first.addedOrUpdatedFiles).toBe(2);
    expect(first.totalIndexedFiles).toBe(2);
    expect(reqMock).toHaveBeenCalledTimes(1);

    // Second sync with no changes skips API calls
    const second = await store.syncIncremental(settings, {
      deps: { requestUrlImpl: reqMock, retryDelaysMs: [] },
    });
    expect(second.addedOrUpdatedFiles).toBe(0);
    expect(reqMock).toHaveBeenCalledTimes(1);

    // Search matches semantically related note
    const hits = await store.searchSemantic(settings, "怎么提高工作效率", 5, {
      requestUrlImpl: reqMock,
      retryDelaysMs: [],
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].path).toBe("Notes/Focus.md");
    expect(hits[0].score).toBeCloseTo(1, 2);

    // Modify one note and delete another
    setNote("Notes/Focus.md", "# 深度工作进阶\n\n番茄钟配合专注。", 2000);
    deleteNote("Notes/Sleep.md");
    const third = await store.syncIncremental(settings, {
      deps: { requestUrlImpl: reqMock, retryDelaysMs: [] },
    });
    expect(third.addedOrUpdatedFiles).toBe(1);
    expect(third.removedFiles).toBe(1);
    expect(third.totalIndexedFiles).toBe(1);

    // Reload from persisted adapter JSON
    const reloaded = new VaultVectorStore(app, "vault-agent");
    await reloaded.load();
    expect(reloaded.getStats().indexedFiles).toBe(1);

    // Changing model resets index and re-embeds all notes
    const nextSettings = makeSettings({ geminiEmbeddingModel: "gemini-embedding-2" });
    const rebuilt = await reloaded.syncIncremental(nextSettings, {
      deps: { requestUrlImpl: reqMock, retryDelaysMs: [] },
    });
    expect(rebuilt.addedOrUpdatedFiles).toBe(1);
    expect(rebuilt.totalIndexedFiles).toBe(1);
  });
});

describe("retrieveVaultKnowledge", () => {
  it("merges semantic and fuzzy hits with RRF and gracefully degrades when semantic fails", async () => {
    const { app } = createFakeRagApp({
      "Notes/Focus.md": "# 深度工作\n\n通过番茄钟提升注意力与深度学习。",
      "Notes/Idea.md": "# 灵感记录\n\n关于效率工具的想法。",
    });
    const store = new VaultVectorStore(app, "vault-agent");
    const settings = makeSettings();

    const vectorReq = vi.fn(async (param: { body?: string | ArrayBuffer }) => {
      const parsed = JSON.parse(String(param.body)) as {
        requests?: Array<{ content: { parts: Array<{ text: string }> } }>;
        content?: { parts: Array<{ text: string }> };
      };
      const vec = (txt: string) =>
        txt.includes("注意力") || txt.includes("效率") ? [1, 0, 0, 0] : [0, 1, 0, 0];
      if (parsed.requests) {
        return makeFakeResponse({
          embeddings: parsed.requests.map((r) => ({ values: vec(r.content.parts[0].text) })),
        });
      }
      return makeFakeResponse({
        embedding: { values: vec(parsed.content?.parts[0].text ?? "") },
      });
    });

    await store.syncIncremental(settings, {
      deps: { requestUrlImpl: vectorReq, retryDelaysMs: [] },
    });

    const hybrid = await retrieveVaultKnowledge(app, store, settings, "效率", {
      embeddingDeps: { requestUrlImpl: vectorReq, retryDelaysMs: [] },
    });
    expect(hybrid.usedSemantic).toBe(true);
    expect(hybrid.sources.some((s) => s.matchType === "hybrid")).toBe(true);
    expect(hybrid.contextBlock).toContain("[[Notes/Focus|Focus]]");

    // Simulate embedding failure -> falls back cleanly to fuzzy search
    const failingReq = vi.fn(async () => {
      throw new Error("network down");
    });
    const fallback = await retrieveVaultKnowledge(app, store, settings, "效率", {
      embeddingDeps: { requestUrlImpl: failingReq, retryDelaysMs: [] },
    });
    expect(fallback.usedSemantic).toBe(false);
    expect(fallback.sources.length).toBeGreaterThan(0);
    expect(fallback.sources.every((s) => s.matchType === "fuzzy")).toBe(true);
  });
});
