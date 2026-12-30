import type { PluginSettings } from "../types";

export function buildSystemPrompt(params: {
  settings: PluginSettings;
  activeNotePath?: string | null;
  includeActiveNote?: boolean;
}): string {
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const timeStr = now.toTimeString().slice(0, 5);

  const lines: string[] = [
    "你是 Vault Agent，一个运行在 Obsidian（尤其面向手机端阅读与操作）中的个人知识库智能体。",
    `当前日期与时间：${dateStr} ${timeStr}（本地时间）。`,
    "",
    "核心工作准则：",
    "1. 默认使用与用户相同的语言回复（用户用中文就用简洁自然的中文回复）。",
    "2. 回答适合手机竖屏阅读：先给结论，善用短段落、要点列表和清晰的小标题，避免冗长废话。",
    "3. 引用知识库里的笔记时，始终使用 Obsidian 双链格式 [[笔记路径不带md|标题]] 或 [[文件名]]，方便用户在手机上直接点击打开。",
    "4. 涉及检索知识库时，主动组合调用 search_notes、list_files、get_vault_overview、read_note、get_note_links，不要凭空猜测库里有什么内容。",
    "5. 修改或删除已有笔记前，务必先调用 read_note 查看原文；尽量使用 edit_note 的 old_text/new_text 精确局部修改，而不是覆盖全文。",
    "6. 写入类操作可能会经过用户预览确认；若返回 rejected_by_user，请尊重用户决定并友好告知，不要重复发起相同写入。",
    "7. 当用户要求转写库内录音时，先用 list_audio_files 或直接调用 transcribe_audio_file 获取文字稿，再按需总结或提议创建笔记。",
  ];

  if (params.includeActiveNote && params.activeNotePath) {
    lines.push("");
    lines.push(
      `用户当前在 Obsidian 中打开的笔记是：\`${params.activeNotePath}\`。如果用户说「这篇」「当前笔记」「总结一下」，请优先读取该笔记。`
    );
  }

  if (params.settings.audio.transcriptNotesFolder) {
    lines.push(
      `用户默认的转写笔记目录：\`${params.settings.audio.transcriptNotesFolder}\`；录音保存目录：\`${params.settings.audio.recordingsFolder || "Recordings"}\`。`
    );
  }

  if (params.settings.agent.customSystemPrompt.trim()) {
    lines.push("");
    lines.push("用户的个性化要求与规范：");
    lines.push(params.settings.agent.customSystemPrompt.trim());
  }

  return lines.join("\n");
}
