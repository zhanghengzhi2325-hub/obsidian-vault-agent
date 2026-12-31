import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { executeVaultTool } from "../src/tools";
import { normalizeVaultPath } from "../src/tools/path-utils";
import { DEFAULT_SETTINGS, type PluginSettings } from "../src/types";

function createFakeApp(initialFiles: Record<string, string>) {
  const files = new Map<string, { file: TFile; content: string; frontmatter: Record<string, unknown> }>();
  const resolvedLinks: Record<string, Record<string, number>> = {
    "Projects/Alpha.md": { "Notes/Idea.md": 1 },
  };
  const trashed: string[] = [];

  for (const [path, content] of Object.entries(initialFiles)) {
    files.set(path, {
      file: new TFile(path, content.length, Date.now()),
      content,
      frontmatter: path.includes("Alpha") ? { status: "active", tags: ["project"] } : {},
    });
  }

  const vault = {
    getMarkdownFiles: () => [...files.values()].map((e) => e.file).filter((f) => f.extension === "md"),
    getFiles: () => [...files.values()].map((e) => e.file),
    getAbstractFileByPath: (p: string) => files.get(p)?.file ?? null,
    cachedRead: async (f: TFile) => files.get(f.path)?.content ?? "",
    read: async (f: TFile) => files.get(f.path)?.content ?? "",
    createFolder: vi.fn(async () => undefined),
    create: vi.fn(async (p: string, content: string) => {
      const tf = new TFile(p, content.length, Date.now());
      files.set(p, { file: tf, content, frontmatter: {} });
      return tf;
    }),
    modify: vi.fn(async (f: TFile, content: string) => {
      const entry = files.get(f.path);
      if (entry) entry.content = content;
    }),
    trash: vi.fn(async (f: TFile) => {
      trashed.push(f.path);
      files.delete(f.path);
    }),
  };

  const metadataCache = {
    resolvedLinks,
    getFileCache: (f: TFile) => {
      const entry = files.get(f.path);
      if (!entry) return null;
      return {
        frontmatter: entry.frontmatter,
        tags: entry.content.includes("#urgent") ? [{ tag: "#urgent" }] : [],
        headings: [{ heading: "Overview" }],
      };
    },
  };

  const fileManager = {
    processFrontMatter: vi.fn(async (f: TFile, cb: (fm: Record<string, unknown>) => void) => {
      const entry = files.get(f.path);
      if (entry) cb(entry.frontmatter);
    }),
    renameFile: vi.fn(async (f: TFile, newPath: string) => {
      const entry = files.get(f.path);
      if (!entry) return;
      files.delete(f.path);
      const renamed = new TFile(newPath, entry.content.length, Date.now());
      files.set(newPath, { ...entry, file: renamed });
    }),
  };

  const workspace = {
    getActiveFile: () => files.get("Projects/Alpha.md")?.file ?? null,
  };

  return { app: { vault, metadataCache, fileManager, workspace } as never, files, trashed };
}

function makeSettings(mode: PluginSettings["agent"]["writeApprovalMode"] = "confirm_all_writes"): PluginSettings {
  return {
    ...DEFAULT_SETTINGS,
    agent: { ...DEFAULT_SETTINGS.agent, writeApprovalMode: mode },
  };
}

describe("path-utils", () => {
  it("rejects path traversal and absolute OS paths", () => {
    expect(() => normalizeVaultPath("../secret.md")).toThrow();
    expect(() => normalizeVaultPath("Notes/../../secret.md")).toThrow();
    expect(() => normalizeVaultPath("C:/Windows/System32")).toThrow();
    expect(normalizeVaultPath(" /Notes//Test.md/ ")).toBe("Notes/Test.md");
  });
});

describe("vault tools & approval gate", () => {
  it("executes search_notes and get_note_links automatically without approval", async () => {
    const { app } = createFakeApp({
      "Projects/Alpha.md": "# Alpha\n\nLaunch checklist #urgent\n[[Notes/Idea]]",
      "Notes/Idea.md": "# Idea\n\nMobile voice agent design notes.",
    });
    const approval = vi.fn(async () => true);

    const searchRes = await executeVaultTool(
      { app, settings: makeSettings() },
      {
        id: "c1",
        name: "search_notes",
        arguments: { query: "checklist", tag: "urgent", frontmatter_key: "status", frontmatter_value: "active" },
      },
      approval
    );
    expect(approval).not.toHaveBeenCalled();
    expect(searchRes.isError).toBe(false);
    const parsedSearch = JSON.parse(searchRes.content);
    expect(parsedSearch.results[0].path).toBe("Projects/Alpha.md");

    const linksRes = await executeVaultTool(
      { app, settings: makeSettings() },
      { id: "c2", name: "get_note_links", arguments: { path: "Notes/Idea.md" } },
      approval
    );
    const parsedLinks = JSON.parse(linksRes.content);
    expect(parsedLinks.backlinks).toEqual(["Projects/Alpha.md"]);
  });

  it("blocks create_note when user rejects, and creates when user approves", async () => {
    const { app, files } = createFakeApp({});

    const rejected = await executeVaultTool(
      { app, settings: makeSettings("confirm_all_writes") },
      { id: "c1", name: "create_note", arguments: { path: "Voice/Summary", content: "# Hello" } },
      async () => false
    );
    expect(rejected.status).toBe("rejected");
    expect(files.has("Voice/Summary.md")).toBe(false);

    const approved = await executeVaultTool(
      { app, settings: makeSettings("confirm_all_writes") },
      { id: "c2", name: "create_note", arguments: { path: "Voice/Summary", content: "# Hello" } },
      async (action) => {
        expect(action.preview.path).toBe("Voice/Summary.md");
        return true;
      }
    );
    expect(approved.status).toBe("done");
    expect(files.get("Voice/Summary.md")?.content).toBe("# Hello");
  });

  it("supports append under heading, exact edit_note, frontmatter update, rename, and trash delete", async () => {
    const { app, files, trashed } = createFakeApp({
      "Notes/Doc.md": "# Title\n\n## Tasks\n- [ ] Task A\n\n## Notes\nOld line here.",
    });
    const ctx = { app, settings: makeSettings("auto_all") };

    const appRes = await executeVaultTool(ctx, {
      id: "1",
      name: "append_to_note",
      arguments: { path: "Notes/Doc.md", heading: "Tasks", content: "- [ ] Task B" },
    });
    expect(appRes.status).toBe("done");
    expect(files.get("Notes/Doc.md")?.content).toContain("- [ ] Task B\n\n## Notes");

    const badEdit = await executeVaultTool(ctx, {
      id: "2",
      name: "edit_note",
      arguments: { path: "Notes/Doc.md", old_text: "DOES NOT EXIST", new_text: "X" },
    });
    expect(badEdit.isError).toBe(true);

    const goodEdit = await executeVaultTool(ctx, {
      id: "3",
      name: "edit_note",
      arguments: { path: "Notes/Doc.md", old_text: "Old line here.", new_text: "New line here." },
    });
    expect(goodEdit.status).toBe("done");
    expect(files.get("Notes/Doc.md")?.content).toContain("New line here.");

    const fmRes = await executeVaultTool(ctx, {
      id: "4",
      name: "update_frontmatter",
      arguments: { path: "Notes/Doc.md", set: { status: "done" } },
    });
    expect(fmRes.status).toBe("done");
    expect(files.get("Notes/Doc.md")?.frontmatter.status).toBe("done");

    const mvRes = await executeVaultTool(ctx, {
      id: "5",
      name: "move_or_rename_note",
      arguments: { from_path: "Notes/Doc.md", to_path: "Archive/Doc.md" },
    });
    expect(mvRes.status).toBe("done");
    expect(files.has("Archive/Doc.md")).toBe(true);

    const delRes = await executeVaultTool(ctx, {
      id: "6",
      name: "delete_note",
      arguments: { path: "Archive/Doc.md" },
    });
    expect(delRes.status).toBe("done");
    expect(trashed).toEqual(["Archive/Doc.md"]);
  });
});

describe("fuzzy Chinese & multi-keyword whole-vault search", () => {
  it("matches continuous Chinese phrase via CJK bigrams when terms appear separately", async () => {
    const { app } = createFakeApp({
      "Finance/HousePlan.md": "今年准备买房，正在比较不同银行的房贷以及 LPR 最新利率走势。",
      "Notes/Cooking.md": "周末做红烧肉和番茄炒蛋。",
    });
    const res = await executeVaultTool(
      { app, settings: makeSettings() },
      { id: "fz1", name: "search_notes", arguments: { query: "买房贷款利率" } }
    );
    const parsed = JSON.parse(res.content);
    expect(parsed.totalMatched).toBe(1);
    expect(parsed.results[0].path).toBe("Finance/HousePlan.md");
    expect(parsed.results[0].matchedTerms.length).toBeGreaterThanOrEqual(2);
  });

  it("retrieves notes matching different synonyms via keywords array in one call", async () => {
    const { app } = createFakeApp({
      "Work/Focus.md": "每天上午保持深度专注工作两小时。",
      "Habits/Pomodoro.md": "用番茄钟 25 分钟间隔来改善效率。",
      "Books/Time.md": "时间管理的核心是精力分配。",
      "Travel/Kyoto.md": "京都赏枫路线攻略。",
    });
    const res = await executeVaultTool(
      { app, settings: makeSettings() },
      {
        id: "fz2",
        name: "search_notes",
        arguments: { query: "如何更高效学习", keywords: ["专注", "番茄钟", "时间管理"] },
      }
    );
    const parsed = JSON.parse(res.content);
    const paths = parsed.results.map((r: { path: string }) => r.path);
    expect(paths).toContain("Work/Focus.md");
    expect(paths).toContain("Habits/Pomodoro.md");
    expect(paths).toContain("Books/Time.md");
    expect(paths).not.toContain("Travel/Kyoto.md");
  });

  it("matches mixed CJK/Latin and ignores spacing differences", async () => {
    const { app } = createFakeApp({
      "Tech/Plugin.md": "如何开发 Obsidian 第三方插件并同步到手机。",
    });
    const res = await executeVaultTool(
      { app, settings: makeSettings() },
      { id: "fz3", name: "search_notes", arguments: { query: "obsidian插件" } }
    );
    const parsed = JSON.parse(res.content);
    expect(parsed.results[0].path).toBe("Tech/Plugin.md");
  });

  it("matches note titles via fuzzy subsequence", async () => {
    const { app } = createFakeApp({
      "Dev/Obsidian插件开发指南.md": "一些笔记内容。",
    });
    const res = await executeVaultTool(
      { app, settings: makeSettings() },
      { id: "fz4", name: "search_notes", arguments: { query: "ob插件" } }
    );
    const parsed = JSON.parse(res.content);
    expect(parsed.results[0].path).toBe("Dev/Obsidian插件开发指南.md");
  });

  it("list_note_titles scans titles with fuzzy filter and performs zero content reads", async () => {
    const { app } = createFakeApp({
      "Dev/Obsidian插件开发指南.md": "正文不应被读取",
      "Life/Grocery.md": "牛奶 鸡蛋",
    });
    const cachedReadSpy = vi.spyOn(app.vault, "cachedRead");
    const readSpy = vi.spyOn(app.vault, "read");

    const res = await executeVaultTool(
      { app, settings: makeSettings() },
      { id: "lt1", name: "list_note_titles", arguments: { filter: "ob插件" } }
    );
    const parsed = JSON.parse(res.content);
    expect(parsed.total).toBe(1);
    expect(parsed.notes[0].path).toBe("Dev/Obsidian插件开发指南.md");
    expect(cachedReadSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
  });
});
