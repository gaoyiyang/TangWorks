//! The built-in agent catalog: the distribution, pinned version and adapter relation the
//! Agent SDK page and the bootstrap installer share.
//!
//! The IDs stay the ones TangWorks already uses in task files (`claude-acp`, `pi`, …);
//! Codeg's longer registry IDs are accepted as aliases so an imported or custom agent
//! keeps working.

#![allow(dead_code)]
/// How a built-in agent gets its executable.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Distribution {
    /// Installed into TangWorks' own npm prefix at `package@version`.
    Npx,
    /// Downloaded from the vendor's platform archive.
    Binary,
    /// Run through a managed `uv`/`uvx` tool chain.
    Uvx,
    /// The vendor's own installer puts it on `PATH`.
    System,
}

/// One built-in agent. Only the fields the catalog UI and installer need are here; the
/// launch command remains in [`crate::provider`].
#[derive(Clone, Copy, Debug)]
pub(crate) struct CatalogAgent {
    pub id: &'static str,
    pub name: &'static str,
    pub distribution: Distribution,
    /// Version pinned by the catalog (`None` for system-managed agents).
    pub version: Option<&'static str>,
    /// npm or uv package; `None` for binaries and system CLIs.
    pub package: Option<&'static str>,
    pub command: &'static str,
    pub args: &'static [&'static str],
    pub env: &'static [(&'static str, &'static str)],
    /// Lowest Node.js version the package supports.
    pub node_required: Option<&'static str>,
    /// Whether the agent takes the `tangtools` MCP server.
    pub supports_mcp: bool,
    /// How the adapter relates to the vendor CLI, shown in diagnostics.
    pub adapter_relation: Option<&'static str>,
    /// The vendor's installation page for `System` agents.
    pub install_url: Option<&'static str>,
}

const AGENTS: &[CatalogAgent] = &[
    CatalogAgent {
        id: "claude-acp",
        name: "Claude Code",
        distribution: Distribution::Npx,
        version: Some("0.115.1"),
        package: Some("@agentclientprotocol/claude-agent-acp"),
        command: "claude-agent-acp",
        args: &[],
        env: &[],
        node_required: Some("22.0.0"),
        supports_mcp: true,
        adapter_relation: Some(
            "Runs through the Claude Agent ACP adapter. It embeds the Claude SDK and shares ~/.claude sign-in; installing the separate `claude` CLI is not required.",
        ),
        install_url: None,
    },
    CatalogAgent {
        id: "codex-acp",
        name: "Codex CLI",
        distribution: Distribution::Npx,
        version: Some("2.13.0"),
        package: Some("@agentclientprotocol/codex-acp"),
        command: "codex-acp",
        args: &[],
        env: &[],
        node_required: Some("20.3.0"),
        supports_mcp: true,
        adapter_relation: Some(
            "Runs through the Codex ACP adapter. It embeds the Codex runtime and shares ~/.codex sign-in; installing the separate `codex` CLI is not required.",
        ),
        install_url: None,
    },
    CatalogAgent {
        id: "gemini",
        name: "Gemini CLI",
        distribution: Distribution::Npx,
        version: Some("0.60.0"),
        package: Some("@google/gemini-cli"),
        command: "gemini",
        args: &["--acp", "--skip-trust"],
        env: &[],
        node_required: Some("20.0.0"),
        supports_mcp: true,
        adapter_relation: None,
        install_url: None,
    },
    CatalogAgent {
        id: "openclaw",
        name: "OpenClaw",
        distribution: Distribution::Npx,
        version: Some("2026.9.8"),
        package: Some("openclaw"),
        command: "openclaw",
        args: &["acp"],
        env: &[],
        node_required: Some("24.16.0"),
        supports_mcp: false,
        adapter_relation: None,
        install_url: None,
    },
    CatalogAgent {
        id: "opencode",
        name: "OpenCode",
        distribution: Distribution::Binary,
        version: Some("2.4.5"),
        package: None,
        command: "opencode",
        args: &["acp"],
        env: &[],
        node_required: None,
        supports_mcp: true,
        adapter_relation: None,
        install_url: Some("https://github.com/anomalyco/opencode/releases"),
    },
    CatalogAgent {
        id: "cline",
        name: "Cline",
        distribution: Distribution::Npx,
        version: Some("3.0.76"),
        package: Some("cline"),
        command: "cline",
        args: &["--acp"],
        env: &[("CLINE_SESSION_BACKEND_MODE", "local"), ("CLINE_NO_AUTO_UPDATE", "1")],
        node_required: Some("22.0.0"),
        supports_mcp: true,
        adapter_relation: None,
        install_url: None,
    },
    CatalogAgent {
        id: "hermes",
        name: "Hermes Agent",
        distribution: Distribution::Npx,
        version: Some("0.23.6"),
        package: Some("hermes-agent"),
        command: "hermes",
        args: &["acp"],
        env: &[],
        node_required: Some("20.0.0"),
        supports_mcp: true,
        adapter_relation: Some(
            "A bootstrap package: install keeps npm lifecycle scripts enabled and verifies `hermes --version`.",
        ),
        install_url: None,
    },
    CatalogAgent {
        id: "codebuddy",
        name: "CodeBuddy",
        distribution: Distribution::Npx,
        version: Some("2.189.0"),
        package: Some("@tencent-ai/codebuddy-code"),
        command: "codebuddy",
        args: &["--acp"],
        env: &[],
        node_required: Some("22.0.0"),
        supports_mcp: true,
        adapter_relation: None,
        install_url: None,
    },
    CatalogAgent {
        id: "kimi",
        name: "Kimi Code",
        distribution: Distribution::Npx,
        version: Some("2.9.0"),
        package: Some("@moonshot-ai/kimi-code"),
        command: "kimi",
        args: &["acp"],
        env: &[],
        node_required: Some("22.19.0"),
        supports_mcp: true,
        adapter_relation: None,
        install_url: None,
    },
    CatalogAgent {
        id: "pi",
        name: "Pi",
        distribution: Distribution::Npx,
        version: Some("0.0.35"),
        package: Some("pi-acp"),
        command: "pi-acp",
        args: &[],
        env: &[("PI_ACP_ENABLE_EMBEDDED_CONTEXT", "true")],
        node_required: Some("22.0.0"),
        supports_mcp: true,
        adapter_relation: Some("Needs the Pi runtime >= 0.81.0; the `pi` binary can be installed separately."),
        install_url: None,
    },
    CatalogAgent {
        id: "grok",
        name: "Grok",
        distribution: Distribution::Npx,
        version: Some("1.0.104"),
        package: Some("@xai-official/grok"),
        command: "grok",
        args: &["agent", "stdio"],
        env: &[],
        node_required: Some("20.0.0"),
        supports_mcp: true,
        adapter_relation: Some("Also probes a native non-npm copy; pairs with its own OS sandbox."),
        install_url: None,
    },
    CatalogAgent {
        id: "cursor",
        name: "Cursor",
        distribution: Distribution::Binary,
        version: Some("2026.12.02-5c6ebdc"),
        package: None,
        command: "cursor-agent",
        args: &["acp"],
        env: &[],
        node_required: None,
        supports_mcp: true,
        adapter_relation: Some(
            "Installed as a directory tree; its `dist-package/cursor-agent` entry is verified after extraction.",
        ),
        install_url: Some("https://cursor.com/cli"),
    },
    CatalogAgent {
        id: "deepseek-harness",
        name: "DeepSeek Harness",
        distribution: Distribution::Npx,
        version: Some("0.14.0"),
        package: Some("deepseek-acp"),
        command: "deepseek-acp",
        args: &[],
        env: &[],
        node_required: Some("22.19.0"),
        supports_mcp: true,
        adapter_relation: Some("Supports native `_session/steering`; replaces the old `dsh --profile acp`."),
        install_url: None,
    },
    CatalogAgent {
        id: "qoder",
        name: "Qoder",
        distribution: Distribution::Npx,
        version: Some("1.1.106"),
        package: Some("@qoder-ai/qodercli"),
        command: "qodercli",
        args: &["--acp"],
        env: &[("QODER_EXPOSE_TOKEN_USAGE", "1"), ("QODER_ENABLE_AGENT_SESSIONS", "0")],
        node_required: Some("20.0.0"),
        supports_mcp: true,
        adapter_relation: None,
        install_url: None,
    },
    CatalogAgent {
        id: "antigravity",
        name: "Google Antigravity",
        distribution: Distribution::Binary,
        version: Some("1.5.25"),
        package: None,
        command: "agy",
        args: &["acp"],
        env: &[("AGY_CLI_DISABLE_AUTO_UPDATE", "1")],
        node_required: None,
        supports_mcp: true,
        adapter_relation: Some("Falls back to the system `agy` binary; newer releases come from GitHub."),
        install_url: Some("https://github.com/google-antigravity/antigravity-cli/releases"),
    },
    CatalogAgent {
        id: "kiro",
        name: "Kiro CLI",
        distribution: Distribution::System,
        version: None,
        package: None,
        command: "kiro-cli",
        args: &["acp"],
        env: &[],
        node_required: None,
        supports_mcp: true,
        adapter_relation: None,
        install_url: Some("https://kiro.dev/docs/getting-started/installation/"),
    },
    CatalogAgent {
        id: "zcode",
        name: "ZCode",
        distribution: Distribution::Npx,
        version: Some("0.105.0"),
        package: Some("zcode-acp-server"),
        command: "zcode-acp-server",
        args: &["server"],
        env: &[],
        node_required: Some("22.0.0"),
        supports_mcp: true,
        adapter_relation: Some("ACP adapter that also needs the vendor's `zcode` runtime and shares ~/.zcode."),
        install_url: None,
    },
    CatalogAgent {
        id: "trae",
        name: "TRAE CLI",
        distribution: Distribution::System,
        version: None,
        package: None,
        command: "traecli",
        args: &["acp", "serve"],
        env: &[],
        node_required: None,
        supports_mcp: true,
        adapter_relation: None,
        install_url: Some("https://www.trae.ai"),
    },
    CatalogAgent {
        id: "command-code",
        name: "Command Code",
        distribution: Distribution::Npx,
        version: Some("1.95.0"),
        package: Some("command-code"),
        command: "command-code",
        args: &["acp"],
        env: &[],
        node_required: Some("22.0.0"),
        supports_mcp: true,
        adapter_relation: None,
        install_url: None,
    },
    CatalogAgent {
        id: "minimax-code",
        name: "MiniMax Code",
        distribution: Distribution::System,
        version: None,
        package: None,
        command: "mcode",
        args: &["acp"],
        env: &[],
        node_required: None,
        supports_mcp: true,
        adapter_relation: None,
        install_url: Some("https://github.com/MiniMax-AI/minimax-code#quick-start"),
    },
];

/// Codeg registry IDs accepted as aliases for TangWorks' existing provider IDs.
const ALIASES: &[(&str, &str)] = &[
    ("openclaw-acp", "openclaw"),
    ("codebuddy-code", "codebuddy"),
    ("kimi-code", "kimi"),
    ("pi-acp", "pi"),
    ("grok-build", "grok"),
    ("deepseek-acp", "deepseek-harness"),
    ("qoder-cli", "qoder"),
    ("antigravity-acp", "antigravity"),
    ("kiro-cli", "kiro"),
    ("codeg-zcode-acp", "zcode"),
    ("codeg-trae-cli", "trae"),
    ("codeg-command-code", "command-code"),
    ("codeg-minimax-code", "minimax-code"),
];

pub(crate) fn canonical_id(id: &str) -> &str {
    ALIASES.iter().find(|(alias, _)| *alias == id).map(|(_, canonical)| *canonical).unwrap_or(id)
}

pub(crate) fn agent(id: &str) -> Option<&'static CatalogAgent> {
    let id = canonical_id(id);
    AGENTS.iter().find(|agent| agent.id == id)
}

pub(crate) fn agents() -> &'static [CatalogAgent] {
    AGENTS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_has_the_twenty_codeg_agents_and_resolves_aliases() {
        assert_eq!(AGENTS.len(), 20);
        assert_eq!(agent("deepseek-acp").unwrap().id, "deepseek-harness");
        assert_eq!(agent("codeg-command-code").unwrap().id, "command-code");
        assert!(agent("claude-acp").unwrap().package.is_some());
        assert!(agent("codex-acp").unwrap().package.is_some());
        assert_eq!(agent("opencode").unwrap().distribution, Distribution::Binary);
        assert_eq!(agent("kiro").unwrap().distribution, Distribution::System);
    }
}
