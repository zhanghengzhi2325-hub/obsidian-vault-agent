import {
  GeminiChatProvider,
  normalizeGeminiLanguageCodes,
  transcribeWithGemini,
  transcribeWithGeminiMultimodal,
} from "./gemini";
import { OpenAICompatibleProvider, transcribeWithOpenAI } from "./openai";
import type {
  ChatProvider,
  GeminiTranscribeMode,
  PluginSettings,
  TranscriptionResult,
} from "../types";

export type TranscriptionEngine =
  | "gemini-multimodal"
  | "gemini-transcribe"
  | "openai-compatible";

export function createChatProvider(settings: PluginSettings): ChatProvider {
  if (settings.activeProvider === "gemini") {
    return new GeminiChatProvider(settings.gemini, settings.network);
  }
  return new OpenAICompatibleProvider(settings.openai, settings.network);
}

export function resolveTranscriptionEngine(
  settings: PluginSettings,
  override?: TranscriptionEngine
): TranscriptionEngine {
  if (override) return override;
  const pref = settings.audio.transcriptionProvider;
  if (pref === "gemini-multimodal") return "gemini-multimodal";
  if (pref === "gemini") return "gemini-transcribe";
  if (pref === "openai-compatible") return "openai-compatible";
  // Auto mode prefers Gemini multimodal for best Chinese & code-switching accuracy.
  if (settings.gemini.apiKey.trim()) return "gemini-multimodal";
  if ((settings.openai.audioApiKey || settings.openai.apiKey).trim()) {
    return "openai-compatible";
  }
  return "gemini-multimodal";
}

function mapCodeToOpenAILanguage(code?: string): string | undefined {
  if (!code) return undefined;
  const lower = code.trim().toLowerCase();
  if (!lower || lower === "auto" || lower === "自动") return undefined;
  if (lower.startsWith("cmn") || lower.startsWith("zh") || lower.startsWith("yue")) {
    return "zh";
  }
  return code.split("-")[0];
}

export async function transcribeAudioWithSettings(
  settings: PluginSettings,
  audioBuffer: ArrayBuffer,
  fileName: string,
  mimeType: string | undefined,
  options: {
    engine?: TranscriptionEngine;
    mode?: GeminiTranscribeMode;
    signal?: AbortSignal;
    onProgress?: (status: string) => void;
  } = {}
): Promise<TranscriptionResult> {
  const engine = resolveTranscriptionEngine(settings, options.engine);
  if (engine === "gemini-multimodal") {
    return transcribeWithGeminiMultimodal(
      settings.gemini,
      audioBuffer,
      fileName,
      mimeType,
      options
    );
  }
  if (engine === "gemini-transcribe") {
    return transcribeWithGemini(
      settings.gemini,
      audioBuffer,
      fileName,
      mimeType,
      options
    );
  }
  const normalizedLangs = normalizeGeminiLanguageCodes(
    settings.gemini.transcribeLanguages
  );
  return transcribeWithOpenAI(
    settings.openai,
    audioBuffer,
    fileName,
    mimeType,
    {
      language: mapCodeToOpenAILanguage(normalizedLangs[0]),
      prompt: settings.gemini.customVocabulary || undefined,
      onProgress: options.onProgress,
    }
  );
}

export function getActiveModelLabel(settings: PluginSettings): string {
  if (settings.activeProvider === "gemini") {
    return `Gemini · ${settings.gemini.model || "gemini-helium"}`;
  }
  return `OpenAI 兼容 · ${settings.openai.model || "gpt-4.1-mini"}`;
}
