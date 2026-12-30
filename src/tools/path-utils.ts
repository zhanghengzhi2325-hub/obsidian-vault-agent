/**
 * Pure JavaScript vault path helpers with zero Node dependencies.
 * Rejects traversal (`..`), null bytes, and absolute OS paths.
 */
export function normalizeVaultPath(rawPath: string): string {
  if (typeof rawPath !== "string") {
    throw new Error("路径必须是字符串。");
  }
  if (rawPath.includes("\0")) {
    throw new Error("路径包含非法空字符。");
  }
  let cleaned = rawPath.trim().replace(/\\/g, "/");
  // Reject Windows drive-letter paths (e.g. C:/...) or file:// URLs.
  if (/^[a-zA-Z]:\//.test(cleaned) || /^[a-zA-Z]+:\/\//.test(cleaned)) {
    throw new Error(`不允许使用库外绝对路径：${rawPath}`);
  }
  cleaned = cleaned.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned) return "";

  const segments = cleaned.split("/");
  const resolved: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      throw new Error(`路径不允许包含上级目录跳转（..）：${rawPath}`);
    }
    resolved.push(seg);
  }
  return resolved.join("/");
}

export function ensureMarkdownExtension(vaultPath: string): string {
  const norm = normalizeVaultPath(vaultPath);
  if (!norm) {
    throw new Error("笔记路径不能为空。");
  }
  const lower = norm.toLowerCase();
  if (lower.endsWith(".md")) return norm;
  return `${norm}.md`;
}

export function getParentFolder(vaultPath: string): string {
  const norm = normalizeVaultPath(vaultPath);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? "" : norm.slice(0, idx);
}

export function getFileName(vaultPath: string): string {
  const norm = normalizeVaultPath(vaultPath);
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? norm : norm.slice(idx + 1);
}

export function getExtension(vaultPath: string): string {
  const name = getFileName(vaultPath);
  const idx = name.lastIndexOf(".");
  return idx === -1 ? "" : name.slice(idx + 1).toLowerCase();
}

export function sanitizeFileName(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}
