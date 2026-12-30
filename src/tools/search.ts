import { getAllTags, type App, type CachedMetadata, type TFile } from "obsidian";
import { normalizeVaultPath } from "./path-utils";

export interface SearchNotesParams {
  query?: string;
  folder?: string;
  tag?: string;
  frontmatterKey?: string;
  frontmatterValue?: string;
  modifiedWithinDays?: number;
  limit?: number;
}

export interface SearchNoteHit {
  path: string;
  title: string;
  score: number;
  mtime: string;
  tags: string[];
  snippet: string;
}

export interface VaultOverviewResult {
  totalMarkdownNotes: number;
  totalAudioFiles: number;
  topFolders: Array<{ folder: string; count: number }>;
  topTags: Array<{ tag: string; count: number }>;
  recentNotes: Array<{ path: string; modified: string }>;
  activeNote: string | null;
}

export interface NoteLinksResult {
  path: string;
  outgoing: string[];
  backlinks: string[];
}

function normalizeTag(tag: string): string {
  const trimmed = tag.trim().toLowerCase();
  return trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
}

function extractTags(cache: CachedMetadata | null): string[] {
  if (!cache) return [];
  const tags = getAllTags(cache) ?? [];
  return [...new Set(tags.map((t) => normalizeTag(t)))];
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function buildSnippet(content: string, terms: string[]): string {
  const compact = content.replace(/\r\n/g, "\n");
  if (terms.length === 0) {
    return compact.trim().slice(0, 180).replace(/\s+/g, " ");
  }
  const lower = compact.toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }
  if (firstIdx === -1) {
    return compact.trim().slice(0, 160).replace(/\s+/g, " ");
  }
  const start = Math.max(0, firstIdx - 60);
  const end = Math.min(compact.length, firstIdx + 120);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < compact.length ? "…" : "";
  return `${prefix}${compact.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

export async function searchVaultNotes(
  app: App,
  params: SearchNotesParams
): Promise<{ totalMatched: number; results: SearchNoteHit[] }> {
  const folderFilter = params.folder ? normalizeVaultPath(params.folder).toLowerCase() : "";
  const tagFilter = params.tag ? normalizeTag(params.tag) : "";
  const fmKey = params.frontmatterKey?.trim() ?? "";
  const fmValue = params.frontmatterValue?.trim().toLowerCase() ?? "";
  const queryTerms = (params.query ?? "")
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const maxLimit = Math.min(30, Math.max(1, params.limit ?? 15));
  const cutoffMs =
    params.modifiedWithinDays && params.modifiedWithinDays > 0
      ? Date.now() - params.modifiedWithinDays * 24 * 60 * 60 * 1000
      : 0;

  const files = app.vault.getMarkdownFiles();
  const candidates: Array<{ file: TFile; cache: CachedMetadata | null; tags: string[]; metaScore: number }> = [];

  for (const file of files) {
    if (folderFilter) {
      const lowerPath = file.path.toLowerCase();
      if (!lowerPath.startsWith(`${folderFilter}/`) && lowerPath !== folderFilter) {
        continue;
      }
    }
    if (cutoffMs && file.stat.mtime < cutoffMs) {
      continue;
    }
    const cache = app.metadataCache.getFileCache(file);
    const tags = extractTags(cache);

    if (tagFilter) {
      const matchedTag = tags.some(
        (t) => t === tagFilter || t.startsWith(`${tagFilter}/`)
      );
      if (!matchedTag) continue;
    }

    if (fmKey) {
      const fm = cache?.frontmatter as Record<string, unknown> | undefined;
      if (!fm || !(fmKey in fm)) continue;
      if (fmValue) {
        const raw = fm[fmKey];
        const serialized = Array.isArray(raw)
          ? raw.join(" ").toLowerCase()
          : String(raw ?? "").toLowerCase();
        if (!serialized.includes(fmValue)) continue;
      }
    }

    // Cheap metadata-only score before touching file contents.
    let metaScore = 0;
    const baseLower = file.basename.toLowerCase();
    const pathLower = file.path.toLowerCase();
    const headingsText = (cache?.headings ?? [])
      .map((h) => h.heading.toLowerCase())
      .join(" ");
    const aliasesRaw = cache?.frontmatter?.aliases;
    const aliasesText = Array.isArray(aliasesRaw)
      ? aliasesRaw.join(" ").toLowerCase()
      : typeof aliasesRaw === "string"
      ? aliasesRaw.toLowerCase()
      : "";

    for (const term of queryTerms) {
      if (baseLower === term) metaScore += 30;
      else if (baseLower.includes(term)) metaScore += 14;
      else if (pathLower.includes(term)) metaScore += 6;
      if (aliasesText.includes(term)) metaScore += 10;
      if (headingsText.includes(term)) metaScore += 8;
      if (tags.some((t) => t.includes(term))) metaScore += 7;
    }

    candidates.push({ file, cache, tags, metaScore });
  }

  const hits: SearchNoteHit[] = [];

  for (let i = 0; i < candidates.length; i++) {
    // Yield periodically to keep mobile WebView responsive in large vaults.
    if (i > 0 && i % 40 === 0) {
      await yieldToEventLoop();
    }
    const { file, tags, metaScore } = candidates[i];
    if (queryTerms.length === 0) {
      const content = await app.vault.cachedRead(file);
      hits.push({
        path: file.path,
        title: file.basename,
        score: file.stat.mtime / 1e10,
        mtime: new Date(file.stat.mtime).toISOString().slice(0, 10),
        tags: tags.slice(0, 8),
        snippet: buildSnippet(content, []),
      });
      continue;
    }

    const content = await app.vault.cachedRead(file);
    const lowerContent = content.toLowerCase();
    let contentScore = 0;
    let matchedTerms = 0;

    for (const term of queryTerms) {
      const inMeta =
        file.path.toLowerCase().includes(term) ||
        tags.some((t) => t.includes(term));
      let occurrences = 0;
      let pos = 0;
      while (occurrences < 10) {
        const idx = lowerContent.indexOf(term, pos);
        if (idx === -1) break;
        occurrences += 1;
        pos = idx + term.length;
      }
      if (occurrences > 0 || inMeta) {
        matchedTerms += 1;
        contentScore += Math.min(occurrences, 6) * 2;
      }
    }

    if (matchedTerms === 0) continue;

    // Strong boost when all query terms match somewhere in the note.
    const coverageBoost = matchedTerms === queryTerms.length ? 20 : 0;
    hits.push({
      path: file.path,
      title: file.basename,
      score: metaScore + contentScore + coverageBoost,
      mtime: new Date(file.stat.mtime).toISOString().slice(0, 10),
      tags: tags.slice(0, 8),
      snippet: buildSnippet(content, queryTerms),
    });
  }

  hits.sort((a, b) => b.score - a.score);
  return {
    totalMatched: hits.length,
    results: hits.slice(0, maxLimit),
  };
}

export function getNoteLinks(app: App, filePath: string): NoteLinksResult {
  const norm = normalizeVaultPath(filePath);
  const resolved = app.metadataCache.resolvedLinks ?? {};
  const outgoingMap = resolved[norm] ?? {};
  const outgoing = Object.keys(outgoingMap).sort();

  const backlinks: string[] = [];
  for (const [sourcePath, targets] of Object.entries(resolved)) {
    if (sourcePath !== norm && targets && norm in targets) {
      backlinks.push(sourcePath);
    }
  }
  backlinks.sort();

  return {
    path: norm,
    outgoing,
    backlinks,
  };
}

export function getVaultOverview(
  app: App,
  isAudioFile: (ext: string) => boolean
): VaultOverviewResult {
  const mdFiles = app.vault.getMarkdownFiles();
  const allFiles = app.vault.getFiles();

  const folderCounts = new Map<string, number>();
  const tagCounts = new Map<string, number>();
  let audioCount = 0;

  for (const file of allFiles) {
    if (isAudioFile(file.extension)) {
      audioCount += 1;
    }
  }

  for (const file of mdFiles) {
    const slashIdx = file.path.indexOf("/");
    const topFolder = slashIdx === -1 ? "/" : file.path.slice(0, slashIdx);
    folderCounts.set(topFolder, (folderCounts.get(topFolder) ?? 0) + 1);

    const cache = app.metadataCache.getFileCache(file);
    for (const tag of extractTags(cache)) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  const topFolders = [...folderCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([folder, count]) => ({ folder, count }));

  const topTags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([tag, count]) => ({ tag, count }));

  const recentNotes = [...mdFiles]
    .sort((a, b) => b.stat.mtime - a.stat.mtime)
    .slice(0, 10)
    .map((f) => ({
      path: f.path,
      modified: new Date(f.stat.mtime).toISOString().slice(0, 10),
    }));

  const activeFile = app.workspace.getActiveFile();
  return {
    totalMarkdownNotes: mdFiles.length,
    totalAudioFiles: audioCount,
    topFolders,
    topTags,
    recentNotes,
    activeNote: activeFile?.path ?? null,
  };
}
