//! The small part of a vendor's own configuration file the Agent SDK page can edit.
//!
//! Codex, Claude Code, OpenCode and Gemini keep a few high-frequency settings in their global
//! config file. TangWorks edits only the keys its panel shows and leaves everything else in
//! the file untouched, so hand-written providers, MCP servers and permissions survive a save.

use crate::AgentPaths;
use crate::catalog;
use crate::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Format {
    Toml,
    Json,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigFile {
    /// The vendor file the panel reads and writes.
    pub path: String,
    /// `toml` or `json`.
    pub format: String,
    /// One entry per panel key; a missing key is an empty string.
    pub values: BTreeMap<String, String>,
    pub exists: bool,
}

fn home(paths: &AgentPaths) -> PathBuf {
    paths.home_dir.clone().unwrap_or_else(|| PathBuf::from("."))
}

fn env_dir(paths: &AgentPaths, id: &str, name: &str, fallback: &str) -> PathBuf {
    if let Some(spec) = paths.provider_specs().into_iter().find(|spec| spec.id == id)
        && let Some((_, value)) = spec.env.iter().find(|(key, _)| key.eq_ignore_ascii_case(name))
        && !value.is_empty()
    {
        return PathBuf::from(value);
    }
    home(paths).join(fallback)
}

fn target(paths: &AgentPaths, id: &str) -> Option<(PathBuf, Format)> {
    let id = catalog::canonical_id(id);
    Some(match id {
        "codex-acp" => (env_dir(paths, id, "CODEX_HOME", ".codex").join("config.toml"), Format::Toml),
        "claude-acp" => (env_dir(paths, id, "CLAUDE_CONFIG_DIR", ".claude").join("settings.json"), Format::Json),
        "opencode" => {
            let base = std::env::var_os("XDG_CONFIG_HOME")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home(paths).join(".config"));
            (base.join("opencode").join("opencode.json"), Format::Json)
        }
        "gemini" => (env_dir(paths, id, "GEMINI_CLI_HOME", ".gemini").join("settings.json"), Format::Json),
        _ => return None,
    })
}

/// The keys the panel shows; a nested key uses `/` (`permissions/defaultMode`).
pub fn keys(id: &str) -> &'static [&'static str] {
    let id = catalog::canonical_id(id);
    match id {
        "codex-acp" => &["model", "sandbox_mode", "approval_policy"],
        "claude-acp" => &["model", "permissions/defaultMode"],
        "opencode" => &["model", "small_model"],
        "gemini" => &["model/name"],
        _ => &[],
    }
}

fn segments(key: &str) -> Vec<&str> {
    key.split('/').filter(|part| !part.is_empty()).collect()
}

fn json_get<'a>(value: &'a serde_json::Value, key: &str) -> Option<&'a serde_json::Value> {
    let mut current = value;
    for segment in segments(key) {
        current = current.get(segment)?;
    }
    Some(current)
}

fn json_set(value: &mut serde_json::Value, key: &str, next: Option<&str>) {
    let parts = segments(key);
    let Some((last, parents)) = parts.split_last() else { return };
    let mut current = value;
    for part in parents {
        if !current.is_object() {
            *current = serde_json::json!({});
        }
        current = current
            .as_object_mut()
            .expect("made an object")
            .entry((*part).to_owned())
            .or_insert_with(|| serde_json::json!({}));
    }
    let Some(object) = current.as_object_mut() else { return };
    match next {
        Some(text) => {
            object.insert((*last).to_owned(), serde_json::Value::String(text.to_owned()));
        }
        None => {
            object.remove(*last);
        }
    }
}

fn toml_string(value: &toml::Value) -> Option<String> {
    match value {
        toml::Value::String(text) => Some(text.clone()),
        toml::Value::Boolean(flag) => Some(flag.to_string()),
        toml::Value::Integer(number) => Some(number.to_string()),
        toml::Value::Float(number) => Some(number.to_string()),
        _ => None,
    }
}

fn read_toml(path: &Path) -> IdeResult<BTreeMap<String, String>> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(e.into()),
    };
    let table: toml::Table =
        toml::from_str(&text).map_err(|e| IdeError::invalid(format!("{}: {e}", path.display())))?;
    let mut values = BTreeMap::new();
    for key in keys("codex-acp") {
        if let Some(value) = table.get(*key).and_then(toml_string) {
            values.insert((*key).to_owned(), value);
        }
    }
    Ok(values)
}

fn write_toml(path: &Path, values: &BTreeMap<String, String>) -> IdeResult<()> {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let mut document: toml_edit::DocumentMut =
        text.parse().map_err(|e| IdeError::invalid(format!("{}: {e}", path.display())))?;
    for (key, value) in values {
        let key = key.as_str();
        if value.is_empty() {
            document.remove(key);
        } else {
            document[key] = toml_edit::value(value.as_str());
        }
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("toml.tmp");
    std::fs::write(&tmp, document.to_string())?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// Reads the panel keys from the agent's vendor file.
pub fn read(paths: &AgentPaths, id: &str) -> IdeResult<AgentConfigFile> {
    let id = catalog::canonical_id(id);
    let Some((path, format)) = target(paths, id) else {
        return Ok(AgentConfigFile {
            path: String::new(),
            format: String::new(),
            values: BTreeMap::new(),
            exists: false,
        });
    };
    let exists = path.is_file();
    let mut values = BTreeMap::new();
    match format {
        Format::Toml if exists => values = read_toml(&path)?,
        Format::Json if exists => {
            let text = std::fs::read_to_string(&path)?;
            let json: serde_json::Value =
                serde_json::from_str(&text).map_err(|e| IdeError::invalid(format!("{}: {e}", path.display())))?;
            for key in keys(id) {
                if let Some(value) = json_get(&json, key).and_then(|value| match value {
                    serde_json::Value::String(text) => Some(text.clone()),
                    serde_json::Value::Bool(flag) => Some(flag.to_string()),
                    serde_json::Value::Number(number) => Some(number.to_string()),
                    _ => None,
                }) {
                    values.insert((*key).to_owned(), value);
                }
            }
        }
        _ => {}
    }
    Ok(AgentConfigFile {
        path: path.display().to_string(),
        format: if format == Format::Toml { "toml" } else { "json" }.into(),
        values,
        exists,
    })
}

/// Writes only the given panel keys; an empty value removes the key.
pub fn write(paths: &AgentPaths, id: &str, values: &BTreeMap<String, String>) -> IdeResult<()> {
    let id = catalog::canonical_id(id);
    let Some((path, format)) = target(paths, id) else {
        return Err(IdeError::invalid(format!(
            "{} has no editable configuration file",
            catalog::agent(id).map(|a| a.name).unwrap_or(id)
        )));
    };
    match format {
        Format::Toml => write_toml(&path, values),
        Format::Json => {
            let text = std::fs::read_to_string(&path).unwrap_or_else(|_| "{}".into());
            let mut json: serde_json::Value =
                serde_json::from_str(&text).map_err(|e| IdeError::invalid(format!("{}: {e}", path.display())))?;
            if !json.is_object() {
                return Err(IdeError::invalid(format!("{} is not a JSON object", path.display())));
            }
            for (key, value) in values {
                json_set(&mut json, key, (!value.is_empty()).then_some(value.as_str()));
            }
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("json.tmp");
            let text = serde_json::to_string_pretty(&json)
                .map_err(|e| IdeError::internal(format!("could not serialize {}: {e}", path.display())))?;
            std::fs::write(&tmp, text)?;
            std::fs::rename(&tmp, &path)?;
            Ok(())
        }
    }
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
    fn codex_keys_round_trip_without_losing_other_tables() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let file = paths.home_dir.as_ref().unwrap().join(".codex").join("config.toml");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "model = \"old\"\n\n[mcp_servers.x]\ncommand = \"npx\"\n").unwrap();
        let values = BTreeMap::from([
            ("model".to_owned(), "gpt-5".to_owned()),
            ("sandbox_mode".to_owned(), "workspace-write".to_owned()),
        ]);
        write(&paths, "codex-acp", &values).unwrap();
        let read = read(&paths, "codex-acp").unwrap();
        assert_eq!(read.values["model"], "gpt-5");
        assert_eq!(read.values["sandbox_mode"], "workspace-write");
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("[mcp_servers.x]"), "{text}");
    }

    #[test]
    fn claude_nested_permission_is_written_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let values = BTreeMap::from([("permissions/defaultMode".to_owned(), "acceptEdits".to_owned())]);
        write(&paths, "claude-acp", &values).unwrap();
        assert_eq!(read(&paths, "claude-acp").unwrap().values["permissions/defaultMode"], "acceptEdits");
        write(&paths, "claude-acp", &BTreeMap::from([("permissions/defaultMode".to_owned(), String::new())])).unwrap();
        assert!(read(&paths, "claude-acp").unwrap().values.is_empty());
    }
}
