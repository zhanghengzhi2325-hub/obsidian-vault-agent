import { getAllTags, type App, type CachedMetadata, type TFile } from "obsidian";
import { normalizeVaultPath } from "./path-utils";

export interface SearchNotesParams {
  query?: string;
  keywords?: string[];
  fuzzy?: boolean;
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
  matchedTerms: string[];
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

export interface NoteTitleEntry {
  path: string;
  title: string;
  tags: string[];
  headings: string[];
  modified: string;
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

/**
 * Normalize case and full-width ASCII / ideographic spaces for CJK-friendly matching.
 */
export function normalizeSearchText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x3000) {
      out += " ";
    } else if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else {
      out += text[i];
    }
  }
  return out.toLowerCase();
}

/**
 * Remove spaces, hyphens, underscores, and common punctuation so e.g. "Obsidian插件"
 * matches "Obsidian 插件" and "AI-Agent" matches "AI Agent".
 */
export function compactSearchText(text: string): string {
  return normalizeSearchText(text).replace(/[\s\-_·•.,，。;；:：!！?？'"“”‘’()（）\[\]【】/\\|]+/g, "");
}

/**
 * Split continuous mixed CJK/Latin tokens into sub-segments (keeping the original).
 */
export function splitMixedSegments(term: string): string[] {
  const normalized = normalizeSearchText(term).trim();
  if (!normalized) return [];
  const out: string[] = [normalized];
  const segments = normalized.match(/[\u4e00-\u9fff]+|[a-z0-9]+/gi) ?? [];
  if (segments.length > 1) {
    for (const seg of segments) {
      const cleaned = seg.trim();
      if (cleaned.length >= 2 && !out.includes(cleaned)) {
        out.push(cleaned);
      }
    }
  }
  return out;
}

/**
 * Generate overlapping 2-char CJK bigrams for Chinese phrases >= 3 chars so
 * continuous queries like "买房贷款利率" match notes containing "买房", "房贷", "利率" separately.
 */
export function extractCjkBigrams(term: string): string[] {
  const normalized = normalizeSearchText(term);
  const runs = normalized.match(/[\u4e00-\u9fff]{3,}/g) ?? [];
  const out: string[] = [];
  for (const run of runs) {
    for (let i = 0; i <= run.length - 2; i++) {
      const bg = run.slice(i, i + 2);
      if (!out.includes(bg)) {
        out.push(bg);
      }
    }
  }
  return out;
}

/**
 * Subsequence fuzzy match score for titles, paths, aliases, and headings.
 * Returns higher score for tighter spans, 0 if characters do not appear in order.
 */
export function fuzzySubsequenceScore(query: string, target: string): number {
  const q = compactSearchText(query);
  const t = compactSearchText(target);
  if (q.length < 2 || q.length > t.length) return 0;

  let qIdx = 0;
  let firstMatch = -1;
  let lastMatch = -1;

  for (let tIdx = 0; tIdx < t.length && qIdx < q.length; tIdx++) {
    if (t[tIdx] === q[qIdx]) {
      if (firstMatch === -1) firstMatch = tIdx;
      lastMatch = tIdx;
      qIdx += 1;
    }
  }

  if (qIdx < q.length) return 0;

  const span = lastMatch - firstMatch + 1;
  const density = q.length / span;
  // Require reasonably tight span so very long titles don't produce noisy matches.
  if (span > q.length * 4 && q.length <= 4) return 0;
  return Math.max(2, Math.round(density * 10));
}

function buildSearchTerms(params: SearchNotesParams, fuzzy: boolean): {
  primaryTerms: string[];
  cjkBigrams: string[];
  rawPhrases: string[];
} {
  const rawTokens: string[] = [];
  if (typeof params.query === "string" && params.query.trim()) {
    rawTokens.push(
      ...params.query
        .split(/[\s,，、;；]+/)
        .map((t) => t.trim())
        .filter(Boolean)
    );
  }
  if (Array.isArray(params.keywords)) {
    for (const kw of params.keywords) {
      if (typeof kw === "string" && kw.trim()) {
        rawTokens.push(kw.trim());
      }
    }
  }

  const rawPhrases: string[] = [];
  const primarySet = new Set<string>();
  const bigramSet = new Set<string>();

  for (const token of rawTokens) {
    const norm = normalizeSearchText(token).trim();
    if (!norm) continue;
    if (!rawPhrases.includes(norm)) {
      rawPhrases.push(norm);
    }
    for (const seg of splitMixedSegments(norm)) {
      primarySet.add(seg);
    }
    if (fuzzy && bigramSet.size < 24) {
      for (const bg of extractCjkBigrams(norm)) {
        if (bigramSet.size >= 24) break;
        bigramSet.add(bg);
      }
    }
  }

  return {
    primaryTerms: [...primarySet],
    cjkBigrams: [...bigramSet],
    rawPhrases,
  };
}

function buildSnippets(content: string, matchTerms: string[]): string {
  const compact = content.replace(/\r\n/g, "\n");
  if (matchTerms.length === 0) {
    return compact.trim().slice(0, 180).replace(/\s+/g, " ");
  }
  const lower = normalizeSearchText(compact);
  const windows: Array<{ start: number; end: number; text: string }> = [];

  for (const term of matchTerms) {
    if (windows.length >= 2) break;
    const idx = lower.indexOf(term);
    if (idx === -1) continue;
    const start = Math.max(0, idx - 45);
    const end = Math.min(compact.length, idx + Math.max(85, term.length + 50));
    const overlaps = windows.some((w) => start < w.end && end > w.start);
    if (overlaps) continue;
    const prefix = start > 0 ? "…" : "";
    const suffix = end < compact.length ? "…" : "";
    windows.push({
      start,
      end,
      text: `${prefix}${compact.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`,
    });
  }

  if (windows.length === 0) {
    return compact.trim().slice(0, 160).replace(/\s+/g, " ");
  }
  return windows.map((w) => w.text).join(" / ");
}

function countOccurrences(haystack: string, needle: string, maxCount = 10): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (count < maxCount) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

export async function searchVaultNotes(
  app: App,
  params: SearchNotesParams
): Promise<{ totalMatched: number; results: SearchNoteHit[] }> {
  const fuzzy = params.fuzzy !== false;
  const folderFilter = params.folder ? normalizeVaultPath(params.folder).toLowerCase() : "";
  const tagFilter = params.tag ? normalizeTag(params.tag) : "";
  const fmKey = params.frontmatterKey?.trim() ?? "";
  const fmValue = params.frontmatterValue?.trim().toLowerCase() ?? "";
  const { primaryTerms, cjkBigrams, rawPhrases } = buildSearchTerms(params, fuzzy);
  const maxLimit = Math.min(30, Math.max(1, params.limit ?? 15));
  const cutoffMs =
    params.modifiedWithinDays && params.modifiedWithinDays > 0
      ? Date.now() - params.modifiedWithinDays * 24 * 60 * 60 * 1000
      : 0;

  const files = app.vault.getMarkdownFiles();
  const candidates: Array<{
    file: TFile;
    tags: string[];
    baseNorm: string;
    baseCompact: string;
    pathNorm: string;
    aliasesNorm: string;
    headingsNorm: string;
    metaScore: number;
    metaMatchedTerms: Set<string>;
  }> = [];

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

    const baseNorm = normalizeSearchText(file.basename);
    const baseCompact = compactSearchText(file.basename);
    const pathNorm = normalizeSearchText(file.path);
    const headingsNorm = normalizeSearchText(
      (cache?.headings ?? []).map((h) => h.heading).join(" ")
    );
    const aliasesRaw = cache?.frontmatter?.aliases;
    const aliasesNorm = normalizeSearchText(
      Array.isArray(aliasesRaw)
        ? aliasesRaw.join(" ")
        : typeof aliasesRaw === "string"
        ? aliasesRaw
        : ""
    );

    let metaScore = 0;
    const metaMatchedTerms = new Set<string>();

    for (const term of primaryTerms) {
      const compactTerm = compactSearchText(term);
      let directMetaHit = false;

      if (baseNorm === term || (compactTerm && baseCompact === compactTerm)) {
        metaScore += 40;
        directMetaHit = true;
      } else if (baseNorm.includes(term) || (compactTerm && baseCompact.includes(compactTerm))) {
        metaScore += 18;
        directMetaHit = true;
      } else if (pathNorm.includes(term)) {
        metaScore += 8;
        directMetaHit = true;
      }

      if (aliasesNorm.includes(term)) {
        metaScore += 12;
        directMetaHit = true;
      }
      if (headingsNorm.includes(term)) {
        metaScore += 8;
        directMetaHit = true;
      }
      if (tags.some((t) => normalizeSearchText(t).includes(term))) {
        metaScore += 8;
        directMetaHit = true;
      }

      if (directMetaHit) {
        metaMatchedTerms.add(term);
      }
    }

    if (fuzzy) {
      for (const phrase of rawPhrases) {
        if (metaMatchedTerms.has(phrase)) continue;
        const subTitle = fuzzySubsequenceScore(phrase, baseNorm);
        const subAlias = aliasesNorm ? fuzzySubsequenceScore(phrase, aliasesNorm) : 0;
        if (subTitle > 0 || subAlias > 0) {
          metaScore += 10 + Math.max(subTitle, subAlias);
          metaMatchedTerms.add(phrase);
        }
      }
    }

    candidates.push({
      file,
      tags,
      baseNorm,
      baseCompact,
      pathNorm,
      aliasesNorm,
      headingsNorm,
      metaScore,
      metaMatchedTerms,
    });
  }

  const hits: SearchNoteHit[] = [];

  for (let i = 0; i < candidates.length; i++) {
    // Yield periodically to keep mobile WebView responsive in large vaults.
    if (i > 0 && i % 40 === 0) {
      await yieldToEventLoop();
    }
    const cand = candidates[i];
    const { file, tags, metaScore, metaMatchedTerms } = cand;

    if (primaryTerms.length === 0) {
      const content = await app.vault.cachedRead(file);
      hits.push({
        path: file.path,
        title: file.basename,
        score: file.stat.mtime / 1e10,
        mtime: new Date(file.stat.mtime).toISOString().slice(0, 10),
        tags: tags.slice(0, 8),
        matchedTerms: [],
        snippet: buildSnippets(content, []),
      });
      continue;
    }

    const content = await app.vault.cachedRead(file);
    const normContent = normalizeSearchText(content);
    const compactContent = compactSearchText(content);

    let contentScore = 0;
    const matchedPrimary = new Set<string>(metaMatchedTerms);
    const snippetOrder: string[] = [];

    for (const term of primaryTerms) {
      const compactTerm = compactSearchText(term);
      let occ = countOccurrences(normContent, term, 10);
      if (occ === 0 && compactTerm.length >= 2 && compactTerm !== term) {
        occ = countOccurrences(compactContent, compactTerm, 6);
      }
      if (occ > 0) {
        matchedPrimary.add(term);
        contentScore += 6 + Math.min(occ, 6) * 2;
        if (!snippetOrder.includes(term)) {
          snippetOrder.push(term);
        }
      }
    }

    const matchedBigrams: string[] = [];
    if (fuzzy && cjkBigrams.length > 0) {
      for (const bg of cjkBigrams) {
        if (normContent.includes(bg) || cand.baseNorm.includes(bg) || cand.headingsNorm.includes(bg)) {
          matchedBigrams.push(bg);
        }
      }
    }

    const minBigramHits = Math.min(2, cjkBigrams.length);
    const qualifiedByBigrams =
      cjkBigrams.length > 0 &&
      (matchedBigrams.length >= minBigramHits ||
        (matchedPrimary.size > 0 && matchedBigrams.length >= 1));

    if (matchedPrimary.size === 0 && !qualifiedByBigrams) {
      continue;
    }

    let bigramScore = 0;
    if (qualifiedByBigrams && cjkBigrams.length > 0) {
      bigramScore = (matchedBigrams.length / cjkBigrams.length) * 16;
      for (const bg of matchedBigrams) {
        if (!snippetOrder.includes(bg)) {
          snippetOrder.push(bg);
        }
      }
    }

    const coverageBonus =
      matchedPrimary.size > 1
        ? Math.min(20, matchedPrimary.size * 5)
        : matchedPrimary.size === 1 && primaryTerms.length === 1
        ? 10
        : 0;

    const matchedTerms = [
      ...matchedPrimary,
      ...matchedBigrams.filter((b) => !matchedPrimary.has(b)),
    ].slice(0, 8);

    hits.push({
      path: file.path,
      title: file.basename,
      score: Math.round((metaScore + contentScore + bigramScore + coverageBonus) * 10) / 10,
      mtime: new Date(file.stat.mtime).toISOString().slice(0, 10),
      tags: tags.slice(0, 8),
      matchedTerms,
      snippet: buildSnippets(content, snippetOrder),
    });
  }

  hits.sort((a, b) => b.score - a.score);
  return {
    totalMatched: hits.length,
    results: hits.slice(0, maxLimit),
  };
}

/**
 * Metadata-only vault title scanner (reads zero file contents) so the agent can
 * discover relevant notes across the whole vault when keyword hits are sparse.
 */
export function listVaultNoteTitles(
  app: App,
  params: { folder?: string; filter?: string; limit?: number } = {}
): { total: number; notes: NoteTitleEntry[] } {
  const folderFilter = params.folder ? normalizeVaultPath(params.folder).toLowerCase() : "";
  const filterNorm = params.filter ? normalizeSearchText(params.filter).trim() : "";
  const limit = Math.min(300, Math.max(1, params.limit ?? 100));

  const scored: Array<{ entry: NoteTitleEntry; score: number; mtime: number }> = [];

  for (const file of app.vault.getMarkdownFiles()) {
    if (folderFilter) {
      const lowerPath = file.path.toLowerCase();
      if (!lowerPath.startsWith(`${folderFilter}/`) && lowerPath !== folderFilter) {
        continue;
      }
    }
    const cache = app.metadataCache.getFileCache(file);
    const tags = extractTags(cache).slice(0, 8);
    const headings = (cache?.headings ?? []).slice(0, 6).map((h) => h.heading);

    let score = 0;
    if (filterNorm) {
      const baseNorm = normalizeSearchText(file.basename);
      const pathNorm = normalizeSearchText(file.path);
      const combined = `${baseNorm} ${pathNorm} ${tags.join(" ")} ${normalizeSearchText(
        headings.join(" ")
      )}`;
      const compactFilter = compactSearchText(filterNorm);

      if (baseNorm.includes(filterNorm) || (compactFilter && compactSearchText(file.basename).includes(compactFilter))) {
        score = 30;
      } else if (combined.includes(filterNorm)) {
        score = 18;
      } else {
        score = fuzzySubsequenceScore(filterNorm, baseNorm);
        if (score === 0) {
          const bgs = extractCjkBigrams(filterNorm);
          if (bgs.length > 0) {
            const bgHits = bgs.filter((bg) => combined.includes(bg)).length;
            if (bgHits >= Math.min(2, bgs.length)) {
              score = 6 + bgHits * 3;
            }
          }
        }
      }
      if (score === 0) continue;
    }

    scored.push({
      entry: {
        path: file.path,
        title: file.basename,
        tags,
        headings,
        modified: new Date(file.stat.mtime).toISOString().slice(0, 10),
      },
      score,
      mtime: file.stat.mtime,
    });
  }

  scored.sort((a, b) => (filterNorm ? b.score - a.score || b.mtime - a.mtime : b.mtime - a.mtime));

  return {
    total: scored.length,
    notes: scored.slice(0, limit).map((s) => s.entry),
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
