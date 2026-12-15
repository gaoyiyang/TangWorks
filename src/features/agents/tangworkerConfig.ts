/**
 * TangWorker 内置引擎配置文件（`TANGWORKER_HOME/settings.json`）读写与上游模型能力探查辅助函数。
 *
 * 支持：
 *  1. 40 家内置主流国产/国际厂商、聚合网关与本地推理预设（含官方默认 Base URL 与默认接口方式）+ 任意自定义厂商
 *  2. 按供应商组织模型清单，每个模型独立配置：图像输入、视频输入、上下文长度、思考挡位/默认强度与启用状态
 *  3. 通过上游 `/models` 探查接口自动解析模型 ID 及上下文、多模态、思考能力元数据（缺失时智能推断）
 */

export type TangWorkerProviderApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export type TangWorkerProviderGroup = "domestic" | "international" | "gateway" | "local";

export type TangWorkerThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface TangWorkerModelConfig {
  /** 上游模型 ID（发请求时使用） */
  id: string;
  /** 可选显示名称（缺省时展示 id） */
  name?: string;
  /** 是否在模型选择器中启用展示（默认 true） */
  enabled: boolean;
  /** 是否支持图像输入 */
  imageInput: boolean;
  /** 是否支持视频输入 */
  videoInput: boolean;
  /** 上下文窗口长度（tokens） */
  contextWindow: number;
  /** 最大输出 tokens */
  maxTokens: number;
  /** 是否支持思考/推理模式 */
  reasoning: boolean;
  /** 该模型允许在会话中选择的思考挡位列表（如 `["high", "max"]`） */
  thinkingLevels: TangWorkerThinkingLevel[];
  /** 该模型默认选中的思考强度（需属于 `thinkingLevels`） */
  thinkingLevel: TangWorkerThinkingLevel;
}

export interface TangWorkerPresetProvider {
  id: string;
  name: string;
  group: TangWorkerProviderGroup;
  baseUrl: string;
  api: TangWorkerProviderApi;
  suggestedModels: readonly string[];
  /** 本地推理服务无需填 API Key 即可直接连接 */
  noKeyRequired?: boolean;
}

export interface TangWorkerProviderEntry {
  id: string;
  name: string;
  api: TangWorkerProviderApi;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  models: TangWorkerModelConfig[];
  isPreset: boolean;
}

export interface TangWorkerDefaults {
  defaultProvider: string;
  defaultModel: string;
  defaultThinkingLevel: string;
}

export const TANGWORKER_API_OPTIONS: readonly { value: TangWorkerProviderApi; label: string; shortLabel: string }[] = [
  { value: "openai-completions", label: "OpenAI Compatible (/chat/completions)", shortLabel: "OpenAI Chat" },
  { value: "openai-responses", label: "OpenAI Responses (/responses)", shortLabel: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages (/v1/messages)", shortLabel: "Anthropic" },
  { value: "google-generative-ai", label: "Google Generative AI (Gemini)", shortLabel: "Gemini" },
];

export const TANGWORKER_THINKING_OPTIONS: readonly { value: TangWorkerThinkingLevel; label: string }[] = [
  { value: "off", label: "off" },
  { value: "minimal", label: "minimal" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" },
];

export const TANGWORKER_CONTEXT_PRESETS: readonly { value: number; label: string }[] = [
  { value: 32_768, label: "32K" },
  { value: 65_536, label: "64K" },
  { value: 128_000, label: "128K" },
  { value: 200_000, label: "200K" },
  { value: 256_000, label: "256K" },
  { value: 400_000, label: "400K" },
  { value: 1_000_000, label: "1M" },
  { value: 2_000_000, label: "2M" },
];

export const TANGWORKER_PROVIDER_CATEGORIES: readonly {
  id: TangWorkerProviderGroup;
  label: string;
}[] = [
  { id: "domestic", label: "Domestic Providers" },
  { id: "international", label: "International Providers" },
  { id: "gateway", label: "Gateways & Cloud Routers" },
  { id: "local", label: "Local Runtimes (No Key)" },
];

export const TANGWORKER_PRESET_PROVIDERS: readonly TangWorkerPresetProvider[] = [
  // ─── 国产主流厂商 ───
  {
    id: "deepseek",
    name: "DeepSeek",
    group: "domestic",
    baseUrl: "https://api.deepseek.com/v1",
    api: "openai-completions",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "dashscope",
    name: "阿里云百炼 / 通义千问",
    group: "domestic",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    api: "openai-completions",
    suggestedModels: ["qwen3-coder-plus", "qwen3-max", "qwq-plus"],
  },
  {
    id: "moonshotai",
    name: "Moonshot / Kimi",
    group: "domestic",
    baseUrl: "https://api.moonshot.cn/v1",
    api: "openai-completions",
    suggestedModels: ["kimi-k2.5", "kimi-k2-0905-preview"],
  },
  {
    id: "zai",
    name: "Z.AI / 智谱 GLM",
    group: "domestic",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    api: "openai-completions",
    suggestedModels: ["glm-5", "glm-4.7", "glm-4.5-air"],
  },
  {
    id: "minimax",
    name: "MiniMax",
    group: "domestic",
    baseUrl: "https://api.minimax.chat/v1",
    api: "openai-completions",
    suggestedModels: ["MiniMax-M2.5", "MiniMax-M2.1"],
  },
  {
    id: "volcengine",
    name: "火山方舟 / 豆包",
    group: "domestic",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    api: "openai-completions",
    suggestedModels: ["doubao-seed-1-6-250615", "deepseek-v3-250324"],
  },
  {
    id: "siliconflow",
    name: "SiliconFlow / 硅基流动",
    group: "domestic",
    baseUrl: "https://api.siliconflow.cn/v1",
    api: "openai-completions",
    suggestedModels: ["deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen3-Coder-480B-A35B-Instruct"],
  },
  {
    id: "tencent-hunyuan",
    name: "腾讯云混元",
    group: "domestic",
    baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
    api: "openai-completions",
    suggestedModels: ["hunyuan-turbos-latest", "hunyuan-t1-latest"],
  },
  {
    id: "tencent-lkeap",
    name: "腾讯云知识引擎 / DeepSeek",
    group: "domestic",
    baseUrl: "https://api.lkeap.cloud.tencent.com/v1",
    api: "openai-completions",
    suggestedModels: ["deepseek-v3", "deepseek-r1"],
  },
  {
    id: "baidu-qianfan",
    name: "百度千帆",
    group: "domestic",
    baseUrl: "https://qianfan.baidubce.com/v2",
    api: "openai-completions",
    suggestedModels: ["ernie-4.5-turbo-128k", "deepseek-v3"],
  },
  {
    id: "stepfun",
    name: "阶跃星辰 / StepFun",
    group: "domestic",
    baseUrl: "https://api.stepfun.com/v1",
    api: "openai-completions",
    suggestedModels: ["step-2-16k", "step-r1-v-mini"],
  },
  {
    id: "lingyi",
    name: "零一万物 / Yi",
    group: "domestic",
    baseUrl: "https://api.lingyiwanwu.com/v1",
    api: "openai-completions",
    suggestedModels: ["yi-lightning", "yi-large"],
  },
  {
    id: "spark",
    name: "讯飞星火",
    group: "domestic",
    baseUrl: "https://spark-api-open.xf-yun.com/v1",
    api: "openai-completions",
    suggestedModels: ["4.0Ultra", "generalv3.5"],
  },
  {
    id: "baichuan",
    name: "百川智能",
    group: "domestic",
    baseUrl: "https://api.baichuan-ai.com/v1",
    api: "openai-completions",
    suggestedModels: ["Baichuan4-Turbo", "Baichuan4-Air"],
  },
  {
    id: "sensenova",
    name: "商汤日日新",
    group: "domestic",
    baseUrl: "https://api.sensenova.cn/compatible-mode/v1",
    api: "openai-completions",
    suggestedModels: ["SenseNova-V6-Pro"],
  },

  // ─── 国际主流厂商 ───
  {
    id: "openai",
    name: "OpenAI",
    group: "international",
    baseUrl: "https://api.openai.com/v1",
    api: "openai-responses",
    suggestedModels: ["gpt-5.4", "gpt-5.4-mini", "gpt-4.1", "o4-mini"],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    group: "international",
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    suggestedModels: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
  },
  {
    id: "google",
    name: "Google Gemini",
    group: "international",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    api: "google-generative-ai",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "xai",
    name: "xAI / Grok",
    group: "international",
    baseUrl: "https://api.x.ai/v1",
    api: "openai-completions",
    suggestedModels: ["grok-4", "grok-3", "grok-code-fast-1"],
  },
  {
    id: "mistral",
    name: "Mistral",
    group: "international",
    baseUrl: "https://api.mistral.ai/v1",
    api: "openai-completions",
    suggestedModels: ["mistral-large-latest", "codestral-latest", "devstral-medium-latest"],
  },
  {
    id: "groq",
    name: "Groq",
    group: "international",
    baseUrl: "https://api.groq.com/openai/v1",
    api: "openai-completions",
    suggestedModels: ["llama-3.3-70b-versatile", "qwen/qwen3-32b"],
  },
  {
    id: "cohere",
    name: "Cohere",
    group: "international",
    baseUrl: "https://api.cohere.ai/compatibility/v1",
    api: "openai-completions",
    suggestedModels: ["command-a-03-2025", "command-r-plus"],
  },
  {
    id: "perplexity",
    name: "Perplexity",
    group: "international",
    baseUrl: "https://api.perplexity.ai",
    api: "openai-completions",
    suggestedModels: ["sonar-pro", "sonar-reasoning-pro"],
  },
  {
    id: "cerebras",
    name: "Cerebras",
    group: "international",
    baseUrl: "https://api.cerebras.ai/v1",
    api: "openai-completions",
    suggestedModels: ["qwen-3-235b-a22b-instruct-2507", "llama-3.3-70b"],
  },
  {
    id: "sambanova",
    name: "SambaNova",
    group: "international",
    baseUrl: "https://api.sambanova.ai/v1",
    api: "openai-completions",
    suggestedModels: ["DeepSeek-V3-0324", "DeepSeek-R1"],
  },
  {
    id: "nvidia",
    name: "NVIDIA NIM",
    group: "international",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    api: "openai-completions",
    suggestedModels: ["deepseek-ai/deepseek-r1", "meta/llama-3.3-70b-instruct"],
  },
  {
    id: "huggingface",
    name: "Hugging Face Router",
    group: "international",
    baseUrl: "https://router.huggingface.co/v1",
    api: "openai-completions",
    suggestedModels: ["Qwen/Qwen3-Coder-480B-A35B-Instruct", "deepseek-ai/DeepSeek-V3"],
  },

  // ─── 聚合与云推理网关 ───
  {
    id: "openrouter",
    name: "OpenRouter",
    group: "gateway",
    baseUrl: "https://openrouter.ai/api/v1",
    api: "openai-completions",
    suggestedModels: ["anthropic/claude-sonnet-4.6", "openai/gpt-5.4", "google/gemini-2.5-pro"],
  },
  {
    id: "together",
    name: "Together AI",
    group: "gateway",
    baseUrl: "https://api.together.xyz/v1",
    api: "openai-completions",
    suggestedModels: ["Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8", "deepseek-ai/DeepSeek-V3"],
  },
  {
    id: "fireworks",
    name: "Fireworks AI",
    group: "gateway",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    api: "openai-completions",
    suggestedModels: [
      "accounts/fireworks/models/deepseek-v3p1",
      "accounts/fireworks/models/qwen3-coder-480b-a35b-instruct",
    ],
  },
  {
    id: "novita",
    name: "Novita AI",
    group: "gateway",
    baseUrl: "https://api.novita.ai/v3/openai",
    api: "openai-completions",
    suggestedModels: ["deepseek/deepseek-v3-0324", "qwen/qwen3-235b-a22b-fp8"],
  },
  {
    id: "hyperbolic",
    name: "Hyperbolic",
    group: "gateway",
    baseUrl: "https://api.hyperbolic.xyz/v1",
    api: "openai-completions",
    suggestedModels: ["deepseek-ai/DeepSeek-V3", "Qwen/Qwen2.5-Coder-32B-Instruct"],
  },
  {
    id: "github-models",
    name: "GitHub Models",
    group: "gateway",
    baseUrl: "https://models.inference.ai.azure.com",
    api: "openai-completions",
    suggestedModels: ["gpt-4.1", "DeepSeek-R1"],
  },
  {
    id: "azure-openai",
    name: "Azure OpenAI",
    group: "gateway",
    baseUrl: "https://<resource>.openai.azure.com/openai/v1",
    api: "openai-completions",
    suggestedModels: ["gpt-4.1", "gpt-5.4"],
  },
  {
    id: "aihubmix",
    name: "AiHubMix",
    group: "gateway",
    baseUrl: "https://aihubmix.com/v1",
    api: "openai-completions",
    suggestedModels: ["claude-sonnet-4-6", "gpt-5.4"],
  },
  {
    id: "newapi",
    name: "NewAPI / OneAPI 网关",
    group: "gateway",
    baseUrl: "http://127.0.0.1:3000/v1",
    api: "openai-completions",
    suggestedModels: ["gpt-5.4", "claude-sonnet-4-6"],
  },

  // ─── 本地模型服务（无需 API Key） ───
  {
    id: "ollama",
    name: "Ollama (本地)",
    group: "local",
    baseUrl: "http://127.0.0.1:11434/v1",
    api: "openai-completions",
    suggestedModels: ["qwen3-coder:30b", "deepseek-r1:14b"],
    noKeyRequired: true,
  },
  {
    id: "lmstudio",
    name: "LM Studio (本地)",
    group: "local",
    baseUrl: "http://127.0.0.1:1234/v1",
    api: "openai-completions",
    suggestedModels: ["qwen3-coder-30b-a3b-instruct"],
    noKeyRequired: true,
  },
  {
    id: "vllm",
    name: "vLLM / SGLang (本地)",
    group: "local",
    baseUrl: "http://127.0.0.1:8000/v1",
    api: "openai-completions",
    suggestedModels: ["Qwen/Qwen3-Coder-30B-A3B-Instruct"],
    noKeyRequired: true,
  },
  {
    id: "llama-cpp",
    name: "llama.cpp Server (本地)",
    group: "local",
    baseUrl: "http://127.0.0.1:8080/v1",
    api: "openai-completions",
    suggestedModels: ["local-model"],
    noKeyRequired: true,
  },
];

const PRESET_MAP = new Map(TANGWORKER_PRESET_PROVIDERS.map((p) => [p.id, p]));

function isApi(v: unknown): v is TangWorkerProviderApi {
  return (
    v === "openai-completions" || v === "openai-responses" || v === "anthropic-messages" || v === "google-generative-ai"
  );
}

function isThinking(v: unknown): v is TangWorkerThinkingLevel {
  return (
    v === "off" || v === "minimal" || v === "low" || v === "medium" || v === "high" || v === "xhigh" || v === "max"
  );
}

const DEFAULT_REASONING_LEVELS: readonly TangWorkerThinkingLevel[] = ["low", "medium", "high"];
const EXTENDED_REASONING_LEVELS: readonly TangWorkerThinkingLevel[] = ["low", "medium", "high", "max"];

/** 解析思考挡位列表（支持数组或逗号分隔文本如 `"high,max"`），并按官方升序去重。 */
export function parseThinkingLevels(raw: unknown): TangWorkerThinkingLevel[] {
  const items: string[] = Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === "string")
    : typeof raw === "string"
      ? raw.split(/[,，\s]+/)
      : [];
  const chosen = new Set<TangWorkerThinkingLevel>();
  for (const item of items) {
    const clean = item.trim().toLowerCase();
    if (isThinking(clean)) chosen.add(clean);
  }
  return TANGWORKER_THINKING_OPTIONS.map((o) => o.value).filter((level) => chosen.has(level));
}

function toPositiveInt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.round(v);
  if (typeof v === "string" && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return undefined;
}

/** 格式化上下文长度为紧凑可读文本（如 128000 -> 128K，1000000 -> 1M） */
export function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "128K";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return String(tokens);
}

/** 根据模型 ID 与可选的上游 `/models` 元数据智能推断图像、视频、上下文长度与思考能力。 */
export function inferModelCapabilities(id: string, meta?: Record<string, unknown>): TangWorkerModelConfig {
  const lower = id.toLowerCase();

  // 1. 解析上下文长度（优先读取上游接口返回的标准字段）
  const topProvider =
    meta?.top_provider && typeof meta.top_provider === "object"
      ? (meta.top_provider as Record<string, unknown>)
      : undefined;
  let contextWindow =
    toPositiveInt(meta?.context_length) ??
    toPositiveInt(meta?.context_window) ??
    toPositiveInt(meta?.contextWindow) ??
    toPositiveInt(meta?.inputTokenLimit) ??
    toPositiveInt(meta?.max_context_length) ??
    toPositiveInt(meta?.max_input_tokens) ??
    toPositiveInt(topProvider?.context_length);

  if (!contextWindow) {
    if (/gemini-(2|3)|gpt-4\.1|llama-4/.test(lower)) contextWindow = 1_000_000;
    else if (/gpt-5/.test(lower)) contextWindow = 400_000;
    else if (/claude-|kimi-k2|glm-5|minimax-m2/.test(lower)) contextWindow = 200_000;
    else contextWindow = 128_000;
  }

  const maxTokens =
    toPositiveInt(meta?.max_output_tokens) ??
    toPositiveInt(meta?.outputTokenLimit) ??
    toPositiveInt(meta?.maxTokens) ??
    toPositiveInt(topProvider?.max_completion_tokens) ??
    16_384;

  // 2. 解析多模态输入能力（图像 / 视频）
  const arch =
    meta?.architecture && typeof meta.architecture === "object"
      ? (meta.architecture as Record<string, unknown>)
      : undefined;
  const modalitiesObj =
    meta?.modalities && typeof meta.modalities === "object" ? (meta.modalities as Record<string, unknown>) : undefined;
  const capsObj =
    meta?.capabilities && typeof meta.capabilities === "object"
      ? (meta.capabilities as Record<string, unknown>)
      : undefined;

  const rawModalities: string[] = [];
  for (const list of [
    arch?.input_modalities,
    modalitiesObj?.input,
    meta?.supported_input_modalities,
    meta?.input_modalities,
    meta?.input,
  ]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === "string") rawModalities.push(item.toLowerCase());
      }
    }
  }
  const hasExplicitModalities = rawModalities.length > 0;

  let imageInput: boolean;
  if (typeof capsObj?.image_input === "boolean") imageInput = capsObj.image_input;
  else if (typeof capsObj?.vision === "boolean") imageInput = capsObj.vision;
  else if (hasExplicitModalities) imageInput = rawModalities.includes("image");
  else {
    imageInput =
      /(gpt-4o|gpt-4\.1|gpt-5|o3|o4|claude-3|claude-4|claude-sonnet|claude-opus|claude-haiku|gemini|vl|vision|pixtral|kimi-k2\.5|glm-4\.5v|glm-4v|grok-4|doubao-seed)/.test(
        lower,
      );
  }

  let videoInput: boolean;
  if (typeof capsObj?.video_input === "boolean") videoInput = capsObj.video_input;
  else if (typeof capsObj?.video === "boolean") videoInput = capsObj.video;
  else if (hasExplicitModalities) videoInput = rawModalities.includes("video");
  else {
    videoInput = /(gemini-(1\.5|2|3)|qwen.*vl|doubao-seed|kimi-k2\.5)/.test(lower);
  }

  // 3. 解析思考/推理能力
  const supportedParams = Array.isArray(meta?.supported_parameters)
    ? meta.supported_parameters.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase())
    : [];
  let reasoning: boolean;
  if (typeof meta?.reasoning === "boolean") reasoning = meta.reasoning;
  else if (typeof capsObj?.reasoning === "boolean") reasoning = capsObj.reasoning;
  else if (typeof capsObj?.thinking === "boolean") reasoning = capsObj.thinking;
  else if (typeof meta?.thinking === "boolean") reasoning = meta.thinking;
  else if (supportedParams.some((p) => p.includes("reasoning") || p.includes("thinking"))) reasoning = true;
  else {
    reasoning =
      /(reasoner|thinking|\br1\b|\bo1\b|\bo3\b|\bo4\b|gpt-5|claude-sonnet-4|claude-opus-4|claude-3\.7|gemini-2\.5|gemini-3|qwen3|qwq|glm-5|kimi-k2\.5|minimax-m2|grok-4|doubao-seed)/.test(
        lower,
      );
  }

  // 解析上游返回的思考挡位列表（如 supported_reasoning_efforts / thinking_levels），缺省按模型能力推断
  const explicitLevels = parseThinkingLevels(
    meta?.thinkingLevels ??
      meta?.thinking_levels ??
      meta?.supported_reasoning_efforts ??
      meta?.reasoning_efforts ??
      capsObj?.thinking_levels ??
      capsObj?.reasoning_efforts,
  );
  if (explicitLevels.length > 0) reasoning = true;
  const thinkingLevels: TangWorkerThinkingLevel[] = reasoning
    ? explicitLevels.length > 0
      ? explicitLevels
      : /(opus|sonnet-4|o3|o4|gpt-5|reasoner|deepseek-r1|deepseek-v4)/.test(lower)
        ? [...EXTENDED_REASONING_LEVELS]
        : [...DEFAULT_REASONING_LEVELS]
    : [];
  const defaultThinking: TangWorkerThinkingLevel = reasoning
    ? thinkingLevels.includes("medium")
      ? "medium"
      : (thinkingLevels[0] ?? "medium")
    : "off";

  const displayName =
    typeof meta?.displayName === "string" && meta.displayName.trim()
      ? meta.displayName.trim()
      : typeof meta?.name === "string" && meta.name.trim() && !meta.name.startsWith("models/")
        ? meta.name.trim()
        : undefined;

  return {
    id: id.trim(),
    ...(displayName && displayName !== id.trim() ? { name: displayName } : {}),
    enabled: true,
    imageInput,
    videoInput,
    contextWindow,
    maxTokens,
    reasoning,
    thinkingLevels,
    thinkingLevel: defaultThinking,
  };
}

function normalizeModelEntry(raw: unknown): TangWorkerModelConfig | null {
  if (typeof raw === "string") {
    const id = raw.trim();
    return id ? inferModelCapabilities(id) : null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id) return null;
  const inferred = inferModelCapabilities(id, obj);
  const inputList = Array.isArray(obj.input)
    ? obj.input.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase())
    : [];
  const imageInput =
    typeof obj.imageInput === "boolean"
      ? obj.imageInput
      : inputList.length > 0
        ? inputList.includes("image")
        : inferred.imageInput;
  const videoInput =
    typeof obj.videoInput === "boolean"
      ? obj.videoInput
      : inputList.length > 0
        ? inputList.includes("video")
        : inferred.videoInput;
  const reasoning = typeof obj.reasoning === "boolean" ? obj.reasoning : inferred.reasoning;
  const rawLevels = parseThinkingLevels(obj.thinkingLevels ?? obj.thinking_levels);
  const thinkingLevels: TangWorkerThinkingLevel[] = reasoning
    ? rawLevels.length > 0
      ? rawLevels
      : inferred.thinkingLevels.length > 0
        ? inferred.thinkingLevels
        : [...DEFAULT_REASONING_LEVELS]
    : [];
  const rawDefault = isThinking(obj.thinkingLevel) ? obj.thinkingLevel : inferred.thinkingLevel;
  const thinkingLevel: TangWorkerThinkingLevel = reasoning
    ? thinkingLevels.includes(rawDefault)
      ? rawDefault
      : (thinkingLevels[0] ?? "medium")
    : "off";
  return {
    id,
    ...(typeof obj.name === "string" && obj.name.trim() && obj.name.trim() !== id ? { name: obj.name.trim() } : {}),
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
    imageInput,
    videoInput,
    contextWindow: toPositiveInt(obj.contextWindow) ?? inferred.contextWindow,
    maxTokens: toPositiveInt(obj.maxTokens) ?? inferred.maxTokens,
    reasoning,
    thinkingLevels,
    thinkingLevel,
  };
}

export function parseTangWorkerDoc(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function readTangWorkerDefaults(raw: string): TangWorkerDefaults {
  const doc = parseTangWorkerDoc(raw);
  return {
    defaultProvider: typeof doc.defaultProvider === "string" ? doc.defaultProvider : "",
    defaultModel: typeof doc.defaultModel === "string" ? doc.defaultModel : "",
    defaultThinkingLevel: typeof doc.defaultThinkingLevel === "string" ? doc.defaultThinkingLevel : "medium",
  };
}

export function readTangWorkerProviders(raw: string): TangWorkerProviderEntry[] {
  const doc = parseTangWorkerDoc(raw);
  const providersObj =
    doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
      ? (doc.providers as Record<string, unknown>)
      : {};
  const list: TangWorkerProviderEntry[] = [];
  for (const [id, val] of Object.entries(providersObj)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    const preset = PRESET_MAP.get(id);
    const seen = new Set<string>();
    const models: TangWorkerModelConfig[] = [];
    if (Array.isArray(item.models)) {
      for (const m of item.models) {
        const normalized = normalizeModelEntry(m);
        if (normalized && !seen.has(normalized.id)) {
          seen.add(normalized.id);
          models.push(normalized);
        }
      }
    }
    list.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : (preset?.name ?? id),
      api: isApi(item.api) ? item.api : (preset?.api ?? "openai-completions"),
      baseUrl: typeof item.baseUrl === "string" && item.baseUrl.trim() ? item.baseUrl.trim() : (preset?.baseUrl ?? ""),
      apiKey: typeof item.apiKey === "string" ? item.apiKey : "",
      enabled: typeof item.enabled === "boolean" ? item.enabled : true,
      models,
      isPreset: Boolean(preset),
    });
  }
  return list;
}

function serializeModelConfig(m: TangWorkerModelConfig): Record<string, unknown> {
  const levels = m.reasoning ? (m.thinkingLevels.length > 0 ? m.thinkingLevels : [...DEFAULT_REASONING_LEVELS]) : [];
  const defaultLevel = m.reasoning
    ? levels.includes(m.thinkingLevel)
      ? m.thinkingLevel
      : (levels[0] ?? "medium")
    : "off";
  return {
    id: m.id.trim(),
    ...(m.name?.trim() && m.name.trim() !== m.id.trim() ? { name: m.name.trim() } : {}),
    enabled: m.enabled,
    imageInput: m.imageInput,
    videoInput: m.videoInput,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    reasoning: m.reasoning,
    ...(m.reasoning ? { thinkingLevels: levels } : {}),
    thinkingLevel: defaultLevel,
  };
}

/** 校验并同步默认供应商/模型：若当前默认项所属供应商或模型已被禁用/删除，自动切到首个启用的可用模型（无则清空）。 */
function reconcileTangWorkerDefaults(doc: Record<string, unknown>): void {
  const providersObj =
    doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
      ? (doc.providers as Record<string, unknown>)
      : {};

  const enabledChoices: { providerId: string; model: TangWorkerModelConfig }[] = [];
  for (const [pid, val] of Object.entries(providersObj)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    if (item.enabled === false) continue;
    if (!Array.isArray(item.models)) continue;
    for (const rawModel of item.models) {
      const normalized = normalizeModelEntry(rawModel);
      if (normalized && normalized.enabled) {
        enabledChoices.push({ providerId: pid, model: normalized });
      }
    }
  }

  const currentDefault = typeof doc.defaultModel === "string" ? doc.defaultModel.trim() : "";
  const stillValid =
    currentDefault.length > 0 && enabledChoices.some((c) => `${c.providerId}/${c.model.id}` === currentDefault);

  if (stillValid) return;

  const fallback = enabledChoices[0];
  if (fallback) {
    doc.defaultProvider = fallback.providerId;
    doc.defaultModel = `${fallback.providerId}/${fallback.model.id}`;
    doc.defaultThinkingLevel = fallback.model.reasoning ? fallback.model.thinkingLevel : "off";
  } else {
    delete doc.defaultProvider;
    delete doc.defaultModel;
  }
}

export function upsertTangWorkerProvider(
  raw: string,
  entry: {
    id: string;
    name?: string;
    api: TangWorkerProviderApi;
    baseUrl: string;
    apiKey?: string;
    enabled?: boolean;
    models: TangWorkerModelConfig[];
  },
): string {
  const doc = parseTangWorkerDoc(raw);
  const prevProviders =
    doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
      ? ({ ...(doc.providers as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const id = entry.id.trim();
  const dedupedModels: TangWorkerModelConfig[] = [];
  const seen = new Set<string>();
  for (const m of entry.models) {
    const mid = m.id.trim();
    if (!mid || seen.has(mid)) continue;
    seen.add(mid);
    dedupedModels.push({ ...m, id: mid });
  }
  const nextEntry: Record<string, unknown> = {
    ...(entry.name?.trim() ? { name: entry.name.trim() } : {}),
    api: entry.api,
    ...(entry.baseUrl.trim() ? { baseUrl: entry.baseUrl.trim() } : {}),
    ...(entry.apiKey?.trim() ? { apiKey: entry.apiKey.trim() } : {}),
    enabled: entry.enabled ?? true,
    models: dedupedModels.map(serializeModelConfig),
  };
  prevProviders[id] = nextEntry;
  const nextDoc: Record<string, unknown> = { ...doc, providers: prevProviders };
  reconcileTangWorkerDefaults(nextDoc);
  return `${JSON.stringify(nextDoc, null, 2)}\n`;
}

export function removeTangWorkerProvider(raw: string, id: string): string {
  const doc = parseTangWorkerDoc(raw);
  const prevProviders =
    doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
      ? ({ ...(doc.providers as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  delete prevProviders[id];
  const nextDoc: Record<string, unknown> = { ...doc, providers: prevProviders };
  reconcileTangWorkerDefaults(nextDoc);
  return `${JSON.stringify(nextDoc, null, 2)}\n`;
}

export function patchTangWorkerDefaults(raw: string, patch: Partial<TangWorkerDefaults>): string {
  const doc = parseTangWorkerDoc(raw);
  const next: Record<string, unknown> = { ...doc };
  if (patch.defaultProvider !== undefined) {
    if (patch.defaultProvider.trim()) next.defaultProvider = patch.defaultProvider.trim();
    else delete next.defaultProvider;
  }
  if (patch.defaultModel !== undefined) {
    if (patch.defaultModel.trim()) next.defaultModel = patch.defaultModel.trim();
    else delete next.defaultModel;
  }
  if (patch.defaultThinkingLevel !== undefined) {
    if (patch.defaultThinkingLevel.trim()) next.defaultThinkingLevel = patch.defaultThinkingLevel.trim();
    else delete next.defaultThinkingLevel;
  }
  return `${JSON.stringify(next, null, 2)}\n`;
}

/** 根据厂商 Base URL、接口方式与 API Key 构造标准 `.http` 请求文本，供后端 `httpExecute` 执行（规避 WebView CSP/CORS）。 */
export function buildModelDiscoveryHttpRequest(baseUrl: string, api: TangWorkerProviderApi, apiKey: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  const key = apiKey.trim();
  if (api === "anthropic-messages") {
    const url = clean.endsWith("/v1") ? `${clean}/models` : `${clean}/v1/models`;
    const lines = [`GET ${url}`, "Accept: application/json", "anthropic-version: 2023-06-01"];
    if (key) lines.push(`x-api-key: ${key}`);
    return `${lines.join("\n")}\n`;
  }
  if (api === "google-generative-ai") {
    const base = clean.endsWith("/models") ? clean : `${clean}/models`;
    const url = key ? `${base}?key=${encodeURIComponent(key)}` : base;
    return `GET ${url}\nAccept: application/json\n`;
  }
  // OpenAI Chat Completions / OpenAI Responses 统一走 `/models`
  const url = clean.endsWith("/models") ? clean : `${clean}/models`;
  const lines = [`GET ${url}`, "Accept: application/json"];
  if (key) lines.push(`Authorization: Bearer ${key}`);
  return `${lines.join("\n")}\n`;
}

/** 解析不同接口方式返回的模型列表响应，保留上游返回的多模态、上下文与推理能力元数据。 */
export function parseDiscoveredModels(body: string, api: TangWorkerProviderApi): TangWorkerModelConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as Record<string, unknown>;
  const map = new Map<string, TangWorkerModelConfig>();

  if (api === "google-generative-ai" && Array.isArray(obj.models)) {
    for (const item of obj.models) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const rawName = rec.name;
      if (typeof rawName !== "string" || !rawName.trim()) continue;
      const id = rawName.trim().replace(/^models\//, "");
      if (!map.has(id)) map.set(id, inferModelCapabilities(id, rec));
    }
  } else {
    const arr = Array.isArray(obj.data)
      ? obj.data
      : Array.isArray(obj.models)
        ? obj.models
        : Array.isArray(parsed)
          ? parsed
          : [];
    for (const item of arr) {
      if (typeof item === "string" && item.trim()) {
        const id = item.trim();
        if (!map.has(id)) map.set(id, inferModelCapabilities(id));
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const rawId = rec.id ?? rec.name;
        if (typeof rawId === "string" && rawId.trim()) {
          const id = rawId.trim();
          if (!map.has(id)) map.set(id, inferModelCapabilities(id, rec));
        }
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
}
