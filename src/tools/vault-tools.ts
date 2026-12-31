import { TFile, type App } from "obsidian";
import { isAudioExtension } from "../audio/mime";
import { transcribeAudioWithSettings } from "../providers";
import type { VaultVectorStore } from "../rag/vector-store";
import type {
  ActionPreview,
  GeminiTranscribeMode,
  PluginSettings,
  ToolDefinition,
} from "../types";
import {
  ensureMarkdownExtension,
  getParentFolder,
  normalizeVaultPath,
} from "./path-utils";
import {
  getNoteLinks,
  getVaultOverview,
  listVaultNoteTitles,
  searchVaultNotes,
} from "./search";

export interface VaultToolContext {
  app: App;
  settings: PluginSettings;
  vectorStore?: VaultVectorStore;
  signal?: AbortSignal;
}

export interface RegisteredTool {
  definition: ToolDefinition;
  buildPreview?: (
    ctx: VaultToolContext,
    args: Record<string, unknown>
  ) => Promise<ActionPreview>;
  execute: (
    ctx: VaultToolContext,
    args: Record<string, unknown>
  ) => Promise<unknown>;
}

const MAX_READ_CHARS = 16000;
const DEFAULT_READ_LINES = 250;

function getRequiredString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`缺少必填参数：${key}`);
  }
  return val;
}

function resolveFileOrThrow(app: App, rawPath: string): TFile {
  const norm = normalizeVaultPath(rawPath);
  const abs = app.vault.getAbstractFileByPath(norm);
  if (abs instanceof TFile) return abs;
  // Also allow omitting `.md` for markdown notes.
  if (!norm.toLowerCase().endsWith(".md")) {
    const mdAbs = app.vault.getAbstractFileByPath(`${norm}.md`);
    if (mdAbs instanceof TFile) return mdAbs;
  }
  throw new Error(`未找到文件：${norm}`);
}

export async function ensureFolderExists(app: App, folderPath: string): Promise<void> {
  const norm = normalizeVaultPath(folderPath);
  if (!norm) return;
  const parts = norm.split("/");
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const existing = app.vault.getAbstractFileByPath(current);
    if (!existing) {
      await app.vault.createFolder(current);
    }
  }
}

function truncateText(text: string, limit = 1200): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n...(已截断，共 ${text.length} 字符)`;
}

function insertUnderHeading(
  original: string,
  headingQuery: string,
  contentToAppend: string
): string {
  const lines = original.split(/\r?\n/);
  const target = headingQuery.replace(/^#+\s*/, "").trim().toLowerCase();
  let headingIdx = -1;
  let headingLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!match) continue;
    if (match[2].trim().toLowerCase() === target) {
      headingIdx = i;
      headingLevel = match[1].length;
      break;
    }
  }

  if (headingIdx === -1) {
    const prefix = original.endsWith("\n") || original === "" ? "" : "\n";
    return `${original}${prefix}\n## ${headingQuery.replace(/^#+\s*/, "").trim()}\n\n${contentToAppend}\n`;
  }

  let insertIdx = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const match = lines[i].match(/^(#{1,6})\s+/);
    if (match && match[1].length <= headingLevel) {
      insertIdx = i;
      break;
    }
  }

  while (insertIdx > headingIdx + 1 && lines[insertIdx - 1].trim() === "") {
    insertIdx -= 1;
  }

  const nextLines = [...lines];
  nextLines.splice(insertIdx, 0, "", contentToAppend);
  return nextLines.join("\n");
}

function computeEditReplacement(
  original: string,
  args: Record<string, unknown>
): string {
  const fullContent = typeof args.full_content === "string" ? args.full_content : undefined;
  if (fullContent !== undefined) {
    return fullContent;
  }
  const oldText = typeof args.old_text === "string" ? args.old_text : undefined;
  const newText = typeof args.new_text === "string" ? args.new_text : undefined;
  if (oldText === undefined || newText === undefined) {
    throw new Error("edit_note 需要提供 old_text + new_text，或提供 full_content。");
  }
  if (!oldText) {
    throw new Error("old_text 不能为空。");
  }
  const firstIdx = original.indexOf(oldText);
  if (firstIdx === -1) {
    throw new Error("在笔记中未找到匹配的 old_text，请先调用 read_note 确认准确原文。");
  }
  const secondIdx = original.indexOf(oldText, firstIdx + oldText.length);
  if (secondIdx !== -1) {
    throw new Error("old_text 在笔记中出现多次，请提供更多上下文使其唯一。");
  }
  return (
    original.slice(0, firstIdx) +
    newText +
    original.slice(firstIdx + oldText.length)
  );
}

export const VAULT_TOOLS: RegisteredTool[] = [
  // ---- READ TOOLS ----
  {
    definition: {
      name: "get_vault_overview",
      description: "获取知识库概览：笔记总数、录音文件数、顶层目录、热门标签、最近修改的笔记和当前打开的笔记。",
      kind: "read",
      parameters: { type: "object", properties: {} },
    },
    execute: async (ctx) => getVaultOverview(ctx.app, isAudioExtension),
  },
  {
    definition: {
      name: "list_files",
      description: "列出知识库或指定目录下的文件，可按扩展名筛选。",
      kind: "read",
      parameters: {
        type: "object",
        properties: {
          folder: { type: "string", description: "相对库根目录的文件夹路径，留空表示根目录。" },
          recursive: { type: "boolean", description: "是否递归子目录，默认 true。" },
          extensions: {
            type: "array",
            items: { type: "string" },
            description: "扩展名筛选，如 ['md'] 或 ['m4a','mp3']。",
          },
          limit: { type: "number", description: "最多返回条数，默认 50，最大 150。" },
        },
      },
    },
    execute: async (ctx, args) => {
      const folder =
        typeof args.folder === "string" && args.folder.trim()
          ? normalizeVaultPath(args.folder)
          : "";
      const recursive = args.recursive !== false;
      const extFilter = Array.isArray(args.extensions)
        ? new Set(
            args.extensions
              .map((e) => String(e).toLowerCase().replace(/^\./, ""))
              .filter(Boolean)
          )
        : null;
      const limit = Math.min(150, Math.max(1, Number(args.limit) || 50));

      const files = ctx.app.vault.getFiles().filter((file) => {
        if (folder) {
          if (!file.path.startsWith(`${folder}/`)) return false;
          if (!recursive) {
            const rel = file.path.slice(folder.length + 1);
            if (rel.includes("/")) return false;
          }
        } else if (!recursive && file.path.includes("/")) {
          return false;
        }
        if (extFilter && !extFilter.has(file.extension.toLowerCase())) {
          return false;
        }
        return true;
      });

      files.sort((a, b) => b.stat.mtime - a.stat.mtime);
      return {
        total: files.length,
        files: files.slice(0, limit).map((f) => ({
          path: f.path,
          size: f.stat.size,
          modified: new Date(f.stat.mtime).toISOString().slice(0, 10),
        })),
      };
    },
  },
  {
    definition: {
      name: "search_notes",
      description:
        "全库模糊检索 Markdown 笔记：支持中文自动二元切词、空格/中英混排容错、标题模糊子序列匹配，以及多同义词/关联词（keywords）并行检索。查模糊概念时强烈建议同时传入 3-8 个相关词。",
      kind: "read",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "用户原始搜索词或短语（支持连续中文词与中英混排）。" },
          keywords: {
            type: "array",
            items: { type: "string" },
            description: "一组相关词、同义词、近义表达或中英文对应词，全库并行模糊检索，强烈推荐传入 3-8 个联想词。",
          },
          fuzzy: { type: "boolean", description: "是否开启中文自动模糊切词与标题模糊匹配，默认 true。" },
          folder: { type: "string", description: "限定搜索的目录路径。" },
          tag: { type: "string", description: "限定标签，如 '#工作' 或 'project'。" },
          frontmatter_key: { type: "string", description: "frontmatter 字段名。" },
          frontmatter_value: { type: "string", description: "frontmatter 字段值包含的文本。" },
          modified_within_days: { type: "number", description: "仅搜索最近 N 天修改的笔记。" },
          limit: { type: "number", description: "返回结果上限，默认 15。" },
        },
      },
    },
    execute: async (ctx, args) =>
      searchVaultNotes(ctx.app, {
        query: typeof args.query === "string" ? args.query : undefined,
        keywords: Array.isArray(args.keywords)
          ? args.keywords.filter((k): k is string => typeof k === "string")
          : undefined,
        fuzzy: typeof args.fuzzy === "boolean" ? args.fuzzy : true,
        folder: typeof args.folder === "string" ? args.folder : undefined,
        tag: typeof args.tag === "string" ? args.tag : undefined,
        frontmatterKey:
          typeof args.frontmatter_key === "string" ? args.frontmatter_key : undefined,
        frontmatterValue:
          typeof args.frontmatter_value === "string" ? args.frontmatter_value : undefined,
        modifiedWithinDays:
          typeof args.modified_within_days === "number"
            ? args.modified_within_days
            : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      }),
  },
  {
    definition: {
      name: "list_note_titles",
      description:
        "极速扫描全库笔记标题、标签和各级小标题（不读取正文，手机端零负担）。当关键词搜索结果偏少时，用此工具发现可能相关的笔记。",
      kind: "read",
      parameters: {
        type: "object",
        properties: {
          folder: { type: "string", description: "可选文件夹筛选。" },
          filter: { type: "string", description: "可选模糊筛选词（匹配标题、路径、标签、小标题）。" },
          limit: { type: "number", description: "最多返回条数，默认 100，最大 300。" },
        },
      },
    },
    execute: async (ctx, args) =>
      listVaultNoteTitles(ctx.app, {
        folder: typeof args.folder === "string" ? args.folder : undefined,
        filter: typeof args.filter === "string" ? args.filter : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      }),
  },
  {
    definition: {
      name: "semantic_search",
      description:
        "基于向量语义索引在全库查找含义相近的笔记片段（即使字面用词完全不同也能召回）。如果索引尚未建立，会提示改用 search_notes。",
      kind: "read",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "自然语言问题或语义查询。" },
          limit: { type: "number", description: "返回片段数量，默认 6，最大 15。" },
        },
        required: ["query"],
      },
    },
    execute: async (ctx, args) => {
      const query = getRequiredString(args, "query");
      const limit = Math.min(15, Math.max(1, Number(args.limit) || 6));
      if (!ctx.vectorStore || ctx.vectorStore.getStats().totalChunks === 0) {
        return {
          indexed: false,
          message:
            "语义向量索引尚未建立（可在顶部点「建立语义索引」或在设置中同步）。请先使用 search_notes 搭配 keywords 进行模糊检索。",
          results: [],
        };
      }
      const hits = await ctx.vectorStore.searchSemantic(ctx.settings, query, limit, {
        signal: ctx.signal,
      });
      return {
        indexed: true,
        results: hits,
      };
    },
  },
  {
    definition: {
      name: "read_note",
      description: "读取指定笔记的 frontmatter、正文内容（支持分页）以及双链统计。修改笔记前务必先调用本工具。",
      kind: "read",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "笔记路径（例如 'Folder/Note.md'）。" },
          start_line: { type: "number", description: "起始行号（从 1 开始），默认 1。" },
          max_lines: { type: "number", description: "最多读取行数，默认 250。" },
        },
        required: ["path"],
      },
    },
    execute: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      const fullText = await ctx.app.vault.cachedRead(file);
      const lines = fullText.split(/\r?\n/);
      const startLine = Math.max(1, Number(args.start_line) || 1);
      const maxLines = Math.min(400, Math.max(1, Number(args.max_lines) || DEFAULT_READ_LINES));
      let slice = lines.slice(startLine - 1, startLine - 1 + maxLines).join("\n");
      let truncatedByChars = false;
      if (slice.length > MAX_READ_CHARS) {
        slice = slice.slice(0, MAX_READ_CHARS);
        truncatedByChars = true;
      }
      const cache = ctx.app.metadataCache.getFileCache(file);
      const links = getNoteLinks(ctx.app, file.path);
      return {
        path: file.path,
        total_lines: lines.length,
        start_line: startLine,
        has_more: startLine - 1 + maxLines < lines.length || truncatedByChars,
        frontmatter: cache?.frontmatter ?? null,
        outgoing_links: links.outgoing.slice(0, 30),
        backlinks_count: links.backlinks.length,
        content: slice,
      };
    },
  },
  {
    definition: {
      name: "get_active_note",
      description: "获取用户当前正在 Obsidian 中打开查看的笔记路径和内容摘要。",
      kind: "read",
      parameters: { type: "object", properties: {} },
    },
    execute: async (ctx) => {
      const file = ctx.app.workspace.getActiveFile();
      if (!file) {
        return { active: false, message: "当前没有打开任何笔记。" };
      }
      const content = await ctx.app.vault.cachedRead(file);
      return {
        active: true,
        path: file.path,
        title: file.basename,
        total_chars: content.length,
        content: content.slice(0, MAX_READ_CHARS),
        truncated: content.length > MAX_READ_CHARS,
      };
    },
  },
  {
    definition: {
      name: "get_note_links",
      description: "查询某篇笔记的出链（outgoing links）和反向链接（backlinks）。",
      kind: "read",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "笔记路径。" },
        },
        required: ["path"],
      },
    },
    execute: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      return getNoteLinks(ctx.app, file.path);
    },
  },
  {
    definition: {
      name: "list_audio_files",
      description: "列出知识库中的录音/音频文件（m4a, mp3, wav, webm, ogg, aac, flac, opus 等），按修改时间倒序排列。",
      kind: "read",
      parameters: {
        type: "object",
        properties: {
          folder: { type: "string", description: "可选文件夹筛选。" },
          limit: { type: "number", description: "最多返回数量，默认 20。" },
        },
      },
    },
    execute: async (ctx, args) => {
      const folder =
        typeof args.folder === "string" && args.folder.trim()
          ? normalizeVaultPath(args.folder)
          : "";
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
      const audioFiles = ctx.app.vault
        .getFiles()
        .filter((f) => isAudioExtension(f.extension))
        .filter((f) => !folder || f.path.startsWith(`${folder}/`))
        .sort((a, b) => b.stat.mtime - a.stat.mtime);

      return {
        total: audioFiles.length,
        files: audioFiles.slice(0, limit).map((f) => ({
          path: f.path,
          name: f.name,
          size_bytes: f.stat.size,
          modified: new Date(f.stat.mtime).toISOString().slice(0, 16).replace("T", " "),
        })),
      };
    },
  },
  {
    definition: {
      name: "transcribe_audio_file",
      description: "读取并转写知识库中已有的录音文件，返回文字转写稿（默认使用 Gemini Transcribe 1 或 OpenAI 兼容转写接口）。",
      kind: "read",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "音频文件路径，例如 'Recordings/meeting.m4a'。" },
          mode: {
            type: "string",
            enum: ["smart", "verbatim", "verbatim_diarize"],
            description: "转写模式：smart（智能润色）、verbatim（逐字稿）、verbatim_diarize（逐字+说话人）。",
          },
        },
        required: ["path"],
      },
    },
    execute: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      if (!isAudioExtension(file.extension)) {
        throw new Error(`文件不是支持的音频格式：${file.path}`);
      }
      const buffer = await ctx.app.vault.readBinary(file);
      const mode =
        args.mode === "smart" ||
        args.mode === "verbatim" ||
        args.mode === "verbatim_diarize"
          ? (args.mode as GeminiTranscribeMode)
          : undefined;

      const result = await transcribeAudioWithSettings(
        ctx.settings,
        buffer,
        file.name,
        undefined,
        { mode, signal: ctx.signal }
      );
      return {
        path: file.path,
        provider: result.provider,
        model: result.model,
        transcript: result.text,
      };
    },
  },

  // ---- WRITE TOOLS (approval-gated) ----
  {
    definition: {
      name: "create_note",
      description: "在知识库中新建一篇 Markdown 笔记（会自动创建缺失的父目录；如果文件已存在会报错）。",
      kind: "write",
      destructive: false,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "新笔记路径（如 'Voice Notes/会议总结.md'）。" },
          content: { type: "string", description: "完整的 Markdown 正文内容。" },
        },
        required: ["path", "content"],
      },
    },
    buildPreview: async (ctx, args) => {
      const path = ensureMarkdownExtension(getRequiredString(args, "path"));
      const content = typeof args.content === "string" ? args.content : "";
      if (ctx.app.vault.getAbstractFileByPath(path)) {
        throw new Error(`笔记已存在：${path}。如需修改请使用 edit_note 或 append_to_note。`);
      }
      return {
        title: "新建笔记",
        actionLabel: "新建",
        path,
        summary: `将创建新笔记（${content.length} 字符）`,
        afterSnippet: truncateText(content, 1800),
        destructive: false,
      };
    },
    execute: async (ctx, args) => {
      const path = ensureMarkdownExtension(getRequiredString(args, "path"));
      const content = typeof args.content === "string" ? args.content : "";
      if (ctx.app.vault.getAbstractFileByPath(path)) {
        throw new Error(`笔记已存在：${path}。`);
      }
      const parent = getParentFolder(path);
      if (parent) {
        await ensureFolderExists(ctx.app, parent);
      }
      const created = await ctx.app.vault.create(path, content);
      return { ok: true, path: created.path, chars: content.length };
    },
  },
  {
    definition: {
      name: "append_to_note",
      description: "向已有笔记末尾或指定标题下方追加内容。",
      kind: "write",
      destructive: false,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "目标笔记路径。" },
          content: { type: "string", description: "要追加的 Markdown 内容。" },
          heading: { type: "string", description: "可选：追加到该标题下方，例如 '## 待办事项'。" },
        },
        required: ["path", "content"],
      },
    },
    buildPreview: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      const content = getRequiredString(args, "content");
      const heading = typeof args.heading === "string" ? args.heading.trim() : "";
      return {
        title: heading ? "追加到指定标题下" : "追加到笔记末尾",
        actionLabel: "追加",
        path: file.path,
        summary: heading ? `在「${heading}」下追加 ${content.length} 字符` : `在末尾追加 ${content.length} 字符`,
        afterSnippet: truncateText(content, 1400),
        destructive: false,
      };
    },
    execute: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      const content = getRequiredString(args, "content");
      const heading = typeof args.heading === "string" ? args.heading.trim() : "";
      const original = await ctx.app.vault.read(file);
      const next = heading
        ? insertUnderHeading(original, heading, content)
        : `${original}${original.endsWith("\n") || original === "" ? "" : "\n"}\n${content}\n`;
      await ctx.app.vault.modify(file, next);
      return { ok: true, path: file.path, heading: heading || null };
    },
  },
  {
    definition: {
      name: "edit_note",
      description: "编辑已有笔记：推荐提供 old_text 和 new_text 进行精确局部替换，也可提供 full_content 替换全文。",
      kind: "write",
      destructive: true,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "目标笔记路径。" },
          old_text: { type: "string", description: "需要被替换的原文片段（必须唯一匹配）。" },
          new_text: { type: "string", description: "替换后的新文本。" },
          full_content: { type: "string", description: "整篇笔记的新内容（仅在需要大范围重写时使用）。" },
        },
        required: ["path"],
      },
    },
    buildPreview: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      const original = await ctx.app.vault.read(file);
      const updated = computeEditReplacement(original, args);
      const isFull = typeof args.full_content === "string";
      return {
        title: isFull ? "重写整篇笔记" : "修改笔记内容",
        actionLabel: "修改",
        path: file.path,
        summary: isFull
          ? `全文从 ${original.length} 字符更新为 ${updated.length} 字符`
          : "局部精确替换文本片段",
        beforeSnippet: truncateText(
          isFull ? original : String(args.old_text ?? ""),
          1200
        ),
        afterSnippet: truncateText(
          isFull ? updated : String(args.new_text ?? ""),
          1200
        ),
        destructive: true,
      };
    },
    execute: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      const original = await ctx.app.vault.read(file);
      const updated = computeEditReplacement(original, args);
      await ctx.app.vault.modify(file, updated);
      return { ok: true, path: file.path, chars: updated.length };
    },
  },
  {
    definition: {
      name: "update_frontmatter",
      description: "安全地新增、更新或删除笔记的 YAML frontmatter 属性（如 tags、status、date 等）。",
      kind: "write",
      destructive: false,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "目标笔记路径。" },
          set: {
            type: "object",
            description: "要设置或更新的键值对对象。",
            additionalProperties: true,
          },
          remove: {
            type: "array",
            items: { type: "string" },
            description: "要删除的属性名列表。",
          },
        },
        required: ["path"],
      },
    },
    buildPreview: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      const setObj =
        args.set && typeof args.set === "object"
          ? (args.set as Record<string, unknown>)
          : {};
      const removeKeys = Array.isArray(args.remove)
        ? args.remove.map((k) => String(k))
        : [];
      const existing = ctx.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
      return {
        title: "更新笔记属性",
        actionLabel: "属性",
        path: file.path,
        summary: `设置 ${Object.keys(setObj).length} 项，删除 ${removeKeys.length} 项`,
        beforeSnippet: truncateText(JSON.stringify(existing, null, 2), 900),
        afterSnippet: truncateText(
          JSON.stringify({ set: setObj, remove: removeKeys }, null, 2),
          900
        ),
        destructive: false,
      };
    },
    execute: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      const setObj =
        args.set && typeof args.set === "object"
          ? (args.set as Record<string, unknown>)
          : {};
      const removeKeys = Array.isArray(args.remove)
        ? args.remove.map((k) => String(k))
        : [];
      await ctx.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(setObj)) {
          fm[k] = v;
        }
        for (const key of removeKeys) {
          delete fm[key];
        }
      });
      return { ok: true, path: file.path };
    },
  },
  {
    definition: {
      name: "move_or_rename_note",
      description: "移动或重命名笔记/文件，并自动通过 Obsidian 更新库内双链引用。",
      kind: "write",
      destructive: true,
      parameters: {
        type: "object",
        properties: {
          from_path: { type: "string", description: "原文件路径。" },
          to_path: { type: "string", description: "目标文件路径。" },
        },
        required: ["from_path", "to_path"],
      },
    },
    buildPreview: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "from_path"));
      const toRaw = normalizeVaultPath(getRequiredString(args, "to_path"));
      const toPath = file.extension === "md" ? ensureMarkdownExtension(toRaw) : toRaw;
      if (ctx.app.vault.getAbstractFileByPath(toPath)) {
        throw new Error(`目标路径已存在文件：${toPath}`);
      }
      return {
        title: "移动 / 重命名文件",
        actionLabel: "移动",
        path: file.path,
        summary: `移动至 ${toPath}（自动更新双链）`,
        beforeSnippet: file.path,
        afterSnippet: toPath,
        destructive: true,
      };
    },
    execute: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "from_path"));
      const toRaw = normalizeVaultPath(getRequiredString(args, "to_path"));
      const toPath = file.extension === "md" ? ensureMarkdownExtension(toRaw) : toRaw;
      const parent = getParentFolder(toPath);
      if (parent) {
        await ensureFolderExists(ctx.app, parent);
      }
      await ctx.app.fileManager.renameFile(file, toPath);
      return { ok: true, from: file.path, to: toPath };
    },
  },
  {
    definition: {
      name: "delete_note",
      description: "将指定笔记或文件移入 Obsidian 回收站（可恢复）。",
      kind: "write",
      destructive: true,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "要移入回收站的文件路径。" },
        },
        required: ["path"],
      },
    },
    buildPreview: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      let snippet = "";
      if (file.extension === "md") {
        snippet = truncateText(await ctx.app.vault.cachedRead(file), 600);
      }
      return {
        title: "删除文件（移入回收站）",
        actionLabel: "删除",
        path: file.path,
        summary: "文件将被移至 Obsidian 回收站，可在回收站恢复。",
        beforeSnippet: snippet || file.path,
        destructive: true,
      };
    },
    execute: async (ctx, args) => {
      const file = resolveFileOrThrow(ctx.app, getRequiredString(args, "path"));
      await ctx.app.vault.trash(file, false);
      return { ok: true, deleted_to_trash: file.path };
    },
  },
];

export const VAULT_TOOL_MAP = new Map<string, RegisteredTool>(
  VAULT_TOOLS.map((t) => [t.definition.name, t])
);
