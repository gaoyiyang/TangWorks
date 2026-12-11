//! Managed ACP binaries for catalog agents whose vendor does not publish an npm package.
//!
//! A built-in binary stays a built-in: it is installed under
//! `<local_data>/tangworks/acp-binaries/<id>/<version>/`, `provider_specs` binds its
//! `managed_cli`, and no `<config>/agents/<id>.toml` is written (so env/removal/settings
//! keep working exactly as for npm-managed agents).

use crate::catalog::{self, Distribution};
use crate::{AgentPaths, IdeError, IdeResult};
use ide_core::CancellationToken;
use std::fs;
use std::path::{Path, PathBuf};

const MARKER: &str = ".tangworks-installed";

/// The installed executable for catalog `id`, when the marker and executable still exist.
pub(crate) fn installed(paths: &AgentPaths, id: &str) -> Option<PathBuf> {
    let agent = catalog::agent(id)?;
    if !matches!(agent.distribution, Distribution::Binary | Distribution::Uvx) {
        return None;
    }
    let dir = paths.binaries_dir()?.join(agent.id).join(agent.version?);
    let relative = fs::read_to_string(dir.join(MARKER)).ok()?;
    let relative = Path::new(relative.trim());
    if relative.is_absolute() || relative.components().any(|part| matches!(part, std::path::Component::ParentDir)) {
        return None;
    }
    let exe = dir.join(relative);
    (exe.is_file() && exe.starts_with(&dir)).then_some(exe)
}

/// 当前平台的官方托管二进制直链信息（对齐 Codeg `registry.rs` 的 6 平台发布包定义）。
struct DirectBinarySpec {
    archive: &'static str,
    cmd: &'static str,
    sha256: Option<&'static str>,
}

/// 返回内建 Binary 智能体在当前操作系统/架构下的官方直链（若有）。
fn direct_binary_spec(id: &str) -> Option<DirectBinarySpec> {
    let platform = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-aarch64",
        ("macos", "x86_64") => "darwin-x86_64",
        ("linux", "aarch64") => "linux-aarch64",
        ("linux", "x86_64") => "linux-x86_64",
        ("windows", "aarch64") => "windows-aarch64",
        ("windows", "x86_64") => "windows-x86_64",
        _ => return None,
    };
    match id {
        // 对齐 Codeg `ANTIGRAVITY_CLI_VERSION = "1.5.28"` 6 平台官方直链与 SHA-256 校验
        "antigravity" => {
            let (archive, cmd, sha256) = match platform {
                "darwin-aarch64" => (
                    "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.28/agy_cli_mac_arm64.tar.gz",
                    "agy",
                    "ea9343acb68580aa320251fc4d9573fcea11d88871b7f0fb55e42037650941ca",
                ),
                "darwin-x86_64" => (
                    "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.28/agy_cli_mac_x64.tar.gz",
                    "agy",
                    "ef2d68f91b503eef46546019098a23e657caf8156b714ae30d49d30b055a9271",
                ),
                "linux-aarch64" => (
                    "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.28/agy_cli_linux_arm64.tar.gz",
                    "agy",
                    "5080e164544c0fd2f94bb2734e8a510d93793f0d7f0a58e62e5b9542540d7479",
                ),
                "linux-x86_64" => (
                    "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.28/agy_cli_linux_x64.tar.gz",
                    "agy",
                    "b648a39bbab6d15c9b8516395cc59a14e39ae6c3ead23dc7f9d98cfe37371613",
                ),
                "windows-aarch64" => (
                    "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.28/agy_cli_windows_arm64.zip",
                    "agy.exe",
                    "e8cb5a61f043d1830c87e72289072169547ca2de49c8544994e05e980f38a80d",
                ),
                "windows-x86_64" => (
                    "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.28/agy_cli_windows_x64.zip",
                    "agy.exe",
                    "bba6ae9aca8b98f09f683b0357d9819a16136c62b1a4953000ff18a27a71d5f4",
                ),
                _ => return None,
            };
            Some(DirectBinarySpec { archive, cmd, sha256: Some(sha256) })
        }
        // 对齐 Codeg OpenCode `2.5.1` 6 平台官方直链
        "opencode" => {
            let (archive, cmd) = match platform {
                "darwin-aarch64" => (
                    "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-darwin-arm64.zip",
                    "opencode",
                ),
                "darwin-x86_64" => (
                    "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-darwin-x64.zip",
                    "opencode",
                ),
                "linux-aarch64" => (
                    "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-linux-arm64.tar.gz",
                    "opencode",
                ),
                "linux-x86_64" => (
                    "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-linux-x64.tar.gz",
                    "opencode",
                ),
                "windows-aarch64" => (
                    "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-windows-arm64.zip",
                    "opencode.exe",
                ),
                "windows-x86_64" => (
                    "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-windows-x64.zip",
                    "opencode.exe",
                ),
                _ => return None,
            };
            Some(DirectBinarySpec { archive, cmd, sha256: None })
        }
        _ => None,
    }
}

/// Installs catalog `id` into its managed binary directory and records the executable.
pub(crate) fn install(
    paths: &AgentPaths,
    id: &str,
    cancel: &CancellationToken,
    emit: ide_tools::Emit,
) -> IdeResult<PathBuf> {
    let agent = catalog::agent(id).ok_or_else(|| IdeError::invalid(format!("unknown catalog agent `{id}`")))?;
    if !matches!(agent.distribution, Distribution::Binary | Distribution::Uvx) {
        return Err(IdeError::invalid(format!("{} is not a managed binary agent", agent.name)));
    }
    // Cursor 的目录树结构由官方脚本安装（cli_update::vendor_installer 处理），不走单文件缓存。
    if agent.id == "cursor" {
        let hint = agent.install_url.map(|url| format!(" Install it from {url}.")).unwrap_or_default();
        return Err(IdeError::unavailable(format!("{} needs its vendor installer.{hint}", agent.name)));
    }
    let version = agent.version.ok_or_else(|| IdeError::invalid(format!("{} has no pinned version", agent.name)))?;
    let root = paths.binaries_dir().ok_or_else(|| IdeError::internal("no local data directory"))?;
    fs::create_dir_all(root.join(agent.id))?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(agent.id).join(".install.lock"))?;
    lock.lock()?;
    // Another window may have finished this exact version while we waited for the file lock.
    // Re-check before `install_managed` removes the directory and downloads it again.
    if let Some(exe) = installed(paths, id) {
        return Ok(exe);
    }
    let dir = root.join(agent.id).join(version);
    let exe = if let Some(direct) = direct_binary_spec(agent.id) {
        crate::registry::install_direct_binary(direct.archive, direct.cmd, direct.sha256, &dir, cancel, emit)?
    } else {
        let registry = paths.registry_paths().ok_or_else(|| IdeError::internal("no ACP Registry directories"))?;
        crate::registry::install_managed(&registry, agent.id, &dir, false, cancel, emit)?
    };
    let relative = exe
        .strip_prefix(&dir)
        .map_err(|_| IdeError::internal("the managed binary was installed outside its directory"))?;
    fs::write(dir.join(MARKER), relative.to_string_lossy().as_bytes())?;
    // 托管二进制安装完成后立即注入运行期 PATH 兜底列表
    if let Some(bin_dir) = exe.parent() {
        ide_core::tool_path::register_extra_bin_dir(bin_dir.to_path_buf());
    }
    emit(ide_tools::InstallEvent::Line { text: format!("{} {} installed", agent.name, version) });
    Ok(exe)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(home: &Path) -> AgentPaths {
        AgentPaths {
            project_root: home.to_path_buf(),
            store_dir: home.join("data"),
            worktrees_dir: home.join("worktrees"),
            models_file: home.join("models.json"),
            cli_dir: home.join("local").join("tangworks").join("agent-cli"),
            catalogs: Default::default(),
            custom_agents_dir: None,
            home_dir: Some(home.to_path_buf()),
            env_secrets: None,
        }
    }

    #[test]
    fn a_finished_install_is_reused_after_the_lock() {
        // Window B waits on the file lock while window A finishes; the re-check must return
        // A's executable instead of removing the directory and downloading it again.
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let target = paths.binaries_dir().unwrap().join("opencode").join("2.5.1");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join(MARKER), "opencode.exe").unwrap();
        std::fs::write(target.join("opencode.exe"), "binary").unwrap();

        let exe = install(&paths, "opencode", &CancellationToken::new(), &|_| {}).unwrap();
        assert_eq!(exe, target.join("opencode.exe"));
    }
}
