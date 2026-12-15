//! Structured preflight checks and an environment diagnostics report for one agent.
//!
//! The Agent SDK page runs these once per selected agent: they explain *why* an agent cannot
//! start (missing adapter, old Node.js, missing system CLI) before a session is opened, and
//! offer the fixes the page already knows how to run.
//!
//! The checks mirror Codeg's five-row layout per distribution:
//! - `npx`: adapter, version, Node.js, npm, Node.js version;
//! - `binary`: managed binary, version, platform;
//! - `uvx`: ACP package, uv/uvx, Python runtime;
//! - `system`: system CLI, local version.

use crate::catalog::{self, Distribution};
use crate::{AgentPaths, provider};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PreflightStatus {
    Pass,
    Warn,
    Fail,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum FixActionKind {
    /// Installs the catalog package into the managed prefix (or downloads the binary).
    Install,
    /// Upgrades a managed install to the catalog's pinned version.
    Upgrade,
    /// Installs a specific version typed by the user.
    CustomVersion,
    /// Removes the managed install and installs it again.
    CleanReinstall,
    /// Uninstalls/removes the agent from the list.
    Uninstall,
    /// Opens a documentation / download page.
    OpenUrl,
    /// Copies the vendor's own install command.
    CopyCommand,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FixAction {
    pub label: String,
    pub kind: FixActionKind,
    /// A URL, a version, or a shell command, depending on `kind`.
    pub payload: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CheckItem {
    pub id: String,
    pub label: String,
    pub status: PreflightStatus,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub detail: Option<String>,
    pub fixes: Vec<FixAction>,
}

/// The adapter/vendor-CLI split for agents that run through an ACP adapter.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AdapterInfo {
    pub adapter_package: String,
    pub adapter_cmd: String,
    pub adapter_installed: bool,
    pub native_cmd: String,
    pub native_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub native_path: Option<String>,
    pub native_required: bool,
    pub shared_config_dir: String,
    pub docs_url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PreflightResult {
    pub agent_id: String,
    pub agent_name: String,
    pub passed: bool,
    pub checks: Vec<CheckItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub adapter: Option<AdapterInfo>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DiagLevel {
    Ok,
    Warn,
    Fail,
    Info,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DiagCheck {
    pub label: String,
    pub value: String,
    pub level: DiagLevel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub hint: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DiagSection {
    pub title: String,
    pub checks: Vec<DiagCheck>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsVerdict {
    pub level: DiagLevel,
    pub code: String,
    pub summary: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentDiagnosticsReport {
    pub generated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub agent_id: Option<String>,
    pub verdict: DiagnosticsVerdict,
    pub sections: Vec<DiagSection>,
    /// The same content as one copyable plain-text report.
    pub plain_text: String,
}

fn pass(id: &str, label: &str, summary: impl Into<String>) -> CheckItem {
    CheckItem {
        id: id.into(),
        label: label.into(),
        status: PreflightStatus::Pass,
        summary: summary.into(),
        detail: None,
        fixes: Vec::new(),
    }
}

fn warn(id: &str, label: &str, summary: impl Into<String>) -> CheckItem {
    CheckItem {
        id: id.into(),
        label: label.into(),
        status: PreflightStatus::Warn,
        summary: summary.into(),
        detail: None,
        fixes: Vec::new(),
    }
}

fn fail(id: &str, label: &str, summary: impl Into<String>, fixes: Vec<FixAction>) -> CheckItem {
    CheckItem {
        id: id.into(),
        label: label.into(),
        status: PreflightStatus::Fail,
        summary: summary.into(),
        detail: None,
        fixes,
    }
}

fn install_fix(label: impl Into<String>) -> FixAction {
    FixAction { label: label.into(), kind: FixActionKind::Install, payload: String::new() }
}

fn open_fix(label: impl Into<String>, url: &str) -> FixAction {
    FixAction { label: label.into(), kind: FixActionKind::OpenUrl, payload: url.into() }
}

fn copy_fix(label: impl Into<String>, command: &str) -> FixAction {
    FixAction { label: label.into(), kind: FixActionKind::CopyCommand, payload: command.into() }
}

fn search_path() -> std::ffi::OsString {
    ide_core::tool_path::search_path()
}

/// 短时缓存 `node` / `npm` 探测结果（以 `search_path` 为键，10 秒 TTL），
/// 避免在设置页快速切换 npx 智能体时反复 spawn `node --version` 造成切换卡顿。
struct NodeProbeCache {
    search_path: std::ffi::OsString,
    checked_at: Instant,
    node: Option<PathBuf>,
    node_version: Option<String>,
    npm: Option<PathBuf>,
}

fn probe_node_and_npm(paths: &AgentPaths) -> (Option<PathBuf>, Option<String>, Option<PathBuf>) {
    static CACHE: OnceLock<Mutex<Option<NodeProbeCache>>> = OnceLock::new();
    // 若本地已安装 TangWorks 托管版 Node.js，先将其 bin 目录注册进进程兜底 PATH，确保重启后无需手动配置即可识别为 PASS
    if let Some(tools_root) = paths.tools_dir()
        && let Some((managed_node, _managed_npm)) = ide_tools::node::managed_node_executables(&tools_root)
        && let Some(bin_dir) = managed_node.parent()
    {
        ide_core::tool_path::register_extra_bin_dir(bin_dir.to_path_buf());
    }
    let sp = search_path();
    let now = Instant::now();
    let lock = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = lock.lock()
        && let Some(cached) = guard.as_ref()
        && cached.search_path == sp
        && now.duration_since(cached.checked_at) < Duration::from_secs(10)
    {
        return (cached.node.clone(), cached.node_version.clone(), cached.npm.clone());
    }
    let node = ide_core::process::find_executable("node", &sp);
    let node_version = node.as_deref().and_then(version_output);
    let npm = ide_core::process::find_executable("npm", &sp);
    if let Ok(mut guard) = lock.lock() {
        *guard = Some(NodeProbeCache {
            search_path: sp,
            checked_at: now,
            node: node.clone(),
            node_version: node_version.clone(),
            npm: npm.clone(),
        });
    }
    (node, node_version, npm)
}

fn which(command: &str) -> Option<PathBuf> {
    ide_core::process::find_executable(command, &search_path())
}

/// The first line of `<program> --version`, trimmed, with an explicit timeout so a broken
/// shim can never stall preflight or diagnostics indefinitely.
fn version_output(program: &Path) -> Option<String> {
    let mut cmd = Command::new(program);
    ide_core::process::prepare(&mut cmd);
    let mut child = cmd
        .arg("--version")
        .envs(ide_core::process::shell_env())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .ok()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let out = child.wait_with_output().ok()?;
    let text = if out.stdout.is_empty() { &out.stderr } else { &out.stdout };
    let line = String::from_utf8_lossy(text).lines().next()?.trim().to_owned();
    (!line.is_empty()).then_some(line)
}

/// `x.y.z` from a free-form version line ("v20.11.1", "node v20.11.5-rc.1").
fn semver(text: &str) -> Option<Vec<u64>> {
    text.split_whitespace()
        .find_map(|word| {
            // 先去掉 `-rc.1` / `+build` 预发布与构建元数据段，避免截断 patch 位
            let core = word.trim_start_matches('v').split(['-', '+']).next()?;
            let parts: Vec<u64> = core.split('.').map_while(|p| p.parse().ok()).collect();
            (parts.len() >= 2).then_some(parts)
        })
        .or_else(|| {
            let start = text.find(|c: char| c.is_ascii_digit())?;
            let parts: Vec<u64> =
                text[start..].split(|c: char| !c.is_ascii_digit()).take(3).map_while(|p| p.parse().ok()).collect();
            (parts.len() >= 2).then_some(parts)
        })
}

fn version_cmp(a: &str, b: &str) -> Option<std::cmp::Ordering> {
    let a = semver(a)?;
    let b = semver(b)?;
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        match x.cmp(&y) {
            std::cmp::Ordering::Equal => {}
            other => return Some(other),
        }
    }
    Some(std::cmp::Ordering::Equal)
}

fn spec_of(paths: &AgentPaths, id: &str) -> Option<provider::ProviderSpec> {
    paths.provider_specs().into_iter().find(|spec| spec.id == id)
}

/// The npm package version installed in the managed prefix, when that exact package owns it.
fn managed_npm_version(paths: &AgentPaths, id: &str, pkg: &str) -> Option<String> {
    let modules = paths.cli_dir.join(id).join(if cfg!(windows) { "node_modules" } else { "lib/node_modules" });
    let manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(modules.join(pkg).join("package.json")).ok()?).ok()?;
    (manifest["name"].as_str() == Some(pkg)).then(|| manifest["version"].as_str().map(str::to_owned)).flatten()
}

fn adapter_info(id: &str, spec: &provider::ProviderSpec) -> Option<AdapterInfo> {
    let agent = catalog::agent(id)?;
    agent.adapter_relation?;
    let (native_cmd, native_label, shared_config_dir, docs_url, native_required) = match id {
        "claude-acp" => {
            ("claude", "Claude Code CLI", "~/.claude", "https://github.com/agentclientprotocol/claude-agent-acp", false)
        }
        "codex-acp" => ("codex", "Codex CLI", "~/.codex", "https://github.com/agentclientprotocol/codex-acp", false),
        "pi" => ("pi", "Pi Runtime", "~/.pi/agent", "https://github.com/badlogic/pi-mono", true),
        "zcode" => ("zcode", "ZCode CLI", "~/.zcode", "https://github.com/zai-org/ZCode", true),
        _ => return None,
    };
    let package = agent.package.map(|p| agent.version.map(|v| format!("{p}@{v}")).unwrap_or_else(|| p.to_owned()))?;
    Some(AdapterInfo {
        adapter_package: package,
        adapter_cmd: agent.command.into(),
        adapter_installed: provider::installed_with_env(spec.executable(), &spec.env),
        native_cmd: native_cmd.into(),
        native_label: native_label.into(),
        native_path: which(native_cmd).map(|p| p.display().to_string()),
        native_required,
        shared_config_dir: shared_config_dir.into(),
        docs_url: docs_url.into(),
    })
}

fn version_check(
    installed: Option<&str>,
    pinned: Option<&str>,
    id: &str,
    installed_ok: bool,
    missing_fixes: Vec<FixAction>,
) -> CheckItem {
    let pinned = pinned.unwrap_or_default();
    if !installed_ok {
        let label = if pinned.is_empty() {
            "Not installed".to_owned()
        } else {
            format!("Not installed (recommended v{pinned})")
        };
        return fail("version", "Version status", label, missing_fixes);
    }
    match installed {
        Some(current) if !pinned.is_empty() && current != pinned => {
            let status = version_cmp(current, pinned);
            let mut check = warn(
                "version",
                "Version status",
                match status {
                    Some(std::cmp::Ordering::Less) => format!("v{current} is older than the recommended v{pinned}"),
                    Some(_) => format!("v{current} (recommended v{pinned})"),
                    None => format!("v{current} (recommended v{pinned})"),
                },
            );
            check.detail = Some(id.to_owned());
            check.fixes = vec![FixAction {
                label: "Upgrade to recommended".into(),
                kind: FixActionKind::Upgrade,
                payload: pinned.to_owned(),
            }];
            check
        }
        Some(current) => pass("version", "Version status", format!("v{current}")),
        None if !pinned.is_empty() => pass("version", "Version status", format!("Installed (recommended v{pinned})")),
        None => pass("version", "Version status", "Installed".to_owned()),
    }
}

fn catalog_id(id: &str) -> &str {
    match catalog::canonical_id(id) {
        "claude" => "claude-acp",
        "codex" => "codex-acp",
        other => other,
    }
}

/// 内置 TangWorker 引擎预检：检查内嵌单文件 bundle、Node.js（优先自动识别托管版 >= 22.0.0）以及 API Key 凭据。
fn run_tangworker(paths: &AgentPaths) -> PreflightResult {
    let mut checks = Vec::new();
    match crate::native::tangworker::materialize_bundle(&paths.cli_dir) {
        Ok(bundle) => checks.push(pass("bundle", "TangWorker runtime", format!("v0.1.0 ({})", bundle.display()))),
        Err(err) => checks.push(fail(
            "bundle",
            "TangWorker runtime",
            format!("Failed to unpack TangWorker bundle: {err}"),
            Vec::new(),
        )),
    }

    let (node, node_ver, _npm) = probe_node_and_npm(paths);
    let node_ok = match (&node, &node_ver) {
        (Some(path), Some(ver)) => {
            let sufficient = version_cmp(ver, "22.0.0").is_none_or(|ord| ord != std::cmp::Ordering::Less);
            if sufficient {
                checks.push(pass("node", "Node.js", format!("v{ver} ({})", path.display())));
                true
            } else {
                let mut check = warn("node", "Node.js", format!("v{ver} is older than Node.js 22.0.0"));
                check.fixes.push(FixAction {
                    label: "Download Node.js".into(),
                    kind: FixActionKind::OpenUrl,
                    payload: "https://nodejs.org/".into(),
                });
                checks.push(check);
                true
            }
        }
        (Some(path), None) => {
            checks.push(pass("node", "Node.js", path.display().to_string()));
            true
        }
        (None, _) => {
            checks.push(fail(
                "node",
                "Node.js",
                "Node.js was not found on PATH",
                vec![FixAction {
                    label: "Download Node.js".into(),
                    kind: FixActionKind::OpenUrl,
                    payload: "https://nodejs.org/".into(),
                }],
            ));
            false
        }
    };

    // 检查是否已配置至少一个模型提供方凭据（环境变量或 <TANGWORKER_HOME>/auth.json）
    let home = crate::native::tangworker::home_dir(paths);
    let auth_file = home.join("auth.json");
    let has_auth_file = std::fs::read_to_string(&auth_file)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.as_object().map(|o| !o.is_empty()))
        .unwrap_or(false);
    let settings_file = home.join("settings.json");
    let has_settings_provider = std::fs::read_to_string(&settings_file)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("providers")?.as_object().map(|o| !o.is_empty()))
        .unwrap_or(false);
    let has_env_key = spec_of(paths, "tangworker").is_some_and(|spec| {
        spec.env.iter().any(|(k, v)| !v.trim().is_empty() && (k.ends_with("_API_KEY") || k == "ANTHROPIC_AUTH_TOKEN"))
    });
    if has_auth_file || has_settings_provider || has_env_key {
        checks.push(pass("auth", "Provider credentials", format!("Configured ({})", home.display())));
    } else {
        checks.push(warn(
            "auth",
            "Provider credentials",
            "No API key configured yet (configure one below before chatting)",
        ));
    }

    let passed = node_ok && checks.iter().all(|c| c.status != PreflightStatus::Fail);
    PreflightResult { agent_id: "tangworker".into(), agent_name: "TangWorker".into(), passed, checks, adapter: None }
}

/// Runs the checks for `id` without touching the network: every version is read from disk or
/// from a `--version` spawn of a command that already resolved.
pub fn run(paths: &AgentPaths, id: &str) -> PreflightResult {
    let lookup_id = catalog_id(id);
    if lookup_id == "tangworker" {
        return run_tangworker(paths);
    }
    let Some(agent) = catalog::agent(lookup_id) else {
        // 非 20 核心目录的内置或自定义智能体直接探测可执行文件，不再误报 Unknown agent
        let Some(spec) = spec_of(paths, id) else {
            return PreflightResult {
                agent_id: id.into(),
                agent_name: id.into(),
                passed: false,
                checks: vec![fail("agent", "Agent", format!("Unknown agent `{id}`"), Vec::new())],
                adapter: None,
            };
        };
        let installed = provider::installed_with_env(spec.executable(), &spec.env);
        let check = if installed {
            pass("binary", "Executable", spec.executable().to_owned())
        } else {
            fail("binary", "Executable", format!("`{}` was not found on PATH", spec.executable()), Vec::new())
        };
        return PreflightResult {
            agent_id: spec.id,
            agent_name: spec.name,
            passed: installed,
            checks: vec![check],
            adapter: None,
        };
    };
    let id = agent.id;
    let Some(spec) = spec_of(paths, id) else {
        return PreflightResult {
            agent_id: id.into(),
            agent_name: agent.name.into(),
            passed: false,
            checks: vec![fail("agent", "Agent", format!("{} is not configured", agent.name), Vec::new())],
            adapter: None,
        };
    };
    let installed = provider::installed_with_env(spec.executable(), &spec.env);
    let adapter = adapter_info(id, &spec);
    let mut checks = Vec::new();

    if let Some(info) = &adapter {
        let mut check = if info.adapter_installed {
            pass("adapter", "ACP adapter", format!("{} resolves", info.adapter_cmd))
        } else {
            fail(
                "adapter",
                "ACP adapter",
                format!("{} is not installed", info.adapter_package),
                vec![install_fix("Install adapter")],
            )
        };
        check.detail = Some(agent.adapter_relation.unwrap_or_default().into());
        checks.push(check);
    }

    match agent.distribution {
        Distribution::Npx => {
            let installed_version = agent.package.and_then(|pkg| managed_npm_version(paths, id, pkg));
            checks.push(version_check(
                installed_version.as_deref(),
                agent.version,
                id,
                installed,
                vec![install_fix("Install")],
            ));

            // Pi 需要额外的 `pi` 运行时（@earendil-works/pi-coding-agent >= 0.81.0），对齐 Codeg 预检逻辑
            if id == "pi" {
                let custom_cmd = spec
                    .env
                    .iter()
                    .find(|(k, _)| k == "PI_ACP_PI_COMMAND")
                    .map(|(_, v)| v.trim())
                    .filter(|v| !v.is_empty());
                let pi_bin = custom_cmd
                    .and_then(which)
                    .or_else(|| crate::cli_update::managed_pi_runtime(paths))
                    .or_else(|| which("pi"));
                let pi_check = match pi_bin {
                    Some(path) => {
                        let ver = version_output(&path);
                        let min_ver = crate::cli_update::PI_MIN_RUNTIME_VERSION;
                        let too_old =
                            ver.as_deref().and_then(|v| version_cmp(v, min_ver)) == Some(std::cmp::Ordering::Less);
                        if too_old {
                            let mut c = warn(
                                "pi_runtime",
                                "Pi runtime",
                                format!("{} is older than required {min_ver}", ver.as_deref().unwrap_or("unknown")),
                            );
                            c.detail = Some(path.display().to_string());
                            c.fixes = vec![
                                install_fix("Install"),
                                copy_fix("Copy command", "npm install -g @earendil-works/pi-coding-agent"),
                            ];
                            c
                        } else {
                            let mut c = pass("pi_runtime", "Pi runtime", path.display().to_string());
                            c.detail = ver;
                            c
                        }
                    }
                    None => fail(
                        "pi_runtime",
                        "Pi runtime",
                        format!(
                            "Official `pi` binary not found (requires {} >= {})",
                            crate::cli_update::PI_RUNTIME_PKG,
                            crate::cli_update::PI_MIN_RUNTIME_VERSION
                        ),
                        vec![
                            install_fix("Install"),
                            copy_fix("Copy command", "npm install -g @earendil-works/pi-coding-agent"),
                        ],
                    ),
                };
                checks.push(pi_check);
            }

            let (node, node_version, npm) = probe_node_and_npm(paths);
            checks.push(match &node {
                Some(path) => {
                    let mut check = pass("node", "Node.js", path.display().to_string());
                    check.detail = node_version.clone();
                    check
                }
                None => fail(
                    "node",
                    "Node.js",
                    "Node.js is not on PATH (click Install to auto-download managed Node.js LTS)",
                    vec![install_fix("Install"), open_fix("Download Node.js", "https://nodejs.org/")],
                ),
            });
            checks.push(match npm {
                Some(path) => pass("npm", "npm", path.display().to_string()),
                None => fail(
                    "npm",
                    "npm",
                    "npm is not on PATH (click Install to auto-download managed Node.js LTS)",
                    vec![install_fix("Install"), open_fix("Download Node.js", "https://nodejs.org/")],
                ),
            });
            if let Some(required) = agent.node_required {
                let current = node_version.as_deref();
                let too_old = current.and_then(|v| version_cmp(v, required)) == Some(std::cmp::Ordering::Less);
                let mut check = if node.is_none() {
                    warn("node_version", "Node.js version", format!("Requires Node.js >= {required}"))
                } else if too_old {
                    fail(
                        "node_version",
                        "Node.js version",
                        format!("{} is older than the required {required}", current.unwrap_or("unknown")),
                        vec![install_fix("Install"), open_fix("Download Node.js", "https://nodejs.org/")],
                    )
                } else {
                    pass(
                        "node_version",
                        "Node.js version",
                        format!("{} (requires >= {required})", current.unwrap_or("unknown")),
                    )
                };
                check.detail = Some(required.into());
                checks.push(check);
            }
        }
        Distribution::Binary | Distribution::Uvx => {
            let managed = crate::binary_cache::installed(paths, id);
            let path = managed.as_deref().map(|p| p.display().to_string());
            // Antigravity 与 OpenCode 已支持 6 平台托管直链下载，仅 Cursor 目录树结构仍需官方安装脚本。
            let vendor_only = id == "cursor";
            let missing_fixes = if vendor_only {
                agent.install_url.map(|url| vec![open_fix("Open install page", url)]).unwrap_or_default()
            } else {
                vec![install_fix("Install")]
            };
            if agent.distribution == Distribution::Uvx {
                checks.push(match which("uvx").or_else(|| which("uv")) {
                    Some(uv) => pass("uv", "uv / uvx", uv.display().to_string()),
                    None => fail("uv", "uv / uvx", "uv is not on PATH", Vec::new()),
                });
            }
            checks.push(match path {
                Some(path) => pass(
                    if agent.distribution == Distribution::Binary { "binary" } else { "uv_package" },
                    if agent.distribution == Distribution::Binary { "Managed binary" } else { "ACP package" },
                    path,
                ),
                None if installed => pass(
                    if agent.distribution == Distribution::Binary { "binary" } else { "uv_package" },
                    if agent.distribution == Distribution::Binary { "Managed binary" } else { "ACP package" },
                    "Resolved on PATH",
                ),
                None => fail(
                    if agent.distribution == Distribution::Binary { "binary" } else { "uv_package" },
                    if agent.distribution == Distribution::Binary { "Managed binary" } else { "ACP package" },
                    "Not installed",
                    missing_fixes.clone(),
                ),
            });
            checks.push(version_check(agent.version, agent.version, id, installed, missing_fixes));
            checks.push(pass(
                "platform",
                "Platform compatibility",
                format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
            ));
        }
        Distribution::System => {
            checks.push(match which(agent.command) {
                Some(path) => pass("system_cli", "System CLI", path.display().to_string()),
                None => fail(
                    "system_cli",
                    "System CLI",
                    format!("`{}` is not on PATH", agent.command),
                    agent.install_url.map(|url| vec![open_fix("Open install page", url)]).unwrap_or_default(),
                ),
            });
            checks.push(version_check(
                None,
                None,
                id,
                installed,
                agent.install_url.map(|url| vec![open_fix("Open install page", url)]).unwrap_or_default(),
            ));
        }
    }

    let passed = checks.iter().all(|check| check.status != PreflightStatus::Fail);
    PreflightResult { agent_id: id.into(), agent_name: agent.name.into(), passed, checks, adapter }
}

/// 脱敏 URL 中的 `user:pass@` 凭据段（例如 `HTTP_PROXY=http://user:pass@proxy:8080`）。
fn redact_url_userinfo(value: &str) -> Option<String> {
    let scheme_end = value.find("://")?;
    let after_scheme = &value[scheme_end + 3..];
    let authority_end = after_scheme.find(['/', '?', '#']).unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    let at = authority.rfind('@')?;
    Some(format!("{}://****@{}", &value[..scheme_end], &after_scheme[at + 1..]))
}

fn redact(name: &str, value: &str) -> String {
    if value.is_empty() {
        return String::new();
    }
    let upper = name.to_ascii_uppercase();
    let secret = ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASS", "AUTH", "CREDENTIAL", "COOKIE", "PRIVATE", "BEARER"]
        .iter()
        .any(|needle| upper.contains(needle));
    if !secret {
        return redact_url_userinfo(value).unwrap_or_else(|| value.to_owned());
    }
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= 8 {
        return "****".into();
    }
    let head: String = chars[..3].iter().collect();
    let tail: String = chars[chars.len() - 2..].iter().collect();
    format!("{head}****{tail}")
}

fn env_check(label: &str, value: Option<String>) -> DiagCheck {
    match value {
        Some(value) => DiagCheck { label: label.into(), value, level: DiagLevel::Ok, hint: None },
        None => DiagCheck { label: label.into(), value: "not found".into(), level: DiagLevel::Warn, hint: None },
    }
}

/// A redacted environment report for the Diagnostics dialog: what TangWorks sees, not what a
/// terminal inherits. Values of keys that look secret are masked.
pub fn diagnostics(paths: &AgentPaths, id: Option<&str>) -> AgentDiagnosticsReport {
    let mut sections = Vec::new();
    let mut environment = vec![
        DiagCheck {
            label: "Platform".into(),
            value: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
            level: DiagLevel::Info,
            hint: None,
        },
        DiagCheck {
            label: "PATH".into(),
            value: search_path().to_string_lossy().into_owned(),
            level: DiagLevel::Info,
            hint: None,
        },
    ];
    for name in ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"] {
        if let Ok(value) = std::env::var(name) {
            environment.push(DiagCheck {
                label: name.into(),
                value: redact(name, &value),
                level: DiagLevel::Info,
                hint: None,
            });
        }
    }
    if let Some(home) = &paths.home_dir {
        environment.push(DiagCheck {
            label: "Home".into(),
            value: home.display().to_string(),
            level: DiagLevel::Info,
            hint: None,
        });
    }
    sections.push(DiagSection { title: "Environment".into(), checks: environment });

    let tools = ["node", "npm", "npx", "uv", "uvx"]
        .into_iter()
        .map(|name| {
            let path = which(name);
            let version = path.as_deref().and_then(version_output);
            match (path, version) {
                (Some(path), version) => DiagCheck {
                    label: name.into(),
                    value: path.display().to_string(),
                    level: DiagLevel::Ok,
                    hint: version,
                },
                _ => DiagCheck { label: name.into(), value: "not found".into(), level: DiagLevel::Warn, hint: None },
            }
        })
        .collect();
    sections.push(DiagSection { title: "Tools".into(), checks: tools });

    let mut verdict = DiagnosticsVerdict {
        level: DiagLevel::Ok,
        code: "ok".into(),
        summary: "No obvious environment problem.".into(),
    };
    if let Some(id) = id {
        let id = catalog::canonical_id(id);
        if let Some(agent) = catalog::agent(id) {
            let spec = spec_of(paths, id);
            let installed = spec.as_ref().is_some_and(|s| provider::installed_with_env(s.executable(), &s.env));
            let resolved = spec.as_ref().map(|s| s.executable().to_owned()).unwrap_or_default();
            let mut checks = vec![DiagCheck {
                label: "Agent".into(),
                value: format!("{} ({})", agent.name, id),
                level: DiagLevel::Info,
                hint: Some(format!("{:?} distribution", agent.distribution)),
            }];
            checks.push(DiagCheck {
                label: "Executable".into(),
                value: if resolved.is_empty() { "not configured".into() } else { resolved },
                level: if installed { DiagLevel::Ok } else { DiagLevel::Fail },
                hint: None,
            });
            checks.push(env_check("Node.js", which("node").map(|p| p.display().to_string())));
            checks.push(env_check("npm", which("npm").map(|p| p.display().to_string())));
            if let Some(spec) = &spec {
                let env = spec
                    .env
                    .iter()
                    .map(|(name, value)| DiagCheck {
                        label: name.clone(),
                        value: redact(name, value),
                        level: DiagLevel::Info,
                        hint: None,
                    })
                    .collect();
                sections.push(DiagSection { title: "Agent environment".into(), checks: env });
            }
            if !installed {
                verdict = DiagnosticsVerdict {
                    level: DiagLevel::Fail,
                    code: "not_installed".into(),
                    summary: format!("{} is not installed or cannot be resolved.", agent.name),
                };
            }
            sections.push(DiagSection { title: format!("{} ({id})", agent.name), checks });
        }
    }
    if verdict.level != DiagLevel::Fail {
        if which("node").is_none() && diagnostics_needs_node(paths, id) {
            verdict = DiagnosticsVerdict {
                level: DiagLevel::Fail,
                code: "node_missing".into(),
                summary: "Node.js is not on PATH; npm-distributed agents cannot install.".into(),
            };
        } else if which("npm").is_none() && diagnostics_needs_node(paths, id) {
            verdict = DiagnosticsVerdict {
                level: DiagLevel::Warn,
                code: "npm_missing".into(),
                summary: "npm is not on PATH; managed npm installs will fail.".into(),
            };
        }
    }

    let mut plain = String::new();
    plain.push_str(&format!("TangWorks agent diagnostics\nGenerated: {}\n", now()));
    if let Some(id) = id {
        plain.push_str(&format!("Agent: {}\n", catalog::canonical_id(id)));
    }
    plain.push_str(&format!("Verdict: {:?} — {}\n", verdict.level, verdict.summary));
    for section in &sections {
        plain.push_str(&format!("\n[{}]\n", section.title));
        for check in &section.checks {
            plain.push_str(&format!("{}: {}", check.label, check.value));
            if let Some(hint) = &check.hint {
                plain.push_str(&format!(" ({hint})"));
            }
            plain.push('\n');
        }
    }
    AgentDiagnosticsReport {
        generated_at: now(),
        agent_id: id.map(|id| catalog::canonical_id(id).to_owned()),
        verdict,
        sections,
        plain_text: plain,
    }
}

fn diagnostics_needs_node(paths: &AgentPaths, id: Option<&str>) -> bool {
    let Some(agent) = id.and_then(catalog::agent) else { return false };
    let _ = paths;
    agent.distribution == Distribution::Npx
}

fn now() -> String {
    // Milliseconds since the epoch is enough for a copied report and needs no date crate.
    let ms =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or_default();
    ms.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_numerically() {
        assert_eq!(version_cmp("20.9.1", "20.11.0"), Some(std::cmp::Ordering::Less));
        assert_eq!(version_cmp("22.19.0", "22.19.0"), Some(std::cmp::Ordering::Equal));
        assert_eq!(semver("v24.16.0"), Some(vec![24, 16, 0]));
        assert_eq!(semver("node v20.11.1"), Some(vec![20, 11, 1]));
    }

    #[test]
    fn secrets_are_redacted() {
        assert_eq!(redact("ANTHROPIC_API_KEY", "sk-ant-123456789"), "sk-****89");
        assert_eq!(redact("ANTHROPIC_BASE_URL", "https://x"), "https://x");
        assert_eq!(redact("TOKEN", "short"), "****");
    }
}
