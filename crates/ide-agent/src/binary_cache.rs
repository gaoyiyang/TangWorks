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
    // The ACP Registry currently names an older Antigravity adapter and does not carry
    // Cursor's directory-tree entry point. Use their vendor installers until the managed
    // catalogs carry the exact vendor archive.
    if matches!(agent.id, "cursor" | "antigravity") {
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
    let dir = root.join(agent.id).join(version);
    let registry = paths.registry_paths().ok_or_else(|| IdeError::internal("no ACP Registry directories"))?;
    let exe = crate::registry::install_managed(&registry, agent.id, &dir, false, cancel, emit)?;
    let relative = exe
        .strip_prefix(&dir)
        .map_err(|_| IdeError::internal("the managed binary was installed outside its directory"))?;
    fs::write(dir.join(MARKER), relative.to_string_lossy().as_bytes())?;
    emit(ide_tools::InstallEvent::Line { text: format!("{} {} installed", agent.name, version) });
    Ok(exe)
}
