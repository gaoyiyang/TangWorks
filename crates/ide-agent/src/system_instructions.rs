//! Per-agent global instruction files (`CLAUDE.md`, `AGENTS.md`, …).
//!
//! These files already belong to each vendor CLI: Claude Code reads `~/.claude/CLAUDE.md`,
//! Codex reads `~/.codex/AGENTS.md`, and so on. Writing the file the vendor already loads is
//! more faithful than prefixing TangWorks prompts, and it keeps the instructions in effect
//! when the user runs the CLI outside TangWorks too.
//!
//! Paths mirror Codeg's `agent_system_instructions_path` for the agents whose file layout is
//! known. Agents without a global instructions file (Hermes, Cursor, MiniMax Code, OpenClaw)
//! return `None`, and the settings page hides the editor for them.

use crate::AgentPaths;
use crate::catalog;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SystemInstructions {
    /// The file the editor shows, even when it does not exist yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub content: Option<String>,
}

fn home(paths: &AgentPaths) -> PathBuf {
    paths.home_dir.clone().unwrap_or_else(|| PathBuf::from("."))
}

fn env_dir(paths: &AgentPaths, id: &str, names: &[&str], fallback: &str) -> PathBuf {
    // The agent's own configuration wins, exactly like the CLI does.
    if let Some(spec) = paths.provider_specs().into_iter().find(|spec| spec.id == id) {
        for name in names {
            if let Some((_, value)) = spec.env.iter().find(|(key, _)| key.eq_ignore_ascii_case(name))
                && !value.is_empty()
            {
                return PathBuf::from(value);
            }
        }
    }
    home(paths).join(fallback)
}

/// Codex and its forks load `AGENTS.override.md` while it holds text, otherwise `AGENTS.md`.
fn codex_style(dir: &Path) -> PathBuf {
    let override_file = dir.join("AGENTS.override.md");
    match std::fs::read_to_string(&override_file) {
        Ok(text) if !text.trim().is_empty() => override_file,
        _ => dir.join("AGENTS.md"),
    }
}

fn first_file(dir: &Path, names: &[&str]) -> PathBuf {
    names.iter().map(|name| dir.join(name)).find(|path| path.is_file()).unwrap_or_else(|| dir.join(names[0]))
}

/// The instructions file the agent actually loads, or `None` when it has no global one.
pub fn path(paths: &AgentPaths, id: &str) -> Option<PathBuf> {
    let id = catalog::canonical_id(id);
    Some(match id {
        "claude-acp" => env_dir(paths, id, &["CLAUDE_CONFIG_DIR"], ".claude").join("CLAUDE.md"),
        "codex-acp" => codex_style(&env_dir(paths, id, &["CODEX_HOME"], ".codex")),
        "gemini" => env_dir(paths, id, &["GEMINI_CLI_HOME"], ".gemini").join("GEMINI.md"),
        "antigravity" => home(paths).join(".gemini").join("AGENTS.md"),
        "opencode" => {
            let base = std::env::var_os("XDG_CONFIG_HOME")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home(paths).join(".config"));
            base.join("opencode").join("AGENTS.md")
        }
        "cline" => home(paths).join(".agents").join("AGENTS.md"),
        "codebuddy" => {
            first_file(&env_dir(paths, id, &["CODEBUDDY_CONFIG_DIR"], ".codebuddy"), &["CODEBUDDY.md", "CODEBUDDY.mdc"])
        }
        "kimi" => env_dir(paths, id, &["KIMI_CODE_HOME"], ".kimi-code").join("AGENTS.md"),
        "pi" => first_file(&home(paths).join(".pi").join("agent"), &["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"]),
        "grok" => env_dir(paths, id, &["GROK_HOME"], ".grok").join("AGENTS.md"),
        "deepseek-harness" => env_dir(paths, id, &["DSH_HOME"], ".deepseek").join("AGENTS.md"),
        "qoder" => env_dir(paths, id, &["QODER_CONFIG_DIR"], ".qoder").join("AGENTS.md"),
        "kiro" => env_dir(paths, id, &["KIRO_HOME"], ".kiro").join("steering").join("AGENTS.md"),
        "trae" => codex_style(&env_dir(paths, id, &["TRAE_HOME"], ".trae")),
        "command-code" => env_dir(paths, id, &["COMMAND_CODE_HOME"], ".command-code").join("AGENTS.md"),
        "zcode" => home(paths).join(".zcode").join("AGENTS.md"),
        // These keep user rules somewhere TangWorks cannot safely write (SOUL.md replaces
        // Hermes' persona, Cursor uses server-side rules, MiniMax moves its data dir).
        _ => return None,
    })
}

/// Reads the file for the editor. A missing file is `None` content, not an error.
pub fn load(paths: &AgentPaths, id: &str) -> SystemInstructions {
    let path = path(paths, id);
    let content = path.as_deref().and_then(|p| std::fs::read_to_string(p).ok());
    SystemInstructions { path: path.map(|p| p.display().to_string()), content }
}

/// Writes the agent's instructions file atomically. Empty content removes the file, which is
/// the only way to clear instructions the vendor CLI would otherwise keep loading.
pub fn save(paths: &AgentPaths, id: &str, content: &str) -> crate::IdeResult<()> {
    let path = path(paths, id).ok_or_else(|| {
        crate::IdeError::invalid(format!(
            "{} has no global instructions file",
            catalog::agent(id).map(|a| a.name).unwrap_or(id)
        ))
    })?;
    // A file we cannot read as text may be encoded or binary; replacing or deleting it would
    // destroy data the editor never showed, so refuse before checking empty content.
    if path.is_file() && std::fs::read(&path).ok().and_then(|bytes| String::from_utf8(bytes).ok()).is_none() {
        return Err(crate::IdeError::invalid(format!("{} is not UTF-8 text", path.display())));
    }
    if content.trim().is_empty() {
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => return Ok(()),
        }
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("md.tmp");
    std::fs::write(&tmp, content)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(home: &Path) -> AgentPaths {
        AgentPaths {
            project_root: home.to_path_buf(),
            store_dir: home.join("store"),
            worktrees_dir: home.join("worktrees"),
            models_file: home.join("models.json"),
            cli_dir: home.join("cli"),
            catalogs: Default::default(),
            custom_agents_dir: None,
            home_dir: Some(home.to_path_buf()),
            env_secrets: None,
        }
    }

    #[test]
    fn known_agents_get_their_vendor_file() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        assert!(path(&paths, "claude-acp").unwrap().ends_with("CLAUDE.md"));
        assert!(path(&paths, "codex-acp").unwrap().ends_with("AGENTS.md"));
        assert!(path(&paths, "gemini").unwrap().ends_with("GEMINI.md"));
        assert!(path(&paths, "antigravity").unwrap().ends_with("AGENTS.md"));
        assert!(path(&paths, "kiro").unwrap().ends_with("steering/AGENTS.md"));
        assert!(path(&paths, "hermes").is_none());
        assert!(path(&paths, "cursor").is_none());
    }

    #[test]
    fn save_writes_and_clears() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        save(&paths, "claude-acp", "Be terse.").unwrap();
        let loaded = load(&paths, "claude-acp");
        assert_eq!(loaded.content.as_deref(), Some("Be terse."));
        save(&paths, "claude-acp", "   ").unwrap();
        assert!(load(&paths, "claude-acp").content.is_none());
    }
}
