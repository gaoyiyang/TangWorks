/**
 * Codeg 智能体统一目录与安装指引。
 *
 * 为「设置 › 智能体 › 智能体配置」与「工作台 › 智能体」提供一致的：
 *  1. Codeg 核心智能体排序优先级
 *  2. 非 npm 独立安装型智能体的官方安装命令与下载链接
 */

/** Codeg 内置编码智能体排序优先级（确保设置页与工作台智能体页顺序完全一致） */
export const CODEG_AGENT_PRIORITY: readonly string[] = [
  "claude-acp",
  "codex-acp",
  "antigravity",
  "gemini",
  "deepseek-harness",
  "opencode",
  "cline",
  "openclaw",
  "codebuddy",
  "kimi",
  "cursor",
  "kiro",
  "pi",
  "grok",
  "qoder",
  "zcode",
  "trae",
  "command-code",
  "minimax-code",
  "hermes",
  "qwen",
  "qodercn",
  "goose",
  "auggie",
  "vibe",
  "omp",
  "copilot",
  "claude",
  "codex",
];

/** 返回智能体在 Codeg 矩阵中的排序权重，未收录的内置/自定义智能体排在后面 */
export function codegAgentRank(id: string): number {
  const idx = CODEG_AGENT_PRIORITY.indexOf(id);
  return idx >= 0 ? idx : CODEG_AGENT_PRIORITY.length;
}

export interface CodegInstallGuide {
  /** Windows PowerShell 推荐安装命令 */
  windowsCommand: string;
  /** macOS / Linux Shell 推荐安装命令 */
  unixCommand: string;
  /** 官方下载 / 文档地址 */
  url: string;
}

/** 独立二进制 / 官方安装器渠道的安装指引（完全对齐 Codeg `src-tauri/src/acp/registry.rs`） */
const CODEG_INSTALL_GUIDES: Record<string, CodegInstallGuide> = {
  antigravity: {
    windowsCommand: "irm https://antigravity.google/install.ps1 | iex",
    unixCommand: "curl -fsSL https://antigravity.google/install.sh | bash",
    url: "https://github.com/google-antigravity/antigravity-cli/releases",
  },
  "deepseek-harness": {
    windowsCommand: "npm install -g deepseek-acp",
    unixCommand: "npm install -g deepseek-acp",
    url: "https://github.com/deepseek-ai",
  },
  cursor: {
    windowsCommand: "irm 'https://cursor.com/install?win32=true' | iex",
    unixCommand: "curl https://cursor.com/install -fsS | bash",
    url: "https://cursor.com/cli",
  },
  kimi: {
    windowsCommand: "npm install -g @moonshot-ai/kimi-code",
    unixCommand: "npm install -g @moonshot-ai/kimi-code",
    url: "https://github.com/MoonshotAI/kimi-cli",
  },
  kiro: {
    windowsCommand: "curl -fsSL https://cli.kiro.dev/install | bash",
    unixCommand: "curl -fsSL https://cli.kiro.dev/install | bash",
    url: "https://kiro.dev/docs/getting-started/installation/",
  },
  grok: {
    windowsCommand: "npm install -g @xai-official/grok",
    unixCommand: "npm install -g @xai-official/grok",
    url: "https://x.ai",
  },
  qodercn: {
    windowsCommand: "npm install -g @qoder-ai/qodercli",
    unixCommand: "npm install -g @qoder-ai/qodercli",
    url: "https://qoder.com",
  },
  zcode: {
    windowsCommand: "npm install -g zcode-acp-server",
    unixCommand: "npm install -g zcode-acp-server",
    url: "https://zcode.dev",
  },
  trae: {
    windowsCommand: "npm install -g @trae-ai/trae-cli",
    unixCommand: "npm install -g @trae-ai/trae-cli",
    url: "https://www.trae.ai",
  },
  "minimax-code": {
    windowsCommand: "npm install -g @minimax-ai/code",
    unixCommand: "npm install -g @minimax-ai/code",
    url: "https://github.com/MiniMax-AI/minimax-code#quick-start",
  },
  goose: {
    windowsCommand: "irm https://github.com/block/goose/releases/download/stable/download_cli.ps1 | iex",
    unixCommand: "curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash",
    url: "https://block.github.io/goose/",
  },
  vibe: {
    windowsCommand: "uv tool install mistral-vibe",
    unixCommand: "uv tool install mistral-vibe",
    url: "https://github.com/mistralai/mistral-vibe",
  },
  hermes: {
    windowsCommand: "npm install -g hermes-agent",
    unixCommand: "npm install -g hermes-agent",
    url: "https://github.com/NousResearch/hermes-agent",
  },
};

function isWindowsPlatform(): boolean {
  return typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent);
}

/** 获取指定智能体当前操作系统对应的安装命令与官网地址 */
export function getCodegInstallGuide(id: string): { command: string; url: string } | null {
  const guide = CODEG_INSTALL_GUIDES[id];
  if (!guide) return null;
  return {
    command: isWindowsPlatform() ? guide.windowsCommand : guide.unixCommand,
    url: guide.url,
  };
}
