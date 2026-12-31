# Vault Agent（Obsidian 手机端智能体插件）

专为 **iOS / Android 手机端**（同时兼容桌面端）设计的 Obsidian 第三方智能体插件。

## 核心能力

- **双通道 API 接入**：
  - **Gemini 原生 API**（Interactions API `/v1/interactions` + 思考摘要 + `gemini-transcribe-1` `/v1beta/interactions` 原生语音转写）
  - **OpenAI 兼容接口**（一键预设 OpenAI、DeepSeek、OpenRouter、SiliconFlow，或任意中转站 / OneAPI；音频支持 `/audio/transcriptions`）
- **全库直答模式（类 NotebookLM 体验 · 语义向量 + 中文模糊混合检索）**：
  - 提问时自动并行执行**语义向量检索**（`gemini-embedding-001` / `gemini-embedding-2` 或 OpenAI 兼容 `/embeddings`，本地增量缓存）与**中文模糊检索**（二元切词、中英混排/空格容错、标题模糊子序列），通过 RRF 融合排序
  - 默认以**精简结论**结构回答（**核心结论 → 精简分析 → 参考来源**），也可一键切换「深度分析」；回答下方附带可点击的参考来源胶囊，直达原笔记
  - 支持未建索引时自动无缝降级为纯模糊检索，点击顶部「建立语义索引」或在设置页/命令面板「同步知识库语义索引」即可增量同步
  - 标签（含 frontmatter tags）、YAML 属性、最近修改天数过滤（按 40 篇分片异步让出主线程，不卡手机 UI）
  - 双链关系查询（出链 + 反向链接），回答中引用 `[[笔记]]` 可直接点击跳转
- **安全可控的知识库管理**：
  - 查/读工具自动执行
  - 默认策略下，所有写入操作（新建、追加、修改、更新属性、移动/重命名、移入回收站）都会先展示预览并等待你点击**确认执行**（支持在设置中调整）
- **一键录音 & 库内录音转写**：
  - 插件内一键录音（自动适配 iOS `audio/mp4` 和 Android `audio/webm;codecs=opus`），先保存到知识库再转写
  - 支持转写知识库里已有录音（`.m4a`、`.mp3`、`.wav`、`.webm`、`.ogg`、`.aac`、`.flac`、`.opus`），也可长按文件菜单选择「Vault Agent：转写并总结录音」
  - 转写后可选自动提炼核心摘要、关键要点、待办事项（`- [ ]`）与标签，折叠保留完整原文
  - Gemini 大于 15 MB 的音频自动走 Files API 分片/断点上传，大于 40 MB 自动后台轮询

## 本地构建

```bash
cd /home/antigravity/obsidian-vault-agent
npm install
npm run typecheck
npm run build
npm test
```

构建完成后会生成以下插件发布文件：
- `main.js`
- `manifest.json`
- `styles.css`

## 安装到手机端 Obsidian

### 方式一：通过同步目录安装（推荐）
1. 在你的 Obsidian 知识库目录（桌面端）下新建文件夹：
   `.obsidian/plugins/vault-agent/`
2. 将 `main.js`、`manifest.json`、`styles.css` 复制到该目录。
3. 通过 Obsidian Sync / iCloud / Syncthing / Git 同步到手机。
4. 打开手机端 Obsidian → **设置 → 第三方插件** → 关闭安全模式 → 启用 **Vault Agent**。

### 方式二：使用 BRAT 插件安装
将本目录推送到你的 GitHub 仓库（在 Release 中附上 `main.js`、`manifest.json`、`styles.css`），即可在手机端用 BRAT 添加安装并随时更新。

## 配置说明

1. 进入 **设置 → Vault Agent**。
2. 选择 **Gemini 原生 API** 并填入 Google AI Studio API Key（默认推荐模型 `gemini-helium`，转写模型 `gemini-transcribe-1`）；或切换至 **OpenAI 兼容接口** 并点快速预设。
3. 点击 **测试连接** 确认可用。
4. **手机端网络 / CORS 提示**：
   - 插件默认通过 `fetch` 启用实时流式输出；若中转站未开启 CORS，插件会自动回退到 Obsidian 内置 `requestUrl`。
   - 你也可以在设置中直接开启「强制使用 requestUrl（绕过 CORS）」。
5. **手机麦克风权限提示**：
   - 首次点击「一键录音」时，请允许 Obsidian 使用麦克风；若曾拒绝权限，需在 iOS/Android 系统设置中重新开启。
   - 如受系统限制无法直接录音，可继续使用系统录音机录制并放入知识库，再通过「转写库内录音」或文件长按菜单处理。
