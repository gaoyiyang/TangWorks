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
    Yaml,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigFile {
    /// The vendor file the panel reads and writes.
    pub path: String,
    /// `toml`, `json` or `yaml`.
    pub format: String,
    /// One entry per panel key; a missing key is an empty string.
    pub values: BTreeMap<String, String>,
    pub exists: bool,
    /// 原始配置文件内容（供高级原始编辑器展示，只读或可编辑）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub raw_content: Option<String>,
    /// 配置文件是否仅供只读展示（例如 Antigravity 的 `settings.json`）。
    #[serde(default)]
    pub read_only: bool,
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

fn target(paths: &AgentPaths, id: &str) -> Option<(PathBuf, Format, bool)> {
    let id = catalog::canonical_id(id);
    Some(match id {
        "codex-acp" => (env_dir(paths, id, "CODEX_HOME", ".codex").join("config.toml"), Format::Toml, false),
        "claude-acp" => (env_dir(paths, id, "CLAUDE_CONFIG_DIR", ".claude").join("settings.json"), Format::Json, false),
        "opencode" => {
            let base = std::env::var_os("XDG_CONFIG_HOME")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home(paths).join(".config"));
            (base.join("opencode").join("opencode.json"), Format::Json, false)
        }
        "gemini" => (env_dir(paths, id, "GEMINI_CLI_HOME", ".gemini").join("settings.json"), Format::Json, false),
        "antigravity" => (
            env_dir(paths, id, "GEMINI_CLI_HOME", ".gemini").join("antigravity-cli").join("settings.json"),
            Format::Json,
            true,
        ),
        "grok" => (env_dir(paths, id, "GROK_HOME", ".grok").join("config.toml"), Format::Toml, false),
        "kimi" => (env_dir(paths, id, "KIMI_HOME", ".kimi").join("config.toml"), Format::Toml, false),
        "qoder" => (env_dir(paths, id, "QODER_CONFIG_DIR", ".qoder").join("settings.json"), Format::Json, false),
        "tangworker" => (crate::native::tangworker::home_dir(paths).join("settings.json"), Format::Json, false),
        "pi" => {
            (env_dir(paths, id, "PI_CODING_AGENT_DIR", ".pi").join("agent").join("settings.json"), Format::Json, false)
        }
        "hermes" => (env_dir(paths, id, "HERMES_HOME", ".hermes").join("config.yaml"), Format::Yaml, false),
        _ => return None,
    })
}

/// The keys the panel shows; a nested key uses `/` (`permissions/defaultMode`).
pub fn keys(id: &str) -> &'static [&'static str] {
    let id = catalog::canonical_id(id);
    match id {
        "codex-acp" => {
            &["model", "model_provider", "sandbox_mode", "approval_policy", "suppress_unstable_features_warning"]
        }
        "claude-acp" => &["model", "permissions/defaultMode"],
        "opencode" => &["model", "small_model"],
        "gemini" => &["model/name", "security/auth/selectedType"],
        "grok" => &["permission_mode", "reasoning_effort"],
        "kimi" => &["default_model", "default_thinking"],
        "qoder" => &["model"],
        "tangworker" => &["defaultProvider", "defaultModel", "defaultThinkingLevel"],
        "pi" => &["defaultProvider", "defaultModel", "defaultThinkingLevel"],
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

fn json_set(value: &mut serde_json::Value, key: &str, next: Option<&str>) -> IdeResult<()> {
    let parts = segments(key);
    let Some((last, parents)) = parts.split_last() else { return Ok(()) };
    if next.is_none() {
        // 删除键时仅沿已有对象路径遍历，绝不凭空创建空父对象
        let mut current = value;
        for part in parents {
            let Some(child) = current.as_object_mut().and_then(|obj| obj.get_mut(*part)) else {
                return Ok(());
            };
            current = child;
        }
        if let Some(object) = current.as_object_mut() {
            object.remove(*last);
        }
        return Ok(());
    }
    let mut current = value;
    for part in parents {
        let Some(obj) = current.as_object_mut() else {
            return Err(IdeError::invalid(format!("cannot set `{key}`: parent is not a JSON object")));
        };
        current = obj.entry((*part).to_owned()).or_insert_with(|| serde_json::json!({}));
    }
    let Some(object) = current.as_object_mut() else {
        return Err(IdeError::invalid(format!("cannot set `{key}`: parent is not a JSON object")));
    };
    if let Some(text) = next {
        object.insert((*last).to_owned(), serde_json::Value::String(text.to_owned()));
    }
    Ok(())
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

fn read_toml(path: &Path, id: &str) -> IdeResult<(BTreeMap<String, String>, String)> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((BTreeMap::new(), String::new())),
        Err(e) => return Err(e.into()),
    };
    let table: toml::Table =
        toml::from_str(&text).map_err(|e| IdeError::invalid(format!("{}: {e}", path.display())))?;
    let mut values = BTreeMap::new();
    for key in keys(id) {
        if let Some(value) = table.get(*key).and_then(toml_string) {
            values.insert((*key).to_owned(), value);
        }
    }
    Ok((values, text))
}

fn write_toml(path: &Path, values: &BTreeMap<String, String>) -> IdeResult<()> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let mut document: toml_edit::DocumentMut =
        text.parse().map_err(|e| IdeError::invalid(format!("{}: {e}", path.display())))?;
    for (key, value) in values {
        let key = key.as_str();
        if value.is_empty() {
            document.remove(key);
        } else if matches!(key, "suppress_unstable_features_warning" | "default_thinking")
            && matches!(value.as_str(), "true" | "false" | "1" | "0")
        {
            document[key] = toml_edit::value(matches!(value.as_str(), "true" | "1"));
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
    let Some((path, format, read_only)) = target(paths, id) else {
        return Ok(AgentConfigFile {
            path: String::new(),
            format: String::new(),
            values: BTreeMap::new(),
            exists: false,
            raw_content: None,
            read_only: false,
        });
    };
    let exists = path.is_file();
    let mut values = BTreeMap::new();
    let mut raw_content = None;
    match format {
        Format::Toml if exists => {
            let (parsed, text) = read_toml(&path, id)?;
            values = parsed;
            raw_content = Some(text);
        }
        Format::Json if exists => {
            let text = std::fs::read_to_string(&path)?;
            if !keys(id).is_empty() {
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
            raw_content = Some(text);
        }
        Format::Yaml if exists => {
            raw_content = std::fs::read_to_string(&path).ok();
        }
        _ => {}
    }
    Ok(AgentConfigFile {
        path: path.display().to_string(),
        format: match format {
            Format::Toml => "toml",
            Format::Json => "json",
            Format::Yaml => "yaml",
        }
        .into(),
        values,
        exists,
        raw_content,
        read_only,
    })
}

/// Writes only the given panel keys; an empty value removes the key.
pub fn write(paths: &AgentPaths, id: &str, values: &BTreeMap<String, String>) -> IdeResult<()> {
    let id = catalog::canonical_id(id);
    let Some((path, format, read_only)) = target(paths, id) else {
        return Err(IdeError::invalid(format!(
            "{} has no editable configuration file",
            catalog::agent(id).map(|a| a.name).unwrap_or(id)
        )));
    };
    if read_only || format == Format::Yaml {
        return Err(IdeError::invalid(format!("{} configuration file is read-only for structured edits", id)));
    }
    // 严格校验写入键白名单，防止越权覆写配置文件中面板之外的敏感项
    let allowed = keys(id);
    for key in values.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(IdeError::invalid(format!("unsupported configuration key `{key}` for {id}")));
        }
    }
    match format {
        Format::Toml => write_toml(&path, values),
        Format::Json => {
            let text = match std::fs::read_to_string(&path) {
                Ok(text) => text,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => "{}".into(),
                Err(e) => return Err(e.into()),
            };
            let mut json: serde_json::Value =
                serde_json::from_str(&text).map_err(|e| IdeError::invalid(format!("{}: {e}", path.display())))?;
            if !json.is_object() {
                return Err(IdeError::invalid(format!("{} is not a JSON object", path.display())));
            }
            for (key, value) in values {
                json_set(&mut json, key, (!value.is_empty()).then_some(value.as_str()))?;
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
        Format::Yaml => unreachable!(),
    }
}

/// 原子写入原始配置文件内容（供高级原始编辑器使用；校验语法格式且拒绝写入只读文件）。
pub fn write_raw(paths: &AgentPaths, id: &str, raw: &str) -> IdeResult<()> {
    let id = catalog::canonical_id(id);
    let Some((path, format, read_only)) = target(paths, id) else {
        return Err(IdeError::invalid(format!(
            "{} has no editable configuration file",
            catalog::agent(id).map(|a| a.name).unwrap_or(id)
        )));
    };
    if read_only {
        return Err(IdeError::invalid(format!("{} configuration file is read-only", id)));
    }
    match format {
        Format::Toml => {
            let _: toml_edit::DocumentMut = raw.parse().map_err(|e| IdeError::invalid(format!("invalid TOML: {e}")))?;
        }
        Format::Json => {
            let parsed: serde_json::Value =
                serde_json::from_str(raw).map_err(|e| IdeError::invalid(format!("invalid JSON: {e}")))?;
            if !parsed.is_object() {
                return Err(IdeError::invalid("JSON config root must be an object"));
            }
        }
        Format::Yaml => {}
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let ext = match format {
        Format::Toml => "toml.tmp",
        Format::Json => "json.tmp",
        Format::Yaml => "yaml.tmp",
    };
    let tmp = path.with_extension(ext);
    std::fs::write(&tmp, raw)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentAuthStatus {
    /// `loggedIn` | `notLoggedIn` | `notInstalled` | `unknown`
    pub status: String,
    pub detail: String,
}

/// 探测智能体登录认证状态（结合凭证文件、环境变量与轻量 CLI status 检查）。
pub fn auth_status(paths: &AgentPaths, id: &str) -> AgentAuthStatus {
    let id = catalog::canonical_id(id);
    let specs = paths.provider_specs();
    let spec = specs.iter().find(|s| s.id == id);
    let has_env = |keys: &[&str]| -> bool {
        spec.is_some_and(|s| {
            keys.iter().any(|k| {
                s.env.iter().any(|(ek, ev)| ek.eq_ignore_ascii_case(k) && !ev.trim().is_empty())
                    || std::env::var(k).is_ok_and(|v| !v.trim().is_empty())
            })
        })
    };
    let h = home(paths);
    let file_exists = |p: PathBuf| p.is_file() && std::fs::metadata(&p).is_ok_and(|m| m.len() > 2);

    match id {
        "antigravity" => {
            if has_env(&["AGY_LLM_GATEWAY_URL", "GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
                return AgentAuthStatus { status: "loggedIn".into(), detail: "API Key / Gateway 已配置".into() };
            }
            let dir = env_dir(paths, id, "GEMINI_CLI_HOME", ".gemini");
            if file_exists(dir.join("antigravity-cli").join("oauth_creds.json"))
                || file_exists(dir.join("oauth_creds.json"))
                || file_exists(dir.join("google_accounts.json"))
            {
                return AgentAuthStatus {
                    status: "loggedIn".into(), detail: "已通过 Google 账号缓存登录".into()
                };
            }
            AgentAuthStatus {
                status: "notLoggedIn".into(), detail: "未检测到登录凭据，请先登录或配置 API Key".into()
            }
        }
        "codex-acp" => {
            if has_env(&["OPENAI_API_KEY"]) {
                return AgentAuthStatus { status: "loggedIn".into(), detail: "OPENAI_API_KEY 已配置".into() };
            }
            let dir = env_dir(paths, id, "CODEX_HOME", ".codex");
            if file_exists(dir.join("auth.json")) {
                return AgentAuthStatus {
                    status: "loggedIn".into(), detail: "已通过 ~/.codex/auth.json 登录".into()
                };
            }
            AgentAuthStatus {
                status: "notLoggedIn".into(),
                detail: "未登录（可运行 `codex login` 或配置 API Key）".into(),
            }
        }
        "claude-acp" => {
            if has_env(&["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
                return AgentAuthStatus { status: "loggedIn".into(), detail: "API Key / Auth Token 已配置".into() };
            }
            let dir = env_dir(paths, id, "CLAUDE_CONFIG_DIR", ".claude");
            if file_exists(dir.join(".credentials.json")) {
                return AgentAuthStatus { status: "loggedIn".into(), detail: "已通过 Claude 订阅登录".into() };
            }
            AgentAuthStatus {
                status: "notLoggedIn".into(),
                detail: "未检测到凭据（可运行 `claude` 登录或填 API Key）".into(),
            }
        }
        "cursor" => {
            if has_env(&["CURSOR_API_KEY"]) {
                return AgentAuthStatus { status: "loggedIn".into(), detail: "CURSOR_API_KEY 已配置".into() };
            }
            let Some(s) = spec else {
                return AgentAuthStatus { status: "notInstalled".into(), detail: "cursor-agent 未安装".into() };
            };
            if !crate::provider::installed_with_env(s.executable(), &s.env) {
                return AgentAuthStatus { status: "notInstalled".into(), detail: "cursor-agent 未安装".into() };
            }
            AgentAuthStatus {
                status: "unknown".into(),
                detail: "请确认已运行 `cursor-agent login` 或配置 CURSOR_API_KEY".into(),
            }
        }
        "qoder" => {
            if has_env(&["QODER_PERSONAL_ACCESS_TOKEN"]) {
                return AgentAuthStatus {
                    status: "loggedIn".into(),
                    detail: "QODER_PERSONAL_ACCESS_TOKEN 已配置".into(),
                };
            }
            let dir = env_dir(paths, id, "QODER_CONFIG_DIR", ".qoder");
            if file_exists(dir.join("auth.json")) || file_exists(dir.join("credentials.json")) {
                return AgentAuthStatus { status: "loggedIn".into(), detail: "已通过 Qoder 账号登录".into() };
            }
            AgentAuthStatus {
                status: "notLoggedIn".into(),
                detail: "未检测到登录（可运行 `qodercli login` 或填 PAT）".into(),
            }
        }
        "kimi" => {
            if has_env(&["KIMI_MODEL_API_KEY"]) {
                return AgentAuthStatus { status: "loggedIn".into(), detail: "KIMI_MODEL_API_KEY 已配置".into() };
            }
            let dir = env_dir(paths, id, "KIMI_HOME", ".kimi");
            if file_exists(dir.join("config.toml")) {
                return AgentAuthStatus { status: "loggedIn".into(), detail: "已配置 ~/.kimi/config.toml".into() };
            }
            AgentAuthStatus {
                status: "notLoggedIn".into(),
                detail: "未登录（可运行 `kimi login` 或配置 API Key）".into(),
            }
        }
        "grok" => {
            if has_env(&["XAI_API_KEY"]) {
                return AgentAuthStatus { status: "loggedIn".into(), detail: "XAI_API_KEY 已配置".into() };
            }
            if file_exists(h.join(".grok").join("auth.json")) {
                return AgentAuthStatus {
                    status: "loggedIn".into(), detail: "已通过 ~/.grok/auth.json 登录".into()
                };
            }
            AgentAuthStatus {
                status: "notLoggedIn".into(),
                detail: "未登录（可运行 `grok login` 或填 XAI_API_KEY）".into(),
            }
        }
        _ => AgentAuthStatus { status: "unknown".into(), detail: String::new() },
    }
}

/// 清除指定智能体的本地缓存登录凭据（目前用于 Google Antigravity 切换/退出账号）。
pub fn sign_out(paths: &AgentPaths, id: &str) -> IdeResult<()> {
    let id = catalog::canonical_id(id);
    if id != "antigravity" {
        return Err(IdeError::invalid(format!("{id} does not support in-app sign out")));
    }
    let dir = env_dir(paths, id, "GEMINI_CLI_HOME", ".gemini");
    let candidates = [
        dir.join("antigravity-cli").join("oauth_creds.json"),
        dir.join("antigravity-cli").join("google_accounts.json"),
        dir.join("antigravity-cli").join("mcp-oauth-tokens.json"),
        dir.join("oauth_creds.json"),
        dir.join("google_accounts.json"),
    ];
    for file in candidates {
        match std::fs::remove_file(&file) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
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
