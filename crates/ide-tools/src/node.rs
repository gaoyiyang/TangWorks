//! 托管便携版 Node.js LTS 运行时：
//! 当宿主机未安装 Node.js/npm 或版本低于智能体要求时，自动下载官方 Node.js LTS 便携包
//! （官方源失败时自动回退至 npmmirror 镜像），解压到 `<app-data>/tools/node/current/`。
//!
//! 由于 [`crate::tools_bin_dirs`] 在应用启动时即把该目录加入进程 `PATH`，
//! 托管 Node.js 安装完成后无需重启应用，所有预检、npm 安装器与子进程都会立即生效。

use crate::InstallEvent;
use crate::archive::{self, ArchiveKind};
use crate::platform::{Arch, Os, Platform};
use crate::process::{Emit, Http};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::fs;
use std::path::{Path, PathBuf};

/// 默认托管安装的 Node.js LTS 版本（满足当前所有内置/ACP 智能体 >=18 / >=20 / >=22 的版本要求）。
pub const MANAGED_NODE_VERSION: &str = "22.16.0";

const VERSION_MARKER: &str = ".tangworks-node-version";

/// 托管 Node.js 解压根目录：`<tools>/node/current`。
pub fn managed_node_root(tools_root: &Path) -> PathBuf {
    tools_root.join("node").join("current")
}

/// 托管 Node.js 可执行文件所在目录（Windows 直接在根目录，macOS/Linux 在 `bin/`）。
pub fn managed_node_bin_dir(tools_root: &Path, platform: Platform) -> PathBuf {
    let root = managed_node_root(tools_root);
    match platform.os {
        Os::Windows => root,
        Os::Mac | Os::Linux => root.join("bin"),
    }
}

/// 返回托管 Node.js 已安装且可用的 `(node, npm)` 路径。
pub fn managed_node_executables(tools_root: &Path) -> Option<(PathBuf, PathBuf)> {
    managed_node_executables_for(tools_root, Platform::current())
}

fn managed_node_executables_for(tools_root: &Path, platform: Platform) -> Option<(PathBuf, PathBuf)> {
    let bin_dir = managed_node_bin_dir(tools_root, platform);
    let (node_name, npm_name) = match platform.os {
        Os::Windows => ("node.exe", "npm.cmd"),
        Os::Mac | Os::Linux => ("node", "npm"),
    };
    let node = bin_dir.join(node_name);
    let npm = bin_dir.join(npm_name);
    (node.is_file() && npm.is_file()).then_some((node, npm))
}

/// 计算指定平台与版本的官方及镜像下载地址列表（按优先级排序）。
pub fn archive_urls(version: &str, platform: Platform) -> Option<(String, Vec<String>)> {
    let (slug, ext) = match (platform.os, platform.arch) {
        (Os::Windows, Arch::X64) => ("win-x64", "zip"),
        (Os::Windows, Arch::Arm64) => ("win-arm64", "zip"),
        (Os::Mac, Arch::Arm64) => ("darwin-arm64", "tar.gz"),
        (Os::Mac, Arch::X64) => ("darwin-x64", "tar.gz"),
        (Os::Linux, Arch::X64) => ("linux-x64", "tar.gz"),
        (Os::Linux, Arch::Arm64) => ("linux-arm64", "tar.gz"),
    };
    let filename = format!("node-v{version}-{slug}.{ext}");
    let urls = vec![
        format!("https://nodejs.org/dist/v{version}/{filename}"),
        format!("https://npmmirror.com/mirrors/node/v{version}/{filename}"),
    ];
    Some((filename, urls))
}

/// 确保托管版 Node.js LTS 已就绪；若尚未安装则自动下载、解压并返回其 `bin` 目录。
pub fn ensure_managed_node(tools_root: &Path, cancel: &CancellationToken, emit: Emit) -> IdeResult<PathBuf> {
    let platform = Platform::current();
    if managed_node_executables_for(tools_root, platform).is_some() {
        return Ok(managed_node_bin_dir(tools_root, platform));
    }
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }

    let node_parent = tools_root.join("node");
    fs::create_dir_all(&node_parent)?;
    // 文件锁避免多个窗口/预检并发重复下载同一份 Node.js
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(node_parent.join(".install.lock"))?;
    lock.lock()?;

    if managed_node_executables_for(tools_root, platform).is_some() {
        return Ok(managed_node_bin_dir(tools_root, platform));
    }

    let (filename, urls) = archive_urls(MANAGED_NODE_VERSION, platform)
        .ok_or_else(|| IdeError::unavailable("Unsupported platform for managed Node.js"))?;
    let search = ide_core::tool_path::search_path();
    let http = Http::new(&search)?.https_only();

    let staging = node_parent.join(format!(".staging-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging)?;
    let archive_path = staging.join(&filename);

    emit(InstallEvent::Line {
        text: format!("Node.js not found (or too old). Downloading managed Node.js v{MANAGED_NODE_VERSION}..."),
    });

    let mut last_err: Option<IdeError> = None;
    for (idx, url) in urls.iter().enumerate() {
        if cancel.is_cancelled() {
            let _ = fs::remove_dir_all(&staging);
            return Err(IdeError::cancelled());
        }
        emit(InstallEvent::Line { text: format!("Downloading {url}") });
        match http.download(url, &archive_path, None, cancel, emit) {
            Ok(()) => {
                last_err = None;
                break;
            }
            Err(err) => {
                if idx + 1 < urls.len() {
                    emit(InstallEvent::Line {
                        text: format!("Download failed ({}), trying mirror fallback...", err.message),
                    });
                }
                let _ = fs::remove_file(&archive_path);
                last_err = Some(err);
            }
        }
    }
    if let Some(err) = last_err {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }

    let unpack_dir = staging.join("unpacked");
    emit(InstallEvent::Line { text: format!("Extracting {filename}...") });
    let kind = ArchiveKind::from_name(&filename);
    if let Err(err) = archive::extract(&archive_path, kind, &unpack_dir, "node", cancel) {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }

    // Node.js 归档顶层通常包了一层 `node-v22.x.x-<slug>/` 目录，剥离这一层直接落到 current/
    let extracted_root = single_subdir(&unpack_dir).unwrap_or(unpack_dir.clone());
    let target = managed_node_root(tools_root);
    let backup = node_parent.join(format!(".backup-{}", std::process::id()));
    let _ = fs::remove_dir_all(&backup);
    if target.exists() {
        fs::rename(&target, &backup)?;
    }
    if let Err(err) = fs::rename(&extracted_root, &target) {
        if backup.exists() {
            let _ = fs::rename(&backup, &target);
        }
        let _ = fs::remove_dir_all(&staging);
        return Err(err.into());
    }
    let _ = fs::remove_dir_all(&backup);
    let _ = fs::remove_dir_all(&staging);

    if managed_node_executables_for(tools_root, platform).is_none() {
        return Err(IdeError::internal("Managed Node.js unpacked, but node/npm executables were not found"));
    }
    let _ = fs::write(target.join(VERSION_MARKER), MANAGED_NODE_VERSION.as_bytes());
    let bin_dir = managed_node_bin_dir(tools_root, platform);
    ide_core::tool_path::register_extra_bin_dir(bin_dir.clone());
    // 系统原本缺少 Node.js 时，将托管 Node.js/npm 目录一并注册到用户全局 PATH，方便外部终端直接使用 node / npm
    register_node_in_user_global_path(&bin_dir, emit);
    emit(InstallEvent::Line {
        text: format!("Managed Node.js v{MANAGED_NODE_VERSION} installed at {}", target.display()),
    });
    Ok(bin_dir)
}

/// 将 `dir` 去重追加到以 `sep` 分隔的 PATH 字符串中；若已存在则返回 `None`。
fn append_user_path_entry(current: &str, dir: &str, sep: char, case_insensitive: bool) -> Option<String> {
    let normalize = |s: &str| {
        let trimmed = s.trim().trim_end_matches(['\\', '/']);
        if case_insensitive { trimmed.to_ascii_lowercase() } else { trimmed.to_owned() }
    };
    let target_norm = normalize(dir);
    if target_norm.is_empty() {
        return None;
    }
    let exists = current.split(sep).any(|entry| normalize(entry) == target_norm);
    if exists {
        return None;
    }
    let trimmed = current.trim_end_matches(sep);
    if trimmed.is_empty() { Some(dir.to_owned()) } else { Some(format!("{trimmed}{sep}{dir}")) }
}

/// 将托管 Node.js / npm 目录注册到用户级全局 PATH（尽力而为，不阻断安装主流程）。
fn register_node_in_user_global_path(bin_dir: &Path, emit: Emit) {
    let dir_str = bin_dir.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        // 通过 .NET Environment API 写入 HKCU\Environment\Path（不受 setx 1024 字符截断限制，自动广播 WM_SETTINGCHANGE）
        let escaped = dir_str.replace('\'', "''");
        let ps = format!(
            "$dir = '{escaped}'; \
             $cur = [Environment]::GetEnvironmentVariable('Path', 'User'); \
             if ($null -eq $cur) {{ $cur = '' }}; \
             $norm = $dir.TrimEnd('\\', '/').ToLowerInvariant(); \
             $parts = $cur -split ';' | Where-Object {{ $_ -and $_.Trim() -ne '' }}; \
             $has = $false; \
             foreach ($p in $parts) {{ if ($p.Trim().TrimEnd('\\', '/').ToLowerInvariant() -eq $norm) {{ $has = $true; break }} }}; \
             if (-not $has) {{ \
               $next = if ($parts.Count -gt 0) {{ ($parts -join ';') + ';' + $dir }} else {{ $dir }}; \
               [Environment]::SetEnvironmentVariable('Path', $next, 'User'); \
               Write-Output 'ADDED' \
             }} else {{ \
               Write-Output 'EXISTS' \
             }}"
        );
        let mut cmd = std::process::Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps]);
        ide_core::process::prepare(&mut cmd);
        if let Ok(out) = cmd.output()
            && out.status.success()
            && String::from_utf8_lossy(&out.stdout).contains("ADDED")
        {
            emit(InstallEvent::Line {
                text: format!("Registered {dir_str} to user global PATH (node / npm available globally)."),
            });
        }
    }
    #[cfg(not(windows))]
    {
        use std::io::Write;
        let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
            return;
        };
        let export_line = format!("export PATH=\"$PATH:{dir_str}\" # TangWorks managed Node.js");
        let mut updated = false;
        for rc_name in [".zshrc", ".bashrc", ".profile"] {
            let rc_path = home.join(rc_name);
            if !rc_path.is_file() && rc_name != ".profile" {
                continue;
            }
            let content = fs::read_to_string(&rc_path).unwrap_or_default();
            if content.contains(&dir_str) {
                continue;
            }
            if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&rc_path) {
                let prefix = if content.is_empty() || content.ends_with('\n') { "" } else { "\n" };
                if writeln!(file, "{prefix}{export_line}").is_ok() {
                    updated = true;
                }
            }
        }
        // 若 ~/.local/bin 存在且尚无 node/npm，顺手创建软链以便非交互式终端直接可用
        let local_bin = home.join(".local").join("bin");
        if local_bin.is_dir() {
            for tool in ["node", "npm", "npx"] {
                let src = bin_dir.join(tool);
                let dst = local_bin.join(tool);
                if src.is_file() && !dst.exists() {
                    let _ = std::os::unix::fs::symlink(&src, &dst);
                }
            }
        }
        if updated {
            emit(InstallEvent::Line {
                text: format!("Registered {dir_str} to shell profile PATH (node / npm available globally)."),
            });
        }
    }
    let _ = append_user_path_entry;
}

/// 若解压目录下仅有一个子目录（典型归档布局），返回该子目录路径。
fn single_subdir(dir: &Path) -> Option<PathBuf> {
    let mut dirs = fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).filter(|p| p.is_dir());
    let first = dirs.next()?;
    if dirs.next().is_some() { None } else { Some(first) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_urls_cover_windows_and_unix_with_mirror_fallback() {
        let (win_file, win_urls) = archive_urls("22.16.0", Platform { os: Os::Windows, arch: Arch::X64 }).unwrap();
        assert_eq!(win_file, "node-v22.16.0-win-x64.zip");
        assert_eq!(win_urls.len(), 2);
        assert!(win_urls[0].starts_with("https://nodejs.org/dist/v22.16.0/"));
        assert!(win_urls[1].starts_with("https://npmmirror.com/mirrors/node/v22.16.0/"));

        let (mac_file, mac_urls) = archive_urls("22.16.0", Platform { os: Os::Mac, arch: Arch::Arm64 }).unwrap();
        assert_eq!(mac_file, "node-v22.16.0-darwin-arm64.tar.gz");
        assert_eq!(mac_urls.len(), 2);
    }

    #[test]
    fn managed_node_executables_detects_installed_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let platform = Platform::current();
        assert!(managed_node_executables_for(dir.path(), platform).is_none());

        let bin = managed_node_bin_dir(dir.path(), platform);
        fs::create_dir_all(&bin).unwrap();
        let (node_name, npm_name) = match platform.os {
            Os::Windows => ("node.exe", "npm.cmd"),
            Os::Mac | Os::Linux => ("node", "npm"),
        };
        fs::write(bin.join(node_name), "stub").unwrap();
        fs::write(bin.join(npm_name), "stub").unwrap();

        let (node, npm) = managed_node_executables_for(dir.path(), platform).unwrap();
        assert_eq!(node, bin.join(node_name));
        assert_eq!(npm, bin.join(npm_name));
    }

    #[test]
    fn append_user_path_entry_deduplicates_cleanly() {
        let added = append_user_path_entry(
            r"C:\Windows\System32;C:\Tools\",
            r"C:\Program Files\TangWorks\tools\node\current",
            ';',
            true,
        );
        assert_eq!(
            added.as_deref(),
            Some(r"C:\Windows\System32;C:\Tools\;C:\Program Files\TangWorks\tools\node\current")
        );
        // 大小写和末尾斜杠差异应识别为已存在，不重复追加
        assert_eq!(
            append_user_path_entry(
                r"C:\Windows\System32;c:\program files\tangworks\tools\node\current\",
                r"C:\Program Files\TangWorks\tools\node\current",
                ';',
                true,
            ),
            None
        );
    }
}
