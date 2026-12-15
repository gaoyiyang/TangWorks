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
/// 联合空间（虚拟聚合项目）默认根目录名，位于 `<config_dir>/tangworks-workspaces`
const LINKED_WORKSPACES_DIR: &str = "tangworks-workspaces";

/// 联合空间中软链的单个成员项目/工作树
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchLinkedMember {
    /// 聚合目录下的软链子目录名（别名，自动消解同名冲突）
    pub alias: String,
    /// 源项目或工作树的绝对路径
    pub source_path: IpcPath,
}

/// 联合空间（将多个项目或工作树软链到同一个自建目录下，供 Agent 跨仓感知文件，侧栏不展示工作树子层）
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchLinkedWorkspace {
    pub id: String,
    pub name: String,
    pub path: IpcPath,
    #[serde(default)]
    pub members: Vec<WorkbenchLinkedMember>,
    /// 用户自定义的默认提示词（自动注入联合空间根目录的 AGENTS.md 与 CLAUDE.md）
    #[serde(default)]
    pub custom_prompt: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct RegistryFile {
    #[serde(default)]
    projects: Vec<PathBuf>,
    #[serde(default)]
    linked_workspaces: Vec<WorkbenchLinkedWorkspace>,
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
    /// 是否为「联合空间」（自建聚合目录 + 软链多个项目/工作树；侧栏不展开工作树子层）
    pub is_linked_workspace: bool,
    /// 联合空间唯一 ID（普通项目为 None）
    pub linked_workspace_id: Option<String>,
    /// 联合空间已软链的成员列表（普通项目为空）
    pub linked_members: Vec<WorkbenchLinkedMember>,
    /// 联合空间注入到 AGENTS.md / CLAUDE.md 的自定义默认提示词（普通项目为 None）
    pub linked_prompt: Option<String>,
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

fn load_registry(config_dir: &Path) -> RegistryFile {
    let path = registry_path(config_dir);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return RegistryFile::default();
    };
    serde_json::from_str::<RegistryFile>(&raw).unwrap_or_default()
}

fn save_registry(config_dir: &Path, registry: &RegistryFile) -> IdeResult<()> {
    let _ = std::fs::create_dir_all(config_dir);
    let data = serde_json::to_string_pretty(registry)
        .map_err(|e| IdeError::internal(format!("serialize workbench registry: {e}")))?;
    std::fs::write(registry_path(config_dir), data)
        .map_err(|e| IdeError::internal(format!("write workbench registry: {e}")))
}

fn load_saved_paths(config_dir: &Path) -> Vec<PathBuf> {
    load_registry(config_dir).projects
}

fn save_paths(config_dir: &Path, paths: &[PathBuf]) -> IdeResult<()> {
    // 保留已配置的联合空间列表，不因增删普通项目而覆盖
    let mut registry = load_registry(config_dir);
    registry.projects = paths.to_vec();
    save_registry(config_dir, &registry)
}

/// 规范化路径（消除 Windows `\\?\` 前缀并统一用于去重比对）
fn canon(path: &Path) -> PathBuf {
    dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn path_key(path: &Path) -> String {
    let s = canon(path).to_string_lossy().replace('\\', "/");
    let trimmed = s.trim_end_matches('/');
    // Windows 与 macOS 默认文件系统均大小写不敏感，统一小写与前端 normWorkbenchPath 对齐
    if cfg!(any(windows, target_os = "macos")) { trimmed.to_lowercase() } else { trimmed.to_owned() }
}

/// 判断目录是否已纳入工作台项目列表（或属于其中某个项目的 Git Worktree），
/// 供 `agent_create` 放行跨项目、跨 Worktree 启动多 Agent 任务。
pub(crate) fn is_workbench_root(config_dir: &Path, candidate: &Path) -> bool {
    // 放行无项目「自由聊天」目录，允许不挂靠任何项目直接发起多 Agent 对话
    if is_standalone_chat_root(config_dir, candidate) {
        return true;
    }
    let registry = load_registry(config_dir);
    let target_key = path_key(candidate);
    if registry.linked_workspaces.iter().any(|ws| ws.path.0.is_dir() && path_key(&ws.path.0) == target_key) {
        return true;
    }
    is_saved_or_worktree(&registry.projects, candidate)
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
    let registry = load_registry(config_dir);
    for ws in registry.linked_workspaces {
        if ws.path.0.is_dir() {
            let c = canon(&ws.path.0);
            if seen.insert(path_key(&c)) {
                out.push(c);
            }
        }
    }
    for proj in registry.projects {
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

    WorkbenchProject {
        path: IpcPath(path.to_path_buf()),
        name,
        group,
        is_git,
        branch: main_branch,
        worktrees,
        is_linked_workspace: false,
        linked_workspace_id: None,
        linked_members: Vec::new(),
        linked_prompt: None,
    }
}

fn build_projects_and_roots(config_dir: &Path, current_root: Option<&Path>) -> (Vec<WorkbenchProject>, Vec<PathBuf>) {
    let registry = load_registry(config_dir);
    let linked_keys: HashSet<String> = registry.linked_workspaces.iter().map(|ws| path_key(&ws.path.0)).collect();
    let roots: Vec<PathBuf> = collect_project_roots(config_dir, current_root)
        .into_iter()
        // 联合空间单独以 is_linked_workspace = true 构造，避免重复出现在普通项目中
        .filter(|r| !linked_keys.contains(&path_key(r)))
        .collect();
    // 并发发现各项目的 Git Worktree 元数据，不串行阻塞
    let mut projects: Vec<WorkbenchProject> = std::thread::scope(|s| {
        let handles: Vec<_> = roots.iter().map(|r| s.spawn(move || discover_project_worktrees(r))).collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    // 追加已配置的联合空间（不扫描 Git Worktrees，仅挂接单一根路径供会话匹配与 Agent 感知）
    for ws in registry.linked_workspaces {
        if !ws.path.0.is_dir() {
            let _ = std::fs::create_dir_all(&ws.path.0);
        }
        let ws_path = canon(&ws.path.0);
        let single_wt = WorkbenchWorktree {
            path: IpcPath(ws_path.clone()),
            name: ws.name.clone(),
            branch: None,
            head: None,
            main: true,
            external_sessions: Vec::new(),
        };
        projects.push(WorkbenchProject {
            path: IpcPath(ws_path),
            name: ws.name,
            group: "Linked Workspaces".to_owned(),
            is_git: false,
            branch: None,
            worktrees: vec![single_wt],
            is_linked_workspace: true,
            linked_workspace_id: Some(ws.id),
            linked_members: ws.members,
            linked_prompt: ws.custom_prompt,
        });
    }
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
            // 若该目录包含 `.tangworks/workspace.json`，自动识别并作为「联合空间」重新导入
            if let Some(manifest) = read_linked_workspace_manifest(&target) {
                let mut registry = load_registry(&cfg_clone);
                let target_key = path_key(&target);
                registry.projects.retain(|p| path_key(p) != target_key);
                // 过滤出当前磁盘上仍存在的源成员并补齐可能缺失的软链与引导文档
                let valid_member_paths: Vec<PathBuf> =
                    manifest.members.iter().map(|m| m.source_path.0.clone()).filter(|p| p.is_dir()).collect();
                let members = if valid_member_paths.is_empty() {
                    manifest.members.clone()
                } else {
                    build_linked_members(&valid_member_paths)?
                };
                if !valid_member_paths.is_empty() {
                    let _ = sync_workspace_links(&target, &members);
                }
                let imported_ws = WorkbenchLinkedWorkspace {
                    id: if manifest.id.trim().is_empty() {
                        format!(
                            "ws-{}-{}",
                            std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|d| d.as_millis())
                                .unwrap_or(0),
                            sanitize_dir_name(&manifest.name)
                        )
                    } else {
                        manifest.id
                    },
                    name: if manifest.name.trim().is_empty() {
                        target
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_else(|| "Workspace".to_owned())
                    } else {
                        manifest.name
                    },
                    path: IpcPath(target.clone()),
                    members,
                    custom_prompt: manifest.custom_prompt,
                };
                let _ = sync_workspace_guide_files(
                    &target,
                    &imported_ws.name,
                    &imported_ws.members,
                    imported_ws.custom_prompt.as_deref(),
                );
                let _ = write_linked_workspace_manifest(&target, &imported_ws);
                if let Some(existing) = registry
                    .linked_workspaces
                    .iter_mut()
                    .find(|w| path_key(&w.path.0) == target_key || w.id == imported_ws.id)
                {
                    *existing = imported_ws;
                } else {
                    registry.linked_workspaces.push(imported_ws);
                }
                save_registry(&cfg_clone, &registry)?;
                return Ok(target);
            }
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
        let mut registry = load_registry(&cfg_clone);
        registry.projects.retain(|p| path_key(p) != remove_key);
        // 仅从工作台列表移除联合空间记录，保留磁盘目录与 `.tangworks/workspace.json` 便于后续通过「添加文件夹」重新导入
        registry.linked_workspaces.retain(|ws| path_key(&ws.path.0) != remove_key);
        save_registry(&cfg_clone, &registry)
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

    let (res, saved) = host
        .blocking(move || {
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
            Ok((ImportSelectedResult { imported, skipped, created_folders, failed, errors }, saved))
        })
        .await?;
    // 同步持久化信任新导入的项目目录，避免 macOS/Windows 导入后立即使用时触发 Restricted Mode
    if res.created_folders > 0 {
        for dir in &saved {
            let _ = host.trust.decide(dir, true, true);
        }
    }
    Ok(res)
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

/// 在工作台指定目录初始化一个新的 Git 仓库（`git init`），并返回刷新后的工作台快照
#[command(trust = trusted)]
pub async fn workbench_git_init(host: &Host, window: &str, path: PathBuf) -> IdeResult<WorkbenchSnapshot> {
    host.require_trust(window)?;
    host.blocking(move || {
        if !path.is_dir() {
            return Err(IdeError::not_found(format!("folder does not exist: {}", path.display())));
        }
        let mut cmd = std::process::Command::new("git");
        ide_core::process::prepare(&mut cmd);
        let output = cmd
            .arg("init")
            .current_dir(&path)
            .output()
            .map_err(|e| IdeError::internal(format!("run git init: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            return Err(IdeError::internal(format!("git init failed: {} {}", stderr.trim(), stdout.trim())));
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

/// 生成跨平台安全的目录名（过滤 Windows/macOS/Linux 非法路径字符）
fn sanitize_dir_name(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c == ' ' || c == '-');
    if trimmed.is_empty() { "workspace".to_owned() } else { trimmed.to_owned() }
}

/// 判断路径是否为符号链接或 Windows NTFS 目录联接（Junction / Reparse Point），
/// 用于安全卸载软链，确保绝不误删源项目中的真实文件。
fn is_link_or_junction(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_REPARSE_POINT (0x0400) 覆盖 NTFS Junction 与目录符号链接
        (meta.file_attributes() & 0x0400) != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 安全移除单个目录软链/联接（绝不递归删除源项目目录）
fn remove_dir_link(link: &Path) -> IdeResult<()> {
    if !is_link_or_junction(link) {
        return Ok(());
    }
    #[cfg(windows)]
    let res = std::fs::remove_dir(link).or_else(|_| std::fs::remove_file(link));
    #[cfg(not(windows))]
    let res = std::fs::remove_file(link);
    res.map_err(|e| IdeError::internal(format!("unlink {}: {e}", link.display())))
}

/// 创建跨平台目录软链：Unix 使用 symlink；Windows 优先 symlink_dir，无管理员/开发者模式权限时自动回退 NTFS Junction (`mklink /J`)
fn create_dir_link(target: &Path, link: &Path) -> IdeResult<()> {
    if is_link_or_junction(link) {
        remove_dir_link(link)?;
    } else if link.exists() {
        return Err(IdeError::invalid(format!("target path already exists and is not a link: {}", link.display())));
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
            .map_err(|e| IdeError::internal(format!("symlink {} -> {}: {e}", link.display(), target.display())))
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(target, link).is_ok() {
            return Ok(());
        }
        // 非管理员且未开启开发者模式时，回退使用 NTFS 目录联接（mklink /J），无需提权且所有 CLI/Agent 透明可读。
        // 注意：Windows `mklink` 会将正斜杠 `/` 误解析为命令行开关，必须统一转为反斜杠 `\` 并用 raw_arg 精确加引号兼容带空格路径。
        use std::os::windows::process::CommandExt;
        let link_win = link.to_string_lossy().replace('/', "\\");
        let target_win = target.to_string_lossy().replace('/', "\\");
        let mut cmd = std::process::Command::new("cmd");
        ide_core::process::prepare(&mut cmd);
        let output = cmd
            .args(["/D", "/S", "/C"])
            .raw_arg(format!("\"mklink /J \"{link_win}\" \"{target_win}\"\""))
            .output()
            .map_err(|e| IdeError::internal(format!("run mklink /J: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            return Err(IdeError::internal(format!(
                "create junction {} -> {} failed: {} {}",
                link_win,
                target_win,
                stderr.trim(),
                stdout.trim()
            )));
        }
        Ok(())
    }
}

/// 为一组源项目/工作树路径分配唯一且稳定的软链子目录别名（同名自动追加 `-2`, `-3`）
fn build_linked_members(member_paths: &[PathBuf]) -> IdeResult<Vec<WorkbenchLinkedMember>> {
    let mut members = Vec::new();
    let mut seen_sources = HashSet::new();
    let mut used_aliases = HashSet::new();

    for raw in member_paths {
        if !raw.is_dir() {
            return Err(IdeError::not_found(format!("folder does not exist: {}", raw.display())));
        }
        let target = canon(raw);
        let src_key = path_key(&target);
        if !seen_sources.insert(src_key) {
            continue;
        }
        let base_name =
            target.file_name().map(|n| sanitize_dir_name(&n.to_string_lossy())).unwrap_or_else(|| "project".to_owned());
        let mut alias = base_name.clone();
        let mut idx = 2usize;
        while !used_aliases.insert(alias.to_lowercase()) {
            alias = format!("{base_name}-{idx}");
            idx += 1;
        }
        members.push(WorkbenchLinkedMember { alias, source_path: IpcPath(target) });
    }
    Ok(members)
}

/// 将联合空间磁盘目录中的软链同步到目标 `members`（仅操作软链/联接，绝不删除非软链的用户文件）
fn sync_workspace_links(ws_dir: &Path, members: &[WorkbenchLinkedMember]) -> IdeResult<()> {
    std::fs::create_dir_all(ws_dir)
        .map_err(|e| IdeError::internal(format!("create workspace dir {}: {e}", ws_dir.display())))?;

    let desired_aliases: HashSet<String> = members.iter().map(|m| m.alias.to_lowercase()).collect();
    if let Ok(entries) = std::fs::read_dir(ws_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if is_link_or_junction(&p) {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if !desired_aliases.contains(&name) {
                    remove_dir_link(&p)?;
                }
            }
        }
    }

    for member in members {
        let link_path = ws_dir.join(&member.alias);
        // 若已有指向其他目标的软链，先移除再重建
        if is_link_or_junction(&link_path) {
            remove_dir_link(&link_path)?;
        }
        create_dir_link(&member.source_path.0, &link_path)?;
    }
    Ok(())
}

const LINKED_GUIDE_MARKER: &str = "<!-- tangworks:linked-workspace-guide -->";
const LINKED_META_DIR: &str = ".tangworks";
/// 联合空间专属清单文件名：与 `ide-workspace` 使用的 `.tangworks/workspace.json` 彻底隔离，
/// 避免编辑器直接打开联合空间目录时触发工作区反序列化冲突。
const LINKED_MANIFEST_FILE: &str = "linked-workspace.json";
const LEGACY_LINKED_MANIFEST_FILE: &str = "workspace.json";

/// 持久化于联合空间目录 `<ws_dir>/.tangworks/workspace.json` 的便携式清单，
/// 支持通过「添加文件夹 / 项目…」将任意联合空间目录完整重新导入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LinkedWorkspaceManifest {
    #[serde(default = "default_manifest_version")]
    version: u32,
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    members: Vec<WorkbenchLinkedMember>,
    #[serde(default)]
    custom_prompt: Option<String>,
}

fn default_manifest_version() -> u32 {
    1
}

fn write_linked_workspace_manifest(ws_dir: &Path, ws: &WorkbenchLinkedWorkspace) -> IdeResult<()> {
    let meta_dir = ws_dir.join(LINKED_META_DIR);
    std::fs::create_dir_all(&meta_dir)
        .map_err(|e| IdeError::internal(format!("create {}: {e}", meta_dir.display())))?;
    let manifest = LinkedWorkspaceManifest {
        version: 1,
        id: ws.id.clone(),
        name: ws.name.clone(),
        members: ws.members.clone(),
        custom_prompt: ws.custom_prompt.clone(),
    };
    let json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| IdeError::internal(format!("serialize linked workspace manifest: {e}")))?;
    let path = meta_dir.join(LINKED_MANIFEST_FILE);
    std::fs::write(&path, json).map_err(|e| IdeError::internal(format!("write {}: {e}", path.display())))?;
    // 若存在早期版本写入的旧版 `.tangworks/workspace.json`（含 `members` 且不含 `projects`），自动清理避免冲突
    let legacy_path = meta_dir.join(LEGACY_LINKED_MANIFEST_FILE);
    if let Ok(legacy_raw) = std::fs::read_to_string(&legacy_path)
        && let Ok(val) = serde_json::from_str::<serde_json::Value>(&legacy_raw)
        && val.get("members").is_some_and(|v| v.is_array())
        && val.get("projects").is_none()
    {
        let _ = std::fs::remove_file(&legacy_path);
    }
    Ok(())
}

fn read_linked_workspace_manifest(ws_dir: &Path) -> Option<LinkedWorkspaceManifest> {
    let meta_dir = ws_dir.join(LINKED_META_DIR);
    let path = meta_dir.join(LINKED_MANIFEST_FILE);
    if let Ok(raw) = std::fs::read_to_string(&path)
        && let Ok(manifest) = serde_json::from_str::<LinkedWorkspaceManifest>(&raw)
    {
        return Some(manifest);
    }
    // 向后兼容读取早期版本的 `.tangworks/workspace.json`（仅当含 `members` 且无 `projects` 时识别为联合空间清单）
    let legacy_path = meta_dir.join(LEGACY_LINKED_MANIFEST_FILE);
    let raw = std::fs::read_to_string(&legacy_path).ok()?;
    let val = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    if val.get("members").is_some_and(|v| v.is_array()) && val.get("projects").is_none() {
        return serde_json::from_value::<LinkedWorkspaceManifest>(val).ok();
    }
    None
}

/// 为联合空间根目录自动生成并同步 `AGENTS.md` 与 `CLAUDE.md`，向 AI 说明当前联合空间结构、各软链项目路径与自定义默认提示词。
fn sync_workspace_guide_files(
    ws_dir: &Path,
    name: &str,
    members: &[WorkbenchLinkedMember],
    custom_prompt: Option<&str>,
) -> IdeResult<()> {
    let mut md = String::new();
    md.push_str(LINKED_GUIDE_MARKER);
    md.push_str("\n# ");
    md.push_str(name);
    md.push_str(" — 联合空间 (Linked Workspace)\n\n");
    md.push_str(
        "本目录是由 **锐唐阁 (TangWorks)** 自动创建的联合空间，将多个关联项目或 Git Worktree 通过符号链接/目录联接挂载在同一根目录下，方便 AI 在同一会话中跨仓库检索、阅读与协同修改。\n\n",
    );
    md.push_str("## 已关联项目与工作树\n\n");
    if members.is_empty() {
        md.push_str("_当前尚未关联任何子目录。_\n\n");
    } else {
        md.push_str("| 子目录（当前空间内） | 源路径 |\n| --- | --- |\n");
        for m in members {
            let src = m.source_path.0.to_string_lossy().replace('\\', "/");
            md.push_str(&format!("| `{}` | `{}` |\n", m.alias, src));
        }
        md.push('\n');
    }
    md.push_str("## 协作注意事项\n\n");
    md.push_str(
        "- 上述子目录均为指向真实仓库/工作树的软链（或 Windows NTFS 目录联接），直接读写即可生效到对应源仓库。\n",
    );
    md.push_str("- 每个子目录可能拥有独立的 Git 仓库、构建命令与自身的 `AGENTS.md` / `CLAUDE.md`，在修改对应子目录时请同时遵守其内部规范。\n");
    md.push_str("- 执行 `git` 命令时请进入对应的子目录操作，不要在联合空间根目录执行 `git init`。\n");

    if let Some(prompt) = custom_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        md.push_str("\n## 自定义默认提示词\n\n");
        md.push_str(prompt);
        md.push('\n');
    }

    for filename in ["AGENTS.md", "CLAUDE.md"] {
        let path = ws_dir.join(filename);
        std::fs::write(&path, &md).map_err(|e| IdeError::internal(format!("write {}: {e}", path.display())))?;
    }
    Ok(())
}

/// 安全清理联合空间目录：仅解除其中的软链/联接，以及由本工具生成的 AGENTS.md / CLAUDE.md，
/// 然后仅当目录为空时移除目录本身，绝不伤及源项目或用户手动放入的真实文件。
fn cleanup_linked_workspace_dir(ws: &WorkbenchLinkedWorkspace) {
    let ws_dir = &ws.path.0;
    if let Ok(entries) = std::fs::read_dir(ws_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if is_link_or_junction(&p) {
                let _ = remove_dir_link(&p);
            }
        }
    }
    for filename in ["AGENTS.md", "CLAUDE.md"] {
        let p = ws_dir.join(filename);
        if let Ok(content) = std::fs::read_to_string(&p)
            && content.starts_with(LINKED_GUIDE_MARKER)
        {
            let _ = std::fs::remove_file(&p);
        }
    }
    let manifest_path = ws_dir.join(LINKED_META_DIR).join(LINKED_MANIFEST_FILE);
    if manifest_path.is_file() {
        let _ = std::fs::remove_file(&manifest_path);
        let _ = std::fs::remove_dir(ws_dir.join(LINKED_META_DIR));
    }
    // 仅在目录为空时移除空目录，若用户在其中手动放了真实文件则保留不误删
    let _ = std::fs::remove_dir(ws_dir);
}

/// 创建一个新的「联合空间」：自建聚合目录并将指定的项目或工作树软链到该目录下，自动生成 AGENTS.md / CLAUDE.md 供 Agent 跨仓感知文件
#[command(trust = always)]
pub async fn workbench_create_linked_workspace(
    host: &Host,
    window: &str,
    name: String,
    base_dir: Option<PathBuf>,
    member_paths: Vec<PathBuf>,
    custom_prompt: Option<String>,
) -> IdeResult<WorkbenchSnapshot> {
    let trimmed_name = name.trim().to_owned();
    if trimmed_name.is_empty() {
        return Err(IdeError::invalid("workspace name cannot be empty"));
    }
    let clean_prompt = custom_prompt.and_then(|p| {
        let t = p.trim();
        if t.is_empty() { None } else { Some(t.to_owned()) }
    });
    let config_dir = host.config_dir.clone();
    let project = host.project(window).ok().filter(|p| !p.light);
    let current_root = project.as_ref().map(|p| p.root.clone());
    let agents = project.map(|p| p.agents.clone());

    let cfg_clone = config_dir.clone();
    let created_path = host
        .blocking(move || {
            let members = build_linked_members(&member_paths)?;
            let parent =
                base_dir.filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| cfg_clone.join(LINKED_WORKSPACES_DIR));
            std::fs::create_dir_all(&parent)
                .map_err(|e| IdeError::internal(format!("create workspaces base dir {}: {e}", parent.display())))?;

            let slug = sanitize_dir_name(&trimmed_name);
            let mut ws_dir = parent.join(&slug);
            let mut suffix = 2usize;
            while ws_dir.exists() {
                ws_dir = parent.join(format!("{slug}-{suffix}"));
                suffix += 1;
            }
            sync_workspace_links(&ws_dir, &members)?;
            sync_workspace_guide_files(&ws_dir, &trimmed_name, &members, clean_prompt.as_deref())?;
            let ws_canon = canon(&ws_dir);
            let id = format!(
                "ws-{}-{}",
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0),
                slug
            );
            let mut registry = load_registry(&cfg_clone);
            let created_ws = WorkbenchLinkedWorkspace {
                id,
                name: trimmed_name,
                path: IpcPath(ws_canon.clone()),
                members,
                custom_prompt: clean_prompt,
            };
            write_linked_workspace_manifest(&ws_canon, &created_ws)?;
            registry.linked_workspaces.push(created_ws);
            save_registry(&cfg_clone, &registry)?;
            Ok(ws_canon)
        })
        .await?;

    // 持久化信任新创建的联合空间目录，确保 Agent 立即拥有文件读写权限
    let _ = host.trust.decide(&created_path, true, true);
    build_fast_snapshot(host, config_dir, current_root, agents).await
}

/// 更新已有的「联合空间」名称、软链成员与默认提示词（同步更新 AGENTS.md / CLAUDE.md，绝不触碰源项目文件）
#[command(trust = always)]
pub async fn workbench_update_linked_workspace(
    host: &Host,
    window: &str,
    id: String,
    name: Option<String>,
    member_paths: Vec<PathBuf>,
    custom_prompt: Option<String>,
) -> IdeResult<WorkbenchSnapshot> {
    let config_dir = host.config_dir.clone();
    let project = host.project(window).ok().filter(|p| !p.light);
    let current_root = project.as_ref().map(|p| p.root.clone());
    let agents = project.map(|p| p.agents.clone());

    let cfg_clone = config_dir.clone();
    host.blocking(move || {
        let mut registry = load_registry(&cfg_clone);
        let ws = registry
            .linked_workspaces
            .iter_mut()
            .find(|w| w.id == id)
            .ok_or_else(|| IdeError::not_found(format!("linked workspace {id} not found")))?;
        if let Some(new_name) = name {
            let trimmed = new_name.trim();
            if !trimmed.is_empty() {
                ws.name = trimmed.to_owned();
            }
        }
        if let Some(prompt_raw) = custom_prompt {
            let trimmed = prompt_raw.trim();
            ws.custom_prompt = if trimmed.is_empty() { None } else { Some(trimmed.to_owned()) };
        }
        let members = build_linked_members(&member_paths)?;
        sync_workspace_links(&ws.path.0, &members)?;
        sync_workspace_guide_files(&ws.path.0, &ws.name, &members, ws.custom_prompt.as_deref())?;
        ws.members = members;
        write_linked_workspace_manifest(&ws.path.0, ws)?;
        save_registry(&cfg_clone, &registry)
    })
    .await?;

    build_fast_snapshot(host, config_dir, current_root, agents).await
}

/// 为已创建的联合空间重新注入/刷新 `AGENTS.md`、`CLAUDE.md` 与 `.tangworks/workspace.json`（兼容旧版本创建的联合空间）
#[command(trust = always)]
pub async fn workbench_reinject_linked_workspace(
    host: &Host,
    window: &str,
    id: String,
) -> IdeResult<WorkbenchSnapshot> {
    let config_dir = host.config_dir.clone();
    let project = host.project(window).ok().filter(|p| !p.light);
    let current_root = project.as_ref().map(|p| p.root.clone());
    let agents = project.map(|p| p.agents.clone());

    let cfg_clone = config_dir.clone();
    host.blocking(move || {
        let registry = load_registry(&cfg_clone);
        let ws = registry
            .linked_workspaces
            .iter()
            .find(|w| w.id == id)
            .ok_or_else(|| IdeError::not_found(format!("linked workspace {id} not found")))?;
        std::fs::create_dir_all(&ws.path.0)
            .map_err(|e| IdeError::internal(format!("create workspace dir {}: {e}", ws.path.0.display())))?;
        sync_workspace_guide_files(&ws.path.0, &ws.name, &ws.members, ws.custom_prompt.as_deref())?;
        write_linked_workspace_manifest(&ws.path.0, ws)
    })
    .await?;

    build_fast_snapshot(host, config_dir, current_root, agents).await
}

/// 删除一个「联合空间」（安全解除所有成员软链，绝不删除源项目任何文件）
#[command(trust = always)]
pub async fn workbench_delete_linked_workspace(host: &Host, window: &str, id: String) -> IdeResult<WorkbenchSnapshot> {
    let config_dir = host.config_dir.clone();
    let project = host.project(window).ok().filter(|p| !p.light);
    let current_root = project.as_ref().map(|p| p.root.clone());
    let agents = project.map(|p| p.agents.clone());

    let cfg_clone = config_dir.clone();
    host.blocking(move || {
        let mut registry = load_registry(&cfg_clone);
        if let Some(pos) = registry.linked_workspaces.iter().position(|w| w.id == id) {
            let removed = registry.linked_workspaces.remove(pos);
            cleanup_linked_workspace_dir(&removed);
            save_registry(&cfg_clone, &registry)?;
        }
        Ok(())
    })
    .await?;

    build_fast_snapshot(host, config_dir, current_root, agents).await
}

ide_command::domain!(
    workbench:
    workbench_snapshot,
    workbench_scan_external_sessions,
    workbench_scan_all_sessions,
    workbench_add_folder,
    workbench_remove_project,
    workbench_create_linked_workspace,
    workbench_update_linked_workspace,
    workbench_reinject_linked_workspace,
    workbench_delete_linked_workspace,
    workbench_import_session,
    workbench_import_selected_sessions,
    workbench_set_session_deleted,
    workbench_git_branches,
    workbench_git_status,
    workbench_git_checkout,
    workbench_git_init,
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

    #[tokio::test]
    async fn linked_workspace_creates_symlinks_and_deletes_safely_without_touching_sources() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let src_a = base.join("proj-a");
        let src_b = base.join("nested").join("proj-a"); // 同名目录测试别名消解
        std::fs::create_dir_all(&src_a).unwrap();
        std::fs::create_dir_all(&src_b).unwrap();
        std::fs::write(src_a.join("hello.txt"), "from-a").unwrap();
        std::fs::write(src_b.join("world.txt"), "from-b").unwrap();

        let host = test_host(base);
        let snap = workbench_create_linked_workspace(
            &host,
            "main",
            "全栈联调".into(),
            None,
            vec![src_a.clone(), src_b.clone()],
            Some("请先检查接口协议再修改代码".into()),
        )
        .await
        .unwrap();

        let ws = snap.projects.iter().find(|p| p.is_linked_workspace).expect("linked workspace in snapshot");
        assert_eq!(ws.name, "全栈联调");
        assert_eq!(ws.linked_members.len(), 2);
        assert_eq!(ws.linked_members[0].alias, "proj-a");
        assert_eq!(ws.linked_members[1].alias, "proj-a-2");
        assert_eq!(ws.linked_prompt.as_deref(), Some("请先检查接口协议再修改代码"));

        // 自动生成的 AGENTS.md 与 CLAUDE.md 均包含空间名称、所有软链成员与自定义提示词
        for guide in ["AGENTS.md", "CLAUDE.md"] {
            let content = std::fs::read_to_string(ws.path.0.join(guide)).unwrap();
            assert!(content.contains("全栈联调"), "{guide} missing workspace name");
            assert!(content.contains("proj-a-2"), "{guide} missing member alias");
            assert!(content.contains("请先检查接口协议再修改代码"), "{guide} missing custom prompt");
        }

        // 通过软链可以读取到两个源项目的文件
        assert_eq!(std::fs::read_to_string(ws.path.0.join("proj-a").join("hello.txt")).unwrap(), "from-a");
        assert_eq!(std::fs::read_to_string(ws.path.0.join("proj-a-2").join("world.txt")).unwrap(), "from-b");

        let ws_id = ws.linked_workspace_id.clone().unwrap();
        let ws_dir = ws.path.0.clone();

        // 更新成员与提示词：移除 src_b，确认 src_b 原文件毫发无损，且 AGENTS.md / CLAUDE.md 已同步更新
        let snap2 = workbench_update_linked_workspace(
            &host,
            "main",
            ws_id.clone(),
            Some("后端联调".into()),
            vec![src_a.clone()],
            Some("更新后的联调规则".into()),
        )
        .await
        .unwrap();
        let ws2 = snap2.projects.iter().find(|p| p.linked_workspace_id.as_deref() == Some(&ws_id)).unwrap();
        assert_eq!(ws2.name, "后端联调");
        assert_eq!(ws2.linked_members.len(), 1);
        assert_eq!(ws2.linked_prompt.as_deref(), Some("更新后的联调规则"));
        assert!(!ws_dir.join("proj-a-2").exists());
        assert_eq!(std::fs::read_to_string(src_b.join("world.txt")).unwrap(), "from-b");
        let updated_agents = std::fs::read_to_string(ws_dir.join("AGENTS.md")).unwrap();
        assert!(updated_agents.contains("后端联调"));
        assert!(updated_agents.contains("更新后的联调规则"));
        assert!(!updated_agents.contains("proj-a-2"));

        // 验证 .tangworks/linked-workspace.json 已持久化，且删除引导文件后可通过 reinject 重新注入
        assert!(ws_dir.join(".tangworks").join("linked-workspace.json").is_file());
        std::fs::remove_file(ws_dir.join("AGENTS.md")).unwrap();
        std::fs::remove_file(ws_dir.join("CLAUDE.md")).unwrap();
        workbench_reinject_linked_workspace(&host, "main", ws_id.clone()).await.unwrap();
        assert!(ws_dir.join("AGENTS.md").is_file());
        assert!(ws_dir.join("CLAUDE.md").is_file());

        // 从工作台列表移除后再通过「添加文件夹」重新导入，自动识别为联合空间并恢复成员与提示词
        let snap_removed = workbench_remove_project(&host, "main", ws_dir.clone()).await.unwrap();
        assert!(snap_removed.projects.iter().all(|p| !p.is_linked_workspace));
        assert!(ws_dir.join(".tangworks").join("linked-workspace.json").is_file());
        let snap_reimported = workbench_add_folder(&host, "main", ws_dir.clone()).await.unwrap();
        let ws_reimported =
            snap_reimported.projects.iter().find(|p| p.is_linked_workspace).expect("reimported linked workspace");
        assert_eq!(ws_reimported.name, "后端联调");
        assert_eq!(ws_reimported.linked_members.len(), 1);
        assert_eq!(ws_reimported.linked_prompt.as_deref(), Some("更新后的联调规则"));

        // 显式删除联合空间：解除所有软链并清理自动生成文件，源项目文件完好无损
        let snap3 = workbench_delete_linked_workspace(&host, "main", ws_id).await.unwrap();
        assert!(snap3.projects.iter().all(|p| !p.is_linked_workspace));
        assert!(!ws_dir.exists());
        assert_eq!(std::fs::read_to_string(src_a.join("hello.txt")).unwrap(), "from-a");
        assert_eq!(std::fs::read_to_string(src_b.join("world.txt")).unwrap(), "from-b");
    }
}
