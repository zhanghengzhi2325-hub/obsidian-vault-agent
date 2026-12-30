import type { PendingToolAction, ToolCall, ToolDefinition, WriteApprovalMode } from "../types";
import { VAULT_TOOL_MAP, VAULT_TOOLS, type VaultToolContext } from "./vault-tools";

export type ApprovalHandler = (action: PendingToolAction) => Promise<boolean>;

export interface ToolExecutionOutcome {
  content: string;
  isError: boolean;
  status: "done" | "error" | "rejected";
  resultSummary: string;
}

export function getAllToolDefinitions(): ToolDefinition[] {
  return VAULT_TOOLS.map((t) => t.definition);
}

export function needsApproval(
  mode: WriteApprovalMode,
  kind: "read" | "write",
  destructive?: boolean
): boolean {
  if (kind === "read") return false;
  if (mode === "auto_all") return false;
  if (mode === "confirm_destructive_only") {
    return Boolean(destructive);
  }
  return true;
}

function summarizeResult(result: unknown): string {
  if (result && typeof result === "object") {
    const obj = result as Record<string, unknown>;
    if (Array.isArray(obj.results)) {
      return `匹配 ${obj.totalMatched ?? obj.results.length} 条，返回 ${obj.results.length} 条`;
    }
    if (Array.isArray(obj.files)) {
      return `共 ${obj.total ?? obj.files.length} 个文件`;
    }
    if (typeof obj.transcript === "string") {
      return `转写完成（${obj.transcript.length} 字）`;
    }
    if (obj.ok === true && typeof obj.path === "string") {
      return `已执行：${obj.path}`;
    }
    if (obj.ok === true && typeof obj.to === "string") {
      return `已移动至：${obj.to}`;
    }
    if (obj.ok === true && typeof obj.deleted_to_trash === "string") {
      return `已移入回收站：${obj.deleted_to_trash}`;
    }
  }
  const str = JSON.stringify(result);
  return str.length > 90 ? `${str.slice(0, 90)}…` : str;
}

export async function executeVaultTool(
  ctx: VaultToolContext,
  call: ToolCall,
  requestApproval?: ApprovalHandler
): Promise<ToolExecutionOutcome> {
  const tool = VAULT_TOOL_MAP.get(call.name);
  if (!tool) {
    return {
      content: JSON.stringify({ error: `未知工具：${call.name}` }),
      isError: true,
      status: "error",
      resultSummary: `未知工具：${call.name}`,
    };
  }

  try {
    const requireConfirm = needsApproval(
      ctx.settings.agent.writeApprovalMode,
      tool.definition.kind,
      tool.definition.destructive
    );

    if (requireConfirm) {
      if (!requestApproval) {
        return {
          content: JSON.stringify({
            ok: false,
            rejected_by_user: true,
            message: "当前环境无法弹出写入确认框，已阻止修改。",
          }),
          isError: false,
          status: "rejected",
          resultSummary: "无确认通道，已跳过",
        };
      }

      const preview = tool.buildPreview
        ? await tool.buildPreview(ctx, call.arguments)
        : {
            title: `执行 ${tool.definition.name}`,
            actionLabel: "写入",
            path: String(call.arguments.path ?? ""),
            summary: JSON.stringify(call.arguments).slice(0, 200),
            destructive: Boolean(tool.definition.destructive),
          };

      const approved = await requestApproval({
        id: call.id,
        toolName: call.name,
        arguments: call.arguments,
        preview,
      });

      if (!approved) {
        return {
          content: JSON.stringify({
            ok: false,
            rejected_by_user: true,
            message: "用户拒绝了此次修改操作。请尊重用户决定，不要重复发起相同修改。",
          }),
          isError: false,
          status: "rejected",
          resultSummary: "用户已拒绝",
        };
      }
    }

    const result = await tool.execute(ctx, call.arguments);
    return {
      content: JSON.stringify(result),
      isError: false,
      status: "done",
      resultSummary: summarizeResult(result),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: JSON.stringify({ ok: false, error: msg }),
      isError: true,
      status: "error",
      resultSummary: `失败：${msg.slice(0, 80)}`,
    };
  }
}
