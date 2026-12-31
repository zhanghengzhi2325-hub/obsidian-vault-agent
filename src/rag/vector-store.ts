import { getAllTags, type App } from "obsidian";
import { chunkMarkdownNote, type NoteChunk } from "./chunker";
import {
  decodeNormalizedVector,
  dotProduct,
  embedTextsWithSettings,
  encodeNormalizedVector,
  getTargetEmbeddingSpec,
  type EmbeddingDeps,
} from "./embeddings";
import type { PluginSettings, ProviderKind } from "../types";

export interface IndexedFileMeta {
  mtime: number;
  size: number;
  chunkCount: number;
}

export interface StoredChunk {
  id: string;
  path: string;
  title: string;
  heading: string;
  tags: string[];
  text: string;
  vecB64: string;
}

export interface SemanticIndexData {
  version: 1;
  provider: ProviderKind;
  model: string;
  dimensions: number;
  updatedAt: number;
  files: Record<string, IndexedFileMeta>;
  chunks: StoredChunk[];
}

export interface SemanticSearchHit {
  path: string;
  title: string;
  heading: string;
  tags: string[];
  text: string;
  score: number;
}

export interface VectorIndexStats {
  indexedFiles: number;
  totalMarkdownFiles: number;
  totalChunks: number;
  staleFilesCount: number;
  model: string;
  dimensions: number;
  updatedAt: number;
}

export interface SyncIndexResult {
  addedOrUpdatedFiles: number;
  removedFiles: number;
  totalIndexedFiles: number;
  totalChunks: number;
}

const MIN_SIMILARITY = 0.3;
const EMBED_BATCH_SIZE = 16;
const SAVE_EVERY_BATCHES = 4;

function createEmptyIndex(
  provider: ProviderKind = "gemini",
  model = "gemini-embedding-001",
  dimensions = 768
): SemanticIndexData {
  return {
    version: 1,
    provider,
    model,
    dimensions,
    updatedAt: 0,
    files: {},
    chunks: [],
  };
}

export class VaultVectorStore {
  private index: SemanticIndexData = createEmptyIndex();
  private vectorCache = new Map<string, Float32Array>();
  private readonly indexDir: string;
  private readonly indexPath: string;
  private isLoaded = false;

  constructor(private readonly app: App, pluginId: string) {
    const configDir = app.vault.configDir || ".obsidian";
    this.indexDir = `${configDir}/plugins/${pluginId}`;
    this.indexPath = `${this.indexDir}/semantic-index.json`;
  }

  async load(): Promise<void> {
    try {
      const exists = await this.app.vault.adapter.exists(this.indexPath);
      if (!exists) {
        this.index = createEmptyIndex();
        this.vectorCache.clear();
        this.isLoaded = true;
        return;
      }
      const raw = await this.app.vault.adapter.read(this.indexPath);
      const parsed = JSON.parse(raw) as Partial<SemanticIndexData>;
      if (
        parsed &&
        parsed.version === 1 &&
        parsed.files &&
        Array.isArray(parsed.chunks)
      ) {
        this.index = {
          version: 1,
          provider: parsed.provider === "openai-compatible" ? "openai-compatible" : "gemini",
          model: typeof parsed.model === "string" ? parsed.model : "gemini-embedding-001",
          dimensions: typeof parsed.dimensions === "number" ? parsed.dimensions : 768,
          updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
          files: parsed.files,
          chunks: parsed.chunks,
        };
        this.rebuildCache();
      } else {
        this.index = createEmptyIndex();
        this.vectorCache.clear();
      }
    } catch {
      this.index = createEmptyIndex();
      this.vectorCache.clear();
    }
    this.isLoaded = true;
  }

  getStats(): VectorIndexStats {
    const mdFiles = this.app.vault.getMarkdownFiles();
    const present = new Set(mdFiles.map((f) => f.path));
    let staleFilesCount = 0;

    for (const file of mdFiles) {
      const meta = this.index.files[file.path];
      if (!meta || meta.mtime !== file.stat.mtime || meta.size !== file.stat.size) {
        staleFilesCount += 1;
      }
    }
    for (const indexedPath of Object.keys(this.index.files)) {
      if (!present.has(indexedPath)) {
        staleFilesCount += 1;
      }
    }

    return {
      indexedFiles: Object.keys(this.index.files).length,
      totalMarkdownFiles: mdFiles.length,
      totalChunks: this.index.chunks.length,
      staleFilesCount,
      model: this.index.model,
      dimensions: this.index.dimensions,
      updatedAt: this.index.updatedAt,
    };
  }

  async clear(): Promise<void> {
    this.index = createEmptyIndex();
    this.vectorCache.clear();
    await this.persist();
  }

  async syncIncremental(
    settings: PluginSettings,
    options: {
      forceRebuild?: boolean;
      signal?: AbortSignal;
      onProgress?: (done: number, total: number, status: string) => void;
      deps?: EmbeddingDeps;
    } = {}
  ): Promise<SyncIndexResult> {
    if (!this.isLoaded) {
      await this.load();
    }

    const spec = getTargetEmbeddingSpec(settings);
    const spaceMismatch =
      this.index.chunks.length > 0 &&
      (this.index.provider !== spec.provider ||
        this.index.model !== spec.model ||
        (spec.provider === "gemini" && this.index.dimensions !== spec.dimensions));

    if (options.forceRebuild || spaceMismatch) {
      this.index = createEmptyIndex(spec.provider, spec.model, spec.dimensions);
      this.vectorCache.clear();
    } else {
      this.index.provider = spec.provider;
      this.index.model = spec.model;
      this.index.dimensions = spec.dimensions;
    }

    const mdFiles = this.app.vault.getMarkdownFiles();
    const currentPaths = new Set(mdFiles.map((f) => f.path));

    // Remove deleted files
    const removedPaths = Object.keys(this.index.files).filter(
      (p) => !currentPaths.has(p)
    );
    if (removedPaths.length > 0) {
      const removedSet = new Set(removedPaths);
      for (const p of removedPaths) {
        delete this.index.files[p];
      }
      this.index.chunks = this.index.chunks.filter((c) => {
        if (removedSet.has(c.path)) {
          this.vectorCache.delete(c.id);
          return false;
        }
        return true;
      });
    }

    // Find files to add or re-index
    const filesToUpdate = mdFiles.filter((file) => {
      const meta = this.index.files[file.path];
      return !meta || meta.mtime !== file.stat.mtime || meta.size !== file.stat.size;
    });

    if (filesToUpdate.length === 0) {
      if (removedPaths.length > 0 || options.forceRebuild || spaceMismatch) {
        this.index.updatedAt = Date.now();
        await this.persist();
      }
      options.onProgress?.(0, 0, "语义索引已是最新");
      return {
        addedOrUpdatedFiles: 0,
        removedFiles: removedPaths.length,
        totalIndexedFiles: Object.keys(this.index.files).length,
        totalChunks: this.index.chunks.length,
      };
    }

    // Remove old chunks for modified files and collect new chunks
    const updatePathSet = new Set(filesToUpdate.map((f) => f.path));
    this.index.chunks = this.index.chunks.filter((c) => {
      if (updatePathSet.has(c.path)) {
        this.vectorCache.delete(c.id);
        return false;
      }
      return true;
    });

    const pendingChunks: NoteChunk[] = [];
    const fileMetaPending = new Map<string, IndexedFileMeta>();

    for (let i = 0; i < filesToUpdate.length; i++) {
      if (options.signal?.aborted) {
        throw new Error("已取消索引同步");
      }
      const file = filesToUpdate[i];
      const content = await this.app.vault.cachedRead(file);
      const cache = this.app.metadataCache.getFileCache(file);
      const tags = cache ? [...new Set(getAllTags(cache) ?? [])] : [];
      const noteChunks = chunkMarkdownNote(file.path, file.basename, tags, content);
      pendingChunks.push(...noteChunks);
      fileMetaPending.set(file.path, {
        mtime: file.stat.mtime,
        size: file.stat.size,
        chunkCount: noteChunks.length,
      });
    }

    const totalChunksToEmbed = pendingChunks.length;
    let embeddedCount = 0;
    let batchNumber = 0;
    const filesRemainingChunks = new Map<string, number>();
    for (const [p, meta] of fileMetaPending.entries()) {
      if (meta.chunkCount === 0) {
        this.index.files[p] = meta;
      } else {
        filesRemainingChunks.set(p, meta.chunkCount);
      }
    }

    for (let i = 0; i < pendingChunks.length; i += EMBED_BATCH_SIZE) {
      if (options.signal?.aborted) {
        await this.persist();
        throw new Error("已取消索引同步（已保留已完成进度）");
      }
      const batch = pendingChunks.slice(i, i + EMBED_BATCH_SIZE);
      batchNumber += 1;
      options.onProgress?.(
        embeddedCount,
        totalChunksToEmbed,
        `正在向量化片段 ${embeddedCount}/${totalChunksToEmbed}...`
      );

      const res = await embedTextsWithSettings(
        settings,
        batch.map((c) => ({ text: c.embedText, title: c.title })),
        "document",
        { ...(options.deps ?? {}), signal: options.signal }
      );

      // Update actual returned dimension (important for OpenAI-compatible models)
      if (res.dimensions > 0) {
        this.index.dimensions = res.dimensions;
      }

      for (let j = 0; j < batch.length; j++) {
        const chunk = batch[j];
        const vecB64 = encodeNormalizedVector(res.vectors[j]);
        this.index.chunks.push({
          id: chunk.id,
          path: chunk.path,
          title: chunk.title,
          heading: chunk.heading,
          tags: chunk.tags,
          text: chunk.text,
          vecB64,
        });
        this.vectorCache.set(chunk.id, decodeNormalizedVector(vecB64));

        const rem = (filesRemainingChunks.get(chunk.path) ?? 1) - 1;
        if (rem <= 0) {
          filesRemainingChunks.delete(chunk.path);
          const meta = fileMetaPending.get(chunk.path);
          if (meta) this.index.files[chunk.path] = meta;
        } else {
          filesRemainingChunks.set(chunk.path, rem);
        }
      }

      embeddedCount += batch.length;
      if (batchNumber % SAVE_EVERY_BATCHES === 0) {
        this.index.updatedAt = Date.now();
        await this.persist();
      }
    }

    this.index.updatedAt = Date.now();
    await this.persist();
    options.onProgress?.(
      totalChunksToEmbed,
      totalChunksToEmbed,
      `同步完成：共索引 ${Object.keys(this.index.files).length} 篇笔记`
    );

    return {
      addedOrUpdatedFiles: filesToUpdate.length,
      removedFiles: removedPaths.length,
      totalIndexedFiles: Object.keys(this.index.files).length,
      totalChunks: this.index.chunks.length,
    };
  }

  async searchSemantic(
    settings: PluginSettings,
    query: string,
    limit = 8,
    deps: EmbeddingDeps = {}
  ): Promise<SemanticSearchHit[]> {
    if (!this.isLoaded) {
      await this.load();
    }
    if (this.index.chunks.length === 0 || !query.trim()) {
      return [];
    }

    // Align query embedding request with the stored index's provider/model/dimensions.
    const querySettings: PluginSettings = {
      ...settings,
      rag: {
        ...settings.rag,
        embeddingProvider: this.index.provider,
        geminiEmbeddingModel:
          this.index.provider === "gemini"
            ? this.index.model
            : settings.rag.geminiEmbeddingModel,
        openaiEmbeddingModel:
          this.index.provider === "openai-compatible"
            ? this.index.model
            : settings.rag.openaiEmbeddingModel,
        embeddingDimensions: this.index.dimensions,
      },
    };

    const queryRes = await embedTextsWithSettings(
      querySettings,
      [{ text: query.trim() }],
      "query",
      deps
    );
    const rawQueryVec = queryRes.vectors[0];
    if (!rawQueryVec || rawQueryVec.length === 0) return [];

    const queryVec = new Float32Array(rawQueryVec);
    const scored: SemanticSearchHit[] = [];

    for (const chunk of this.index.chunks) {
      let cached = this.vectorCache.get(chunk.id);
      if (!cached) {
        cached = decodeNormalizedVector(chunk.vecB64);
        this.vectorCache.set(chunk.id, cached);
      }
      if (cached.length !== queryVec.length) continue;
      const score = dotProduct(queryVec, cached);
      if (score >= MIN_SIMILARITY) {
        scored.push({
          path: chunk.path,
          title: chunk.title,
          heading: chunk.heading,
          tags: chunk.tags,
          text: chunk.text,
          score: Math.round(score * 1000) / 1000,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.max(1, limit));
  }

  private rebuildCache(): void {
    this.vectorCache.clear();
    for (const chunk of this.index.chunks) {
      try {
        this.vectorCache.set(chunk.id, decodeNormalizedVector(chunk.vecB64));
      } catch {
        // Skip corrupted entries lazily.
      }
    }
  }

  private async persist(): Promise<void> {
    try {
      const dirExists = await this.app.vault.adapter.exists(this.indexDir);
      if (!dirExists) {
        await this.app.vault.adapter.mkdir(this.indexDir);
      }
      await this.app.vault.adapter.write(
        this.indexPath,
        JSON.stringify(this.index)
      );
    } catch {
      // Ignore transient disk write failures silently? Surface on sync if needed.
      throw new Error(`无法保存语义索引文件：${this.indexPath}`);
    }
  }
}
