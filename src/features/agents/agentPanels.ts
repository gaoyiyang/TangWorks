/**
 * 每个内置 Agent 的专属配置面板（Phase 4）。
 *
 * 数据驱动：字段要么写入 Agent 自己的环境变量（`source: "env"`），要么写入厂商配置文件
 * （`source: "config"`，目前 Codex / Claude Code / OpenCode / Gemini 有可安全读写的
 * 全局配置文件）。这样新增 Agent 只需要加一条描述，不必再写一个组件。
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

export interface AgentPanelSpec {
  title: string;
  description: string;
  fields: readonly AgentPanelField[];
  /** 官方登录命令；设置页只提供复制，不替用户执行。 */
  loginCommand?: string;
  docsUrl?: string;
}
const text = (key: string, label: string, placeholder?: string): AgentPanelField => ({
  key,
  label,
  kind: "text",
  source: "env",
  placeholder,
});

const secret = (key: string, label = "API key"): AgentPanelField => ({
  key,
  label,
  kind: "password",
  source: "env",
  placeholder: "sk-…",
});

const config = (
  key: string,
  label: string,
  kind: AgentPanelField["kind"] = "text",
  options?: AgentPanelField["options"],
): AgentPanelField => ({ key, label, kind, source: "config", options });

const envToggle = (key: string, label: string): AgentPanelField => ({ key, label, kind: "toggle", source: "env" });

const PANELS: Record<string, AgentPanelSpec> = {
  "claude-acp": {
    title: "Claude Code",
    description: "Settings are written to ~/.claude/settings.json and the agent environment.",
    fields: [
      config("model", "Model", "text"),
      config("permissions/defaultMode", "Permission mode", "select", [
        { value: "default", label: "default" },
        { value: "acceptEdits", label: "acceptEdits" },
        { value: "plan", label: "plan" },
        { value: "bypassPermissions", label: "bypassPermissions" },
      ]),
      text("ANTHROPIC_BASE_URL", "Base URL"),
      secret("ANTHROPIC_AUTH_TOKEN"),
      text("ANTHROPIC_SMALL_FAST_MODEL", "Small model"),
    ],
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
  },
  "codex-acp": {
    title: "Codex CLI",
    description: "Settings are written to ~/.codex/config.toml and the agent environment.",
    fields: [
      config("model", "Model"),
      config("sandbox_mode", "Sandbox mode", "select", [
        { value: "read-only", label: "read-only" },
        { value: "workspace-write", label: "workspace-write" },
        { value: "danger-full-access", label: "danger-full-access" },
      ]),
      config("approval_policy", "Approval policy", "select", [
        { value: "untrusted", label: "untrusted" },
        { value: "on-failure", label: "on-failure" },
        { value: "on-request", label: "on-request" },
        { value: "never", label: "never" },
      ]),
      text("OPENAI_BASE_URL", "Base URL"),
      secret("OPENAI_API_KEY"),
    ],
    loginCommand: "codex login",
    docsUrl: "https://github.com/openai/codex",
  },
  gemini: {
    title: "Gemini CLI",
    description: "Settings are written to ~/.gemini/settings.json and the agent environment.",
    fields: [config("model/name", "Model"), secret("GEMINI_API_KEY"), text("GOOGLE_GEMINI_BASE_URL", "Base URL")],
    loginCommand: "gemini",
    docsUrl: "https://github.com/google-gemini/gemini-cli",
  },
  openclaw: {
    title: "OpenClaw",
    description: "Values are passed to the agent as environment variables.",
    fields: [text("OPENCLAW_HOME", "Home directory"), text("OPENCLAW_MODEL", "Model")],
    docsUrl: "https://github.com/openclaw/openclaw",
  },
  opencode: {
    title: "OpenCode",
    description: "Settings are written to ~/.config/opencode/opencode.json; provider keys go in the environment.",
    fields: [
      config("model", "Model"),
      config("small_model", "Small model"),
      secret("ANTHROPIC_API_KEY"),
      secret("OPENAI_API_KEY"),
    ],
    loginCommand: "opencode auth login",
    docsUrl: "https://opencode.ai/docs/",
  },
  cline: {
    title: "Cline",
    description: "Values are passed to the agent as environment variables.",
    fields: [secret("CLINE_API_KEY"), text("CLINE_MODEL", "Model"), text("CLINE_BASE_URL", "Base URL")],
    docsUrl: "https://github.com/cline/cline",
  },
  hermes: {
    title: "Hermes Agent",
    description: "Choose the Hermes profile and the model it should use.",
    fields: [
      text("HERMES_PROFILE", "Profile", "default"),
      text("HERMES_MODEL", "Model"),
      text("HERMES_BASE_URL", "Base URL"),
      secret("HERMES_API_KEY"),
    ],
    docsUrl: "https://github.com/NousResearch/hermes-agent",
  },
  codebuddy: {
    title: "CodeBuddy",
    description: "Values are passed to the agent as environment variables.",
    fields: [secret("CODEBUDDY_API_KEY"), text("CODEBUDDY_MODEL", "Model"), text("CODEBUDDY_BASE_URL", "Base URL")],
    docsUrl: "https://copilot.tencent.com/",
  },
  kimi: {
    title: "Kimi Code",
    description: "Values are passed to the agent as environment variables.",
    fields: [secret("MOONSHOT_API_KEY"), text("KIMI_MODEL", "Model"), text("MOONSHOT_BASE_URL", "Base URL")],
    docsUrl: "https://github.com/MoonshotAI/kimi-cli",
  },
  pi: {
    title: "Pi",
    description: "Values are passed to the agent as environment variables.",
    fields: [secret("PI_API_KEY"), text("PI_MODEL", "Model"), text("PI_BASE_URL", "Base URL")],
    docsUrl: "https://github.com/badlogic/pi-mono",
  },
  grok: {
    title: "Grok",
    description: "Values are passed to the agent as environment variables.",
    fields: [secret("XAI_API_KEY"), text("GROK_MODEL", "Model")],
    docsUrl: "https://x.ai",
  },
  cursor: {
    title: "Cursor",
    description: "Sign in through the Cursor CLI; the API key field is optional for automation.",
    fields: [secret("CURSOR_API_KEY"), text("CURSOR_MODEL", "Model")],
    loginCommand: "cursor-agent login",
    docsUrl: "https://cursor.com/cli",
  },
  "deepseek-harness": {
    title: "DeepSeek Harness",
    description: "Values are passed to the agent as environment variables.",
    fields: [secret("DEEPSEEK_API_KEY"), text("DEEPSEEK_MODEL", "Model"), text("DEEPSEEK_BASE_URL", "Base URL")],
    docsUrl: "https://github.com/deepseek-ai",
  },
  qoder: {
    title: "Qoder",
    description: "Values are passed to the agent as environment variables.",
    fields: [
      secret("QODER_PERSONAL_ACCESS_TOKEN", "Account token"),
      text("QODER_MODEL", "Model"),
      envToggle("QODER_EXPOSE_TOKEN_USAGE", "Expose token usage"),
      envToggle("QODER_ENABLE_AGENT_SESSIONS", "Agent sessions"),
    ],
    docsUrl: "https://qoder.com",
  },
  antigravity: {
    title: "Google Antigravity",
    description: "Sign in with `agy acp --login`; the launcher shares ~/.gemini with the CLI.",
    fields: [text("AGY_MODEL", "Model"), envToggle("AGY_CLI_DISABLE_AUTO_UPDATE", "Disable auto update")],
    loginCommand: "agy acp --login",
    docsUrl: "https://github.com/google-antigravity/antigravity-cli",
  },
  kiro: {
    title: "Kiro CLI",
    description: "Values are passed to the agent as environment variables.",
    fields: [text("KIRO_MODEL", "Model"), text("KIRO_HOME", "Home directory")],
    docsUrl: "https://kiro.dev/docs/getting-started/installation/",
  },
  zcode: {
    title: "ZCode",
    description: "ZCode also needs the official `zcode` runtime; sign in through it.",
    fields: [secret("ZCODE_API_KEY"), text("ZCODE_MODEL", "Model")],
    docsUrl: "https://github.com/zai-org/ZCode",
  },
  trae: {
    title: "TRAE CLI",
    description: "Values are passed to the agent as environment variables.",
    fields: [
      secret("TRAECLI_PERSONAL_ACCESS_TOKEN", "Account token"),
      text("TRAE_MODEL", "Model"),
      text("TRAE_HOME", "Home directory"),
    ],
    docsUrl: "https://www.trae.ai",
  },
  "command-code": {
    title: "Command Code",
    description: "Values are passed to the agent as environment variables.",
    fields: [secret("COMMAND_CODE_API_KEY"), text("COMMAND_CODE_MODEL", "Model")],
    docsUrl: "https://commandcode.ai",
  },
  "minimax-code": {
    title: "MiniMax Code",
    description: "Values are passed to the agent as environment variables.",
    fields: [secret("MINIMAX_API_KEY"), text("MINIMAX_MODEL", "Model")],
    docsUrl: "https://github.com/MiniMax-AI/minimax-code#quick-start",
  },
};

/** 该 Agent 的专属面板；没有专属配置的内置/自定义 Agent 返回 `null`。 */
export function agentPanel(id: string): AgentPanelSpec | null {
  return PANELS[id] ?? null;
}
