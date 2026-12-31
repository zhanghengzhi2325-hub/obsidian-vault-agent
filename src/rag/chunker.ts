export interface NoteChunk {
  id: string;
  path: string;
  title: string;
  heading: string;
  tags: string[];
  text: string;
  embedText: string;
}

const TARGET_CHUNK_CHARS = 700;
const MAX_CHUNK_CHARS = 1100;
const OVERLAP_CHARS = 100;

function stripFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return normalized;
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) return normalized;
  const after = normalized.slice(endIdx + 4);
  return after.startsWith("\n") ? after.slice(1) : after;
}

interface Section {
  heading: string;
  body: string;
}

function splitByHeadings(body: string): Section[] {
  const lines = body.split("\n");
  const sections: Section[] = [];
  let currentHeading = "";
  let buffer: string[] = [];

  const flush = () => {
    const text = buffer.join("\n").trim();
    if (text) {
      sections.push({ heading: currentHeading, body: text });
    }
    buffer = [];
  };

  for (const line of lines) {
    const headingMatch = line.match(/^#{1,3}\s+(.+?)\s*$/);
    if (headingMatch) {
      flush();
      currentHeading = headingMatch[1].trim();
      buffer.push(line);
    } else {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

function splitLongText(text: string): string[] {
  if (text.length <= MAX_CHUNK_CHARS) {
    return [text];
  }

  // Prefer paragraph splits first, then sentence/line splits.
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  const pushOversizedParagraph = (para: string) => {
    let start = 0;
    while (start < para.length) {
      let end = Math.min(para.length, start + TARGET_CHUNK_CHARS);
      if (end < para.length) {
        const window = para.slice(start, Math.min(para.length, start + MAX_CHUNK_CHARS));
        const breakMatch = Math.max(
          window.lastIndexOf("\n"),
          window.lastIndexOf("。"),
          window.lastIndexOf("！"),
          window.lastIndexOf("？"),
          window.lastIndexOf(". "),
          window.lastIndexOf("; ")
        );
        if (breakMatch >= Math.floor(TARGET_CHUNK_CHARS * 0.45)) {
          end = start + breakMatch + 1;
        }
      }
      const piece = para.slice(start, end).trim();
      if (piece) chunks.push(piece);
      if (end >= para.length) break;
      start = Math.max(start + 1, end - OVERLAP_CHARS);
    }
  };

  for (const para of paragraphs) {
    if (!current) {
      if (para.length > MAX_CHUNK_CHARS) {
        pushOversizedParagraph(para);
      } else {
        current = para;
      }
      continue;
    }

    if (current.length + 2 + para.length <= TARGET_CHUNK_CHARS) {
      current = `${current}\n\n${para}`;
    } else if (current.length + 2 + para.length <= MAX_CHUNK_CHARS) {
      chunks.push(`${current}\n\n${para}`);
      current = "";
    } else {
      chunks.push(current);
      if (para.length > MAX_CHUNK_CHARS) {
        current = "";
        pushOversizedParagraph(para);
      } else {
        const tail = current.length > OVERLAP_CHARS ? current.slice(-OVERLAP_CHARS).trim() : "";
        current = tail && tail.length + 2 + para.length <= MAX_CHUNK_CHARS
          ? `${tail}\n\n${para}`
          : para;
      }
    }
  }

  if (current.trim()) {
    chunks.push(current.trim());
  }
  return chunks;
}

function buildEmbedText(
  title: string,
  heading: string,
  tags: string[],
  text: string
): string {
  const metaParts: string[] = [`笔记标题：${title}`];
  if (heading && heading !== title) {
    metaParts.push(`章节：${heading}`);
  }
  if (tags.length > 0) {
    metaParts.push(`标签：${tags.slice(0, 8).join(" ")}`);
  }
  return `${metaParts.join(" | ")}\n${text}`;
}

/**
 * Splits a Markdown note along headings and paragraphs into ~700-char overlapping chunks
 * safely below embedding model token limits (including dense Chinese text).
 */
export function chunkMarkdownNote(
  path: string,
  title: string,
  tags: string[],
  rawContent: string
): NoteChunk[] {
  const cleanBody = stripFrontmatter(rawContent).trim();
  if (!cleanBody) return [];

  const sections = splitByHeadings(cleanBody);
  const chunks: NoteChunk[] = [];
  let idx = 0;

  for (const section of sections) {
    const pieces = splitLongText(section.body);
    for (const piece of pieces) {
      const text = piece.trim();
      if (!text) continue;
      chunks.push({
        id: `${path}#${idx}`,
        path,
        title,
        heading: section.heading,
        tags: tags.slice(0, 8),
        text,
        embedText: buildEmbedText(title, section.heading, tags, text),
      });
      idx += 1;
    }
  }

  return chunks;
}
