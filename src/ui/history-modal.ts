import { Modal, setIcon, type App } from "obsidian";
import type { ChatSession } from "../types";

export class SessionHistoryModal extends Modal {
  constructor(
    app: App,
    private sessions: ChatSession[],
    private readonly activeSessionId: string,
    private readonly callbacks: {
      onSelect: (sessionId: string) => void;
      onDelete: (sessionId: string) => Promise<void>;
    }
  ) {
    super(app);
  }

  onOpen(): void {
    this.renderList();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private renderList(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("vault-agent-modal", "vault-agent-history-modal");

    contentEl.createEl("h2", { text: "历史对话", cls: "vault-agent-modal-title" });

    if (this.sessions.length === 0) {
      contentEl.createDiv({
        text: "暂无历史对话记录。",
        cls: "vault-agent-empty-state",
      });
      return;
    }

    const list = contentEl.createDiv({ cls: "vault-agent-history-list" });
    for (const session of this.sessions) {
      const row = list.createDiv({
        cls: `vault-agent-history-item ${
          session.id === this.activeSessionId ? "is-active" : ""
        }`,
      });

      const infoBtn = row.createEl("button", { cls: "vault-agent-history-select" });
      infoBtn.type = "button";
      infoBtn.createDiv({ text: session.title, cls: "vault-agent-history-title" });
      const msgCount = session.messages.filter((m) => m.role !== "tool").length;
      const dateLabel = new Date(session.updatedAt).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
      infoBtn.createDiv({
        text: `${dateLabel} · ${msgCount} 条消息`,
        cls: "vault-agent-history-meta",
      });
      infoBtn.addEventListener("click", () => {
        this.callbacks.onSelect(session.id);
        this.close();
      });

      const delBtn = row.createEl("button", {
        cls: "vault-agent-icon-btn vault-agent-history-del",
      });
      delBtn.type = "button";
      delBtn.setAttr("aria-label", `删除对话 ${session.title}`);
      const iconSpan = delBtn.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(iconSpan, "trash-2");
      delBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        await this.callbacks.onDelete(session.id);
        this.sessions = this.sessions.filter((s) => s.id !== session.id);
        this.renderList();
      });
    }
  }
}
