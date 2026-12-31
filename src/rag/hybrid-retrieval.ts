import { TFile, type App } from "obsidian";
import { searchVaultNotes } from "../tools/search";
import type { PluginSettings, RetrievedSource } from "../types";
import type { EmbeddingDeps } from "./embeddings";
import type { SemanticSearchHit, VaultVectorStore } from "./vector-store";

export interface HybridRetrievalResult {
  contextBlock: string;
  sources: RetrievedSource[];
  usedSemantic: boolean;
}

const MAX_CONTEXT_CHARS = 6500;
const FUZZY_FALLBACK_READ_CHARS = 900;
const RRF_K = 60;

interface MergedCandidate {
  path: string;
  title: string;
  heading: string;
  tags: string[];
  text: string;
  rrfScore: number;
  inSemantic: boolean;
  inFuzzy: boolean;
}

export async function retrieveVaultKnowledge(
  app: App,
  vectorStore: VaultVectorStore | undefined,
  settings: PluginSettings,
  query: string,
  options: {
    limit?: number;
    signal?: AbortSignal;
    embeddingDeps?: EmbeddingDeps;
  } = {}
): Promise<HybridRetrievalResult> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { contextBlock: "", sources: [], usedSemantic: false };
  }

  const limit = Math.max(1, options.limit ?? 6);

  const semanticPromise: Promise<SemanticSearchHit[]> =
    vectorStore && vectorStore.getStats().totalChunks > 0
      ? vectorStore
          .searchSemantic(settings, trimmed, 8, {
            ...(options.embeddingDeps ?? {}),
            signal: options.signal,
          })
          .catch(() => [])
      : Promise.resolve([]);

  const fuzzyPromise = searchVaultNotes(app, {
    query: trimmed,
    fuzzy: true,
    limit: 8,
  });

  const [semanticHits, fuzzyRes] = await Promise.all([
    semanticPromise,
    fuzzyPromise,
  ]);

  const byPath = new Map<string, MergedCandidate>();

  semanticHits.forEach((hit, rank) => {
    const scoreDelta = 1 / (RRF_K + rank);
    const existing = byPath.get(hit.path);
    if (!existing) {
      byPath.set(hit.path, {
        path: hit.path,
        title: hit.title,
        heading: hit.heading,
        tags: hit.tags,
        text: hit.text,
        rrfScore: scoreDelta,
        inSemantic: true,
        inFuzzy: false,
      });
    } else {
      existing.rrfScore += scoreDelta * 0.5;
      if (hit.text.length > existing.text.length) {
        existing.text = hit.text;
        existing.heading = hit.heading;
      }
      existing.inSemantic = true;
    }
  });

  fuzzyRes.results.forEach((hit, rank) => {
    const scoreDelta = 1 / (RRF_K + rank);
    const existing = byPath.get(hit.path);
    if (!existing) {
      byPath.set(hit.path, {
        path: hit.path,
        title: hit.title,
        heading: "",
        tags: hit.tags,
        text: hit.snippet,
        rrfScore: scoreDelta,
        inSemantic: false,
        inFuzzy: true,
      });
    } else {
      existing.rrfScore += scoreDelta;
      existing.inFuzzy = true;
    }
  });

  const ranked = [...byPath.values()]
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, limit);

  if (ranked.length === 0) {
    return {
      contextBlock: "",
      sources: [],
      usedSemantic: semanticHits.length > 0,
    };
  }

  // Enrich fuzzy-only hits with up to ~900 chars so the model has solid context to synthesize.
  const blocks: string[] = [];
  const sources: RetrievedSource[] = [];
  let totalChars = 0;

  for (let i = 0; i < ranked.length; i++) {
    const item = ranked[i];
    if (totalChars >= MAX_CONTEXT_CHARS) break;

    let excerpt = item.text;
    if (!item.inSemantic && excerpt.length < 400) {
      const abs = app.vault.getAbstractFileByPath(item.path);
      if (abs instanceof TFile) {
        try {
          const full = await app.vault.cachedRead(abs);
          excerpt = full.trim().slice(0, FUZZY_FALLBACK_READ_CHARS);
          if (full.length > FUZZY_FALLBACK_READ_CHARS) {
            excerpt += "…";
          }
        } catch {
          // Keep snippet fallback.
        }
      }
    }

    const remainingBudget = MAX_CONTEXT_CHARS - totalChars;
    if (excerpt.length > remainingBudget) {
      excerpt = excerpt.slice(0, Math.max(200, remainingBudget)) + "…";
    }

    const wikiPath = item.path.replace(/\.md$/i, "");
    const matchType: RetrievedSource["matchType"] =
      item.inSemantic && item.inFuzzy
        ? "hybrid"
        : item.inSemantic
        ? "semantic"
        : "fuzzy";

    sources.push({
      path: item.path,
      title: item.title,
      matchType,
    });

    const meta: string[] = [`[${i + 1}] [[${wikiPath}|${item.title}]]`];
    if (item.heading) meta.push(`章节：${item.heading}`);
    if (item.tags.length > 0) meta.push(`标签：${item.tags.join(" ")}`);
    const block = `${meta.join(" · ")}\n${excerpt}`;
    blocks.push(block);
    totalChars += block.length;
  }

  return {
    contextBlock: blocks.join("\n\n---\n\n"),
    sources,
    usedSemantic: semanticHits.length > 0,
  };
}
