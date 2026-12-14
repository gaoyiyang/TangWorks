/**
 * 20 个内置智能体的 1:1 Codeg 对齐专属配置面板规范。
 *
 * 所有环境变量键、厂商配置文件路径与字段、下拉选项、开关说明均逐字核对自 Codeg v0.52.0
 * (`src/components/settings/*-config-panel.tsx`、`acp-agent-settings.tsx`、`connection.rs`)。
 */

export interface AgentPanelField {
  /** 环境变量名，或厂商配置文件里的键（嵌套用 `/`）。 */
  key: string;
  label: string;
  kind: "text" | "password" | "select" | "toggle";
  source: "env" | "config";
  options?: readonly { value: string; label: string }[];
  placeholder?: string;
  help?: string;
}

export interface AgentPanelSection {
  title: string;
  description?: string;
  fields: readonly AgentPanelField[];
}

export interface AgentPanelSpec {
  title: string;
  description: string;
  /** 分组卡片（1:1 对齐 Codeg 的 AgentPanelCard 分区）。 */
  sections: readonly AgentPanelSection[];
  /** 兼容扁平访问：所有字段汇总。 */
  fields: readonly AgentPanelField[];
  /** 官方登录命令列表（支持单条或多条，如 MiniMax 中国区/国际区）。 */
  loginCommands?: readonly { label?: string; command: string }[];
  /** 是否在面板顶部显示实时认证状态条（调用 `agentAuthStatus`）。 */
  supportsAuthStatus?: boolean;
  /** 是否支持面板内「退出登录」（调用 `agentSignOut`，如 Google Antigravity）。 */
  supportsSignOut?: boolean;
  signOutHint?: string;
  /** 是否展示原始配置文件折叠编辑器（由 `agentConfigGet` / `agentConfigSetRaw` 驱动）。 */
  supportsRawConfig?: boolean;
  /** 配置文件仅供只读展示时的说明（如 Antigravity 的 settings.json）。 */
  configPathHint?: string;
  docsUrl?: string;
}

const text = (key: string, label: string, placeholder?: string, help?: string): AgentPanelField => ({
  key,
  label,
  kind: "text",
  source: "env",
  placeholder,
  help,
});

const secret = (key: string, label = "API Key", placeholder = "sk-…", help?: string): AgentPanelField => ({
  key,
  label,
  kind: "password",
  source: "env",
  placeholder,
  help,
});

const envSelect = (
  key: string,
  label: string,
  options: readonly { value: string; label: string }[],
  help?: string,
): AgentPanelField => ({
  key,
  label,
  kind: "select",
  source: "env",
  options,
  help,
});

const envToggle = (key: string, label: string, help?: string): AgentPanelField => ({
  key,
  label,
  kind: "toggle",
  source: "env",
  help,
});

const config = (
  key: string,
  label: string,
  kind: AgentPanelField["kind"] = "text",
  options?: AgentPanelField["options"],
  help?: string,
): AgentPanelField => ({ key, label, kind, source: "config", options, help });

function definePanel(spec: Omit<AgentPanelSpec, "fields">): AgentPanelSpec {
  return {
    ...spec,
    fields: spec.sections.flatMap((section) => section.fields),
  };
}

const PANELS: Record<string, AgentPanelSpec> = {
  tangworker: definePanel({
    title: "TangWorker 内置引擎配置",
    description:
      "锐唐阁内置非 ACP AI 引擎（基于 Pi 框架），配置与会话隔离保存在 TANGWORKER_HOME/settings.json，不读写 ~/.pi。",
    supportsRawConfig: true,
    sections: [
      {
        title: "默认模型与思考深度",
        description:
          "设置新建会话默认使用的提供方、模型与思考深度；支持在原始 settings.json 中添加自定义 OpenAI 兼容网关。",
        fields: [
          config(
            "defaultProvider",
            "默认提供方",
            "text",
            undefined,
            "例如 openai、anthropic、google、deepseek、openrouter",
          ),
          config(
            "defaultModel",
            "默认模型",
            "text",
            undefined,
            "格式为 <provider>/<model-id>，留空则自动选用首个可用模型",
          ),
          config("defaultThinkingLevel", "默认思考深度", "select", [
            { value: "off", label: "off（关闭）" },
            { value: "minimal", label: "minimal（极简）" },
            { value: "low", label: "low（低）" },
            { value: "medium", label: "medium（中）" },
            { value: "high", label: "high（高）" },
            { value: "xhigh", label: "xhigh（极高）" },
            { value: "max", label: "max（最大）" },
          ]),
        ],
      },
      {
        title: "模型提供方 API Key",
        description: "凭据通过操作系统钥匙串安全保存并在启动 TangWorker 时注入，至少配置一个提供方即可开始对话。",
        fields: [
          secret("OPENAI_API_KEY", "OpenAI API Key"),
          secret("ANTHROPIC_API_KEY", "Anthropic API Key"),
          secret("GEMINI_API_KEY", "Google Gemini API Key"),
          secret("DEEPSEEK_API_KEY", "DeepSeek API Key"),
          secret("OPENROUTER_API_KEY", "OpenRouter API Key"),
          secret("MOONSHOT_API_KEY", "Moonshot / Kimi API Key"),
          secret("ZAI_API_KEY", "Z.AI / 智谱 API Key"),
          secret("MINIMAX_API_KEY", "MiniMax API Key"),
          secret("XAI_API_KEY", "xAI / Grok API Key"),
          secret("GROQ_API_KEY", "Groq API Key"),
          secret("MISTRAL_API_KEY", "Mistral API Key"),
        ],
      },
    ],
  }),
  "claude-acp": definePanel({
    title: "Claude Code 配置",
    description: "快捷配置认证、模型映射与权限模式，与 ~/.claude/settings.json 双向同步。",
    supportsAuthStatus: true,
    supportsRawConfig: true,
    loginCommands: [{ label: "终端登录（官方订阅）", command: "claude" }],
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
    sections: [
      {
        title: "认证与模型",
        description: "使用 Anthropic 官方订阅无需 API Key；使用兼容接口时填写 Base URL 与 Auth Token。",
        fields: [
          config("model", "主模型", "text"),
          text("ANTHROPIC_BASE_URL", "API Base URL", "https://api.anthropic.com"),
          secret("ANTHROPIC_AUTH_TOKEN", "Auth Token"),
          text("ANTHROPIC_SMALL_FAST_MODEL", "轻量/快速模型"),
          text("ANTHROPIC_DEFAULT_HAIKU_MODEL", "Haiku 默认模型"),
          text("ANTHROPIC_DEFAULT_SONNET_MODEL", "Sonnet 默认模型"),
          text("ANTHROPIC_DEFAULT_OPUS_MODEL", "Opus 默认模型"),
        ],
      },
      {
        title: "权限与提示词缓存",
        fields: [
          config("permissions/defaultMode", "默认权限模式", "select", [
            { value: "default", label: "default（每次询问）" },
            { value: "acceptEdits", label: "acceptEdits（自动批准编辑）" },
            { value: "plan", label: "plan（规划模式）" },
            { value: "bypassPermissions", label: "bypassPermissions（跳过权限确认）" },
          ]),
          envToggle(
            "CLAUDE_CODE_PROMPT_CACHE_MAIN",
            "主智能体使用 1 小时缓存",
            "1 小时缓存在较长停顿后依然有效，但写入缓存的计费高于 5 分钟缓存。",
          ),
          envToggle("CLAUDE_CODE_PROMPT_CACHE_SUBAGENT", "子智能体使用 1 小时缓存"),
          envToggle(
            "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
            "启用网关模型发现",
            "允许通过自定义 API 网关拉取可用模型列表（CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY）。",
          ),
          envToggle(
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
            "禁用非必要网络请求",
            "关闭遥测与后台检查等非核心外联（CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC）。",
          ),
          envToggle(
            "CLAUDE_CODE_ATTRIBUTION_HEADER",
            "发送归因请求头",
            "控制是否附带 CLAUDE_CODE_ATTRIBUTION_HEADER。",
          ),
        ],
      },
    ],
  }),

  "codex-acp": definePanel({
    title: "Codex CLI 配置",
    description: "快捷配置 API URL、API Key、模型与沙箱审批策略，与 ~/.codex/config.toml 双向同步。",
    supportsAuthStatus: true,
    supportsRawConfig: true,
    loginCommands: [{ label: "ChatGPT 订阅登录", command: "codex login" }],
    docsUrl: "https://github.com/openai/codex",
    sections: [
      {
        title: "认证与模型",
        description: "使用 ChatGPT 官网订阅登录无需配置 API Key；连接兼容 API 服务时填写下方字段。",
        fields: [
          config("model", "模型名称"),
          config("model_provider", "Provider 名称"),
          text("OPENAI_BASE_URL", "API Base URL", "https://api.openai.com/v1"),
          secret("OPENAI_API_KEY", "API Key"),
        ],
      },
      {
        title: "沙箱与审批",
        description: "线程默认值，写入全局 ~/.codex/config.toml，Codex CLI 与 IDE 共用。",
        fields: [
          config("sandbox_mode", "沙箱模式", "select", [
            { value: "read-only", label: "read-only（只读）" },
            { value: "workspace-write", label: "workspace-write（工作区可写）" },
            { value: "danger-full-access", label: "danger-full-access（完全访问）" },
          ]),
          config("approval_policy", "审批策略", "select", [
            { value: "untrusted", label: "untrusted（未信任命令询问）" },
            { value: "on-failure", label: "on-failure（失败时询问）" },
            { value: "on-request", label: "on-request（按需询问）" },
            { value: "never", label: "never（从不询问）" },
          ]),
          config(
            "suppress_unstable_features_warning",
            "隐藏实验特性警告",
            "toggle",
            undefined,
            "隐藏 codex 连接时的「Under-development features enabled」提示。",
          ),
        ],
      },
    ],
  }),

  antigravity: definePanel({
    title: "Google Antigravity 配置",
    description:
      "Antigravity 的登录由 CLI 自身管理。TangWorks 直接启动 `agy acp`，以下设置决定认证方式、权限、沙箱与遥测。",
    supportsAuthStatus: true,
    supportsSignOut: true,
    signOutHint:
      "Antigravity 会静默复用缓存的账号，重新登录换不了账号。退出登录会清除凭据，并先结束正在运行的 Antigravity 会话。",
    configPathHint: "Antigravity CLI 自己的配置文件（仅供参考，TangWorks 不会改写该文件）。",
    loginCommands: [{ label: "终端登录", command: "agy acp --login" }],
    docsUrl: "https://antigravity.google",
    sections: [
      {
        title: "认证方式与模型来源",
        fields: [
          envSelect(
            "AGY_AUTH_METHOD",
            "认证方式",
            [
              { value: "oauth-personal", label: "Google 个人账号（oauth-personal）" },
              { value: "oauth-business", label: "Google 企业账号（oauth-business）" },
              { value: "gemini-api-key", label: "Gemini API Key" },
              { value: "agent-platform", label: "Vertex / Agent Platform" },
            ],
            "选择 Google 订阅登录、Gemini API Key 或企业 Vertex 平台认证。",
          ),
          secret("GEMINI_API_KEY", "Gemini API Key", "AIza…"),
          secret(
            "GOOGLE_API_KEY",
            "Google API Key（可选）",
            "AIza…",
            "填写后忽略下方项目与区域；留空则使用应用默认凭据。",
          ),
          text("GOOGLE_CLOUD_PROJECT", "GCP 项目"),
          text("GOOGLE_CLOUD_LOCATION", "GCP 区域", "us-central1"),
          text("AGY_ACP_DEFAULT_MODEL", "默认模型"),
          text("AGY_LLM_GATEWAY_URL", "自定义网关地址（可选）", "https://…", "填写后模型列表与每轮请求发往该网关。"),
          secret("AGY_LLM_GATEWAY_API_KEY", "自定义网关 API Key"),
        ],
      },
      {
        title: "权限",
        fields: [
          envSelect(
            "AGY_DANGEROUSLY_SKIP_PERMISSIONS",
            "权限模式",
            [
              { value: "0", label: "默认（按会话模式与权限规则确认）" },
              { value: "1", label: "Turbo (--dangerously-skip-permissions)" },
            ],
            "以 `agy acp --dangerously-skip-permissions` 启动会话：自动批准所有工具权限请求、不再弹确认（显式 deny 规则与系统黑名单仍然生效）。对新会话生效。",
          ),
          envToggle(
            "AGY_SANDBOX",
            "终端沙箱",
            "以 `agy acp --sandbox` 启动：智能体执行的终端命令受 CLI 沙箱限制。对新会话生效。",
          ),
        ],
      },
      {
        title: "遥测与更新",
        fields: [
          envToggle(
            "AGY_DISABLE_TELEMETRY",
            "禁用遥测",
            "以 `agy acp --disable-telemetry` 启动，CLI 不再上报使用遥测。对新会话生效。",
          ),
          envToggle(
            "AGY_CLI_DISABLE_AUTO_UPDATE",
            "禁用自动更新",
            "设置 `AGY_CLI_DISABLE_AUTO_UPDATE=1`，避免 ACP 会话期间 CLI 自我替换。",
          ),
        ],
      },
    ],
  }),

  gemini: definePanel({
    title: "Gemini 认证配置",
    description:
      "支持 Google 登录、Gemini API Key、Vertex AI（ADC / 服务账号 / API Key），与 ~/.gemini/settings.json 同步。",
    supportsRawConfig: true,
    loginCommands: [{ label: "终端登录", command: "gemini" }],
    docsUrl: "https://github.com/google-gemini/gemini-cli",
    sections: [
      {
        title: "认证与模型",
        fields: [
          config("security/auth/selectedType", "认证方式", "select", [
            { value: "oauth-personal", label: "Google 登录（oauth-personal）" },
            { value: "gemini-api-key", label: "Gemini API Key" },
            { value: "vertex-ai", label: "Vertex AI" },
          ]),
          config("model/name", "默认模型"),
          secret("GEMINI_API_KEY", "Gemini API Key", "AIza…"),
          text("GOOGLE_GEMINI_BASE_URL", "API Base URL"),
          text("GOOGLE_CLOUD_PROJECT", "Vertex GCP 项目"),
          text("GOOGLE_CLOUD_LOCATION", "Vertex GCP 区域", "us-central1"),
          text(
            "GOOGLE_APPLICATION_CREDENTIALS",
            "Vertex 服务账号密钥路径（JSON）",
            "/path/to/service-account.json",
            "Vertex AI Service Account 认证模式使用。",
          ),
          secret("GOOGLE_API_KEY", "Vertex API Key", "AIza…", "Vertex AI Express / API Key 认证模式使用。"),
        ],
      },
    ],
  }),

  opencode: definePanel({
    title: "OpenCode 配置管理",
    description: "管理 OpenCode 2 的模型配置与凭证，与下方 ~/.config/opencode/opencode.json 原生 JSON 双向同步。",
    supportsRawConfig: true,
    loginCommands: [{ label: "连接 Provider 凭证", command: "opencode auth login" }],
    docsUrl: "https://opencode.ai/docs/",
    sections: [
      {
        title: "默认模型与 Provider 密钥",
        fields: [
          config("model", "主模型", "text", undefined, "格式通常为 `provider/model-id`。"),
          config("small_model", "轻量模型"),
          secret("ANTHROPIC_API_KEY", "Anthropic API Key"),
          secret("OPENAI_API_KEY", "OpenAI API Key"),
        ],
      },
    ],
  }),

  openclaw: definePanel({
    title: "OpenClaw Gateway 配置",
    description: "配置 OpenClaw Gateway 连接信息，支持本地或远程 Gateway。",
    docsUrl: "https://github.com/openclaw/openclaw",
    sections: [
      {
        title: "Gateway 连接",
        fields: [
          text(
            "OPENCLAW_GATEWAY_URL",
            "Gateway URL",
            "http://127.0.0.1:18789",
            "留空则使用 openclaw 本地配置的 gateway.remote.url。",
          ),
          secret(
            "OPENCLAW_GATEWAY_TOKEN",
            "Gateway 认证 Token",
            "token",
            "建议使用 token-file 替代明文 Token，可通过 openclaw 命令行配置。",
          ),
          text("OPENCLAW_SESSION_KEY", "Session Key（可选）", "", "留空则自动分配隔离会话。"),
        ],
      },
    ],
  }),

  cline: definePanel({
    title: "Cline 配置",
    description: "Cline API 提供商和凭证保存在 ~/.cline/data/；可通过终端登录或配置本地模式变量。",
    loginCommands: [{ label: "使用 Cline 账号登录", command: "cline auth" }],
    docsUrl: "https://github.com/cline/cline",
    sections: [
      {
        title: "会话后端与更新",
        fields: [
          envSelect("CLINE_SESSION_BACKEND_MODE", "会话后端模式", [
            { value: "local", label: "local（本地模式，推荐）" },
            { value: "remote", label: "remote（云端模式）" },
          ]),
          envToggle("CLINE_NO_AUTO_UPDATE", "禁用自动更新", "防止 ACP 会话启动时阻塞在自更新流程。"),
        ],
      },
    ],
  }),

  hermes: definePanel({
    title: "Hermes 配置",
    description: "Hermes 将凭证写入 ~/.hermes/.env、模型与供应商配置写入 ~/.hermes/config.yaml。",
    supportsRawConfig: true,
    loginCommands: [
      { label: "运行 Hermes 设置", command: "hermes setup" },
      { label: "配置模型", command: "hermes model" },
    ],
    docsUrl: "https://github.com/NousResearch/hermes-agent",
    sections: [
      {
        title: "运行时目录与凭据",
        fields: [
          text(
            "HERMES_HOME",
            "HERMES_HOME（可选）",
            "~/.hermes",
            "留空使用默认 ~/.hermes 目录；可在下方直接编辑 config.yaml。",
          ),
          text("OPENAI_BASE_URL", "API Base URL（可选）", "https://api.openai.com/v1"),
          secret("OPENAI_API_KEY", "API Key（可选）", "sk-…"),
        ],
      },
    ],
  }),

  codebuddy: definePanel({
    title: "CodeBuddy 配置",
    description: "使用 API Key 认证。中国大陆需将环境设为「中国版（internal）」，iOA 版设为「iOA」；海外版不设置。",
    loginCommands: [{ label: "腾讯云账号登录", command: "codebuddy" }],
    docsUrl: "https://copilot.tencent.com/",
    sections: [
      {
        title: "环境与凭据",
        fields: [
          envSelect(
            "CODEBUDDY_INTERNET_ENVIRONMENT",
            "环境",
            [
              { value: "", label: "海外版（默认）" },
              { value: "internal", label: "中国版（internal）" },
              { value: "iOA", label: "iOA" },
              { value: "self_hosted", label: "私有化部署（self_hosted）" },
            ],
            "设置 CODEBUDDY_INTERNET_ENVIRONMENT。中国大陆必须选「中国版（internal）」。",
          ),
          secret("CODEBUDDY_API_KEY", "API Key", "sk-…", "保存为 CODEBUDDY_API_KEY；也可在终端运行 `codebuddy` 登录。"),
          text(
            "CODEBUDDY_BASE_URL",
            "私有化部署地址（可选）",
            "https://codebuddy.your-company.com",
            "保存为 CODEBUDDY_BASE_URL，仅私有化部署时填写。",
          ),
        ],
      },
    ],
  }),

  kimi: definePanel({
    title: "Kimi Code 配置",
    description: "支持 Kimi 订阅账号登录或 API Key，配置与 ~/.kimi/config.toml 同步。",
    supportsAuthStatus: true,
    supportsRawConfig: true,
    loginCommands: [
      { label: "中国区账号登录", command: "kimi login" },
      { label: "国际区账号登录", command: "kimi login --region global" },
    ],
    docsUrl: "https://github.com/MoonshotAI/kimi-cli",
    sections: [
      {
        title: "凭据与接入点",
        fields: [
          secret(
            "KIMI_MODEL_API_KEY",
            "API Key",
            "sk-…",
            "以 KIMI_MODEL_API_KEY 传入；留空则复用 `kimi login` 登录态。",
          ),
          text(
            "KIMI_MODEL_BASE_URL",
            "接入点 Base URL",
            "https://api.moonshot.cn/v1",
            "中国 = https://api.moonshot.cn/v1；国际 = https://api.moonshot.ai/v1；支持任意 OpenAI 兼容地址。",
          ),
          text("KIMI_MODEL_NAME", "模型名称", "kimi-k2-thinking"),
        ],
      },
      {
        title: "默认配置（~/.kimi/config.toml）",
        fields: [config("default_model", "默认模型"), config("default_thinking", "默认开启思考模式", "toggle")],
      },
    ],
  }),

  pi: definePanel({
    title: "Pi 配置",
    description:
      "Pi 使用模型提供方的 API Key 鉴权（~/.pi/agent/auth.json），默认配置保存在 ~/.pi/agent/settings.json。点击上方「安装」会自动安装 pi-acp 适配器及官方 pi 运行时（>= 0.81.0）。",
    supportsRawConfig: true,
    loginCommands: [
      { label: "手动安装官方 pi 运行时（可选）", command: "npm install -g @earendil-works/pi-coding-agent" },
    ],
    docsUrl: "https://github.com/badlogic/pi-mono",
    sections: [
      {
        title: "默认模型与思考级别",
        fields: [
          config("defaultProvider", "提供方（defaultProvider）"),
          config("defaultModel", "模型（defaultModel）"),
          config("defaultThinkingLevel", "思考级别", "select", [
            { value: "off", label: "关闭（off）" },
            { value: "minimal", label: "极低（minimal）" },
            { value: "low", label: "低（low）" },
            { value: "medium", label: "中（medium）" },
            { value: "high", label: "高（high）" },
            { value: "xhigh", label: "极高（xhigh）" },
            { value: "max", label: "最高（max）" },
          ]),
        ],
      },
      {
        title: "运行时与目录",
        fields: [
          text("PI_ACP_PI_COMMAND", "自定义 pi 命令或路径", "pi", "留空自动使用托管或 PATH 上的 pi（>= 0.81.0）。"),
          text("PI_CODING_AGENT_SESSION_DIR", "会话目录（可选）"),
        ],
      },
    ],
  }),

  grok: definePanel({
    title: "Grok 配置",
    description: "合并写入 ~/.grok/config.toml，保留其他键与注释。登录用 XAI_API_KEY 或 `grok login`。",
    supportsAuthStatus: true,
    supportsRawConfig: true,
    loginCommands: [{ label: "SuperGrok / X Premium+ 登录", command: "grok login" }],
    docsUrl: "https://x.ai",
    sections: [
      {
        title: "认证",
        fields: [
          envSelect(
            "GROK_AUTH_MODE",
            "认证方式",
            [
              { value: "subscription", label: "订阅登录（grok login）" },
              { value: "api_key", label: "XAI API 密钥" },
              { value: "custom", label: "自定义端点（BYO）" },
            ],
            "选择订阅登录时会自动屏蔽继承自 Shell 的 XAI_API_KEY，确保使用 ~/.grok/auth.json。",
          ),
          secret("XAI_API_KEY", "XAI API 密钥", "xai-…", "适用于无头运行；保存在该智能体的环境变量中。"),
        ],
      },
      {
        title: "权限与推理（~/.grok/config.toml）",
        fields: [
          config("permission_mode", "权限模式", "select", [
            { value: "default", label: "每次询问（default）" },
            { value: "acceptEdits", label: "自动批准编辑（acceptEdits）" },
            { value: "auto", label: "智能自动批准（auto）" },
            { value: "bypassPermissions", label: "跳过全部权限确认（bypassPermissions）" },
          ]),
          config("reasoning_effort", "推理级别", "select", [
            { value: "low", label: "低（更快）" },
            { value: "medium", label: "中（均衡）" },
            { value: "high", label: "高" },
            { value: "xhigh", label: "最高" },
          ]),
          config(
            "auto_compact_threshold",
            "自动压缩阈值（0-100）",
            "text",
            undefined,
            "达到上下文占用百分比时自动触发压缩。",
          ),
        ],
      },
    ],
  }),

  cursor: definePanel({
    title: "Cursor 配置",
    description: "支持浏览器订阅登录或 Cursor Dashboard API Key；支持 `--force` 自动批准开关。",
    supportsAuthStatus: true,
    loginCommands: [{ label: "终端登录（浏览器）", command: "cursor-agent login" }],
    docsUrl: "https://cursor.com/cli",
    sections: [
      {
        title: "认证与模型",
        fields: [
          envSelect(
            "CURSOR_AUTH_MODE",
            "认证方式",
            [
              { value: "subscription", label: "Cursor 订阅登录（默认）" },
              { value: "custom", label: "Cursor API 密钥" },
            ],
            "订阅模式下启动时自动清理继承的 CURSOR_API_KEY 与 GROK_BUILD_API_KEY。",
          ),
          secret("CURSOR_API_KEY", "Cursor API 密钥", "key_…", "在 cursor.com/dashboard 获取，用于无头/服务器环境。"),
          text("CURSOR_MODEL", "默认模型"),
        ],
      },
      {
        title: "权限",
        fields: [
          envToggle(
            "CURSOR_FORCE",
            "自动批准命令与编辑（--force）",
            "以 `cursor-agent acp --force` 启动会话，不再逐次弹出权限确认。",
          ),
        ],
      },
    ],
  }),

  "deepseek-harness": definePanel({
    title: "DeepSeek Harness 配置",
    description: "端点与密钥是启动时读取的环境变量；模型与推理档位在会话输入框中选择。",
    loginCommands: [{ label: "交互式配置登录", command: "deepseek-acp --setup" }],
    docsUrl: "https://github.com/deepseek-ai",
    sections: [
      {
        title: "连接与凭据",
        fields: [
          text("DEEPSEEK_ACP_PROVIDER", "连接来源（DEEPSEEK_ACP_PROVIDER）"),
          text(
            "DEEPSEEK_BASE_URL",
            "API 端点",
            "https://api.deepseek.com/anthropic",
            "留空使用官方端点。自定义端点须提供 DeepSeek 兼容 Anthropic 的 Messages API。",
          ),
          secret(
            "DEEPSEEK_API_KEY",
            "API 密钥",
            "sk-…",
            "以 DEEPSEEK_API_KEY 传入。`deepseek-acp --setup` 存下的密钥优先。",
          ),
          text("DEEPSEEK_ACP_MODEL", "默认模型（可选）"),
        ],
      },
    ],
  }),

  qoder: definePanel({
    title: "Qoder 配置",
    description: "支持浏览器账号登录或个人访问令牌；其余配置位于 ~/.qoder/settings.json（与 qoder CLI 共享）。",
    supportsAuthStatus: true,
    supportsRawConfig: true,
    loginCommands: [{ label: "终端浏览器登录", command: "qodercli login" }],
    docsUrl: "https://qoder.com",
    sections: [
      {
        title: "个人访问令牌与行为",
        fields: [
          secret(
            "QODER_PERSONAL_ACCESS_TOKEN",
            "个人访问令牌（PAT）",
            "用于无头 / 服务器环境",
            "留空则使用 qoder 账号登录。",
          ),
          config("model", "默认模型"),
          envToggle("QODER_EXPOSE_TOKEN_USAGE", "上报 Token 用量", "对应 `QODER_EXPOSE_TOKEN_USAGE=1`。"),
          envToggle(
            "QODER_ENABLE_AGENT_SESSIONS",
            "启用后台 Agent 会话",
            "默认关闭（`0`），由 TangWorks 统一管理会话。",
          ),
        ],
      },
    ],
  }),

  kiro: definePanel({
    title: "Kiro CLI 配置",
    description: "登录状态、agent 与 MCP 服务器保存在 ~/.kiro。模型、thinking 与思考等级在输入框按会话设置。",
    loginCommands: [{ label: "终端登录", command: "kiro-cli login" }],
    docsUrl: "https://kiro.dev/docs/getting-started/installation/",
    sections: [
      {
        title: "权限",
        fields: [
          envSelect(
            "KIRO_TRUST_ALL_TOOLS",
            "权限模式",
            [
              { value: "0", label: "运行工具前询问（默认）" },
              { value: "1", label: "信任所有工具（--trust-all-tools）" },
            ],
            "以 `--trust-all-tools` 启动：所有工具调用都不弹确认，包括执行命令和写文件。",
          ),
        ],
      },
      {
        title: "凭据（可选）",
        fields: [
          secret(
            "KIRO_API_KEY",
            "API Key（可选）",
            "kiro_…",
            "仅在无法浏览器登录时（服务器、Docker）需要；留空则用 `kiro-cli login` 账号。",
          ),
        ],
      },
    ],
  }),

  zcode: definePanel({
    title: "ZCode 运行时配置",
    description: "请先安装并登录官方 ZCode，TangWorks 仅托管安装 ACP 桥接器。检测失败时可手动指定 CLI 与 Node 路径。",
    docsUrl: "https://github.com/zai-org/ZCode",
    sections: [
      {
        title: "运行时覆盖（可选）",
        fields: [
          text("ZCODE_BIN", "ZCode CLI 路径（ZCODE_BIN）", "", "自动检测官方 zcode 失败时指定绝对路径。"),
          text("ZCODE_NODE", "Node.js 路径（ZCODE_NODE）", "", "指定运行 ZCode 所需的 Node.js 可执行文件。"),
        ],
      },
    ],
  }),

  trae: definePanel({
    title: "TRAE CLI 配置",
    description: "TRAE CLI 2.0 面向企业版用户。登录状态、技能和 MCP 服务器保存在 ~/.trae。",
    loginCommands: [{ label: "企业 SSO 登录", command: "traecli login" }],
    docsUrl: "https://www.trae.ai",
    sections: [
      {
        title: "企业凭据与地址（可选）",
        fields: [
          secret(
            "TRAECLI_PERSONAL_ACCESS_TOKEN",
            "个人访问令牌（PAT）",
            "pat_…",
            "用于无法浏览器登录的服务器/Docker；留空则使用 `traecli login` 登录态。",
          ),
          text(
            "TRAECLI_HOST",
            "企业 API 地址（TRAECLI_HOST）",
            "https://trae.your-company.com",
            "仅当组织在自有域名部署 TRAE 时填写；留空则用 TRAE 官方服务。",
          ),
          text("TRAE_HOME", "TRAE_HOME（可选）", "~/.trae"),
        ],
      },
    ],
  }),

  "command-code": definePanel({
    title: "Command Code 配置",
    description: "登录状态、技能和 MCP 服务器保存在 ~/.commandcode。模型、模式和推理强度在输入框选择。",
    loginCommands: [{ label: "终端登录", command: "command-code login" }],
    docsUrl: "https://commandcode.ai",
    sections: [
      {
        title: "无头 API 密钥（可选）",
        fields: [
          secret(
            "COMMAND_CODE_API_KEY",
            "API 密钥（可选）",
            "cc_…",
            "用于无法浏览器登录的服务器/Docker。以 COMMAND_CODE_API_KEY 传入，优先于 `command-code login`。",
          ),
        ],
      },
    ],
  }),

  "minimax-code": definePanel({
    title: "MiniMax Code 设置",
    description: "配置后重新连接。可用模型与权限模式由 mcode 在会话中提供。",
    loginCommands: [
      { label: "MiniMax 订阅（中国区）", command: "mcode login" },
      { label: "国际区账号", command: "mcode login --region global" },
    ],
    docsUrl: "https://github.com/MiniMax-AI/minimax-code#quick-start",
    sections: [],
  }),
};

/** 该 Agent 的专属面板；没有专属配置的内置/自定义 Agent 返回 `null`。 */
export function agentPanel(id: string): AgentPanelSpec | null {
  return PANELS[id] ?? null;
}
