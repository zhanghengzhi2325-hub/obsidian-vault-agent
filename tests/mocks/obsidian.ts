import { vi } from "vitest";

export class TAbstractFile {
  path = "";
  name = "";
  parent: TFolder | null = null;
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
}

export class TFile extends TAbstractFile {
  basename = "";
  extension = "";
  stat = { ctime: 0, mtime: 0, size: 0 };

  constructor(path: string, size = 0, mtime = Date.now()) {
    super();
    this.path = path;
    const parts = path.split("/");
    this.name = parts[parts.length - 1] ?? path;
    const dot = this.name.lastIndexOf(".");
    this.basename = dot === -1 ? this.name : this.name.slice(0, dot);
    this.extension = dot === -1 ? "" : this.name.slice(dot + 1).toLowerCase();
    this.stat = { ctime: mtime, mtime, size };
  }
}

export interface RequestUrlParam {
  url: string;
  method?: string;
  contentType?: string;
  body?: string | ArrayBuffer;
  headers?: Record<string, string>;
  throw?: boolean;
}

export interface RequestUrlResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  json: unknown;
  text: string;
}

export const requestUrl = vi.fn<
  (param: RequestUrlParam) => Promise<RequestUrlResponse>
>(async () => ({
  status: 200,
  headers: {},
  arrayBuffer: new ArrayBuffer(0),
  json: {},
  text: "{}",
}));

export function getAllTags(cache: {
  tags?: Array<{ tag: string }>;
  frontmatter?: Record<string, unknown>;
} | null): string[] | null {
  if (!cache) return null;
  const out: string[] = [];
  if (Array.isArray(cache.tags)) {
    for (const t of cache.tags) {
      if (t?.tag) out.push(t.tag);
    }
  }
  const fmTags = cache.frontmatter?.tags;
  if (Array.isArray(fmTags)) {
    for (const t of fmTags) {
      if (typeof t === "string") {
        out.push(t.startsWith("#") ? t : `#${t}`);
      }
    }
  } else if (typeof fmTags === "string") {
    out.push(fmTags.startsWith("#") ? fmTags : `#${fmTags}`);
  }
  return out;
}

export const Platform = {
  isMobile: false,
  isDesktop: true,
};

export class Notice {
  constructor(public message: string, public timeout?: number) {}
}

export class Component {
  load(): void {}
  unload(): void {}
}

export class Modal {
  contentEl: unknown = {};
  constructor(public app: unknown) {}
  open(): void {}
  close(): void {}
}

export class ItemView {
  contentEl: unknown = {};
  constructor(public leaf: unknown) {}
}

export class Plugin {
  app: unknown;
  manifest = { id: "vault-agent" };
  loadData = vi.fn(async () => null);
  saveData = vi.fn(async () => undefined);
  registerView(): void {}
  addSettingTab(): void {}
  addRibbonIcon(): void {}
  addCommand(): void {}
  registerEvent(): void {}
}

export class PluginSettingTab {
  containerEl: unknown = {};
  constructor(public app: unknown, public plugin: unknown) {}
  display(): void {}
}

export class Setting {
  constructor(_container: unknown) {}
  setName(): this { return this; }
  setDesc(): this { return this; }
  addDropdown(): this { return this; }
  addText(): this { return this; }
  addTextArea(): this { return this; }
  addToggle(): this { return this; }
  addSlider(): this { return this; }
  addButton(): this { return this; }
  addExtraButton(): this { return this; }
}

export const MarkdownRenderer = {
  render: vi.fn(async () => undefined),
};

export const setIcon = vi.fn(() => undefined);
