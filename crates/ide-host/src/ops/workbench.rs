//! 锐唐阁 (TangWorks) Codeg 风格多项目、多 Worktree 协同工作台后端。
//!
//! 打破单窗口单项目限制：在 `<config_dir>/tangworks-workbench.json` 持久化工作台纳管的
//! 多个项目根目录，支持一键添加父文件夹（自动发现子目录中的 Git 仓库，如 `公证/` 下的
//! `gongzheng`、`evidence-app`），并并发扫描每个项目的全量 Git Worktrees 及对应磁盘上的
//! Claude / Codex / Copilot 外部历史会话，让用户在同一个工作台窗口里同时操作多个项目。

use crate::Host;
use ide_agent::{AgentTask, ExternalSession};
use ide_command::command;
use ide_core::{IdeError, IdeResult, IpcPath};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const REGISTRY_FILE: &str = "tangworks-workbench.json";
/// 无项目纯聊天（自由聊天）的专用工作目录名，位于 `<config_dir>/tangworks-chats`
const STANDALONE_CHAT_DIR: &str = "tangworks-chats";

#[derive(Debug, Default, Serialize, Deserialize)]
struct RegistryFile {
    #[serde(default)]
    projects: Vec<PathBuf>,
}

/// 单个 Git Worktree 及其下属磁盘历史会话（对齐 Codeg 左侧树节点结构）
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchWorktree {
    pub path: IpcPath,
    pub name: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub main: bool,
    pub external_sessions: Vec<ExternalSession>,
}

/// 工作台纳管的单个项目（按父目录 `group` 分组展示，含全量 Worktrees）
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchProject {
    pub path: IpcPath,
    pub name: String,
    pub group: String,
    pub is_git: bool,
    pub branch: Option<String>,
    pub worktrees: Vec<WorkbenchWorktree>,
}

/// 多项目工作台完整快照：包含所有项目、全部 Worktree、磁盘外部会话、当前窗口实时会话与无项目纯聊天目录
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchSnapshot {
    pub projects: Vec<WorkbenchProject>,
    pub tasks: Vec<AgentTask>,
    pub total_external_sessions: u32,
    /// 不挂靠任何代码项目的「自由聊天」专用目录（不在文件夹列表中展示）
    pub chat_root: IpcPath,
}

/// Codeg 风格全盘扫描返回的单条历史会话（含是否已导入状态）
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GlobalScanSession {
    pub provider: String,
    pub session_id: String,
    pub title: String,
    pub cwd: String,
    pub updated_ms: f64,
    pub imported: bool,
}

/// Codeg 风格全盘扫描返回的目录分组（含该目录是否已加入工作台）
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GlobalScanFolder {
    pub path: IpcPath,
    pub name: String,
    pub already_in_workbench: bool,
    pub sessions: Vec<GlobalScanSession>,
}

/// Codeg 风格全盘扫描汇总结果
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GlobalScanResult {
    pub folders: Vec<GlobalScanFolder>,
    pub total_sessions: u32,
    pub importable_count: u32,
    pub no_folder_count: u32,
    pub agent_counts: HashMap<String, u32>,
}

/// 批量导入请求项（对齐 Codeg `SelectedSessionKey`）
#[derive(Debug, Clone, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportSessionSelection {
    pub provider: String,
    pub session_id: String,
    pub folder_path: PathBuf,
}

/// 批量导入完成统计（对齐 Codeg `ImportSelectedResult`）
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportSelectedResult {
    pub imported: u32,
    pub skipped: u32,
    pub created_folders: u32,
    pub failed: u32,
    pub errors: Vec<String>,
}

/// 获取并确保「自由聊天」专用目录存在，供无项目聊天与 0 项目启动工作台时作为后台上下文使用
pub(crate) fn standalone_chat_root(config_dir: &Path) -> PathBuf {
    let dir = config_dir.join(STANDALONE_CHAT_DIR);
    let _ = std::fs::create_dir_all(&dir);
    canon(&dir)
}

/// 判断给定路径是否为内置的「自由聊天」专用目录
pub(crate) fn is_standalone_chat_root(config_dir: &Path, candidate: &Path) -> bool {
    path_key(candidate) == path_key(&standalone_chat_root(config_dir))
}

fn registry_path(config_dir: &Path) -> PathBuf {
    config_dir.join(REGISTRY_FILE)
}

fn load_saved_paths(config_dir: &Path) -> Vec<PathBuf> {
    let path = registry_path(config_dir);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<RegistryFile>(&raw).map(|f| f.projects).unwrap_or_default()
}

fn save_paths(config_dir: &Path, paths: &[PathBuf]) -> IdeResult<()> {
    let _ = std::fs::create_dir_all(config_dir);
    let data = serde_json::to_string_pretty(&RegistryFile { projects: paths.to_vec() })
        .map_err(|e| IdeError::internal(format!("serialize workbench registry: {e}")))?;
    std::fs::write(registry_path(config_dir), data)
        .map_err(|e| IdeError::internal(format!("write workbench registry: {e}")))
}

/// 规范化路径（消除 Windows `\\?\` 前缀并统一用于去重比对）
fn canon(path: &Path) -> PathBuf {
    dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn path_key(path: &Path) -> String {
    let s = canon(path).to_string_lossy().replace('\\', "/");
    let trimmed = s.trim_end_matches('/');
    if cfg!(windows) { trimmed.to_lowercase() } else { trimmed.to_owned() }
}

/// 判断目录是否已纳入工作台项目列表（或属于其中某个项目的 Git Worktree），
/// 供 `agent_create` 放行跨项目、跨 Worktree 启动多 Agent 任务。
pub(crate) fn is_workbench_root(config_dir: &Path, candidate: &Path) -> bool {
    // 放行无项目「自由聊天」目录，允许不挂靠任何项目直接发起多 Agent 对话
    if is_standalone_chat_root(config_dir, candidate) {
        return true;
    }
    is_saved_or_worktree(&load_saved_paths(config_dir), candidate)
}

/// Whether `candidate` is one of `saved` or a Git worktree grouped under one of them.
/// Taking the list in memory lets import loops see folders added earlier in the same run.
fn is_saved_or_worktree(saved: &[PathBuf], candidate: &Path) -> bool {
    let target_key = path_key(candidate);
    for proj in saved {
        if !proj.is_dir() {
            continue;
        }
        if path_key(proj) == target_key {
            return true;
        }
        if let Ok(Some(repo)) = ide_vcs::Repo::discover(proj)
            && let Ok(wts) = repo.worktrees()
            && wts.iter().any(|wt| path_key(&wt.path) == target_key)
        {
            return true;
        }
    }
    false
}

/// 汇总工作台需要展示的所有项目根目录（已持久化项目 + 当前窗口项目；自动过滤内置自由聊天目录）
fn collect_project_roots(config_dir: &Path, current_root: Option<&Path>) -> Vec<PathBuf> {
    let chat_key = path_key(&standalone_chat_root(config_dir));
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |p: PathBuf| {
        if !p.is_dir() {
            return;
        }
        let c = canon(&p);
        let k = path_key(&c);
        if k == chat_key {
            return;
        }
        if seen.insert(k) {
            out.push(c);
        }
    };
    for p in load_saved_paths(config_dir) {
        push(p);
    }
    if let Some(curr) = current_root {
        push(curr.to_path_buf());
    }
    out
}

/// 返回工作台已纳管的所有有效项目根目录及其 Git Worktree 路径，
/// 供内置 IDE MCP 后台服务自动放行工作台跨项目工具调用（类似 codeg-mcp）。
pub(crate) fn saved_workbench_roots(config_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for proj in load_saved_paths(config_dir) {
        if !proj.is_dir() {
            continue;
        }
        let c = canon(&proj);
        if seen.insert(path_key(&c)) {
            out.push(c.clone());
        }
        if let Ok(Some(repo)) = ide_vcs::Repo::discover(&c)
            && let Ok(wts) = repo.worktrees()
        {
            for wt in wts {
                let wt_c = canon(&wt.path);
                if wt_c.is_dir() && seen.insert(path_key(&wt_c)) {
                    out.push(wt_c);
                }
            }
        }
    }
    out
}

/// 扫描单个项目的 Git Worktrees（仅当目录本身是 Git 仓库根或 worktree 时才按 Git 仓库展开；
/// 非 Git 普通文件夹保留为单一文件夹节点，不越权向上继承祖先仓库或拆分其子仓库）
fn discover_project_worktrees(path: &Path) -> WorkbenchProject {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string());
    let group = path
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Workspace".to_owned());

    let mut is_git = false;
    let mut main_branch: Option<String> = None;
    let mut worktrees: Vec<WorkbenchWorktree> = Vec::new();

    if path.join(".git").exists()
        && let Ok(Some(repo)) = ide_vcs::Repo::discover(path)
    {
        is_git = true;
        if let Ok(wts) = repo.worktrees()
            && !wts.is_empty()
        {
            for wt in wts {
                if wt.main && main_branch.is_none() {
                    main_branch = wt.branch.clone();
                }
                let wt_path = canon(&wt.path);
                let wt_name =
                    wt_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| name.clone());
                worktrees.push(WorkbenchWorktree {
                    path: IpcPath(wt_path),
                    name: wt_name,
                    branch: wt.branch,
                    head: wt.head,
                    main: wt.main,
                    external_sessions: Vec::new(),
                });
            }
        }
    }

    if worktrees.is_empty() {
        worktrees.push(WorkbenchWorktree {
            path: IpcPath(path.to_path_buf()),
            name: name.clone(),
            branch: main_branch.clone(),
            head: None,
            main: true,
            external_sessions: Vec::new(),
        });
    }

    WorkbenchProject { path: IpcPath(path.to_path_buf()), name, group, is_git, branch: main_branch, worktrees }
}

fn build_projects_and_roots(config_dir: &Path, current_root: Option<&Path>) -> (Vec<WorkbenchProject>, Vec<PathBuf>) {
    let roots = collect_project_roots(config_dir, current_root);
    // 并发发现各项目的 Git Worktree 元数据，不串行阻塞
    let mut projects: Vec<WorkbenchProject> = std::thread::scope(|s| {
        let handles: Vec<_> = roots.iter().map(|r| s.spawn(move || discover_project_worktrees(r))).collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    // 按文件夹分组名 + 项目名稳定排序，贴合 Codeg 左侧多项目文件夹树
    projects.sort_by(|a, b| {
        a.group.to_lowercase().cmp(&b.group.to_lowercase()).then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    let mut unique_roots: Vec<PathBuf> = Vec::new();
    let mut seen = HashSet::new();
    for proj in &projects {
        for wt in &proj.worktrees {
            if seen.insert(wt.path.0.clone()) {
                unique_roots.push(wt.path.0.clone());
            }
        }
    }
    (projects, unique_roots)
}

fn assemble_snapshot(
    config_dir: &Path,
    mut projects: Vec<WorkbenchProject>,
    mut sessions_by_root: HashMap<PathBuf, Vec<ExternalSession>>,
    agents: Option<std::sync::Arc<ide_agent::AgentManager>>,
) -> WorkbenchSnapshot {
    for proj in &mut projects {
        for wt in &mut proj.worktrees {
            if let Some(list) = sessions_by_root.remove(&wt.path.0) {
                wt.external_sessions = list;
            }
        }
    }
    let total_external_sessions =
        projects.iter().flat_map(|p| p.worktrees.iter()).map(|w| w.external_sessions.len() as u32).sum();
    let tasks = agents.map(|mgr| mgr.list_tasks()).unwrap_or_default();
    let chat_root = IpcPath(standalone_chat_root(config_dir));
    WorkbenchSnapshot { projects, tasks, total_external_sessions, chat_root }
}

/// 快速构建工作台快照：仅返回工作台纳管目录、工作树与已导入/新建的会话任务（`tasks`），
/// 不再从 `tangworks-sessions.db` 把未勾选导入的外部磁盘会话自动塞进侧边栏，严格保持「选什么只导什么」。
async fn build_fast_snapshot(
    host: &Host,
    config_dir: PathBuf,
    current_root: Option<PathBuf>,
    agents: Option<std::sync::Arc<ide_agent::AgentManager>>,
) -> IdeResult<WorkbenchSnapshot> {
    let cfg_clone = config_dir.clone();
    let (projects, _) =
        host.blocking(move || Ok(build_projects_and_roots(&cfg_clone, current_root.as_deref()))).await?;
    // 用户主动加入工作台的项目目录（及其工作树）在内存中自动标记为已信任，
    // 避免 Agent 在工作台内通过 MCP 创建/执行自动化任务时被误拦截为 Restricted Mode。
    for proj in &projects {
        let _ = host.trust.decide(&proj.path.0, true, false);
        for wt in &proj.worktrees {
            let _ = host.trust.decide(&wt.path.0, true, false);
        }
    }
    // 双向同步：将在独立编辑器窗口（含各 Git Worktree 目录）中新建/导入的纳管项目会话也载入工作台 AgentManager
    if let Some(mgr) = agents.as_ref() {
        let mut managed_roots: Vec<PathBuf> = Vec::new();
        for p in &projects {
            managed_roots.push(p.path.0.clone());
            for wt in &p.worktrees {
                managed_roots.push(wt.path.0.clone());
            }
        }
        mgr.sync_tasks_for_roots(&managed_roots);
    }
    // 未显式导入的外部 CLI 会话保留在「导入历史会话」面板中按需勾选，避免污染侧边栏树与「最近」列表
    Ok(assemble_snapshot(&config_dir, projects, HashMap::new(), agents))
}

/// 获取多项目协同工作台的完整快照（毫秒级从本地 SQLite 读取历史会话，秒开侧边栏）
#[command(trust = always)]
pub async fn workbench_snapshot(host: &Host, window: &str) -> IdeResult<WorkbenchSnapshot> {
    let config_dir = host.config_dir.clone();
    // 预先在内存中信任内置「自由聊天」目录，确保 0 项目打开工作台时免弹窗即可直接发起聊天
    let chat_root = standalone_chat_root(&config_dir);
    let _ = host.trust.decide(&chat_root, true, false);
    let project = host.project(window).ok().filter(|p| !p.light);
    let current_root = project.as_ref().map(|p| p.root.clone());
    let agents = project.map(|p| p.agents.clone());
    build_fast_snapshot(host, config_dir, current_root, agents).await
}

/// 按需扫描外部 CLI 历史会话（Claude / Codex / Copilot）并同步写入本地 SQLite 数据库，
/// 供「导入历史会话」面板触发；同步完成后后续所有启动均直接从 SQLite 毫秒级读取。
#[command(trust = always)]
pub async fn workbench_scan_external_sessions(host: &Host, window: &str) -> IdeResult<WorkbenchSnapshot> {
    let config_dir = host.config_dir.clone();
    let project = host.project(window).ok().filter(|p| !p.light);
    let current_root = project.as_ref().map(|p| p.root.clone());
    let agents = project.map(|p| p.agents.clone());

    let cfg_clone = config_dir.clone();
    let agents_clone = agents.clone();
    let (projects, sessions_by_root) = host
        .blocking(move || {
            let (projects, unique_roots) = build_projects_and_roots(&cfg_clone, current_root.as_deref());
            let sessions_by_root = match agents_clone.as_deref() {
                Some(mgr) => mgr.external_sessions_for_roots(&unique_roots),
                None => HashMap::new(),
            };
            Ok((projects, sessions_by_root))
        })
        .await?;

    // 将扫描结果持久化到本地 SQLite，后续重启秒开不再扫盘
    let _ = ide_agent::workbench_db::save_sessions_for_roots(&config_dir, &sessions_by_root).await;
    Ok(assemble_snapshot(&config_dir, projects, sessions_by_root, agents))
}

/// 向工作台添加用户选中的精确目录（无论是否为 Git 仓库，均按所选目录本身作为独立文件夹条目加入，
/// 不自动拆分子仓库或强制生成分组，完全对齐 Codeg 文件夹交互）
#[command(trust = always)]
pub async fn workbench_add_folder(host: &Host, window: &str, path: PathBuf) -> IdeResult<WorkbenchSnapshot> {
    let config_dir = host.config_dir.clone();
    let project = host.project(window).ok().filter(|p| !p.light);
    let current_root = project.as_ref().map(|p| p.root.clone());
    let agents = project.map(|p| p.agents.clone());

    let cfg_clone = config_dir.clone();
    let curr_clone = current_root.clone();
    let target = host
        .blocking(move || {
            if !path.is_dir() {
                return Err(IdeError::not_found(format!("folder does not exist: {}", path.display())));
            }
            let target = canon(&path);
            let mut saved = collect_project_roots(&cfg_clone, curr_clone.as_deref());
            let mut seen: HashSet<String> = saved.iter().map(|p| path_key(p)).collect();
            if seen.insert(path_key(&target)) {
                saved.push(target.clone());
            }
            save_paths(&cfg_clone, &saved)?;
            Ok(target)
        })
        .await?;
    // 用户通过文件夹选择器主动加入工作台的项目，直接持久化信任状态，确保后续自动化与 MCP 工具可用
    let _ = host.trust.decide(&target, true, true);

    build_fast_snapshot(host, config_dir, current_root, agents).await
}

/// 从工作台侧边栏移除一个项目（仅移除工作台列表记录，不删除磁盘文件）
#[command(trust = always)]
pub async fn workbench_remove_project(host: &Host, window: &str, path: PathBuf) -> IdeResult<WorkbenchSnapshot> {
    let config_dir = host.config_dir.clone();
    let project = host.project(window).ok().filter(|p| !p.light);
    let current_root = project.as_ref().map(|p| p.root.clone());
    let agents = project.map(|p| p.agents.clone());

    let cfg_clone = config_dir.clone();
    host.blocking(move || {
        let remove_key = path_key(&path);
        let saved: Vec<PathBuf> =
            load_saved_paths(&cfg_clone).into_iter().filter(|p| path_key(p) != remove_key).collect();
        save_paths(&cfg_clone, &saved)
    })
    .await?;

    build_fast_snapshot(host, config_dir, current_root, agents).await
}

/// 从任意工作台项目或 Git Worktree 导入一条磁盘上的外部 CLI 会话，并在当前工作台窗口直接打开继续对话
#[command(trust = trusted)]
pub async fn workbench_import_session(
    host: &Host,
    window: &str,
    provider: String,
    session_id: String,
    project_root: PathBuf,
) -> IdeResult<AgentTask> {
    host.require_trust(window)?;
    let agents = host.project(window)?.agents.clone();
    let config_dir = host.config_dir.clone();
    host.blocking(move || {
        let root = canon(&project_root);
        let result = agents.import_session_for_root(&provider, &session_id, &root);
        // 单条导入同样把会话所在文件夹纳入工作台：否则从外部会话列表直接点开的聊天
        // 会打开在一个侧栏里根本不存在的项目下。已存在的项目保持原顺序不重复写入。
        let accepted = result.is_ok() || result.as_ref().err().is_some_and(|e| e.message.contains("already a task"));
        if accepted && root.is_dir() {
            // The free-chat directory and a worktree already grouped under a saved project
            // must not be added as separate sidebar projects: that duplicates the whole group.
            if !is_workbench_root(&config_dir, &root) {
                let mut saved = load_saved_paths(&config_dir);
                let key = path_key(&root);
                if !saved.iter().any(|p| path_key(p) == key) {
                    saved.push(root);
                    let _ = save_paths(&config_dir, &saved);
                }
            }
        }
        result
    })
    .await
}

/// 导入历史会话时忽略的目录：应用自身数据、系统 AppData/临时目录与用户主目录本身。
/// 这些目录里的会话来自 debug 版、安装版或 Codeg/Orca 等工具自身的运行目录，
/// 不是用户代码项目；导入它们会把不同环境的聊天目录混进工作台。
fn is_ignored_import_folder(path: &Path, home: Option<&Path>, roots: &[PathBuf]) -> bool {
    if home.is_some_and(|h| path_key(path) == path_key(h)) {
        return true;
    }
    let key = path_key(path);
    if roots.iter().any(|root| {
        let root = path_key(root);
        key == root || key.starts_with(&format!("{root}/"))
    }) {
        return true;
    }
    path.components().any(|component| {
        let name = component.as_os_str().to_string_lossy();
        let name = if cfg!(windows) { name.to_ascii_lowercase() } else { name.into_owned() };
        name == "tangworks-chats" || name.starts_with("com.ruitangtong.tangworks")
    })
}

/// 全盘扫描本机所有支持智能体的历史会话并按文件夹归组（完全对齐 Codeg `scan_importable_sessions`）
#[command(trust = always)]
pub async fn workbench_scan_all_sessions(host: &Host, window: &str) -> IdeResult<GlobalScanResult> {
    let config_dir = host.config_dir.clone();
    let app_dirs = vec![host.config_dir.clone(), host.data_dir.clone(), host.local_data_dir.clone()];
    let project = host.project(window).ok().filter(|p| !p.light);
    let current_root = project.as_ref().map(|p| p.root.clone());
    let agents = project.map(|p| p.agents.clone());

    host.blocking(move || {
        let Some(mgr) = agents.as_deref() else {
            return Ok(GlobalScanResult {
                folders: Vec::new(),
                total_sessions: 0,
                importable_count: 0,
                no_folder_count: 0,
                agent_counts: HashMap::new(),
            });
        };
        let (all_sessions, imported_ids) = mgr.scan_all_external_sessions();
        let existing_keys: HashSet<String> =
            collect_project_roots(&config_dir, current_root.as_deref()).iter().map(|p| path_key(p)).collect();
        let home = dirs::home_dir().map(|p| canon(&p));
        let mut ignored_roots: Vec<PathBuf> =
            [dirs::data_dir(), dirs::data_local_dir()].into_iter().flatten().map(|p| canon(&p)).collect();
        ignored_roots.push(canon(&std::env::temp_dir()));
        ignored_roots.extend(app_dirs.iter().map(|p| canon(p)));

        let mut agent_counts: HashMap<String, u32> = HashMap::new();
        let mut by_folder: HashMap<String, (PathBuf, Vec<GlobalScanSession>)> = HashMap::new();
        let mut no_folder_count = 0u32;
        let mut importable_count = 0u32;
        let mut total_sessions = 0u32;

        for s in all_sessions {
            let Some(raw_cwd) = s.cwd.as_deref().map(str::trim).filter(|c| !c.is_empty()) else {
                no_folder_count += 1;
                continue;
            };
            let folder_path = canon(Path::new(raw_cwd));
            // 应用自身/其他工具的缓存目录不是用户代码项目：导入它们只会把 debug 版、
            // 安装版或 Codeg/Orca 的聊天目录当成新项目，混进工作台。
            if is_ignored_import_folder(&folder_path, home.as_deref(), &ignored_roots) {
                continue;
            }
            *agent_counts.entry(s.provider.clone()).or_insert(0) += 1;
            let fk = path_key(&folder_path);
            let imported = imported_ids.contains(&s.session_id);
            total_sessions += 1;
            if !imported {
                importable_count += 1;
            }
            by_folder.entry(fk).or_insert_with(|| (folder_path.clone(), Vec::new())).1.push(GlobalScanSession {
                provider: s.provider,
                session_id: s.session_id,
                title: s.title,
                cwd: folder_path.to_string_lossy().into_owned(),
                updated_ms: s.updated_ms,
                imported,
            });
        }

        let mut folders: Vec<GlobalScanFolder> = by_folder
            .into_iter()
            .map(|(fk, (path, mut sessions))| {
                sessions.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
                let name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| path.to_string_lossy().into_owned());
                GlobalScanFolder {
                    already_in_workbench: existing_keys.contains(&fk),
                    path: IpcPath(path),
                    name,
                    sessions,
                }
            })
            .collect();
        folders.sort_by(|a, b| {
            let ta = a.sessions.first().map(|s| s.updated_ms).unwrap_or(0.0);
            let tb = b.sessions.first().map(|s| s.updated_ms).unwrap_or(0.0);
            tb.total_cmp(&ta).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });

        Ok(GlobalScanResult { folders, total_sessions, importable_count, no_folder_count, agent_counts })
    })
    .await
}

/// 任意纳管目录的 Git 分支状态（不限于当前窗口主项目，解决多项目工作台切项目丢失分支/工作树选择的问题）
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchGitBranches {
    pub is_git: bool,
    pub current: Option<String>,
    pub branches: Vec<ide_vcs::Branch>,
}

/// 批量导入所选会话（对齐 Codeg `import_selected_sessions`：严格仅导入用户勾选的条目，
/// 若目标目录尚未加入工作台则按需添加，不再顺带扫盘把同目录未选中的外部会话写入侧边栏索引库）
#[command(trust = trusted)]
pub async fn workbench_import_selected_sessions(
    host: &Host,
    window: &str,
    selections: Vec<ImportSessionSelection>,
) -> IdeResult<ImportSelectedResult> {
    host.require_trust(window)?;
    let config_dir = host.config_dir.clone();
    let project = host.project(window)?;
    let current_root = project.root.clone();
    let agents = project.agents.clone();

    host.blocking(move || {
        let mut saved = collect_project_roots(&config_dir, Some(&current_root));
        let mut seen_folders: HashSet<String> = saved.iter().map(|p| path_key(p)).collect();
        let mut created_folders = 0u32;
        let mut imported = 0u32;
        let mut skipped = 0u32;
        let mut failed = 0u32;
        let mut errors: Vec<String> = Vec::new();

        for item in selections {
            let target = canon(&item.folder_path);
            let fk = path_key(&target);
            match agents.import_session_for_root(&item.provider, &item.session_id, &target) {
                Ok(_) => {
                    imported += 1;
                    if target.is_dir()
                        && seen_folders.insert(fk)
                        && !is_standalone_chat_root(&config_dir, &target)
                        && !is_saved_or_worktree(&saved, &target)
                    {
                        saved.push(target);
                        created_folders += 1;
                    }
                }
                Err(e) if e.message.contains("already a task") => {
                    skipped += 1;
                    if target.is_dir()
                        && seen_folders.insert(fk)
                        && !is_standalone_chat_root(&config_dir, &target)
                        && !is_saved_or_worktree(&saved, &target)
                    {
                        saved.push(target);
                        created_folders += 1;
                    }
                }
                Err(e) => {
                    failed += 1;
                    if errors.len() < 10 {
                        errors.push(format!("{}/{}: {}", item.provider, item.session_id, e.message));
                    }
                }
            }
        }
        // 仅当本次确实新增了工作台项目目录时再写回 tangworks-workbench.json
        if created_folders > 0 {
            let _ = save_paths(&config_dir, &saved);
        }
        Ok(ImportSelectedResult { imported, skipped, created_folders, failed, errors })
    })
    .await
}

/// 查询工作台任意目录的 Git 仓库状态与全部分支（本地 + 远程），供跨项目新任务栏与顶部切换器使用
#[command(trust = always)]
pub async fn workbench_git_branches(host: &Host, path: PathBuf) -> IdeResult<WorkbenchGitBranches> {
    host.blocking(move || {
        let Some(repo) = ide_vcs::Repo::discover(&path)? else {
            return Ok(WorkbenchGitBranches { is_git: false, current: None, branches: Vec::new() });
        };
        let current = repo.branch_info().ok().and_then(|info| info.head);
        let branches = repo.branches().unwrap_or_default();
        Ok(WorkbenchGitBranches { is_git: true, current, branches })
    })
    .await
}

/// 查询工作台任意纳管目录的 Git 未提交变更列表（用于工作台右侧会话详情与项目树文件着色，不限于主窗口项目）
#[command(trust = always)]
pub async fn workbench_git_status(host: &Host, path: PathBuf) -> IdeResult<Vec<ide_vcs::FileStatus>> {
    host.blocking(move || {
        // 优先向上发现目录所属 Git 仓库；非 Git 目录返回空列表
        let Some(repo) = ide_vcs::Repo::discover(&path)? else {
            return Ok(Vec::new());
        };
        repo.status()
    })
    .await
}

/// 在工作台任意目录切换已有分支，或基于指定 `base` 分支新建并切换分支
#[command(trust = trusted)]
pub async fn workbench_git_checkout(
    host: &Host,
    window: &str,
    path: PathBuf,
    branch: String,
    create: bool,
    base: Option<String>,
) -> IdeResult<WorkbenchSnapshot> {
    host.require_trust(window)?;
    let target = path.clone();
    host.blocking(move || {
        let repo = ide_vcs::Repo::discover(&target)?
            .ok_or_else(|| ide_core::IdeError::unavailable("selected folder is not a git repository"))?;
        let trimmed = branch.trim();
        if trimmed.is_empty() {
            return Err(ide_core::IdeError::invalid("branch name cannot be empty"));
        }
        if create {
            let start = base.as_deref().map(str::trim).filter(|s| !s.is_empty());
            repo.create_branch(trimmed, start, true)?;
        } else {
            repo.checkout(trimmed, false)?;
        }
        Ok(())
    })
    .await?;
    workbench_snapshot(host, window).await
}

/// 在工作台任意 Git 仓库上基于指定 `base` 分支新建工作树（可选创建新分支），并返回刷新后的工作台快照
#[command(trust = trusted)]
pub async fn workbench_git_create_worktree(
    host: &Host,
    window: &str,
    repo_path: PathBuf,
    target_dir: PathBuf,
    base: String,
    new_branch: Option<String>,
) -> IdeResult<WorkbenchSnapshot> {
    host.require_trust(window)?;
    host.blocking(move || {
        let repo = ide_vcs::Repo::discover(&repo_path)?
            .ok_or_else(|| ide_core::IdeError::unavailable("selected folder is not a git repository"))?;
        let commitish = base.trim();
        let commitish = if commitish.is_empty() { "HEAD" } else { commitish };
        let new_b = new_branch.as_deref().map(str::trim).filter(|s| !s.is_empty());
        repo.add_worktree(&target_dir, commitish, new_b)?;
        Ok(())
    })
    .await?;
    workbench_snapshot(host, window).await
}

/// 软删除 / 恢复已索引的外部 CLI 会话：把 `deleted_ms` 写回 `workbench_sessions`，
/// 让 `⌘K` 全库检索与侧栏对「已删除」状态一致（无损可恢复）。
#[command(trust = always)]
pub async fn workbench_set_session_deleted(
    host: &Host,
    provider: String,
    session_id: String,
    deleted: bool,
) -> IdeResult<()> {
    ide_agent::workbench_db::set_session_deleted(&host.config_dir, &provider, &session_id, deleted)
        .await
        .map_err(IdeError::internal)
}

ide_command::domain!(
    workbench:
    workbench_snapshot,
    workbench_scan_external_sessions,
    workbench_scan_all_sessions,
    workbench_add_folder,
    workbench_remove_project,
    workbench_import_session,
    workbench_import_selected_sessions,
    workbench_set_session_deleted,
    workbench_git_branches,
    workbench_git_status,
    workbench_git_checkout,
    workbench_git_create_worktree,
);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;
    use std::collections::BTreeMap;

    fn test_host(base: &Path) -> Host {
        Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(base) })
    }

    fn escape_claude_cwd(cwd: &Path) -> String {
        cwd.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
    }

    fn plant_claude_session(claude_cfg: &Path, cwd: &Path, session_id: &str, title: &str) {
        let dir = claude_cfg.join("projects").join(escape_claude_cwd(cwd));
        std::fs::create_dir_all(&dir).unwrap();
        let line = serde_json::json!({
            "type": "user",
            "cwd": cwd.to_string_lossy(),
            "message": { "role": "user", "content": title }
        });
        std::fs::write(dir.join(format!("{session_id}.jsonl")), format!("{line}\n")).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn import_selected_sessions_imports_only_checked_items_without_dumping_other_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let base = canon(dir.path());
        let main_proj = base.join("main-proj");
        let extra_proj = base.join("extra-proj");
        let claude_cfg = base.join("claude-cfg");
        std::fs::create_dir_all(&main_proj).unwrap();
        std::fs::create_dir_all(&extra_proj).unwrap();
        std::fs::create_dir_all(&claude_cfg).unwrap();

        let main_proj = canon(&main_proj);
        let extra_proj = canon(&extra_proj);
        // 在 extra_proj 下模拟 3 个可导入外部会话，稍后仅勾选 1 个
        plant_claude_session(&claude_cfg, &extra_proj, "sess-selected-1", "Selected Session One");
        plant_claude_session(&claude_cfg, &extra_proj, "sess-unselected-2", "Unselected Session Two");
        plant_claude_session(&claude_cfg, &extra_proj, "sess-unselected-3", "Unselected Session Three");

        let host = test_host(&base);
        let _ = host.trust.decide(&main_proj, true, false);
        let project = host.open_project("main", &main_proj).unwrap();
        project
            .agents
            .set_builtin_env(
                "claude",
                BTreeMap::from([("CLAUDE_CONFIG_DIR".to_owned(), claude_cfg.to_string_lossy().into_owned())]),
            )
            .unwrap();
        project.agents.reload_providers();

        // 预设旧版遗留在 tangworks-sessions.db 中的未导入会话，验证新版快照也不会把它灌入侧边栏
        let stale_sessions = HashMap::from([(
            extra_proj.clone(),
            vec![ExternalSession {
                provider: "claude".into(),
                session_id: "sess-unselected-2".into(),
                title: "Stale Cached Unselected".into(),
                cwd: Some(extra_proj.to_string_lossy().into_owned()),
                updated_ms: 1.0,
                in_use: false,
            }],
        )]);
        ide_agent::workbench_db::save_sessions_for_roots(&base.join("config"), &stale_sessions).await.unwrap();

        let result = workbench_import_selected_sessions(
            &host,
            "main",
            vec![ImportSessionSelection {
                provider: "claude".into(),
                session_id: "sess-selected-1".into(),
                folder_path: extra_proj.clone(),
            }],
        )
        .await
        .unwrap();

        assert_eq!(result.imported, 1, "errors={:?}", result.errors);
        assert_eq!(result.created_folders, 1);
        assert_eq!(result.failed, 0, "errors={:?}", result.errors);

        let snap = workbench_snapshot(&host, "main").await.unwrap();
        assert_eq!(snap.tasks.len(), 1);
        assert_eq!(snap.tasks[0].title, "Selected Session One");
        assert_eq!(snap.total_external_sessions, 0);
        let extra_entry = snap
            .projects
            .iter()
            .find(|p| path_key(&p.path.0) == path_key(&extra_proj))
            .expect("selected folder added to workbench");
        assert!(extra_entry.worktrees.iter().all(|w| w.external_sessions.is_empty()));

        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn single_import_adds_the_sessions_folder_to_the_workbench() {
        let dir = tempfile::tempdir().unwrap();
        let base = canon(dir.path());
        let main_proj = base.join("main-proj");
        let extra_proj = base.join("extra-proj");
        let claude_cfg = base.join("claude-cfg");
        std::fs::create_dir_all(&main_proj).unwrap();
        std::fs::create_dir_all(&extra_proj).unwrap();
        std::fs::create_dir_all(&claude_cfg).unwrap();

        let main_proj = canon(&main_proj);
        let extra_proj = canon(&extra_proj);
        plant_claude_session(&claude_cfg, &extra_proj, "sess-single", "Single Imported Session");

        let host = test_host(&base);
        let _ = host.trust.decide(&main_proj, true, false);
        let project = host.open_project("main", &main_proj).unwrap();
        project
            .agents
            .set_builtin_env(
                "claude",
                BTreeMap::from([("CLAUDE_CONFIG_DIR".to_owned(), claude_cfg.to_string_lossy().into_owned())]),
            )
            .unwrap();
        project.agents.reload_providers();

        let task = workbench_import_session(&host, "main", "claude".into(), "sess-single".into(), extra_proj.clone())
            .await
            .unwrap();
        assert_eq!(task.title, "Single Imported Session");

        // The chat's folder is now a workbench project, so the sidebar shows where it came from.
        let snap = workbench_snapshot(&host, "main").await.unwrap();
        assert!(
            snap.projects.iter().any(|p| path_key(&p.path.0) == path_key(&extra_proj)),
            "the imported session's folder joins the workbench"
        );

        host.close_project("main");
    }

    #[test]
    fn import_scan_ignores_app_data_and_home_folders() {
        let home = Path::new("C:/Users/me");
        let roots = vec![PathBuf::from("C:/Users/me/AppData/Roaming"), PathBuf::from("D:/TangWorks/data")];
        for path in [
            "C:/Users/me",
            "C:/Users/me/AppData/Roaming/orca/acp-listing-sessions",
            "D:/TangWorks/data/config/com.ruitangtong.tangworks/tangworks-chats",
            "D:/TangWorks/data/data/com.ruitangtong.tangworks.dev.w90/tangworks-chats",
            "D:/some/tangworks-chats",
        ] {
            assert!(is_ignored_import_folder(Path::new(path), Some(home), &roots), "{path} should be ignored");
        }
        for path in ["D:/work/project/TangWorks", "C:/Users/me/orca/workspaces/proj"] {
            assert!(!is_ignored_import_folder(Path::new(path), Some(home), &roots), "{path} should be kept");
        }
    }
}
