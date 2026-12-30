import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { runAgentLoop } from "../src/agent/agent-loop";
import { DEFAULT_SETTINGS, type ChatProvider, type ChatTurnResult } from "../src/types";

function makeFakeVaultApp() {
  const store = new Map<string, { file: TFile; content: string }>();
  const seed = new TFile("Notes/A.md", 12, Date.now());
  store.set("Notes/A.md", { file: seed, content: "Summary source text" });

  return {
    store,
    app: {
      vault: {
        getMarkdownFiles: () => [...store.values()].map((s) => s.file),
        getFiles: () => [...store.values()].map((s) => s.file),
        getAbstractFileByPath: (p: string) => store.get(p)?.file ?? null,
        cachedRead: async (f: TFile) => store.get(f.path)?.content ?? "",
        read: async (f: TFile) => store.get(f.path)?.content ?? "",
        createFolder: vi.fn(async () => undefined),
        create: vi.fn(async (p: string, content: string) => {
          const tf = new TFile(p, content.length, Date.now());
          store.set(p, { file: tf, content });
          return tf;
        }),
      },
      metadataCache: {
        resolvedLinks: {},
        getFileCache: () => null,
      },
      workspace: {
        getActiveFile: () => seed,
      },
    } as never,
  };
}

function scriptedProvider(turns: ChatTurnResult[]): ChatProvider {
  let idx = 0;
  return {
    kind: "gemini",
    model: "gemini-helium",
    runTurn: async () => {
      const turn = turns[Math.min(idx, turns.length - 1)];
      idx += 1;
      return turn;
    },
  };
}

describe("runAgentLoop", () => {
  it("runs search -> read -> approved create_note -> final answer", async () => {
    const { app, store } = makeFakeVaultApp();
    const provider = scriptedProvider([
      {
        content: "",
        providerKind: "gemini",
        toolCalls: [{ id: "1", name: "read_note", arguments: { path: "Notes/A.md" } }],
      },
      {
        content: "",
        providerKind: "gemini",
        toolCalls: [
          {
            id: "2",
            name: "create_note",
            arguments: { path: "Notes/Summary.md", content: "# Summary\nDone" },
          },
        ],
      },
      {
        content: "已为你生成 [[Notes/Summary|Summary]]。",
        providerKind: "gemini",
        toolCalls: [],
      },
    ]);

    const approvalSpy = vi.fn(async () => true);
    const result = await runAgentLoop({
      provider,
      toolContext: { app, settings: DEFAULT_SETTINGS },
      history: [{ id: "u1", role: "user", content: "总结 A 并保存", timestamp: 1 }],
      systemInstruction: "sys",
      settings: DEFAULT_SETTINGS,
      callbacks: { onRequestApproval: approvalSpy },
    });

    expect(approvalSpy).toHaveBeenCalledTimes(1);
    expect(store.has("Notes/Summary.md")).toBe(true);
    expect(result.hitIterationLimit).toBe(false);
    expect(result.newMessages[result.newMessages.length - 1].content).toContain("Notes/Summary");
  });

  it("handles user rejection gracefully without mutating vault", async () => {
    const { app, store } = makeFakeVaultApp();
    const provider = scriptedProvider([
      {
        content: "",
        providerKind: "gemini",
        toolCalls: [
          { id: "1", name: "create_note", arguments: { path: "Notes/Blocked.md", content: "x" } },
        ],
      },
      {
        content: "好的，已取消创建。",
        providerKind: "gemini",
        toolCalls: [],
      },
    ]);

    const result = await runAgentLoop({
      provider,
      toolContext: { app, settings: DEFAULT_SETTINGS },
      history: [{ id: "u1", role: "user", content: "新建笔记", timestamp: 1 }],
      systemInstruction: "sys",
      settings: DEFAULT_SETTINGS,
      callbacks: { onRequestApproval: async () => false },
    });

    expect(store.has("Notes/Blocked.md")).toBe(false);
    const toolMsg = result.newMessages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("rejected_by_user");
  });

  it("stops at maxToolIterations safety cap", async () => {
    const { app } = makeFakeVaultApp();
    const infiniteProvider: ChatProvider = {
      kind: "openai-compatible",
      model: "mock",
      runTurn: async () => ({
        content: "",
        providerKind: "openai-compatible",
        toolCalls: [{ id: "loop", name: "get_vault_overview", arguments: {} }],
      }),
    };

    const res = await runAgentLoop({
      provider: infiniteProvider,
      toolContext: { app, settings: { ...DEFAULT_SETTINGS, agent: { ...DEFAULT_SETTINGS.agent, maxToolIterations: 2 } } },
      history: [{ id: "u1", role: "user", content: "loop", timestamp: 1 }],
      systemInstruction: "sys",
      settings: { ...DEFAULT_SETTINGS, agent: { ...DEFAULT_SETTINGS.agent, maxToolIterations: 2 } },
      callbacks: { onRequestApproval: async () => false },
    });

    expect(res.hitIterationLimit).toBe(true);
    expect(res.newMessages[res.newMessages.length - 1].content).toContain("最大工具调用步数");
  });
});
