import { executeVaultTool, getAllToolDefinitions, type ApprovalHandler } from "../tools";
import type { VaultToolContext } from "../tools/vault-tools";
import type {
  ChatMessage,
  ChatProvider,
  PluginSettings,
  ToolCallRecord,
} from "../types";

export function makeId(prefix = "msg"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export interface AgentLoopCallbacks {
  onAssistantStart?: (message: ChatMessage) => void;
  onTextDelta?: (messageId: string, fullText: string) => void;
  onThinkingDelta?: (messageId: string, fullThinking: string) => void;
  onToolRecordUpdate?: (messageId: string, records: ToolCallRecord[]) => void;
  onAssistantComplete?: (message: ChatMessage) => void;
  onFallbackNotice?: (notice: string) => void;
  onRequestApproval: ApprovalHandler;
}

export interface AgentLoopResult {
  newMessages: ChatMessage[];
  hitIterationLimit: boolean;
  aborted: boolean;
}

export async function runAgentLoop(params: {
  provider: ChatProvider;
  toolContext: VaultToolContext;
  history: ChatMessage[];
  systemInstruction: string;
  settings: PluginSettings;
  signal?: AbortSignal;
  callbacks: AgentLoopCallbacks;
}): Promise<AgentLoopResult> {
  const { provider, toolContext, systemInstruction, settings, signal, callbacks } = params;
  const maxIterations = Math.max(1, settings.agent.maxToolIterations || 10);
  const tools = getAllToolDefinitions();
  const workingHistory: ChatMessage[] = [...params.history];
  const newMessages: ChatMessage[] = [];
  let hitIterationLimit = false;
  let aborted = false;

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }

    const assistantMsg: ChatMessage = {
      id: makeId("asst"),
      role: "assistant",
      content: "",
      thinking: "",
      providerKind: provider.kind,
      timestamp: Date.now(),
    };
    callbacks.onAssistantStart?.(assistantMsg);

    let fullText = "";
    let fullThinking = "";

    const turnResult = await provider.runTurn({
      messages: workingHistory,
      systemInstruction,
      tools,
      signal,
      callbacks: {
        onTextDelta: (delta) => {
          fullText += delta;
          assistantMsg.content = fullText;
          callbacks.onTextDelta?.(assistantMsg.id, fullText);
        },
        onThinkingDelta: (delta) => {
          fullThinking += delta;
          assistantMsg.thinking = fullThinking;
          callbacks.onThinkingDelta?.(assistantMsg.id, fullThinking);
        },
        onFallbackNotice: (notice) => {
          callbacks.onFallbackNotice?.(notice);
        },
      },
    });

    assistantMsg.content = turnResult.content;
    assistantMsg.thinking = turnResult.thinking;
    assistantMsg.toolCalls = turnResult.toolCalls.length > 0 ? turnResult.toolCalls : undefined;
    assistantMsg.geminiRawSteps = turnResult.rawSteps;
    assistantMsg.usage = turnResult.usage;

    workingHistory.push(assistantMsg);
    newMessages.push(assistantMsg);

    if (turnResult.toolCalls.length === 0) {
      callbacks.onAssistantComplete?.(assistantMsg);
      return { newMessages, hitIterationLimit: false, aborted: false };
    }

    const records: ToolCallRecord[] = turnResult.toolCalls.map((tc) => ({
      id: tc.id,
      name: tc.name,
      arguments: tc.arguments,
      status: "running",
    }));
    assistantMsg.toolRecords = records;
    callbacks.onToolRecordUpdate?.(assistantMsg.id, [...records]);

    for (let i = 0; i < turnResult.toolCalls.length; i++) {
      if (signal?.aborted) {
        aborted = true;
        break;
      }

      const tc = turnResult.toolCalls[i];
      const rec = records[i];

      const outcome = await executeVaultTool(
        { ...toolContext, signal },
        tc,
        async (pendingAction) => {
          rec.status = "awaiting_approval";
          callbacks.onToolRecordUpdate?.(assistantMsg.id, [...records]);
          const approved = await callbacks.onRequestApproval(pendingAction);
          rec.status = approved ? "approved" : "rejected";
          callbacks.onToolRecordUpdate?.(assistantMsg.id, [...records]);
          return approved;
        }
      );

      rec.status = outcome.status;
      rec.isError = outcome.isError;
      rec.resultSummary = outcome.resultSummary;
      callbacks.onToolRecordUpdate?.(assistantMsg.id, [...records]);

      const toolMsg: ChatMessage = {
        id: makeId("tool"),
        role: "tool",
        toolCallId: tc.id,
        toolName: tc.name,
        content: outcome.content,
        isError: outcome.isError,
        timestamp: Date.now(),
      };
      workingHistory.push(toolMsg);
      newMessages.push(toolMsg);
    }

    callbacks.onAssistantComplete?.(assistantMsg);

    if (aborted) {
      return { newMessages, hitIterationLimit: false, aborted: true };
    }

    if (iteration === maxIterations - 1) {
      hitIterationLimit = true;
    }
  }

  if (hitIterationLimit) {
    const noticeMsg: ChatMessage = {
      id: makeId("asst"),
      role: "assistant",
      content: `已达到单次对话最大工具调用步数（${maxIterations} 步）。如需要继续处理，请发送「继续」。`,
      providerKind: provider.kind,
      timestamp: Date.now(),
    };
    callbacks.onAssistantStart?.(noticeMsg);
    callbacks.onAssistantComplete?.(noticeMsg);
    newMessages.push(noticeMsg);
  }

  return { newMessages, hitIterationLimit, aborted };
}
