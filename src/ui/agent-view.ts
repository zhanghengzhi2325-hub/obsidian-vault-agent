import {
  Component,
  ItemView,
  MarkdownRenderer,
  Notice,
  Platform,
  setIcon,
  type WorkspaceLeaf,
} from "obsidian";
import { makeId, runAgentLoop } from "../agent/agent-loop";
import { createEmptySession, deleteSession, upsertSession } from "../agent/session-store";
import { buildSystemPrompt } from "../agent/system-prompt";
import { createChatProvider, getActiveModelLabel } from "../providers";
import { retrieveVaultKnowledge } from "../rag/hybrid-retrieval";
import type { VaultVectorStore } from "../rag/vector-store";
import { ensureFolderExists } from "../tools/vault-tools";
import { getParentFolder, normalizeVaultPath, sanitizeFileName } from "../tools/path-utils";
import type {
  AnswerStyle,
  ChatMessage,
  ChatSession,
  PendingToolAction,
  PluginSettings,
  RetrievedSource,
  ToolCallRecord,
} from "../types";
import { AudioTranscribeModal } from "./audio-modal";
import { ConfirmActionModal, promptActionApproval } from "./confirm-modal";
import { SessionHistoryModal } from "./history-modal";

export const VIEW_TYPE_VAULT_AGENT = "vault-agent-view";

export interface VaultAgentViewHost {
  settings: PluginSettings;
  sessions: ChatSession[];
  activeSessionId: string;
  vectorStore?: VaultVectorStore;
  persistSessions(sessions: ChatSession[], activeSessionId: string): Promise<void>;
  openSettingsTab(): void;
}

const TOOL_LABELS: Record<string, string> = {
  get_vault_overview: "知识库概览",
  list_files: "列出文件",
  list_note_titles: "浏览笔记标题",
  search_notes: "全库模糊搜索",
  semantic_search: "语义向量检索",
  read_note: "读取笔记",
  get_active_note: "当前笔记",
  get_note_links: "双链关系",
  list_audio_files: "列出录音",
  transcribe_audio_file: "转写录音",
  create_note: "新建笔记",
  append_to_note: "追加内容",
  edit_note: "修改笔记",
  update_frontmatter: "更新属性",
  move_or_rename_note: "移动/重命名",
  delete_note: "移入回收站",
};

export class VaultAgentView extends ItemView {
  private host: VaultAgentViewHost;
  private currentSession: ChatSession;
  private messagesEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private sendBtnEl!: HTMLButtonElement;
  private modelBtnEl!: HTMLButtonElement;
  private kbQaPillEl!: HTMLButtonElement;
  private stylePillEl!: HTMLButtonElement;
  private indexPillEl!: HTMLButtonElement;
  private activeNotePillEl!: HTMLElement;
  private includeActiveNote: boolean;
  private kbQaMode: boolean;
  private answerStyle: AnswerStyle;
  private indexSyncAbort: AbortController | null = null;
  private isGenerating = false;
  private abortController: AbortController | null = null;
  private pendingApprovalResolver: ((approved: boolean) => void) | null = null;
  private pendingApprovalEl: HTMLElement | null = null;
  private markdownComponent = new Component();
  private lastCompositionEndAt: number | null = null;

  constructor(leaf: WorkspaceLeaf, host: VaultAgentViewHost) {
    super(leaf);
    this.host = host;
    this.includeActiveNote = host.settings.agent.includeActiveNoteByDefault;
    this.kbQaMode = host.settings.rag.kbQaModeByDefault;
    this.answerStyle = host.settings.rag.answerStyle;
    const found = host.sessions.find((s) => s.id === host.activeSessionId);
    this.currentSession = found ? { ...found, messages: [...found.messages] } : createEmptySession();
  }

  getViewType(): string {
    return VIEW_TYPE_VAULT_AGENT;
  }

  getDisplayText(): string {
    return "Vault Agent";
  }

  getIcon(): string {
    return "sparkles";
  }

  async onOpen(): Promise<void> {
    this.markdownComponent.load();
    this.renderShell();
    this.renderMessages();
    this.updateRagPills();
    this.updateActiveNotePill();

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.updateActiveNotePill();
      })
    );
  }

  async onClose(): Promise<void> {
    this.stopGeneration();
    this.indexSyncAbort?.abort();
    this.indexSyncAbort = null;
    this.markdownComponent.unload();
  }

  refreshHeader(): void {
    if (this.modelBtnEl) {
      this.modelBtnEl.setText(getActiveModelLabel(this.host.settings));
    }
    this.updateRagPills();
    this.updateActiveNotePill();
  }

  async submitExternalPrompt(promptText: string, sendImmediately = true): Promise<void> {
    if (!this.inputEl) return;
    this.inputEl.value = promptText;
    this.syncTextareaFallbackHeight();
    if (sendImmediately) {
      await this.handleSend();
    } else {
      this.inputEl.focus();
    }
  }

  openAudioModal(tab: "record" | "vault" = "record"): void {
    new AudioTranscribeModal(this.app, this.host.settings, {
      initialTab: tab,
      onSendToChat: (prompt) => {
        void this.submitExternalPrompt(prompt, true);
      },
    }).open();
  }

  private renderShell(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("vault-agent-root");

    // Top Header
    const header = root.createDiv({ cls: "vault-agent-header" });
    this.modelBtnEl = header.createEl("button", {
      text: getActiveModelLabel(this.host.settings),
      cls: "vault-agent-model-pill",
      attr: { "aria-label": "打开模型与 API 设置" },
    });
    this.modelBtnEl.type = "button";
    this.modelBtnEl.addEventListener("click", () => this.host.openSettingsTab());

    const headerActions = header.createDiv({ cls: "vault-agent-header-actions" });
    const recordBtn = this.makeIconButton(headerActions, "mic", "录音与转写");
    recordBtn.addEventListener("click", () => this.openAudioModal("record"));

    const historyBtn = this.makeIconButton(headerActions, "history", "历史对话");
    historyBtn.addEventListener("click", () => this.openHistoryModal());

    const newBtn = this.makeIconButton(headerActions, "plus", "新建对话");
    newBtn.addEventListener("click", () => this.startNewSession());

    // Quick Action Chips
    const chipsBar = root.createDiv({ cls: "vault-agent-chips-bar" });
    const quickChips: Array<{ label: string; action: () => void }> = [
      {
        label: "全库问答",
        action: () => {
          void this.submitExternalPrompt("基于我的知识库分析并精简回答：", false);
        },
      },
      {
        label: "总结当前笔记",
        action: () => {
          const active = this.app.workspace.getActiveFile();
          if (!active) {
            new Notice("请先打开一篇笔记");
            return;
          }
          void this.submitExternalPrompt(
            `请读取并总结当前笔记 \`${active.path}\`，按核心观点、关键细节和待办事项整理。`,
            true
          );
        },
      },
      {
        label: "一键录音转写",
        action: () => this.openAudioModal("record"),
      },
      {
        label: "转写库内录音",
        action: () => this.openAudioModal("vault"),
      },
      {
        label: "整理待办",
        action: () => {
          void this.submitExternalPrompt(
            "请检索最近 7 天修改的笔记，汇总里面尚未完成的待办事项，按优先级列出。",
            true
          );
        },
      },
    ];
    for (const chip of quickChips) {
      const btn = chipsBar.createEl("button", {
        text: chip.label,
        cls: "vault-agent-chip",
      });
      btn.type = "button";
      btn.addEventListener("click", chip.action);
    }

    // RAG & Active note pills
    const ctxRow = root.createDiv({ cls: "vault-agent-ctx-row" });
    this.kbQaPillEl = ctxRow.createEl("button", {
      cls: "vault-agent-ctx-pill",
    });
    this.kbQaPillEl.type = "button";
    this.kbQaPillEl.addEventListener("click", () => {
      this.kbQaMode = !this.kbQaMode;
      this.updateRagPills();
    });

    this.stylePillEl = ctxRow.createEl("button", {
      cls: "vault-agent-ctx-pill",
    });
    this.stylePillEl.type = "button";
    this.stylePillEl.addEventListener("click", () => {
      this.answerStyle = this.answerStyle === "concise" ? "detailed" : "concise";
      this.updateRagPills();
    });

    this.indexPillEl = ctxRow.createEl("button", {
      cls: "vault-agent-ctx-pill",
    });
    this.indexPillEl.type = "button";
    this.indexPillEl.addEventListener("click", () => {
      void this.handleIndexPillClick();
    });

    this.activeNotePillEl = ctxRow.createEl("button", {
      cls: "vault-agent-ctx-pill",
    });
    this.activeNotePillEl.addEventListener("click", () => {
      this.includeActiveNote = !this.includeActiveNote;
      this.updateActiveNotePill();
    });

    // Scrollable messages container
    this.messagesEl = root.createDiv({
      cls: "vault-agent-messages",
      attr: { role: "log", "aria-live": "polite" },
    });

    // Delegate internal wikilink clicks so cited notes open directly on tap.
    this.messagesEl.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement | null;
      const link = target?.closest("a.internal-link") as HTMLAnchorElement | null;
      if (!link) return;
      ev.preventDefault();
      const href = link.getAttribute("data-href") || link.getAttribute("href") || "";
      if (href) {
        const sourcePath = this.app.workspace.getActiveFile()?.path ?? "";
        void this.app.workspace.openLinkText(href, sourcePath, false);
      }
    });

    // Bottom composer form
    const form = root.createEl("form", { cls: "vault-agent-composer" });
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (this.isGenerating) {
        this.stopGeneration();
      } else {
        void this.handleSend();
      }
    });

    const inputLabel = form.createEl("label", {
      text: "向 Vault Agent 提问",
      cls: "vault-agent-sr-only",
    });
    const inputId = `va-input-${Math.random().toString(36).slice(2, 8)}`;
    inputLabel.htmlFor = inputId;

    const micBtn = this.makeIconButton(form, "mic", "一键录音转写");
    micBtn.type = "button";
    micBtn.addEventListener("click", () => this.openAudioModal("record"));

    const wrap = form.createDiv({ cls: "vault-agent-textarea-wrap" });
    this.inputEl = wrap.createEl("textarea", {
      cls: "vault-agent-textarea",
      attr: {
        id: inputId,
        rows: "1",
        placeholder: "问知识库、总结笔记、整理标签或转写录音…",
      },
    });

    this.inputEl.addEventListener("input", () => this.syncTextareaFallbackHeight());
    this.inputEl.addEventListener("compositionend", (ev) => {
      this.lastCompositionEndAt = ev.timeStamp;
    });
    this.inputEl.addEventListener("keydown", (ev) => {
      // On mobile virtual keyboards, Enter inserts a newline and the explicit button sends.
      if (Platform.isMobile) return;
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        if (ev.isComposing || ev.keyCode === 229) return;
        if (
          this.lastCompositionEndAt !== null &&
          Math.abs(ev.timeStamp - this.lastCompositionEndAt) < 50
        ) {
          return;
        }
        form.requestSubmit();
      }
    });

    this.sendBtnEl = form.createEl("button", {
      cls: "vault-agent-send-btn mod-cta",
      attr: { type: "submit", "aria-label": "发送消息" },
    });
    this.updateSendButtonState();
  }

  private makeIconButton(
    parent: HTMLElement,
    iconName: string,
    ariaLabel: string
  ): HTMLButtonElement {
    const btn = parent.createEl("button", {
      cls: "vault-agent-icon-btn",
      attr: { "aria-label": ariaLabel },
    });
    btn.type = "button";
    const span = btn.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(span, iconName);
    return btn;
  }

  private syncTextareaFallbackHeight(): void {
    const wrap = this.inputEl?.parentElement;
    if (!wrap) return;
    if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content")) {
      return;
    }
    this.inputEl.style.height = "auto";
    this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 140)}px`;
  }

  private updateSendButtonState(): void {
    if (!this.sendBtnEl) return;
    this.sendBtnEl.empty();
    const iconSpan = this.sendBtnEl.createSpan({ attr: { "aria-hidden": "true" } });
    if (this.isGenerating) {
      setIcon(iconSpan, "square");
      this.sendBtnEl.setAttr("aria-label", "停止生成");
      this.sendBtnEl.addClass("is-stop");
    } else {
      setIcon(iconSpan, "arrow-up");
      this.sendBtnEl.setAttr("aria-label", "发送消息");
      this.sendBtnEl.removeClass("is-stop");
    }
  }

  private updateRagPills(): void {
    if (this.kbQaPillEl) {
      this.kbQaPillEl.setText(this.kbQaMode ? "全库直答：开" : "全库直答：关");
      this.kbQaPillEl.toggleClass("is-attached", this.kbQaMode);
      this.kbQaPillEl.setAttr("aria-pressed", String(this.kbQaMode));
    }
    if (this.stylePillEl) {
      this.stylePillEl.setText(this.answerStyle === "concise" ? "精简回答" : "深度分析");
      this.stylePillEl.toggleClass("is-attached", this.answerStyle === "concise");
      this.stylePillEl.setAttr("aria-pressed", String(this.answerStyle === "concise"));
    }
    if (this.indexPillEl) {
      if (!this.host.vectorStore) {
        this.indexPillEl.style.display = "none";
        return;
      }
      this.indexPillEl.style.display = "";
      if (this.indexSyncAbort) {
        this.indexPillEl.addClass("is-syncing");
        return;
      }
      this.indexPillEl.removeClass("is-syncing");
      const stats = this.host.vectorStore.getStats();
      if (stats.totalChunks === 0) {
        this.indexPillEl.setText("建立语义索引");
        this.indexPillEl.removeClass("is-attached");
      } else {
        const label =
          stats.staleFilesCount > 0
            ? `更新索引 (${stats.indexedFiles}/${stats.totalMarkdownFiles})`
            : `语义索引 (${stats.indexedFiles}/${stats.totalMarkdownFiles})`;
        this.indexPillEl.setText(label);
        this.indexPillEl.toggleClass("is-attached", stats.staleFilesCount === 0);
      }
    }
  }

  private async handleIndexPillClick(): Promise<void> {
    const store = this.host.vectorStore;
    if (!store) return;

    if (this.indexSyncAbort) {
      this.indexSyncAbort.abort();
      new Notice("正在取消语义索引同步…");
      return;
    }

    const controller = new AbortController();
    this.indexSyncAbort = controller;
    this.indexPillEl?.addClass("is-syncing");
    this.indexPillEl?.setText("同步索引中…");

    try {
      const res = await store.syncIncremental(this.host.settings, {
        signal: controller.signal,
        onProgress: (done, total) => {
          if (total > 0 && this.indexPillEl) {
            this.indexPillEl.setText(`索引中 ${done}/${total} (点此取消)`);
          }
        },
      });
      new Notice(
        `语义索引已同步：更新 ${res.addedOrUpdatedFiles} 篇，移除 ${res.removedFiles} 篇（共 ${res.totalIndexedFiles} 篇 / ${res.totalChunks} 片段）`,
        5000
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(controller.signal.aborted ? msg : `语义索引同步失败：${msg}`, 7000);
    } finally {
      this.indexSyncAbort = null;
      this.updateRagPills();
    }
  }

  private updateActiveNotePill(): void {
    if (!this.activeNotePillEl) return;
    const active = this.app.workspace.getActiveFile();
    if (!active) {
      this.activeNotePillEl.setText("未打开笔记");
      this.activeNotePillEl.removeClass("is-attached");
      this.activeNotePillEl.setAttr("aria-pressed", "false");
      return;
    }
    if (this.includeActiveNote) {
      this.activeNotePillEl.setText(`已关联：${active.basename}`);
      this.activeNotePillEl.addClass("is-attached");
      this.activeNotePillEl.setAttr("aria-pressed", "true");
    } else {
      this.activeNotePillEl.setText(`点击关联：${active.basename}`);
      this.activeNotePillEl.removeClass("is-attached");
      this.activeNotePillEl.setAttr("aria-pressed", "false");
    }
  }

  private renderMessages(): void {
    this.messagesEl.empty();
    const visible = this.currentSession.messages.filter((m) => m.role !== "tool");
    if (visible.length === 0) {
      const empty = this.messagesEl.createDiv({ cls: "vault-agent-welcome" });
      empty.createEl("h3", { text: "你好，我是你的手机知识库智能体" });
      empty.createEl("p", {
        text: "直接提问即可自动检索全库笔记（语义向量 + 中文模糊混合），给出精简结论、要点分析与可点击参考来源；点顶部「建立语义索引」可让回答更懂你的笔记含义。",
      });
      return;
    }

    for (const msg of visible) {
      this.appendMessageElement(msg);
    }
    this.scrollToBottom();
  }

  private appendMessageElement(msg: ChatMessage): {
    bubble: HTMLElement;
    bodyEl: HTMLElement;
    thinkingEl: HTMLDetailsElement | null;
    thinkingPre: HTMLElement | null;
    toolsContainer: HTMLElement | null;
  } {
    const bubble = this.messagesEl.createDiv({
      cls: `vault-agent-msg is-${msg.role}`,
      attr: { "data-msg-id": msg.id },
    });

    if (msg.role === "user") {
      const bodyEl = bubble.createDiv({ cls: "vault-agent-msg-body", text: msg.content });
      return { bubble, bodyEl, thinkingEl: null, thinkingPre: null, toolsContainer: null };
    }

    let thinkingEl: HTMLDetailsElement | null = null;
    let thinkingPre: HTMLElement | null = null;
    if (msg.thinking) {
      const created = this.ensureThinkingBlock(bubble);
      thinkingEl = created.details;
      thinkingPre = created.pre;
      thinkingPre.setText(msg.thinking);
    }

    const toolsContainer = bubble.createDiv({ cls: "vault-agent-tools-container" });
    if (msg.toolRecords && msg.toolRecords.length > 0) {
      this.renderToolRecords(toolsContainer, msg.toolRecords);
    }

    const bodyEl = bubble.createDiv({ cls: "vault-agent-msg-body markdown-rendered" });
    if (msg.content) {
      void this.renderMarkdownInto(bodyEl, msg.content);
    }

    if (msg.retrievedSources && msg.retrievedSources.length > 0) {
      this.renderRetrievedSources(bubble, msg.retrievedSources);
    }

    if (msg.content) {
      this.appendAssistantActions(bubble, msg.content);
    }

    return { bubble, bodyEl, thinkingEl, thinkingPre, toolsContainer };
  }

  private renderRetrievedSources(bubble: HTMLElement, sources: RetrievedSource[]): void {
    const existing = bubble.querySelector(".vault-agent-sources");
    if (existing) existing.remove();
    if (sources.length === 0) return;

    const row = bubble.createDiv({ cls: "vault-agent-sources" });
    row.createSpan({ text: "参考来源：", cls: "vault-agent-sources-label" });
    const sourcePath = this.app.workspace.getActiveFile()?.path ?? "";
    for (const src of sources) {
      const badge =
        src.matchType === "hybrid"
          ? " · 混合"
          : src.matchType === "semantic"
          ? " · 语义"
          : "";
      const btn = row.createEl("button", {
        text: `${src.title}${badge}`,
        cls: "vault-agent-source-pill",
        attr: { title: src.path },
      });
      btn.type = "button";
      btn.addEventListener("click", () => {
        void this.app.workspace.openLinkText(src.path, sourcePath, false);
      });
    }

    const actions = bubble.querySelector(".vault-agent-msg-actions");
    if (actions) {
      bubble.insertBefore(row, actions);
    }
  }

  private ensureThinkingBlock(bubble: HTMLElement): {
    details: HTMLDetailsElement;
    pre: HTMLElement;
  } {
    const existing = bubble.querySelector(".vault-agent-thinking") as HTMLDetailsElement | null;
    if (existing) {
      return {
        details: existing,
        pre: existing.querySelector(".vault-agent-thinking-text") as HTMLElement,
      };
    }
    const details = bubble.createEl("details", { cls: "vault-agent-thinking" });
    bubble.insertBefore(details, bubble.firstChild);
    details.createEl("summary", { text: "思考过程" });
    const pre = details.createDiv({ cls: "vault-agent-thinking-text" });
    return { details, pre };
  }

  private renderToolRecords(container: HTMLElement, records: ToolCallRecord[]): void {
    container.empty();
    for (const rec of records) {
      const details = container.createEl("details", {
        cls: `vault-agent-tool-card is-${rec.status}`,
      });
      const summary = details.createEl("summary", { cls: "vault-agent-tool-summary" });
      const label = TOOL_LABELS[rec.name] ?? rec.name;
      const statusText =
        rec.status === "running"
          ? "执行中…"
          : rec.status === "awaiting_approval"
          ? "等待你确认"
          : rec.status === "approved"
          ? "已确认，执行中…"
          : rec.status === "rejected"
          ? "已拒绝"
          : rec.status === "error"
          ? "失败"
          : "完成";
      summary.createSpan({ text: label, cls: "vault-agent-tool-name" });
      summary.createSpan({ text: rec.resultSummary || statusText, cls: "vault-agent-tool-status" });

      const body = details.createDiv({ cls: "vault-agent-tool-body" });
      body.createEl("pre", { text: JSON.stringify(rec.arguments, null, 2) });
    }
  }

  private appendAssistantActions(bubble: HTMLElement, content: string): void {
    const existing = bubble.querySelector(".vault-agent-msg-actions");
    if (existing) existing.remove();

    const row = bubble.createDiv({ cls: "vault-agent-msg-actions" });
    const copyBtn = row.createEl("button", { text: "复制", cls: "vault-agent-mini-btn" });
    copyBtn.type = "button";
    copyBtn.addEventListener("click", async () => {
      await navigator.clipboard.writeText(content);
      new Notice("已复制到剪贴板");
    });

    const saveBtn = row.createEl("button", { text: "存为笔记", cls: "vault-agent-mini-btn" });
    saveBtn.type = "button";
    saveBtn.addEventListener("click", async () => {
      const folder = normalizeVaultPath(
        this.host.settings.agent.defaultSummaryFolder ||
          this.host.settings.audio.transcriptNotesFolder ||
          ""
      );
      const firstLine = content.replace(/^#+\s*/, "").split("\n")[0] || "AI总结";
      const title = sanitizeFileName(firstLine) || "AI总结";
      const dateStr = new Date().toISOString().slice(0, 10);
      const path = folder ? `${folder}/${dateStr} ${title}.md` : `${dateStr} ${title}.md`;

      const approved =
        this.host.settings.agent.writeApprovalMode === "auto_all" ||
        (await promptActionApproval(this.app, {
          title: "保存回复为新笔记",
          actionLabel: "新建",
          path,
          summary: `保存为 Markdown 笔记（${content.length} 字符）`,
          afterSnippet: content.slice(0, 1800),
          destructive: false,
        }));

      if (!approved) return;

      try {
        const parent = getParentFolder(path);
        if (parent) {
          await ensureFolderExists(this.app, parent);
        }
        const created = await this.app.vault.create(path, content);
        new Notice(`已创建笔记：${created.path}`);
        await this.app.workspace.getLeaf(false).openFile(created);
      } catch (err) {
        new Notice(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  private async renderMarkdownInto(el: HTMLElement, markdown: string): Promise<void> {
    el.empty();
    const sourcePath = this.app.workspace.getActiveFile()?.path ?? "";
    try {
      await MarkdownRenderer.render(this.app, markdown, el, sourcePath, this.markdownComponent);
    } catch {
      el.setText(markdown);
    }
  }

  private showInlineApprovalCard(action: PendingToolAction): Promise<boolean> {
    return new Promise((resolve) => {
      this.pendingApprovalResolver = resolve;

      const card = this.messagesEl.createDiv({
        cls: `vault-agent-approval-card ${
          action.preview.destructive ? "is-destructive" : ""
        }`,
      });
      this.pendingApprovalEl = card;

      const head = card.createDiv({ cls: "vault-agent-approval-head" });
      head.createSpan({
        text: action.preview.actionLabel,
        cls: `vault-agent-badge ${
          action.preview.destructive ? "is-destructive" : "is-safe"
        }`,
      });
      head.createSpan({ text: action.preview.title, cls: "vault-agent-approval-title" });

      card.createDiv({ text: action.preview.path, cls: "vault-agent-approval-path" });
      card.createDiv({ text: action.preview.summary, cls: "vault-agent-approval-summary" });

      const previewSnippet =
        action.preview.afterSnippet ?? action.preview.beforeSnippet ?? "";
      if (previewSnippet) {
        card.createEl("pre", {
          text: previewSnippet.slice(0, 360),
          cls: "vault-agent-approval-snippet",
        });
      }

      const buttons = card.createDiv({ cls: "vault-agent-approval-buttons" });
      const settle = (approved: boolean) => {
        if (this.pendingApprovalResolver !== resolve) return;
        this.pendingApprovalResolver = null;
        card.remove();
        this.pendingApprovalEl = null;
        resolve(approved);
      };

      const fullBtn = buttons.createEl("button", {
        text: "完整预览",
        cls: "vault-agent-btn",
      });
      fullBtn.type = "button";
      fullBtn.addEventListener("click", () => {
        new ConfirmActionModal(this.app, action.preview, settle).open();
      });

      const rejectBtn = buttons.createEl("button", {
        text: "拒绝",
        cls: "vault-agent-btn",
      });
      rejectBtn.type = "button";
      rejectBtn.addEventListener("click", () => settle(false));

      const approveBtn = buttons.createEl("button", {
        text: "确认执行",
        cls: `vault-agent-btn ${action.preview.destructive ? "mod-warning" : "mod-cta"}`,
      });
      approveBtn.type = "button";
      approveBtn.addEventListener("click", () => settle(true));

      this.scrollToBottom();
    });
  }

  private async handleSend(): Promise<void> {
    if (this.isGenerating) return;
    const text = this.inputEl.value.trim();
    if (!text) return;

    // Remove welcome message on first message
    const welcome = this.messagesEl.querySelector(".vault-agent-welcome");
    if (welcome) welcome.remove();

    this.inputEl.value = "";
    this.syncTextareaFallbackHeight();

    const userMsg: ChatMessage = {
      id: makeId("user"),
      role: "user",
      content: text,
      timestamp: Date.now(),
    };
    this.currentSession.messages.push(userMsg);
    this.appendMessageElement(userMsg);
    this.scrollToBottom();

    this.isGenerating = true;
    this.updateSendButtonState();
    const controller = new AbortController();
    this.abortController = controller;

    const activeBubbleRefs = new Map<
      string,
      {
        bubble: HTMLElement;
        bodyEl: HTMLElement;
        toolsContainer: HTMLElement | null;
      }
    >();

    let statusEl: HTMLElement | null = null;
    try {
      const provider = createChatProvider(this.host.settings);
      const activePath = this.app.workspace.getActiveFile()?.path ?? null;

      let ragContextBlock = "";
      let retrievedSources: RetrievedSource[] = [];
      if (this.kbQaMode) {
        statusEl = this.messagesEl.createDiv({
          cls: "vault-agent-msg is-status",
          text:
            this.host.vectorStore && this.host.vectorStore.getStats().totalChunks > 0
              ? "正在全库语义 + 中文模糊检索相关笔记…"
              : "正在全库中文模糊检索相关笔记…",
        });
        this.scrollToBottom();
        const retrieval = await retrieveVaultKnowledge(
          this.app,
          this.host.vectorStore,
          this.host.settings,
          text,
          { signal: controller.signal }
        );
        ragContextBlock = retrieval.contextBlock;
        retrievedSources = retrieval.sources;
        statusEl.remove();
        statusEl = null;
      }

      const systemInstruction = buildSystemPrompt({
        settings: this.host.settings,
        activeNotePath: activePath,
        includeActiveNote: this.includeActiveNote,
        kbQaMode: this.kbQaMode,
        answerStyle: this.answerStyle,
        ragContextBlock,
      });

      let firstAssistantMsgId: string | null = null;

      const result = await runAgentLoop({
        provider,
        toolContext: {
          app: this.app,
          settings: this.host.settings,
          signal: controller.signal,
          vectorStore: this.host.vectorStore,
        },
        history: this.currentSession.messages,
        systemInstruction,
        settings: this.host.settings,
        signal: controller.signal,
        callbacks: {
          onAssistantStart: (msg) => {
            const refs = this.appendMessageElement(msg);
            refs.bodyEl.addClass("is-streaming");
            if (!firstAssistantMsgId) {
              firstAssistantMsgId = msg.id;
              if (retrievedSources.length > 0) {
                this.renderRetrievedSources(refs.bubble, retrievedSources);
              }
            }
            activeBubbleRefs.set(msg.id, refs);
            this.scrollToBottom();
          },
          onThinkingDelta: (msgId, fullThinking) => {
            const refs = activeBubbleRefs.get(msgId);
            if (!refs) return;
            const block = this.ensureThinkingBlock(refs.bubble);
            block.pre.setText(fullThinking);
          },
          onTextDelta: (msgId, fullText) => {
            const refs = activeBubbleRefs.get(msgId);
            if (!refs) return;
            refs.bodyEl.setText(fullText);
            this.scrollToBottom();
          },
          onToolRecordUpdate: (msgId, records) => {
            const refs = activeBubbleRefs.get(msgId);
            if (!refs?.toolsContainer) return;
            this.renderToolRecords(refs.toolsContainer, records);
            this.scrollToBottom();
          },
          onAssistantComplete: (msg) => {
            const refs = activeBubbleRefs.get(msg.id);
            if (!refs) return;
            refs.bodyEl.removeClass("is-streaming");
            if (msg.content) {
              void this.renderMarkdownInto(refs.bodyEl, msg.content);
              this.appendAssistantActions(refs.bubble, msg.content);
            }
            if (msg.id === firstAssistantMsgId && retrievedSources.length > 0) {
              this.renderRetrievedSources(refs.bubble, retrievedSources);
            }
            this.scrollToBottom();
          },
          onFallbackNotice: (notice) => {
            new Notice(notice, 5000);
          },
          onRequestApproval: (pendingAction) =>
            this.showInlineApprovalCard(pendingAction),
        },
      });

      if (retrievedSources.length > 0) {
        const firstAssistant = result.newMessages.find((m) => m.role === "assistant");
        if (firstAssistant) {
          firstAssistant.retrievedSources = retrievedSources;
        }
      }

      this.currentSession.messages.push(...result.newMessages);
      await this.saveCurrentSession();
    } catch (err) {
      if (controller.signal.aborted) {
        new Notice("已停止生成");
      } else {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errorBubble = this.messagesEl.createDiv({ cls: "vault-agent-msg is-error" });
        errorBubble.setText(`出错了：${errMsg}`);
        this.scrollToBottom();
      }
    } finally {
      statusEl?.remove();
      this.isGenerating = false;
      this.abortController = null;
      this.updateSendButtonState();
    }
  }

  private stopGeneration(): void {
    this.abortController?.abort();
    if (this.pendingApprovalResolver) {
      this.pendingApprovalResolver(false);
      this.pendingApprovalResolver = null;
    }
    this.pendingApprovalEl?.remove();
    this.pendingApprovalEl = null;
  }

  private async saveCurrentSession(): Promise<void> {
    const nextSessions = upsertSession(this.host.sessions, this.currentSession);
    this.host.sessions = nextSessions;
    const updated = nextSessions.find((s) => s.id === this.currentSession.id);
    if (updated) {
      this.currentSession = { ...updated, messages: [...updated.messages] };
    }
    await this.host.persistSessions(nextSessions, this.currentSession.id);
  }

  private startNewSession(): void {
    this.stopGeneration();
    this.currentSession = createEmptySession();
    void this.host.persistSessions(this.host.sessions, this.currentSession.id);
    this.renderMessages();
  }

  private openHistoryModal(): void {
    new SessionHistoryModal(
      this.app,
      this.host.sessions,
      this.currentSession.id,
      {
        onSelect: (id) => {
          const found = this.host.sessions.find((s) => s.id === id);
          if (!found) return;
          this.stopGeneration();
          this.currentSession = { ...found, messages: [...found.messages] };
          void this.host.persistSessions(this.host.sessions, this.currentSession.id);
          this.renderMessages();
        },
        onDelete: async (id) => {
          const next = deleteSession(this.host.sessions, id);
          this.host.sessions = next;
          if (this.currentSession.id === id) {
            this.currentSession = createEmptySession();
            this.renderMessages();
          }
          await this.host.persistSessions(next, this.currentSession.id);
        },
      }
    ).open();
  }

  private scrollToBottom(): void {
    requestAnimationFrame(() => {
      if (this.messagesEl) {
        this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
      }
    });
  }
}
