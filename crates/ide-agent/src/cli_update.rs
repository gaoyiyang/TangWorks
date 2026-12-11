//! Installs built-in CLIs into IDE-owned npm prefixes and updates the npm installation selected by the launcher.
use crate::{AgentManager, AgentSource, provider};
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex as StdMutex, OnceLock},
};

/// One async install per agent across every window/manager in this process.
static INSTALL_LOCKS: OnceLock<StdMutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();

pub(crate) fn install_lock(id: &str) -> Arc<tokio::sync::Mutex<()>> {
    let locks = INSTALL_LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
    let mut locks = locks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    locks.entry(id.to_owned()).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))).clone()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AgentCliOffer {
    pub current: String,
    pub latest: String,
    pub prefix: PathBuf,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum AgentCliUpdateResult {
    Available(AgentCliOffer),
    Permission(AgentCliOffer),
    Current { current: String },
    Channel { current: String },
    Updated { current: String },
    Unmanaged,
    Error { code: String },
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum AgentCliInstallResult {
    Installed,
    NodeRequired,
    Error { code: String },
}

pub(crate) fn package(id: &str) -> Option<&'static str> {
    if let Some(agent) = crate::catalog::agent(id)
        && let Some(package) = agent.package
    {
        return Some(package);
    }
    // 对齐 Codeg `src-tauri/src/acp/registry.rs` 官方验证的 npm 包名，支持未安装智能体一键托管安装
    Some(match id {
        "claude" => "@anthropic-ai/claude-code",
        "codex" => "@openai/codex",
        "copilot" => "@github/copilot",
        "cline" => "cline",
        "openclaw" => "openclaw",
        "codebuddy" => "@tencent-ai/codebuddy-code",
        "kimi" => "@moonshot-ai/kimi-code",
        "grok" => "@xai-official/grok",
        "zcode" => "zcode-acp-server",
        "hermes" => "hermes-agent",
        "qwen" => "@qwen-code/qwen-code",
        "auggie" => "@augmentcode/auggie",
        "qoder" => "@qoder-ai/qodercli",
        "pi" => "pi-acp",
        "command-code" => "command-code",
        "omp" => "@oh-my-pi/pi-coding-agent",
        _ => return None,
    })
}

/// The version Codeg pins for this agent, when it has one.
pub(crate) fn pinned_version(id: &str) -> Option<&'static str> {
    crate::catalog::agent(id).and_then(|agent| agent.version)
}

fn install_spec(id: &str, pkg: &str) -> String {
    match pinned_version(id) {
        Some(version) => format!("{pkg}@{version}"),
        None => format!("{pkg}@latest"),
    }
}

impl AgentManager {
    /// Installs the built-in CLI into an npm prefix owned by the IDE on this host, streaming every log line.
    pub fn cli_install_streamed(
        &self,
        id: &str,
        cancel: &CancellationToken,
        on_log: &(dyn Fn(&str) + Send + Sync),
    ) -> IdeResult<AgentCliInstallResult> {
        let id = crate::catalog::canonical_id(id);
        // 优先检查官方一键安装脚本/包（如 antigravity / cursor / kiro / trae / minimax-code / goose）
        if let Some(res) = vendor_install_streamed(&self.shared.paths, id, cancel, on_log)? {
            return Ok(res);
        }
        if let Some(agent) = crate::catalog::agent(id)
            && matches!(agent.distribution, crate::catalog::Distribution::Binary | crate::catalog::Distribution::Uvx)
        {
            return match crate::binary_cache::install(&self.shared.paths, id, cancel, &|event| match event {
                ide_tools::InstallEvent::Line { text } => on_log(&text),
                ide_tools::InstallEvent::Progress { message, fraction } => {
                    if let Some(f) = fraction {
                        on_log(&format!("[progress] {:.0}% · {message}", (f * 100.0).clamp(0.0, 100.0)));
                    } else {
                        on_log(&format!("[progress] {message}"));
                    }
                }
            }) {
                Ok(_) => Ok(AgentCliInstallResult::Installed),
                Err(error) => Ok(AgentCliInstallResult::Error { code: error.message }),
            };
        }
        install_streamed(&self.shared.paths, id, cancel, on_log)
    }
}

/// Codeg 对齐的官方 Pi 运行时包名（由 `pi-acp` 在运行期调用 `pi --mode rpc`）与最低版本要求。
pub(crate) const PI_RUNTIME_PKG: &str = "@earendil-works/pi-coding-agent";
pub(crate) const PI_MIN_RUNTIME_VERSION: &str = "0.81.0";
const PI_RUNTIME_PREFIX_DIR: &str = "pi-runtime";

/// 查找 TangWorks 托管安装的官方 `pi` 运行时可执行文件；找到后顺便注册其 bin 目录到运行期 PATH。
pub(crate) fn managed_pi_runtime(paths: &crate::AgentPaths) -> Option<PathBuf> {
    let prefix = paths.cli_dir.join(PI_RUNTIME_PREFIX_DIR);
    let exe = managed_cli(&prefix, PI_RUNTIME_PKG, "pi").or_else(|| {
        // 兼容旧测试包因 marker 写入顺序导致的已装未标记目录：若二进制与 package.json 均完整则直接识别并补写 marker
        let installation = Installation::at(&prefix, PI_RUNTIME_PKG, "pi");
        if installation.version(&installation.link, PI_RUNTIME_PKG, "pi").ok().flatten().is_some()
            && provider::installed_with_env(&installation.link.to_string_lossy(), &[])
        {
            let _ = fs::write(prefix.join(INSTALLED_MARKER), []);
            Some(installation.link)
        } else {
            None
        }
    })?;
    if let Some(bin_dir) = exe.parent() {
        ide_core::tool_path::register_extra_bin_dir(bin_dir.to_path_buf());
    }
    Some(exe)
}

/// 当安装 `pi` 智能体时，若系统 PATH 与托管目录均未安装 `pi` 运行时，则自动流式安装 `@earendil-works/pi-coding-agent`。
fn ensure_pi_runtime_streamed(
    paths: &crate::AgentPaths,
    spec_env: &[(String, String)],
    cancel: &CancellationToken,
    on_log: &(dyn Fn(&str) + Send + Sync),
) -> IdeResult<AgentCliInstallResult> {
    use AgentCliInstallResult::*;
    let custom_cmd =
        spec_env.iter().find(|(k, _)| k == "PI_ACP_PI_COMMAND").map(|(_, v)| v.trim()).filter(|v| !v.is_empty());
    if let Some(cmd) = custom_cmd
        && provider::installed_with_env(cmd, spec_env)
    {
        on_log(&format!("Custom Pi runtime `{cmd}` is already available."));
        return Ok(Installed);
    }
    if managed_pi_runtime(paths).is_some() || provider::installed_with_env("pi", spec_env) {
        on_log("Official `pi` runtime is already installed.");
        return Ok(Installed);
    }
    on_log(&format!("Installing official Pi runtime ({PI_RUNTIME_PKG})…"));
    let min_node = crate::catalog::agent("pi").and_then(|a| a.node_required);
    let Some((npm, extra_path)) = resolve_or_install_npm(paths, min_node, cancel, on_log)? else {
        on_log("Node.js / npm could not be resolved for Pi runtime.");
        return Ok(NodeRequired);
    };
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let prefix = paths.cli_dir.join(PI_RUNTIME_PREFIX_DIR);
    let _lock = lock_prefix(&prefix)?;
    if managed_pi_runtime(paths).is_some() {
        on_log("Managed Pi runtime is already installed.");
        return Ok(Installed);
    }
    let marker = prefix.join(INSTALLED_MARKER);
    if marker.exists() {
        let _ = fs::remove_file(&marker);
    }
    let prefix_str = prefix.to_string_lossy().into_owned();
    let args = install_args(&prefix_str, PI_RUNTIME_PKG);
    on_log(&format!("> {} {}", npm.display(), args.join(" ")));
    match run_npm_streamed(&npm, &args, extra_path.as_deref(), cancel, on_log) {
        Err(error) if error.kind == ErrorKind::Unavailable => {
            on_log(&format!("[error] {}", error.message));
            return Ok(Error { code: error.message });
        }
        result => result?,
    };
    let installation = Installation::at(&prefix, PI_RUNTIME_PKG, "pi");
    if installation.version(&installation.link, PI_RUNTIME_PKG, "pi")?.is_none()
        || !provider::installed_with_env(&installation.link.to_string_lossy(), &[])
    {
        on_log("[error] npm finished, but the installed `pi` binary could not be verified.");
        return Err(IdeError::invalid("Pi runtime npm installation verification failed"));
    }
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    fs::write(marker, [])?;
    if let Some(bin_dir) = installation.link.parent() {
        ide_core::tool_path::register_extra_bin_dir(bin_dir.to_path_buf());
    }
    on_log("Official `pi` runtime installed and verified.");
    Ok(Installed)
}

/// The install half of [`AgentManager::cli_install_streamed`], usable from a task's launch
/// path (which has the shared paths but no manager handle).
pub(crate) fn install_streamed(
    paths: &crate::AgentPaths,
    id: &str,
    cancel: &CancellationToken,
    on_log: &(dyn Fn(&str) + Send + Sync),
) -> IdeResult<AgentCliInstallResult> {
    use AgentCliInstallResult::*;
    let id = crate::catalog::canonical_id(id);
    let spec = paths.provider_specs().into_iter().find(|spec| spec.id == id);
    let (Some(spec), Some(pkg), Some(builtin)) = (spec, package(id), provider::builtin_spec(id)) else {
        return Err(IdeError::invalid("This agent has no built-in CLI installer"));
    };
    if spec.source != AgentSource::Builtin || spec.command != builtin.command {
        return Err(IdeError::invalid("This agent has no built-in CLI installer"));
    }
    let prefix = paths.cli_dir.join(id);
    let min_node = crate::catalog::agent(id).and_then(|a| a.node_required);
    let Some((npm, extra_path)) = resolve_or_install_npm(paths, min_node, cancel, on_log)? else {
        on_log("Node.js / npm could not be resolved.");
        return Ok(NodeRequired);
    };
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if provider::installed_with_env(spec.executable(), &spec.env) {
        if id == "pi" {
            on_log("ACP adapter `pi-acp` is already installed; checking official `pi` runtime…");
            return ensure_pi_runtime_streamed(paths, &spec.env, cancel, on_log);
        }
        on_log("CLI is already installed and ready.");
        return Ok(Installed);
    }
    let _lock = lock_prefix(&prefix)?;
    if managed_cli(&prefix, pkg, &builtin.command).is_some() {
        on_log("Managed CLI is already installed.");
        return Ok(Installed);
    }
    let installation = Installation::at(&prefix, pkg, &builtin.command);
    let marker = prefix.join(INSTALLED_MARKER);
    if marker.exists() {
        fs::remove_file(&marker)?;
    }
    let pkg_spec = install_spec(id, pkg);
    let prefix_str = prefix.to_string_lossy().into_owned();
    let args = install_args(&prefix_str, &pkg_spec);
    on_log(&format!("> {} {}", npm.display(), args.join(" ")));
    match run_npm_streamed(&npm, &args, extra_path.as_deref(), cancel, on_log) {
        Err(error) if error.kind == ErrorKind::Unavailable => {
            on_log(&format!("[error] {}", error.message));
            return Ok(Error { code: error.message });
        }
        result => result?,
    };
    if installation.version(&installation.link, pkg, &builtin.command)?.is_none()
        || !provider::installed_with_env(&installation.link.to_string_lossy(), &[])
    {
        on_log("[error] npm finished, but the installed CLI binary could not be verified.");
        return Err(IdeError::invalid("npm installation verification failed"));
    }
    verify_postinstall(id, &installation.link)?;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    fs::write(marker, [])?;
    // 安装完成后立即把该 CLI 的 `.bin` 目录注入运行期 PATH 兜底列表（无需重启应用）
    if let Some(bin_dir) = installation.link.parent() {
        ide_core::tool_path::register_extra_bin_dir(bin_dir.to_path_buf());
    }
    if id == "pi" {
        on_log("ACP adapter `pi-acp` installed; ensuring official `pi` runtime…");
        return ensure_pi_runtime_streamed(paths, &spec.env, cancel, on_log);
    }
    on_log("Installation completed and verified.");
    Ok(Installed)
}

impl AgentManager {
    /// 真实卸载 TangWorks 托管安装的内置智能体 CLI / ACP 适配器（删除 npm prefix 与托管二进制目录），
    /// 不会隐藏智能体卡片本身；返回是否实际清除了托管安装文件。
    pub fn cli_uninstall(&self, id: &str) -> IdeResult<bool> {
        let id = crate::catalog::canonical_id(id);
        let mut removed = false;

        let npm_prefix = self.shared.paths.cli_dir.join(id);
        if npm_prefix.exists() {
            fs::remove_dir_all(&npm_prefix)?;
            removed = true;
        }
        // Pi 卸载时同步清理托管的 `pi-runtime` 目录
        if id == "pi" {
            let pi_runtime = self.shared.paths.cli_dir.join(PI_RUNTIME_PREFIX_DIR);
            if pi_runtime.exists() {
                fs::remove_dir_all(&pi_runtime)?;
                removed = true;
            }
        }

        if let Some(bin_dir) = self.shared.paths.binaries_dir().map(|d| d.join(id))
            && bin_dir.exists()
        {
            fs::remove_dir_all(&bin_dir)?;
            removed = true;
        }

        Ok(removed)
    }

    /// Installs the built-in CLI into an npm prefix owned by the IDE on this host.
    pub fn cli_install(
        &self,
        id: &str,
        approved_command: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<AgentCliInstallResult> {
        use AgentCliInstallResult::*;
        let id = crate::catalog::canonical_id(id);
        let spec = self.shared.paths.provider_specs().into_iter().find(|spec| spec.id == id);
        let (Some(spec), Some(pkg), Some(builtin)) = (spec, package(id), provider::builtin_spec(id)) else {
            return Err(IdeError::invalid("This agent has no built-in CLI installer"));
        };
        if spec.source != AgentSource::Builtin || spec.command != builtin.command {
            return Err(IdeError::invalid("This agent has no built-in CLI installer"));
        }
        let prefix = self.shared.paths.cli_dir.join(id);
        if install_command(id, &prefix, pkg).as_deref() != Some(approved_command) {
            return Err(IdeError::invalid("The CLI install command changed. Reopen Agent Setup and try again."));
        }
        if provider::installed_with_env(spec.executable(), &spec.env) {
            return Ok(Installed);
        }
        let min_node = crate::catalog::agent(id).and_then(|a| a.node_required);
        let Some((npm, _extra_path)) = resolve_or_install_npm(&self.shared.paths, min_node, cancel, &|_| {})? else {
            return Ok(NodeRequired);
        };
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let _lock = lock_prefix(&prefix)?;
        if managed_cli(&prefix, pkg, &builtin.command).is_some() {
            return Ok(Installed);
        }
        let installation = Installation::at(&prefix, pkg, &builtin.command);
        // Only publish a CLI after npm has finished and its launcher has been verified.
        let marker = prefix.join(INSTALLED_MARKER);
        if marker.exists() {
            fs::remove_file(&marker)?;
        }
        let spec = install_spec(id, pkg);
        match run_npm(&npm, &install_args(prefix.to_str().unwrap(), &spec), cancel) {
            Err(error) if error.kind == ErrorKind::Unavailable => return Ok(Error { code: error.message }),
            result => result?,
        };
        if installation.version(&installation.link, pkg, &builtin.command)?.is_none()
            || !provider::installed_with_env(&installation.link.to_string_lossy(), &[])
        {
            return Err(IdeError::invalid("npm installation verification failed"));
        }
        verify_postinstall(id, &installation.link)?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        fs::write(marker, [])?;
        Ok(Installed)
    }

    pub fn cli_update(
        &self,
        id: &str,
        offer: Option<&AgentCliOffer>,
        cancel: &CancellationToken,
    ) -> IdeResult<AgentCliUpdateResult> {
        let id = crate::catalog::canonical_id(id);
        let spec = self.shared.spec(id).ok_or_else(|| IdeError::invalid(format!("unknown agent {id}")))?;
        let (Some(pkg), Some(builtin)) = (package(id), provider::builtin_spec(id)) else {
            return Ok(AgentCliUpdateResult::Unmanaged);
        };
        if spec.source != AgentSource::Builtin {
            return Ok(AgentCliUpdateResult::Unmanaged);
        }
        let Some(npm) = ide_core::process::find_executable("npm", &ide_core::tool_path::search_path()) else {
            return Ok(AgentCliUpdateResult::Unmanaged);
        };
        let prefix = self.shared.paths.cli_dir.join(id);
        let managed = spec.managed_cli.is_some().then_some(prefix.as_path());
        let _lock = if offer.is_some() { managed.map(lock_prefix).transpose()? } else { None };
        let program = spec.resolve_for_launch(&self.shared.paths.project_root).command;
        match maintain(&npm, Path::new(&program), &builtin.command, pkg, managed, pinned_version(id), offer, cancel) {
            Err(e) if e.kind == ErrorKind::Unavailable => Ok(AgentCliUpdateResult::Error { code: e.message }),
            result => result,
        }
    }
}

const INSTALLED_MARKER: &str = ".openidea-installed";

fn lock_prefix(prefix: &Path) -> IdeResult<fs::File> {
    fs::create_dir_all(prefix)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(prefix.join(".openidea-install.lock"))?;
    // Wait for a same-agent install in another window instead of failing the second entry.
    lock.lock()?;
    Ok(lock)
}

pub(crate) fn managed_cli(prefix: &Path, pkg: &str, bin: &str) -> Option<PathBuf> {
    let link = Installation::at(prefix, pkg, bin).link;
    (prefix.join(INSTALLED_MARKER).is_file() && provider::installed_with_env(&link.to_string_lossy(), &[]))
        .then_some(link)
}

pub(crate) fn install_command(id: &str, prefix: &Path, pkg: &str) -> Option<String> {
    let spec = install_spec(id, pkg);
    let args = install_args(prefix.to_str()?, &spec);
    Some(provider::render_shell_command(Path::new("npm"), args, cfg!(windows)))
}

fn install_args<'a>(prefix: &'a str, spec: &'a str) -> [&'a str; 7] {
    ["install", "-g", "--prefix", prefix, "--no-audit", "--no-fund", spec]
}

/// Packages with a postinstall bootstrap need to prove the produced launcher runs.
fn verify_postinstall(id: &str, link: &Path) -> IdeResult<()> {
    if id != "hermes" {
        return Ok(());
    }
    let mut cmd = Command::new(link);
    ide_core::process::prepare(&mut cmd);
    let out = cmd
        .arg("--version")
        .envs(ide_core::process::shell_env())
        .output()
        .map_err(|e| IdeError::unavailable(format!("hermes postinstall produced no runnable CLI: {e}")))?;
    if out.status.success() && (!out.stdout.is_empty() || !out.stderr.is_empty()) {
        Ok(())
    } else {
        Err(IdeError::unavailable("hermes postinstall produced no runnable CLI"))
    }
}

struct Installation {
    modules: PathBuf,
    folder: PathBuf,
    link: PathBuf,
}

impl Installation {
    fn at(prefix: &Path, pkg: &str, bin: &str) -> Self {
        let modules = prefix.join(if cfg!(windows) { "node_modules" } else { "lib/node_modules" });
        let link = if cfg!(windows) { prefix.join(format!("{bin}.cmd")) } else { prefix.join("bin").join(bin) };
        Self { folder: modules.join(pkg), modules, link }
    }

    fn version(&self, program: &Path, pkg: &str, bin: &str) -> IdeResult<Option<String>> {
        if !program.is_absolute() || !self.folder.try_exists()? || !self.link.try_exists()? || !program.try_exists()? {
            return Ok(None);
        }
        let folder = dunce::canonicalize(&self.folder)?;
        if fs::symlink_metadata(&self.folder)?.is_symlink()
            || dunce::canonicalize(program)? != dunce::canonicalize(&self.link)?
        {
            return Ok(None);
        }
        let manifest = self.folder.join("package.json");
        if !manifest.try_exists()? {
            return Ok(None);
        }
        let manifest: Value = serde_json::from_slice(&fs::read(manifest)?)
            .map_err(|_| IdeError::invalid("Invalid npm package manifest"))?;
        let entry = manifest["bin"].as_str().or_else(|| manifest["bin"][bin].as_str());
        let Some(entry) = entry.filter(|_| manifest["name"] == pkg) else { return Ok(None) };
        let Some(version) = manifest["version"].as_str() else {
            return Err(IdeError::invalid("Missing npm package version"));
        };
        let entry = folder.join(entry);
        if !entry.try_exists()? {
            return Ok(None);
        }
        let entry = dunce::canonicalize(entry)?;
        if !entry.starts_with(&folder) {
            return Ok(None);
        }
        #[cfg(unix)]
        let owns = fs::symlink_metadata(&self.link)?.is_symlink() && dunce::canonicalize(&self.link)? == entry;
        #[cfg(windows)]
        let owns = {
            let prefix = dunce::canonicalize(self.link.parent().unwrap())?;
            let Ok(target) = entry.strip_prefix(prefix) else { return Ok(None) };
            let needle = format!("%dp0%\\{}\"", target.display()).to_lowercase();
            fs::read_to_string(&self.link)?.replace('/', "\\").to_lowercase().contains(&needle)
        };
        Ok(owns.then(|| version.to_owned()))
    }

    fn writable(&self) -> io::Result<bool> {
        for dir in [&*self.folder, self.folder.parent().unwrap(), &self.modules, self.link.parent().unwrap()] {
            #[cfg(unix)]
            let access: io::Result<()> =
                rustix::fs::accessat(rustix::fs::CWD, dir, rustix::fs::Access::WRITE_OK, rustix::fs::AtFlags::empty())
                    .map_err(Into::into);
            #[cfg(windows)]
            let access = tempfile::tempfile_in(dir).map(drop);
            match access {
                Err(e) if matches!(e.kind(), io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem) => {
                    return Ok(false);
                }
                other => other?,
            }
        }
        Ok(true)
    }
}

fn stable(version: &str) -> Option<semver::Version> {
    semver::Version::parse(version).ok().filter(|v| v.pre.is_empty() && v.build.is_empty())
}

fn maintain(
    npm: &Path,
    program: &Path,
    bin: &str,
    pkg: &str,
    managed: Option<&Path>,
    pinned: Option<&str>,
    approved: Option<&AgentCliOffer>,
    cancel: &CancellationToken,
) -> IdeResult<AgentCliUpdateResult> {
    use AgentCliUpdateResult::*;
    let run = |args: &[&str]| run_npm(npm, args, cancel);
    let output;
    let prefix = if let Some(prefix) = managed {
        prefix
    } else {
        output = run(&["prefix", "-g"])?;
        Path::new(output.trim_end())
    };
    if !prefix.is_absolute() {
        return Err(IdeError::invalid("Invalid npm global prefix"));
    }
    let installation = Installation::at(prefix, pkg, bin);
    let Some(current) = installation.version(program, pkg, bin)? else { return Ok(Unmanaged) };
    // Managed adapters follow the catalog's reviewed version. A valid pin needs no registry
    // lookup at all, so a slow or offline registry cannot stall the settings page.
    let latest = match pinned.filter(|version| stable(version).is_some()) {
        Some(version) => version.to_owned(),
        None => serde_json::from_str(&run(&["view", &format!("{pkg}@latest"), "version", "--json"])?)
            .map_err(|_| IdeError::invalid("Invalid npm version response"))?,
    };
    let (Some(before), Some(after)) = (stable(&current), stable(&latest)) else {
        return Ok(Channel { current });
    };
    if before >= after {
        return Ok(Current { current });
    }
    let offer = AgentCliOffer { current, latest, prefix: prefix.to_owned() };
    if !installation.writable()? {
        return Ok(Permission(offer));
    }
    if approved != Some(&offer) {
        return Ok(Available(offer));
    }
    run(&install_args(prefix.to_str().unwrap(), &format!("{pkg}@{}", offer.latest)))?;
    if installation.version(program, pkg, bin)?.as_ref() != Some(&offer.latest) {
        return Err(IdeError::invalid("npm installation verification failed"));
    }
    Ok(Updated { current: offer.latest })
}

fn build_npm_command(npm: &Path, args: &[&str], loglevel: &str) -> Command {
    // Windows 上优先直接用同级 `node.exe + node_modules/npm/bin/npm-cli.js` 执行 npm，
    // 彻底绕开 `cmd.exe /C` 对含空格路径（如 `C:\Program Files\...`）剥离首尾引号的经典缺陷；
    // 若未找到同级 `npm-cli.js`，则回退至 `cmd /D /S /C ""...""` 安全转义执行。
    let mut cmd = if cfg!(windows)
        && npm
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
    {
        if let Some(dir) = npm.parent()
            && let Some((node_exe, npm_cli)) = resolve_sibling_npm_cli(dir)
        {
            let mut c = Command::new(node_exe);
            c.arg(npm_cli).args(args);
            c
        } else {
            build_windows_cmd_batch(npm, args)
        }
    } else {
        let mut c = Command::new(npm);
        c.args(args);
        c
    };
    cmd.current_dir(npm.parent().unwrap_or_else(|| Path::new(".")))
        .env("PATH", ide_core::tool_path::search_path())
        .env("NPM_CONFIG_UPDATE_NOTIFIER", "false")
        .env("NPM_CONFIG_LOGLEVEL", loglevel);
    cmd
}

/// 查找与 `npm.cmd` 同目录的 `node.exe` 与 `node_modules/npm/bin/npm-cli.js`。
fn resolve_sibling_npm_cli(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let node_exe = dir.join("node.exe");
    let npm_cli = dir.join("node_modules").join("npm").join("bin").join("npm-cli.js");
    (node_exe.is_file() && npm_cli.is_file()).then_some((node_exe, npm_cli))
}

/// Windows 批处理回退：使用 `cmd /D /S /C` + 外层引号包裹整条命令行，避免多个含空格路径被 `cmd.exe` 剥掉首尾引号。
#[cfg(windows)]
fn build_windows_cmd_batch(script: &Path, args: &[&str]) -> Command {
    use std::os::windows::process::CommandExt;
    let quote = |s: &str| {
        if s.is_empty() || s.chars().any(|c| c.is_whitespace() || matches!(c, '&' | '|' | '<' | '>' | '^' | '(' | ')'))
        {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else {
            s.to_owned()
        }
    };
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote(&script.to_string_lossy()));
    for a in args {
        parts.push(quote(a));
    }
    let mut c = Command::new("cmd");
    c.args(["/D", "/S", "/C"]);
    c.raw_arg(format!("\"{}\"", parts.join(" ")));
    c
}

#[cfg(not(windows))]
fn build_windows_cmd_batch(script: &Path, args: &[&str]) -> Command {
    let mut c = Command::new(script);
    c.args(args);
    c
}

/// 解析可用的 `npm` / `node`；若宿主机未安装或版本低于 `min_node_version`，
/// 自动下载托管便携版 Node.js LTS 并返回其路径与追加 `PATH` 目录。
fn resolve_or_install_npm(
    paths: &crate::AgentPaths,
    min_node_version: Option<&str>,
    cancel: &CancellationToken,
    on_log: &(dyn Fn(&str) + Send + Sync),
) -> IdeResult<Option<(PathBuf, Option<PathBuf>)>> {
    let search = ide_core::tool_path::search_path();
    if let (Some(node), Some(npm)) =
        (ide_core::process::find_executable("node", &search), ide_core::process::find_executable("npm", &search))
    {
        let version_ok = match min_node_version {
            None => true,
            Some(required) => node_version_meets(&node, required),
        };
        if version_ok {
            return Ok(Some((npm, None)));
        }
        on_log(&format!(
            "Detected Node.js at {} does not meet >= {required_str}; installing managed Node.js LTS...",
            node.display(),
            required_str = min_node_version.unwrap_or("")
        ));
    }
    let Some(tools_root) = paths.tools_dir() else {
        on_log("Node.js / npm was not found on PATH and no managed tools directory is available.");
        return Ok(None);
    };
    let bin_dir = ide_tools::node::ensure_managed_node(&tools_root, cancel, &|ev| match ev {
        ide_tools::InstallEvent::Line { text } => on_log(&text),
        ide_tools::InstallEvent::Progress { message, fraction } => {
            if let Some(f) = fraction {
                on_log(&format!("[progress] {:.0}% · {message}", (f * 100.0).clamp(0.0, 100.0)));
            } else {
                on_log(&format!("[progress] {message}"));
            }
        }
    })?;
    let Some((_node, npm)) = ide_tools::node::managed_node_executables(&tools_root) else {
        return Ok(None);
    };
    Ok(Some((npm, Some(bin_dir))))
}

fn node_version_meets(node: &Path, required: &str) -> bool {
    let mut cmd = std::process::Command::new(node);
    cmd.arg("--version");
    ide_core::process::prepare(&mut cmd);
    let Ok(out) = cmd.output() else { return false };
    if !out.status.success() {
        return false;
    }
    let current = String::from_utf8_lossy(&out.stdout);
    ide_core::tool_path::version_key(current.trim()) >= ide_core::tool_path::version_key(required)
}

/// 支持直接一键执行的官方安装器定义（对应前端可复制的安装命令，点「安装 CLI」即可直接流式执行）。
enum VendorInstaller {
    /// 官方一键 Shell/PowerShell 脚本（Windows 使用 PowerShell，macOS/Linux 使用 bash）
    Shell { windows: &'static str, unix: &'static str },
    /// 官方 npm 全局包（复用托管 Node.js/npm 流式安装并自动注入 PATH）
    Npm { package: &'static str, bin: &'static str },
}

fn vendor_installer(id: &str) -> Option<VendorInstaller> {
    match id {
        "cursor" => Some(VendorInstaller::Shell {
            windows: "irm 'https://cursor.com/install?win32=true' | iex",
            unix: "curl https://cursor.com/install -fsS | bash",
        }),
        "kiro" => Some(VendorInstaller::Shell {
            windows: "curl -fsSL https://cli.kiro.dev/install | bash",
            unix: "curl -fsSL https://cli.kiro.dev/install | bash",
        }),
        "goose" => Some(VendorInstaller::Shell {
            windows: "irm https://github.com/block/goose/releases/download/stable/download_cli.ps1 | iex",
            unix: "curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash",
        }),
        "trae" => Some(VendorInstaller::Npm { package: "@trae-ai/trae-cli", bin: "traecli" }),
        "minimax-code" => Some(VendorInstaller::Npm { package: "@minimax-ai/code", bin: "mcode" }),
        _ => None,
    }
}

/// 将官方安装脚本常见的用户级 bin 目录注册到进程兜底 PATH，安装完成后无需重启即可立即识别。
fn register_common_vendor_bin_dirs(paths: &crate::AgentPaths) {
    let Some(home) = paths.home_dir.as_deref() else {
        return;
    };
    let candidates = [
        home.join(".local").join("bin"),
        home.join(".antigravity").join("bin"),
        home.join(".cursor").join("bin"),
        home.join("AppData").join("Local").join("agy").join("bin"),
        home.join("AppData").join("Local").join("cursor-agent"),
        home.join("AppData").join("Local").join("Programs").join("antigravity"),
    ];
    for dir in candidates {
        if dir.is_dir() {
            ide_core::tool_path::register_extra_bin_dir(dir);
        }
    }
}

/// 对带官方安装命令的智能体执行一键流式安装（若不属于该集合则返回 `Ok(None)` 交由默认渠道处理）。
fn vendor_install_streamed(
    paths: &crate::AgentPaths,
    id: &str,
    cancel: &CancellationToken,
    on_log: &(dyn Fn(&str) + Send + Sync),
) -> IdeResult<Option<AgentCliInstallResult>> {
    let Some(installer) = vendor_installer(id) else {
        return Ok(None);
    };
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    match installer {
        VendorInstaller::Npm { package: pkg, bin } => {
            let prefix = paths.cli_dir.join(id);
            let Some((npm, extra_path)) = resolve_or_install_npm(paths, None, cancel, on_log)? else {
                on_log("Node.js / npm could not be resolved.");
                return Ok(Some(AgentCliInstallResult::NodeRequired));
            };
            let _lock = lock_prefix(&prefix)?;
            let prefix_str = prefix.to_string_lossy().into_owned();
            let args = install_args(&prefix_str, pkg);
            on_log(&format!("> {} {}", npm.display(), args.join(" ")));
            match run_npm_streamed(&npm, &args, extra_path.as_deref(), cancel, on_log) {
                Err(error) if error.kind == ErrorKind::Unavailable => {
                    on_log(&format!("[error] {}", error.message));
                    return Ok(Some(AgentCliInstallResult::Error { code: error.message }));
                }
                result => {
                    result?;
                }
            }
            let _ = fs::write(prefix.join(INSTALLED_MARKER), format!("{pkg}\n"));
            let link = Installation::at(&prefix, pkg, bin).link;
            if let Some(dir) = link.parent() {
                ide_core::tool_path::register_extra_bin_dir(dir.to_path_buf());
            }
            Ok(Some(AgentCliInstallResult::Installed))
        }
        VendorInstaller::Shell { windows, unix } => {
            #[cfg(windows)]
            let (script, cmd) = {
                let mut c = Command::new("powershell.exe");
                c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", windows]);
                (windows, c)
            };
            #[cfg(not(windows))]
            let (script, cmd) = {
                let mut c = Command::new("bash");
                c.args(["-lc", unix]);
                (unix, c)
            };
            #[cfg(windows)]
            let _ = unix;
            #[cfg(not(windows))]
            let _ = windows;
            on_log(&format!("> {script}"));
            match ide_tools::run_streamed(cmd, cancel, &|ev| match ev {
                ide_tools::InstallEvent::Line { text } => on_log(&text),
                ide_tools::InstallEvent::Progress { message, .. } => on_log(&message),
            }) {
                Ok(_) => {
                    register_common_vendor_bin_dirs(paths);
                    Ok(Some(AgentCliInstallResult::Installed))
                }
                Err(e) if e.kind == ErrorKind::Cancelled => Err(e),
                Err(e) => {
                    on_log(&format!("[error] {}", e.message));
                    Ok(Some(AgentCliInstallResult::Error { code: e.message }))
                }
            }
        }
    }
}

fn run_npm_streamed(
    npm: &Path,
    args: &[&str],
    extra_path: Option<&Path>,
    cancel: &CancellationToken,
    on_log: &(dyn Fn(&str) + Send + Sync),
) -> IdeResult<String> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let mut cmd = build_npm_command(npm, args, "notice");
    if let Some(dir) = extra_path {
        // 确保刚安装好的托管 Node.js 目录排在子进程 PATH 最前面
        let current = std::env::var_os("PATH").unwrap_or_default();
        let mut dirs = vec![dir.to_path_buf()];
        dirs.extend(std::env::split_paths(&current));
        if let Ok(joined) = std::env::join_paths(dirs) {
            cmd.env("PATH", joined);
        }
    }
    ide_tools::run_streamed(cmd, cancel, &|ev| match ev {
        ide_tools::InstallEvent::Line { text } => on_log(&text),
        ide_tools::InstallEvent::Progress { message, .. } => on_log(&message),
    })
    .map_err(|e| {
        if e.kind == ErrorKind::Cancelled {
            return e;
        }
        // 保留 npm 的真实错误行（不再吞成笼统的 "npm"），便于用户在安装日志中定位原因
        let detail = e.message.trim();
        let summary = if detail.is_empty() { "npm exited with an error".to_string() } else { detail.to_string() };
        IdeError::unavailable(summary)
    })
}

fn run_npm(npm: &Path, args: &[&str], cancel: &CancellationToken) -> IdeResult<String> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let cmd = build_npm_command(npm, args, "error");
    ide_tools::run_streamed(cmd, cancel, &|_| {}).map_err(|e| {
        if e.kind == ErrorKind::Cancelled {
            return e;
        }
        let code = e
            .message
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .find(|w| {
                matches!(
                    *w,
                    "EACCES" | "EPERM" | "EROFS" | "ENOTFOUND" | "EAI_AGAIN" | "ETIMEDOUT" | "E404" | "E401" | "E403"
                )
            })
            .unwrap_or_else(|| {
                let trimmed = e.message.trim();
                if trimmed.is_empty() { "npm" } else { trimmed }
            });
        IdeError::unavailable(code)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    const PKG: &str = "@anthropic-ai/claude-code";

    struct Fixture {
        root: TempDir,
        install: Installation,
    }

    impl Fixture {
        fn new() -> Self {
            let root = tempfile::Builder::new().prefix("全局 prefix ").tempdir().unwrap();
            let install = Installation::at(root.path(), PKG, "claude");
            fs::create_dir_all(&install.folder).unwrap();
            fs::create_dir_all(install.link.parent().unwrap()).unwrap();
            fs::write(install.folder.join("entry.js"), "").unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(install.folder.join("entry.js"), &install.link).unwrap();
            #[cfg(windows)]
            fs::write(&install.link, r#"@"%dp0%\node_modules\@anthropic-ai\claude-code\entry.js""#).unwrap();
            let fixture = Self { root, install };
            fixture.manifest(PKG, "2.1.9");
            fixture
        }

        fn manifest(&self, name: &str, version: &str) {
            fs::write(
                self.install.folder.join("package.json"),
                json!({"name":name,"version":version,"bin":{"claude":"entry.js"}}).to_string(),
            )
            .unwrap();
        }
        fn version(&self) -> Option<String> {
            self.install.version(&self.install.link, PKG, "claude").unwrap()
        }

        #[cfg(unix)]
        fn npm(&self, script: &str) -> PathBuf {
            use std::os::unix::fs::PermissionsExt;
            let path = self.root.path().join("npm");
            fs::write(&path, format!("#!/bin/sh\nset -eu\n{script}\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }
    }

    #[test]
    fn builtin_adapters_use_the_catalog_pinned_package() {
        assert_eq!(package("claude-acp"), Some("@agentclientprotocol/claude-agent-acp"));
        assert_eq!(package("codex-acp"), Some("@agentclientprotocol/codex-acp"));
        assert_eq!(pinned_version("codex-acp"), Some("2.13.0"));
        assert_eq!(
            install_spec("codex-acp", "@agentclientprotocol/codex-acp"),
            "@agentclientprotocol/codex-acp@2.13.0"
        );
    }

    #[test]
    fn requires_the_selected_install_and_its_exact_package_entry() {
        let f = Fixture::new();
        assert_eq!(f.version().as_deref(), Some("2.1.9"));
        let other = f.root.path().join("other");
        fs::write(&other, "").unwrap();
        assert_eq!(f.install.version(&other, PKG, "claude").unwrap(), None);
        f.manifest("other-package", "2.1.9");
        assert_eq!(f.version(), None);
        f.manifest(PKG, "2.1.9");
        fs::remove_file(&f.install.link).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, &f.install.link).unwrap();
        #[cfg(windows)]
        fs::write(&f.install.link, r#"@"%dp0%\other""#).unwrap();
        assert_eq!(f.version(), None);
    }

    #[test]
    fn a_valid_pin_skips_the_latest_request() {
        // The npm path does not exist: only a skipped `view` can make this succeed.
        let f = Fixture::new();
        let result = maintain(
            Path::new("definitely-missing-npm"),
            &f.install.link,
            "claude",
            PKG,
            Some(f.root.path()),
            Some("2.1.9"),
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(result, AgentCliUpdateResult::Current { current: "2.1.9".into() });
    }

    #[cfg(unix)]
    const NPM: &str = r#"case "$1" in
prefix) pwd -P ;;
view) cat latest ;;
install)
    test "$2" = "-g" && test "$3" = "--prefix" && test "$4" = "$(pwd -P)"
    test "$7" = "@anthropic-ai/claude-code@2.1.12"
    cp updated.json "$4/lib/node_modules/@anthropic-ai/claude-code/package.json"
    touch installed ;;
*) exit 2 ;;
esac"#;

    #[cfg(unix)]
    #[test]
    fn installs_only_the_confirmed_offer_and_rechecks_ownership() {
        use AgentCliUpdateResult::*;
        let f = Fixture::new();
        let npm = f.npm(NPM);
        let cancel = CancellationToken::new();
        let run = |offer: Option<&AgentCliOffer>| {
            maintain(&npm, &f.install.link, "claude", PKG, None, None, offer, &cancel).unwrap()
        };
        let latest = f.root.path().join("latest");
        fs::write(&latest, r#""2.1.12""#).unwrap();
        let Available(offer) = run(None) else { panic!("expected an offer") };
        for different in [
            AgentCliOffer { prefix: PathBuf::from("/other"), ..offer.clone() },
            AgentCliOffer { current: "2.0.0".into(), ..offer.clone() },
        ] {
            assert_eq!(run(Some(&different)), Available(offer.clone()));
        }
        fs::write(&latest, r#""2.2.0""#).unwrap();
        assert!(matches!(run(Some(&offer)), Available(new) if new.latest == "2.2.0"));
        fs::write(&latest, r#""2.0.0""#).unwrap();
        assert!(matches!(run(Some(&offer)), Current { .. }));
        fs::write(&latest, r#""2.2.0-beta.1""#).unwrap();
        assert!(matches!(run(Some(&offer)), Channel { .. }));
        fs::write(&latest, r#""2.1.12""#).unwrap();
        f.manifest("other-package", "2.1.9");
        assert_eq!(run(Some(&offer)), Unmanaged);
        assert!(!f.root.path().join("installed").exists());
        f.manifest(PKG, "2.1.12");
        fs::copy(f.install.folder.join("package.json"), f.root.path().join("updated.json")).unwrap();
        f.manifest(PKG, "2.1.9");
        assert_eq!(run(Some(&offer)), Updated { current: "2.1.12".into() });
        assert!(f.root.path().join("installed").exists());
        assert_eq!(run(None), Current { current: "2.1.12".into() });
    }

    #[cfg(unix)]
    #[test]
    fn permission_failure_never_starts_an_install() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let npm = f.npm(NPM);
        fs::write(f.root.path().join("latest"), r#""2.1.12""#).unwrap();
        let run = |offer: Option<&AgentCliOffer>| {
            maintain(&npm, &f.install.link, "claude", PKG, None, None, offer, &CancellationToken::new()).unwrap()
        };
        let AgentCliUpdateResult::Available(offer) = run(None) else { panic!("expected an offer") };
        fs::set_permissions(&f.install.folder, fs::Permissions::from_mode(0o555)).unwrap();
        // root can write even when no mode bit grants write permission.
        if tempfile::tempfile_in(&f.install.folder).is_err() {
            assert_eq!(run(Some(&offer)), AgentCliUpdateResult::Permission(offer));
        }
        fs::set_permissions(&f.install.folder, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!f.root.path().join("installed").exists());
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_stops_a_running_npm_process() {
        use std::time::{Duration, Instant};
        let f = Fixture::new();
        let npm = f.npm(
            r#"case "$1" in
prefix) pwd -P ;;
view) echo '"2.1.12"' ;;
install) touch started; exec sleep 30 ;;
esac"#,
        );
        let cancel = CancellationToken::new();
        let AgentCliUpdateResult::Available(offer) =
            maintain(&npm, &f.install.link, "claude", PKG, None, None, None, &cancel).unwrap()
        else {
            panic!("expected an offer")
        };
        let started = f.root.path().join("started");
        std::thread::scope(|s| {
            let op = s.spawn(|| maintain(&npm, &f.install.link, "claude", PKG, None, None, Some(&offer), &cancel));
            let deadline = Instant::now() + Duration::from_secs(5);
            while !started.exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            cancel.cancel();
            assert!(started.exists());
            assert_eq!(op.join().unwrap().unwrap_err().kind, ErrorKind::Cancelled);
        });
        assert_eq!(f.version().as_deref(), Some("2.1.9"));
    }
}
