import type { App, TFile } from "obsidian";
import {
  createChatProvider,
  transcribeAudioWithSettings,
  type TranscriptionEngine,
} from "../providers";
import { ensureFolderExists } from "../tools/vault-tools";
import {
  normalizeVaultPath,
  sanitizeFileName,
} from "../tools/path-utils";
import type { GeminiTranscribeMode, PluginSettings, TranscriptionResult } from "../types";
import type { RecordedAudio } from "./recorder";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatTimestampForFile(date = new Date()): string {
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  );
}

export function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${pad2(m)}:${pad2(s)}`;
}

export async function saveRecordingToVault(
  app: App,
  recordingsFolder: string,
  recorded: RecordedAudio
): Promise<TFile> {
  const folder = normalizeVaultPath(recordingsFolder || "Recordings");
  if (folder) {
    await ensureFolderExists(app, folder);
  }
  const stamp = formatTimestampForFile();
  const baseName = `录音-${stamp}.${recorded.extension}`;
  const path = folder ? `${folder}/${baseName}` : baseName;
  return app.vault.createBinary(path, recorded.buffer);
}

export interface PipelineOutput {
  transcription: TranscriptionResult;
  summaryText: string;
  suggestedTitle: string;
  proposedNotePath: string;
  proposedNoteContent: string;
}

function extractSuggestedTitle(summary: string, fallbackBase: string): string {
  const match = summary.match(/(?:^|\n)(?:#+\s*|标题[建议]*[:：]\s*\**)(.+?)(?:\**)?$/m);
  if (match) {
    const candidate = sanitizeFileName(match[1].replace(/[#*`]/g, ""));
    if (candidate.length >= 2 && candidate.length <= 50) {
      return candidate;
    }
  }
  return sanitizeFileName(fallbackBase) || `语音笔记-${formatTimestampForFile()}`;
}

export async function transcribeAndOptionallySummarize(
  app: App,
  settings: PluginSettings,
  audioFile: TFile,
  options: {
    engine?: TranscriptionEngine;
    mode?: GeminiTranscribeMode;
    autoSummarize?: boolean;
    signal?: AbortSignal;
    onProgress?: (status: string) => void;
  } = {}
): Promise<PipelineOutput> {
  options.onProgress?.("正在读取录音文件...");
  const buffer = await app.vault.readBinary(audioFile);

  const transcription = await transcribeAudioWithSettings(
    settings,
    buffer,
    audioFile.name,
    undefined,
    {
      engine: options.engine,
      mode: options.mode,
      signal: options.signal,
      onProgress: options.onProgress,
    }
  );

  let summaryText = "";
  const shouldSummarize =
    options.autoSummarize ?? settings.audio.autoSummarizeAfterTranscribe;

  if (shouldSummarize && transcription.text.trim()) {
    options.onProgress?.("正在用 AI 提炼摘要与待办...");
    try {
      const provider = createChatProvider(settings);
      const summaryTurn = await provider.runTurn({
        messages: [
          {
            id: "sum_req",
            role: "user",
            content:
              `请根据以下语音转写内容，输出适合手机快速阅读的结构化笔记（Markdown 格式，不要包裹代码块）：\n` +
              `第一行写「标题建议：简短标题（不超过20字）」\n` +
              `随后包含：\n` +
              `## 核心摘要\n（2-4 句话概括重点）\n` +
              `## 关键要点\n（条目列表）\n` +
              `## 待办事项\n（如无明显待办可写「无」；如有请用 - [ ] 语法）\n` +
              `## 标签建议\n（1-3 个 #标签）\n\n` +
              `---\n转写原文：\n${transcription.text.slice(0, 60000)}`,
            timestamp: Date.now(),
          },
        ],
        systemInstruction: "你是一位精炼的语音笔记整理助手，擅长把口语转写整理为清晰的 Obsidian 笔记。",
        tools: [],
        signal: options.signal,
      });
      summaryText = summaryTurn.content.trim();
    } catch (err) {
      summaryText = `（自动摘要失败：${err instanceof Error ? err.message : String(err)}）`;
    }
  }

  const nowIso = new Date().toISOString().slice(0, 16).replace("T", " ");
  const dateStamp = new Date().toISOString().slice(0, 10);
  const suggestedTitle = summaryText
    ? extractSuggestedTitle(summaryText, audioFile.basename)
    : sanitizeFileName(audioFile.basename) || `语音笔记-${formatTimestampForFile()}`;

  const notesFolder = normalizeVaultPath(settings.audio.transcriptNotesFolder || "Voice Notes");
  const basePath = `${dateStamp} ${suggestedTitle}.md`;
  let proposedNotePath = notesFolder ? `${notesFolder}/${basePath}` : basePath;
  if (app.vault.getAbstractFileByPath(proposedNotePath)) {
    const suffix = formatTimestampForFile().slice(9);
    const uniqueName = `${dateStamp} ${suggestedTitle}-${suffix}.md`;
    proposedNotePath = notesFolder ? `${notesFolder}/${uniqueName}` : uniqueName;
  }

  const noteLines: string[] = [
    "---",
    `created: "${nowIso}"`,
    `source_audio: "[[${audioFile.path}]]"`,
    `transcribe_model: "${transcription.model}"`,
    "tags:",
    "  - voice-note",
    "---",
    "",
    `# ${suggestedTitle}`,
    "",
    `![[${audioFile.path}]]`,
    "",
  ];

  if (summaryText) {
    noteLines.push(summaryText, "");
  }

  noteLines.push("> [!note]- 完整转写原文");
  if (transcription.text) {
    for (const line of transcription.text.split(/\r?\n/)) {
      noteLines.push(`> ${line}`);
    }
  } else {
    noteLines.push("> （未识别到有效语音内容）");
  }
  noteLines.push("");

  return {
    transcription,
    summaryText,
    suggestedTitle,
    proposedNotePath,
    proposedNoteContent: noteLines.join("\n"),
  };
}
