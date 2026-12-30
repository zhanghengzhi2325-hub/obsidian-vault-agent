import { GeminiChatProvider, transcribeWithGemini } from "./gemini";
import { OpenAICompatibleProvider, transcribeWithOpenAI } from "./openai";
import type {
  ChatProvider,
  GeminiTranscribeMode,
  PluginSettings,
  ProviderKind,
  TranscriptionResult,
} from "../types";

export function createChatProvider(settings: PluginSettings): ChatProvider {
  if (settings.activeProvider === "gemini") {
    return new GeminiChatProvider(settings.gemini, settings.network);
  }
  return new OpenAICompatibleProvider(settings.openai, settings.network);
}

export function resolveTranscriptionProvider(settings: PluginSettings): ProviderKind {
  const pref = settings.audio.transcriptionProvider;
  if (pref === "gemini") return "gemini";
  if (pref === "openai-compatible") return "openai-compatible";
  // Auto mode prefers Gemini native transcription if a Gemini key is configured.
  if (settings.gemini.apiKey.trim()) return "gemini";
  if ((settings.openai.audioApiKey || settings.openai.apiKey).trim()) {
    return "openai-compatible";
  }
  return "gemini";
}

export async function transcribeAudioWithSettings(
  settings: PluginSettings,
  audioBuffer: ArrayBuffer,
  fileName: string,
  mimeType: string | undefined,
  options: {
    mode?: GeminiTranscribeMode;
    signal?: AbortSignal;
    onProgress?: (status: string) => void;
  } = {}
): Promise<TranscriptionResult> {
  const provider = resolveTranscriptionProvider(settings);
  if (provider === "gemini") {
    return transcribeWithGemini(settings.gemini, audioBuffer, fileName, mimeType, options);
  }
  const firstLang = settings.gemini.transcribeLanguages
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)[0];
  return transcribeWithOpenAI(settings.openai, audioBuffer, fileName, mimeType, {
    language: firstLang ? firstLang.split("-")[0] : undefined,
    prompt: settings.gemini.customVocabulary || undefined,
    onProgress: options.onProgress,
  });
}

export function getActiveModelLabel(settings: PluginSettings): string {
  if (settings.activeProvider === "gemini") {
    return `Gemini · ${settings.gemini.model || "gemini-helium"}`;
  }
  return `OpenAI 兼容 · ${settings.openai.model || "gpt-4.1-mini"}`;
}
