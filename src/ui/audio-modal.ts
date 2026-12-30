import { Modal, Notice, setIcon, type App, type TFile } from "obsidian";
import { isAudioExtension } from "../audio/mime";
import {
  formatDuration,
  saveRecordingToVault,
  transcribeAndOptionallySummarize,
  type PipelineOutput,
} from "../audio/pipeline";
import { MobileAudioRecorder } from "../audio/recorder";
import { resolveTranscriptionEngine, type TranscriptionEngine } from "../providers";
import { getParentFolder, normalizeVaultPath } from "../tools/path-utils";
import { ensureFolderExists } from "../tools/vault-tools";
import type { GeminiTranscribeMode, PluginSettings } from "../types";
import { promptActionApproval } from "./confirm-modal";

export type AudioModalTab = "record" | "vault";

export interface AudioModalOptions {
  initialTab?: AudioModalTab;
  initialFile?: TFile;
  onSendToChat?: (promptText: string) => void;
}

export class AudioTranscribeModal extends Modal {
  private activeTab: AudioModalTab;
  private recorder = new MobileAudioRecorder();
  private abortController: AbortController | null = null;
  private engine: TranscriptionEngine;
  private mode: GeminiTranscribeMode;
  private autoSummarize: boolean;
  private statusText = "";
  private errorText = "";
  private isBusy = false;
  private pipelineOutput: PipelineOutput | null = null;
  private selectedAudioFile: TFile | null = null;
  private searchQuery = "";

  private timerEl: HTMLElement | null = null;
  private levelFillEl: HTMLElement | null = null;

  constructor(
    app: App,
    private readonly settings: PluginSettings,
    private readonly options: AudioModalOptions = {}
  ) {
    super(app);
    this.activeTab = options.initialFile
      ? "vault"
      : options.initialTab ?? "record";
    this.selectedAudioFile = options.initialFile ?? null;
    this.engine = resolveTranscriptionEngine(settings);
    this.mode = settings.gemini.transcribeMode;
    this.autoSummarize = settings.audio.autoSummarizeAfterTranscribe;
  }

  onOpen(): void {
    this.render();
    if (this.options.initialFile) {
      void this.runPipelineForFile(this.options.initialFile);
    }
  }

  onClose(): void {
    this.abortController?.abort();
    this.recorder.cancel();
    this.contentEl.empty();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("vault-agent-modal", "vault-agent-audio-modal");

    contentEl.createEl("h2", {
      text: "录音与音频转写",
      cls: "vault-agent-modal-title",
    });

    // Tabs
    const tabRow = contentEl.createDiv({ cls: "vault-agent-tab-row", attr: { role: "tablist" } });
    const recordTab = tabRow.createEl("button", {
      text: "一键录音",
      cls: `vault-agent-tab ${this.activeTab === "record" ? "is-active" : ""}`,
      attr: { role: "tab", "aria-selected": String(this.activeTab === "record") },
    });
    recordTab.type = "button";
    recordTab.addEventListener("click", () => {
      if (this.isBusy || this.recorder.isRecording) return;
      this.activeTab = "record";
      this.errorText = "";
      this.render();
    });

    const vaultTab = tabRow.createEl("button", {
      text: "转写库内录音",
      cls: `vault-agent-tab ${this.activeTab === "vault" ? "is-active" : ""}`,
      attr: { role: "tab", "aria-selected": String(this.activeTab === "vault") },
    });
    vaultTab.type = "button";
    vaultTab.addEventListener("click", () => {
      if (this.isBusy || this.recorder.isRecording) return;
      this.activeTab = "vault";
      this.errorText = "";
      this.render();
    });

    // Transcription options
    const optsRow = contentEl.createDiv({ cls: "vault-agent-audio-options" });

    const engineLabel = optsRow.createEl("label", { cls: "vault-agent-inline-label" });
    engineLabel.createSpan({ text: "转写引擎" });
    const engineSelect = engineLabel.createEl("select", { cls: "dropdown" });
    const engineOptions: Array<[TranscriptionEngine, string]> = [
      ["gemini-multimodal", "多模态高精度（中文推荐）"],
      ["gemini-transcribe", "Transcribe-1（快速省钱）"],
      ["openai-compatible", "OpenAI 兼容"],
    ];
    for (const [val, label] of engineOptions) {
      const opt = engineSelect.createEl("option", { value: val, text: label });
      if (val === this.engine) opt.selected = true;
    }
    engineSelect.addEventListener("change", () => {
      this.engine = engineSelect.value as TranscriptionEngine;
    });

    const modeLabel = optsRow.createEl("label", { cls: "vault-agent-inline-label" });
    modeLabel.createSpan({ text: "转写模式" });
    const select = modeLabel.createEl("select", { cls: "dropdown" });
    const modeOptions: Array<[GeminiTranscribeMode, string]> = [
      ["smart", "智能润色（推荐）"],
      ["verbatim", "逐字稿"],
      ["verbatim_diarize", "逐字稿 + 说话人"],
    ];
    for (const [val, label] of modeOptions) {
      const opt = select.createEl("option", { value: val, text: label });
      if (val === this.mode) opt.selected = true;
    }
    select.addEventListener("change", () => {
      this.mode = select.value as GeminiTranscribeMode;
    });

    const sumLabel = optsRow.createEl("label", { cls: "vault-agent-checkbox-label" });
    const checkbox = sumLabel.createEl("input", { type: "checkbox" });
    checkbox.checked = this.autoSummarize;
    checkbox.addEventListener("change", () => {
      this.autoSummarize = checkbox.checked;
    });
    sumLabel.createSpan({ text: "自动提炼摘要与待办" });

    if (this.activeTab === "record") {
      this.renderRecordPanel(contentEl);
    } else {
      this.renderVaultAudioPanel(contentEl);
    }

    if (this.statusText) {
      contentEl.createDiv({ text: this.statusText, cls: "vault-agent-audio-status" });
    }
    if (this.errorText) {
      contentEl.createDiv({ text: this.errorText, cls: "vault-agent-audio-error" });
    }

    if (this.pipelineOutput) {
      this.renderResultPanel(contentEl, this.pipelineOutput);
    }
  }

  private renderRecordPanel(container: HTMLElement): void {
    const panel = container.createDiv({ cls: "vault-agent-record-panel" });

    this.timerEl = panel.createDiv({
      cls: "vault-agent-record-timer",
      text: formatDuration(this.recorder.getElapsedSeconds()),
    });

    const meter = panel.createDiv({ cls: "vault-agent-level-meter" });
    this.levelFillEl = meter.createDiv({ cls: "vault-agent-level-fill" });

    const btnRow = panel.createDiv({ cls: "vault-agent-record-controls" });

    const recording = this.recorder.isRecording;
    const paused = this.recorder.isPaused;

    const mainBtn = btnRow.createEl("button", {
      cls: `vault-agent-record-btn ${recording ? "is-recording" : ""}`,
      attr: { "aria-label": recording ? "停止录音并转写" : "开始录音" },
    });
    mainBtn.type = "button";
    mainBtn.disabled = this.isBusy;
    const iconEl = mainBtn.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(iconEl, recording ? "square" : "mic");
    mainBtn.addEventListener("click", async () => {
      if (recording) {
        await this.stopAndProcessRecording();
      } else {
        await this.startRecording();
      }
    });

    if (recording) {
      const pauseBtn = btnRow.createEl("button", {
        text: paused ? "继续" : "暂停",
        cls: "vault-agent-btn",
      });
      pauseBtn.type = "button";
      pauseBtn.addEventListener("click", () => {
        if (this.recorder.isPaused) {
          this.recorder.resume();
        } else {
          this.recorder.pause();
        }
        this.render();
      });

      const cancelBtn = btnRow.createEl("button", {
        text: "放弃",
        cls: "vault-agent-btn",
      });
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        this.recorder.cancel();
        this.statusText = "已放弃本次录音";
        this.render();
      });
    }

    panel.createDiv({
      cls: "vault-agent-record-hint",
      text: recording
        ? "正在录音中…点击中间方块结束并自动转写。"
        : "点击麦克风开始录音；录音文件将自动保存到知识库后再转写。",
    });
  }

  private renderVaultAudioPanel(container: HTMLElement): void {
    const panel = container.createDiv({ cls: "vault-agent-vault-audio-panel" });

    const searchInput = panel.createEl("input", {
      type: "search",
      placeholder: "筛选库内录音文件名或目录…",
      cls: "vault-agent-audio-search",
      value: this.searchQuery,
    });
    searchInput.addEventListener("input", () => {
      this.searchQuery = searchInput.value;
      renderFiles();
    });

    const listEl = panel.createDiv({ cls: "vault-agent-audio-list" });
    const allAudioFiles = this.app.vault
      .getFiles()
      .filter((f) => isAudioExtension(f.extension))
      .sort((a, b) => b.stat.mtime - a.stat.mtime);

    const renderFiles = () => {
      listEl.empty();
      const q = this.searchQuery.trim().toLowerCase();
      const filtered = allAudioFiles.filter(
        (f) => !q || f.path.toLowerCase().includes(q)
      );

      if (filtered.length === 0) {
        listEl.createDiv({
          text: allAudioFiles.length === 0
            ? "知识库中暂未找到录音文件（支持 m4a/mp3/wav/webm/ogg/aac/flac/opus）。"
            : "没有匹配的录音文件。",
          cls: "vault-agent-empty-state",
        });
        return;
      }

      for (const file of filtered.slice(0, 40)) {
        const item = listEl.createEl("button", {
          cls: `vault-agent-audio-item ${
            this.selectedAudioFile?.path === file.path ? "is-selected" : ""
          }`,
        });
        item.type = "button";
        item.disabled = this.isBusy;

        const textCol = item.createDiv({ cls: "vault-agent-audio-item-info" });
        textCol.createDiv({ text: file.name, cls: "vault-agent-audio-item-name" });
        const sizeMb = (file.stat.size / (1024 * 1024)).toFixed(1);
        const dateStr = new Date(file.stat.mtime).toLocaleDateString("zh-CN");
        textCol.createDiv({
          text: `${file.parent?.path && file.parent.path !== "/" ? file.parent.path + " · " : ""}${sizeMb} MB · ${dateStr}`,
          cls: "vault-agent-audio-item-meta",
        });

        item.createSpan({ text: "转写", cls: "vault-agent-audio-item-action" });
        item.addEventListener("click", () => {
          void this.runPipelineForFile(file);
        });
      }
    };

    renderFiles();
  }

  private renderResultPanel(container: HTMLElement, output: PipelineOutput): void {
    const result = container.createDiv({ cls: "vault-agent-audio-result" });
    result.createEl("h3", {
      text: `处理完成：${output.suggestedTitle}`,
      cls: "vault-agent-result-title",
    });

    if (this.selectedAudioFile) {
      const audioEl = result.createEl("audio", {
        cls: "vault-agent-audio-player",
        attr: { controls: "true", preload: "metadata" },
      });
      audioEl.src = this.app.vault.getResourcePath(this.selectedAudioFile);
    }

    if (output.summaryText) {
      const sumDetails = result.createEl("details", { cls: "vault-agent-result-details" });
      sumDetails.open = true;
      sumDetails.createEl("summary", { text: "AI 摘要与待办" });
      sumDetails.createEl("pre", {
        text: output.summaryText,
        cls: "vault-agent-result-pre",
      });
    }

    const trDetails = result.createEl("details", { cls: "vault-agent-result-details" });
    trDetails.open = !output.summaryText;
    trDetails.createEl("summary", {
      text: `转写原文（${output.transcription.text.length} 字 · ${output.transcription.model}）`,
    });
    trDetails.createEl("pre", {
      text: output.transcription.text || "（空）",
      cls: "vault-agent-result-pre",
    });

    const actions = result.createDiv({ cls: "vault-agent-modal-actions" });

    if (this.selectedAudioFile) {
      const fileToRetry = this.selectedAudioFile;
      const retryBtn = actions.createEl("button", { text: "重新转写", cls: "vault-agent-btn" });
      retryBtn.type = "button";
      retryBtn.disabled = this.isBusy;
      retryBtn.addEventListener("click", () => {
        void this.runPipelineForFile(fileToRetry);
      });
    }

    const copyBtn = actions.createEl("button", { text: "复制转写", cls: "vault-agent-btn" });
    copyBtn.type = "button";
    copyBtn.addEventListener("click", async () => {
      await navigator.clipboard.writeText(output.transcription.text);
      new Notice("已复制转写原文");
    });

    if (this.options.onSendToChat) {
      const chatBtn = actions.createEl("button", { text: "发送到对话", cls: "vault-agent-btn" });
      chatBtn.type = "button";
      chatBtn.addEventListener("click", () => {
        const prompt =
          `我刚转写了一份录音（[[${this.selectedAudioFile?.path ?? output.transcription.fileName}]]），请帮我进一步整理：\n\n` +
          output.transcription.text;
        this.options.onSendToChat?.(prompt);
        this.close();
      });
    }

    const saveBtn = actions.createEl("button", {
      text: "保存为笔记",
      cls: "vault-agent-btn mod-cta",
    });
    saveBtn.type = "button";
    saveBtn.addEventListener("click", async () => {
      const notePath = normalizeVaultPath(output.proposedNotePath);
      const approved =
        this.settings.agent.writeApprovalMode === "auto_all" ||
        (await promptActionApproval(this.app, {
          title: "保存转写笔记",
          actionLabel: "新建",
          path: notePath,
          summary: `创建语音转写总结笔记（${output.proposedNoteContent.length} 字符）`,
          afterSnippet: output.proposedNoteContent.slice(0, 1800),
          destructive: false,
        }));

      if (!approved) return;

      try {
        const parent = getParentFolder(notePath);
        if (parent) {
          await ensureFolderExists(this.app, parent);
        }
        const created = await this.app.vault.create(notePath, output.proposedNoteContent);
        new Notice(`已保存笔记：${created.path}`);
        const leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(created);
        this.close();
      } catch (err) {
        new Notice(`保存笔记失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  private async startRecording(): Promise<void> {
    this.errorText = "";
    this.pipelineOutput = null;
    try {
      await this.recorder.start({
        onDuration: (sec) => {
          if (this.timerEl) {
            this.timerEl.setText(formatDuration(sec));
          }
        },
        onLevel: (level) => {
          if (this.levelFillEl) {
            this.levelFillEl.style.width = `${Math.round(level * 100)}%`;
          }
        },
      });
      this.statusText = "正在录音…";
      this.render();
    } catch (err) {
      this.errorText = err instanceof Error ? err.message : String(err);
      this.render();
    }
  }

  private async stopAndProcessRecording(): Promise<void> {
    this.isBusy = true;
    this.errorText = "";
    this.statusText = "正在保存录音到知识库...";
    this.render();

    try {
      const recorded = await this.recorder.stop();
      const savedFile = await saveRecordingToVault(
        this.app,
        this.settings.audio.recordingsFolder,
        recorded
      );
      this.selectedAudioFile = savedFile;
      new Notice(`录音已保存：${savedFile.path}`);
      await this.runPipelineForFile(savedFile);
    } catch (err) {
      this.isBusy = false;
      this.statusText = "";
      this.errorText = err instanceof Error ? err.message : String(err);
      this.render();
    }
  }

  private async runPipelineForFile(file: TFile): Promise<void> {
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;

    this.selectedAudioFile = file;
    this.isBusy = true;
    this.errorText = "";
    this.pipelineOutput = null;
    this.statusText = `正在处理：${file.name}`;
    this.render();

    try {
      const output = await transcribeAndOptionallySummarize(
        this.app,
        this.settings,
        file,
        {
          engine: this.engine,
          mode: this.mode,
          autoSummarize: this.autoSummarize,
          signal: controller.signal,
          onProgress: (msg) => {
            this.statusText = msg;
            const statusNode = this.contentEl.querySelector(".vault-agent-audio-status");
            if (statusNode) statusNode.setText(msg);
          },
        }
      );
      this.pipelineOutput = output;
      this.statusText = "转写完成！你可以预览、复制、发送到对话或保存为笔记。";
    } catch (err) {
      this.statusText = "";
      this.errorText = err instanceof Error ? err.message : String(err);
    } finally {
      this.isBusy = false;
      this.render();
    }
  }
}
