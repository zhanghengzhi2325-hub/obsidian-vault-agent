import { Notice, Platform, Plugin, TFile, type WorkspaceLeaf } from "obsidian";
import { isAudioExtension } from "./audio/mime";
import { VaultVectorStore } from "./rag/vector-store";
import { VaultAgentSettingTab } from "./settings";
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  type ChatSession,
  type PluginPersistedData,
  type PluginSettings,
} from "./types";
import { VaultAgentView, VIEW_TYPE_VAULT_AGENT } from "./ui/agent-view";
import { AudioTranscribeModal } from "./ui/audio-modal";

export default class VaultAgentPlugin extends Plugin {
  settings: PluginSettings = { ...DEFAULT_SETTINGS };
  sessions: ChatSession[] = [];
  activeSessionId = "";
  vectorStore!: VaultVectorStore;

  async onload(): Promise<void> {
    await this.loadPluginData();
    this.vectorStore = new VaultVectorStore(this.app, this.manifest.id);
    await this.vectorStore.load();

    this.registerView(VIEW_TYPE_VAULT_AGENT, (leaf: WorkspaceLeaf) => {
      return new VaultAgentView(leaf, {
        settings: this.settings,
        vectorStore: this.vectorStore,
        sessions: this.sessions,
        activeSessionId: this.activeSessionId,
        persistSessions: async (sessions, activeSessionId) => {
          this.sessions = sessions;
          this.activeSessionId = activeSessionId;
          await this.savePluginData();
        },
        openSettingsTab: () => this.openSettingsTab(),
      });
    });

    this.addSettingTab(new VaultAgentSettingTab(this.app, this));

    // Ribbon icons (also accessible from mobile toolbar menu)
    this.addRibbonIcon("sparkles", "打开 Vault Agent", () => {
      void this.activateView();
    });
    this.addRibbonIcon("mic", "一键录音并转写总结", () => {
      void this.openAudioModal("record");
    });

    // Commands
    this.addCommand({
      id: "open-agent-view",
      name: "打开 AI 智能体面板",
      callback: () => {
        void this.activateView();
      },
    });

    this.addCommand({
      id: "fuzzy-search-vault",
      name: "全库模糊检索知识",
      callback: async () => {
        const view = await this.activateView();
        await view.submitExternalPrompt("帮我全库模糊检索并总结关于 ", false);
      },
    });

    this.addCommand({
      id: "sync-semantic-index",
      name: "同步知识库语义索引",
      callback: async () => {
        const notice = new Notice("正在增量同步知识库语义索引…", 0);
        try {
          const result = await this.vectorStore.syncIncremental(this.settings, {
            onProgress: (_done, _total, status) => {
              notice.setMessage(status);
            },
          });
          notice.setMessage(
            `索引同步完成：更新 ${result.addedOrUpdatedFiles} 篇，移除 ${result.removedFiles} 篇，共 ${result.totalIndexedFiles} 篇（${result.totalChunks} 片段）`
          );
          setTimeout(() => notice.hide(), 4000);
          this.onSettingsChanged();
        } catch (err) {
          notice.setMessage(
            `索引同步失败：${err instanceof Error ? err.message : String(err)}`
          );
          setTimeout(() => notice.hide(), 6000);
        }
      },
    });

    this.addCommand({
      id: "summarize-active-note",
      name: "AI 总结当前笔记",
      callback: async () => {
        const active = this.app.workspace.getActiveFile();
        if (!active) {
          new Notice("请先打开一篇 Markdown 笔记");
          return;
        }
        const view = await this.activateView();
        await view.submitExternalPrompt(
          `请读取并总结当前笔记 \`${active.path}\`，按核心摘要、关键要点、待办事项整理。`,
          true
        );
      },
    });

    this.addCommand({
      id: "quick-record-transcribe",
      name: "一键录音并转写总结",
      callback: () => {
        void this.openAudioModal("record");
      },
    });

    this.addCommand({
      id: "transcribe-vault-audio",
      name: "转写库内录音文件",
      callback: () => {
        void this.openAudioModal("vault");
      },
    });

    this.addCommand({
      id: "ask-about-selection",
      name: "针对选中文本向智能体提问",
      editorCallback: async (editor) => {
        const selected = editor.getSelection().trim();
        if (!selected) {
          new Notice("请先选中一段文本");
          return;
        }
        const view = await this.activateView();
        const truncated = selected.length > 4000 ? `${selected.slice(0, 4000)}…` : selected;
        await view.submitExternalPrompt(
          `请结合我的知识库帮我分析/总结下面这段内容：\n\n${truncated}`,
          false
        );
      },
    });

    // File context menu (works on mobile long-press too)
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile)) return;
        if (isAudioExtension(file.extension)) {
          menu.addItem((item) => {
            item
              .setTitle("Vault Agent：转写并总结录音")
              .setIcon("mic")
              .onClick(() => {
                void this.openAudioModal("vault", file);
              });
          });
        } else if (file.extension.toLowerCase() === "md") {
          menu.addItem((item) => {
            item
              .setTitle("Vault Agent：总结此笔记")
              .setIcon("sparkles")
              .onClick(async () => {
                const view = await this.activateView();
                await view.submitExternalPrompt(
                  `请读取并总结笔记 \`${file.path}\`，列出核心摘要、关键要点与待办。`,
                  true
                );
              });
          });
        }
      })
    );
  }

  onunload(): void {
    // Cleanup is handled by VaultAgentView.onClose and AudioTranscribeModal.onClose.
  }

  async saveSettings(): Promise<void> {
    await this.savePluginData();
  }

  onSettingsChanged(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_VAULT_AGENT)) {
      if (leaf.view instanceof VaultAgentView) {
        leaf.view.refreshHeader();
      }
    }
  }

  async activateView(): Promise<VaultAgentView> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_VAULT_AGENT);
    let leaf: WorkspaceLeaf;
    if (existing.length > 0) {
      leaf = existing[0];
    } else {
      leaf = Platform.isMobile
        ? this.app.workspace.getLeaf(false)
        : this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf(true);
      await leaf.setViewState({
        type: VIEW_TYPE_VAULT_AGENT,
        active: true,
      });
    }
    this.app.workspace.revealLeaf(leaf);
    return leaf.view as VaultAgentView;
  }

  private async openAudioModal(tab: "record" | "vault", file?: TFile): Promise<void> {
    new AudioTranscribeModal(this.app, this.settings, {
      initialTab: tab,
      initialFile: file,
      onSendToChat: async (prompt) => {
        const view = await this.activateView();
        await view.submitExternalPrompt(prompt, true);
      },
    }).open();
  }

  private openSettingsTab(): void {
    const appWithSettings = this.app as unknown as {
      setting?: { open: () => void; openTabById: (id: string) => void };
    };
    appWithSettings.setting?.open();
    appWithSettings.setting?.openTabById(this.manifest.id);
  }

  private async loadPluginData(): Promise<void> {
    const raw = (await this.loadData()) as PluginPersistedData | null;
    this.settings = mergeSettings(raw?.settings);
    this.sessions = Array.isArray(raw?.sessions) ? raw.sessions : [];
    this.activeSessionId = typeof raw?.activeSessionId === "string" ? raw.activeSessionId : "";
  }

  private async savePluginData(): Promise<void> {
    const payload: PluginPersistedData = {
      settings: this.settings,
      sessions: this.sessions,
      activeSessionId: this.activeSessionId,
    };
    await this.saveData(payload);
  }
}
