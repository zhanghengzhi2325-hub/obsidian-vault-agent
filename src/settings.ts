import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import { createChatProvider } from "./providers";
import type { VaultVectorStore } from "./rag/vector-store";
import {
  GEMINI_PRESET_MODELS,
  OPENAI_PRESETS,
  type AnswerStyle,
  type EmbeddingProviderMode,
  type GeminiThinkingLevel,
  type GeminiTranscribeMode,
  type PluginSettings,
  type ProviderKind,
  type TranscriptionProviderMode,
  type WriteApprovalMode,
} from "./types";

export interface SettingsHost {
  settings: PluginSettings;
  vectorStore?: VaultVectorStore;
  saveSettings(): Promise<void>;
  onSettingsChanged?(): void;
}

export class VaultAgentSettingTab extends PluginSettingTab {
  constructor(app: App, plugin: SettingsHost & { manifest: { id: string } }) {
    // PluginSettingTab expects a Plugin instance; VaultAgentPlugin matches this shape.
    super(app, plugin as never);
    this.host = plugin;
  }

  private readonly host: SettingsHost;

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("vault-agent-settings");

    const s = this.host.settings;

    containerEl.createEl("h2", { text: "Vault Agent 智能体设置" });
    containerEl.createEl("p", {
      text: "专为手机端与桌面端设计的 Obsidian 智能体插件：支持 Gemini 原生 API 与 OpenAI 兼容接口。",
      cls: "vault-agent-settings-desc",
    });

    // Section 1: Provider selection & credentials
    containerEl.createEl("h3", { text: "1. 模型服务商" });

    new Setting(containerEl)
      .setName("当前对话服务商")
      .setDesc("Gemini 原生接口支持 Interactions API 长上下文、思考摘要和原生录音转写；OpenAI 兼容接口可接入 DeepSeek、OpenRouter、中转站等。")
      .addDropdown((dd) => {
        dd.addOption("gemini", "Gemini 原生 API")
          .addOption("openai-compatible", "OpenAI 兼容接口")
          .setValue(s.activeProvider)
          .onChange(async (val) => {
            s.activeProvider = val as ProviderKind;
            await this.persist();
            this.display();
          });
      });

    if (s.activeProvider === "gemini") {
      this.renderGeminiSettings(containerEl, s);
    } else {
      this.renderOpenAISettings(containerEl, s);
    }

    new Setting(containerEl)
      .setName("测试当前模型连接")
      .setDesc("发送一条极简测试消息以验证 API Key、地址和模型名是否可用。")
      .addButton((btn) => {
        btn.setButtonText("测试连接").onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("测试中...");
          try {
            const provider = createChatProvider(s);
            const res = await provider.runTurn({
              messages: [
                {
                  id: "test",
                  role: "user",
                  content: "Reply with OK only.",
                  timestamp: Date.now(),
                },
              ],
              systemInstruction: "You are a connectivity test. Reply with OK.",
              tools: [],
            });
            new Notice(`连接成功（${provider.model}）：${res.content.slice(0, 60) || "OK"}`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            new Notice(`连接失败：${msg}`, 8000);
          } finally {
            btn.setDisabled(false);
            btn.setButtonText("测试连接");
          }
        });
      });

    // Section 2: Knowledge-Base Q&A & Semantic Index (RAG)
    containerEl.createEl("h3", { text: "2. 知识库问答与语义索引（RAG）" });

    new Setting(containerEl)
      .setName("默认开启「全库直答模式」")
      .setDesc("开启后，提问时会自动执行语义向量 + 中文模糊混合检索，并优先基于你的知识库综合精简作答。")
      .addToggle((toggle) => {
        toggle.setValue(s.rag.kbQaModeByDefault).onChange(async (val) => {
          s.rag.kbQaModeByDefault = val;
          await this.persist();
        });
      });

    new Setting(containerEl)
      .setName("默认回答风格")
      .setDesc("精简结论适合手机竖屏快速阅读（核心结论 → 精简分析 → 参考来源）。")
      .addDropdown((dd) => {
        dd.addOption("concise", "精简结论（推荐 · 手机最易读）")
          .addOption("detailed", "深度展开分析")
          .setValue(s.rag.answerStyle)
          .onChange(async (val) => {
            s.rag.answerStyle = val as AnswerStyle;
            await this.persist();
          });
      });

    if (this.host.vectorStore) {
      const store = this.host.vectorStore;
      const formatStats = () => {
        const st = store.getStats();
        const extra = st.staleFilesCount > 0 ? ` · 待更新 ${st.staleFilesCount} 篇` : " · 已最新";
        return `已索引 ${st.indexedFiles} / ${st.totalMarkdownFiles} 篇笔记（${st.totalChunks} 个片段）${st.totalChunks > 0 ? extra : ""}`;
      };

      const indexSetting = new Setting(containerEl)
        .setName("语义向量索引状态")
        .setDesc(formatStats());

      const refreshDesc = () => {
        indexSetting.setDesc(formatStats());
        this.host.onSettingsChanged?.();
      };

      indexSetting.addButton((btn) => {
        btn.setButtonText("立即增量同步索引").setCta().onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("同步中...");
          try {
            const res = await store.syncIncremental(s, {
              onProgress: (_done, _total, status) => {
                indexSetting.setDesc(status);
              },
            });
            new Notice(
              `语义索引同步完成：更新 ${res.addedOrUpdatedFiles} 篇，移除 ${res.removedFiles} 篇，共 ${res.totalIndexedFiles} 篇（${res.totalChunks} 片段）`,
              5000
            );
          } catch (err) {
            new Notice(`索引同步失败：${err instanceof Error ? err.message : String(err)}`, 8000);
          } finally {
            btn.setDisabled(false);
            btn.setButtonText("立即增量同步索引");
            refreshDesc();
          }
        });
      });

      indexSetting.addButton((btn) => {
        btn.setButtonText("重建全部索引").onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("重建中...");
          try {
            const res = await store.syncIncremental(s, {
              forceRebuild: true,
              onProgress: (_done, _total, status) => {
                indexSetting.setDesc(status);
              },
            });
            new Notice(
              `语义索引已重建：共 ${res.totalIndexedFiles} 篇（${res.totalChunks} 片段）`,
              5000
            );
          } catch (err) {
            new Notice(`重建索引失败：${err instanceof Error ? err.message : String(err)}`, 8000);
          } finally {
            btn.setDisabled(false);
            btn.setButtonText("重建全部索引");
            refreshDesc();
          }
        });
      });

      indexSetting.addButton((btn) => {
        btn.setButtonText("清空索引").onClick(async () => {
          btn.setDisabled(true);
          try {
            await store.clear();
            new Notice("已清空本地语义索引");
          } catch (err) {
            new Notice(`清空失败：${err instanceof Error ? err.message : String(err)}`, 8000);
          } finally {
            btn.setDisabled(false);
            refreshDesc();
          }
        });
      });
    }

    new Setting(containerEl)
      .setName("向量模型服务商")
      .setDesc("自动模式优先使用 Gemini API Key 生成中文语义向量；未填 Gemini Key 时回退到 OpenAI 兼容 /embeddings。")
      .addDropdown((dd) => {
        dd.addOption("auto", "自动选择（推荐 · 优先 Gemini）")
          .addOption("gemini", "Gemini Embedding")
          .addOption("openai-compatible", "OpenAI 兼容（/embeddings）")
          .setValue(s.rag.embeddingProvider)
          .onChange(async (val) => {
            s.rag.embeddingProvider = val as EmbeddingProviderMode;
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("Gemini Embedding 模型")
      .setDesc("默认 gemini-embedding-001（支持批量向量化与任务类型优化）；也可填 gemini-embedding-2。")
      .addText((text) => {
        text
          .setPlaceholder("gemini-embedding-001")
          .setValue(s.rag.geminiEmbeddingModel)
          .onChange(async (val) => {
            s.rag.geminiEmbeddingModel = val.trim() || "gemini-embedding-001";
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("向量维度")
      .setDesc("768 维体积小、手机加载快且精度优秀；切换维度后下次同步会自动重建索引。")
      .addDropdown((dd) => {
        dd.addOption("768", "768（推荐 · 手机省空间）")
          .addOption("1536", "1536（平衡）")
          .addOption("3072", "3072（最高精度）")
          .setValue(String(s.rag.embeddingDimensions))
          .onChange(async (val) => {
            const parsed = Number(val);
            s.rag.embeddingDimensions = parsed === 1536 || parsed === 3072 ? parsed : 768;
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("OpenAI 兼容 Embedding 模型（可选）")
      .setDesc("例如 text-embedding-3-small、BAAI/bge-m3 等。")
      .addText((text) => {
        text
          .setPlaceholder("text-embedding-3-small")
          .setValue(s.rag.openaiEmbeddingModel)
          .onChange(async (val) => {
            s.rag.openaiEmbeddingModel = val.trim() || "text-embedding-3-small";
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("独立向量 Base URL（可选）")
      .setDesc("留空则复用 OpenAI 兼容对话 Base URL。")
      .addText((text) => {
        text
          .setPlaceholder("留空则复用对话 Base URL")
          .setValue(s.rag.openaiEmbeddingBaseUrl)
          .onChange(async (val) => {
            s.rag.openaiEmbeddingBaseUrl = val.trim();
            await this.persist();
          });
      });

    this.addSecretSetting(
      containerEl,
      "独立向量 API Key（可选）",
      "留空则复用 OpenAI 兼容对话 API Key。",
      s.rag.openaiEmbeddingApiKey,
      "留空则复用对话 Key",
      async (val) => {
        s.rag.openaiEmbeddingApiKey = val.trim();
        await this.persist();
      }
    );

    // Section 3: Audio & Transcription
    containerEl.createEl("h3", { text: "3. 录音与转写" });

    new Setting(containerEl)
      .setName("转写服务商")
      .setDesc("自动模式优先使用 Gemini 多模态高精度转写（中文/中英混说最准）；若需长录音低成本快速转写，可切到 Gemini Transcribe 1。")
      .addDropdown((dd) => {
        dd.addOption("auto", "自动选择（推荐 · 优先 Gemini 多模态高精度）")
          .addOption("gemini-multimodal", "Gemini 多模态高精度（中文/中英混说最准）")
          .addOption("gemini", "Gemini Transcribe 1（专用快速语音模型，超长录音省钱）")
          .addOption("openai-compatible", "OpenAI 兼容（/audio/transcriptions）")
          .setValue(s.audio.transcriptionProvider)
          .onChange(async (val) => {
            s.audio.transcriptionProvider = val as TranscriptionProviderMode;
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("多模态转写模型（可选）")
      .setDesc("使用「Gemini 多模态高精度」引擎时的模型 ID；留空则跟随当前 Gemini 对话模型。")
      .addText((text) => {
        text
          .setPlaceholder("留空则跟随当前 Gemini 对话模型")
          .setValue(s.gemini.multimodalTranscribeModel)
          .onChange(async (val) => {
            s.gemini.multimodalTranscribeModel = val.trim();
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("Gemini 专用转写模型")
      .setDesc("仅在选择「Gemini Transcribe 1」引擎时使用（默认 gemini-transcribe-1，走 v1beta 接口）。")
      .addText((text) => {
        text
          .setPlaceholder("gemini-transcribe-1")
          .setValue(s.gemini.transcribeModel)
          .onChange(async (val) => {
            s.gemini.transcribeModel = val.trim() || "gemini-transcribe-1";
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("默认转写模式")
      .setDesc("智能润色会去除口语停顿并自动排版；逐字+说话人适合会议录音区分发言人。")
      .addDropdown((dd) => {
        dd.addOption("smart", "智能润色（推荐）")
          .addOption("verbatim", "逐字稿")
          .addOption("verbatim_diarize", "逐字稿 + 区分说话人")
          .setValue(s.gemini.transcribeMode)
          .onChange(async (val) => {
            s.gemini.transcribeMode = val as GeminiTranscribeMode;
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("语言提示（可选）")
      .setDesc("简体中文为 cmn-Hans-CN（填 zh-CN 会自动转换）；填 auto 开启自动检测；中英混说可填 cmn-Hans-CN,en-US。")
      .addText((text) => {
        text
          .setPlaceholder("cmn-Hans-CN")
          .setValue(s.gemini.transcribeLanguages)
          .onChange(async (val) => {
            s.gemini.transcribeLanguages = val;
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("热词 / 专有名词表（可选）")
      .setDesc("用逗号或换行分隔，提高专业术语、人名、产品名识别准确度。")
      .addTextArea((ta) => {
        ta.setPlaceholder("Obsidian, Gemini, 知识库")
          .setValue(s.gemini.customVocabulary)
          .onChange(async (val) => {
            s.gemini.customVocabulary = val;
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("录音文件保存目录")
      .setDesc("插件内一键录音后保存到库中的文件夹。")
      .addText((text) => {
        text
          .setPlaceholder("Recordings")
          .setValue(s.audio.recordingsFolder)
          .onChange(async (val) => {
            s.audio.recordingsFolder = val.trim();
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("转写笔记保存目录")
      .setDesc("生成转写与总结笔记时的默认目标目录。")
      .addText((text) => {
        text
          .setPlaceholder("Voice Notes")
          .setValue(s.audio.transcriptNotesFolder)
          .onChange(async (val) => {
            s.audio.transcriptNotesFolder = val.trim();
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("转写后自动生成摘要")
      .setDesc("开启后，转写完成会自动调用当前对话模型提炼摘要、要点和待办事项。")
      .addToggle((toggle) => {
        toggle.setValue(s.audio.autoSummarizeAfterTranscribe).onChange(async (val) => {
          s.audio.autoSummarizeAfterTranscribe = val;
          await this.persist();
        });
      });

    // Section 4: Agent & Safety
    containerEl.createEl("h3", { text: "4. 智能体与写入安全" });

    new Setting(containerEl)
      .setName("知识库写入确认策略")
      .setDesc("搜索与读取始终自动执行；修改知识库前建议保留预览确认，避免误改。")
      .addDropdown((dd) => {
        dd.addOption("confirm_all_writes", "所有新建/修改/移动/删除前均确认（推荐）")
          .addOption("confirm_destructive_only", "仅修改全文、移动、删除前确认")
          .addOption("auto_all", "全自动执行（无需确认）")
          .setValue(s.agent.writeApprovalMode)
          .onChange(async (val) => {
            s.agent.writeApprovalMode = val as WriteApprovalMode;
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("最大工具调用轮数")
      .setDesc("单次提问中智能体最多连续执行多少步工具操作（默认 10）。")
      .addSlider((slider) => {
        slider
          .setLimits(3, 20, 1)
          .setValue(s.agent.maxToolIterations)
          .setDynamicTooltip()
          .onChange(async (val) => {
            s.agent.maxToolIterations = val;
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("默认附带当前笔记上下文")
      .setDesc("在对话提示中告知智能体你当前打开的笔记路径，方便直接说「总结这篇」。")
      .addToggle((toggle) => {
        toggle.setValue(s.agent.includeActiveNoteByDefault).onChange(async (val) => {
          s.agent.includeActiveNoteByDefault = val;
          await this.persist();
        });
      });

    new Setting(containerEl)
      .setName("自定义系统提示词（可选）")
      .setDesc("可补充你的笔记命名规范、标签习惯或常用目录。")
      .addTextArea((ta) => {
        ta.setPlaceholder("例如：我的日记在 Daily/ 目录，待办统一放在 #todo 标签下。")
          .setValue(s.agent.customSystemPrompt)
          .onChange(async (val) => {
            s.agent.customSystemPrompt = val;
            await this.persist();
          });
      });

    // Section 5: Network & Mobile Compatibility
    containerEl.createEl("h3", { text: "5. 手机网络兼容" });

    new Setting(containerEl)
      .setName("启用流式输出")
      .setDesc("通过 fetch 实时逐字显示回复；若接口不支持 CORS，插件会自动回退到 Obsidian 内置 requestUrl。")
      .addToggle((toggle) => {
        toggle.setValue(s.network.enableStreaming).onChange(async (val) => {
          s.network.enableStreaming = val;
          await this.persist();
        });
      });

    new Setting(containerEl)
      .setName("强制使用 requestUrl（绕过 CORS）")
      .setDesc("如果自定义中转站在手机上总是报网络/CORS 错误，可开启此项（将关闭流式逐字输出）。")
      .addToggle((toggle) => {
        toggle.setValue(s.network.forceRequestUrl).onChange(async (val) => {
          s.network.forceRequestUrl = val;
          await this.persist();
        });
      });
  }

  private renderGeminiSettings(containerEl: HTMLElement, s: PluginSettings): void {
    this.addSecretSetting(
      containerEl,
      "Gemini API Key",
      "在 Google AI Studio 创建的 API Key，仅保存在本地插件配置中。",
      s.gemini.apiKey,
      "AIza...",
      async (val) => {
        s.gemini.apiKey = val.trim();
        await this.persist();
      }
    );

    new Setting(containerEl)
      .setName("Gemini 模型")
      .setDesc("推荐使用 gemini-helium 作为日常默认模型。")
      .addDropdown((dd) => {
        const isPreset = GEMINI_PRESET_MODELS.some((m) => m.id === s.gemini.model);
        for (const preset of GEMINI_PRESET_MODELS) {
          dd.addOption(preset.id, preset.label);
        }
        if (!isPreset) {
          dd.addOption(s.gemini.model, `自定义：${s.gemini.model}`);
        }
        dd.setValue(s.gemini.model).onChange(async (val) => {
          s.gemini.model = val;
          await this.persist();
          this.display();
        });
      });

    new Setting(containerEl)
      .setName("自定义 Gemini 模型 ID（可选）")
      .setDesc("可直接覆盖上方选择，填写任意新版 Gemini 模型名。")
      .addText((text) => {
        text
          .setPlaceholder("gemini-helium")
          .setValue(s.gemini.model)
          .onChange(async (val) => {
            s.gemini.model = val.trim() || "gemini-helium";
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("思考深度（thinking_level）")
      .setDesc("按模型自动兼容不支持的档位。")
      .addDropdown((dd) => {
        dd.addOption("default", "默认")
          .addOption("minimal", "极简（仅 Helium / Flash-Lite）")
          .addOption("low", "低")
          .addOption("medium", "中")
          .addOption("high", "高")
          .addOption("xhigh", "超高")
          .setValue(s.gemini.thinkingLevel)
          .onChange(async (val) => {
            s.gemini.thinkingLevel = val as GeminiThinkingLevel;
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("显示思考摘要")
      .setDesc("在对话气泡中以可折叠块展示模型的推理摘要。")
      .addToggle((toggle) => {
        toggle.setValue(s.gemini.showThinking).onChange(async (val) => {
          s.gemini.showThinking = val;
          await this.persist();
        });
      });

    new Setting(containerEl)
      .setName("Gemini Base URL")
      .setDesc("默认官方地址，如有反向代理可修改此处（勿带 /v1 后缀）。")
      .addText((text) => {
        text
          .setPlaceholder("https://generativelanguage.googleapis.com")
          .setValue(s.gemini.baseUrl)
          .onChange(async (val) => {
            s.gemini.baseUrl = val.trim() || "https://generativelanguage.googleapis.com";
            await this.persist();
          });
      });
  }

  private renderOpenAISettings(containerEl: HTMLElement, s: PluginSettings): void {
    const presetRow = containerEl.createDiv({ cls: "vault-agent-preset-row" });
    presetRow.createSpan({ text: "快速预设：", cls: "vault-agent-preset-label" });
    for (const preset of OPENAI_PRESETS) {
      const btn = presetRow.createEl("button", {
        text: preset.label,
        cls: "vault-agent-chip",
      });
      btn.type = "button";
      btn.addEventListener("click", async () => {
        s.openai.baseUrl = preset.baseUrl;
        s.openai.model = preset.model;
        if (preset.audioModel) {
          s.openai.audioModel = preset.audioModel;
        }
        await this.persist();
        this.display();
      });
    }

    this.addSecretSetting(
      containerEl,
      "API Key",
      "OpenAI 兼容服务商的密钥。",
      s.openai.apiKey,
      "sk-...",
      async (val) => {
        s.openai.apiKey = val.trim();
        await this.persist();
      }
    );

    new Setting(containerEl)
      .setName("Base URL")
      .setDesc("通常以 /v1 结尾，例如 https://api.deepseek.com/v1")
      .addText((text) => {
        text
          .setPlaceholder("https://api.openai.com/v1")
          .setValue(s.openai.baseUrl)
          .onChange(async (val) => {
            s.openai.baseUrl = val.trim();
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("对话模型名")
      .setDesc("必须支持 Function Calling / Tools 以完整操作知识库。")
      .addText((text) => {
        text
          .setPlaceholder("gpt-4.1-mini")
          .setValue(s.openai.model)
          .onChange(async (val) => {
            s.openai.model = val.trim();
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("音频转写模型名（OpenAI 兼容）")
      .setDesc("例如 whisper-1、FunAudioLLM/SenseVoiceSmall 等。")
      .addText((text) => {
        text
          .setPlaceholder("whisper-1")
          .setValue(s.openai.audioModel)
          .onChange(async (val) => {
            s.openai.audioModel = val.trim() || "whisper-1";
            await this.persist();
          });
      });

    new Setting(containerEl)
      .setName("独立音频 Base URL（可选）")
      .setDesc("如 DeepSeek 无音频接口，可在此单独填写支持 /audio/transcriptions 的地址；留空则复用对话 Base URL。")
      .addText((text) => {
        text
          .setPlaceholder("留空则复用上方 Base URL")
          .setValue(s.openai.audioBaseUrl)
          .onChange(async (val) => {
            s.openai.audioBaseUrl = val.trim();
            await this.persist();
          });
      });

    this.addSecretSetting(
      containerEl,
      "独立音频 API Key（可选）",
      "留空则复用上方对话 API Key。",
      s.openai.audioApiKey,
      "留空则复用上方 Key",
      async (val) => {
        s.openai.audioApiKey = val.trim();
        await this.persist();
      }
    );
  }

  private addSecretSetting(
    containerEl: HTMLElement,
    name: string,
    desc: string,
    initialValue: string,
    placeholder: string,
    onChange: (value: string) => Promise<void>
  ): void {
    let inputEl: HTMLInputElement | null = null;
    new Setting(containerEl)
      .setName(name)
      .setDesc(desc)
      .addText((text) => {
        inputEl = text.inputEl;
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "off";
        text.setPlaceholder(placeholder).setValue(initialValue).onChange(onChange);
      })
      .addExtraButton((btn) => {
        btn
          .setIcon("eye")
          .setTooltip("显示/隐藏密钥")
          .onClick(() => {
            if (!inputEl) return;
            const reveal = inputEl.type === "password";
            inputEl.type = reveal ? "text" : "password";
            btn.setIcon(reveal ? "eye-off" : "eye");
          });
      });
  }

  private async persist(): Promise<void> {
    await this.host.saveSettings();
    this.host.onSettingsChanged?.();
  }
}
