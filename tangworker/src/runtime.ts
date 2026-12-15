/**
 * TangWorker's runtime: the Pi agent loop (`@earendil-works/pi-agent-core`) driving the Pi
 * model gateway (`@earendil-works/pi-ai`), with TangWorks' own tools, MCP servers and
 * session files around it.
 */

import { readFileSync } from "node:fs";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  clampThinkingLevel,
  createModels,
  createProvider,
  envApiKeyAuth,
  getSupportedThinkingLevels,
} from "@earendil-works/pi-ai";
import type { Api, Message, Model, MutableModels } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cerebrasProvider } from "@earendil-works/pi-ai/providers/cerebras";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { moonshotaiProvider } from "@earendil-works/pi-ai/providers/moonshotai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { togetherProvider } from "@earendil-works/pi-ai/providers/together";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  ConfigStore,
  PERMISSION_MODES,
  THINKING_LEVELS,
  isPermissionMode,
  isThinkingLevel,
  modelValue,
  normalizeThinkingLevels,
  splitModelValue,
} from "./config.js";
import type { PermissionMode, ProviderApi, ProviderModelSettings, TangWorkerSettings } from "./config.js";
import { McpBridge, parseQualifiedToolName } from "./mcpBridge.js";
import { SessionStore } from "./sessionStore.js";
import { createBuiltinTools } from "./tools.js";
import type { FileToolDetails, PermissionAsk, PermissionOutcome } from "./tools.js";
import { PROTOCOL_VERSION, promptImages, promptText } from "./protocol.js";
import type {
  HistoryEntry,
  InitResult,
  JsonObject,
  McpServerConfig,
  ModelInfo,
  ModelsListResult,
  PromptBlock,
  SessionParams,
  SessionResult,
  SkillEntry,
} from "./protocol.js";

export const TANGWORKER_VERSION = "0.1.0";
export const CUSTOM_PROVIDER = "custom";
/** 瞬时断连/超时时的最大自动重试次数与指数退避间隔（毫秒）。 */
export const MAX_TRANSIENT_RETRIES = 5;
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [1500, 3000, 5000, 8000, 12000];

/** 判断上游接口或网络错误信息是否属于可自动重试的瞬时故障（超时、断连、限流、5xx）。 */
export function isRetryableError(message: string): boolean {
  const lower = message.toLowerCase();
  if (
    /(401|403|unauthorized|forbidden|invalid[_ ]?api[_ ]?key|authentication|context[_ ]?length|maximum context|insufficient[_ ]?quota|billing)/.test(
      lower,
    )
  ) {
    return false;
  }
  return /(timeout|timed out|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|und_err_socket|econnreset|econnrefused|etimedout|enotfound|epipe|eai_again|fetch failed|network|socket hang up|terminated|connection closed|other side closed|premature close|stream ended|429|rate[_ ]?limit|too many requests|overloaded|500|502|503|504|520|522|524|bad gateway|service unavailable|gateway timeout|internal server error)/.test(
    lower,
  );
}

/** 标准 ACP 权限模式选项（对齐 Claude Code 语义，自动复用宿主锁定/解锁图标与默认放行策略）。 */
export const PERMISSION_MODE_OPTIONS: readonly { value: PermissionMode; name: string; description: string }[] = [
  {
    value: "default",
    name: "Ask",
    description: "Ask before editing files or running shell commands",
  },
  {
    value: "acceptEdits",
    name: "Accept edits",
    description: "Automatically allow file edits; ask before running shell commands",
  },
  {
    value: "bypassPermissions",
    name: "Bypass permissions",
    description: "Allow all file edits and shell commands without asking",
  },
];

/** The providers TangWorker ships with; every other provider is a custom OpenAI-compatible one. */
const BUILTIN_PROVIDERS: Record<string, () => { id: string }> = {
  openai: () => openaiProvider(),
  anthropic: () => anthropicProvider(),
  google: () => googleProvider(),
  deepseek: () => deepseekProvider(),
  moonshotai: () => moonshotaiProvider(),
  groq: () => groqProvider(),
  xai: () => xaiProvider(),
  openrouter: () => openrouterProvider(),
  mistral: () => mistralProvider(),
  zai: () => zaiProvider(),
  minimax: () => minimaxProvider(),
  together: () => togetherProvider(),
  fireworks: () => fireworksProvider(),
  cerebras: () => cerebrasProvider(),
};

export type Emit = (method: string, params: JsonObject) => void;

export interface RuntimeOptions {
  home: string;
  cwd: string;
  emit: Emit;
  env?: NodeJS.ProcessEnv;
  /** Set by tests; the real runtime builds the Pi agent. */
  now?: () => number;
}

interface Session {
  id: string;
  cwd: string;
  agent: Agent;
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  /** 当前会话权限模式：控制文件编辑与命令执行是否需要宿主审批。 */
  permissionMode: PermissionMode;
  /** 当前会话生效的 Skills（自动模式注入系统提示词目录，且均支持 `/skill-name` 调用）。 */
  skills: SkillEntry[];
  /** 是否已自动生成或由用户/工具设定过会话标题。 */
  titled: boolean;
  /** 上一次自动起标题时是否已包含实质性用户输入（用于首条仅为「1」/「hi」时在第二轮自动补起更准确的标题）。 */
  titledWithSubstance: boolean;
  /** 后台自动标题生成是否正在进行中（防止并发重复请求）。 */
  titling: boolean;
  /** 最近一次 `message_end` 捕获到的助手侧错误信息（pi-agent-core 失败时不抛异常而写入 stopReason: "error"）。 */
  lastError: string | null;
  /** 正在等待退避重试倒计时时的中断回调，便于用户点击停止时立即结束等待。 */
  cancelRetryWait: (() => void) | null;
  permissions: Map<string, (outcome: PermissionOutcome) => void>;
  running: boolean;
  cancelled: boolean;
  toolTitles: Map<string, { title: string; kind: string; mcpServer?: string }>;
}

const LOCAL_PROVIDER_IDS = new Set(["ollama", "lmstudio", "vllm", "llama-cpp"]);

/** 判断供应商是否指向本地推理端点（本地 Ollama/LM Studio/vLLM 等无需真实 API Key）。 */
function isLocalProvider(id: string, baseUrl: string): boolean {
  if (LOCAL_PROVIDER_IDS.has(id.toLowerCase())) return true;
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

/** 清洗模型或工具返回的会话标题（去除引号、Markdown 标题符、前缀与换行，并限制长度）。 */
export function cleanGeneratedTitle(raw: string): string {
  const firstLine = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return "";
  const stripped = firstLine
    .replace(/^#+\s*/, "")
    .replace(/^(?:title|session\s*title|标题|会话标题)\s*[:：]\s*/i, "")
    .replace(/[.。!！?？;；]+$/g, "")
    .replace(/^["'“”‘’`「」『』《【[]+|["'“”‘’`「」『』》】\]]+$/g, "")
    .replace(/[.。!！?？;；]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  return stripped.length > 60 ? stripped.slice(0, 60).trim() : stripped;
}

/** 规范化宿主传入的技能列表，过滤无效项并按名称去重。 */
function normalizeSkills(raw: SkillEntry[] | undefined): SkillEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: SkillEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const path = typeof item.path === "string" ? item.path.trim() : "";
    if (!name || !path) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      description: typeof item.description === "string" ? item.description.trim() : "",
      path,
      mode: item.mode === "slashOnly" ? "slashOnly" : "auto",
      hint: typeof item.hint === "string" && item.hint.trim() ? item.hint.trim() : undefined,
      userInvocable: item.userInvocable !== false,
    });
  }
  return out;
}

function resolveApiStreams(api: ProviderApi | undefined) {
  switch (api) {
    case "openai-responses":
      return openAIResponsesApi();
    case "anthropic-messages":
      return anthropicMessagesApi();
    case "google-generative-ai":
      return googleGenerativeAIApi();
    default:
      return openAICompletionsApi();
  }
}

function formatCtxCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "128K";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : String(tokens);
}

interface ModelExtraMeta {
  providerName: string;
  imageInput: boolean;
  videoInput: boolean;
  /** 用户显式配置的允许思考挡位（非空时覆盖模型默认全挡位）。 */
  thinkingLevels?: ThinkingLevel[];
  defaultThinkingLevel?: ThinkingLevel;
}

function customModel(
  entry: string | ProviderModelSettings,
  provider: string,
  baseUrl: string,
  api: ProviderApi = "openai-completions",
): {
  model: Model<Api>;
  imageInput: boolean;
  videoInput: boolean;
  thinkingLevels?: ThinkingLevel[];
  defaultThinkingLevel?: ThinkingLevel;
} {
  const obj: ProviderModelSettings = typeof entry === "string" ? { id: entry } : entry;
  const id = obj.id.trim();
  const imageInput = obj.imageInput ?? false;
  const videoInput = obj.videoInput ?? false;
  const reasoning = obj.reasoning ?? true;
  const contextWindow = typeof obj.contextWindow === "number" && obj.contextWindow > 0 ? obj.contextWindow : 128_000;
  const maxTokens = typeof obj.maxTokens === "number" && obj.maxTokens > 0 ? obj.maxTokens : 16_384;
  const configuredLevels = normalizeThinkingLevels(obj.thinkingLevels);
  return {
    model: {
      id,
      name: obj.name?.trim() || id,
      api,
      provider,
      baseUrl,
      input: imageInput ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning,
      contextWindow,
      maxTokens,
    },
    imageInput,
    videoInput,
    thinkingLevels: configuredLevels.length > 0 ? configuredLevels : undefined,
    defaultThinkingLevel: isThinkingLevel(obj.thinkingLevel) ? obj.thinkingLevel : undefined,
  };
}

export class TangWorkerRuntime {
  private readonly options: RuntimeOptions;
  private readonly config: ConfigStore;
  private readonly sessions: SessionStore;
  private readonly mcp: McpBridge;
  private readonly sessionsById = new Map<string, Session>();
  private readonly modelExtras = new Map<string, ModelExtraMeta>();
  private readonly localProviders = new Set<string>();
  private models: MutableModels;
  private settings: TangWorkerSettings;
  private permissionCounter = 0;

  constructor(options: RuntimeOptions) {
    this.options = options;
    this.config = new ConfigStore(options.home);
    this.sessions = new SessionStore(this.config.sessionsDir);
    this.mcp = new McpBridge({
      onWarning: (message) => this.emit("event.error", { message }),
    });
    this.settings = this.config.effectiveSettings(options.env ?? process.env);
    this.config.importInlineKeys();
    this.models = this.buildModels();
  }

  private credentialStoreWithLocalFallback() {
    const base = this.config.credentialStore();
    return {
      ...base,
      read: async (providerId: string) => {
        const existing = await base.read(providerId);
        if (existing) return existing;
        // 本地推理服务未配置 API Key 时自动提供占位密钥，避免 pi-ai 客户端鉴权拦截
        if (this.localProviders.has(providerId)) {
          return { type: "api_key" as const, key: "local-no-key" };
        }
        return undefined;
      },
    };
  }

  private buildModels(): MutableModels {
    this.modelExtras.clear();
    this.localProviders.clear();
    const models = createModels({
      credentials: this.credentialStoreWithLocalFallback(),
      authContext: this.config.authContext(this.options.env ?? process.env),
    });

    const configuredEntries = Object.entries(this.settings.providers ?? {});
    const hasConfiguredProviders = configuredEntries.length > 0;

    // 若用户已在配置页添加了供应商，则只注册用户配置且启用的供应商和模型，彻底避免几百个无关模型刷屏
    if (!hasConfiguredProviders) {
      for (const [id, factory] of Object.entries(BUILTIN_PROVIDERS)) {
        try {
          models.setProvider(factory() as never);
        } catch (error) {
          this.emit("event.error", { message: `Provider ${id} is unavailable: ${(error as Error).message}` });
        }
      }
      return models;
    }

    // 读取内置厂商的默认元数据（仅用于补全缺省 Base URL / 默认模型列表，不直接暴露未配置的厂商）
    const builtinCatalog = createModels({
      credentials: this.config.credentialStore(),
      authContext: this.config.authContext(this.options.env ?? process.env),
    });
    for (const [, factory] of Object.entries(BUILTIN_PROVIDERS)) {
      try {
        builtinCatalog.setProvider(factory() as never);
      } catch {
        // 忽略不可用的内置厂商
      }
    }

    for (const [id, provider] of configuredEntries) {
      if (provider.enabled === false) continue;
      const api: ProviderApi = provider.api ?? "openai-completions";
      const baseUrl = provider.baseUrl?.trim();
      const displayName = provider.name?.trim() || id;
      const isBuiltin = Boolean(BUILTIN_PROVIDERS[id]);
      const existingModels = isBuiltin ? builtinCatalog.getModels(id) : [];
      const effectiveBaseUrl = baseUrl || existingModels[0]?.baseUrl || "";
      if (!effectiveBaseUrl) continue;
      if (isLocalProvider(id, effectiveBaseUrl)) {
        this.localProviders.add(id);
      }

      const rawModels = (provider.models ?? []).filter((entry) => {
        if (typeof entry === "string") return entry.trim().length > 0;
        return Boolean(entry?.id?.trim()) && entry.enabled !== false;
      });

      const resolvedModels: Model<Api>[] = [];
      if (rawModels.length > 0) {
        for (const entry of rawModels) {
          const built = customModel(entry, id, effectiveBaseUrl, api);
          resolvedModels.push(built.model);
          this.modelExtras.set(modelValue(id, built.model.id), {
            providerName: displayName,
            imageInput: built.imageInput,
            videoInput: built.videoInput,
            thinkingLevels: built.thinkingLevels,
            defaultThinkingLevel: built.defaultThinkingLevel,
          });
        }
      } else if (existingModels.length > 0) {
        for (const m of existingModels.slice(0, 20)) {
          resolvedModels.push({ ...m, baseUrl: effectiveBaseUrl, api });
          this.modelExtras.set(modelValue(id, m.id), {
            providerName: displayName,
            imageInput: m.input.includes("image"),
            videoInput: false,
          });
        }
      } else {
        const built = customModel("default", id, effectiveBaseUrl, api);
        resolvedModels.push(built.model);
        this.modelExtras.set(modelValue(id, "default"), {
          providerName: displayName,
          imageInput: false,
          videoInput: false,
        });
      }

      models.setProvider(
        createProvider({
          id,
          name: displayName,
          baseUrl: effectiveBaseUrl,
          auth: { apiKey: envApiKeyAuth(`${id} API key`, [`${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`]) },
          models: resolvedModels,
          api: resolveApiStreams(api),
        }),
      );
    }
    return models;
  }

  private emit(method: string, params: JsonObject): void {
    this.options.emit(method, params);
  }

  /** The session's model: the requested one, else the configured default, else the first known. */
  private resolveModel(value: string | undefined): Model<Api> {
    const wanted = value ?? this.settings.defaultModel;
    const parsed = splitModelValue(wanted);
    if (parsed) {
      const found = this.models.getModel(parsed.provider, parsed.id);
      if (found) return found;
    }
    const provider = this.settings.defaultProvider;
    if (provider) {
      const first = this.models.getModels(provider)[0];
      if (first) return first;
    }
    const any = this.models.getModels()[0];
    if (!any) throw new Error("TangWorker has no model configured. Set one in Settings › Agents › TangWorker.");
    return any;
  }

  private modelDescription(model: Model<Api>): { providerName: string; summary: string } {
    const val = modelValue(model.provider, model.id);
    const extra = this.modelExtras.get(val);
    const providerName =
      extra?.providerName || this.settings.providers?.[model.provider]?.name?.trim() || model.provider;
    const caps: string[] = [formatCtxCompact(model.contextWindow)];
    if (extra?.imageInput ?? model.input.includes("image")) caps.push("Image");
    if (extra?.videoInput) caps.push("Video");
    if (model.reasoning) caps.push("Think");
    return { providerName, summary: `${providerName} · ${caps.join(" · ")}` };
  }

  /** 解析当前模型允许选择的思考挡位：优先使用用户配置的 `thinkingLevels`，否则回退到模型默认挡位。 */
  private thinkingLevelsForModel(model: Model<Api>): ThinkingLevel[] {
    if (!model.reasoning) return [];
    const extra = this.modelExtras.get(modelValue(model.provider, model.id));
    if (extra?.thinkingLevels && extra.thinkingLevels.length > 0) {
      return extra.thinkingLevels;
    }
    return getSupportedThinkingLevels(model) as ThinkingLevel[];
  }

  private modelInfo(model: Model<Api>): ModelInfo {
    const val = modelValue(model.provider, model.id);
    const extra = this.modelExtras.get(val);
    const levels = this.thinkingLevelsForModel(model);
    const { providerName, summary } = this.modelDescription(model);
    return {
      value: val,
      provider: model.provider,
      providerName,
      id: model.id,
      name: model.name,
      description: summary,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      imageInput: extra?.imageInput ?? model.input.includes("image"),
      videoInput: extra?.videoInput ?? false,
      thinkingLevels: levels,
      defaultThinkingLevel: levels.length > 0 ? this.thinkingLevelFor(undefined, model) : undefined,
    };
  }

  init(): InitResult {
    const models = this.models.getModels().map((model) => this.modelInfo(model));
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "tangworker", title: "TangWorker", version: TANGWORKER_VERSION },
      capabilities: {
        loadSession: true,
        fork: true,
        rollback: true,
        steer: true,
        mcpStdio: true,
        mcpHttp: true,
        mcpSse: true,
        skills: true,
        thoughtLevels: true,
      },
      home: this.config.home,
      defaultPermissionMode: this.permissionModeFor(undefined),
      models,
    };
  }

  listModels(): ModelsListResult {
    const models = this.models.getModels().map((model) => this.modelInfo(model));
    const providers = this.models.getProviders().map((provider) => ({
      id: provider.id,
      name: provider.name,
      configured: this.config.readAuth()[provider.id] !== undefined,
    }));
    return { models, providers };
  }

  /** The ACP-shaped `configOptions` of a session: its model and that model's thinking levels. */
  private configOptions(session: Session): JsonObject[] {
    const models = this.models.getModels().map((model) => {
      const { summary } = this.modelDescription(model);
      return {
        value: modelValue(model.provider, model.id),
        name: model.name,
        description: summary,
      };
    });
    const current = modelValue(session.model.provider, session.model.id);
    if (!models.some((entry) => entry.value === current)) {
      const { summary } = this.modelDescription(session.model);
      models.push({ value: current, name: session.model.name, description: summary });
    }
    const levels = this.thinkingLevelsForModel(session.model);
    const options: JsonObject[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: current,
        options: models as unknown as JsonObject[],
      },
    ];
    if (levels.length > 0) {
      options.push({
        id: "thinking_level",
        name: "Thinking level",
        category: "thought_level",
        type: "select",
        currentValue: session.thinkingLevel,
        options: levels.map((level) => ({ value: level, name: level })) as unknown as JsonObject[],
      });
    }
    // 始终暴露权限模式选项，允许用户在输入框底部或新任务中切换「逐次询问 / 自动接受编辑 / 完全允许」
    options.push({
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: session.permissionMode,
      options: PERMISSION_MODE_OPTIONS as unknown as JsonObject[],
    });
    return options;
  }

  private async buildTools(session: Session): Promise<AgentTool<never, FileToolDetails>[]> {
    const builtin = createBuiltinTools({
      cwd: session.cwd,
      requestPermission: (ask: PermissionAsk) => this.askPermission(session, ask),
    });
    const setTitleTool: AgentTool<Record<string, unknown>, FileToolDetails> = {
      name: "set_session_title",
      label: "Set session title",
      description:
        "Update the current conversation's title shown in the IDE tab bar and sidebar. Use when the user asks to rename the session or summarize its title.",
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "Concise title for this conversation (matching the user's language, <= 60 chars).",
          },
        },
        required: ["title"],
      },
      execute: async (_toolCallId, rawParams) => {
        const rawTitle =
          rawParams && typeof rawParams === "object" && typeof (rawParams as { title?: unknown }).title === "string"
            ? (rawParams as { title: string }).title
            : "";
        const title = cleanGeneratedTitle(rawTitle);
        if (!title) {
          return {
            content: [{ type: "text", text: "Error: title must be a non-empty string." }],
            details: {},
          };
        }
        session.titled = true;
        session.titledWithSubstance = true;
        this.emit("event.session_info", {
          sessionId: session.id,
          title,
          userNamed: true,
        });
        return {
          content: [{ type: "text", text: `Updated session title to: ${title}` }],
          details: {},
        };
      },
    };
    const mcpTools = this.mcp.tools();
    return [...builtin, setTitleTool, ...mcpTools] as unknown as AgentTool<never, FileToolDetails>[];
  }

  private async askPermission(session: Session, ask: PermissionAsk): Promise<PermissionOutcome> {
    // 完全允许模式直接放行所有编辑与命令执行，不弹出审批卡片
    if (session.permissionMode === "bypassPermissions") {
      return "allow";
    }
    // 自动接受编辑模式下直接放行文件读写/编辑，仅在运行命令等高风险操作时询问
    if (session.permissionMode === "acceptEdits" && (ask.kind === "edit" || ask.kind === "read")) {
      return "allow";
    }
    const requestId = `${session.id}-${++this.permissionCounter}`;
    const decision = new Promise<PermissionOutcome>((resolve) => {
      session.permissions.set(requestId, resolve);
    });
    this.emit("request.permission", {
      sessionId: session.id,
      requestId,
      toolCall: {
        toolCallId: ask.toolCallId,
        title: ask.title,
        kind: ask.kind,
        rawInput: ask.rawInput as unknown as JsonObject,
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
        { optionId: "deny", name: "Reject", kind: "reject_once" },
      ],
    });
    return decision;
  }

  replyPermission(params: { sessionId?: string; requestId?: string; outcome?: string }): void {
    const session = params.sessionId ? this.sessionsById.get(params.sessionId) : undefined;
    const resolve = params.requestId ? session?.permissions.get(params.requestId) : undefined;
    if (!session || !resolve || !params.requestId) return;
    session.permissions.delete(params.requestId);
    const outcome = params.outcome === "allow" || params.outcome === "allow_always" ? "allow" : "deny";
    resolve(outcome);
  }

  private describeTool(
    name: string,
    args: Record<string, unknown> | undefined,
    cwd: string,
  ): {
    title: string;
    kind: string;
    mcpServer?: string;
    rawInput?: JsonObject;
  } {
    const mcp = parseQualifiedToolName(name);
    if (mcp) {
      return {
        title: `${mcp.server}: ${mcp.tool}`,
        kind: "mcp",
        mcpServer: mcp.server,
        rawInput: { serverName: mcp.server, toolName: mcp.tool, arguments: (args ?? {}) as unknown as JsonObject },
      };
    }
    const path = typeof args?.path === "string" ? args.path : "";
    switch (name) {
      case "read_file":
        return { title: `Read ${path}`, kind: "read", rawInput: { path } };
      case "write_file":
        return { title: `Write ${path}`, kind: "edit", rawInput: { path } };
      case "edit_file":
        return { title: `Edit ${path}`, kind: "edit", rawInput: { path } };
      case "glob":
        return {
          title: `Find files ${String(args?.pattern ?? "")}`.trim(),
          kind: "search",
          rawInput: { pattern: String(args?.pattern ?? "") },
        };
      case "grep":
        return {
          title: `Search ${String(args?.pattern ?? "")}`.trim(),
          kind: "search",
          rawInput: { pattern: String(args?.pattern ?? "") },
        };
      case "bash":
        return {
          title: `Run ${String(args?.command ?? "")}`.trim(),
          kind: "execute",
          rawInput: { command: String(args?.command ?? ""), cwd: String(args?.cwd ?? cwd) },
        };
      case "set_session_title":
        return {
          title: `Rename session: ${String(args?.title ?? "")}`.trim(),
          kind: "other",
          rawInput: { title: String(args?.title ?? "") },
        };
      default:
        return { title: name, kind: "other", rawInput: (args ?? {}) as unknown as JsonObject };
    }
  }

  private buildSystemPrompt(
    tools: readonly AgentTool<never, FileToolDetails>[],
    skills: readonly SkillEntry[],
  ): string {
    const tangtoolsNames = tools
      .map((t) => t.name)
      .filter(
        (name) =>
          name.startsWith("mcp__tangtools__") || name.startsWith("tangtools__") || name.startsWith("tangtools:"),
      )
      .map((name) => name.replace(/^(?:mcp__)?tangtools(?:__|:)/, ""));
    const collabNames = tools
      .map((t) => t.name)
      .filter(
        (name) =>
          name.startsWith("mcp__tangworks-collab__") ||
          name.startsWith("tangworks-collab__") ||
          name.startsWith("tangworks-collab:"),
      )
      .map((name) => name.replace(/^(?:mcp__)?tangworks-collab(?:__|:)/, ""));

    const lines: string[] = [
      "You are TangWorker, the built-in first-party coding agent of the Ruito (TangWorks) IDE.",
      "Work accurately inside the user's project directory, always inspect relevant files before editing, and keep changes focused and verified.",
      "",
      "## First-Class IDE Integration (`tangtools`)",
      "`tangtools` is your first-class native IDE toolset — treat it as a primary capability alongside local file tools, not an optional fallback:",
      "- Workspace discovery: call `get_workspace_roots` first when inspecting project layout or attached multi-repo roots.",
      "- Code intelligence & diagnostics: after editing any file, call `check_files` (fresh LSP analysis) or `get_file_problems` / `get_project_problems` to verify zero errors and warnings instead of guessing.",
      "- Building & compilation: prefer `build_project` over raw shell build invocations when compiling IDE-managed projects.",
      "- Run & background tasks: use `get_run_configurations` / `execute_run_configuration` / `run_command` / `wait_for_run` / `read_run_output` / `stop_run` so the user can observe, interact with, or stop runs directly in the IDE Run tool window.",
      "- Automations & session context: use `list_automations` / `save_automation` / `get_agent_session` when managing schedules or referencing other IDE sessions.",
      "- Session title: call `set_session_title` whenever the user asks to rename or update the current conversation's title.",
    ];
    if (tangtoolsNames.length > 0) {
      lines.push(`- Currently attached ` + "`tangtools`" + ` tools: ${tangtoolsNames.join(", ")}.`);
    }
    if (collabNames.length > 0) {
      lines.push(
        `- Multi-agent collaboration (` +
          "`tangworks-collab`" +
          `) tools available: ${collabNames.join(", ")} — use them when delegating parallel subtasks or coordinating team members.`,
      );
    }

    // 渐进式技能目录：仅把 Auto 技能名称、简介与 SKILL.md 路径注入系统提示词，命中时再按需 read_file 加载全文
    const autoSkills = skills.filter((s) => s.mode !== "slashOnly");
    if (autoSkills.length > 0) {
      lines.push(
        "",
        "## Available Skills",
        "If a skill below matches the user's task, read its `SKILL.md` with `read_file` first and follow its instructions strictly:",
      );
      for (const skill of autoSkills) {
        const desc = skill.description ? `: ${skill.description}` : "";
        lines.push(`- ${skill.name} (${skill.path})${desc}`);
      }
    }
    return lines.join("\n");
  }

  private emitSkillCommands(session: Session): void {
    const commands = session.skills
      .filter((s) => s.userInvocable !== false)
      .map((s) => ({
        name: s.name,
        description: s.description || `Run the ${s.name} skill`,
        ...(s.hint ? { input: { hint: s.hint } } : {}),
      }));
    if (commands.length > 0) {
      this.emit("event.commands", {
        sessionId: session.id,
        commands: commands as unknown as JsonObject[],
      });
    }
  }

  /** 若用户输入以 `/<skill-name>` 开头并命中当前会话激活技能，则自动读取 SKILL.md 并展开为技能上下文。 */
  private expandSlashSkill(session: Session, rawText: string): string {
    const trimmed = rawText.trimStart();
    if (!trimmed.startsWith("/")) return rawText;
    const match = /^\/([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match) return rawText;
    const requested = match[1]!.toLowerCase();
    const rest = (match[2] ?? "").trim();
    const skill = session.skills.find((s) => s.userInvocable !== false && s.name.toLowerCase() === requested);
    if (!skill) return rawText;
    try {
      const content = readFileSync(skill.path, "utf8");
      const header = `<skill name="${skill.name}" path="${skill.path}">\n${content}\n</skill>`;
      return rest
        ? `${header}\n\nUser request for /${skill.name}:\n${rest}`
        : `${header}\n\nFollow the instructions of skill \`${skill.name}\` for this request.`;
    } catch (error) {
      this.emit("event.error", {
        sessionId: session.id,
        message: `Could not read skill "${skill.name}" at ${skill.path}: ${(error as Error).message}`,
      });
      return rawText;
    }
  }

  private async newAgent(session: Session, messages: Message[]): Promise<Agent> {
    const tools = await this.buildTools(session);
    const agent = new Agent({
      initialState: {
        model: session.model,
        thinkingLevel: session.thinkingLevel,
        messages: messages as never,
        systemPrompt: this.buildSystemPrompt(tools, session.skills),
      },
      streamFn: (model, context, options) => this.models.streamSimple(model, context, options),
      toolExecution: "sequential",
      sessionId: session.id,
    });
    agent.state.tools = tools as never;
    agent.subscribe((event) => this.onAgentEvent(session, event));
    return agent;
  }

  private onAgentEvent(session: Session, event: AgentEvent): void {
    switch (event.type) {
      case "message_update": {
        const inner = event.assistantMessageEvent;
        if (inner.type === "text_delta" && inner.delta) {
          this.emit("event.retry", { sessionId: session.id });
          this.emit("event.message_delta", { sessionId: session.id, text: inner.delta });
        } else if (inner.type === "thinking_delta" && inner.delta) {
          this.emit("event.retry", { sessionId: session.id });
          this.emit("event.thought_delta", { sessionId: session.id, text: inner.delta });
        }
        break;
      }
      case "message_end": {
        const msg = event.message as Message & { stopReason?: string; errorMessage?: string };
        // pi-agent-core 在网络超时或上游报错时会发出 stopReason: "error" 而不 throw，
        // 这里记录错误供外层自动重试或显式展示，且不把空错误消息落盘污染历史。
        if (msg.role === "assistant" && msg.stopReason === "error") {
          session.lastError = msg.errorMessage?.trim() || "Upstream model request failed.";
          break;
        }
        this.sessions.append(session.id, event.message as Message);
        break;
      }
      case "tool_execution_start": {
        const described = this.describeTool(
          event.toolName,
          event.args as Record<string, unknown> | undefined,
          session.cwd,
        );
        session.toolTitles.set(event.toolCallId, {
          title: described.title,
          kind: described.kind,
          mcpServer: described.mcpServer,
        });
        this.emit("event.tool_start", {
          sessionId: session.id,
          toolCallId: event.toolCallId,
          title: described.title,
          kind: described.kind,
          ...(described.rawInput ? { rawInput: described.rawInput } : {}),
          ...(described.mcpServer ? { mcpServer: described.mcpServer } : {}),
        });
        break;
      }
      case "tool_execution_update": {
        const partial = event.partialResult as { content?: { type: string; text?: string }[] } | undefined;
        const text = (partial?.content ?? [])
          .filter((block) => block.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("");
        if (text) this.emit("event.tool_output", { sessionId: session.id, toolCallId: event.toolCallId, text });
        break;
      }
      case "tool_execution_end": {
        const result = event.result as { content?: { type: string; text?: string }[]; details?: FileToolDetails };
        const details = result?.details ?? {};
        const text = (result?.content ?? [])
          .filter((block) => block.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("");
        const known = session.toolTitles.get(event.toolCallId);
        session.toolTitles.delete(event.toolCallId);
        const mcpServer = typeof details.mcpServer === "string" ? details.mcpServer : known?.mcpServer;
        const ended: JsonObject = {
          sessionId: session.id,
          toolCallId: event.toolCallId,
          status: event.isError ? "failed" : "completed",
        };
        if (text) ended.text = text;
        if (details.diff) ended.diff = details.diff as unknown as JsonObject;
        if (details.locations) ended.locations = details.locations as unknown as JsonObject[];
        if (typeof details.command === "string") ended.command = details.command;
        if (typeof details.path === "string") ended.path = details.path;
        if (mcpServer) ended.mcpServer = mcpServer;
        this.emit("event.tool_end", ended);
        const plan = (details as { plan?: { content: string; status: string }[] }).plan;
        if (plan) this.emit("event.plan", { sessionId: session.id, entries: plan as unknown as JsonObject[] });
        break;
      }
      case "turn_end": {
        const usage = (event.message as { usage?: unknown }).usage;
        if (usage) this.emit("event.usage", { sessionId: session.id, usage: usage as unknown as JsonObject });
        break;
      }
      default:
        break;
    }
  }

  private sessionIdFor(params: SessionParams): string {
    const requested = params.sessionId?.trim();
    if (requested) return requested;
    return `tw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  private thinkingLevelFor(value: string | undefined, model: Model<Api>): ThinkingLevel {
    const allowed = this.thinkingLevelsForModel(model);
    if (allowed.length === 0) return "off";
    const modelDefault = this.modelExtras.get(modelValue(model.provider, model.id))?.defaultThinkingLevel;
    const candidates = [value, modelDefault, this.settings.defaultThinkingLevel, "medium"];
    for (const candidate of candidates) {
      if (isThinkingLevel(candidate) && allowed.includes(candidate)) {
        return candidate;
      }
    }
    return allowed[0] ?? (clampThinkingLevel(model, "medium" as never) as ThinkingLevel);
  }

  private permissionModeFor(value: string | undefined): PermissionMode {
    if (isPermissionMode(value)) return value;
    if (isPermissionMode(this.settings.defaultPermissionMode)) return this.settings.defaultPermissionMode;
    return "default";
  }

  async createSession(params: SessionParams): Promise<SessionResult> {
    const id = this.sessionIdFor(params);
    const model = this.resolveModel(params.model);
    const session: Session = {
      id,
      cwd: params.cwd,
      agent: undefined as unknown as Agent,
      model,
      thinkingLevel: this.thinkingLevelFor(params.thinkingLevel, model),
      permissionMode: this.permissionModeFor(params.permissionMode),
      skills: normalizeSkills(params.skills),
      titled: false,
      titledWithSubstance: false,
      titling: false,
      lastError: null,
      cancelRetryWait: null,
      permissions: new Map(),
      running: false,
      cancelled: false,
      toolTitles: new Map(),
    };
    await this.mcp.configure(params.mcpServers, params.mcpServersOff);
    session.agent = await this.newAgent(session, []);
    this.sessionsById.set(id, session);
    this.emitSkillCommands(session);
    return { sessionId: id, configOptions: this.configOptions(session) as unknown as JsonObject };
  }

  private historyOf(messages: Message[]): HistoryEntry[] {
    const out: HistoryEntry[] = [];
    for (const message of messages) {
      if (message.role === "user") {
        const content = message.content;
        const text =
          typeof content === "string" ? content : content.map((block) => ("text" in block ? block.text : "")).join("");
        out.push({ role: "user", text });
      } else if (message.role === "assistant") {
        for (const block of message.content) {
          if (block.type === "text") out.push({ role: "assistant", text: block.text });
          else if (block.type === "thinking") out.push({ role: "thought", text: block.thinking });
          else if (block.type === "toolCall")
            out.push({ role: "tool", toolCallId: block.id, title: block.name, status: "in_progress" });
        }
      } else if (message.role === "toolResult") {
        out.push({
          role: "tool",
          toolCallId: message.toolCallId,
          title: message.toolName,
          status: message.isError ? "failed" : "completed",
        });
      }
    }
    return out;
  }

  async loadSession(params: SessionParams): Promise<SessionResult> {
    const id = params.sessionId?.trim();
    if (!id) throw new Error("session.load needs a sessionId");
    const messages = this.sessions.load(id);
    const model = this.resolveModel(params.model);
    const session: Session = {
      id,
      cwd: params.cwd,
      agent: undefined as unknown as Agent,
      model,
      thinkingLevel: this.thinkingLevelFor(params.thinkingLevel, model),
      permissionMode: this.permissionModeFor(params.permissionMode),
      skills: normalizeSkills(params.skills),
      titled: messages.length > 0,
      titledWithSubstance: messages.length > 0,
      titling: false,
      lastError: null,
      cancelRetryWait: null,
      permissions: new Map(),
      running: false,
      cancelled: false,
      toolTitles: new Map(),
    };
    await this.mcp.configure(params.mcpServers, params.mcpServersOff);
    session.agent = await this.newAgent(session, messages);
    this.sessionsById.set(id, session);
    this.emitSkillCommands(session);
    return {
      sessionId: id,
      configOptions: this.configOptions(session) as unknown as JsonObject,
      history: this.historyOf(messages),
    };
  }

  async forkSession(params: SessionParams): Promise<SessionResult> {
    const source = params.sessionId?.trim();
    if (!source) throw new Error("session.fork needs a sessionId");
    const id = this.sessionIdFor({ ...params, sessionId: undefined });
    const sourceSession = this.sessionsById.get(source);
    this.sessions.fork(source, id);
    return this.loadSession({
      ...params,
      sessionId: id,
      permissionMode: params.permissionMode ?? sourceSession?.permissionMode,
      skills: params.skills ?? sourceSession?.skills,
    });
  }

  async rollback(params: { sessionId?: string; turns?: number }): Promise<{ messages: number }> {
    const id = params.sessionId?.trim();
    if (!id) throw new Error("session.rollback needs a sessionId");
    const kept = this.sessions.rollback(id, Number(params.turns ?? 1) || 1);
    const session = this.sessionsById.get(id);
    if (session) {
      session.agent.state.messages = kept as never;
      this.emit("event.compaction", { sessionId: id, text: `Rolled back ${params.turns ?? 1} turn(s).` });
    }
    return { messages: kept.length };
  }

  async setConfig(params: {
    sessionId?: string;
    configId?: string;
    value?: string;
  }): Promise<{ configOptions: unknown }> {
    const id = params.sessionId?.trim();
    const session = id ? this.sessionsById.get(id) : undefined;
    if (!session) throw new Error(`unknown session ${id ?? ""}`);
    const value = params.value ?? "";
    if (params.configId === "model") {
      const parsed = splitModelValue(value);
      const model = parsed ? this.models.getModel(parsed.provider, parsed.id) : undefined;
      if (!model) throw new Error(`unknown model ${value}`);
      session.model = model;
      session.agent.state.model = model;
      session.thinkingLevel = this.thinkingLevelFor(undefined, model);
      session.agent.state.thinkingLevel = session.thinkingLevel;
    } else if (params.configId === "thinking_level") {
      if (!isThinkingLevel(value)) throw new Error(`unknown thinking level ${value}`);
      const allowed = this.thinkingLevelsForModel(session.model);
      if (allowed.length > 0 && !allowed.includes(value)) {
        throw new Error(`thinking level ${value} is not enabled for ${session.model.id}`);
      }
      session.thinkingLevel = value;
      session.agent.state.thinkingLevel = session.thinkingLevel;
    } else if (params.configId === "mode") {
      if (!isPermissionMode(value)) throw new Error(`unknown permission mode ${value}`);
      session.permissionMode = value;
    } else {
      throw new Error(`unknown setting ${params.configId ?? ""}`);
    }
    const options = this.configOptions(session);
    this.emit("event.config_options", { sessionId: session.id, configOptions: options as unknown as JsonObject });
    return { configOptions: options };
  }

  async configureMcp(params: {
    sessionId?: string;
    mcpServers?: McpServerConfig[];
    mcpServersOff?: string[];
  }): Promise<void> {
    await this.mcp.configure(params.mcpServers, params.mcpServersOff);
    const session = params.sessionId ? this.sessionsById.get(params.sessionId) : undefined;
    if (session) session.agent.state.tools = (await this.buildTools(session)) as never;
  }

  private requireSession(id: string | undefined): Session {
    const session = id ? this.sessionsById.get(id) : undefined;
    if (!session) throw new Error(`unknown session ${id ?? ""}`);
    return session;
  }

  /** 可被 `session.cancel` 立即打断的重试退避等待。 */
  private waitForRetry(session: Session, delayMs: number): Promise<boolean> {
    if (session.cancelled) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        session.cancelRetryWait = null;
        resolve(!session.cancelled);
      }, delayMs);
      session.cancelRetryWait = () => {
        clearTimeout(timer);
        session.cancelRetryWait = null;
        resolve(false);
      };
    });
  }

  /** 移除尾部因网络断开/超时产生的空错误 assistant 消息，使 `agent.continue()` 可无缝续跑当前轮。 */
  private dropTrailingErrorAssistant(session: Session): void {
    const msgs = session.agent.state.messages as (Message & { stopReason?: string })[];
    if (msgs.length === 0) return;
    const last = msgs[msgs.length - 1];
    if (last && last.role === "assistant" && last.stopReason === "error") {
      session.agent.state.messages = msgs.slice(0, -1) as never;
    }
  }

  async prompt(params: {
    sessionId?: string;
    prompt?: PromptBlock[];
  }): Promise<{ stopReason: string; error?: string }> {
    const session = this.requireSession(params.sessionId);
    const rawText = promptText(params.prompt);
    const images = promptImages(params.prompt);
    if (rawText.trim().length === 0 && images.length === 0) return { stopReason: "end_turn" };
    if (images.length > 0 && !session.model.input.includes("image")) {
      const msg = `Model "${session.model.id}" does not have Image input enabled. Enable Image in Settings › Agents › TangWorker or switch to a vision-capable model.`;
      this.emit("event.error", { sessionId: session.id, message: msg });
      this.emit("event.turn_done", { sessionId: session.id, stopReason: "error" });
      return { stopReason: "error", error: msg };
    }
    const text = this.expandSlashSkill(session, rawText);
    session.running = true;
    session.cancelled = false;
    session.lastError = null;

    let finalError: string | null = null;
    const runAttempt = async (retryAttempt: number): Promise<string | null> => {
      session.lastError = null;
      try {
        if (retryAttempt === 0) {
          await session.agent.prompt(text, images.length > 0 ? images : undefined);
        } else {
          await session.agent.continue();
        }
        await session.agent.waitForIdle();
      } catch (error) {
        session.lastError = error instanceof Error ? error.message : String(error);
      }

      if (session.cancelled) return null;
      const errMsg = session.lastError;
      if (!errMsg) return null;

      // 命中瞬时断连/超时/5xx 且未超过 5 次上限：展示断开原因与重试倒计时后自动续跑
      if (retryAttempt < MAX_TRANSIENT_RETRIES && isRetryableError(errMsg)) {
        const nextAttempt = retryAttempt + 1;
        const delayMs = TRANSIENT_RETRY_DELAYS_MS[nextAttempt - 1] ?? 12_000;
        this.dropTrailingErrorAssistant(session);
        this.emit("event.retry", {
          sessionId: session.id,
          attempt: nextAttempt,
          maxRetries: MAX_TRANSIENT_RETRIES,
          retryDelayMs: delayMs,
          error: errMsg,
        });
        const keepGoing = await this.waitForRetry(session, delayMs);
        if (!keepGoing || session.cancelled) return null;
        return runAttempt(nextAttempt);
      }

      this.dropTrailingErrorAssistant(session);
      return retryAttempt > 0 ? `Disconnected after ${retryAttempt} retries: ${errMsg}` : errMsg;
    };

    try {
      finalError = await runAttempt(0);
    } finally {
      this.emit("event.retry", { sessionId: session.id });
      session.running = false;
    }

    if (finalError && !session.cancelled) {
      this.emit("event.error", { sessionId: session.id, message: finalError });
      this.emit("event.turn_done", { sessionId: session.id, stopReason: "error" });
      return { stopReason: "error", error: finalError };
    }

    const stopReason = session.cancelled ? "cancelled" : "end_turn";
    this.emit("event.turn_done", { sessionId: session.id, stopReason });
    if (!session.cancelled) {
      void this.maybeGenerateTitle(session);
    }
    return { stopReason };
  }

  /** 从会话历史中提取用于自动起标题的用户与助手文本摘要（剔除技能 XML 包装并限制长度）。 */
  private extractTitleSnippet(session: Session): { snippet: string; userChars: number } {
    const messages = (session.agent.state.messages ?? []) as Message[];
    const parts: string[] = [];
    let userChars = 0;
    for (const msg of messages) {
      if (msg.role === "user") {
        const raw =
          typeof msg.content === "string"
            ? msg.content
            : msg.content.map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).join(" ");
        const cleaned = raw.replace(/<skill\b[^>]*>[\s\S]*?<\/skill>/gi, "").trim();
        if (cleaned) {
          userChars += cleaned.replace(/\s+/g, "").length;
          parts.push(`User: ${cleaned.slice(0, 400)}`);
        }
      } else if (msg.role === "assistant") {
        const raw = msg.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text.trim())
          .filter(Boolean)
          .join(" ");
        if (raw) {
          parts.push(`Assistant: ${raw.slice(0, 400)}`);
        }
      }
      if (parts.length >= 4) break;
    }
    const snippet = parts.join("\n").slice(0, 1200);
    return { snippet, userChars };
  }

  /** 首轮（或首次收到实质性提问时）在后台异步生成简洁会话标题，并通过 `event.session_info` 同步到 IDE。 */
  private async maybeGenerateTitle(session: Session): Promise<void> {
    if (session.titling) return;
    const { snippet, userChars } = this.extractTitleSnippet(session);
    if (snippet.length < 12) return;
    const hasSubstance = userChars >= 6;
    // 已用实质性内容起过标题，或首轮已起过标题且仍未收到实质性提问时跳过
    if (session.titled && (session.titledWithSubstance || !hasSubstance)) return;

    session.titling = true;
    try {
      const reply = await this.models.completeSimple(
        session.model,
        {
          systemPrompt:
            "Generate a concise conversation title (4 to 14 words in English, or 4 to 18 characters in Chinese) matching the user's primary language. Output ONLY the plain title text, with no quotes, no markdown, no prefix, and no trailing punctuation.",
          messages: [
            {
              role: "user",
              content: `Summarize this conversation into a short title:\n\n${snippet}`,
              timestamp: Date.now(),
            },
          ],
        },
        {
          maxTokens: 64,
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!this.sessionsById.has(session.id)) return;
      const text = reply.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
      const title = cleanGeneratedTitle(text);
      if (title) {
        session.titled = true;
        if (hasSubstance) session.titledWithSubstance = true;
        this.emit("event.session_info", { sessionId: session.id, title });
      }
    } catch {
      // 自动起标题失败不影响正常对话，静默忽略
    } finally {
      session.titling = false;
    }
  }

  steer(params: { sessionId?: string; prompt?: PromptBlock[] }): void {
    const session = this.requireSession(params.sessionId);
    if (!session.running) throw new Error("no turn running to steer");
    const text = promptText(params.prompt);
    const images = promptImages(params.prompt);
    if (text.trim().length === 0 && images.length === 0) return;
    const content =
      images.length > 0 ? [...(text.trim().length > 0 ? [{ type: "text" as const, text }] : []), ...images] : text;
    session.agent.steer({ role: "user", content, timestamp: Date.now() });
  }

  cancel(params: { sessionId?: string }): void {
    const session = this.requireSession(params.sessionId);
    session.cancelled = true;
    session.cancelRetryWait?.();
    for (const [, resolve] of session.permissions) resolve("deny");
    session.permissions.clear();
    session.agent.abort();
  }

  async close(): Promise<void> {
    for (const session of this.sessionsById.values()) {
      session.cancelled = true;
      session.cancelRetryWait?.();
      for (const [, resolve] of session.permissions) resolve("deny");
      session.permissions.clear();
      session.agent.abort();
    }
    this.sessionsById.clear();
    await this.mcp.closeAll();
  }
}

export { PERMISSION_MODES, THINKING_LEVELS };
