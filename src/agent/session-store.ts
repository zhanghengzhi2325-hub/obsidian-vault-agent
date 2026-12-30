import type { ChatMessage, ChatSession } from "../types";
import { makeId } from "./agent-loop";

const MAX_SESSIONS = 20;
const MAX_MESSAGES_PER_SESSION = 80;
const MAX_TOOL_CONTENT_CHARS = 3000;

export function createEmptySession(): ChatSession {
  const now = Date.now();
  return {
    id: makeId("sess"),
    title: "新对话",
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

export function deriveSessionTitle(messages: ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.content.trim());
  if (!firstUser) return "新对话";
  const singleLine = firstUser.content.replace(/\s+/g, " ").trim();
  return singleLine.length > 26 ? `${singleLine.slice(0, 26)}…` : singleLine;
}

function sanitizeMessageForStorage(msg: ChatMessage): ChatMessage {
  // Trim oversized tool outputs so mobile data.json stays compact and fast to load.
  const copy: ChatMessage = { ...msg };
  if (copy.role === "tool" && copy.content.length > MAX_TOOL_CONTENT_CHARS) {
    copy.content = `${copy.content.slice(0, MAX_TOOL_CONTENT_CHARS)}…(已省略)`;
  }
  // Drop raw Gemini steps containing huge binary payloads; keep compact text/thought/call steps.
  if (copy.geminiRawSteps) {
    delete copy.geminiRawSteps;
  }
  return copy;
}

export function upsertSession(
  sessions: ChatSession[],
  session: ChatSession
): ChatSession[] {
  const trimmedMessages = session.messages
    .slice(-MAX_MESSAGES_PER_SESSION)
    .map(sanitizeMessageForStorage);
  const updated: ChatSession = {
    ...session,
    title: session.title === "新对话" ? deriveSessionTitle(trimmedMessages) : session.title,
    updatedAt: Date.now(),
    messages: trimmedMessages,
  };

  const filtered = sessions.filter((s) => s.id !== updated.id);
  return [updated, ...filtered]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SESSIONS);
}

export function deleteSession(
  sessions: ChatSession[],
  sessionId: string
): ChatSession[] {
  return sessions.filter((s) => s.id !== sessionId);
}
