import { Modal, type App } from "obsidian";
import type { ActionPreview } from "../types";

export class ConfirmActionModal extends Modal {
  private resolved = false;

  constructor(
    app: App,
    private readonly preview: ActionPreview,
    private readonly onDecision: (approved: boolean) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("vault-agent-modal", "vault-agent-confirm-modal");

    const header = contentEl.createDiv({ cls: "vault-agent-confirm-header" });
    header.createSpan({
      text: this.preview.actionLabel,
      cls: `vault-agent-badge ${
        this.preview.destructive ? "is-destructive" : "is-safe"
      }`,
    });
    header.createEl("h2", {
      text: this.preview.title,
      cls: "vault-agent-modal-title",
    });

    const meta = contentEl.createDiv({ cls: "vault-agent-confirm-meta" });
    meta.createDiv({ cls: "vault-agent-confirm-path", text: this.preview.path });
    meta.createDiv({ cls: "vault-agent-confirm-summary", text: this.preview.summary });

    if (this.preview.beforeSnippet !== undefined) {
      const beforeBlock = contentEl.createDiv({ cls: "vault-agent-diff-section" });
      beforeBlock.createDiv({ text: "修改前 / 原内容", cls: "vault-agent-diff-label" });
      const pre = beforeBlock.createEl("pre", { cls: "vault-agent-diff-pre is-before" });
      pre.setText(this.preview.beforeSnippet);
    }

    if (this.preview.afterSnippet !== undefined) {
      const afterBlock = contentEl.createDiv({ cls: "vault-agent-diff-section" });
      afterBlock.createDiv({
        text: this.preview.beforeSnippet !== undefined ? "修改后 / 目标内容" : "写入内容预览",
        cls: "vault-agent-diff-label",
      });
      const pre = afterBlock.createEl("pre", { cls: "vault-agent-diff-pre is-after" });
      pre.setText(this.preview.afterSnippet);
    }

    const actions = contentEl.createDiv({ cls: "vault-agent-modal-actions" });
    const cancelBtn = actions.createEl("button", {
      text: "取消 / 拒绝",
      cls: "vault-agent-btn",
    });
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => this.finish(false));

    const confirmBtn = actions.createEl("button", {
      text: this.preview.destructive ? "确认执行（请仔细核对）" : "确认执行",
      cls: `vault-agent-btn ${this.preview.destructive ? "mod-warning" : "mod-cta"}`,
    });
    confirmBtn.type = "button";
    confirmBtn.addEventListener("click", () => this.finish(true));
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) {
      this.resolved = true;
      this.onDecision(false);
    }
  }

  private finish(approved: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.onDecision(approved);
    this.close();
  }
}

export function promptActionApproval(app: App, preview: ActionPreview): Promise<boolean> {
  return new Promise((resolve) => {
    new ConfirmActionModal(app, preview, resolve).open();
  });
}
