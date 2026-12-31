export type ProviderKind = "gemini" | "openai-compatible";

export type WriteApprovalMode =
  | "confirm_all_writes"
  | "confirm_destructive_only"
  | "auto_all";

export type GeminiThinkingLevel =
  | "default"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

export type TranscriptionProviderMode =
  | "auto"
  | "gemini-multimodal"
  | "gemini"
  | "openai-compatible";

export type GeminiTranscribeMode = "smart" | "verbatim" | "verbatim_diarize";

export interface GeminiSettings {
  apiKey: string;
  baseUrl: string;
  model: string;
  thinkingLevel: GeminiThinkingLevel;
  showThinking: boolean;
  transcribeModel: string;
  multimodalTranscribeModel: string;
  transcribeMode: GeminiTranscribeMode;
  transcribeLanguages: string;
  customVocabulary: string;
}

export interface OpenAICompatibleSettings {
  apiKey: string;
  baseUrl: string;
  model: string;
  audioBaseUrl: string;
  audioApiKey: string;
  audioModel: string;
}

export interface NetworkSettings {
  enableStreaming: boolean;
  forceRequestUrl: boolean;
  timeoutMs: number;
}

export interface AgentSettings {
  writeApprovalMode: WriteApprovalMode;
  maxToolIterations: number;
  customSystemPrompt: string;
  includeActiveNoteByDefault: boolean;
  defaultSummaryFolder: string;
}

export interface AudioSettings {
  transcriptionProvider: TranscriptionProviderMode;
  recordingsFolder: string;
  transcriptNotesFolder: string;
  autoSummarizeAfterTranscribe: boolean;
}

export type AnswerStyle = "concise" | "detailed";

export type EmbeddingProviderMode = "auto" | "gemini" | "openai-compatible";

export interface RagSettings {
  kbQaModeByDefault: boolean;
  answerStyle: AnswerStyle;
  embeddingProvider: EmbeddingProviderMode;
  geminiEmbeddingModel: string;
  embeddingDimensions: number;
  openaiEmbeddingModel: string;
  openaiEmbeddingBaseUrl: string;
  openaiEmbeddingApiKey: string;
}

export interface RetrievedSource {
  path: string;
  title: string;
  matchType: "semantic" | "fuzzy" | "hybrid";
}

export interface PluginSettings {
  activeProvider: ProviderKind;
  gemini: GeminiSettings;
  openai: OpenAICompatibleSettings;
  network: NetworkSettings;
  agent: AgentSettings;
  audio: AudioSettings;
  rag: RagSettings;
}

export const GEMINI_PRESET_MODELS: Array<{ id: string; label: string }> = [
  { id: "gemini-helium", label: "Gemini Helium（推荐默认 · 快速均衡）" },
  { id: "gemini-4-neon", label: "Gemini 4 Neon（强推理 · 极速）" },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon（深度推理 · 旗舰）" },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen（稳定备用）" },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite（超快 · 低成本）" },
];

export const OPENAI_PRESETS: Array<{
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  audioModel?: string;
}> = [
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    audioModel: "whisper-1",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "openai/gpt-4.1-mini",
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen2.5-72B-Instruct",
    audioModel: "FunAudioLLM/SenseVoiceSmall",
  },
];

export const DEFAULT_SETTINGS: PluginSettings = {
  activeProvider: "gemini",
  gemini: {
    apiKey: "",
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "gemini-helium",
    thinkingLevel: "default",
    showThinking: true,
    transcribeModel: "gemini-transcribe-1",
    multimodalTranscribeModel: "",
    transcribeMode: "smart",
    transcribeLanguages: "cmn-Hans-CN",
    customVocabulary: "",
  },
  openai: {
    apiKey: "",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    audioBaseUrl: "",
    audioApiKey: "",
    audioModel: "whisper-1",
  },
  network: {
    enableStreaming: true,
    forceRequestUrl: false,
    timeoutMs: 120000,
  },
  agent: {
    writeApprovalMode: "confirm_all_writes",
    maxToolIterations: 10,
    customSystemPrompt: "",
    includeActiveNoteByDefault: true,
    defaultSummaryFolder: "",
  },
  audio: {
    transcriptionProvider: "auto",
    recordingsFolder: "Recordings",
    transcriptNotesFolder: "Voice Notes",
    autoSummarizeAfterTranscribe: true,
  },
  rag: {
    kbQaModeByDefault: true,
    answerStyle: "concise",
    embeddingProvider: "auto",
    geminiEmbeddingModel: "gemini-embedding-001",
    embeddingDimensions: 768,
    openaiEmbeddingModel: "text-embedding-3-small",
    openaiEmbeddingBaseUrl: "",
    openaiEmbeddingApiKey: "",
  },
};

export interface JsonSchemaProperty {
  type?: string;
  description?: string;
  enum?: string[];
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean | JsonSchemaProperty;
}

export interface ToolDefinition {
  name: string;
  description: string;
  kind: "read" | "write";
  destructive?: boolean;
  parameters: {
    type: "object";
    properties: Record<string, JsonSchemaProperty>;
    required?: string[];
  };
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: "running" | "awaiting_approval" | "approved" | "rejected" | "done" | "error";
  resultSummary?: string;
  isError?: boolean;
}

export interface ActionPreview {
  title: string;
  actionLabel: string;
  path: string;
  summary: string;
  beforeSnippet?: string;
  afterSnippet?: string;
  destructive: boolean;
}

export interface PendingToolAction {
  id: string;
  toolName: string;
  arguments: Record<string, unknown>;
  preview: ActionPreview;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  thinking?: string;
  toolCalls?: ToolCall[];
  toolRecords?: ToolCallRecord[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  /** Verbatim Gemini Interactions steps returned by the model for stateless continuity. */
  geminiRawSteps?: Record<string, unknown>[];
  retrievedSources?: RetrievedSource[];
  providerKind?: ProviderKind;
  timestamp: number;
  usage?: TokenUsage;
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

export interface PluginPersistedData {
  settings?: Partial<PluginSettings> & {
    gemini?: Partial<GeminiSettings>;
    openai?: Partial<OpenAICompatibleSettings>;
    network?: Partial<NetworkSettings>;
    agent?: Partial<AgentSettings>;
    audio?: Partial<AudioSettings>;
    rag?: Partial<RagSettings>;
  };
  sessions?: ChatSession[];
  activeSessionId?: string;
}

export interface ChatTurnResult {
  content: string;
  thinking?: string;
  toolCalls: ToolCall[];
  rawSteps?: Record<string, unknown>[];
  providerKind: ProviderKind;
  usage?: TokenUsage;
  usedFallback?: boolean;
}

export interface StreamCallbacks {
  onTextDelta?: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
  onFallbackNotice?: (reason: string) => void;
}

export interface ChatProvider {
  readonly kind: ProviderKind;
  readonly model: string;
  runTurn(params: {
    messages: ChatMessage[];
    systemInstruction: string;
    tools: ToolDefinition[];
    signal?: AbortSignal;
    callbacks?: StreamCallbacks;
  }): Promise<ChatTurnResult>;
}

export interface TranscriptionResult {
  text: string;
  provider: ProviderKind;
  model: string;
  fileName: string;
}

export function mergeSettings(
  saved?: PluginPersistedData["settings"]
): PluginSettings {
  return {
    activeProvider: saved?.activeProvider ?? DEFAULT_SETTINGS.activeProvider,
    gemini: {
      ...DEFAULT_SETTINGS.gemini,
      ...(saved?.gemini ?? {}),
    },
    openai: {
      ...DEFAULT_SETTINGS.openai,
      ...(saved?.openai ?? {}),
    },
    network: {
      ...DEFAULT_SETTINGS.network,
      ...(saved?.network ?? {}),
    },
    agent: {
      ...DEFAULT_SETTINGS.agent,
      ...(saved?.agent ?? {}),
    },
    audio: {
      ...DEFAULT_SETTINGS.audio,
      ...(saved?.audio ?? {}),
    },
    rag: {
      ...DEFAULT_SETTINGS.rag,
      ...(saved?.rag ?? {}),
    },
  };
}
