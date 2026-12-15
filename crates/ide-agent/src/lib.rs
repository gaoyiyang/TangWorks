//! Coding agents (Claude Code, Codex, Gemini CLI…) driven over the Agent Client Protocol.
//!
//! A task is one agent conversation, working in its own git worktree or in the project
//! checkout. Each task runs its agent's ACP server as a child process (newline-delimited
//! JSON-RPC over stdio), folds `session/update` notifications into a timeline, and streams
//! timeline and status changes to the subscribed window. Tasks are saved under the
//! project's store directory and survive restarts; the agent session is reloaded on the
//! next prompt when the agent supports `session/load`.

mod acp;
pub mod agent_config;
mod antigravity_history;
mod async_questions;
pub mod automation;
mod binary_cache;
mod catalog;
mod catalogs;
mod cli_update;
mod config;
mod conversation;
mod delegation;
mod elicitation;
mod external;
pub mod hermes;
mod host_tools;
mod images;
pub mod mcp;
pub mod memory;
mod model;
mod native;
pub mod plugins;
pub mod preflight;
mod provider;
pub mod registry;
pub mod security;
mod shell;
pub mod skill_installer;
pub mod skills;
mod system_instructions;
mod timeline;
pub mod workbench_db;
mod worktree;

pub use automation::*;
pub use catalogs::AgentCatalogs;
pub use cli_update::{AgentCliInstallResult, AgentCliOffer, AgentCliUpdateResult};
pub use delegation::{PullFeedbackEntry, PullFeedbackResult};
pub use external::ExternalSession;
pub use model::*;
pub use provider::{LoginLaunch, gh_authenticated_accounts, gh_login_launch};
pub use skill_installer::{
    InstallRemoteSkillRequest, RemoteSkillBrowseResult, RemoteSkillCandidate, RemoteSkillFile, RemoteSkillPreview,
    SkillScanWarning, SkillScanWarningKind,
};
pub use system_instructions::SystemInstructions;
pub use worktree::canonical_repo_root;

use conversation::{Conversation, SavedSubagent, Session};
use ide_core::{IdeError, IdeResult, IpcPath, error::ErrorKind};
use ide_jsonrpc::{Framing, Handler, Peer, RpcError, codes};
use ide_vcs::Repo;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::hash::Hasher;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

/// Resolves agent `id`'s interactive sign-in command without an open project.
pub fn login_launch_without_project(
    custom_agents_dir: Option<&Path>,
    secrets: Option<&dyn EnvSecrets>,
    cwd: &Path,
    id: &str,
) -> IdeResult<LoginLaunch> {
    let spec = provider::load(custom_agents_dir, secrets)
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| IdeError::not_found(format!("unknown agent '{id}'")))?;
    spec.login_launch(cwd, None)
        .ok_or_else(|| IdeError::unavailable(format!("{} cannot be signed in directly from OpenIDEA", spec.name)))
}

/// Queries Copilot's default CLI sign-in status alongside authenticated `gh` accounts.
pub async fn copilot_auth_status_with(
    custom_agents_dir: Option<&Path>,
    secrets: Option<&dyn EnvSecrets>,
    cwd: &Path,
) -> CopilotAuthStatus {
    let copilot_spec = provider::load(custom_agents_dir, secrets).into_iter().find(|p| p.id == "copilot");
    copilot_auth_status_for(copilot_spec, cwd).await
}

async fn copilot_auth_status_for(copilot_spec: Option<provider::ProviderSpec>, cwd: &Path) -> CopilotAuthStatus {
    let cwd_buf = cwd.to_path_buf();
    let cli_fut = async move {
        let spec = copilot_spec?;
        native::copilot::probe_auth_status(spec, cwd_buf).await
    };
    let gh_fut = tokio::task::spawn_blocking(provider::gh_authenticated_accounts);
    let (cli, gh) = tokio::join!(cli_fut, gh_fut);
    let (gh_installed, gh_accounts) = gh.unwrap_or((false, Vec::new()));
    match cli {
        Some(cli) => CopilotAuthStatus {
            authenticated: cli.authenticated,
            login: cli.login,
            auth_type: cli.auth_type,
            status_message: cli.status_message,
            gh_installed,
            gh_accounts,
        },
        None => CopilotAuthStatus { gh_installed, gh_accounts, ..CopilotAuthStatus::default() },
    }
}

/// Receives the events of one project's tasks.
pub type AgentSink = Arc<dyn Fn(AgentEvent) + Send + Sync>;

/// Returns the active command execution security policy for the project.
pub type SecurityHook = Arc<dyn Fn() -> ide_core::settings::AgentSecuritySettings + Send + Sync>;

/// Returns the user's choice of the approvals new tasks start with.
pub type NewTaskApprovalsHook = Arc<dyn Fn() -> ide_core::settings::NewTaskApprovals + Send + Sync>;

/// Checks whether a canonical Git repository root is trusted before creating a worktree in it.
pub type RepoTrustHook = Arc<dyn Fn(&Path) -> bool + Send + Sync>;

/// Re-checks persisted workspace/repo trust right before a scheduled turn dispatches (including
/// when popped from `AgentTask::queue` after waiting behind an active turn).
pub type DispatchTrustHook = Arc<dyn Fn(&Path, Isolation) -> Result<(), String> + Send + Sync>;

/// Notified when a queued scheduled turn is blocked at dispatch time (e.g. Restricted Mode or
/// unconfirmed approval ceiling) so the host can pause the owning schedule and surface why.
pub type ScheduledBlockedHook = Arc<dyn Fn(&ScheduledTurnMeta, &str) + Send + Sync>;

/// Returns the roots of the project's workspace an agent may work in: the project and the
/// attached projects the user trusts.
pub type WorkspaceRootsHook = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;

/// Returns the project's git executable (`None`: the default), which the tasks' git runs.
pub type GitExecutableHook = Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>;
/// Whether the project's Git integration is on (Settings › Version Control › Git).
pub type GitEnabledHook = Arc<dyn Fn() -> bool + Send + Sync>;

/// Returns the user's transient network retry window and cold-reopen recovery policy.
pub type RecoverySettingsHook = Arc<
    dyn Fn() -> (ide_core::settings::NetworkRetryWindow, ide_core::settings::ResumeInterruptedPolicy) + Send + Sync,
>;

type NetworkProbeFn = dyn Fn(&str) -> bool + Send + Sync;

const NETWORK_PROBE_INITIAL_MS: u64 = 5_000;
const NETWORK_PROBE_MAX_MS: u64 = 60_000;
const MAX_NETWORK_RESUMES_PER_TURN: u32 = 2;
const MAX_AUTO_RESUMES_PER_WINDOW: usize = 3;
const AUTO_RESUME_SLIDING_WINDOW_MS: f64 = 5.0 * 60_000.0;
const MAX_CONCURRENT_AUTO_RESUMES: usize = 3;

/// Entry changes are batched for this long before they are sent.
const FLUSH_DELAY: Duration = Duration::from_millis(40);
/// A save asked for with `persist_soon` waits this long for others to join it.
const SAVE_DELAY: Duration = Duration::from_millis(250);
/// Updates that arrive this late after `session/load` returns are still replayed history.
const REPLAY_GRACE: Duration = Duration::from_millis(300);
/// Agents whose recorded sessions can become tasks (import, fork).
const RECORDED_SESSION_AGENTS: [&str; 3] = ["claude", "codex", "copilot"];
/// Notifications are delivered on their own thread: the last `session/update`s of a turn
/// can trail its `session/prompt` response by this much.
const TURN_GRACE: Duration = Duration::from_millis(100);

const CURSOR_CAPACITY_MESSAGE: &str = "Error: RetriableError: [resource_exhausted] Error";
const CURSOR_RETRY_DELAYS: [Duration; 3] = [Duration::from_secs(5), Duration::from_secs(15), Duration::from_secs(30)];
/// A session open can arrive before the agent finishes activating its plugins and MCP
/// servers (OpenCode: "Location plugins did not finish activating"). That is a transient
/// startup race. The window bounds the session-open requests and the waits between them.
const WARMUP_WINDOW: Duration = Duration::from_secs(30);
/// First wait before retrying a session open the agent answered with "still starting up".
const WARMUP_DELAY: Duration = Duration::from_millis(500);
/// Backoff cap between those startup retries.
const WARMUP_MAX_DELAY: Duration = Duration::from_secs(4);
const STDERR_LINES: usize = 20;
/// An agent idle this long after its turn is stopped when it can reload its session
/// (`session/load`): the next message starts it again where it left off.
const IDLE_RELEASE: Duration = Duration::from_secs(5 * 60);
/// Updates of a session's state rather than its conversation.
const SESSION_STATE: [&str; 5] =
    ["session_info_update", "config_option_update", "current_mode_update", "available_commands_update", "usage_update"];
/// A native agent's own update: it is about to retry a failed API request (see [`AgentRetry`]).
pub(crate) const RETRY_UPDATE: &str = "openidea_retry";
/// A native agent's own update: the usage limits of its account (see [`AgentLimit`]).
pub(crate) const LIMITS_UPDATE: &str = "openidea_limits";
/// A native agent's own update: the background tasks its session runs
/// (see [`TaskState::background_tasks`]).
pub(crate) const BACKGROUND_TASKS_UPDATE: &str = "openidea_background_tasks";
/// A native agent's diagnostic, including warnings emitted before a session exists.
pub(crate) const WARNING_NOTIFICATION: &str = "_openidea/warning";
/// Referenced files up to this size are embedded in the prompt (when the agent takes it).
const MAX_EMBED: u64 = 256 * 1024;
/// How long a probe waits for the agent to answer `initialize`.
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
/// How long deleting a task waits for its agent to exit before removing the worktree.
const EXIT_WAIT: Duration = Duration::from_secs(5);
/// Change lists can each open several Git pipes; leave room for interactive VCS operations.
const MAX_CHANGE_READS: usize = 4;

/// The agent tasks of one project.
struct ChildTaskMeta {
    parent_task_id: String,
    relation: TaskRelation,
    delegation_call_id: Option<String>,
    delegation_depth: u32,
    cwd_override: Option<PathBuf>,
}

/// An agent conversation manager: starts, resumes, forks, delegates, and persists tasks.
pub struct AgentManager {
    shared: Arc<Shared>,
    tasks: RwLock<HashMap<String, Arc<Task>>>,
}

pub struct AgentPaths {
    pub project_root: PathBuf,
    /// One `<task id>.json` per task.
    pub store_dir: PathBuf,
    /// Parent of the tasks' worktrees.
    pub worktrees_dir: PathBuf,
    /// Settings each agent offered last time (shared by all projects), and its commands per project.
    pub models_file: PathBuf,
    /// Host-local npm prefixes for the IDE's built-in agent CLI installs.
    pub cli_dir: PathBuf,
    /// Shared by every project/window on this backend.
    pub catalogs: Arc<AgentCatalogs>,
    /// User-defined agents, one `<id>.toml` each (`name`, `command`, `args`, `env`).
    pub custom_agents_dir: Option<PathBuf>,
    /// The user's home: its `.claude` holds their own skills and commands.
    pub home_dir: Option<PathBuf>,
    /// Where the values of the agent files' environment variables are kept; without it they stay in the files.
    pub env_secrets: Option<Arc<dyn EnvSecrets>>,
}

impl AgentPaths {
    /// The web composer upload root: `data_dir/uploads`, a sibling of `data_dir/agents`.
    pub(crate) fn upload_dir(&self) -> Option<PathBuf> {
        self.store_dir.parent()?.parent().map(|data| data.join("uploads"))
    }

    /// The ACP Registry install roots for catalog binaries/uvx tools.
    pub(crate) fn registry_paths(&self) -> Option<crate::registry::RegistryPaths> {
        let config = self.custom_agents_dir.as_deref()?.parent()?;
        let local_data = self.cli_dir.parent()?.parent()?;
        Some(crate::registry::RegistryPaths::new(config, local_data))
    }

    /// Managed binary installs: `<local_data>/tangworks/acp-binaries`.
    pub(crate) fn binaries_dir(&self) -> Option<PathBuf> {
        let local_data = self.cli_dir.parent()?.parent()?;
        Some(local_data.join("tangworks").join("acp-binaries"))
    }

    /// 托管工具目录（与启动时 `ide_tools::extend_process_path` 保持一致）：`<local_data>/tools`。
    pub(crate) fn tools_dir(&self) -> Option<PathBuf> {
        let local_data = self.cli_dir.parent()?.parent()?;
        Some(ide_tools::tools_dir(local_data))
    }

    pub(crate) fn provider_specs(&self) -> Vec<provider::ProviderSpec> {
        let mut specs = provider::load(self.custom_agents_dir.as_deref(), self.env_secrets.as_deref());
        for spec in &mut specs {
            if spec.driver == provider::Driver::TangWorker {
                // 内置 TangWorker：落盘单文件 bundle、注入隔离的 TANGWORKER_HOME，并优先使用托管版 Node.js
                if !spec.env.iter().any(|(k, _)| k == native::tangworker::HOME_ENV) {
                    let home = native::tangworker::home_dir(self);
                    spec.env.push((native::tangworker::HOME_ENV.into(), home.to_string_lossy().into_owned()));
                }
                if spec.args.is_empty()
                    && let Ok(bundle) = native::tangworker::materialize_bundle(&self.cli_dir)
                {
                    spec.args.push(bundle.to_string_lossy().into_owned());
                }
                if spec.managed_cli.is_none()
                    && let Some(node) = native::tangworker::resolve_node(self)
                {
                    spec.managed_cli = node.to_str().map(str::to_owned);
                }
                continue;
            }
            if spec.source == AgentSource::Builtin
                && let Some(pkg) = cli_update::package(&spec.id)
                && let Some(builtin) = provider::builtin_spec(&spec.id)
                && spec.command == builtin.command
                && let Some(link) = cli_update::managed_cli(&self.cli_dir.join(&spec.id), pkg, &spec.command)
                && !provider::installed_with_env(&spec.command, &spec.env)
            {
                spec.managed_cli = link.to_str().map(str::to_owned);
            }
            if spec.source == AgentSource::Builtin
                && spec.managed_cli.is_none()
                && let Some(builtin) = provider::builtin_spec(&spec.id)
                && spec.command == builtin.command
                && !provider::installed_with_env(&spec.command, &spec.env)
                && let Some(link) = crate::binary_cache::installed(self, &spec.id)
            {
                spec.managed_cli = link.to_str().map(str::to_owned);
            }
        }
        specs
    }
}

/// Keeps the values of agent files' environment variables (`agent/<id>/env/<name>`) out of
/// the files, which keep only the names; the app keeps them in the OS credential store.
pub trait EnvSecrets: Send + Sync {
    fn get(&self, key: &str) -> Option<String>;
    fn set(&self, key: &str, value: &str) -> IdeResult<()>;
    fn delete(&self, key: &str);
    /// The keys that start with `prefix`.
    fn keys(&self, prefix: &str) -> Vec<String>;
}

/// Starts the ACP server of a provider in a directory, speaking to `client`.
type Connector = Arc<
    dyn Fn(&provider::ProviderSpec, &Path, Arc<dyn Handler>, Box<dyn Fn(String) + Send + Sync>) -> std::io::Result<Peer>
        + Send
        + Sync,
>;

/// Returns the configured MCP servers (User and Workspace) for this project.
pub type McpServersFn = dyn Fn() -> Vec<McpServer> + Send + Sync;

/// Returns the executable of the running built-in MCP server, if any.
pub type McpExecutableFn = dyn Fn() -> Option<PathBuf> + Send + Sync;

/// Returns the current collaboration & sub-session tool settings.
pub type CollabSettingsHook = Arc<dyn Fn() -> ide_core::settings::AgentCollabSettings + Send + Sync>;

/// The `[agents.skills.<name>]` policies a session resolves against: the user's (global
/// `settings.toml`), the workspace's (`.openidea/settings.toml`), and whether the workspace
/// is trusted (an untrusted one can only turn skills off).
#[derive(Clone, Debug)]
pub struct SkillsPolicy {
    pub user: BTreeMap<String, AgentSkillPolicy>,
    pub workspace: BTreeMap<String, AgentSkillPolicy>,
    pub workspace_trusted: bool,
    /// All workspace folders (the project root plus any multi-repo workspace members).
    pub workspace_roots: Vec<PathBuf>,
    /// Validated `<dir>` folders contributed by live OpenIDEA plugins (`[[contributes.skills]]`).
    pub plugin_dirs: Vec<PathBuf>,
}

impl Default for SkillsPolicy {
    fn default() -> Self {
        Self {
            user: BTreeMap::new(),
            workspace: BTreeMap::new(),
            workspace_trusted: true,
            workspace_roots: Vec::new(),
            plugin_dirs: Vec::new(),
        }
    }
}

/// Returns the skill policies for this project.
pub type SkillsPolicyFn = dyn Fn() -> SkillsPolicy + Send + Sync;

/// Returns the memory policies for this project.
pub type MemoryPolicyFn = dyn Fn() -> memory::MemoryPolicy + Send + Sync;

/// Returns the agent plugin policies for this project.
pub type PluginsPolicyFn = dyn Fn() -> plugins::PluginsPolicy + Send + Sync;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct CopilotBinaryKey {
    command: String,
    github_account: Option<String>,
    modified: Option<std::time::SystemTime>,
    len: Option<u64>,
}

struct Shared {
    paths: AgentPaths,
    runtime: tokio::runtime::Handle,
    connector: Connector,
    sinks: RwLock<HashMap<String, AgentSink>>,
    security: RwLock<Option<SecurityHook>>,
    new_task_approvals: RwLock<Option<NewTaskApprovalsHook>>,
    repo_trust: RwLock<Option<RepoTrustHook>>,
    dispatch_trust: RwLock<Option<DispatchTrustHook>>,
    scheduled_blocked: RwLock<Option<ScheduledBlockedHook>>,
    externally_live_tasks: Mutex<HashSet<String>>,
    /// Per-session capability nonces (`nonce -> task_id`) minted for built-in MCP stdio entries;
    /// each entry is automatically dropped when its owning [`Live`] session closes.
    mcp_session_nonces: Arc<Mutex<HashMap<String, McpNonceOwner>>>,
    recovery_settings: RwLock<Option<RecoverySettingsHook>>,
    network_probe_hook: RwLock<Option<Arc<NetworkProbeFn>>>,
    network_probe_initial_ms: AtomicU64,
    network_probe_max_ms: AtomicU64,
    instance_id: String,
    reconciled: AtomicBool,
    workspace_roots: RwLock<Option<WorkspaceRootsHook>>,
    git_executable: RwLock<Option<GitExecutableHook>>,
    git_enabled: RwLock<Option<GitEnabledHook>>,
    change_reads: Arc<tokio::sync::Semaphore>,
    known: Arc<Mutex<HashMap<String, Known>>>,
    providers: RwLock<Vec<provider::ProviderSpec>>,
    /// Last probe of each provider.
    probes: Mutex<HashMap<String, AgentProbe>>,
    /// `type: "terminal"` login arguments reported during `initialize`, by provider id.
    terminal_auth_args: RwLock<HashMap<String, Vec<String>>>,
    /// Copilot CLI installs where `--headless` failed and fell back to `--acp`.
    copilot_acp_fallback: Mutex<HashSet<CopilotBinaryKey>>,
    /// [`IDLE_RELEASE`], in milliseconds (shorter in tests).
    idle_release_ms: AtomicU64,
    mcp_servers_hook: RwLock<Option<Arc<McpServersFn>>>,
    mcp_executable_hook: RwLock<Option<Arc<McpExecutableFn>>>,
    collab_executable_hook: RwLock<Option<Arc<McpExecutableFn>>>,
    collab_settings_hook: RwLock<Option<CollabSettingsHook>>,
    delegation: delegation::DelegationRegistry,
    skills_policy_hook: RwLock<Option<Arc<SkillsPolicyFn>>>,
    memory_policy_hook: RwLock<Option<Arc<MemoryPolicyFn>>>,
    plugins_policy_hook: RwLock<Option<Arc<PluginsPolicyFn>>>,
    /// Monotonic id for [`AgentEvent::Attention`] episodes.
    attention_seq: AtomicU64,
    /// Bumped on every [`AgentManager::shutdown`]: in-flight turns, session opens,
    /// permissions, notifications and delayed saves started before a shutdown check
    /// their captured epoch and exit quietly instead of failing the task or overwriting
    /// what shutdown persisted.
    shutdown_epoch: AtomicU64,
}

/// What an agent offered, for the New Task page.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Known {
    /// By project root: skills and custom commands differ per project.
    #[serde(default, rename = "projectCommands")]
    commands: HashMap<String, Vec<AgentCommand>>,
    /// Model catalogs by project root, valid for the launch context they were read with.
    #[serde(default, rename = "projectCatalogs")]
    catalogs: HashMap<String, catalogs::SavedCatalog>,
}

impl Shared {
    /// The workspace roots offered to a session besides its own directory and project, for an
    /// agent that takes them (`sessionCapabilities.additionalDirectories`).
    fn additional_directories(&self, init: &acp::Negotiated, cwd: &Path, project_root: Option<&Path>) -> Vec<String> {
        let Some(hook) = self.workspace_roots.read().clone().filter(|_| init.session("additionalDirectories")) else {
            return Vec::new();
        };
        let canonical = |p: &Path| dunce::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let own: Vec<PathBuf> = std::iter::once(cwd).chain(project_root).map(canonical).collect();
        let mut roots = Vec::new();
        for root in hook().iter().map(|r| canonical(r)) {
            let root = root.to_string_lossy().into_owned();
            if !own.iter().any(|o| o.to_string_lossy() == root) && !roots.contains(&root) {
                roots.push(root);
            }
        }
        roots
    }

    fn spec(&self, id: &str) -> Option<provider::ProviderSpec> {
        let id = crate::catalog::canonical_id(id);
        self.providers.read().iter().find(|p| p.id == id).cloned()
    }

    fn env_secrets(&self) -> Option<&dyn EnvSecrets> {
        self.paths.env_secrets.as_deref()
    }

    fn shutdown_epoch(&self) -> u64 {
        self.shutdown_epoch.load(Ordering::Acquire)
    }

    fn collab_settings(&self) -> ide_core::settings::AgentCollabSettings {
        self.collab_settings_hook.read().as_ref().map(|hook| hook()).unwrap_or_default()
    }

    fn delegation_cache_cap_bytes(&self) -> Option<usize> {
        let mb = self.collab_settings().delegation_cache_mb as usize;
        if mb == 0 { None } else { Some(mb.saturating_mul(1024 * 1024)) }
    }

    fn shut_down_since(&self, epoch: u64) -> bool {
        self.shutdown_epoch.load(Ordering::Acquire) != epoch
    }

    fn recovery_settings(
        &self,
    ) -> (ide_core::settings::NetworkRetryWindow, ide_core::settings::ResumeInterruptedPolicy) {
        self.recovery_settings.read().as_ref().map(|hook| hook()).unwrap_or((
            ide_core::settings::NetworkRetryWindow::Hour1,
            ide_core::settings::ResumeInterruptedPolicy::Ask,
        ))
    }

    async fn probe_network(&self, provider: &str) -> bool {
        let hook = self.network_probe_hook.read().clone();
        let provider = provider.to_owned();
        tokio::task::spawn_blocking(move || match hook {
            Some(hook) => hook(&provider),
            None => default_network_probe(&provider),
        })
        .await
        .unwrap_or(false)
    }

    fn copilot_binary_key(&self, spec: &provider::ProviderSpec) -> CopilotBinaryKey {
        let resolved = spec.clone().resolve_for_launch(&self.paths.project_root);
        let executable = dunce::canonicalize(&resolved.command).unwrap_or_else(|_| PathBuf::from(&resolved.command));
        let metadata = std::fs::metadata(&executable).ok();
        CopilotBinaryKey {
            command: executable.to_string_lossy().into_owned(),
            github_account: provider::copilot_github_account(&spec.env),
            modified: metadata.as_ref().and_then(|m| m.modified().ok()),
            len: metadata.as_ref().map(std::fs::Metadata::len),
        }
    }

    pub(crate) fn uses_copilot_acp_fallback(&self, spec: &provider::ProviderSpec) -> bool {
        let key = self.copilot_binary_key(spec);
        self.copilot_acp_fallback.lock().contains(&key)
    }

    pub(crate) fn mark_copilot_acp_fallback(&self, spec: &provider::ProviderSpec) {
        let key = self.copilot_binary_key(spec);
        if self.copilot_acp_fallback.lock().insert(key) {
            self.paths.catalogs.evict_if_idle(self, &spec.id);
        }
    }

    fn emit(&self, event: AgentEvent) {
        let mut sinks: Vec<_> = self.sinks.read().values().cloned().collect();
        let Some(last) = sinks.pop() else { return };
        for sink in sinks {
            sink(event.clone());
        }
        last(event);
    }

    /// The MCP servers passed to a session, and the names of the ones off for it.
    /// `target_root` 为当前会话实际所在的项目/工作树根目录，确保多项目工作台跨项目启动的智能体
    /// 自动注入对应项目的内置 IDE MCP（对齐 codeg-mcp 按会话自动注入机制）。
    fn mcp_servers_for_session(
        &self,
        provider: &str,
        init: &acp::Negotiated,
        overrides: &BTreeMap<String, bool>,
        session_nonce: Option<&str>,
        target_root: Option<&Path>,
    ) -> McpForSession {
        let builtin_off = overrides.get(mcp::BUILTIN_MCP_NAME) == Some(&false);
        let collab_off = overrides.get(ide_mcp::COLLAB_SERVER_NAME) == Some(&false);
        let mcp_root = target_root.filter(|p| p.is_dir()).unwrap_or(&self.paths.project_root);
        let mut servers = if builtin_off {
            Vec::new()
        } else {
            let exe = self.mcp_executable_hook.read().as_ref().and_then(|hook| hook());
            stdio_mcp_servers(exe.as_deref(), init.mcp_stdio(), mcp_root, session_nonce)
        };
        if !collab_off && self.collab_settings().any_tool_enabled() {
            let exe = self
                .collab_executable_hook
                .read()
                .as_ref()
                .and_then(|hook| hook())
                .or_else(|| self.mcp_executable_hook.read().as_ref().and_then(|hook| hook()));
            servers.extend(stdio_collab_mcp_servers(exe.as_deref(), init.mcp_stdio(), mcp_root, session_nonce));
        }
        let configured = self.effective_mcp_servers();
        servers.extend(mcp::acp_mcp_servers(&configured, provider, init, overrides));
        let off = Self::mcp_off(&configured, provider, overrides);
        McpForSession { servers, off }
    }

    fn mcp_servers_off_for_session(&self, provider: &str, overrides: &BTreeMap<String, bool>) -> Vec<String> {
        let configured = self.effective_mcp_servers();
        Self::mcp_off(&configured, provider, overrides)
    }

    fn effective_mcp_servers(&self) -> Vec<McpServer> {
        self.mcp_servers_hook.read().as_ref().map(|hook| hook()).unwrap_or_default()
    }

    fn mcp_off(configured: &[McpServer], provider: &str, overrides: &BTreeMap<String, bool>) -> Vec<String> {
        let mut off = mcp::servers_off(configured, provider, overrides);
        if overrides.get(mcp::BUILTIN_MCP_NAME) == Some(&false) {
            off.push(BUILTIN_SERVER.to_owned());
            off.push(mcp::BUILTIN_MCP_NAME.to_owned());
            off.sort();
            off.dedup();
        }
        off
    }

    fn known_config(&self, provider: &str) -> Vec<AgentConfigOption> {
        let config = self.paths.catalogs.cached(self, provider).config;
        self.config_for_new_task(config, provider)
    }

    fn config_for_new_task(&self, mut config: Vec<AgentConfigOption>, provider: &str) -> Vec<AgentConfigOption> {
        // Model-specific options are offered separately, never as provider-wide defaults.
        config.retain(|o| !config::is_per_model_option(o));
        config::add_client_options(provider, &mut config);
        let hook = self.new_task_approvals.read().clone();
        if hook.is_some_and(|ask| ask() == ide_core::settings::NewTaskApprovals::Ask) {
            config::ask_for_approvals(&mut config);
        } else {
            config::apply_bypass_approvals(&mut config);
        }
        config
    }

    pub(crate) fn thought_levels_for_new_task(
        &self,
        mut levels: BTreeMap<String, Vec<AgentConfigOption>>,
        provider: &str,
    ) -> BTreeMap<String, Vec<AgentConfigOption>> {
        for options in levels.values_mut() {
            config::apply_model_defaults(provider, options);
        }
        levels
    }

    /// The commands the agent offered last time in this project.
    fn known_commands(&self, provider: &str) -> Vec<AgentCommand> {
        let cache = self.known.lock();
        cache.get(provider).and_then(|k| k.commands.get(&self.root_key())).cloned().unwrap_or_default()
    }

    fn root_key(&self) -> String {
        self.paths.project_root.to_string_lossy().into_owned()
    }

    /// Keeps the commands a session offered and the effort levels it reported for `model`, the
    /// only model whose levels it describes.
    fn remember(
        &self,
        provider: &str,
        config: Option<&[AgentConfigOption]>,
        commands: Option<&[AgentCommand]>,
        model: Option<&str>,
    ) {
        let acp = self.spec(provider).is_some_and(|spec| spec.driver == provider::Driver::Acp);
        let mut changed = false;
        if let Some(commands) = commands.filter(|c| !c.is_empty()) {
            let mut cache = self.known.lock();
            let known = cache.entry(provider.to_owned()).or_default();
            if known.commands.get(&self.root_key()).map(Vec::as_slice) != Some(commands) {
                known.commands.insert(self.root_key(), commands.to_vec());
                self.persist_known(&cache);
                changed = true;
            }
        }
        // Discovery reads one model's options; a session on another model reports that model's.
        // Restore each option's agent default so a session's manual overrides never pollute the catalog.
        if acp && let Some((model, config)) = model.zip(config) {
            let levels: Vec<_> = config
                .iter()
                .filter(|o| config::is_per_model_option(o))
                .cloned()
                .map(|mut o| {
                    if let Some(def) = o.default_value.clone().filter(|d| o.values.iter().any(|v| v.value == *d)) {
                        o.current = Some(def);
                    }
                    o
                })
                .collect();
            if !levels.is_empty() {
                self.paths.catalogs.learn_levels(self, provider, model, levels);
            }
        }
        if changed {
            self.emit(AgentEvent::Providers);
        }
    }

    fn persist_known(&self, cache: &HashMap<String, Known>) {
        if let Ok(bytes) = serde_json::to_vec_pretty(cache)
            && let Err(e) = write_file(&self.paths.models_file, &bytes)
        {
            tracing::warn!("saving agent settings: {e}");
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskFile {
    task: AgentTask,
    session_id: Option<String>,
    entries: Vec<AgentEntry>,
    /// Settings the user chose, re-applied to every new or reloaded session.
    #[serde(default)]
    wanted: Vec<AgentConfigChoice>,
    /// Pending model option id in task files saved before pending settings were stored separately.
    #[serde(default, skip_serializing)]
    pending_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_switch: Option<PendingModel>,
    /// In the project's own checkout: files already changed when the task started.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    before: BTreeMap<String, worktree::Stamp>,
    /// The folder (in the task store) with copies of the `before` files, for rolling back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    saved: Option<String>,
    /// In the project's own checkout, where the user and other tasks change files too: the
    /// files that changed while one of this task's turns ran, the only ones its changes list.
    /// `None` for a worktree task, and a task saved before these were recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    touched: Option<BTreeSet<String>>,
    /// The checkout as the last turn started, in task files saved before every turn's was kept.
    #[serde(default, skip_serializing)]
    turn: Option<worktree::TurnStart>,
    /// The checkout as each turn of the conversation started (by turn, `None` where it wasn't
    /// recorded), the copies in the store's `<id>.turn` folder.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    turns: Vec<Option<worktree::TurnStart>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    subagents: Vec<SavedSubagent>,
    /// Turns to drop from the session once it is loaded (a fork of an earlier point).
    #[serde(default, skip_serializing_if = "is_zero")]
    pending_rollback: u32,
    /// The user named the task: its agent's own title updates no longer replace it.
    #[serde(default, skip_serializing_if = "is_false")]
    title_renamed: bool,
    /// [`NewAgentTask::ephemeral`]: the task file is never written, and new sessions ask the
    /// agent not to save their history.
    #[serde(default, skip_serializing_if = "is_false")]
    ephemeral: bool,
    /// Start the first session as a fork of a recorded native one (once).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_native_fork: Option<ForkStart>,
}

/// A task file with its history left unread: what is decoded for every task at startup.
#[derive(Deserialize)]
struct SavedHead {
    entries: Counted,
    #[serde(default, rename = "subagents")]
    _subagents: serde::de::IgnoredAny,
    #[serde(default, rename = "turn")]
    _turn: serde::de::IgnoredAny,
    #[serde(default, rename = "turns")]
    _turns: serde::de::IgnoredAny,
    #[serde(flatten)]
    rest: serde_json::Map<String, Value>,
}

/// The history in a task file, the rest left unread.
#[derive(Deserialize)]
struct SavedBody {
    entries: Vec<Value>,
    #[serde(default)]
    subagents: Vec<SavedSubagent>,
    #[serde(default)]
    turn: Option<worktree::TurnStart>,
    #[serde(default)]
    turns: Vec<Option<worktree::TurnStart>>,
}

/// The length of a JSON array, its items skipped.
struct Counted(usize);

impl<'de> Deserialize<'de> for Counted {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Counted;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an array")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Counted, A::Error> {
                let mut n = 0;
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                    n += 1;
                }
                Ok(Counted(n))
            }
        }
        deserializer.deserialize_seq(Visitor)
    }
}

/// A task file without its history (empty in the result), and how many entries its
/// conversation has.
fn read_head(bytes: &[u8]) -> Result<(TaskFile, usize), String> {
    let head: SavedHead = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    let mut rest = head.rest;
    rest.insert("entries".into(), json!([]));
    let file = serde_json::from_value::<TaskFile>(upgrade(Value::Object(rest))).map_err(|e| e.to_string())?;
    Ok((file, head.entries.0))
}

/// The history saved in the task file at `path`.
fn read_body(path: &Path) -> Result<History, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let body: SavedBody = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    drop(bytes);
    let entries = body
        .entries
        .into_iter()
        .map(|mut entry| {
            upgrade_entry(&mut entry);
            serde_json::from_value::<AgentEntry>(entry)
        })
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(History::new(entries, body.subagents, body.turn, body.turns))
}

/// A session to start as a fork of the recorded one: its source, and the id the host
/// chooses for the fork (claude); codex assigns its own.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForkStart {
    source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target: Option<String>,
}

/// A canonical lowercase UUID, the only session id shape either native agent writes.
fn canonical_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct PendingModel {
    /// Native Codex intent, including when this model cannot expose a Fast control.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retained_service_tier: Option<AgentConfigChoice>,
    model: AgentConfigChoice,
    candidate: Option<AgentConfigValue>,
    options: Vec<AgentConfigOption>,
    choices: Vec<AgentConfigChoice>,
}

impl PendingModel {
    fn apply(&self, wanted: &mut Vec<AgentConfigChoice>, confirmed: &[AgentConfigOption]) {
        wanted.retain(|choice| {
            choice.id != self.model.id
                && !self.options.iter().any(|o| o.id == choice.id)
                && !confirmed.iter().any(|o| o.id == choice.id && config::is_per_model_option(o))
        });
        wanted.push(self.model.clone());
        wanted.extend(self.choices.iter().cloned());
        if let Some(choice) = &self.retained_service_tier
            && !wanted.iter().any(|c| c.id == choice.id)
        {
            wanted.push(choice.clone());
        }
    }
}

/// The changed files of a checkout, stamped.
type Snapshot = BTreeMap<String, worktree::Stamp>;

/// Holds `TaskState::busy` for the duration of an operation so concurrent prompts or rollbacks
/// wait until it finishes.
struct BusyGuard(Arc<Task>);

impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.state.lock().busy = false;
    }
}

/// A task's conversation and the checkout as each of its turns started.
#[derive(Default)]
struct History {
    conversation: Conversation,
    /// See `TaskFile::turns`.
    turns: Vec<Option<Arc<worktree::TurnStart>>>,
    /// The task file's conversation couldn't be read: the task shows an empty one, and saving
    /// it is refused so the file keeps what it has.
    unreadable: bool,
}

impl History {
    fn new(
        entries: Vec<AgentEntry>,
        subagents: Vec<SavedSubagent>,
        turn: Option<worktree::TurnStart>,
        turns: Vec<Option<worktree::TurnStart>>,
    ) -> Self {
        let conversation = Conversation::restore(entries, subagents);
        let mut turns: Vec<_> = turns.into_iter().map(|t| t.map(Arc::new)).collect();
        // Saved with the last turn's only: the turns before it have none.
        if turns.is_empty()
            && let Some(last) = turn
        {
            turns.resize(turn_starts(&conversation.main.entries).len().saturating_sub(1), None);
            turns.push(Some(Arc::new(last)));
        }
        Self { conversation, turns, unreadable: false }
    }

    /// The history saved in the task file at `path`, settled: the agent that was running
    /// when it was saved did not survive the restart.
    fn read(path: &Path) -> Self {
        match read_body(path) {
            Ok(mut history) => {
                history.conversation.settle(now_ms());
                history
            }
            Err(e) => {
                tracing::warn!("reading the conversation of agent task {}: {e}", path.display());
                Self { unreadable: true, ..Self::default() }
            }
        }
    }
}

/// A task's [`History`], read from its file the first time anything needs it: most tasks of
/// a project aren't opened between two starts, and their conversations are most of what the
/// task store holds.
struct StoredHistory {
    /// The task file, for a history not read yet.
    file: Option<PathBuf>,
    history: std::cell::OnceCell<History>,
}

impl StoredHistory {
    fn loaded(history: History) -> Self {
        Self { file: None, history: std::cell::OnceCell::from(history) }
    }

    fn on_disk(file: PathBuf) -> Self {
        Self { file: Some(file), history: std::cell::OnceCell::new() }
    }

    /// Whether the history is already loaded in memory.
    fn is_loaded(&self) -> bool {
        self.history.get().is_some()
    }
}

impl std::ops::Deref for StoredHistory {
    type Target = History;

    fn deref(&self) -> &History {
        self.history.get_or_init(|| self.file.as_deref().map(History::read).unwrap_or_default())
    }
}

impl std::ops::DerefMut for StoredHistory {
    fn deref_mut(&mut self) -> &mut History {
        let _ = &**self;
        self.history.get_mut().expect("the history was just read")
    }
}

struct TaskState {
    task: AgentTask,
    session_id: Option<String>,
    /// The conversation and its turns' checkouts, read from the task file on first use.
    history: StoredHistory,
    wanted: Vec<AgentConfigChoice>,
    pending_model: Option<PendingModel>,
    model_choice: u64,
    discovering_model: Option<u64>,
    before: Arc<BTreeMap<String, worktree::Stamp>>,
    saved: Option<String>,
    /// See `TaskFile::touched`.
    touched: Option<Arc<BTreeSet<String>>>,
    pending_rollback: u32,
    /// The user named the task; see `TaskFile::title_renamed`.
    title_renamed: bool,
    /// [`NewAgentTask::ephemeral`].
    ephemeral: bool,
    /// See `TaskFile::pending_native_fork`: cleared once a session is established.
    pending_native_fork: Option<ForkStart>,
    /// A turn is running or about to (prompts arriving now are queued).
    busy: bool,
    /// Prompt handed to a spawned `run()` before `show_prompt` has appended it to `entries`,
    /// so a shutdown landing in between still preserves it.
    pending_prompt: Option<AgentPrompt>,
    /// Scheduled-turn provenance active during the current turn (checked on `open_session` too).
    active_scheduled_turn: Option<ScheduledTurnMeta>,
    /// Background tasks the agent reported as running (`run_in_background` commands and
    /// the like), as it sent them: unlike a turn they outlive it, so an idle release
    /// waits for the last one. A (re)started process runs nothing yet.
    background_tasks: Vec<Value>,
    /// Shell commands the user ran with `!` since the last prompt, as the text block that
    /// goes ahead of the next one.
    shell_context: Vec<String>,
    /// Number of consecutive empty `check_user_feedback` calls in the current turn (loop throttling).
    consecutive_empty_feedback_checks: u32,
}

impl TaskState {
    fn change_status(&mut self, status: AgentStatus, error: Option<String>) {
        self.task.retry = None;
        if matches!(status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::Archived) {
            self.task.interrupted = None;
            self.task.unread = false;
        } else if matches!(status, AgentStatus::Failed | AgentStatus::Limited | AgentStatus::NeedsInput) {
            self.task.interrupted = None;
        }
        self.task.status = status;
        self.task.error = error;
        self.task.updated_ms = now_ms();
    }

    fn snapshot(&self) -> AgentTask {
        let mut task = self.task.clone();
        if let Some(pending) = &self.pending_model
            && let Some(model) = task.config.iter_mut().find(|o| o.id == pending.model.id)
        {
            model.current = Some(pending.model.value.clone());
            if let Some(candidate) = &pending.candidate
                && !model.values.iter().any(|v| v.value == candidate.value)
            {
                model.values.push(candidate.clone());
            }
            task.config.retain(|o| !config::is_per_model_option(o));
            task.config.extend(pending.options.iter().cloned().map(|mut option| {
                if let Some(choice) = pending
                    .choices
                    .iter()
                    .chain(pending.retained_service_tier.iter())
                    .find(|choice| choice.id == option.id)
                {
                    option.current = Some(choice.value.clone());
                }
                option
            }));
        }
        task
    }
}

struct DiscoveringModel<'a> {
    state: &'a Mutex<TaskState>,
    generation: u64,
}

impl Drop for DiscoveringModel<'_> {
    fn drop(&mut self) {
        let mut s = self.state.lock();
        if s.discovering_model == Some(self.generation) {
            s.discovering_model = None;
        }
    }
}

/// Verified caller identity resolved from a live per-session MCP capability nonce.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpCallerSession {
    pub task_id: String,
    pub provider: String,
    pub cwd: PathBuf,
    pub project_root: Option<PathBuf>,
    pub delegation_depth: u32,
    pub relation: TaskRelation,
    /// True when the session runs in agent mode: its `fs/*`/`terminal/*` channels are withheld
    /// and the collaboration server must not expose delegation tools.
    pub host_tools_agent: bool,
    pub is_automation_session: bool,
    /// `true` while the task is actively executing an unattended scheduled turn
    /// (`AgentAutomation`, `Send Later`, or `/loop`).
    pub in_scheduled_turn: bool,
    /// Set ONLY while the task is actively executing a scheduled turn of an [`AgentAutomation`].
    /// `None` during interactive user turns, idle sessions, forks, or `Send Later` / `/loop` turns.
    pub active_automation_id: Option<String>,
}

enum PermissionWaiter {
    Blocking(std::sync::mpsc::Sender<Option<String>>),
    Async(tokio::sync::oneshot::Sender<Option<String>>),
}

impl PermissionWaiter {
    fn send(self, option: Option<String>) {
        match self {
            Self::Blocking(tx) => {
                let _ = tx.send(option);
            }
            Self::Async(tx) => {
                let _ = tx.send(option);
            }
        }
    }
}

struct McpNonceOwner {
    task_id: String,
    peer: Peer,
}

struct McpSessionNonceGuard {
    nonces: Arc<Mutex<HashMap<String, McpNonceOwner>>>,
    nonce: String,
}

impl Drop for McpSessionNonceGuard {
    fn drop(&mut self) {
        self.nonces.lock().remove(&self.nonce);
    }
}

/// A running agent and its session.
#[derive(Clone)]
struct Live {
    provider: String,
    driver: provider::Driver,
    sign_in_message: String,
    peer: acp::Conn,
    session: String,
    capabilities: AgentCapabilities,
    /// `promptCapabilities.embeddedContext`: referenced files are sent with their text.
    embedded: bool,
    /// `session/load`: the process can be stopped between turns and the session reloaded.
    resumable: bool,
    init: acp::Negotiated,
    mcp_nonce: Option<Arc<McpSessionNonceGuard>>,
}

struct Task {
    id: String,
    shared: Arc<Shared>,
    state: Mutex<TaskState>,
    live: Mutex<Option<Live>>,
    /// Peer currently running `open_session` before it is published to `live`, so `kill()`
    /// can terminate it immediately during shutdown, archive or delete.
    connecting_peer: Mutex<Option<Peer>>,
    /// Serializes starting the agent.
    connecting: tokio::sync::Mutex<()>,
    /// Serializes replies from multiple windows to the same async question.
    answering_questions: tokio::sync::Mutex<()>,
    /// Unanswered permission requests: where to send the chosen option id.
    permissions: Mutex<HashMap<u32, PermissionWaiter>>,
    next_permission: AtomicU32,
    /// Set while `session/load` replays the session's history.
    replaying: AtomicBool,
    /// The task has a session but none of its history (an imported session): the next load's
    /// replay becomes the task's history instead of being dropped.
    adopting_replay: AtomicBool,
    /// A background load of the recorded session started in this run (see `load_recorded_session`).
    recorded_load_started: AtomicBool,
    /// The saved session failed to load and the user was told: the next start opens a new one.
    start_fresh: AtomicBool,
    /// The current turn is being cancelled to send the first queued message right away.
    send_now: AtomicBool,
    /// The user stopped the current turn. A stop that reaches the agent before it took the
    /// prompt can be ignored, so it is sent again once the turn shows signs of life.
    cancel_pending: AtomicBool,
    /// Set when the user explicitly clicked Stop (rather than steering/shutting down), so an
    /// active turn or network retry wait settles to plain `Ready` instead of `Failed`/`Interrupted`.
    explicit_stop: AtomicBool,
    /// One-shot flag armed from the Close/Quit guard dialog so `finish_shutdown` records
    /// `auto_resume_once: true` on the interrupted task.
    auto_resume_on_close: AtomicBool,
    /// Wakes `wait_for_network` immediately for an explicit user "Resume Now".
    force_resume_now: AtomicBool,
    /// Notified on browser `online`, explicit Stop, Resume Now, or recovery window edits.
    network_poke: tokio::sync::Notify,
    /// Sliding-window timestamps of automatic resumes to guard against crash/retry loops.
    auto_resume_times: Mutex<VecDeque<f64>>,
    /// The agent reported something for the current turn.
    turn_started: AtomicBool,
    /// Turns sent so far: an idle release scheduled before the latest one is void.
    turns: AtomicU64,
    /// Bumped when the agent's last background task finishes: an idle release scheduled
    /// before that is void, the usual delay starts over from the report.
    idle_epoch: AtomicU64,
    /// Turned on when per-session MCP overrides changed while a turn was busy; dropped once idle.
    mcp_reload_pending: AtomicBool,
    /// Turned on when per-session skill overrides changed while a turn was busy; dropped once idle.
    skills_reload_pending: AtomicBool,
    /// Turned on when per-session memory overrides changed while a turn was busy; dropped once idle.
    memory_reload_pending: AtomicBool,
    /// Settings already sent this session (`(option, value)`), so a refusal is not retried.
    config_sent: Mutex<HashSet<(String, String)>>,
    dirty: Mutex<BTreeSet<(Session, usize)>>,
    /// What was last sent of the entries that stream, so the next flush sends the rest.
    streamed: Mutex<Streamed>,
    flush_scheduled: AtomicBool,
    stderr: Mutex<VecDeque<String>>,
    /// Saves asked for (see `persist`); the file holds those up to `file.saved`.
    saves_asked: AtomicU64,
    save_scheduled: AtomicBool,
    /// Held while the file is written, so saves land in order and none follows a delete.
    file: Mutex<SavedFile>,
}

/// What the task's file on disk holds.
#[derive(Default)]
struct SavedFile {
    /// Set by `delete`: nothing is written any more.
    deleted: bool,
    /// The saves asked for that the file holds.
    saved: u64,
}

impl AgentManager {
    #[cfg(test)]
    fn set_idle_release(&self, delay: Duration) {
        self.shared.idle_release_ms.store(delay.as_millis() as u64, Ordering::Relaxed);
    }

    #[cfg(test)]
    fn set_network_probe(&self, probe: impl Fn(&str) -> bool + Send + Sync + 'static) {
        *self.shared.network_probe_hook.write() = Some(Arc::new(probe));
    }

    #[cfg(test)]
    fn set_network_probe_delays(&self, initial_ms: u64, max_ms: u64) {
        self.shared.network_probe_initial_ms.store(initial_ms, Ordering::Relaxed);
        self.shared.network_probe_max_ms.store(max_ms, Ordering::Relaxed);
    }

    /// Loads the project's saved tasks. Spawned work runs on `runtime`.
    pub fn new(paths: AgentPaths, runtime: tokio::runtime::Handle) -> Self {
        Self::new_with_live_tasks(paths, runtime, &HashSet::new())
    }

    /// Loads the project's saved tasks, leaving `externally_live` tasks (currently running in
    /// another OpenIDEA worker process) untouched instead of marking them interrupted.
    pub fn new_with_live_tasks(
        paths: AgentPaths,
        runtime: tokio::runtime::Handle,
        externally_live: &HashSet<String>,
    ) -> Self {
        let connector: Connector = Arc::new(|spec, cwd, client, on_stderr| match spec.driver {
            provider::Driver::Acp => {
                Peer::spawn_framed(spec.executable(), &spec.args, cwd, &spec.env, client, on_stderr, Framing::Lines)
            }
            provider::Driver::Codex => native::codex::connect(spec, cwd, client, on_stderr),
            provider::Driver::Claude => native::claude::connect(spec, cwd, client, on_stderr),
            provider::Driver::Copilot => native::copilot::connect(spec, cwd, client, on_stderr),
            provider::Driver::TangWorker => native::tangworker::connect(spec, cwd, client, on_stderr),
        });
        Self::with_connector_and_live(paths, runtime, connector, externally_live)
    }

    #[cfg(test)]
    fn with_connector(paths: AgentPaths, runtime: tokio::runtime::Handle, connector: Connector) -> Self {
        Self::with_connector_and_live(paths, runtime, connector, &HashSet::new())
    }

    /// 规范化路径用于跨项目会话匹配（Windows 统一反斜杠并忽略大小写，去掉末尾分隔符）。
    fn normalized_project_key(path: &Path) -> String {
        let raw = path.to_string_lossy().replace('\\', "/");
        let trimmed = raw.trim_end_matches('/');
        #[cfg(windows)]
        {
            trimmed.to_ascii_lowercase()
        }
        #[cfg(not(windows))]
        {
            trimmed.to_owned()
        }
    }

    /// 判断持久化会话是否归属于 `project_root`（支持精确匹配或其子目录/worktree）。
    fn task_belongs_to_project(task: &AgentTask, project_root: &Path) -> bool {
        let root_key = Self::normalized_project_key(project_root);
        if root_key.is_empty() {
            return false;
        }
        let matches = |candidate: &Path| {
            let key = Self::normalized_project_key(candidate);
            key == root_key || key.starts_with(&format!("{root_key}/"))
        };
        if let Some(pr) = task.project_root.as_ref() {
            if matches(&pr.0) {
                return true;
            }
        }
        matches(&task.cwd.0)
    }

    fn restore_task_from_file(
        path: PathBuf,
        shared: &Arc<Shared>,
        externally_live: &HashSet<String>,
        filter_project_root: Option<&Path>,
    ) -> Option<Arc<Task>> {
        if path.extension().is_none_or(|e| e != "json") {
            return None;
        }
        match std::fs::read(&path).map_err(|e| e.to_string()).and_then(|b| read_head(&b)) {
            Ok((mut f, entries)) => {
                if let Some(root) = filter_project_root {
                    if !Self::task_belongs_to_project(&f.task, root) {
                        return None;
                    }
                }
                let is_remote_live = externally_live.contains(&f.task.id);
                // The agent process did not survive the restart unless another live worker owns it.
                if !is_remote_live
                    && matches!(f.task.status, AgentStatus::Running | AgentStatus::NeedsInput | AgentStatus::Starting)
                {
                    let was_waiting_for_input = f.task.status == AgentStatus::NeedsInput;
                    let approval_mode = config::approval_fingerprint(&f.task.config);
                    f.task.status = AgentStatus::Ready;
                    f.task.error = None;
                    f.task.unread = true;
                    f.task.interrupted = Some(Box::new(AgentInterrupted {
                        reason: InterruptionReason::UnexpectedExit,
                        at_ms: f.task.updated_ms,
                        was_waiting_for_input,
                        approval_mode,
                        auto_resume_once: false,
                    }));
                }
                if !is_remote_live {
                    f.task.retry = None;
                    f.task.background.clear();
                }
                // What an archived task's agent offered is only a cache, and a long list
                // repeated in every archived task: its next session reports its own.
                if f.task.status == AgentStatus::Archived {
                    f.task.commands = Vec::new();
                }
                Some(Task::restore_saved(f, entries, path, shared.clone()))
            }
            Err(e) => {
                tracing::warn!("skipping agent task {}: {e}", path.display());
                None
            }
        }
    }

    /// 扫描同一 `data_dir/agents/*` 下的兄弟项目目录，将归属于当前 `project_root` 的会话同步载入：
    /// 解决在「工作台模式」（宿主项目 A）为项目 B 发起/导入会话后，切到项目 B 的「编辑器模式」看不到会话的问题。
    fn collect_sibling_project_tasks(
        shared: &Arc<Shared>,
        existing_ids: &HashSet<String>,
        externally_live: &HashSet<String>,
    ) -> Vec<Arc<Task>> {
        if shared.paths.project_root.as_os_str().is_empty() {
            return Vec::new();
        }
        let Some(agents_root) = shared.paths.store_dir.parent() else {
            return Vec::new();
        };
        let own_key = Self::normalized_project_key(&shared.paths.store_dir);
        let mut found = Vec::new();
        for dir_entry in std::fs::read_dir(agents_root).into_iter().flatten().flatten() {
            let dir_path = dir_entry.path();
            if !dir_path.is_dir() || Self::normalized_project_key(&dir_path) == own_key {
                continue;
            }
            // 跳过非会话存储子目录（如 cli 缓存）
            if dir_path.file_name().and_then(|n| n.to_str()) == Some("cli") {
                continue;
            }
            for file in std::fs::read_dir(&dir_path).into_iter().flatten().flatten() {
                let path = file.path();
                if path.extension().is_none_or(|e| e != "json") {
                    continue;
                }
                if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                    if existing_ids.contains(stem) {
                        continue;
                    }
                }
                if let Some(task) =
                    Self::restore_task_from_file(path, shared, externally_live, Some(&shared.paths.project_root))
                {
                    if !existing_ids.contains(&task.id) {
                        found.push(task);
                    }
                }
            }
        }
        found
    }

    fn with_connector_and_live(
        paths: AgentPaths,
        runtime: tokio::runtime::Handle,
        connector: Connector,
        externally_live: &HashSet<String>,
    ) -> Self {
        let known = paths.catalogs.store(&paths.models_file);
        let providers = RwLock::new(paths.provider_specs());
        let shared = Arc::new(Shared {
            paths,
            runtime,
            connector,
            sinks: RwLock::new(HashMap::new()),
            security: RwLock::new(None),
            new_task_approvals: RwLock::new(None),
            repo_trust: RwLock::new(None),
            dispatch_trust: RwLock::new(None),
            scheduled_blocked: RwLock::new(None),
            externally_live_tasks: Mutex::new(externally_live.clone()),
            mcp_session_nonces: Arc::new(Mutex::new(HashMap::new())),
            recovery_settings: RwLock::new(None),
            network_probe_hook: RwLock::new(None),
            network_probe_initial_ms: AtomicU64::new(NETWORK_PROBE_INITIAL_MS),
            network_probe_max_ms: AtomicU64::new(NETWORK_PROBE_MAX_MS),
            instance_id: uuid::Uuid::new_v4().simple().to_string(),
            reconciled: AtomicBool::new(false),
            workspace_roots: RwLock::new(None),
            git_executable: RwLock::new(None),
            git_enabled: RwLock::new(None),
            change_reads: Arc::new(tokio::sync::Semaphore::new(MAX_CHANGE_READS)),
            known,
            providers,
            probes: Mutex::new(HashMap::new()),
            terminal_auth_args: RwLock::new(HashMap::new()),
            copilot_acp_fallback: Mutex::new(HashSet::new()),
            idle_release_ms: AtomicU64::new(IDLE_RELEASE.as_millis() as u64),
            mcp_servers_hook: RwLock::new(None),
            mcp_executable_hook: RwLock::new(None),
            collab_executable_hook: RwLock::new(None),
            collab_settings_hook: RwLock::new(None),
            delegation: delegation::DelegationRegistry::new(),
            skills_policy_hook: RwLock::new(None),
            memory_policy_hook: RwLock::new(None),
            plugins_policy_hook: RwLock::new(None),
            attention_seq: AtomicU64::new(0),
            shutdown_epoch: AtomicU64::new(0),
        });
        shared.paths.catalogs.subscribe(&shared);
        let mut tasks = HashMap::new();
        for file in std::fs::read_dir(&shared.paths.store_dir).into_iter().flatten().flatten() {
            if let Some(task) = Self::restore_task_from_file(file.path(), &shared, externally_live, None) {
                tasks.insert(task.id.clone(), task);
            }
        }
        // 同步扫描兄弟项目目录中归属当前 project_root 的会话（工作台跨项目新建/导入的会话）
        let existing_ids: HashSet<String> = tasks.keys().cloned().collect();
        for task in Self::collect_sibling_project_tasks(&shared, &existing_ids, externally_live) {
            tasks.entry(task.id.clone()).or_insert(task);
        }
        Self { shared, tasks: RwLock::new(tasks) }
    }

    /// 增量同步兄弟项目存储目录中新创建的归属当前项目的会话（工作台与编辑器双窗口并发时实时可见）。
    pub fn sync_sibling_tasks(&self) {
        let roots = [self.shared.paths.project_root.clone()];
        self.sync_tasks_for_roots(&roots);
    }

    /// 增量同步 `data_dir/agents/*` 下归属于任意 `roots` 项目的会话，
    /// 让工作台模式（纳管多个项目）与各项目的编辑器窗口双向共享同一套会话列表与历史记录。
    pub fn sync_tasks_for_roots(&self, roots: &[PathBuf]) {
        if roots.is_empty() {
            return;
        }
        let Some(agents_root) = self.shared.paths.store_dir.parent() else {
            return;
        };
        let existing_ids: HashSet<String> = self.tasks.read().keys().cloned().collect();
        let externally_live = self.shared.externally_live_tasks.lock().clone();
        let own_key = Self::normalized_project_key(&self.shared.paths.store_dir);
        let mut added = Vec::new();
        for dir_entry in std::fs::read_dir(agents_root).into_iter().flatten().flatten() {
            let dir_path = dir_entry.path();
            if !dir_path.is_dir() || Self::normalized_project_key(&dir_path) == own_key {
                continue;
            }
            if dir_path.file_name().and_then(|n| n.to_str()) == Some("cli") {
                continue;
            }
            for file in std::fs::read_dir(&dir_path).into_iter().flatten().flatten() {
                let path = file.path();
                if path.extension().is_none_or(|e| e != "json") {
                    continue;
                }
                if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                    if existing_ids.contains(stem) {
                        continue;
                    }
                }
                if let Some(task) = Self::restore_task_from_file(path, &self.shared, &externally_live, None) {
                    if !existing_ids.contains(&task.id) {
                        let snap = task.state.lock().snapshot();
                        if roots.iter().any(|r| Self::task_belongs_to_project(&snap, r)) {
                            added.push(task);
                        }
                    }
                }
            }
        }
        if added.is_empty() {
            return;
        }
        let mut tasks = self.tasks.write();
        for task in added {
            tasks.entry(task.id.clone()).or_insert(task);
        }
    }

    /// Routes events to `sink`, replacing only the sink `subscriber` (a view of the project) had;
    /// returns every task.
    pub fn subscribe_as(&self, subscriber: &str, sink: AgentSink) -> Vec<AgentTask> {
        self.sync_sibling_tasks();
        self.shared.sinks.write().insert(subscriber.to_owned(), sink);
        let mut tasks: Vec<AgentTask> = self.tasks.read().values().map(|t| t.state.lock().snapshot()).collect();
        tasks.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
        tasks
    }

    /// 返回当前窗口 AgentManager 中的全部会话快照（按最近更新时间倒序），供多项目工作台聚合展示。
    pub fn list_tasks(&self) -> Vec<AgentTask> {
        self.sync_sibling_tasks();
        let mut tasks: Vec<AgentTask> = self.tasks.read().values().map(|t| t.state.lock().snapshot()).collect();
        tasks.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
        tasks
    }

    /// A closed view releases its sink, never the task or its agent process.
    pub fn unsubscribe(&self, subscriber: &str) {
        self.shared.sinks.write().remove(subscriber);
    }

    pub fn has_live_work(&self) -> bool {
        self.tasks.read().values().any(|task| {
            let state = task.state.lock();
            state.busy
                || !state.background_tasks.is_empty()
                || matches!(state.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput)
        })
    }

    /// Sets the callback used to read the active command execution security policy.
    pub fn set_security_hook(&self, hook: SecurityHook) {
        *self.shared.security.write() = Some(hook);
    }

    /// Sets the callback that reads which approvals new tasks start with.
    pub fn set_new_task_approvals_hook(&self, hook: NewTaskApprovalsHook) {
        *self.shared.new_task_approvals.write() = Some(hook);
    }

    /// Sets the callback that verifies whether a canonical Git repository root is trusted
    /// before creating a worktree in it.
    pub fn set_repo_trust_hook(&self, hook: RepoTrustHook) {
        *self.shared.repo_trust.write() = Some(hook);
    }

    /// Sets the callback that re-checks persisted trust right before dispatching a scheduled turn.
    pub fn set_dispatch_trust_hook(&self, hook: DispatchTrustHook) {
        *self.shared.dispatch_trust.write() = Some(hook);
    }

    /// Sets the callback invoked when a queued scheduled turn is blocked at dispatch time.
    pub fn set_scheduled_blocked_hook(&self, hook: ScheduledBlockedHook) {
        *self.shared.scheduled_blocked.write() = Some(hook);
    }

    /// Sets the callback that reads session recovery and transient network retry settings.
    pub fn set_recovery_settings_hook(&self, hook: RecoverySettingsHook) {
        *self.shared.recovery_settings.write() = Some(hook);
    }

    /// Unique identifier for this `AgentManager` process incarnation.
    pub fn instance_id(&self) -> &str {
        &self.shared.instance_id
    }

    /// Sets the callback that lists the workspace roots offered to agents besides a task's own.
    pub fn set_workspace_roots_hook(&self, hook: WorkspaceRootsHook) {
        *self.shared.workspace_roots.write() = Some(hook);
    }

    /// Sets the callback that reads the project's git executable.
    pub fn set_git_executable_hook(&self, hook: GitExecutableHook) {
        *self.shared.git_executable.write() = Some(hook);
    }

    /// Sets the callback that tells whether Git integration is on; off, tasks run no git.
    pub fn set_git_enabled_hook(&self, hook: GitEnabledHook) {
        *self.shared.git_enabled.write() = Some(hook);
    }

    /// Directory holding linked Git worktrees created for agent tasks of this project.
    pub fn worktrees_dir(&self) -> &Path {
        &self.shared.paths.worktrees_dir
    }

    /// Structured preflight checks for the Agent SDK page (no network).
    pub fn agent_preflight(&self, id: &str) -> preflight::PreflightResult {
        preflight::run(&self.shared.paths, id)
    }

    /// A redacted PATH / tool / environment report for the Diagnostics dialog.
    pub fn agent_diagnostics(&self, id: Option<&str>) -> preflight::AgentDiagnosticsReport {
        preflight::diagnostics(&self.shared.paths, id)
    }

    /// The agent's global instructions file and its current content.
    pub fn agent_system_instructions(&self, id: &str) -> system_instructions::SystemInstructions {
        system_instructions::load(&self.shared.paths, id)
    }

    /// Writes the agent's global instructions file (empty content removes it).
    pub fn save_agent_system_instructions(&self, id: &str, content: &str) -> IdeResult<()> {
        system_instructions::save(&self.shared.paths, id, content)
    }

    /// Reads the vendor configuration keys its panel edits (Codex/Claude/OpenCode/Gemini).
    pub fn agent_config(&self, id: &str) -> IdeResult<agent_config::AgentConfigFile> {
        agent_config::read(&self.shared.paths, id)
    }

    /// Writes only the panel keys, preserving every other key in the vendor file.
    pub fn save_agent_config(&self, id: &str, values: &std::collections::BTreeMap<String, String>) -> IdeResult<()> {
        agent_config::write(&self.shared.paths, id, values)
    }

    /// Writes the raw configuration file content after syntax validation.
    pub fn save_agent_config_raw(&self, id: &str, raw: &str) -> IdeResult<()> {
        agent_config::write_raw(&self.shared.paths, id, raw)
    }

    /// Probes cached credentials / env vars to report auth status for the agent panel.
    pub fn agent_auth_status(&self, id: &str) -> agent_config::AgentAuthStatus {
        agent_config::auth_status(&self.shared.paths, id)
    }

    /// Stops any live sessions for `id` and clears its cached sign-in credentials.
    pub fn agent_sign_out(&self, id: &str) -> IdeResult<()> {
        let canonical = catalog::canonical_id(id);
        let running: Vec<Arc<Task>> = self
            .tasks
            .read()
            .values()
            .filter(|t| catalog::canonical_id(&t.state.lock().task.provider) == canonical)
            .cloned()
            .collect();
        for task in running {
            task.kill();
        }
        agent_config::sign_out(&self.shared.paths, canonical)
    }

    /// The agents (custom ones re-read), whether each is installed, and what they offered last time.
    pub fn providers(&self) -> Vec<AgentProvider> {
        let specs = self.shared.paths.provider_specs();
        let in_use: std::collections::HashSet<String> =
            self.tasks.read().values().map(|t| t.state.lock().task.provider.clone()).collect();
        let terminal_auth = self.shared.terminal_auth_args.read();
        let filtered: Vec<_> = specs.iter().filter(|p| !provider::is_unlisted(p) || in_use.contains(&p.id)).collect();
        // 并发探测 29 个内置智能体安装状态，将 Windows 上冷启动耗时从 ~4s 压缩到 ~150ms
        let described: Vec<_> = std::thread::scope(|s| {
            let handles: Vec<_> = filtered.iter().map(|p| s.spawn(move || provider::describe(p))).collect();
            handles.into_iter().map(|h| h.join().expect("provider describe thread")).collect()
        });
        let list = filtered
            .into_iter()
            .zip(described)
            .map(|(p, mut info)| {
                if !info.installed
                    && !info.command_overridden
                    && info.can_check_cli_update
                    && let Some(pkg) = cli_update::package(&p.id)
                {
                    info.cli_install_command =
                        cli_update::install_command(&p.id, &self.shared.paths.cli_dir.join(&p.id), pkg);
                }
                info.can_sign_in =
                    p.can_sign_in(&self.shared.paths.project_root, terminal_auth.get(&p.id).map(Vec::as_slice));
                let catalog = self.shared.paths.catalogs.cached(&self.shared, &p.id);
                info.config = self.shared.config_for_new_task(catalog.config, &p.id);
                info.thought_levels = self.shared.thought_levels_for_new_task(catalog.thought_levels, &p.id);
                info.commands = self.shared.known_commands(&p.id);
                info
            })
            .collect();
        drop(terminal_auth);
        let mut prev = self.shared.providers.write();
        let mut probes = self.shared.probes.lock();
        probes.retain(|id, _| {
            let old = prev.iter().find(|p| &p.id == id);
            let new = specs.iter().find(|p| &p.id == id);
            matches!((old, new), (Some(a), Some(b)) if a.executable() == b.executable() && a.args == b.args && a.env == b.env)
        });
        *prev = specs.clone();
        drop(probes);
        drop(prev);
        list
    }

    /// Resolves the interactive sign-in command for agent `id`.
    pub fn login_launch(&self, id: &str) -> IdeResult<LoginLaunch> {
        let id = crate::catalog::canonical_id(id);
        let specs = self.shared.paths.provider_specs();
        let spec = specs
            .into_iter()
            .find(|p| p.id == id)
            .ok_or_else(|| IdeError::not_found(format!("unknown agent '{id}'")))?;
        let terminal_args = self.shared.terminal_auth_args.read().get(id).cloned();
        let launch = spec.login_launch(&self.shared.paths.project_root, terminal_args.as_deref()).ok_or_else(|| {
            IdeError::unavailable(format!("{} cannot be signed in directly from OpenIDEA", spec.name))
        })?;
        self.shared.paths.catalogs.clear_failed_cooldown(&self.shared, id);
        Ok(launch)
    }

    /// Queries Copilot's default CLI sign-in status alongside authenticated `gh` accounts.
    pub async fn copilot_auth_status(&self) -> CopilotAuthStatus {
        let spec = self.shared.paths.provider_specs().into_iter().find(|p| p.id == "copilot");
        let status = copilot_auth_status_for(spec, &self.shared.paths.project_root).await;
        if status.authenticated || !status.gh_accounts.is_empty() {
            self.shared.paths.catalogs.clear_failed_cooldown(&self.shared, "copilot");
        }
        status
    }

    /// Overrides built-in `id`'s command with `command` (the driver and arguments stay
    /// the built-in's) through its agent file, or returns it to auto-detection with `None`.
    pub fn set_builtin_command(&self, id: &str, command: Option<String>) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::set_builtin_command(&dir, self.shared.env_secrets(), id, command.as_deref())
    }

    /// Sets the extra arguments of a directly launched built-in ACP agent; empty resets them.
    pub fn set_builtin_additional_args(&self, id: &str, args: Vec<String>) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.as_deref() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::set_builtin_additional_args(dir, self.shared.env_secrets(), id, args)
    }

    /// Sets the environment variables built-in `id` starts with; empty clears them.
    pub fn set_builtin_env(&self, id: &str, env: std::collections::BTreeMap<String, String>) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::set_builtin_env(&dir, self.shared.env_secrets(), id, env)?;
        self.shared.paths.catalogs.evict_if_idle(&self.shared, id);
        Ok(())
    }

    /// Saves a new custom ACP agent through its agent file.
    pub fn save_custom_agent(&self, input: CustomAgentInput) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::save_custom(&dir, self.shared.env_secrets(), &input)
    }

    /// Removes a custom agent's file (registry installs go through `registry_remove`).
    pub fn remove_custom_agent(&self, id: &str) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::remove_custom(&dir, self.shared.env_secrets(), id)
    }

    /// Imports a JetBrains `acp.json` file's `agent_servers` entries as custom agents.
    pub fn import_acp_agents(&self, text: &str) -> IdeResult<Vec<AcpImportOutcome>> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::import_acp(&dir, self.shared.env_secrets(), text)
    }

    /// Re-reads configured/installed agents, drops cached probes, and notifies subscribers.
    pub fn reload_providers(&self) {
        let specs = self.shared.paths.provider_specs();
        *self.shared.providers.write() = specs;
        self.shared.probes.lock().clear();
        self.shared.copilot_acp_fallback.lock().clear();
        self.shared.emit(AgentEvent::Providers);
    }

    /// Provides the user and workspace MCP servers configured in settings.
    pub fn set_mcp_servers_hook(&self, hook: Box<McpServersFn>) {
        *self.shared.mcp_servers_hook.write() = Some(Arc::from(hook));
    }

    /// Provides the executable of the running built-in MCP server for this host.
    pub fn set_mcp_executable_hook(&self, hook: Box<McpExecutableFn>) {
        *self.shared.mcp_executable_hook.write() = Some(Arc::from(hook));
    }

    /// Provides the executable for the per-session collaboration MCP bridge (`--collab`).
    pub fn set_collab_executable_hook(&self, hook: Box<McpExecutableFn>) {
        *self.shared.collab_executable_hook.write() = Some(Arc::from(hook));
    }

    /// Provides dynamic collaboration & delegation settings (`[agents.collab]`).
    pub fn set_collab_settings_hook(&self, hook: CollabSettingsHook) {
        *self.shared.collab_settings_hook.write() = Some(hook);
    }

    /// Returns a snapshot of the active collaboration & delegation settings.
    pub fn collab_settings(&self) -> ide_core::settings::AgentCollabSettings {
        self.shared.collab_settings()
    }

    /// Provides the user and workspace skill policies and the workspace's trust.
    pub fn set_skills_policy_hook(&self, hook: Box<SkillsPolicyFn>) {
        *self.shared.skills_policy_hook.write() = Some(Arc::from(hook));
    }

    /// Provides the user and workspace memory policies and the workspace's trust.
    pub fn set_memory_policy_hook(&self, hook: Box<MemoryPolicyFn>) {
        *self.shared.memory_policy_hook.write() = Some(Arc::from(hook));
    }

    /// Provides the user and workspace agent plugin policies and the workspace's trust.
    pub fn set_plugins_policy_hook(&self, hook: Box<PluginsPolicyFn>) {
        *self.shared.plugins_policy_hook.write() = Some(Arc::from(hook));
    }

    /// The slash commands to complete for `provider`, in `task`'s directory or (without one)
    /// in the project: what the agent offered last time there, unadvertised builtins,
    /// for Claude Code the skills and custom commands on disk it has not listed (for
    /// Hermes, its profile's skills), and the skills hub's active skills for every agent.
    pub async fn commands(&self, provider: &str, task: Option<&str>) -> IdeResult<Vec<AgentCommand>> {
        let (provider, offered, cwd) = match task {
            Some(id) => {
                let task = self.task(id)?;
                let s = task.state.lock();
                // A task without a session's list yet (archived, or just unarchived) offers
                // what its agent offered last time in the project.
                let offered = if s.task.commands.is_empty() {
                    self.shared.known_commands(&s.task.provider)
                } else {
                    s.task.commands.clone()
                };
                (s.task.provider.clone(), offered, s.task.cwd.0.clone())
            }
            None => (provider.to_owned(), self.shared.known_commands(provider), self.shared.paths.project_root.clone()),
        };
        // Commands the agent implements itself and never lists (its CLI builtins):
        // merged without duplicating what `availableCommands` or the disk offer.
        let mut offered = offered;
        if task.is_none()
            && let Some(spec) = self.shared.paths.provider_specs().into_iter().find(|spec| spec.id == provider)
        {
            let (_, flight) = self.shared.paths.catalogs.request(&self.shared, spec, false, None);
            if let Some(mut ready) = flight {
                while !*ready.borrow_and_update() {
                    if ready.changed().await.is_err() {
                        break;
                    }
                }
            }
            offered = self.shared.known_commands(&provider);
        }
        for command in builtin_commands(&provider) {
            if !offered.iter().any(|c| c.name == command.name) {
                offered.push(command);
            }
        }
        let home = self.shared.paths.home_dir.clone();
        if provider == "hermes" || provider.starts_with("hermes-") {
            let hermes_home = home.clone();
            let hermes_provider = provider.clone();
            let found = blocking(move || {
                let profile =
                    hermes::root(hermes_home.as_deref()).and_then(|root| hermes::profile_home(&root, &hermes_provider));
                Ok(profile.map(|p| skills::hermes(&p)).unwrap_or_default())
            })
            .await?;
            offered = skills::merge(offered, found);
        } else if provider == "claude" || provider == "claude-acp" {
            let claude_cwd = cwd.clone();
            let found = blocking(move || Ok(skills::discover(&claude_cwd, home.as_deref()))).await?;
            offered = skills::merge(offered, found);
        }
        // The hub's active skills complete on every agent; its `off` ones drop out here
        // (including entries `offered` already held), which is all the enforcement an ACP agent gets.
        let holder = self.task_for_commands(&provider, task);
        let states = match holder {
            Some(holder) => holder.skill_states().await,
            None => {
                let (policy, root, plug_policy) = {
                    let shared = &self.shared;
                    let policy = shared.skills_policy_hook.read().as_ref().map(|hook| hook()).unwrap_or_default();
                    let plug_policy = shared.plugins_policy_hook.read().as_ref().map(|hook| hook()).unwrap_or_default();
                    (policy, shared.paths.project_root.clone(), plug_policy)
                };
                let roots = if policy.workspace_roots.is_empty() { vec![root] } else { policy.workspace_roots };
                let plugin_dirs = policy.plugin_dirs;
                let home = self.shared.paths.home_dir.clone();
                let cmd_provider = provider.clone();
                blocking(move || {
                    let mut p_pol = plug_policy;
                    if p_pol.workspace_roots.is_empty() {
                        p_pol.workspace_roots = roots.clone();
                    }
                    let p_states =
                        plugins::resolve_plugins(plugins::discover_plugins(&roots, home.as_deref()), &p_pol, None);
                    let projected = plugins::projected_skill_roots(&p_states, Some(&cmd_provider));
                    Ok(skills::resolve(
                        skills::discover_skills_with_agent_plugins(&roots, home.as_deref(), &plugin_dirs, &projected),
                        None,
                        &policy.workspace,
                        &policy.user,
                        policy.workspace_trusted,
                    ))
                })
                .await
                .unwrap_or_default()
            }
        };
        Ok(skills::menu_commands(offered, &states))
    }

    /// The task to resolve skills for, when the commands are for one and its provider matches.
    fn task_for_commands(&self, provider: &str, task: Option<&str>) -> Option<Arc<Task>> {
        let task = self.task(task?).ok()?;
        let matches = task.state.lock().task.provider == provider;
        matches.then_some(task)
    }

    fn task(&self, id: &str) -> IdeResult<Arc<Task>> {
        if let Some(task) = self.tasks.read().get(id).cloned() {
            return Ok(task);
        }
        // 兜底按需从同级项目/Worktree 的会话存储目录加载（修复跨窗口/Worktree 导入会话无法打开、归档或删除）
        if let Some(task) = self.load_task_from_sibling_stores(id) {
            return Ok(task);
        }
        Err(IdeError::not_found(format!("no agent task {id}")))
    }

    /// 按需在 `<agents_root>/*/<id>.json` 中定位并恢复尚未同步进当前 `AgentManager` 的会话。
    fn load_task_from_sibling_stores(&self, id: &str) -> Option<Arc<Task>> {
        // 防路径穿越：合法任务 ID 不得包含路径分隔符或 `..`
        if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
            return None;
        }
        let agents_root = self.shared.paths.store_dir.parent()?;
        let file_name = format!("{id}.json");
        let externally_live = self.shared.externally_live_tasks.lock().clone();
        for dir_entry in std::fs::read_dir(agents_root).into_iter().flatten().flatten() {
            let dir_path = dir_entry.path();
            if !dir_path.is_dir() || dir_path.file_name().and_then(|n| n.to_str()) == Some("cli") {
                continue;
            }
            let candidate = dir_path.join(&file_name);
            if !candidate.is_file() {
                continue;
            }
            if let Some(task) = Self::restore_task_from_file(candidate, &self.shared, &externally_live, None) {
                let mut tasks = self.tasks.write();
                let entry = tasks.entry(task.id.clone()).or_insert(task);
                return Some(entry.clone());
            }
        }
        None
    }

    /// The entries of the task's conversation, or of its subagent `subagent`'s. A task that
    /// holds a recorded session without its history starts loading it.
    pub fn entries(&self, id: &str, subagent: Option<String>) -> IdeResult<Vec<AgentEntry>> {
        let task = self.task(id)?;
        if subagent.is_none() && task.awaits_recorded_history() {
            task.load_recorded_session(self.shared.shutdown_epoch());
        }
        let s = task.state.lock();
        let timeline =
            s.history.conversation.timeline(&subagent).ok_or_else(|| IdeError::not_found("no such subagent"))?;
        Ok(timeline.entries.clone())
    }

    /// Reads up to `limit` user turns (default 120) ending before `before_turn` (or the tail when `None`).
    pub fn entries_page(
        &self,
        id: &str,
        subagent: Option<String>,
        before_turn: Option<u32>,
        limit: Option<u32>,
    ) -> IdeResult<AgentEntriesPage> {
        let task = self.task(id)?;
        if subagent.is_none() && task.awaits_recorded_history() {
            task.load_recorded_session(self.shared.shutdown_epoch());
        }
        let s = task.state.lock();
        let timeline =
            s.history.conversation.timeline(&subagent).ok_or_else(|| IdeError::not_found("no such subagent"))?;
        let entries = &timeline.entries;
        let starts = turn_starts(entries);
        let total_turns = starts.len() as u32;
        if starts.is_empty() {
            return Ok(AgentEntriesPage { entries: entries.clone(), total_turns: 0, start_turn: 0, has_more: false });
        }
        let page_turns = limit.unwrap_or(120).clamp(1, 500) as usize;
        let end_turn = before_turn.map_or(starts.len(), |n| (n as usize).min(starts.len()));
        let start_turn = end_turn.saturating_sub(page_turns);
        let from_idx = if start_turn == 0 { 0 } else { starts[start_turn] };
        let to_idx = if end_turn >= starts.len() { entries.len() } else { starts[end_turn] };
        let mut slice = entries[from_idx..to_idx].to_vec();
        // 长会话仅加载尾部页时，若最新的 `AgentEntry::Plan` 位于更早的轮次（因 `upsert_plan`
        // 原地更新首次插入位置），则把该 Plan 附带在尾部页头部，确保右侧进度栏始终可见。
        if before_turn.is_none()
            && from_idx > 0
            && !slice.iter().any(|e| matches!(e, AgentEntry::Plan { .. }))
            && let Some(plan) = entries[..from_idx].iter().rev().find(|e| matches!(e, AgentEntry::Plan { .. }))
        {
            slice.insert(0, plan.clone());
        }
        Ok(AgentEntriesPage { entries: slice, total_turns, start_turn: start_turn as u32, has_more: start_turn > 0 })
    }

    /// Session ids the tasks already hold (native drivers reuse the CLI's own id).
    fn imported_session_ids(&self) -> HashSet<String> {
        self.tasks.read().values().filter_map(|t| t.state.lock().session_id.clone()).collect()
    }

    /// Sessions of this project on this machine that no task holds yet, newest first. Reads
    /// transcripts from disk: call it off the UI and command threads.
    pub fn external_sessions(&self) -> Vec<ExternalSession> {
        let root = self.shared.paths.project_root.clone();
        self.external_sessions_for_root(&root)
    }

    /// 扫描指定项目或 Git Worktree 根目录下的外部 CLI 历史会话（Claude / Codex / Copilot），
    /// 供 TangWorks 多项目工作台在单个窗口内聚合展示全部项目的对话历史。
    pub fn external_sessions_for_root(&self, root: &Path) -> Vec<ExternalSession> {
        let key = root.to_path_buf();
        self.external_sessions_for_roots(std::slice::from_ref(&key)).remove(&key).unwrap_or_default()
    }

    /// 批量扫描多个项目/Git Worktree 的外部 CLI 历史会话：
    /// Codex 与 Copilot 仅遍历磁盘一次并复用文件 mtime 缓存，大幅消除工作台左侧树加载卡顿。
    pub fn external_sessions_for_roots(&self, roots: &[PathBuf]) -> HashMap<PathBuf, Vec<ExternalSession>> {
        let mut by_root: HashMap<PathBuf, Vec<ExternalSession>> =
            roots.iter().map(|r| (r.clone(), Vec::new())).collect();
        if roots.is_empty() {
            return by_root;
        }

        if let Some(spec) = self.shared.spec("claude")
            && let Some(dir) = native::claude::cli::config_dir(&spec.env)
        {
            for root in roots {
                if let Some(list) = by_root.get_mut(root) {
                    list.extend(external::claude_sessions(&dir, root));
                }
            }
        }

        let home = self.shared.paths.home_dir.clone().or_else(home_dir);
        if let Some(home) = home.as_deref() {
            for (root, sessions) in external::codex_sessions_for_roots(&home.join(".codex"), roots) {
                if let Some(list) = by_root.get_mut(&root) {
                    list.extend(sessions);
                }
            }
            for (root, sessions) in external::antigravity_sessions_for_roots(home, roots) {
                if let Some(list) = by_root.get_mut(&root) {
                    list.extend(sessions);
                }
            }
            for (root, sessions) in external::gemini_sessions_for_roots(home, roots) {
                if let Some(list) = by_root.get_mut(&root) {
                    list.extend(sessions);
                }
            }
        }

        if let Some(spec) = self.shared.spec("copilot")
            && let Some(dir) = native::copilot::config_dir(&spec.env, home.as_deref())
        {
            for (root, sessions) in external::copilot_sessions_for_roots(&dir, home.as_deref(), roots) {
                if let Some(list) = by_root.get_mut(&root) {
                    list.extend(sessions);
                }
            }
        }

        let known = self.imported_session_ids();
        for list in by_root.values_mut() {
            list.retain(|s| !known.contains(&s.session_id));
            list.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
        }
        by_root
    }

    /// 全盘扫描本机所有已支持的外部 CLI 历史会话（对齐 Codeg `scan_importable_sessions`，不限于当前工作台已添加目录），
    /// 返回 `(sessions, already_imported_ids)` 供导入面板按目录归组并标记已导入状态。
    pub fn scan_all_external_sessions(&self) -> (Vec<ExternalSession>, std::collections::HashSet<String>) {
        let home = self.shared.paths.home_dir.clone().or_else(home_dir);
        let claude_dir = self.shared.spec("claude").and_then(|spec| native::claude::cli::config_dir(&spec.env));
        let codex_dir = home.as_deref().map(|h| h.join(".codex"));
        let copilot_dir =
            self.shared.spec("copilot").and_then(|spec| native::copilot::config_dir(&spec.env, home.as_deref()));
        let sessions = external::scan_all_local_sessions(
            claude_dir.as_deref(),
            codex_dir.as_deref(),
            copilot_dir.as_deref(),
            home.as_deref(),
        );
        let imported = self.imported_session_ids();
        (sessions, imported)
    }

    /// Imports an external session as a task, loading it in the background to show its history (#312).
    pub fn import_session(&self, provider: &str, session_id: &str) -> IdeResult<AgentTask> {
        let root = self.shared.paths.project_root.clone();
        self.import_session_for_root(provider, session_id, &root)
    }

    /// 从任意工作台项目或 Git Worktree 导入外部 CLI 会话到当前窗口并发继续对话。
    pub fn import_session_for_root(
        &self,
        provider: &str,
        session_id: &str,
        target_root: &Path,
    ) -> IdeResult<AgentTask> {
        if !matches!(provider, "claude" | "codex" | "copilot" | "antigravity" | "gemini") {
            return Err(IdeError::invalid(format!("cannot import {provider} sessions")));
        }
        let spec = self.shared.spec(provider).ok_or_else(|| IdeError::invalid(format!("unknown agent {provider}")))?;
        if self.imported_session_ids().contains(session_id) {
            return Err(IdeError::invalid("that session is already a task"));
        }
        // 优先按目标目录查找；若 macOS 符号链接/大小写差异导致目录名转义不一致，回退到全盘扫描按 (provider, session_id) 精确匹配
        let found = self
            .external_sessions_for_root(target_root)
            .into_iter()
            .find(|s| s.provider == provider && s.session_id == session_id)
            .or_else(|| {
                self.scan_all_external_sessions()
                    .0
                    .into_iter()
                    .find(|s| s.provider == provider && s.session_id == session_id)
            })
            .ok_or_else(|| IdeError::not_found(format!("unknown {provider} session {session_id}")))?;
        let root = target_root.to_path_buf();
        let cwd = found.cwd.map(PathBuf::from).filter(|p| p.is_absolute()).unwrap_or_else(|| root.clone());
        let config = self.shared.known_config(&spec.id);
        let now = now_ms();
        let id = uuid::Uuid::new_v4().simple().to_string();
        let task = AgentTask {
            project_root: Some(IpcPath(root)),
            id,
            title: found.title,
            provider: spec.id.clone(),
            model: model_of(&config),
            status: AgentStatus::Ready,
            isolation: Isolation::Local,
            cwd: IpcPath(cwd),
            branch: None,
            base: None,
            base_commit: None,
            error: None,
            created_ms: now,
            updated_ms: now,
            config,
            commands: self.shared.known_commands(&spec.id),
            usage: None,
            queue: Vec::new(),
            capabilities: self.shared.probes.lock().get(&spec.id).map(|p| p.capabilities).unwrap_or_default(),
            resets_ms: None,
            retry: None,
            background: Box::default(),
            mcp_overrides: BTreeMap::new(),
            skill_overrides: BTreeMap::new(),
            memory_overrides: None,
            stats: Box::default(),
            interrupted: None,
            unread: false,
            recovery_window_mins: None,
            automation: None,
            parent_task_id: None,
            relation: TaskRelation::Standalone,
            parent_tool_use_id: None,
            delegation_call_id: None,
            delegation_depth: 0,
            feedback: Box::default(),
            tags: Vec::new(),
            deleted_ms: None,
            acp_connected: false,
            team: None,
        };
        let entries = if provider == "antigravity" {
            self.shared
                .paths
                .home_dir
                .clone()
                .or_else(home_dir)
                .map(|home| antigravity_history::history_entries(&home, session_id))
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let file = TaskFile {
            task: task.clone(),
            session_id: Some(session_id.to_owned()),
            entries,
            wanted: Vec::new(),
            pending_model: None,
            pending_switch: None,
            before: BTreeMap::new(),
            saved: None,
            touched: Some(BTreeSet::new()),
            turn: None,
            turns: Vec::new(),
            subagents: Vec::new(),
            pending_rollback: 0,
            title_renamed: true,
            ephemeral: false,
            pending_native_fork: None,
        };
        let handle = Task::restore(file, self.shared.clone());
        let epoch = {
            let mut tasks = self.tasks.write();
            let epoch = self.shared.shutdown_epoch();
            tasks.insert(task.id.clone(), handle.clone());
            epoch
        };
        handle.emit_task();
        handle.persist();
        // Antigravity does not replay `session/load`; its turns are already read from the
        // conversation DB above. Opening it here would only spin a process and fail.
        if provider != "antigravity" {
            handle.load_recorded_session(epoch);
        }
        Ok(task)
    }

    /// Forks a recorded external session into a new task: its first turn continues the
    /// recording as the agent's own fork, under an id the host chooses. The session must
    /// belong to this project and have been recorded in `cwd`.
    pub fn fork_session(&self, provider: &str, session_id: &str, cwd: &Path) -> IdeResult<AgentTask> {
        if !RECORDED_SESSION_AGENTS.contains(&provider) {
            return Err(IdeError::invalid(format!("cannot fork {provider} sessions")));
        }
        if !canonical_uuid(session_id) {
            return Err(IdeError::invalid("the recorded session has no canonical id"));
        }
        let spec = self.shared.spec(provider).ok_or_else(|| IdeError::invalid(format!("unknown agent {provider}")))?;
        if self.imported_session_ids().contains(session_id) {
            return Err(IdeError::invalid("that session is already a task"));
        }
        let found = self
            .external_sessions()
            .into_iter()
            .find(|s| s.provider == provider && s.session_id == session_id)
            .ok_or_else(|| IdeError::not_found(format!("unknown {provider} session {session_id}")))?;
        let recorded = found
            .cwd
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or_else(|| IdeError::invalid("the recorded session has no working directory"))?;
        let canonical = |p: &Path| dunce::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        if canonical(cwd) != canonical(&recorded) {
            return Err(IdeError::invalid("the session was recorded in another directory"));
        }
        let root = self.shared.paths.project_root.clone();
        let config = self.shared.known_config(&spec.id);
        let now = now_ms();
        let id = uuid::Uuid::new_v4().simple().to_string();
        // The host names the fork's session id for claude; codex and Copilot assign their own.
        let target = (provider == "claude").then(|| uuid::Uuid::new_v4().to_string());
        let task = AgentTask {
            project_root: Some(IpcPath(root)),
            id,
            title: found.title,
            provider: spec.id.clone(),
            model: model_of(&config),
            status: AgentStatus::Ready,
            isolation: Isolation::Local,
            cwd: IpcPath(recorded),
            branch: None,
            base: None,
            base_commit: None,
            error: None,
            created_ms: now,
            updated_ms: now,
            config,
            commands: self.shared.known_commands(&spec.id),
            usage: None,
            queue: Vec::new(),
            capabilities: self.shared.probes.lock().get(&spec.id).map(|p| p.capabilities).unwrap_or_default(),
            resets_ms: None,
            retry: None,
            background: Box::default(),
            mcp_overrides: BTreeMap::new(),
            skill_overrides: BTreeMap::new(),
            memory_overrides: None,
            stats: Box::default(),
            interrupted: None,
            unread: false,
            recovery_window_mins: None,
            automation: None,
            parent_task_id: None,
            relation: TaskRelation::Standalone,
            parent_tool_use_id: None,
            delegation_call_id: None,
            delegation_depth: 0,
            feedback: Box::default(),
            tags: Vec::new(),
            deleted_ms: None,
            acp_connected: false,
            team: None,
        };
        let file = TaskFile {
            task: task.clone(),
            session_id: target.clone(),
            entries: Vec::new(),
            wanted: Vec::new(),
            pending_model: None,
            pending_switch: None,
            before: BTreeMap::new(),
            saved: None,
            touched: Some(BTreeSet::new()),
            turn: None,
            turns: Vec::new(),
            subagents: Vec::new(),
            pending_rollback: 0,
            title_renamed: true,
            ephemeral: false,
            pending_native_fork: Some(ForkStart { source: session_id.to_owned(), target }),
        };
        let handle = Task::restore(file, self.shared.clone());
        let epoch = {
            let mut tasks = self.tasks.write();
            let epoch = self.shared.shutdown_epoch();
            tasks.insert(task.id.clone(), handle.clone());
            epoch
        };
        handle.emit_task();
        handle.persist();
        handle.load_recorded_session(epoch);
        Ok(task)
    }

    /// Creates the task (and its worktree) and sends `req.prompt` as its first message, unless
    /// `req.idle`.
    pub async fn create(&self, req: NewAgentTask) -> IdeResult<AgentTask> {
        self.create_with_meta(req, None, None, None).await
    }

    /// Creates an automated task with an explicit display title and [`automation::AgentTaskAutomation`] provenance.
    pub async fn create_automated(
        &self,
        req: NewAgentTask,
        title: String,
        automation: automation::AgentTaskAutomation,
    ) -> IdeResult<AgentTask> {
        self.create_with_meta(req, Some(title), Some(automation), None).await
    }

    async fn create_with_meta(
        &self,
        req: NewAgentTask,
        explicit_title: Option<String>,
        automation_meta: Option<automation::AgentTaskAutomation>,
        child_meta: Option<ChildTaskMeta>,
    ) -> IdeResult<AgentTask> {
        let spec = self
            .shared
            .spec(&req.provider)
            .ok_or_else(|| IdeError::invalid(format!("unknown agent {}", req.provider)))?;
        let prompt = clean(req.prompt).ok_or_else(|| IdeError::invalid("describe the task first"))?;
        let custom_title = explicit_title.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        let title_renamed = custom_title.is_some();
        let title = custom_title.unwrap_or_else(|| title_of(&prompt));
        let root = req.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone());
        let project_root = Some(IpcPath(root.clone()));
        let id = uuid::Uuid::new_v4().simple().to_string();
        let (cwd, branch, base, base_commit, before) = if let Some(explicit_cwd) =
            child_meta.as_ref().and_then(|c| c.cwd_override.clone())
        {
            let r = explicit_cwd.clone();
            let (head, before) = if git_enabled(&self.shared) {
                vcs(&self.shared, move || Ok((worktree::head_of(&r).ok(), worktree::snapshot(&r).unwrap_or_default())))
                    .await?
            } else {
                (None, BTreeMap::new())
            };
            let (base, commit) = head.unzip();
            (explicit_cwd, None, base, commit, before)
        } else {
            match req.isolation {
                Isolation::Worktree => {
                    if !git_enabled(&self.shared) {
                        return Err(IdeError::invalid(
                            "worktrees need Git, which is disabled: run the task in the local checkout",
                        ));
                    }
                    // The UI offers worktrees for git projects only; state it when it isn't one.
                    let Some(repo) = Repo::discover(&root)? else {
                        return Err(IdeError::invalid(
                            "worktrees need a git repository: run the task in the local checkout",
                        ));
                    };
                    let canon_repo = dunce::canonicalize(repo.root())?;
                    if let Some(check) = self.shared.repo_trust.read().clone()
                        && !check(&canon_repo)
                    {
                        return Err(IdeError::invalid(format!(
                            "Git repository {} is not trusted: trust the repository root before creating a worktree",
                            canon_repo.display()
                        )));
                    }
                    let dir = self.shared.paths.worktrees_dir.clone();
                    let (t, b, task_id) = (title.clone(), req.base.clone(), id.clone());
                    let c =
                        vcs(&self.shared, move || worktree::create_for_task(&root, &dir, &task_id, &t, b.as_deref()))
                            .await?;
                    (c.cwd, Some(c.branch), Some(c.base), Some(c.base_commit), BTreeMap::new())
                }
                Isolation::Local => {
                    let r = root.clone();
                    let (head, before) = if git_enabled(&self.shared) {
                        vcs(&self.shared, move || {
                            Ok((worktree::head_of(&r).ok(), worktree::snapshot(&r).unwrap_or_default()))
                        })
                        .await?
                    } else {
                        (None, BTreeMap::new())
                    };
                    let (base, commit) = head.unzip();
                    (root, None, base, commit, before)
                }
            }
        };
        // Until the session reports its own, show what the agent offered last time with the choices applied.
        let catalog = self.shared.paths.catalogs.cached(&self.shared, &spec.id);
        let mut levels = self.shared.thought_levels_for_new_task(catalog.thought_levels, &spec.id);
        let mut config = self.shared.config_for_new_task(catalog.config, &spec.id);
        let mut wanted = req.config;
        for choice in &wanted {
            if let Some(o) = config.iter_mut().find(|o| o.id == choice.id) {
                o.current = Some(choice.value.clone());
            }
        }
        if let Some(model) = model_of(&config)
            && let Some(levels) = levels.remove(&model)
        {
            config.extend(levels.into_iter().map(|mut o| {
                if let Some(choice) =
                    wanted.iter().find(|c| c.id == o.id && o.values.iter().any(|v| v.value == c.value))
                {
                    o.current = Some(choice.value.clone());
                }
                o
            }));
        }
        if let Some(meta) = &automation_meta {
            let interactive = self
                .shared
                .new_task_approvals
                .read()
                .as_ref()
                .map(|h| h())
                .unwrap_or(ide_core::settings::NewTaskApprovals::Bypass);
            let mode = Some(meta.permissions.unwrap_or_default());
            config::clamp_automation_permissions(&spec.id, mode, interactive, &mut config, &mut wanted);
        }
        let now = now_ms();
        // Copies of the files the user had changed already, for rolling back the task's changes to them.
        let saved = if before.is_empty() {
            None
        } else {
            let name = format!("{id}.before");
            let (dir, at, files) = (self.shared.paths.store_dir.join(&name), cwd.clone(), before.clone());
            match vcs(&self.shared, move || worktree::save_before(&at, &files, &dir)).await {
                Ok(saved) => saved.then_some(name),
                Err(e) => {
                    tracing::warn!("saving the changed files of agent task {id}: {e}");
                    None
                }
            }
        };
        let task = AgentTask {
            project_root,
            id,
            title,
            provider: spec.id.clone(),
            model: model_of(&config),
            status: if req.idle { AgentStatus::Ready } else { AgentStatus::Starting },
            isolation: req.isolation,
            cwd: IpcPath(cwd),
            branch,
            base,
            base_commit,
            error: None,
            created_ms: now,
            updated_ms: now,
            config,
            commands: self.shared.known_commands(&spec.id),
            usage: None,
            queue: Vec::new(),
            capabilities: self.shared.probes.lock().get(&spec.id).map(|p| p.capabilities).unwrap_or_default(),
            resets_ms: None,
            retry: None,
            background: Box::default(),
            mcp_overrides: req.mcp_overrides,
            skill_overrides: req.skill_overrides,
            memory_overrides: req.memory_overrides.filter(|m| !m.is_empty()).map(Box::new),
            stats: Box::default(),
            interrupted: None,
            unread: false,
            recovery_window_mins: None,
            automation: automation_meta.clone().map(Box::new),
            parent_task_id: child_meta.as_ref().map(|c| c.parent_task_id.clone()),
            relation: child_meta.as_ref().map(|c| c.relation).unwrap_or(TaskRelation::Standalone),
            parent_tool_use_id: None,
            delegation_call_id: child_meta.as_ref().and_then(|c| c.delegation_call_id.clone()),
            delegation_depth: child_meta.as_ref().map_or(0, |c| c.delegation_depth),
            feedback: Box::default(),
            tags: Vec::new(),
            deleted_ms: None,
            acp_connected: false,
            team: None,
        };
        let initial_scheduled = automation_meta.as_ref().map(|m| ScheduledTurnMeta {
            permissions: m.permissions,
            extra_choices: wanted.clone(),
            automation_id: Some(m.automation_id.clone()),
            session_schedule_id: None,
        });
        let file = TaskFile {
            task: task.clone(),
            session_id: None,
            entries: Vec::new(),
            wanted,
            pending_model: None,
            pending_switch: None,
            before,
            saved,
            touched: (req.isolation == Isolation::Local).then(BTreeSet::new),
            turn: None,
            turns: Vec::new(),
            subagents: Vec::new(),
            pending_rollback: 0,
            title_renamed,
            ephemeral: req.ephemeral,
            pending_native_fork: None,
        };
        let handle = Task::restore(file, self.shared.clone());
        {
            let mut s = handle.state.lock();
            s.busy = !req.idle;
            if !req.idle {
                s.pending_prompt = Some(prompt.clone());
                s.active_scheduled_turn = initial_scheduled.clone();
            }
        }
        let epoch = {
            let mut tasks = self.tasks.write();
            let epoch = self.shared.shutdown_epoch();
            tasks.insert(task.id.clone(), handle.clone());
            epoch
        };
        handle.emit_task();
        handle.persist();
        if !req.idle {
            self.shared.runtime.spawn(async move { handle.run_scheduled(prompt, initial_scheduled, epoch).await });
        }
        Ok(task)
    }

    /// Sends a message. While the agent works it is queued, or with `now` the current turn
    /// is cancelled and the message goes next.
    pub async fn prompt(&self, id: &str, prompt: AgentPrompt, now: bool) -> IdeResult<()> {
        self.prompt_inner(id, prompt, now, None).await
    }

    /// Sends or queues a scheduled turn (`SameTask`, `Send Later`, or `/loop`), carrying its
    /// provenance through `AgentTask::queue` so trust, worktree confinement, and the interactive
    /// approval ceiling are re-verified right before dispatch.
    pub async fn prompt_scheduled(&self, id: &str, prompt: AgentPrompt, meta: ScheduledTurnMeta) -> IdeResult<()> {
        let task = self.task(id)?;
        task.verify_worktree_cwd_confined()?;
        if !task.state.lock().busy {
            self.enforce_scheduled_turn_permissions(id, meta.permissions, &meta.extra_choices).await?;
        }
        self.prompt_inner(id, prompt, false, Some(meta)).await
    }

    async fn prompt_inner(
        &self,
        id: &str,
        prompt: AgentPrompt,
        now: bool,
        scheduled: Option<ScheduledTurnMeta>,
    ) -> IdeResult<()> {
        let task = self.task(id)?;
        task.verify_worktree_cwd_confined()?;
        let prompt = clean(prompt).ok_or_else(|| IdeError::invalid("empty message"))?;
        // An agent that takes messages mid-turn gets it right away (never for scheduled turns,
        // which must run their own dispatch trust and permission checks).
        let prompt = match now && scheduled.is_none() {
            true => match task.steer(prompt).await {
                Ok(()) => return Ok(()),
                Err(prompt) => prompt,
            },
            false => prompt,
        };
        let start = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            if s.discovering_model.is_some() {
                return Err(IdeError::unavailable("Model settings are still loading"));
            }
            if s.busy {
                let item = AgentQueued { id: uuid::Uuid::new_v4().simple().to_string(), prompt, scheduled };
                if now {
                    s.task.queue.insert(0, item);
                } else {
                    s.task.queue.push(item);
                }
                None
            } else {
                let epoch = self.shared.shutdown_epoch();
                s.busy = true;
                s.pending_prompt = Some(prompt.clone());
                s.active_scheduled_turn = scheduled.clone();
                // A run watcher reads the status before the spawned turn shows its prompt, and
                // would take the previous turn's `Ready` for the end of this one.
                if scheduled.is_some() {
                    s.change_status(AgentStatus::Starting, None);
                }
                Some((prompt, scheduled, epoch))
            }
        };
        match start {
            Some((prompt, sched, epoch)) => {
                self.shared.runtime.spawn(async move { task.run_scheduled(prompt, sched, epoch).await });
            }
            None => {
                task.persist();
                task.emit_task();
                if now {
                    task.send_now.store(true, Ordering::Release);
                    task.cancel();
                }
            }
        }
        Ok(())
    }

    /// Runs `command` (a composer line starting with `!`) in the task's folder with the user's
    /// shell, without starting a turn: it shows as one entry with its output and exit code,
    /// and goes to the agent with the next message.
    pub async fn run_shell(&self, id: &str, command: &str, cancel: ide_core::CancellationToken) -> IdeResult<()> {
        let task = self.task(id)?;
        let command = command.trim();
        if command.is_empty() {
            return Err(IdeError::invalid("empty command"));
        }
        let cwd = {
            let s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            s.task.cwd.0.clone()
        };
        task.shell(command, &cwd, &cancel).await;
        Ok(())
    }

    /// Drops a queued message.
    pub fn unqueue(&self, id: &str, queued: &str) -> IdeResult<AgentQueued> {
        self.task(id)?.take_queued(queued, false).map(|(item, _, _)| item)
    }

    /// Reorders queued messages according to `ordered_ids`; any concurrently added items stay at the tail.
    pub fn reorder_queue(&self, id: &str, ordered_ids: Vec<String>) -> IdeResult<()> {
        let task = self.task(id)?;
        {
            let mut s = task.state.lock();
            if s.task.queue.len() <= 1 {
                return Ok(());
            }
            let mut remaining = std::mem::take(&mut s.task.queue);
            let mut next = Vec::with_capacity(remaining.len());
            for qid in ordered_ids {
                if let Some(pos) = remaining.iter().position(|item| item.id == qid) {
                    next.push(remaining.remove(pos));
                }
            }
            next.extend(remaining);
            s.task.queue = next;
            s.task.updated_ms = now_ms();
        }
        task.persist();
        task.emit_task();
        Ok(())
    }

    /// Sends queued message `queued` now: into the running turn when the agent takes
    /// messages mid-turn, else next, cancelling the current turn if there is one.
    pub async fn send_queued_now(&self, id: &str, queued: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        let (item, busy, epoch) = task.take_queued(queued, true)?;
        let scheduled = item.scheduled;
        if !busy {
            task.state.lock().active_scheduled_turn = scheduled.clone();
            self.shared.runtime.spawn(async move { task.run_scheduled(item.prompt, scheduled, epoch).await });
            return Ok(());
        }
        // Out of the queue while it is steered, so the turn ending meanwhile doesn't send it twice.
        // Scheduled items never steer mid-turn so their dispatch trust & ceiling checks run first.
        let prompt = if scheduled.is_none() {
            match task.steer(item.prompt).await {
                Ok(()) => return Ok(()),
                Err(prompt) => prompt,
            }
        } else {
            item.prompt
        };
        let start = {
            let mut s = task.state.lock();
            if s.busy {
                s.task.queue.insert(0, AgentQueued { id: item.id, prompt, scheduled });
                None
            } else {
                // The turn ended while steering was tried: nothing is left to interrupt.
                let epoch = self.shared.shutdown_epoch();
                s.busy = true;
                s.active_scheduled_turn = scheduled.clone();
                Some((prompt, scheduled, epoch))
            }
        };
        match start {
            Some((prompt, sched, epoch)) => {
                self.shared.runtime.spawn(async move { task.run_scheduled(prompt, sched, epoch).await });
            }
            None => {
                task.persist();
                task.emit_task();
                task.send_now.store(true, Ordering::Release);
                task.cancel();
            }
        }
        Ok(())
    }

    /// Changes a session setting (model, mode…): right away when the agent runs, else when it next starts.
    pub async fn set_config(&self, id: &str, option: &str, value: String) -> IdeResult<()> {
        let task = self.task(id)?;
        let provider = task.state.lock().task.provider.clone();
        let discovered = self
            .shared
            .paths
            .catalogs
            .cached(&self.shared, &provider)
            .config
            .iter()
            .find(|o| o.id == option && o.category.as_deref() == Some("model"))
            .cloned();
        let (target, change) = {
            let mut s = task.state.lock();
            let busy = s.busy;
            let archived = s.task.status == AgentStatus::Archived;
            if let Some(pending) = &mut s.pending_model
                && let Some(target) = pending.options.iter().find(|o| o.id == option)
            {
                if archived || busy {
                    return Err(IdeError::invalid("The pending model settings cannot be changed now"));
                }
                if !target.values.iter().any(|v| v.value == value) {
                    return Err(IdeError::invalid(format!("{} has no value {value}", target.name)));
                }
                pending.choices.retain(|c| c.id != option);
                pending.choices.push(AgentConfigChoice { id: option.to_owned(), value });
                drop(s);
                task.persist();
                task.emit_task();
                return Ok(());
            }
            let session_target = s.task.config.iter().find(|o| o.id == option).cloned();
            let recovered_model = session_target.is_none();
            let target = match session_target {
                Some(target) => target,
                None if discovered.is_some() => discovered.unwrap(),
                None => return Err(IdeError::not_found("no such setting")),
            };
            if s.pending_model.is_some() && config::is_per_model_option(&target) {
                return Err(IdeError::invalid("This setting is not available on the selected model"));
            }
            if recovered_model {
                (target, None)
            } else if !target.values.iter().any(|v| v.value == value) {
                if target.category.as_deref() != Some("model") {
                    return Err(IdeError::invalid(format!("{} has no value {value}", target.name)));
                }
                (target, None)
            } else {
                let switching_model = target.category.as_deref() == Some("model");
                if switching_model {
                    if s.pending_model.is_some() && s.busy {
                        return Err(IdeError::invalid("The pending model settings cannot be changed now"));
                    }
                    s.model_choice += 1;
                    s.pending_model = None;
                    s.discovering_model = None;
                }
                let previous_levels = (switching_model && target.current.as_deref() != Some(value.as_str()))
                    .then(|| s.task.config.extract_if(.., |o| config::is_per_model_option(o)).collect::<Vec<_>>());
                s.wanted.retain(|c| c.id != option);
                s.wanted.push(AgentConfigChoice { id: option.to_owned(), value: value.clone() });
                s.task.config.iter_mut().find(|o| o.id == option).expect("selected setting").current =
                    Some(value.clone());
                s.task.model = model_of(&s.task.config).or(s.task.model.take());
                (target, Some((s.model_choice, previous_levels)))
            }
        };
        let Some((model_choice, previous_levels)) = change else {
            return task.switch_discovered_model(target, value).await;
        };
        let previous = target.current.clone();
        // Cursor's `session/set_config_option` (Fast, effort) can take seconds. Show the
        // choice first so the switch and slider move immediately.
        task.persist();
        task.emit_task();

        let live = task.live.lock().clone().filter(|l| !l.peer.is_closed());
        // The task's copy holds its model's per-model options unless a model switch the agent
        // never reported dropped them: caching that copy would erase the model's known levels.
        let mut model_options = (target.category.as_deref() != Some("model")
            || previous.as_deref() == Some(value.as_str()))
            && task.state.lock().task.config.iter().any(config::is_per_model_option);
        if live.is_none()
            && target.category.as_deref() == Some("model")
            && (previous.as_deref() != Some(value.as_str()) || !model_options)
        {
            let provider = task.state.lock().task.provider.clone();
            let levels = self.shared.paths.catalogs.load_levels(&self.shared, &provider, &value).await;
            // Another selection may have superseded this discovery while it was waiting.
            if task.state.lock().model_choice != model_choice {
                return Ok(());
            }
            let levels = match levels {
                Ok(levels) => levels,
                Err(error) => {
                    restore_config_choice(&task, &target, &value, previous.as_deref(), model_choice, previous_levels);
                    task.persist();
                    task.emit_task();
                    return Err(IdeError::unavailable(error));
                }
            };
            let mut s = task.state.lock();
            if s.model_choice != model_choice {
                return Ok(());
            }
            s.task.config.retain(|o| !config::is_per_model_option(o));
            s.task.config.extend(levels);
            model_options = true;
        }
        let mut fresh_reported = false;
        if let Some(live) = live.filter(|_| option != config::CURSOR_APPROVAL) {
            let (method, mut params) = config::set_request(&target, &value);
            params["sessionId"] = json!(live.session);
            let reply: Value = match live.peer.request(method, params, None).await {
                Ok(reply) => reply,
                Err(e) => {
                    restore_config_choice(&task, &target, &value, previous.as_deref(), model_choice, previous_levels);
                    task.persist();
                    task.emit_task();
                    return Err(IdeError::internal(task.describe(e)));
                }
            };
            if target.category.as_deref() == Some("model") && task.state.lock().model_choice != model_choice {
                return Ok(());
            }
            if let Some(options) = reply.get("configOptions") {
                config::merge_update(&mut task.state.lock().task.config, options);
                model_options = true;
                fresh_reported = true;
            } else if target.category.as_deref() == Some("model") {
                // Old model controls were removed above, so these came from an update
                // that preceded the response.
                model_options = task.state.lock().task.config.iter().any(config::is_per_model_option);
            }
        }
        {
            let mut s = task.state.lock();
            if target.category.as_deref() == Some("model") && s.model_choice != model_choice {
                return Ok(());
            }
            if !model_options && target.category.as_deref() == Some("model") {
                s.task.config.retain(|o| !config::is_per_model_option(o));
            }
            if !fresh_reported && let Some(o) = s.task.config.iter_mut().find(|o| o.id == option) {
                o.current = Some(value);
            }
            s.task.model = model_of(&s.task.config).or(s.task.model.take());
            sync_usage_context_size(&mut s.task);
            let provider = s.task.provider.clone();
            let config = s.task.config.clone();
            let model = s.task.model.clone().filter(|_| model_options);
            drop(s);
            task.shared.remember(&provider, Some(&config), None, model.as_deref());
        }
        task.approve_pending();
        task.persist();
        task.emit_task();
        Ok(())
    }

    /// Copies the task's conversation into a new task in the same directory, up to its
    /// first `turns` turns (all of them when `None`). The copy loads its own session on
    /// its first message.
    pub async fn fork(&self, id: &str, turns: Option<u32>) -> IdeResult<AgentTask> {
        let source = self.task(id)?;
        if source.state.lock().busy {
            return Err(IdeError::invalid("wait until the agent is done"));
        }
        let epoch = self.shared.shutdown_epoch();
        // A Codex fork must be opened by its own task: the creating app-server owns its writer.
        // It can also fork a recorded thread whose writer is held by another process.
        let codex_source = {
            let s = source.state.lock();
            (s.task.provider == "codex").then(|| s.session_id.clone()).flatten()
        };
        let live = if codex_source.is_none() {
            Some(source.ensure_session(epoch).await.map_err(IdeError::internal)?)
        } else {
            None
        };
        let total = turn_starts(&source.state.lock().history.conversation.main.entries).len() as u32;
        let keep = turns.unwrap_or(total).min(total);
        let capabilities = live.as_ref().map(|l| l.capabilities).unwrap_or(source.state.lock().task.capabilities);
        // Only an agent that advertises the JetBrains Air fork extension truncates the copy
        // itself. Every other agent returns the whole conversation and needs the rollback.
        let native_fork =
            live.as_ref().is_some_and(|l| l.init.meta("/jetbrains/air/fork").and_then(Value::as_bool) == Some(true));
        let fork_meta = if keep < total && native_fork {
            let s = source.state.lock();
            let entries = &s.history.conversation.main.entries;
            turn_starts(entries).get(keep as usize).copied().and_then(|cut| delegation::fork_target_meta(entries, cut))
        } else {
            None
        };
        if !capabilities.fork || (keep < total && !capabilities.rollback) {
            return Err(IdeError::invalid("this agent can't copy a conversation from there"));
        }
        let mut sent_fork_meta = false;
        let session = if let Some(live) = &live {
            let (cwd, provider_id, mcp_overrides, project_root) = {
                let s = source.state.lock();
                let t = &s.task;
                (t.cwd.0.clone(), t.provider.clone(), t.mcp_overrides.clone(), t.project_root.clone().map(|p| p.0))
            };
            let mcp_root = project_root.as_deref().unwrap_or(&cwd);
            let mcp_servers =
                source.shared.mcp_servers_for_session(&provider_id, &live.init, &mcp_overrides, None, Some(mcp_root));
            let roots = source.shared.additional_directories(&live.init, &cwd, project_root.as_deref());
            let skills_delivery = source.stage_skills(stage_key(live.driver), &cwd).await;
            let memory_delivery = source.stage_memory(&provider_id, &cwd).await;
            let cwd_s = dunce::canonicalize(&cwd).unwrap_or(cwd).to_string_lossy().into_owned();
            let reply: Value = live
                .peer
                .request(
                    "session/fork",
                    {
                        let mut params = session_params(
                            &cwd_s,
                            &mcp_servers,
                            skills_delivery.as_ref(),
                            memory_delivery.as_ref(),
                            &roots,
                        );
                        params["sessionId"] = json!(live.session);
                        if let Some(meta) = &fork_meta {
                            sent_fork_meta = merge_fork_meta(&mut params, meta);
                        }
                        params
                    },
                    None,
                )
                .await
                .map_err(|e| IdeError::internal(source.describe(e)))?;
            Some(
                reply
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| IdeError::internal("the agent returned no session"))?
                    .to_owned(),
            )
        } else {
            None
        };
        let file = {
            let s = source.state.lock();
            let mut entries = s.history.conversation.main.entries.clone();
            if let Some(&cut) = turn_starts(&entries).get(keep as usize) {
                entries.truncate(cut);
            }
            let now = now_ms();
            let task = AgentTask {
                id: uuid::Uuid::new_v4().simple().to_string(),
                status: AgentStatus::Ready,
                error: None,
                created_ms: now,
                updated_ms: now,
                usage: None,
                queue: Vec::new(),
                resets_ms: None,
                retry: None,
                background: Box::default(),
                stats: Box::default(),
                interrupted: None,
                unread: false,
                automation: None,
                parent_task_id: Some(source.id.clone()),
                relation: TaskRelation::Fork,
                parent_tool_use_id: None,
                delegation_call_id: None,
                delegation_depth: 0,
                feedback: Box::default(),
                deleted_ms: None,
                acp_connected: false,
                team: None,
                ..s.task.clone()
            };
            TaskFile {
                task,
                session_id: session,
                entries,
                wanted: s.wanted.clone(),
                pending_model: None,
                pending_switch: None,
                before: (*s.before).clone(),
                saved: s.saved.clone(),
                touched: s.touched.as_deref().cloned(),
                // The copies are the source's: the fork's turns are recorded as it runs them.
                turn: None,
                turns: Vec::new(),
                subagents: s.history.conversation.saved_subagents(),
                // A fork that carried `_meta.jetbrains.air.fork` already starts at the kept
                // point; only a fork the agent did not truncate needs a second rollback pass.
                pending_rollback: if sent_fork_meta { 0 } else { total - keep },
                title_renamed: s.title_renamed,
                ephemeral: s.ephemeral,
                pending_native_fork: codex_source.map(|source| ForkStart { source, target: None }),
            }
        };
        // Copying may have started the source's agent: it stops again once idle.
        if live.is_some() {
            source.release_when_idle();
        }
        let task = Task::restore(file, self.shared.clone());
        if live.is_none() {
            // Establish the fork before returning so its snapshot cannot drift while the source continues.
            task.ensure_session(epoch).await.map_err(IdeError::internal)?;
            task.release_when_idle();
        }
        self.tasks.write().insert(task.id.clone(), task.clone());
        task.persist();
        task.emit_task();
        let copy = task.state.lock().task.clone();
        Ok(copy)
    }

    /// Drops the task's turns after its first `turns`, in the agent's session and in the
    /// conversation; returns the message that started the first dropped turn. With `files`,
    /// the files the dropped turns changed go back as they were when the first of them
    /// started; otherwise they stay as they are.
    pub async fn rollback(&self, id: &str, turns: u32, files: bool) -> IdeResult<Option<AgentPrompt>> {
        let task = self.task(id)?;
        let (starts, cut) = {
            let mut s = task.state.lock();
            if s.busy {
                return Err(IdeError::invalid("wait until the agent is done"));
            }
            let starts = turn_starts(&s.history.conversation.main.entries);
            let Some(&cut) = starts.get(turns as usize) else { return Ok(None) };
            s.busy = true;
            (starts, cut)
        };
        let guard = BusyGuard(task.clone());
        // Read and checked before anything changes: a file that can't go back stops it all.
        let planned = if files { self.plan_rewind(&task, turns as usize, starts.len()).await? } else { Vec::new() };
        // Dropping every turn starts the conversation over, which needs no agent-side
        // rewind — and some agents cannot rewind past their first turn (a resumed
        // Claude Code session). A fresh session avoids both.
        if turns == 0 {
            task.kill();
            let restamped = self.write_rewind(&task, planned).await?;
            let (first, dir, kept) = {
                let mut s = task.state.lock();
                let first = match s.history.conversation.main.entries.get(cut) {
                    Some(AgentEntry::User { text, .. }) => {
                        Some(AgentPrompt { text: text.clone(), ..Default::default() })
                    }
                    _ => None,
                };
                s.session_id = None;
                s.pending_model = None;
                s.model_choice += 1;
                s.discovering_model = None;
                s.history.conversation = Conversation::default();
                // The fresh session reports its own usage; nothing carries over.
                s.task.usage = None;
                s.pending_rollback = 0;
                s.task.updated_ms = now_ms();
                Self::finish_rewind(&mut s, 0, restamped);
                (first, task.turn_dir(), s.history.turns.clone())
            };
            drop(guard);
            task.streamed.lock().clear();
            task.persist();
            self.shared.emit(AgentEvent::Truncated { task: id.to_owned(), length: 0 });
            task.emit_task();
            self.prune_turn_copies(dir, kept).await;
            return Ok(first);
        }
        let epoch = self.shared.shutdown_epoch();
        let live = task.ensure_session(epoch).await.map_err(IdeError::internal)?;
        if !live.capabilities.rollback {
            return Err(IdeError::invalid("this agent can't undo turns"));
        }
        let drop_turns = (starts.len() - turns as usize) as u32;
        let _: Value = live
            .peer
            .request("_openidea/rollback", json!({ "sessionId": live.session, "turns": drop_turns }), None)
            .await
            .map_err(|e| IdeError::internal(task.describe(e)))?;
        let restamped = self.write_rewind(&task, planned).await?;
        let (first, dir, kept) = {
            let mut s = task.state.lock();
            let first = match s.history.conversation.main.entries.get(cut) {
                Some(AgentEntry::User { text, .. }) => Some(AgentPrompt { text: text.clone(), ..Default::default() }),
                _ => None,
            };
            s.history.conversation.truncate(cut);
            s.task.updated_ms = now_ms();
            Self::finish_rewind(&mut s, turns as usize, restamped);
            (first, task.turn_dir(), s.history.turns.clone())
        };
        drop(guard);
        task.streamed.lock().clear();
        task.persist();
        self.shared.emit(AgentEvent::Truncated { task: id.to_owned(), length: cut as u32 });
        task.emit_task();
        self.prune_turn_copies(dir, kept).await;
        // Undoing may have started the agent: it stops again once idle.
        task.release_when_idle();
        Ok(first)
    }

    /// What `provider` reports about itself, from `initialize` alone: no session is opened,
    /// so no MCP server, hook or sign-in runs. A successful answer is remembered until
    /// `refresh`; a failed one is not, so a transient startup failure (a CLI updating itself,
    /// a busy machine) is retried on the next call instead of being shown for the rest of
    /// the session.
    pub async fn probe(&self, provider: &str, refresh: bool) -> IdeResult<AgentProbe> {
        if !refresh && let Some(p) = self.shared.probes.lock().get(provider) {
            return Ok(p.clone());
        }
        let raw_spec =
            self.shared.spec(provider).ok_or_else(|| IdeError::invalid(format!("unknown agent {provider}")))?;
        let can_fallback =
            raw_spec.driver == provider::Driver::Copilot && !self.shared.uses_copilot_acp_fallback(&raw_spec);
        let mut active_spec = if raw_spec.driver == provider::Driver::Copilot && !can_fallback {
            native::copilot::acp_fallback_spec(&raw_spec)
        } else {
            raw_spec.clone()
        };
        let reply = match self.probe_once(&active_spec).await {
            Ok(reply) => Ok(reply),
            Err((err, allow_fallback)) if can_fallback && allow_fallback => {
                tracing::warn!("Copilot headless probe failed ({err}); falling back to `copilot --acp`");
                self.shared.mark_copilot_acp_fallback(&raw_spec);
                active_spec = native::copilot::acp_fallback_spec(&raw_spec);
                self.probe_once(&active_spec).await.map_err(|(e, _)| e)
            }
            Err((err, _)) => Err(err),
        };
        let mut probe = AgentProbe {
            provider: active_spec.id.clone(),
            name: None,
            version: None,
            protocol: match active_spec.driver {
                provider::Driver::Acp => "ACP".into(),
                _ => "native".into(),
            },
            capabilities: AgentCapabilities::default(),
            auth_methods: Vec::new(),
            error: None,
        };
        match reply {
            Ok(reply) => {
                let init = acp::Negotiated::from_initialize(&reply);
                let info = init.agent_info.clone().unwrap_or_default();
                let text = |k: &str| info.get(k).and_then(Value::as_str).map(str::to_owned);
                probe.name = text("title").or_else(|| text("name"));
                probe.version = text("version");
                if active_spec.driver == provider::Driver::Acp {
                    probe.protocol = format!("ACP v{}", init.generation);
                }
                probe.capabilities = capabilities_of(&init).0;
                probe.auth_methods = init
                    .auth_methods
                    .iter()
                    .filter_map(|m| m.get("name").or_else(|| m.get("id")).and_then(Value::as_str).map(str::to_owned))
                    .collect();
            }
            Err(e) => probe.error = Some(e),
        }
        if probe.error.is_none() {
            self.shared.probes.lock().insert(active_spec.id, probe.clone());
        }
        Ok(probe)
    }

    async fn probe_once(&self, spec: &provider::ProviderSpec) -> Result<Value, (String, bool)> {
        let stderr: Arc<Mutex<Vec<String>>> = Arc::default();
        let lines = stderr.clone();
        let on_stderr: Box<dyn Fn(String) + Send + Sync> = Box::new(move |l| lines.lock().push(l));
        let started = (self.shared.connector)(
            spec,
            &self.shared.paths.project_root,
            Arc::new(ide_jsonrpc::NoopHandler),
            on_stderr,
        );
        match started {
            Err(e) => Err((
                format!("Couldn't start {} (`{}`): {e}", spec.name, spec.command),
                !native::copilot::is_missing_binary_error(&e),
            )),
            Ok(peer) => {
                let params = acp::initialize_params(&client_info(), false);
                let r = tokio::time::timeout(PROBE_TIMEOUT, peer.request::<_, Value>("initialize", params, None)).await;
                peer.kill();
                match r {
                    Ok(Ok(v)) => Ok(v),
                    Ok(Err(e)) => {
                        let is_auth =
                            matches!(&e, RpcError::Server { code, message, .. } if acp::auth_required(*code, message));
                        let msg = match stderr.lock().last() {
                            Some(line) => format!("{e}: {line}"),
                            None => e.to_string(),
                        };
                        Err((msg, !is_auth))
                    }
                    Err(_) => Err(("the agent did not answer".into(), true)),
                }
            }
        }
    }

    /// 重启指定会话的 ACP 连接：停止当前回合与旧 ACP 进程，并立即重新拉起 ACP 会话（保留原 session_id 恢复上下文）。
    pub async fn restart_session(&self, id: &str) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let epoch = self.shared.shutdown_epoch();
        {
            let s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
        }
        // 1. 若当前正在执行回合，先取消并杀掉旧 ACP 进程
        task.cancel_explicit();
        if let Some(conn) = task.kill() {
            conn.kill();
        }
        // 2. 切换为 Starting 状态并清空上次错误，立即通知前端显示「连接中」
        {
            let mut s = task.state.lock();
            s.busy = false;
            s.task.status = AgentStatus::Starting;
            s.task.error = None;
            s.task.interrupted = None;
            s.task.updated_ms = now_ms();
        }
        task.emit_task();
        // 3. 重新建立 ACP 连接并恢复会话
        match task.ensure_session(epoch).await {
            Ok(_live) => {
                {
                    let mut s = task.state.lock();
                    if s.task.status == AgentStatus::Starting {
                        s.task.status = AgentStatus::Ready;
                    }
                    s.task.error = None;
                    s.task.updated_ms = now_ms();
                }
                task.persist();
                task.emit_task();
                Ok(task.snapshot_live())
            }
            Err(err) => {
                {
                    let mut s = task.state.lock();
                    s.task.status = AgentStatus::Failed;
                    s.task.error = Some(err.clone());
                    s.task.updated_ms = now_ms();
                }
                task.persist();
                task.emit_task();
                Err(IdeError::unavailable(err))
            }
        }
    }

    /// Stops the current turn (`session/cancel`); pending permission requests are cancelled.
    /// Queued messages stay queued. With `subagent`, stops only that subagent's work.
    pub fn cancel(&self, id: &str, subagent: Option<String>) -> IdeResult<()> {
        let task = self.task(id)?;
        match subagent {
            None => task.cancel_explicit(),
            Some(sub) => {
                if let Some(live) = task.live.lock().clone() {
                    let _ = live.peer.notify("session/cancel", json!({ "sessionId": sub }));
                }
            }
        }
        Ok(())
    }

    /// Resumes an interrupted task with a continuation turn (or immediately wakes a task
    /// waiting in the transient network outage loop).
    pub fn resume(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        enum Action {
            WakeNetwork,
            Run { prompt: AgentPrompt, recovery: Option<InterruptionReason>, truncated: bool, epoch: u64 },
        }
        let action = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            if s.discovering_model.is_some() {
                return Err(IdeError::unavailable("Model settings are still loading"));
            }
            if s.busy {
                if s.task.retry.as_ref().is_some_and(|r| r.deadline_ms.is_some()) {
                    Action::WakeNetwork
                } else {
                    return Err(IdeError::invalid("the agent is already running"));
                }
            } else {
                let Some(interrupted) = s.task.interrupted.take() else {
                    return Err(IdeError::invalid("the task is not interrupted"));
                };
                s.task.unread = false;
                let unsent_initial = s.session_id.is_none()
                    && s.history.conversation.main.entries.len() == 1
                    && matches!(&s.history.conversation.main.entries[0], AgentEntry::User { steered: false, .. });
                let (prompt, recovery, truncated) = if unsent_initial {
                    let popped = s.history.conversation.main.entries.pop();
                    s.history.conversation.truncate(0);
                    s.history.turns.clear();
                    match popped {
                        Some(AgentEntry::User { text, images, .. }) => {
                            (AgentPrompt { text, files: Vec::new(), images }, None, true)
                        }
                        _ => (continuation_prompt_for(interrupted.reason), Some(interrupted.reason), false),
                    }
                } else {
                    (continuation_prompt_for(interrupted.reason), Some(interrupted.reason), false)
                };
                let epoch = self.shared.shutdown_epoch();
                s.busy = true;
                Action::Run { prompt, recovery, truncated, epoch }
            }
        };
        match action {
            Action::WakeNetwork => {
                task.force_resume_now.store(true, Ordering::Release);
                task.network_poke.notify_waiters();
            }
            Action::Run { prompt, recovery, truncated, epoch } => {
                if truncated {
                    task.streamed.lock().clear();
                    self.shared.emit(AgentEvent::Truncated { task: id.to_owned(), length: 0 });
                }
                self.shared.runtime.spawn(async move { task.run_with_recovery(prompt, None, recovery, epoch).await });
            }
        }
        Ok(())
    }

    /// Resumes every currently interrupted task and returns their IDs.
    pub fn resume_all_interrupted(&self) -> IdeResult<Vec<String>> {
        let mut candidates: Vec<(String, f64)> = self
            .tasks
            .read()
            .values()
            .filter_map(|task| {
                let s = task.state.lock();
                if s.task.status == AgentStatus::Archived || s.busy {
                    return None;
                }
                Some((task.id.clone(), s.task.interrupted.as_ref()?.at_ms))
            })
            .collect();
        candidates.sort_by(|a, b| b.1.total_cmp(&a.1));
        let mut resumed = Vec::new();
        for (id, _) in candidates {
            if self.resume(&id).is_ok() {
                resumed.push(id);
            }
        }
        Ok(resumed)
    }

    /// Clears a task's interrupted state without sending a continuation prompt.
    pub fn dismiss_interrupted(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        let changed = {
            let mut s = task.state.lock();
            let had_interrupted = s.task.interrupted.take().is_some();
            let had_unread = std::mem::replace(&mut s.task.unread, false);
            had_interrupted || had_unread
        };
        if changed {
            task.persist();
            task.emit_task();
        }
        Ok(())
    }

    /// Marks a task as read (`unread = false`) when the user opens or focuses it.
    pub fn mark_read(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        let changed = {
            let mut s = task.state.lock();
            std::mem::replace(&mut s.task.unread, false)
        };
        if changed {
            task.persist();
            task.emit_task();
        }
        Ok(())
    }

    /// Overrides the recovery / network auto-retry window (`None` = global default,
    /// `Some(0)` = Off / Ask, `Some(m)` = `m` minutes) for task `id`.
    pub fn set_recovery_window(&self, id: &str, minutes: Option<u32>) -> IdeResult<()> {
        if let Some(m) = minutes
            && m > 7 * 24 * 60
        {
            return Err(IdeError::invalid("recovery window exceeds maximum"));
        }
        let task = self.task(id)?;
        let changed = {
            let mut s = task.state.lock();
            if s.task.recovery_window_mins == minutes {
                false
            } else {
                s.task.recovery_window_mins = minutes;
                true
            }
        };
        if changed {
            task.persist();
            task.emit_task();
            task.network_poke.notify_waiters();
        }
        Ok(())
    }

    /// Arms or clears the one-shot auto-resume flag on active/interrupted tasks before
    /// closing the project window or quitting OpenIDEA.
    pub fn set_auto_resume_once(&self, ids: &[String], enabled: bool) {
        for id in ids {
            let Ok(task) = self.task(id) else { continue };
            task.auto_resume_on_close.store(enabled, Ordering::Release);
            let changed = {
                let mut s = task.state.lock();
                if let Some(intr) = s.task.interrupted.as_deref_mut()
                    && intr.auto_resume_once != enabled
                {
                    intr.auto_resume_once = enabled && !intr.was_waiting_for_input;
                    true
                } else {
                    false
                }
            };
            if changed {
                task.persist();
                task.emit_task();
            }
        }
    }

    /// Wakes any task waiting in the transient network outage retry loop (e.g. when the
    /// frontend receives a browser `online` event) so reachability is probed immediately.
    pub fn poke_network(&self) {
        let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        for task in tasks {
            task.network_poke.notify_waiters();
        }
    }

    /// Reconciles interrupted tasks once per `AgentManager` incarnation according to the
    /// user's recovery policy and safety guardrails, returning what was auto-resumed vs left
    /// waiting for manual confirmation.
    pub fn reconcile_interrupted(&self) -> AgentRecoveryReport {
        let first_reconcile = !self.shared.reconciled.swap(true, Ordering::AcqRel);
        let (default_window, policy) = self.shared.recovery_settings();
        let now = now_ms();

        struct ReconcileCandidate {
            handle: Arc<Task>,
            intr: AgentInterrupted,
            isolation: Isolation,
            cwd: PathBuf,
            override_mins: Option<u32>,
            safe_session: bool,
            current_fp: Option<String>,
        }

        let handles: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        let mut active_local_cwds: HashSet<PathBuf> = HashSet::new();
        let mut interrupted_local_counts: HashMap<PathBuf, usize> = HashMap::new();
        let mut candidates: Vec<ReconcileCandidate> = Vec::new();

        let canon = |p: &Path| dunce::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        for handle in &handles {
            let s = handle.state.lock();
            if s.task.status == AgentStatus::Archived {
                continue;
            }
            let cwd = canon(&s.task.cwd.0);
            if s.busy || matches!(s.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput)
            {
                if s.task.isolation == Isolation::Local {
                    active_local_cwds.insert(cwd);
                }
                continue;
            }
            if let Some(intr) = s.task.interrupted.as_deref() {
                if s.task.isolation == Isolation::Local {
                    *interrupted_local_counts.entry(cwd.clone()).or_insert(0) += 1;
                }
                let current_fp = config::approval_fingerprint(&s.task.config);
                let safe_session = !s.ephemeral;
                candidates.push(ReconcileCandidate {
                    handle: handle.clone(),
                    intr: intr.clone(),
                    isolation: s.task.isolation,
                    cwd,
                    override_mins: s.task.recovery_window_mins,
                    safe_session,
                    current_fp,
                });
            }
        }

        candidates.sort_by(|a, b| b.intr.at_ms.total_cmp(&a.intr.at_ms));

        let mut auto_resumed = Vec::new();
        let mut remaining = Vec::new();

        for ReconcileCandidate { handle, intr, isolation, cwd, override_mins, safe_session, current_fp } in candidates {
            let window_mins = override_mins.unwrap_or_else(|| default_window.minutes());
            let within_window = window_mins > 0 && (now - intr.at_ms) <= (window_mins as f64) * 60_000.0;
            let policy_allows = if intr.auto_resume_once {
                true
            } else {
                match policy {
                    ide_core::settings::ResumeInterruptedPolicy::Off
                    | ide_core::settings::ResumeInterruptedPolicy::Ask => false,
                    ide_core::settings::ResumeInterruptedPolicy::Restart => {
                        matches!(intr.reason, InterruptionReason::Restart | InterruptionReason::BackendUpgrade)
                    }
                    ide_core::settings::ResumeInterruptedPolicy::Window => within_window,
                }
            };
            let local_conflict = isolation == Isolation::Local
                && (active_local_cwds.contains(&cwd) || interrupted_local_counts.get(&cwd).copied().unwrap_or(0) > 1);
            let approval_drifted = intr.approval_mode != current_fp;
            let eligible = first_reconcile
                && policy_allows
                && intr.reason != InterruptionReason::CursorCapacity
                && safe_session
                && !intr.was_waiting_for_input
                && !approval_drifted
                && !local_conflict
                && auto_resumed.len() < MAX_CONCURRENT_AUTO_RESUMES
                && handle.record_auto_resume_attempt(now);

            if eligible && self.resume(&handle.id).is_ok() {
                if isolation == Isolation::Local {
                    active_local_cwds.insert(cwd);
                }
                auto_resumed.push(handle.id.clone());
            } else {
                if first_reconcile && intr.auto_resume_once {
                    let cleared = {
                        let mut s = handle.state.lock();
                        if let Some(cur) = s.task.interrupted.as_deref_mut()
                            && cur.auto_resume_once
                        {
                            cur.auto_resume_once = false;
                            true
                        } else {
                            false
                        }
                    };
                    if cleared {
                        handle.persist();
                        handle.emit_task();
                    }
                }
                remaining.push(handle.id.clone());
            }
        }

        AgentRecoveryReport {
            instance_id: self.shared.instance_id.clone(),
            first_reconcile,
            auto_resumed,
            interrupted: remaining,
        }
    }

    pub async fn context_usage(&self, id: &str) -> IdeResult<AgentContextUsage> {
        let task = self.task(id)?;
        let live = task.live.lock().clone().ok_or_else(|| IdeError::unavailable("the agent session is offline"))?;
        if !live.capabilities.context_usage {
            return Err(IdeError::unavailable("this agent does not report context details"));
        }
        live.peer
            .request("_openidea/context_usage", json!({ "sessionId": live.session }), None)
            .await
            .map_err(|error| IdeError::internal(task.describe(error)))
    }

    /// Stops background task `background` of task `id`.
    pub async fn stop_background(&self, id: &str, background: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        let live = task.live.lock().clone().ok_or_else(|| IdeError::invalid("the agent is not running"))?;
        if !live.capabilities.background_tasks {
            return Err(IdeError::invalid("this agent can't stop a background task"));
        }
        let _: Value = live
            .peer
            .request("_openidea/stop_task", json!({ "sessionId": live.session, "taskId": background }), None)
            .await
            .map_err(|error| IdeError::internal(task.describe(error)))?;
        Ok(())
    }

    /// Answers permission request `permission` with option `option` (`None` cancels it).
    pub fn respond(&self, id: &str, permission: u32, option: Option<String>) -> IdeResult<()> {
        let task = self.task(id)?;
        let pending = task.permissions.lock().remove(&permission);
        match pending {
            Some(reply) => {
                reply.send(option);
                Ok(())
            }
            None => Err(IdeError::not_found("the request was already answered")),
        }
    }

    /// Replies to a non-blocking question without interrupting the agent's current turn.
    pub async fn answer_question(&self, id: &str, question: &str, answer: Option<String>) -> IdeResult<()> {
        let task = self.task(id)?;
        let _answering = task.answering_questions.lock().await;
        let questions = {
            let s = task.state.lock();
            s.history
                .conversation
                .main
                .entries
                .iter()
                .find_map(|entry| match entry {
                    AgentEntry::Question { id, questions, chosen: None, .. } if id == question => {
                        Some(questions.clone())
                    }
                    _ => None,
                })
                .ok_or_else(|| IdeError::not_found("the question was already answered"))?
        };
        let chosen = match answer {
            None => "Skipped".to_owned(),
            Some(answer) => {
                let (text, record) = async_questions::reply(&questions, &answer)?;
                let prompt = AgentPrompt { text, files: Vec::new(), images: Vec::new() };
                if let Err(prompt) = task.steer(prompt).await {
                    if task.state.lock().busy {
                        return Err(IdeError::unavailable("the reply could not join the running turn; try again"));
                    }
                    self.prompt(id, prompt, false).await?;
                }
                record
            }
        };
        let changed = {
            let mut s = task.state.lock();
            s.history.conversation.main.entries.iter_mut().enumerate().find_map(|(index, entry)| match entry {
                AgentEntry::Question { id, chosen: current, .. } if id == question => {
                    *current = Some(chosen.clone());
                    Some((None, index))
                }
                _ => None,
            })
        };
        task.mark_dirty(changed);
        task.persist();
        Ok(())
    }

    /// Stops the agent and moves the task to Archived; its worktree stays.
    pub fn archive(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        // Cascade-cancel running child delegations explicitly when the parent connection is archived.
        for child_id in self.shared.delegation.running_children_of(id) {
            if let Ok(child) = self.task(&child_id) {
                child.cancel();
            }
            self.shared.delegation.finish_task(
                &child_id,
                "canceled",
                None,
                Some("Parent conversation archived".into()),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        task.kill();
        if task.state.lock().task.relation == TaskRelation::Delegation {
            self.shared.delegation.finish_task(
                id,
                "canceled",
                None,
                Some("Delegated task archived".into()),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        // Not kept while archived; see `AgentManager::new`.
        task.state.lock().task.commands = Vec::new();
        task.set_status(AgentStatus::Archived, None);
        Ok(())
    }

    /// Returns an archived task to the active list without starting the agent.
    pub fn unarchive(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        {
            let mut s = task.state.lock();
            if s.task.status != AgentStatus::Archived {
                return Ok(());
            }
            if s.busy {
                return Err(IdeError::invalid("the task is still stopping"));
            }
            s.task.status = AgentStatus::Ready;
            s.task.error = None;
            s.task.updated_ms = now_ms();
        }
        task.persist();
        task.emit_task();
        Ok(())
    }

    /// Renames the task; the agent's own later title updates keep the user's choice.
    pub fn rename(&self, id: &str, title: &str) -> IdeResult<()> {
        let title = title.trim();
        if title.is_empty() {
            return Err(IdeError::invalid("the title is empty"));
        }
        let title: String = title.chars().take(200).collect();
        let task = self.task(id)?;
        {
            let mut s = task.state.lock();
            if s.task.title == title && s.title_renamed {
                return Ok(());
            }
            s.task.title = title;
            s.title_renamed = true;
        }
        task.persist();
        task.emit_task();
        Ok(())
    }

    /// Returns `true` if task `id` is tracked by this `AgentManager`.
    pub fn has_task(&self, id: &str) -> bool {
        self.tasks.read().contains_key(id)
    }

    /// Listed agent provider IDs configured on this host (no subprocess probing).
    pub fn known_provider_ids(&self) -> Vec<String> {
        self.shared.providers.read().iter().filter(|p| !provider::is_unlisted(p)).map(|p| p.id.clone()).collect()
    }

    /// Returns `true` if `id` matches a built-in or custom agent provider (reloading custom agent
    /// definitions on miss so newly added custom agents are recognized).
    pub fn has_provider(&self, id: &str) -> bool {
        if self.shared.providers.read().iter().any(|p| p.id == id) {
            return true;
        }
        self.reload_providers();
        self.shared.providers.read().iter().any(|p| p.id == id)
    }

    /// Resolves a live per-session MCP capability nonce in memory without touching disk.
    /// Returns `None` if the nonce is unknown, spoofed, or its owning [`Live`] session has closed.
    pub fn resolve_mcp_session_nonce(&self, nonce: &str) -> Option<McpCallerSession> {
        let task_id = {
            let nonces = self.shared.mcp_session_nonces.lock();
            let owner = nonces.get(nonce)?;
            if owner.peer.is_closed() {
                return None;
            }
            owner.task_id.clone()
        };
        let task = self.tasks.read().get(&task_id).cloned()?;
        let live = task.live.lock();
        let ready = live
            .as_ref()
            .is_some_and(|l| !l.peer.is_closed() && l.mcp_nonce.as_ref().is_some_and(|guard| guard.nonce == nonce));
        let s = task.state.lock();
        let is_automation_session = s.task.automation.is_some();
        let in_scheduled_turn = s.active_scheduled_turn.is_some();
        let active_automation_id =
            if ready { s.active_scheduled_turn.as_ref().and_then(|m| m.automation_id.clone()) } else { None };
        let host_tools_agent =
            self.shared.spec(&s.task.provider).map(|spec| spec.host_tools().agent_mode()).unwrap_or(false);
        Some(McpCallerSession {
            task_id,
            provider: s.task.provider.clone(),
            cwd: s.task.cwd.0.clone(),
            project_root: s.task.project_root.as_ref().map(|p| p.0.clone()),
            delegation_depth: s.task.delegation_depth,
            relation: s.task.relation,
            host_tools_agent,
            is_automation_session,
            in_scheduled_turn,
            active_automation_id,
        })
    }

    /// Enables or disables Agent Team mode for a session and optionally updates whether the lead
    /// agent may create new team members on demand.
    pub fn set_team_settings(&self, id: &str, enabled: bool, allow_auto_create: Option<bool>) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let snapshot = {
            let mut s = task.state.lock();
            let team = s.task.team.get_or_insert_with(|| Box::new(AgentTeam::default()));
            team.enabled = enabled;
            if let Some(auto) = allow_auto_create {
                team.allow_auto_create = auto;
            }
            team.revision = team.revision.saturating_add(1);
            s.task.updated_ms = now_ms();
            s.task.clone()
        };
        task.persist();
        task.emit_task();
        Ok(snapshot)
    }

    /// Manually adds a new team member or updates an existing member's name, role, provider, or model.
    pub fn upsert_team_member(&self, id: &str, input: AgentTeamMemberInput) -> IdeResult<AgentTask> {
        let name = input.name.trim();
        if name.is_empty() {
            return Err(IdeError::invalid("team member name cannot be empty"));
        }
        let agent_type = input.agent_type.trim();
        if agent_type.is_empty() || !self.has_provider(agent_type) {
            return Err(IdeError::invalid(format!("unknown or unavailable agent `{agent_type}`")));
        }
        let name: String = name.chars().take(80).collect();
        let role: String = input.role.trim().chars().take(2000).collect();
        let model = input.model.as_deref().map(str::trim).filter(|m| !m.is_empty()).map(str::to_owned);

        let task = self.task(id)?;
        let (snapshot, linked_child_id) = {
            let mut s = task.state.lock();
            let team = s.task.team.get_or_insert_with(|| Box::new(AgentTeam::default()));
            let existing_id = input.id.as_deref().map(str::trim).filter(|v| !v.is_empty());
            let mut linked_child = None;
            if let Some(target_id) = existing_id
                && let Some(member) = team.members.iter_mut().find(|m| m.id == target_id)
            {
                let provider_changed = member.agent_type != agent_type;
                member.name = name.clone();
                member.role = role;
                member.agent_type = agent_type.to_owned();
                member.model = model;
                if provider_changed {
                    member.task_id = None;
                } else {
                    linked_child = member.task_id.clone();
                }
            } else {
                let member_id = existing_id
                    .filter(|cand| !team.members.iter().any(|m| m.id == *cand))
                    .map(str::to_owned)
                    .unwrap_or_else(|| delegation::slugify_team_member_id(&name, &team.members));
                team.members.push(AgentTeamMember {
                    id: member_id,
                    name: name.clone(),
                    role,
                    agent_type: agent_type.to_owned(),
                    model,
                    task_id: None,
                });
            }
            team.revision = team.revision.saturating_add(1);
            s.task.updated_ms = now_ms();
            (s.task.clone(), linked_child)
        };
        task.persist();
        task.emit_task();
        if let Some(child_id) = linked_child_id {
            let _ = self.rename(&child_id, &name);
        }
        Ok(snapshot)
    }

    /// Removes a member from a session's Agent Team roster (cancels its active turn if running).
    pub fn remove_team_member(&self, id: &str, member_id: &str) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let (snapshot, removed_task_id) = {
            let mut s = task.state.lock();
            let Some(team) = s.task.team.as_mut() else {
                return Err(IdeError::not_found(format!("team member `{member_id}` not found")));
            };
            let Some(pos) = team.members.iter().position(|m| m.id == member_id) else {
                return Err(IdeError::not_found(format!("team member `{member_id}` not found")));
            };
            let removed = team.members.remove(pos);
            team.revision = team.revision.saturating_add(1);
            s.task.updated_ms = now_ms();
            (s.task.clone(), removed.task_id)
        };
        task.persist();
        task.emit_task();
        if let Some(child_id) = removed_task_id
            && self.shared.delegation.is_running(&child_id)
        {
            let _ = self.cancel(&child_id, None);
            self.shared.delegation.finish_task(
                &child_id,
                "canceled",
                None,
                Some("Removed from Agent Team".into()),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        Ok(snapshot)
    }

    /// Finds an idle delegated child of `parent_task_id` already running `agent_type` in `cwd`.
    /// Reusing it keeps one subagent per agent in the sidebar and lets a follow-up delegation
    /// keep the earlier turns' context instead of starting a fresh conversation. A busy child
    /// is deliberately not reused: parallel fan-out keeps creating independent sub-sessions.
    fn reusable_delegated_child(
        &self,
        parent_task_id: &str,
        agent_type: &str,
        cwd: &Path,
        excluded_ids: &HashSet<String>,
    ) -> Option<AgentTask> {
        let canon = |p: &Path| dunce::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let target = canon(cwd);
        self.tasks
            .read()
            .values()
            .filter_map(|task| {
                let s = task.state.lock();
                let t = &s.task;
                (t.parent_task_id.as_deref() == Some(parent_task_id)
                    && t.relation == TaskRelation::Delegation
                    && t.provider == agent_type
                    && t.status == AgentStatus::Ready
                    && !s.busy
                    && t.interrupted.is_none()
                    && t.deleted_ms.is_none()
                    && !excluded_ids.contains(&t.id)
                    && canon(&t.cwd.0) == target)
                    .then(|| t.clone())
            })
            .max_by(|a, b| a.updated_ms.total_cmp(&b.updated_ms))
    }

    /// Whether `dir` may host a delegated turn: inside the caller's directory tree, or inside
    /// a workspace root the user already opened and trusted.
    fn delegation_working_dir_allowed(&self, caller_cwd: &Path, dir: &Path) -> bool {
        let canon = |p: &Path| dunce::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let target = canon(dir);
        if target.starts_with(canon(caller_cwd)) {
            return true;
        }
        let Some(hook) = self.shared.workspace_roots.read().clone() else {
            return false;
        };
        hook().iter().any(|root| target.starts_with(canon(root)))
    }

    /// Starts an asynchronous delegated sub-session for `caller` without blocking on completion.
    pub async fn start_delegation(
        &self,
        caller: &McpCallerSession,
        agent_type: String,
        task_prompt: String,
        opts: DelegationOptions,
    ) -> IdeResult<DelegationTaskReport> {
        let collab = self.shared.collab_settings();
        if !collab.enabled || !collab.delegation_enabled {
            return Err(IdeError::invalid("multi-agent delegation is disabled in settings"));
        }
        let limit = collab.clamped_depth_limit();
        if caller.delegation_depth >= limit {
            return Err(IdeError::invalid(format!(
                "delegation depth limit ({limit}) reached; execute this sub-task directly instead of delegating"
            )));
        }
        let prompt_trimmed = task_prompt.trim();
        if prompt_trimmed.is_empty() {
            return Err(IdeError::invalid("`task` cannot be empty"));
        }

        // Resolve optional team member routing and collect team-bound sub-session ids so anonymous
        // delegations never accidentally hijack a dedicated team member's sub-session.
        let (matched_member, team_enabled, allow_auto_create, team_bound_ids) =
            if let Ok(parent) = self.task(&caller.task_id) {
                let s = parent.state.lock();
                if let Some(team) = s.task.team.as_deref() {
                    let bound: HashSet<String> = team.members.iter().filter_map(|m| m.task_id.clone()).collect();
                    let found = opts.member_id.as_deref().map(str::trim).filter(|v| !v.is_empty()).and_then(|needle| {
                        team.members.iter().find(|m| m.id == needle || m.name.eq_ignore_ascii_case(needle)).cloned()
                    });
                    (found, team.enabled, team.allow_auto_create, bound)
                } else {
                    (None, false, true, HashSet::new())
                }
            } else {
                (None, false, true, HashSet::new())
            };

        if let Some(ref requested_member) = opts.member_id
            && !requested_member.trim().is_empty()
            && matched_member.is_none()
        {
            return Err(IdeError::not_found(format!(
                "team member `{}` not found in this session's Agent Team",
                requested_member.trim()
            )));
        }

        let effective_agent_type = if agent_type.trim().is_empty() {
            matched_member
                .as_ref()
                .map(|m| m.agent_type.clone())
                .ok_or_else(|| IdeError::invalid("`agent_type` is required when `member_id` is not provided"))?
        } else {
            agent_type.trim().to_owned()
        };

        if !self.has_provider(&effective_agent_type) {
            return Err(IdeError::invalid(format!("unknown or unavailable agent `{effective_agent_type}`")));
        }

        let effective_name = opts
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| matched_member.as_ref().map(|m| m.name.clone()));
        let effective_role = opts
            .role
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| matched_member.as_ref().map(|m| m.role.clone()).filter(|r| !r.trim().is_empty()));
        let effective_model = opts
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| matched_member.as_ref().and_then(|m| m.model.clone()));

        let dir = match opts.working_dir {
            Some(p) => {
                if !p.is_absolute() || !p.is_dir() {
                    return Err(IdeError::invalid(format!(
                        "`working_dir` must be an existing absolute directory: {}",
                        p.display()
                    )));
                }
                let dir = dunce::canonicalize(&p).unwrap_or(p);
                // Never let a prompt point a subagent at an arbitrary directory outside the
                // workspace the user opened: that would run tools where no trust was granted.
                if !self.delegation_working_dir_allowed(&caller.cwd, &dir) {
                    return Err(IdeError::invalid(format!(
                        "`working_dir` must stay inside the calling session's directory or a trusted workspace root: {}",
                        dir.display()
                    )));
                }
                dir
            }
            None => caller.cwd.clone(),
        };

        // Determine whether to reuse a specific/existing sub-session.
        // When `opts.new_session` is true, we ALWAYS create a brand-new sub-session.
        let explicit_session_id = if opts.new_session {
            None
        } else {
            opts.session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| matched_member.as_ref().and_then(|m| m.task_id.clone()))
        };

        let reuse_candidate: Option<AgentTask> = if opts.new_session {
            None
        } else if let Some(target_id) = explicit_session_id {
            let target = self.tasks.read().get(&target_id).cloned();
            if let Some(child_task) = target {
                let s = child_task.state.lock();
                let t = &s.task;
                let belongs = t.parent_task_id.as_deref() == Some(caller.task_id.as_str())
                    && t.relation == TaskRelation::Delegation
                    && t.deleted_ms.is_none();
                if !belongs {
                    return Err(IdeError::invalid(format!(
                        "session `{target_id}` is not an active delegated sub-session of this conversation"
                    )));
                }
                if s.busy || self.shared.delegation.is_running(&t.id) {
                    return Err(IdeError::invalid(format!(
                        "sub-session `{target_id}` is currently running; wait for it to finish or pass `new_session: true`"
                    )));
                }
                if t.status == AgentStatus::Ready && t.interrupted.is_none() && t.provider == effective_agent_type {
                    Some(t.clone())
                } else {
                    None
                }
            } else if opts.session_id.is_some() {
                return Err(IdeError::not_found(format!("delegated session `{target_id}` not found")));
            } else {
                None
            }
        } else if matched_member.is_none() {
            self.reusable_delegated_child(&caller.task_id, &effective_agent_type, &dir, &team_bound_ids)
        } else {
            None
        };

        if let Some(existing) = reuse_candidate
            && self.shared.delegation.try_claim_running(&existing.id, &caller.task_id, &effective_agent_type)
        {
            if let Some(ref model) = effective_model {
                let _ = self.set_config(&existing.id, "model", model.clone()).await;
            }
            if let Some(ref name) = effective_name {
                let _ = self.rename(&existing.id, name);
            }
            let prompt = AgentPrompt { text: prompt_trimmed.to_owned(), files: Vec::new(), images: Vec::new() };
            if let Err(error) = self.prompt(&existing.id, prompt, false).await {
                self.shared.delegation.finish_task(
                    &existing.id,
                    "failed",
                    None,
                    Some(error.message.clone()),
                    self.shared.delegation_cache_cap_bytes(),
                );
                return Err(error);
            }
            let member_id = matched_member.as_ref().map(|m| m.id.clone());
            return Ok(delegation::running_report(
                existing.id,
                Some(effective_agent_type),
                member_id,
                effective_name.or(Some(existing.title)),
                None,
            ));
        }

        // Compose initial prompt with assigned identity/role when provided.
        let child_prompt_text = match (&effective_name, &effective_role) {
            (Some(name), Some(role)) => {
                format!("[Assigned Identity: {name}]\n{role}\n\n{prompt_trimmed}")
            }
            (None, Some(role)) => {
                format!("[Assigned Role]\n{role}\n\n{prompt_trimmed}")
            }
            _ => prompt_trimmed.to_owned(),
        };

        let mut initial_config = Vec::new();
        if let Some(ref model) = effective_model {
            initial_config.push(AgentConfigChoice { id: "model".into(), value: model.clone() });
        }

        let parent_project_root = caller.project_root.clone();
        let req = NewAgentTask {
            project_root: parent_project_root.map(IpcPath),
            prompt: AgentPrompt { text: child_prompt_text.clone(), files: Vec::new(), images: Vec::new() },
            provider: effective_agent_type.clone(),
            config: initial_config,
            isolation: Isolation::Local,
            base: None,
            mcp_overrides: BTreeMap::new(),
            skill_overrides: BTreeMap::new(),
            memory_overrides: None,
            idle: true,
            ephemeral: false,
        };

        let created = self
            .create_with_meta(
                req,
                None,
                None,
                Some(ChildTaskMeta {
                    parent_task_id: caller.task_id.clone(),
                    relation: TaskRelation::Delegation,
                    delegation_call_id: None,
                    delegation_depth: caller.delegation_depth.saturating_add(1),
                    cwd_override: Some(dir),
                }),
            )
            .await?;

        if !self.shared.delegation.try_claim_running(&created.id, &caller.task_id, &effective_agent_type) {
            // Another fan-out claimed this idle child first. Never finish its running entry:
            // the winning delegation owns it now.
            return Err(IdeError::invalid("delegated task was claimed concurrently; retry the delegation"));
        }
        let Ok(child) = self.task(&created.id) else {
            self.shared.delegation.finish_task(
                &created.id,
                "failed",
                None,
                Some("delegated task disappeared before its turn started".into()),
                self.shared.delegation_cache_cap_bytes(),
            );
            return Err(IdeError::internal("delegated task disappeared before its turn started"));
        };
        {
            let mut cs = child.state.lock();
            cs.task.delegation_call_id = Some(created.id.clone());
            if let Some(ref name) = effective_name {
                cs.task.title = name.chars().take(200).collect();
                cs.title_renamed = true;
            }
        }

        // Bind child session back to team roster (or auto-register if team mode allows auto-create).
        let mut resolved_member_id = matched_member.as_ref().map(|m| m.id.clone());
        if let Ok(parent) = self.task(&caller.task_id) {
            let mut updated_parent = false;
            {
                let mut ps = parent.state.lock();
                if let Some(team) = ps.task.team.as_mut() {
                    if let Some(ref mid) = resolved_member_id
                        && let Some(member) = team.members.iter_mut().find(|m| &m.id == mid)
                    {
                        member.task_id = Some(created.id.clone());
                        if let Some(ref model) = effective_model {
                            member.model = Some(model.clone());
                        }
                        team.revision = team.revision.saturating_add(1);
                        updated_parent = true;
                    } else if team_enabled
                        && allow_auto_create
                        && (effective_name.is_some() || effective_role.is_some())
                    {
                        let display_name =
                            effective_name.clone().unwrap_or_else(|| format!("{effective_agent_type} sub-agent"));
                        let new_mid = delegation::slugify_team_member_id(&display_name, &team.members);
                        team.members.push(AgentTeamMember {
                            id: new_mid.clone(),
                            name: display_name,
                            role: effective_role.clone().unwrap_or_default(),
                            agent_type: effective_agent_type.clone(),
                            model: effective_model.clone(),
                            task_id: Some(created.id.clone()),
                        });
                        team.revision = team.revision.saturating_add(1);
                        resolved_member_id = Some(new_mid);
                        updated_parent = true;
                    }
                }
            }
            if updated_parent {
                parent.persist();
                parent.emit_task();
            }
        }

        if let Err(error) = self
            .prompt(&created.id, AgentPrompt { text: child_prompt_text, files: Vec::new(), images: Vec::new() }, false)
            .await
        {
            self.shared.delegation.finish_task(
                &created.id,
                "failed",
                None,
                Some(error.message.clone()),
                self.shared.delegation_cache_cap_bytes(),
            );
            return Err(error);
        }
        child.emit_task();
        child.persist();
        Ok(delegation::running_report(created.id, Some(effective_agent_type), resolved_member_id, effective_name, None))
    }

    fn team_member_meta(&self, parent_task_id: &str, child_task_id: &str) -> (Option<String>, Option<String>) {
        let Some(parent) = self.tasks.read().get(parent_task_id).cloned() else {
            return (None, None);
        };
        let s = parent.state.lock();
        let Some(team) = s.task.team.as_deref() else {
            return (None, None);
        };
        team.members
            .iter()
            .find(|m| m.task_id.as_deref() == Some(child_task_id))
            .map(|m| (Some(m.id.clone()), Some(m.name.clone())))
            .unwrap_or((None, None))
    }

    fn inspect_delegation_report(&self, parent_task_id: &str, task_id: &str) -> (DelegationTaskReport, bool) {
        let (member_id, member_name) = self.team_member_meta(parent_task_id, task_id);
        if let Some(done) = self.shared.delegation.get_completed(task_id)
            && done.parent_task_id == parent_task_id
        {
            return (
                DelegationTaskReport {
                    task_id: task_id.to_owned(),
                    child_conversation_id: Some(done.child_conversation_id),
                    agent_type: Some(done.agent_type),
                    member_id,
                    name: member_name,
                    status: done.status,
                    result: done.result,
                    error: done.error,
                    blocked_on: None,
                },
                true,
            );
        }

        let Some(task) = self.tasks.read().get(task_id).cloned() else {
            return (
                DelegationTaskReport {
                    task_id: task_id.to_owned(),
                    child_conversation_id: None,
                    agent_type: None,
                    member_id,
                    name: member_name,
                    status: "unknown".into(),
                    result: None,
                    error: Some("delegated task not found".into()),
                    blocked_on: None,
                },
                true,
            );
        };

        let s = task.state.lock();
        if s.task.parent_task_id.as_deref() != Some(parent_task_id) {
            return (
                DelegationTaskReport {
                    task_id: task_id.to_owned(),
                    child_conversation_id: None,
                    agent_type: None,
                    member_id: None,
                    name: None,
                    status: "unknown".into(),
                    result: None,
                    error: Some("task does not belong to calling conversation".into()),
                    blocked_on: None,
                },
                true,
            );
        }

        let blocked_on = if s.task.status == AgentStatus::NeedsInput {
            s.history.conversation.main.entries.iter().rev().find_map(|entry| match entry {
                AgentEntry::Permission { title, questions, chosen: None, .. } => Some(DelegationBlockedOn {
                    kind: if questions.is_empty() { "permission" } else { "question" }.into(),
                    summary: title.clone(),
                }),
                _ => None,
            })
        } else {
            None
        };

        if self.shared.delegation.is_running(task_id) || s.busy {
            let ready_for_attention = blocked_on.is_some();
            return (
                delegation::running_report(
                    task_id.to_owned(),
                    Some(s.task.provider.clone()),
                    member_id,
                    member_name.or_else(|| Some(s.task.title.clone())),
                    blocked_on,
                ),
                ready_for_attention,
            );
        }

        let status = match s.task.status {
            AgentStatus::Failed | AgentStatus::Limited => "failed",
            AgentStatus::Archived => "canceled",
            AgentStatus::Ready if s.task.interrupted.is_some() => "canceled",
            AgentStatus::Ready => "completed",
            _ => "running",
        };
        let result = if status == "completed" {
            last_assistant_reply(&s.history.conversation.main.entries)
                .map(|t| delegation::truncate_utf8_bytes(t, delegation::COMPLETED_TEXT_CAP))
        } else {
            None
        };
        (
            DelegationTaskReport {
                task_id: task_id.to_owned(),
                child_conversation_id: Some(s.task.id.clone()),
                agent_type: Some(s.task.provider.clone()),
                member_id,
                name: member_name.or_else(|| Some(s.task.title.clone())),
                status: status.into(),
                result,
                error: s.task.error.clone(),
                blocked_on: None,
            },
            status != "running",
        )
    }

    /// Queries delegated sub-sessions (`None` wait_ms = immediate snapshot, `Some(0)` = wait until
    /// any task finishes or blocks on user input, `Some(ms)` = bounded wait up to 60,000 ms).
    pub async fn get_delegation_status(
        &self,
        parent_task_id: &str,
        task_ids: Vec<String>,
        wait_ms: Option<u64>,
        cancel: ide_core::CancellationToken,
    ) -> IdeResult<Vec<DelegationTaskReport>> {
        if task_ids.is_empty() {
            return Err(IdeError::invalid("`task_ids` must contain at least one id"));
        }
        let snapshot = || -> (Vec<DelegationTaskReport>, bool) {
            let mut reports = Vec::with_capacity(task_ids.len());
            let mut wake = false;
            for id in &task_ids {
                let (report, ready) = self.inspect_delegation_report(parent_task_id, id);
                wake |= ready;
                reports.push(report);
            }
            (reports, wake)
        };

        let Some(wait) = wait_ms else {
            return Ok(snapshot().0);
        };
        let notify = self.shared.delegation.notifier();
        let deadline =
            if wait == 0 { None } else { Some(tokio::time::Instant::now() + Duration::from_millis(wait.min(60_000))) };

        loop {
            // Register before reading the snapshot. `notify_waiters()` keeps no permit, so a
            // child finishing between the snapshot and the first poll would otherwise be lost.
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let (current, ready) = snapshot();
            if ready {
                return Ok(current);
            }
            match deadline {
                Some(dl) => {
                    if tokio::time::Instant::now() >= dl {
                        return Ok(current);
                    }
                    tokio::select! {
                        _ = cancel.cancelled() => return Err(IdeError::cancelled()),
                        _ = tokio::time::sleep_until(dl) => return Ok(current),
                        _ = &mut notified => {}
                    }
                }
                None => {
                    tokio::select! {
                        _ = cancel.cancelled() => return Err(IdeError::cancelled()),
                        _ = &mut notified => {}
                    }
                }
            }
        }
    }

    /// Cancels an active delegated task (`cancel_delegation`); returns completed output if already finished.
    pub async fn cancel_delegation(&self, parent_task_id: &str, task_id: &str) -> IdeResult<DelegationTaskReport> {
        let (report, _) = self.inspect_delegation_report(parent_task_id, task_id);
        if report.status == "completed" {
            return Ok(report);
        }
        let Ok(task) = self.task(task_id) else {
            return Ok(report);
        };
        if task.state.lock().task.parent_task_id.as_deref() != Some(parent_task_id) {
            return Err(IdeError::invalid("task does not belong to calling conversation"));
        }
        task.cancel_explicit();
        self.shared.delegation.finish_task(
            task_id,
            "canceled",
            None,
            Some("Canceled by parent agent".into()),
            self.shared.delegation_cache_cap_bytes(),
        );
        Ok(self.inspect_delegation_report(parent_task_id, task_id).0)
    }

    /// Narrow recovery for an interrupted or canceled delegated sub-session under its original `task_id`.
    /// Rejects running or already-completed tasks (`not_resumable`) and forbids injecting new instructions.
    pub async fn resume_delegation(
        &self,
        parent_task_id: &str,
        task_id: &str,
        _reason: Option<String>,
    ) -> IdeResult<DelegationTaskReport> {
        let collab = self.shared.collab_settings();
        if !collab.enabled || !collab.delegation_enabled {
            return Err(IdeError::invalid("multi-agent delegation is disabled in settings"));
        }
        let task = self.task(task_id).map_err(|_| IdeError::not_found(format!("unknown task `{task_id}`")))?;
        let (provider, has_interrupted, has_session, is_busy, is_archived, belongs_to_parent, current_status) = {
            let s = task.state.lock();
            (
                s.task.provider.clone(),
                s.task.interrupted.is_some(),
                s.session_id.is_some(),
                s.busy,
                s.task.status == AgentStatus::Archived,
                s.task.parent_task_id.as_deref() == Some(parent_task_id) && s.task.relation == TaskRelation::Delegation,
                s.task.status,
            )
        };
        if !belongs_to_parent {
            return Err(IdeError::invalid("task is not a delegated child of calling conversation"));
        }
        if is_busy || current_status == AgentStatus::NeedsInput {
            return Err(IdeError::invalid("not_resumable: delegated task is currently active"));
        }
        if is_archived {
            return Err(IdeError::invalid("not_resumable: delegated task is archived"));
        }
        if has_interrupted {
            if !self.shared.delegation.try_claim_running(task_id, parent_task_id, &provider) {
                return Err(IdeError::invalid("not_resumable: delegated task is currently active"));
            }
            if let Err(error) = self.resume(task_id) {
                self.shared.delegation.finish_task(
                    task_id,
                    "failed",
                    None,
                    Some(error.message.clone()),
                    self.shared.delegation_cache_cap_bytes(),
                );
                return Err(error);
            }
            return Ok(delegation::running_report(task_id.to_owned(), Some(provider), None, None, None));
        }
        let was_canceled = self.shared.delegation.get_completed(task_id).is_some_and(|c| c.status == "canceled");
        if was_canceled && has_session {
            if !self.shared.delegation.try_claim_running(task_id, parent_task_id, &provider) {
                return Err(IdeError::invalid("not_resumable: delegated task is currently active"));
            }
            if let Err(error) = self
                .prompt(
                    task_id,
                    AgentPrompt {
                        text: "Continue and finish the interrupted task.".into(),
                        files: Vec::new(),
                        images: Vec::new(),
                    },
                    false,
                )
                .await
            {
                self.shared.delegation.finish_task(
                    task_id,
                    "failed",
                    None,
                    Some(error.message.clone()),
                    self.shared.delegation_cache_cap_bytes(),
                );
                return Err(error);
            }
            return Ok(delegation::running_report(task_id.to_owned(), Some(provider), None, None, None));
        }
        Err(IdeError::invalid("not_resumable: only canceled or interrupted delegated tasks can be resumed"))
    }

    /// Queues a turn-scoped pull-channel user steering note for `check_user_feedback`.
    pub fn queue_feedback(&self, id: &str, text: String) -> IdeResult<AgentFeedbackItem> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(IdeError::invalid("feedback note cannot be empty"));
        }
        if trimmed.chars().count() > delegation::MAX_FEEDBACK_CHARS {
            return Err(IdeError::invalid(format!(
                "feedback note exceeds {} character limit",
                delegation::MAX_FEEDBACK_CHARS
            )));
        }
        let task = self.task(id)?;
        let item = {
            let mut s = task.state.lock();
            if !s.busy
                && !matches!(s.task.status, AgentStatus::Running | AgentStatus::Starting | AgentStatus::NeedsInput)
            {
                return Err(IdeError::invalid("feedback notes require an active turn"));
            }
            let item = AgentFeedbackItem {
                id: uuid::Uuid::new_v4().simple().to_string(),
                text: trimmed.to_owned(),
                created_ms: now_ms(),
                status: AgentFeedbackStatus::Pending,
                delivered_ms: None,
            };
            s.task.feedback.push(item.clone());
            s.consecutive_empty_feedback_checks = 0;
            s.task.updated_ms = now_ms();
            item
        };
        task.emit_task();
        Ok(item)
    }

    /// Consumes pending pull-channel steering notes (`Pending` -> `Delivered`) on `check_user_feedback`.
    pub fn pull_feedback(&self, id: &str) -> IdeResult<delegation::PullFeedbackResult> {
        let task = self.task(id)?;
        let mut delivered_any = false;
        let result = {
            let mut s = task.state.lock();
            let chosen_indices = delegation::bounded_feedback_indices(
                s.task
                    .feedback
                    .iter()
                    .enumerate()
                    .filter(|(_, item)| item.status == AgentFeedbackStatus::Pending)
                    .map(|(idx, item)| (idx, item.text.as_str())),
            );
            if chosen_indices.is_empty() {
                s.consecutive_empty_feedback_checks = s.consecutive_empty_feedback_checks.saturating_add(1);
                let hint = if s.consecutive_empty_feedback_checks >= 3 {
                    Some(
                        "No new user feedback (3+ consecutive empty checks). Stop polling `check_user_feedback` \
                         now and continue working until a genuine checkpoint."
                            .into(),
                    )
                } else {
                    None
                };
                delegation::PullFeedbackResult { count: 0, feedback: Vec::new(), hint }
            } else {
                let now = now_ms();
                let mut entries = Vec::with_capacity(chosen_indices.len());
                for idx in chosen_indices {
                    if let Some(item) = s.task.feedback.get_mut(idx) {
                        item.status = AgentFeedbackStatus::Delivered;
                        item.delivered_ms = Some(now);
                        entries.push(delegation::PullFeedbackEntry {
                            id: item.id.clone(),
                            text: item.text.clone(),
                            created_ms: item.created_ms,
                        });
                    }
                }
                s.consecutive_empty_feedback_checks = 0;
                s.task.updated_ms = now;
                delivered_any = true;
                delegation::PullFeedbackResult { count: entries.len(), feedback: entries, hint: None }
            }
        };
        if delivered_any {
            task.emit_task();
        }
        Ok(result)
    }

    /// Blocks on an interactive `ask_user_question` card in `id`'s conversation until answered or canceled.
    pub async fn ask_user_question_blocking(
        &self,
        id: &str,
        questions: Vec<AgentQuestion>,
        cancel: ide_core::CancellationToken,
    ) -> IdeResult<Value> {
        if questions.is_empty() || questions.len() > 4 {
            return Err(IdeError::invalid("`questions` must contain between 1 and 4 questions"));
        }
        let task = self.task(id)?;
        let epoch = task.shared.shutdown_epoch();
        if task.shared.shut_down_since(epoch) {
            return Err(IdeError::cancelled());
        }
        let req_id = task.next_permission.fetch_add(1, Ordering::Relaxed);
        let title = questions
            .first()
            .map(|q| q.question.clone())
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| "Question from agent".into());
        let options = vec![
            AgentPermissionOption { id: "submit".into(), name: "Submit".into(), kind: "allow_once".into() },
            AgentPermissionOption { id: "skip".into(), name: "Skip".into(), kind: "reject_once".into() },
        ];
        let (tx, rx) = tokio::sync::oneshot::channel();
        let asked: Vec<String> =
            questions.iter().map(|q| q.answer_key.clone().unwrap_or_else(|| q.question.clone())).collect();

        let entry = {
            let mut file = task.file.lock();
            if task.shared.shut_down_since(epoch) {
                return Err(IdeError::cancelled());
            }
            let entry = {
                let mut s = task.state.lock();
                let entry = s.history.conversation.main.push(AgentEntry::Permission {
                    id: req_id,
                    title,
                    command: None,
                    options: options.clone(),
                    questions,
                    form: None,
                    chosen: None,
                });
                task.permissions.lock().insert(req_id, PermissionWaiter::Async(tx));
                s.change_status(AgentStatus::NeedsInput, None);
                entry
            };
            task.saves_asked.fetch_add(1, Ordering::AcqRel);
            task.save_locked(&mut file);
            entry
        };
        task.mark_dirty([(None, entry)]);
        task.emit_task();
        task.shared.delegation.notify_state_changed();
        task.emit_attention_if_input_pending(epoch);

        let reply = tokio::select! {
            _ = cancel.cancelled() => {
                task.permissions.lock().remove(&req_id);
                task.settle(entry, "Cancelled".into(), epoch);
                return Err(IdeError::cancelled());
            }
            res = rx => res.ok().flatten(),
        };

        let parsed_answers = reply
            .as_deref()
            .filter(|_| !asked.is_empty())
            .and_then(|raw| serde_json::from_str::<serde_json::Map<String, Value>>(raw).ok());
        let chosen_label = match &parsed_answers {
            Some(map) => asked
                .iter()
                .filter_map(|key| map.get(key))
                .map(|items| match items {
                    Value::Array(items) => items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
                    item => item.as_str().unwrap_or_default().to_owned(),
                })
                .collect::<Vec<_>>()
                .join("; "),
            None => reply
                .as_ref()
                .and_then(|r| options.iter().find(|o| &o.id == r))
                .map_or_else(|| "Cancelled".into(), |o| o.name.clone()),
        };
        task.settle(entry, chosen_label, epoch);
        match parsed_answers {
            Some(map) => Ok(json!({ "answered": true, "answers": map })),
            None => Ok(json!({ "answered": false, "skipped": true })),
        }
    }

    /// Creates an interactive Ask side-conversation (`relation = Ask`) linked to `parent_task_id`.
    pub async fn create_ask_session(&self, req: AskSessionRequest) -> IdeResult<AgentTask> {
        let parent = self.task(&req.parent_task_id)?;
        let (parent_cwd, parent_root, parent_provider, parent_title) = {
            let s = parent.state.lock();
            (s.task.cwd.0.clone(), s.task.project_root.clone(), s.task.provider.clone(), s.task.title.clone())
        };
        let prompt_clean = clean(req.prompt).ok_or_else(|| IdeError::invalid("question prompt cannot be empty"))?;
        let provider = req.provider.filter(|s| !s.trim().is_empty()).unwrap_or(parent_provider);
        let mut full_text = String::new();
        if let Some(quote) = req.quote_text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            for line in quote.lines().take(24) {
                full_text.push_str("> ");
                full_text.push_str(line);
                full_text.push('\n');
            }
            full_text.push('\n');
        }
        full_text.push_str(&prompt_clean.text);
        full_text.push_str(&format!(
            "\n\n(Context reference: [{parent_title}](tangworks://session/{}))",
            req.parent_task_id
        ));

        let new_req = NewAgentTask {
            project_root: parent_root,
            prompt: AgentPrompt { text: full_text, files: prompt_clean.files, images: prompt_clean.images },
            provider,
            config: req.config,
            isolation: Isolation::Local,
            base: None,
            mcp_overrides: BTreeMap::new(),
            skill_overrides: BTreeMap::new(),
            memory_overrides: None,
            idle: false,
            ephemeral: false,
        };
        self.create_with_meta(
            new_req,
            None,
            None,
            Some(ChildTaskMeta {
                parent_task_id: req.parent_task_id,
                relation: TaskRelation::Ask,
                delegation_call_id: None,
                delegation_depth: 0,
                cwd_override: Some(parent_cwd),
            }),
        )
        .await
    }

    /// Detaches an `Ask` or `Delegation` child session so it becomes a standalone top-level conversation.
    pub fn detach_subsession(&self, id: &str) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let (snapshot, was_delegation) = {
            let mut s = task.state.lock();
            let was_delegation = s.task.relation == TaskRelation::Delegation;
            s.task.parent_task_id = None;
            s.task.parent_tool_use_id = None;
            s.task.relation = TaskRelation::Standalone;
            s.task.delegation_call_id = None;
            s.task.delegation_depth = 0;
            s.task.updated_ms = now_ms();
            (s.snapshot(), was_delegation)
        };
        if was_delegation {
            self.shared.delegation.finish_task(
                id,
                "canceled",
                None,
                Some("Detached into a standalone session".into()),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        task.persist();
        task.emit_task();
        Ok(snapshot)
    }

    /// Updates colored tags attached to a session (deduplicated & trimmed).
    pub fn set_task_tags(&self, id: &str, tags: Vec<String>) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let mut clean_tags: Vec<String> = Vec::new();
        for raw in tags {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && !clean_tags.iter().any(|existing| existing == trimmed) {
                clean_tags.push(trimmed.to_owned());
            }
        }
        let snapshot = {
            let mut s = task.state.lock();
            s.task.tags = clean_tags;
            s.task.updated_ms = now_ms();
            s.snapshot()
        };
        task.persist();
        task.emit_task();
        Ok(snapshot)
    }

    /// Marks a session as soft-deleted (`deleted_ms = Some(now)`) so it hides from active trees but stays recoverable.
    pub fn soft_delete_task(&self, id: &str) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        // A deleted session must not keep a turn or delegated children running in the
        // background: cancel them exactly as a hard delete does.
        for child_id in self.shared.delegation.running_children_of(id) {
            if let Ok(child) = self.task(&child_id) {
                child.cancel();
            }
            self.shared.delegation.finish_task(
                &child_id,
                "canceled",
                None,
                Some("Parent conversation deleted".into()),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        if task.state.lock().task.relation == TaskRelation::Delegation {
            self.shared.delegation.finish_task(
                id,
                "canceled",
                None,
                Some("Delegated task deleted".into()),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        task.kill();
        let snapshot = {
            let mut s = task.state.lock();
            let now = now_ms();
            s.task.deleted_ms = Some(now);
            s.task.updated_ms = now;
            s.snapshot()
        };
        task.persist();
        task.emit_task();
        Ok(snapshot)
    }

    /// Restores a previously soft-deleted session back to active visibility.
    pub fn restore_task(&self, id: &str) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let snapshot = {
            let mut s = task.state.lock();
            s.task.deleted_ms = None;
            s.task.updated_ms = now_ms();
            s.snapshot()
        };
        task.persist();
        task.emit_task();
        Ok(snapshot)
    }

    /// Moves a local session's `project_root` (cross-directory session migration).
    pub fn move_task_project(&self, id: &str, new_root: PathBuf) -> IdeResult<AgentTask> {
        if !new_root.is_dir() {
            return Err(IdeError::invalid("target project directory does not exist"));
        }
        let task = self.task(id)?;
        let (busy, local) = {
            let s = task.state.lock();
            (s.busy, s.task.isolation == Isolation::Local)
        };
        if busy {
            return Err(IdeError::invalid("wait until the agent is done before moving the session"));
        }
        let canon = dunce::canonicalize(&new_root).unwrap_or(new_root);
        // The live agent process keeps its original working directory, so a moved local
        // session must reconnect on the next turn; otherwise its files and metadata split.
        if local {
            task.kill();
        }
        let snapshot = {
            let mut s = task.state.lock();
            s.task.project_root = Some(IpcPath(canon.clone()));
            if s.task.isolation == Isolation::Local {
                s.task.cwd = IpcPath(canon);
            }
            s.task.updated_ms = now_ms();
            s.snapshot()
        };
        task.persist();
        task.emit_task();
        Ok(snapshot)
    }

    /// Returns `true` if task `id` has an active in-memory turn, live session peer, or pending
    /// permission channel in THIS `AgentManager` process (as opposed to a mirrored external task).
    pub fn has_live_session_or_permission(&self, id: &str) -> bool {
        let Some(task) = self.tasks.read().get(id).cloned() else {
            return false;
        };
        if !task.permissions.lock().is_empty() {
            return true;
        }
        if task.live.lock().as_ref().is_some_and(|l| !l.peer.is_closed()) {
            return true;
        }
        task.state.lock().busy
    }

    /// Mirrors a live task snapshot received from an external worker process into this manager
    /// without persisting over the worker's own task file.
    pub fn sync_external_task(&self, snap: AgentTask) {
        self.shared.externally_live_tasks.lock().insert(snap.id.clone());
        if let Some(existing) = self.tasks.read().get(&snap.id).cloned() {
            existing.state.lock().task = snap;
            existing.emit_task();
            return;
        }
        let path = self.shared.paths.store_dir.join(format!("{}.json", snap.id));
        if let Ok(bytes) = std::fs::read(&path)
            && let Ok((mut f, entries)) = read_head(&bytes)
        {
            f.task = snap;
            let restored = Task::restore_saved(f, entries, path, self.shared.clone());
            let emit = restored.clone();
            self.tasks.write().insert(restored.id.clone(), restored);
            emit.emit_task();
        }
    }

    /// Reloads task `id`'s persisted `TaskFile` from disk after an external worker run finishes
    /// so subsequent interactive turns in this process see the latest `session_id` and history.
    pub fn reload_task_from_disk(&self, id: &str) {
        self.shared.externally_live_tasks.lock().remove(id);
        let path = self.shared.paths.store_dir.join(format!("{id}.json"));
        let Ok(bytes) = std::fs::read(&path) else { return };
        let Ok((f, entries)) = read_head(&bytes) else { return };
        if self.has_live_session_or_permission(id) {
            return;
        }
        let restored = Task::restore_saved(f, entries, path, self.shared.clone());
        let emit = restored.clone();
        self.tasks.write().insert(id.to_owned(), restored);
        emit.emit_task();
    }

    /// Returns a snapshot of task `id` if it exists.
    pub fn task_snapshot(&self, id: &str) -> Option<AgentTask> {
        self.tasks.read().get(id).map(|t| t.state.lock().snapshot())
    }

    /// Re-applies the automation approval policy (`mode`, or interactive ceiling when `None` for
    /// `/loop` / `Send Later`) to an existing session before sending a scheduled turn, failing if
    /// a live session rejects or fails to confirm the required approval ceiling.
    pub async fn enforce_scheduled_turn_permissions(
        &self,
        id: &str,
        mode: Option<automation::AutomationPermissionMode>,
        extra_choices: &[AgentConfigChoice],
    ) -> IdeResult<()> {
        let task = self.task(id)?;
        task.enforce_scheduled_permissions_inner(mode, extra_choices).await
    }

    /// Updates the automation provenance recorded on task `id` (e.g. when `SameTask` starts a new scheduled run).
    pub fn set_task_automation(&self, id: &str, meta: Option<automation::AgentTaskAutomation>) -> IdeResult<()> {
        let task = self.task(id)?;
        {
            let mut s = task.state.lock();
            s.task.automation = meta.map(Box::new);
            s.task.updated_ms = now_ms();
        }
        task.persist();
        task.emit_task();
        Ok(())
    }

    /// Removes an idle automation worktree task's temporary Git worktree directory while
    /// preserving the task and its conversation history.
    ///
    /// Verifies the worktree's private `git_dir` ownership marker first, checks index + working
    /// tree + commit cleanliness right before non-forced `git worktree remove` when `require_clean`
    /// is `true`, and keeps the checkout untouched on any ownership or Git error.
    pub async fn clean_task_worktree(&self, id: &str, require_clean: bool) -> IdeResult<bool> {
        let task = self.task(id)?;
        let (isolation, busy, cwd, root, base_commit) = {
            let s = task.state.lock();
            (
                s.task.isolation,
                s.busy
                    || matches!(s.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput),
                s.task.cwd.0.clone(),
                s.task.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone()),
                s.task.base_commit.clone(),
            )
        };
        if isolation != Isolation::Worktree || busy || !cwd.exists() {
            return Ok(false);
        }
        let shared = self.tasks.read().values().any(|t| t.id != id && t.state.lock().task.cwd.0 == cwd);
        if shared {
            return Ok(false);
        }
        let live = task.kill();
        if let Some(peer) = live {
            let _ = tokio::time::timeout(EXIT_WAIT, peer.exited()).await;
        }
        let worktrees = self.shared.paths.worktrees_dir.clone();
        let root_clone = root.clone();
        let cwd_clone = cwd.clone();
        let task_id = id.to_owned();
        let removed = vcs(&self.shared, move || {
            worktree::remove_owned_automation_worktree(
                &root_clone,
                &worktrees,
                &cwd_clone,
                &task_id,
                base_commit.as_deref(),
                require_clean,
            )
        })
        .await?;
        if !removed {
            return Ok(false);
        }
        {
            let mut s = task.state.lock();
            s.task.isolation = Isolation::Local;
            s.task.cwd = IpcPath(root);
        }
        task.persist();
        task.emit_task();
        Ok(true)
    }

    /// Forgets the task; with `remove_worktree` also deletes its worktree (the branch stays).
    pub async fn delete(&self, id: &str, remove_worktree: bool) -> IdeResult<()> {
        let task = self.task(id)?;
        for child_id in self.shared.delegation.running_children_of(id) {
            if let Ok(child) = self.task(&child_id) {
                child.cancel();
            }
            self.shared.delegation.finish_task(
                &child_id,
                "canceled",
                None,
                Some("Parent conversation deleted".into()),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        if task.state.lock().task.relation == TaskRelation::Delegation {
            self.shared.delegation.finish_task(
                id,
                "canceled",
                None,
                Some("Delegated task deleted".into()),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        let live = task.kill();
        let (isolation, cwd, root) = {
            let s = task.state.lock();
            (
                s.task.isolation,
                s.task.cwd.0.clone(),
                s.task.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone()),
            )
        };
        // A copy of the task (a fork) may work in the same worktree.
        let shared = self.tasks.read().values().any(|t| t.id != id && t.state.lock().task.cwd.0 == cwd);
        self.tasks.write().remove(id);
        task.file.lock().deleted = true;
        let _ = std::fs::remove_file(self.shared.paths.store_dir.join(format!("{id}.json")));
        let _ = std::fs::remove_dir_all(task.turn_dir());
        skills::remove_farm(&self.shared.paths.store_dir, id);
        memory::remove_farm(&self.shared.paths.store_dir, id);
        let saved = task.state.lock().saved.clone();
        if let Some(saved) = saved
            && !self.tasks.read().values().any(|t| t.state.lock().saved.as_ref() == Some(&saved))
        {
            let _ = std::fs::remove_dir_all(self.shared.paths.store_dir.join(saved));
        }
        // The list drops the task now; removing a large worktree's folder can take a while.
        self.shared.emit(AgentEvent::Removed { id: id.to_owned() });
        if remove_worktree && !shared && isolation == Isolation::Worktree && cwd.exists() {
            // On Windows the agent's processes lock the folder (their working directory,
            // open files) until they have exited.
            if let Some(peer) = live {
                let _ = tokio::time::timeout(EXIT_WAIT, peer.exited()).await;
            }
            let worktrees = self.shared.paths.worktrees_dir.clone();
            vcs(&self.shared, move || worktree::remove(&root, &worktrees, &cwd)).await?;
        }
        Ok(())
    }

    /// Files the task changed since it started.
    pub async fn changes(&self, id: &str) -> IdeResult<Vec<AgentChange>> {
        let task = self.task(id)?;
        let at = task.base();
        let (before, touched) = task.attribution();
        read_changes(&self.shared, move || at.changes(&before, touched.as_deref())).await
    }

    /// The task's uncommitted changes and, for a worktree task, the commits made since it
    /// started (newest first). Both are read against the same `HEAD`.
    pub async fn grouped_changes(&self, id: &str) -> IdeResult<AgentChanges> {
        let task = self.task(id)?;
        let at = task.base();
        let (before, touched) = task.attribution();
        read_changes(&self.shared, move || {
            let mut grouped = at.grouped_changes(&before)?;
            grouped.uncommitted = worktree::made_by_task(grouped.uncommitted, touched.as_deref());
            Ok(grouped)
        })
        .await
    }

    /// The files the task's last turn changed, against the checkout as it started (while a
    /// turn runs: that turn's so far). None before the task's first turn.
    pub async fn turn_changes(&self, id: &str) -> IdeResult<Vec<AgentChange>> {
        let (cwd, turn, dir) = self.task(id)?.last_turn();
        let Some(turn) = turn else { return Ok(Vec::new()) };
        read_changes(&self.shared, move || {
            let changed = match &turn.changed {
                Some(changed) => changed.clone(),
                None => worktree::changed_in_turn(&cwd, &turn)?.1,
            };
            worktree::turn_changes(&cwd, &turn, &dir, &changed)
        })
        .await
    }

    /// Content of `path` (in the task's directory) as `view` compares it: when the task
    /// started, in `HEAD`, or when the last turn started.
    pub async fn base_text(&self, id: &str, path: PathBuf, view: AgentChangesView) -> IdeResult<Option<String>> {
        let task = self.task(id)?;
        if view == AgentChangesView::LastTurn {
            let (cwd, turn, dir) = task.last_turn();
            let Some(turn) = turn else { return Ok(None) };
            return vcs(&self.shared, move || worktree::turn_text(&cwd, &path, &turn, &dir)).await;
        }
        let at = task.base();
        vcs(&self.shared, move || {
            let rev = match view {
                AgentChangesView::Group => worktree::head_commit(at.cwd())?,
                _ => at.rev()?,
            };
            match rev {
                Some(rev) => worktree::file_at(at.cwd(), &path, &rev),
                None => Ok(None),
            }
        })
        .await
    }

    /// What rolling the task's files back to the start of its turn `turn` writes.
    async fn plan_rewind(
        &self,
        task: &Arc<Task>,
        turn: usize,
        total_turns: usize,
    ) -> IdeResult<Vec<worktree::PutBack>> {
        let (cwd, start, before, saved, touched, dropped_changed) = {
            let s = task.state.lock();
            let start = s.history.turns.get(turn).cloned().flatten();
            let dropped = s.history.turns.get(turn..).unwrap_or(&[]);
            let dropped_changed = (dropped.len() == total_turns - turn
                && dropped.iter().all(|t| t.as_ref().is_some_and(|t| t.changed.is_some())))
            .then(|| {
                dropped
                    .iter()
                    .flatten()
                    .filter_map(|t| t.changed.as_ref())
                    .flatten()
                    .cloned()
                    .collect::<BTreeSet<String>>()
            });
            (
                s.task.cwd.0.clone(),
                start,
                s.before.clone(),
                s.saved.as_ref().map(|name| self.shared.paths.store_dir.join(name)),
                s.touched.clone(),
                dropped_changed,
            )
        };
        let Some(start) = start else {
            // The task's own start is the first turn's.
            if turn == 0 {
                let at = task.base();
                return vcs(&self.shared, move || {
                    worktree::plan_restore(&at, &before, saved.as_deref(), touched.as_deref())
                })
                .await;
            }
            return Err(IdeError::invalid(
                "the files weren't recorded as this message was sent: roll them back in the Changes view instead",
            ));
        };
        let dir = task.turn_dir();
        vcs(&self.shared, move || {
            let mut changed = worktree::changed_in_turn(&cwd, &start)?.1;
            // In the project's own checkout, only files the rolled-back turns changed are put back.
            if let Some(touched) = &touched {
                let scope = dropped_changed.as_ref().unwrap_or(touched);
                changed.retain(|rel| scope.contains(rel));
            }
            worktree::rewind(&cwd, &start, &dir, &changed)
        })
        .await
    }

    /// Writes what `plan_rewind` planned on the blocking VCS pool and computes any `before`
    /// restamps off-lock.
    async fn write_rewind(
        &self,
        task: &Arc<Task>,
        planned: Vec<worktree::PutBack>,
    ) -> IdeResult<Vec<(String, worktree::Stamp)>> {
        if planned.is_empty() {
            return Ok(Vec::new());
        }
        let (before, saved) = {
            let s = task.state.lock();
            (s.before.clone(), s.saved.as_ref().map(|name| self.shared.paths.store_dir.join(name)))
        };
        vcs(&self.shared, move || worktree::put_back(planned, &before, saved.as_deref())).await
    }

    /// Drops the records of the turns from `turn` on and applies any restamps to `before`.
    fn finish_rewind(s: &mut TaskState, turn: usize, restamped: Vec<(String, worktree::Stamp)>) {
        s.history.turns.truncate(turn);
        if !restamped.is_empty() {
            let mut before = (*s.before).clone();
            before.extend(restamped);
            s.before = Arc::new(before);
        }
    }

    async fn prune_turn_copies(&self, dir: PathBuf, kept: Vec<Option<Arc<worktree::TurnStart>>>) {
        let _ = vcs(&self.shared, move || {
            worktree::prune_turn_copies(&dir, kept.iter().flatten().map(|t| &**t));
            Ok(())
        })
        .await;
    }

    /// Rollback: puts the task's changed files among `rel_paths` (all with `None`) back as
    /// `view` compares them: as they were when it started, as they are in `HEAD`, or as they
    /// were when its last turn started.
    pub async fn rollback_changes(
        &self,
        id: &str,
        rel_paths: Option<Vec<String>>,
        view: AgentChangesView,
    ) -> IdeResult<()> {
        let task = self.task(id)?;
        if task.state.lock().busy {
            return Err(IdeError::invalid("the agent is working: stop it before rolling back its changes"));
        }
        if view == AgentChangesView::LastTurn {
            return self.rollback_turn(&task, rel_paths).await;
        }
        let at = task.base();
        let (before, saved, touched) = {
            let s = task.state.lock();
            (s.before.clone(), s.saved.as_ref().map(|name| self.shared.paths.store_dir.join(name)), s.touched.clone())
        };
        let (restamped, restored) = vcs(&self.shared, move || {
            let (changes, rev) = match view {
                AgentChangesView::Group => (at.grouped_changes(&before)?.uncommitted, worktree::head_commit(at.cwd())?),
                AgentChangesView::SinceStart | AgentChangesView::LastTurn => (at.changes(&before, None)?, at.rev()?),
            };
            let changes = worktree::made_by_task(changes, touched.as_deref());
            let sources = match rev.as_deref() {
                Some(rev) => worktree::rename_sources(at.cwd(), rev)?,
                None => Default::default(),
            };
            let mut restamped = Vec::new();
            let mut restored = Vec::new();
            for change in changes.iter().filter(|c| rel_paths.as_ref().is_none_or(|p| p.contains(&c.rel_path))) {
                // A rename goes back to its old path too; the new one is taken away first, so a
                // case-only rename on a case-insensitive disk ends as the old file.
                for change in std::iter::once(change).chain(sources.get(&change.rel_path)) {
                    worktree::restore(at.cwd(), rev.as_deref(), change, &before, saved.as_deref())?;
                    // Back to the user's own edits: not a change of the task any more.
                    if before.contains_key(&change.rel_path) {
                        restamped.push((change.rel_path.clone(), worktree::stamp(&change.path.0)));
                    }
                    restored.push(change.rel_path.clone());
                }
            }
            Ok((restamped, restored))
        })
        .await?;
        {
            let mut s = task.state.lock();
            if !restamped.is_empty() {
                let mut before = (*s.before).clone();
                before.extend(restamped);
                s.before = Arc::new(before);
            }
            // Rolled back further than the last turn: what it changed there is gone, not the turn's to list.
            if let Some(Some(turn)) = s.history.turns.last_mut()
                && let Some(changed) = &turn.changed
                && restored.iter().any(|rel| changed.contains(rel))
            {
                let changed = changed.iter().filter(|rel| !restored.contains(rel)).cloned().collect();
                *turn = Arc::new(worktree::TurnStart { changed: Some(changed), ..(**turn).clone() });
            }
        }
        task.persist();
        Ok(())
    }

    /// Puts the last turn's changed files among `rel_paths` (all with `None`) back as they
    /// were when it started.
    async fn rollback_turn(&self, task: &Task, rel_paths: Option<Vec<String>>) -> IdeResult<()> {
        let (cwd, turn, dir) = task.last_turn();
        let Some(turn) = turn else { return Ok(()) };
        let (before, saved) = {
            let s = task.state.lock();
            (s.before.clone(), s.saved.as_ref().map(|name| self.shared.paths.store_dir.join(name)))
        };
        let restamped = vcs(&self.shared, move || {
            let changed = match &turn.changed {
                Some(changed) => changed.clone(),
                None => worktree::changed_in_turn(&cwd, &turn)?.1,
            };
            let mut restamped = Vec::new();
            for change in worktree::turn_changes(&cwd, &turn, &dir, &changed)?
                .iter()
                .filter(|c| rel_paths.as_ref().is_none_or(|p| p.contains(&c.rel_path)))
            {
                worktree::restore_turn(&cwd, &turn, &dir, change)?;
                // Back to the user's own edits from before the task: not a change of the task.
                if let Some(Some(_)) = before.get(&change.rel_path)
                    && let Some(copy) = saved.as_deref().and_then(|d| worktree::saved_copy(d, &change.rel_path))
                    && std::fs::read(&change.path.0).is_ok_and(|now| now == copy)
                {
                    restamped.push((change.rel_path.clone(), worktree::stamp(&change.path.0)));
                }
            }
            Ok(restamped)
        })
        .await?;
        if !restamped.is_empty() {
            let mut s = task.state.lock();
            let mut before = (*s.before).clone();
            before.extend(restamped);
            s.before = Arc::new(before);
        }
        task.persist();
        Ok(())
    }

    /// Accept: copies the task's changed files among `rel_paths` (all with `None`) from its
    /// worktree into the local checkout, uncommitted, for the user to review and commit.
    /// Files the checkout changed itself are left alone and reported. Only worktree tasks
    /// have anything to accept.
    pub async fn accept_changes(&self, id: &str, rel_paths: Option<Vec<String>>) -> IdeResult<AgentAcceptOutcome> {
        let task = self.task(id)?;
        if task.state.lock().busy {
            return Err(IdeError::invalid("the agent is working: stop it before accepting its changes"));
        }
        let (isolation, cwd, base, root, before) = {
            let s = task.state.lock();
            (
                s.task.isolation,
                s.task.cwd.0.clone(),
                s.task.base_commit.clone(),
                s.task.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone()),
                (*s.before).clone(),
            )
        };
        if isolation != Isolation::Worktree {
            return Err(IdeError::invalid("the task works in the local checkout: there is nothing to accept"));
        }
        let Some(base) = base else {
            return Err(IdeError::invalid("the task has no base revision to accept from"));
        };
        vcs(&self.shared, move || {
            let wanted: Vec<AgentChange> = worktree::without_untouched(worktree::changes(&cwd, &base)?, &before)
                .into_iter()
                .filter(|c| rel_paths.as_ref().is_none_or(|p| p.contains(&c.rel_path)))
                .collect();
            worktree::accept(&root, &cwd, &base, &wanted)
        })
        .await
    }

    /// Updates per-session MCP server enable/disable overrides (`server_name` -> `enabled`).
    /// When the task is idle and holds a resumable live session without running background tasks,
    /// stops the idle process so the next turn reloads the session with the updated MCP servers;
    /// when busy, schedules the reload for as soon as the turn finishes.
    pub fn set_mcp_overrides(&self, id: &str, overrides: BTreeMap<String, bool>) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let cleaned: BTreeMap<String, bool> = overrides
            .into_iter()
            .filter_map(|(k, v)| {
                let k = k.trim();
                (!k.is_empty()).then(|| (k.to_owned(), v))
            })
            .collect();
        let (changed, busy, has_bg, out) = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            let changed = s.task.mcp_overrides != cleaned;
            if changed {
                s.task.mcp_overrides = cleaned;
            }
            (changed, s.busy, !s.background_tasks.is_empty(), s.snapshot())
        };
        if changed {
            task.persist();
            task.emit_task();
            if busy || has_bg || !task.permissions.lock().is_empty() {
                task.mcp_reload_pending.store(true, Ordering::Release);
            } else {
                task.recycle_resumable_session();
            }
        }
        Ok(out)
    }

    /// Sets the session's skill modes; like MCP overrides, a change reaches the agent when
    /// its idle session is recycled and the next turn starts fresh.
    pub fn set_skill_overrides(&self, id: &str, overrides: BTreeMap<String, AgentSkillMode>) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let cleaned: BTreeMap<String, AgentSkillMode> = overrides
            .into_iter()
            .filter_map(|(k, v)| (!k.trim().is_empty()).then(|| (k.trim().to_owned(), v)))
            .collect();
        let (changed, busy, has_bg, out) = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            let changed = s.task.skill_overrides != cleaned;
            if changed {
                s.task.skill_overrides = cleaned;
            }
            (changed, s.busy, !s.background_tasks.is_empty(), s.task.clone())
        };
        if changed {
            task.persist();
            task.emit_task();
            if busy || has_bg || !task.permissions.lock().is_empty() {
                task.skills_reload_pending.store(true, Ordering::Release);
            } else {
                task.recycle_resumable_session();
            }
        }
        Ok(out)
    }

    /// Sets the session's memory overrides (auto-memory mode and per-entry modes); like MCP
    /// and skill overrides, an idle resumable session recycles so the next turn starts with
    /// the updated delivery.
    pub fn set_memory_overrides(&self, id: &str, overrides: AgentMemoryOverrides) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let cleaned_entries: BTreeMap<String, AgentMemoryMode> = overrides
            .entries
            .into_iter()
            .filter_map(|(k, v)| (!k.trim().is_empty()).then(|| (k.trim().to_owned(), v)))
            .collect();
        let cleaned = AgentMemoryOverrides { auto_memory: overrides.auto_memory, entries: cleaned_entries };
        let next_boxed = (!cleaned.is_empty()).then(|| Box::new(cleaned));
        let (changed, busy, has_bg, out) = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            let changed = s.task.memory_overrides != next_boxed;
            if changed {
                s.task.memory_overrides = next_boxed;
            }
            (changed, s.busy, !s.background_tasks.is_empty(), s.task.clone())
        };
        if changed {
            task.persist();
            task.emit_task();
            if busy || has_bg || !task.permissions.lock().is_empty() {
                task.memory_reload_pending.store(true, Ordering::Release);
            } else {
                task.recycle_resumable_session();
            }
        }
        Ok(out)
    }

    /// Recycles idle resumable live sessions (or schedules reload after the running turn) when
    /// global, workspace, or built-in IDE MCP server settings change.
    pub fn notify_mcp_servers_changed(&self) {
        let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        for task in tasks {
            let (archived, busy, has_bg) = {
                let s = task.state.lock();
                (s.task.status == AgentStatus::Archived, s.busy, !s.background_tasks.is_empty())
            };
            if archived {
                continue;
            }
            if busy || has_bg || !task.permissions.lock().is_empty() {
                task.mcp_reload_pending.store(true, Ordering::Release);
            } else {
                task.recycle_resumable_session();
            }
        }
    }

    /// Stops sending events to UI sinks (project closing).
    pub fn detach_sinks(&self) {
        self.shared.sinks.write().clear();
    }

    /// Stops sending events to UI sinks while keeping internal host subscribers (`__`-prefixed,
    /// such as automation run watchers and peer bridges) attached when retaining an `AgentManager`
    /// headlessly across window close.
    pub fn detach_ui_sinks(&self) {
        self.shared.sinks.write().retain(|key, _| key.starts_with("__"));
    }

    /// Stops every agent (project closed or trust revoked).
    pub fn shutdown(&self) {
        self.shutdown_with(AgentShutdownReason::default());
    }

    /// Stops every agent and records `reason` on any turn that was still in flight.
    pub fn shutdown_with(&self, reason: AgentShutdownReason) {
        let tasks: Vec<_> = {
            let tasks = self.tasks.read();
            self.shared.shutdown_epoch.fetch_add(1, Ordering::AcqRel);
            tasks.values().cloned().collect()
        };
        self.shared.mcp_session_nonces.lock().clear();
        self.detach_sinks();
        for task in tasks {
            task.network_poke.notify_waiters();
            let was_live = task.kill().is_some();
            task.finish_shutdown(was_live, reason);
        }
    }
}

impl Task {
    /// The skills offered in this project: every discovery resolved against the policies
    /// and the task's overrides.
    async fn skill_states(&self) -> Vec<AgentSkillState> {
        let (policy, overrides, home, roots) = {
            let shared = &self.shared;
            let policy = shared.skills_policy_hook.read().as_ref().map(|hook| hook()).unwrap_or_default();
            let (overrides, task_root) = {
                let s = self.state.lock();
                (s.task.skill_overrides.clone(), s.task.project_root.as_ref().map(|p| p.0.clone()))
            };
            let mut roots = Vec::new();
            if let Some(tr) = task_root {
                roots.push(tr);
            }
            roots.extend(policy.workspace_roots.iter().cloned());
            roots.push(shared.paths.project_root.clone());
            (policy, overrides, shared.paths.home_dir.clone(), roots)
        };
        blocking(move || {
            Ok(skills::resolve(
                skills::discover_skills_with_agent_plugins(&roots, home.as_deref(), &policy.plugin_dirs, &[]),
                Some(&overrides),
                &policy.workspace,
                &policy.user,
                policy.workspace_trusted,
            ))
        })
        .await
        .unwrap_or_default()
    }

    /// Stages the session's skills into the task's farm and reports what its CLI takes.
    /// Nothing staged for an ACP agent (its `/` menu is filtered instead), and a failed
    /// stage (locked files, full disk) runs the session without the farm.
    async fn stage_skills(&self, provider: &str, cwd: &Path) -> Option<skills::Delivery> {
        let states = self.skill_states().await;
        let (farm, home, out_cwd) = {
            (
                skills::farm_dir(&self.shared.paths.store_dir, &self.id),
                self.shared.paths.home_dir.clone(),
                cwd.to_path_buf(),
            )
        };
        let provider = provider.to_owned();
        match blocking(move || {
            skills::stage(&farm, &provider, &states, &out_cwd, home.as_deref())
                .map_err(|e| IdeError::internal(e.to_string()))
        })
        .await
        {
            Ok(delivery) => Some(delivery),
            Err(e) => {
                tracing::warn!("agent task {}: staging its skills failed: {e}", self.id);
                None
            }
        }
    }

    /// Resolves and stages the session's memory delivery (`_meta.openidea.memory`).
    async fn stage_memory(&self, provider: &str, cwd: &Path) -> Option<memory::Delivery> {
        let (policy, overrides, home, roots) = {
            let shared = &self.shared;
            let mut policy = shared.memory_policy_hook.read().as_ref().map(|hook| hook()).unwrap_or_default();
            let (overrides, task_root) = {
                let s = self.state.lock();
                (s.task.memory_overrides.as_deref().cloned(), s.task.project_root.as_ref().map(|p| p.0.clone()))
            };
            let mut roots = Vec::new();
            if let Some(tr) = task_root {
                roots.push(tr);
            }
            roots.extend(policy.workspace_roots.iter().cloned());
            roots.push(shared.paths.project_root.clone());
            policy.workspace_roots = roots.clone();
            (policy, overrides, shared.paths.home_dir.clone(), roots)
        };
        let farm = memory::farm_dir(&self.shared.paths.store_dir, &self.id);
        let out_cwd = cwd.to_path_buf();
        let provider = provider.to_owned();
        match blocking(move || {
            let entries = memory::discover_memories(&roots, home.as_deref());
            let states = memory::resolve_entries(entries, overrides.as_ref(), &policy);
            let (auto_mode, _) = memory::resolve_provider_auto_memory(&provider, overrides.as_ref(), &policy);
            memory::stage(&farm, &provider, &states, auto_mode, &out_cwd, home.as_deref())
                .map_err(|e| IdeError::internal(e.to_string()))
        })
        .await
        {
            Ok(delivery) => Some(delivery),
            Err(e) => {
                tracing::warn!("agent task {}: staging its memory failed: {e}", self.id);
                None
            }
        }
    }

    /// A task whose conversation is at hand (a new task, a copy).
    fn restore(mut file: TaskFile, shared: Arc<Shared>) -> Arc<Self> {
        if file.entries.is_empty() {
            file.entries = recorded_antigravity_entries(&shared, &file.task.provider, file.session_id.as_deref());
        }
        let adopt = file.entries.is_empty() && file.session_id.is_some();
        let history = History::new(
            std::mem::take(&mut file.entries),
            std::mem::take(&mut file.subagents),
            file.turn.take(),
            std::mem::take(&mut file.turns),
        );
        Self::assemble(file, StoredHistory::loaded(history), adopt, shared)
    }

    /// A task read from the store without its conversation (`head`, see [`read_head`]): the
    /// conversation is read from `path` once something needs it.
    fn restore_saved(mut head: TaskFile, entries: usize, path: PathBuf, shared: Arc<Shared>) -> Arc<Self> {
        if entries == 0 {
            let history = recorded_antigravity_entries(&shared, &head.task.provider, head.session_id.as_deref());
            if !history.is_empty() {
                head.entries = history;
                let task = Self::restore(head, shared);
                // The turns are now in memory; save them so the next start doesn't read the
                // external DB again (and a deleted external DB doesn't blank the session).
                task.persist();
                return task;
            }
        }
        let adopt = entries == 0 && head.session_id.is_some();
        Self::assemble(head, StoredHistory::on_disk(path), adopt, shared)
    }

    /// The task from the parts of `file` other than its history, which `history` holds.
    fn assemble(file: TaskFile, history: StoredHistory, adopt: bool, shared: Arc<Shared>) -> Arc<Self> {
        let mut task = file.task;
        config::add_client_options(&task.provider, &mut task.config);
        let mut wanted = file.wanted;
        let mut pending_model = file.pending_switch.or_else(|| {
            let id = file.pending_model?;
            let index = wanted.iter().position(|choice| choice.id == id)?;
            let model = wanted.remove(index);
            if let Some(value) = task.model.clone() {
                wanted.push(AgentConfigChoice { id, value });
            }
            let catalog = shared.paths.catalogs.cached(&shared, &task.provider);
            let candidate = catalog
                .config
                .iter()
                .find(|o| o.category.as_deref() == Some("model"))
                .and_then(|o| o.values.iter().find(|v| v.value == model.value))
                .cloned();
            let options = catalog.thought_levels.get(&model.value).cloned().unwrap_or_default();
            Some(PendingModel { model, candidate, options, choices: Vec::new(), retained_service_tier: None })
        });
        if let Some(pending) = &mut pending_model
            && pending.retained_service_tier.is_none()
            && shared.spec(&task.provider).is_some_and(|spec| spec.driver == provider::Driver::Codex)
        {
            pending.retained_service_tier = wanted.iter().find(|c| c.id == "service_tier").cloned();
        }
        Arc::new(Self {
            id: task.id.clone(),
            shared,
            state: Mutex::new(TaskState {
                task,
                session_id: file.session_id,
                history,
                wanted,
                pending_model,
                model_choice: 0,
                discovering_model: None,
                before: Arc::new(file.before),
                saved: file.saved,
                touched: file.touched.map(Arc::new),
                pending_rollback: file.pending_rollback,
                title_renamed: file.title_renamed,
                ephemeral: file.ephemeral,
                pending_native_fork: file.pending_native_fork,
                busy: false,
                pending_prompt: None,
                active_scheduled_turn: None,
                background_tasks: Vec::new(),
                shell_context: Vec::new(),
                consecutive_empty_feedback_checks: 0,
            }),
            live: Mutex::new(None),
            connecting_peer: Mutex::new(None),
            connecting: tokio::sync::Mutex::new(()),
            answering_questions: tokio::sync::Mutex::new(()),
            permissions: Mutex::new(HashMap::new()),
            next_permission: AtomicU32::new(1),
            replaying: AtomicBool::new(false),
            adopting_replay: AtomicBool::new(adopt),
            recorded_load_started: AtomicBool::new(false),
            start_fresh: AtomicBool::new(false),
            send_now: AtomicBool::new(false),
            cancel_pending: AtomicBool::new(false),
            explicit_stop: AtomicBool::new(false),
            auto_resume_on_close: AtomicBool::new(false),
            force_resume_now: AtomicBool::new(false),
            network_poke: tokio::sync::Notify::new(),
            auto_resume_times: Mutex::new(VecDeque::new()),
            turn_started: AtomicBool::new(false),
            turns: AtomicU64::new(0),
            idle_epoch: AtomicU64::new(0),
            mcp_reload_pending: AtomicBool::new(false),
            skills_reload_pending: AtomicBool::new(false),
            memory_reload_pending: AtomicBool::new(false),
            config_sent: Mutex::new(HashSet::new()),
            dirty: Mutex::new(BTreeSet::new()),
            streamed: Mutex::new(Streamed::default()),
            flush_scheduled: AtomicBool::new(false),
            stderr: Mutex::new(VecDeque::new()),
            saves_asked: AtomicU64::new(0),
            save_scheduled: AtomicBool::new(false),
            file: Mutex::new(SavedFile::default()),
        })
    }

    /// The files already changed when the task started, and the files its turns changed.
    fn attribution(&self) -> (Arc<Snapshot>, Option<Arc<BTreeSet<String>>>) {
        let s = self.state.lock();
        (s.before.clone(), s.touched.clone())
    }

    /// Where the copies of the files already changed as the turns started are kept.
    fn turn_dir(&self) -> PathBuf {
        self.shared.paths.store_dir.join(format!("{}.turn", self.id))
    }

    /// The checkout as the last turn started, with the folder of its copies.
    fn last_turn(&self) -> (PathBuf, Option<Arc<worktree::TurnStart>>, PathBuf) {
        let s = self.state.lock();
        (s.task.cwd.0.clone(), s.history.turns.last().cloned().flatten(), self.turn_dir())
    }

    /// Records the checkout as a turn starts (its message shown): what the turn's changes are
    /// compared with, and what rolling back to its message puts back.
    async fn checkout_before_turn(self: &Arc<Self>, epoch: u64) {
        let (cwd, dir, index, earlier) = {
            let s = self.state.lock();
            let index = turn_starts(&s.history.conversation.main.entries).len().saturating_sub(1);
            let earlier: Vec<_> = s.history.turns.iter().take(index).cloned().collect();
            (s.task.cwd.0.clone(), self.turn_dir(), index, earlier)
        };
        let kept = earlier.clone();
        let turn = match vcs(&self.shared, move || {
            let turn = worktree::start_turn(&cwd, &dir)?;
            worktree::prune_turn_copies(&dir, kept.iter().flatten().map(|t| &**t).chain([&turn]));
            Ok(turn)
        })
        .await
        {
            Ok(turn) => Some(Arc::new(turn)),
            Err(e) => {
                tracing::warn!("recording the checkout as a turn of agent task {} starts: {e}", self.id);
                None
            }
        };
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return;
            }
            s.history.turns = earlier;
            s.history.turns.resize(index, None);
            s.history.turns.push(turn);
        }
        self.persist_soon_for_epoch(epoch);
    }

    /// Records the files that changed in the checkout while the turn ran: the turn's, and in
    /// the project's own checkout also the task's.
    async fn record_turn_changes(self: &Arc<Self>, epoch: u64) {
        let (cwd, turn, _) = self.last_turn();
        let Some(turn) = turn else { return };
        let start = turn.clone();
        let Ok((in_worktree, all)) = vcs(&self.shared, move || worktree::changed_in_turn(&cwd, &start)).await else {
            return;
        };
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return;
            }
            if !in_worktree.is_empty()
                && let Some(touched) = &s.touched
            {
                let mut touched = (**touched).clone();
                touched.extend(in_worktree);
                s.touched = Some(Arc::new(touched));
            }
            if let Some(last) = s.history.turns.last_mut() {
                *last = Some(Arc::new(worktree::TurnStart { changed: Some(all), ..(*turn).clone() }));
            }
        }
        self.persist_soon_for_epoch(epoch);
    }

    fn base(&self) -> worktree::TaskBase {
        let s = self.state.lock();
        let cwd = s.task.cwd.0.clone();
        match s.task.isolation {
            Isolation::Local => worktree::TaskBase::Local { cwd, start: s.task.base_commit.clone() },
            Isolation::Worktree => {
                worktree::TaskBase::Worktree { cwd, base: s.task.base_commit.clone().unwrap_or_else(|| "HEAD".into()) }
            }
        }
    }

    /// 检查当前会话是否持有存活的 ACP 连接进程。
    fn is_acp_connected(&self) -> bool {
        self.live.lock().as_ref().is_some_and(|l| !l.peer.is_closed())
    }

    /// 生成附带实时 `acp_connected` 状态的任务快照。
    fn snapshot_live(&self) -> AgentTask {
        let mut task = self.state.lock().snapshot();
        task.acp_connected = self.is_acp_connected();
        task
    }

    fn emit_task(&self) {
        let task = self.snapshot_live();
        self.shared.emit(AgentEvent::Task { task: Box::new(task) });
    }

    /// Takes the item and, for Send now, claims an idle turn under the same lock.
    fn take_queued(&self, id: &str, for_send: bool) -> IdeResult<(AgentQueued, bool, u64)> {
        let mut s = self.state.lock();
        let Some(index) = s.task.queue.iter().position(|item| item.id == id) else {
            drop(s);
            self.emit_task();
            return Err(IdeError::new(ErrorKind::OutOfSync, "Message is no longer queued"));
        };
        let item = s.task.queue.remove(index);
        let was_busy = s.busy;
        let epoch = self.shared.shutdown_epoch();
        s.busy |= for_send;
        drop(s);
        self.persist();
        self.emit_task();
        Ok((item, was_busy, epoch))
    }

    /// Shows (or clears) the agent's pending retry; emitted only when it changes.
    fn set_retry(&self, retry: Option<AgentRetry>) {
        {
            let mut s = self.state.lock();
            if s.task.retry == retry {
                return;
            }
            s.task.retry = retry;
        }
        self.emit_task();
    }

    /// Keeps the agent's background tasks that outlive its turn. Returns whether the last
    /// one just finished, so the idle release starts over from this report.
    fn set_background_tasks(&self, tasks: Vec<Value>) -> bool {
        let (emptied, shown) = {
            let mut state = self.state.lock();
            if state.background_tasks == tasks {
                return false;
            }
            let emptied = !state.background_tasks.is_empty() && tasks.is_empty();
            let background = shown_background(&tasks, &state.task.background);
            let shown = background != *state.task.background;
            *state.task.background = background;
            state.background_tasks = tasks;
            if emptied {
                // Void a release scheduled while the tasks still ran: it would stop the
                // agent sooner than the usual delay after this one.
                self.idle_epoch.fetch_add(1, Ordering::AcqRel);
            }
            (emptied, shown)
        };
        if shown {
            self.emit_task();
        }
        emptied
    }

    fn clear_shown_background(&self) {
        let cleared = !std::mem::take(&mut self.state.lock().task.background).is_empty();
        if cleared {
            self.emit_task();
        }
    }

    fn set_status(&self, status: AgentStatus, error: Option<String>) {
        self.state.lock().change_status(status, error);
        // Saved first: whoever reacts to the status change finds it on disk.
        self.persist();
        self.emit_task();
    }

    /// Like [`Self::set_status`], but drops the update if `shutdown()` ran since `epoch`.
    fn finish_status_for_epoch(
        &self,
        status: AgentStatus,
        error: Option<String>,
        mark_unread: bool,
        epoch: u64,
    ) -> bool {
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return false;
        }
        let finished_result = {
            let mut s = self.state.lock();
            s.change_status(status, error.clone());
            if mark_unread {
                s.task.unread = true;
            }
            if s.task.relation == TaskRelation::Delegation && !s.busy {
                let status_str = if status == AgentStatus::Failed || status == AgentStatus::Limited {
                    "failed"
                } else if self.explicit_stop.load(Ordering::Acquire) || !mark_unread {
                    "canceled"
                } else {
                    "completed"
                };
                let last_text = last_assistant_reply(&s.history.conversation.main.entries);
                Some((status_str, last_text, error))
            } else {
                None
            }
        };
        // Saved first: whoever reacts to the status change finds it on disk.
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        self.emit_task();
        if let Some((status_str, last_text, err)) = finished_result {
            self.shared.delegation.finish_task(
                &self.id,
                status_str,
                if status_str == "completed" { last_text } else { None },
                err,
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        true
    }

    /// `Running` again after the agent started or a request was answered: the turn's next stop
    /// saves what changed, and the turn start saved the message that began it.
    fn resume_running(self: &Arc<Self>, epoch: u64) {
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return;
            }
            s.change_status(AgentStatus::Running, None);
        }
        self.persist_soon_for_epoch(epoch);
        self.emit_task();
    }

    fn emit_attention(&self, reason: AgentAttentionReason) {
        let n = self.shared.attention_seq.fetch_add(1, Ordering::Relaxed);
        let tag = match reason {
            AgentAttentionReason::Finished => "finished",
            AgentAttentionReason::Input => "input",
            AgentAttentionReason::Failed => "failed",
        };
        self.shared.emit(AgentEvent::Attention {
            task: self.id.clone(),
            event_id: format!("{}:{tag}:{n}", self.id),
            reason,
        });
    }

    /// After NeedsInput + optional auto-approve: notify only when the user must still answer.
    fn emit_attention_if_input_pending(self: &Arc<Self>, epoch: u64) {
        // One lock at a time: `approve_pending` takes state then permissions, so holding the
        // permissions guard (a temporary that lives to the end of the statement) while taking
        // state could deadlock against it.
        let pending = !self.permissions.lock().is_empty();
        let (waiting, marked_unread) = {
            let mut s = self.state.lock();
            let waiting = pending && s.task.status == AgentStatus::NeedsInput;
            let marked_unread = if waiting && !s.task.unread {
                s.task.unread = true;
                true
            } else {
                false
            };
            (waiting, marked_unread)
        };
        if marked_unread {
            self.persist_soon_for_epoch(epoch);
            self.emit_task();
        }
        if waiting {
            self.emit_attention(AgentAttentionReason::Input);
        }
    }

    /// Writes the task file, with everything changed so far, before it returns.
    fn persist(&self) {
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save();
    }

    fn persist_for_epoch(&self, epoch: u64) {
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
    }

    /// Has the task file written within `SAVE_DELAY`, once for every change asked for by then:
    /// for what the next `persist` (the turn's next stop, shutdown) saves anyway, and a crash
    /// before it costs at most what changed in this window.
    #[cfg(test)]
    fn persist_soon(self: &Arc<Self>) {
        let epoch = self.shared.shutdown_epoch();
        self.persist_soon_for_epoch(epoch);
    }

    fn persist_soon_for_epoch(self: &Arc<Self>, epoch: u64) {
        if self.shared.shut_down_since(epoch) {
            return;
        }
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        if !self.save_scheduled.swap(true, Ordering::AcqRel) {
            let task = self.clone();
            self.shared.runtime.spawn(async move {
                tokio::time::sleep(SAVE_DELAY).await;
                if task.shared.shut_down_since(epoch) {
                    return;
                }
                task.save_scheduled.store(false, Ordering::Release);
                let _ = tokio::task::spawn_blocking(move || task.save_for_epoch(epoch)).await;
            });
        }
    }

    /// Writes the file unless it holds every save asked for. The state is locked only to copy
    /// it: turning a long transcript into JSON and writing it is no reader's wait.
    fn save(&self) {
        // Held from the copy to the rename, so saves land in order and none follows a delete.
        let mut file = self.file.lock();
        self.save_locked(&mut file);
    }

    fn save_for_epoch(&self, epoch: u64) {
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        self.save_locked(&mut file);
    }

    fn save_locked(&self, file: &mut SavedFile) {
        // Read before the copy: whatever was asked for up to now is in it.
        let asked = self.saves_asked.load(Ordering::Acquire);
        // A throwaway task is never written: one its caller couldn't delete (a window closed
        // while it ran) is gone after a restart.
        if file.deleted || file.saved >= asked || self.state.lock().ephemeral {
            return;
        }
        let copy = {
            let s = self.state.lock();
            if s.history.unreadable {
                tracing::warn!("not saving agent task {}: its conversation couldn't be read", self.id);
                return;
            }
            TaskFile {
                task: s.task.clone(),
                session_id: s.session_id.clone(),
                entries: s.history.conversation.main.entries.clone(),
                wanted: s.wanted.clone(),
                pending_model: None,
                pending_switch: s.pending_model.clone(),
                before: (*s.before).clone(),
                saved: s.saved.clone(),
                touched: s.touched.as_deref().cloned(),
                turn: None,
                turns: s.history.turns.iter().map(|t| t.as_deref().cloned()).collect(),
                subagents: s.history.conversation.saved_subagents(),
                pending_rollback: s.pending_rollback,
                title_renamed: s.title_renamed,
                ephemeral: s.ephemeral,
                pending_native_fork: s.pending_native_fork.clone(),
            }
        };
        let bytes = serde_json::to_vec(&copy);
        drop(copy);
        let path = self.shared.paths.store_dir.join(format!("{}.json", self.id));
        match bytes.map_err(|e| e.to_string()).and_then(|b| write_file(&path, &b)) {
            Ok(()) => file.saved = asked,
            Err(e) => tracing::warn!("saving agent task {}: {e}", self.id),
        }
    }

    /// Settles any turn interrupted by `shutdown()` and flushes unsaved state without
    /// rewriting untouched or archived tasks.
    fn finish_shutdown(&self, was_live: bool, reason: AgentShutdownReason) {
        let mut file = self.file.lock();
        let auto_resume_once = self.auto_resume_on_close.swap(false, Ordering::AcqRel);
        let settled = {
            let mut s = self.state.lock();
            let archived = s.task.status == AgentStatus::Archived;
            let in_flight = !archived
                && (s.busy
                    || matches!(s.task.status, AgentStatus::Running | AgentStatus::NeedsInput | AgentStatus::Starting));
            if was_live || s.busy || in_flight {
                let was_waiting_for_input = s.task.status == AgentStatus::NeedsInput;
                s.busy = false;
                if let Some(unsent) = s.pending_prompt.take()
                    && !archived
                {
                    let attachments = unsent
                        .files
                        .iter()
                        .map(|f| file_name(&f.0))
                        .chain(unsent.images.iter().map(|i| i.name.clone().unwrap_or_else(|| "image".into())))
                        .collect();
                    s.history.conversation.main.push(AgentEntry::User {
                        text: unsent.text,
                        attachments,
                        images: unsent.images,
                        sent_ms: Some(now_ms()),
                        done_ms: None,
                        steered: false,
                        recovery: None,
                        retry_attempt: None,
                    });
                }
                if in_flight {
                    let approval_mode = config::approval_fingerprint(&s.task.config);
                    s.task.status = AgentStatus::Ready;
                    s.task.error = None;
                    s.task.unread = true;
                    s.task.interrupted = Some(Box::new(AgentInterrupted {
                        reason: reason.into(),
                        at_ms: now_ms(),
                        was_waiting_for_input,
                        approval_mode,
                        auto_resume_once: auto_resume_once && !was_waiting_for_input,
                    }));
                }
                s.task.retry = None;
                s.task.background.clear();
                s.background_tasks.clear();
                if s.history.is_loaded() {
                    s.history.conversation.settle(now_ms());
                }
                true
            } else {
                false
            }
        };
        if settled {
            self.cancel_pending.store(false, Ordering::Release);
            self.explicit_stop.store(false, Ordering::Release);
            self.send_now.store(false, Ordering::Release);
            self.saves_asked.fetch_add(1, Ordering::AcqRel);
        }
        self.save_locked(&mut file);
        self.save_scheduled.store(false, Ordering::Release);
    }

    fn mark_dirty(self: &Arc<Self>, indices: impl IntoIterator<Item = (Session, usize)>) {
        self.dirty.lock().extend(indices);
        if !self.flush_scheduled.swap(true, Ordering::AcqRel) {
            let task = self.clone();
            self.shared.runtime.spawn(async move {
                tokio::time::sleep(FLUSH_DELAY).await;
                task.flush_scheduled.store(false, Ordering::Release);
                task.flush();
            });
        }
    }

    fn flush(&self) {
        let indices = std::mem::take(&mut *self.dirty.lock());
        let events: Vec<AgentEvent> = {
            let s = self.state.lock();
            let mut streamed = self.streamed.lock();
            indices
                .into_iter()
                .filter_map(|(subagent, i)| {
                    let entry = s.history.conversation.timeline(&subagent)?.entries.get(i)?;
                    entry_event(&self.id, &mut streamed, subagent, i, entry)
                })
                .collect()
        };
        for e in events {
            self.shared.emit(e);
        }
    }

    /// Folds an update made here (not by the agent) into the main conversation.
    fn apply_local(self: &Arc<Self>, update: &Value) {
        let changed = self.state.lock().history.conversation.apply(None, update, now_ms());
        self.mark_dirty(changed);
    }

    async fn shell(self: &Arc<Self>, command: &str, cwd: &Path, cancel: &ide_core::CancellationToken) {
        let call = format!("shell-{}", uuid::Uuid::new_v4().simple());
        self.apply_local(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": call,
            "title": format!("! {command}"),
            "kind": "execute",
            "status": "in_progress",
        }));
        let ran = shell::run(command, cwd, cancel).await;
        let status = if ran.code == Some(0) { "completed" } else { "failed" };
        self.apply_local(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": call,
            "status": status,
            "content": [{ "type": "content", "content": { "type": "text", "text": ran.shown() } }],
        }));
        self.state.lock().shell_context.push(ran.context(command));
        self.persist();
    }

    /// Removes the task's own entries and returns them.
    fn take_entries(self: &Arc<Self>) -> Vec<AgentEntry> {
        let entries = {
            let mut s = self.state.lock();
            let entries = s.history.conversation.main.entries.clone();
            s.history.conversation.truncate(0);
            entries
        };
        self.streamed.lock().clear();
        self.shared.emit(AgentEvent::Truncated { task: self.id.clone(), length: 0 });
        entries
    }

    fn push_entry(self: &Arc<Self>, entry: AgentEntry) -> usize {
        let i = self.state.lock().history.conversation.main.push(entry);
        self.mark_dirty([(None, i)]);
        i
    }

    /// Verifies that a worktree task's `cwd` still resolves strictly inside its own worktree
    /// checkout root under `worktrees_dir`, canonicalizing `s.task.cwd` in place.
    fn verify_worktree_cwd_confined(&self) -> IdeResult<PathBuf> {
        let (isolation, cwd) = {
            let s = self.state.lock();
            (s.task.isolation, s.task.cwd.0.clone())
        };
        if isolation != Isolation::Worktree {
            return Ok(cwd);
        }
        let canon_cwd = worktree::verify_confined_worktree_cwd(&self.shared.paths.worktrees_dir, &cwd)?;
        if canon_cwd != cwd {
            self.state.lock().task.cwd = IpcPath(canon_cwd.clone());
        }
        Ok(canon_cwd)
    }

    async fn enforce_scheduled_permissions_inner(
        self: &Arc<Self>,
        mode: Option<automation::AutomationPermissionMode>,
        extra_choices: &[AgentConfigChoice],
    ) -> IdeResult<()> {
        let interactive = self
            .shared
            .new_task_approvals
            .read()
            .as_ref()
            .map(|h| h())
            .unwrap_or(ide_core::settings::NewTaskApprovals::Bypass);
        let (provider, to_apply) = {
            let mut s = self.state.lock();
            for choice in extra_choices {
                if let Some(existing) = s.wanted.iter_mut().find(|c| c.id == choice.id) {
                    existing.value = choice.value.clone();
                } else {
                    s.wanted.push(choice.clone());
                }
            }
            let provider = s.task.provider.clone();
            let mut target_config = s.task.config.clone();
            let mut target_wanted = s.wanted.clone();
            config::clamp_automation_permissions(&provider, mode, interactive, &mut target_config, &mut target_wanted);
            let mut diffs = Vec::new();
            for next_opt in &target_config {
                let prev_cur = s.task.config.iter().find(|o| o.id == next_opt.id).and_then(|o| o.current.as_deref());
                if let Some(next_val) = next_opt.current.as_deref()
                    && prev_cur != Some(next_val)
                    && next_opt.values.iter().any(|v| v.value == next_val)
                {
                    diffs.push((next_opt.id.clone(), next_val.to_owned()));
                }
            }
            s.wanted = target_wanted;
            (provider, diffs)
        };
        self.persist();

        let live = self.live.lock().clone().filter(|l| !l.peer.is_closed());
        if let Some(live) = live {
            for (opt_id, val) in to_apply {
                let Some(target_opt) = self.state.lock().task.config.iter().find(|o| o.id == opt_id).cloned() else {
                    continue;
                };
                if opt_id == config::CURSOR_APPROVAL {
                    if let Some(o) = self.state.lock().task.config.iter_mut().find(|o| o.id == opt_id) {
                        o.current = Some(val);
                    }
                    continue;
                }
                let (method, mut params) = config::set_request(&target_opt, &val);
                params["sessionId"] = json!(live.session);
                let reply: Value = live.peer.request(method, params, None).await.map_err(|e| {
                    IdeError::internal(format!(
                        "Agent rejected required approval setting ({opt_id}={val}): {}",
                        self.describe(e)
                    ))
                })?;
                if let Some(options) = reply.get("configOptions") {
                    config::merge_update(&mut self.state.lock().task.config, options);
                } else if let Some(o) = self.state.lock().task.config.iter_mut().find(|o| o.id == opt_id) {
                    o.current = Some(val);
                }
            }
            let current_cfg = self.state.lock().task.config.clone();
            config::verify_automation_ceiling(&provider, mode, interactive, &current_cfg).map_err(IdeError::invalid)?;
            self.approve_pending();
            self.persist();
            self.emit_task();
        }
        Ok(())
    }

    async fn check_scheduled_dispatch_guard(self: &Arc<Self>, meta: &ScheduledTurnMeta) -> Result<(), String> {
        self.verify_worktree_cwd_confined().map_err(|e| e.to_string())?;
        let (project_root, isolation) = {
            let s = self.state.lock();
            (
                s.task
                    .project_root
                    .as_ref()
                    .map(|p| p.0.clone())
                    .unwrap_or_else(|| self.shared.paths.project_root.clone()),
                s.task.isolation,
            )
        };
        if let Some(check) = self.shared.dispatch_trust.read().clone() {
            check(&project_root, isolation)?;
        }
        self.enforce_scheduled_permissions_inner(meta.permissions, &meta.extra_choices).await.map_err(|e| e.to_string())
    }

    /// Runs `prompt`, then the queued messages, until the queue is empty, a turn fails, or
    /// the user stops one. The caller set `busy`.
    async fn run_scheduled(self: Arc<Self>, prompt: AgentPrompt, scheduled: Option<ScheduledTurnMeta>, epoch: u64) {
        self.run_with_recovery(prompt, scheduled, None, epoch).await;
    }

    async fn run_with_recovery(
        self: Arc<Self>,
        mut prompt: AgentPrompt,
        mut scheduled: Option<ScheduledTurnMeta>,
        mut recovery: Option<InterruptionReason>,
        epoch: u64,
    ) {
        self.explicit_stop.store(false, Ordering::Release);
        self.force_resume_now.store(false, Ordering::Release);
        let mut network_resumes_this_turn: u32 = 0;
        let mut capacity_retries = 0;
        loop {
            if self.shared.shut_down_since(epoch) {
                return;
            }
            self.state.lock().active_scheduled_turn = scheduled.clone();
            if recovery.is_none() || recovery == Some(InterruptionReason::CursorCapacity) {
                if let Err(err) = self.verify_worktree_cwd_confined() {
                    self.state.lock().active_scheduled_turn = None;
                    return self.fail(Failure::from(err.to_string()), epoch);
                }
                if let Some(ref meta) = scheduled
                    && let Err(reason) = self.check_scheduled_dispatch_guard(meta).await
                {
                    if let Some(on_blocked) = self.shared.scheduled_blocked.read().clone() {
                        on_blocked(meta, &reason);
                    }
                    {
                        let mut s = self.state.lock();
                        s.active_scheduled_turn = None;
                        s.pending_prompt = None;
                        s.task.queue.retain(|q| q.scheduled.is_none());
                    }
                    return self.fail(Failure::from(reason), epoch);
                }
            }
            // The message shows before the checkout is recorded, which can take a while in a large repository.
            let retry_attempt = (recovery == Some(InterruptionReason::CursorCapacity) && capacity_retries > 0)
                .then_some(capacity_retries as u32);
            if !self.show_prompt(&prompt, recovery.take(), retry_attempt, epoch) {
                self.state.lock().active_scheduled_turn = None;
                return;
            }
            self.checkout_before_turn(epoch).await;
            if self.shared.shut_down_since(epoch) {
                return;
            }
            let mut result = self.turn(&prompt, epoch).await;
            if self.shared.shut_down_since(epoch) {
                return;
            }
            tokio::time::sleep(TURN_GRACE).await;
            if self.shared.shut_down_since(epoch) {
                return;
            }
            self.record_turn_changes(epoch).await;
            if self.shared.shut_down_since(epoch) {
                return;
            }
            // Cursor ACP ends the turn successfully even when its final response is a
            // capacity error. Check after TURN_GRACE so trailing chunks have arrived.
            if self.cursor_at_capacity(&result) {
                if self.cancel_pending.load(Ordering::Acquire) || self.send_now.load(Ordering::Acquire) {
                    result = Ok("cancelled".into());
                } else if let Some(&delay) = CURSOR_RETRY_DELAYS.get(capacity_retries) {
                    capacity_retries += 1;
                    if self.wait_for_cursor_retry(capacity_retries, delay, epoch).await {
                        let changed = self.state.lock().history.conversation.end_turn(Some(now_ms()));
                        self.mark_dirty(changed);
                        recovery = Some(InterruptionReason::CursorCapacity);
                        prompt = continuation_prompt_for(InterruptionReason::CursorCapacity);
                        continue;
                    }
                    if self.shared.shut_down_since(epoch) {
                        return;
                    }
                    result = Ok("cancelled".into());
                } else {
                    self.settle_interrupted(InterruptionReason::CursorCapacity, epoch);
                    return;
                }
            }
            let explicit_stop = self.explicit_stop.swap(false, Ordering::AcqRel);
            if explicit_stop && result.is_err() {
                result = Ok("cancelled".into());
            }
            self.cancel_pending.store(false, Ordering::Release);
            if let Err(ref failure) = result
                && failure.network
                && !explicit_stop
            {
                let window_mins = self.effective_recovery_window_mins();
                if window_mins == 0 {
                    self.settle_interrupted(InterruptionReason::NetworkTimeout, epoch);
                    return;
                }
                if network_resumes_this_turn < MAX_NETWORK_RESUMES_PER_TURN {
                    // Kill any broken child session before waiting for network to return.
                    if let Some(live) = self.live.lock().take() {
                        live.peer.kill();
                    }
                    match self.wait_for_network(&failure.message, now_ms(), epoch).await {
                        NetworkWaitOutcome::ShutDown => return,
                        NetworkWaitOutcome::Cancelled => {
                            result = Ok("cancelled".into());
                        }
                        NetworkWaitOutcome::Expired => {
                            self.settle_interrupted(InterruptionReason::NetworkTimeout, epoch);
                            return;
                        }
                        NetworkWaitOutcome::Recovered { forced } => {
                            if forced || self.record_auto_resume_attempt(now_ms()) {
                                let changed = self.state.lock().history.conversation.end_turn(Some(now_ms()));
                                self.mark_dirty(changed);
                                network_resumes_this_turn += 1;
                                prompt = continuation_prompt_for(InterruptionReason::NetworkTimeout);
                                recovery = Some(InterruptionReason::NetworkTimeout);
                                continue;
                            } else {
                                self.settle_interrupted(InterruptionReason::NetworkTimeout, epoch);
                                return;
                            }
                        }
                    }
                }
            }
            let send_now = self.send_now.swap(false, Ordering::AcqRel);
            let (changed, next, archived) = {
                let mut s = self.state.lock();
                if self.shared.shut_down_since(epoch) {
                    return;
                }
                let changed = s.history.conversation.end_turn(Some(now_ms()));
                let archived = s.task.status == AgentStatus::Archived;
                let go_on = !archived
                    && match &result {
                        Ok(stop) => stop != "cancelled" || send_now,
                        Err(_) => false,
                    };
                let next = (go_on && !s.task.queue.is_empty()).then(|| s.task.queue.remove(0));
                if next.is_none() {
                    s.busy = false;
                    s.active_scheduled_turn = None;
                }
                (changed, next, archived)
            };
            self.mark_dirty(changed);
            if archived {
                self.persist_for_epoch(epoch);
                return;
            }
            if let Ok(stop) = &result
                && stop == "refusal"
            {
                if self.shared.shut_down_since(epoch) {
                    return;
                }
                self.push_entry(AgentEntry::Error { message: "The agent declined to continue.".into() });
            }
            match (next, result) {
                (Some(queued), _) => {
                    if self.shared.shut_down_since(epoch) {
                        return;
                    }
                    self.emit_task();
                    network_resumes_this_turn = 0;
                    capacity_retries = 0;
                    prompt = queued.prompt;
                    scheduled = queued.scheduled;
                    recovery = None;
                }
                (None, Ok(stop)) => {
                    let completed = stop != "cancelled";
                    if !self.finish_status_for_epoch(AgentStatus::Ready, None, completed, epoch) {
                        return;
                    }
                    if completed {
                        self.emit_attention(AgentAttentionReason::Finished);
                    }
                    if (self.mcp_reload_pending.swap(false, Ordering::AcqRel)
                        || self.skills_reload_pending.swap(false, Ordering::AcqRel)
                        || self.memory_reload_pending.swap(false, Ordering::AcqRel))
                        && self.state.lock().background_tasks.is_empty()
                    {
                        self.recycle_resumable_session();
                        return;
                    }
                    return self.release_when_idle();
                }
                (None, Err(failure)) => return self.fail(failure, epoch),
            }
        }
    }

    fn effective_recovery_window_mins(&self) -> u32 {
        let override_mins = self.state.lock().task.recovery_window_mins;
        override_mins.unwrap_or_else(|| self.shared.recovery_settings().0.minutes())
    }

    fn record_auto_resume_attempt(&self, now: f64) -> bool {
        let mut times = self.auto_resume_times.lock();
        while times.front().is_some_and(|&t| now - t > AUTO_RESUME_SLIDING_WINDOW_MS) {
            times.pop_front();
        }
        if times.len() >= MAX_AUTO_RESUMES_PER_WINDOW {
            return false;
        }
        times.push_back(now);
        true
    }

    async fn wait_for_network(&self, error_msg: &str, outage_started_ms: f64, epoch: u64) -> NetworkWaitOutcome {
        // Ensure status shows Running while holding the outage retry state.
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return NetworkWaitOutcome::ShutDown;
            }
            if s.task.status == AgentStatus::Starting {
                s.task.status = AgentStatus::Running;
            }
        }
        let provider = self.state.lock().task.provider.clone();
        let mut attempt: u32 = 1;
        let mut delay_ms = self.shared.network_probe_initial_ms.load(Ordering::Relaxed).max(10);
        let max_delay_ms = self.shared.network_probe_max_ms.load(Ordering::Relaxed).max(delay_ms);

        loop {
            if self.shared.shut_down_since(epoch) {
                return NetworkWaitOutcome::ShutDown;
            }
            if self.cancel_pending.load(Ordering::Acquire)
                || self.explicit_stop.load(Ordering::Acquire)
                || self.send_now.load(Ordering::Acquire)
            {
                self.set_retry(None);
                return NetworkWaitOutcome::Cancelled;
            }
            if self.force_resume_now.swap(false, Ordering::AcqRel) {
                self.set_retry(None);
                return NetworkWaitOutcome::Recovered { forced: true };
            }
            let window_mins = self.effective_recovery_window_mins();
            let deadline_ms = outage_started_ms + (window_mins as f64) * 60_000.0;
            let now = now_ms();
            if window_mins == 0 || now >= deadline_ms {
                self.set_retry(None);
                return NetworkWaitOutcome::Expired;
            }
            let wait_ms = delay_ms.min((deadline_ms - now).ceil().max(1.0) as u64);
            self.set_retry(Some(AgentRetry {
                attempt,
                max_retries: None,
                retry_at_ms: now + wait_ms as f64,
                error: Some(error_msg.to_owned()),
                deadline_ms: Some(deadline_ms),
            }));

            let notified = self.network_poke.notified();
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
                _ = notified => {}
            }

            if self.shared.shut_down_since(epoch) {
                return NetworkWaitOutcome::ShutDown;
            }
            if self.cancel_pending.load(Ordering::Acquire)
                || self.explicit_stop.load(Ordering::Acquire)
                || self.send_now.load(Ordering::Acquire)
            {
                self.set_retry(None);
                return NetworkWaitOutcome::Cancelled;
            }
            if self.force_resume_now.swap(false, Ordering::AcqRel) {
                self.set_retry(None);
                return NetworkWaitOutcome::Recovered { forced: true };
            }
            let window_mins = self.effective_recovery_window_mins();
            let deadline_ms = outage_started_ms + (window_mins as f64) * 60_000.0;
            if window_mins == 0 || now_ms() >= deadline_ms {
                self.set_retry(None);
                return NetworkWaitOutcome::Expired;
            }
            if self.shared.probe_network(&provider).await {
                self.set_retry(None);
                return NetworkWaitOutcome::Recovered { forced: false };
            }
            attempt = attempt.saturating_add(1);
            delay_ms = (delay_ms.saturating_mul(2)).min(max_delay_ms);
        }
    }

    fn cursor_at_capacity(&self, result: &Result<String, Failure>) -> bool {
        let s = self.state.lock();
        if s.task.provider != "cursor" {
            return false;
        }
        matches!(result, Ok(stop) if stop == "end_turn")
            && matches!(
                s.history.conversation.main.entries.last(),
                Some(AgentEntry::Agent { text }) if text.trim() == CURSOR_CAPACITY_MESSAGE
            )
    }

    async fn wait_for_cursor_retry(&self, attempt: usize, delay: Duration, epoch: u64) -> bool {
        #[cfg(test)]
        let delay = delay.min(Duration::from_millis(150));
        let until = tokio::time::Instant::now() + delay;
        self.set_retry(Some(AgentRetry {
            attempt: attempt as u32,
            max_retries: Some(CURSOR_RETRY_DELAYS.len() as u32),
            retry_at_ms: now_ms() + delay.as_secs_f64() * 1000.0,
            error: Some(CURSOR_CAPACITY_MESSAGE.into()),
            deadline_ms: None,
        }));
        loop {
            let notified = self.network_poke.notified();
            if self.shared.shut_down_since(epoch)
                || self.cancel_pending.load(Ordering::Acquire)
                || self.explicit_stop.load(Ordering::Acquire)
                || self.send_now.load(Ordering::Acquire)
            {
                return false;
            }
            if tokio::time::Instant::now() >= until {
                return true;
            }
            tokio::select! {
                _ = tokio::time::sleep_until(until) => {}
                _ = notified => {}
            }
        }
    }

    fn settle_interrupted(self: &Arc<Self>, reason: InterruptionReason, epoch: u64) {
        self.cancel_permissions();
        if reason == InterruptionReason::NetworkTimeout
            && let Some(live) = self.live.lock().take()
        {
            live.peer.kill();
        }
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let (dirty, is_delegation) = {
            let mut s = self.state.lock();
            let now = now_ms();
            let dirty = s.history.conversation.settle(now);
            let approval_mode = config::approval_fingerprint(&s.task.config);
            s.busy = false;
            s.active_scheduled_turn = None;
            if reason == InterruptionReason::NetworkTimeout {
                s.task.background.clear();
                s.background_tasks.clear();
            }
            s.change_status(AgentStatus::Ready, None);
            s.task.unread = true;
            s.task.interrupted = Some(Box::new(AgentInterrupted {
                reason,
                at_ms: now,
                was_waiting_for_input: false,
                approval_mode,
                auto_resume_once: false,
            }));
            (dirty, s.task.relation == TaskRelation::Delegation)
        };
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        self.mark_dirty(dirty);
        self.emit_task();
        self.emit_attention(AgentAttentionReason::Failed);
        if is_delegation {
            self.shared.delegation.finish_task(
                &self.id,
                "canceled",
                None,
                Some(format!("Interrupted ({reason:?})")),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
        if reason == InterruptionReason::CursorCapacity {
            self.release_when_idle();
        }
    }

    /// Drops an idle resumable live session so the next turn reloads it.
    fn recycle_resumable_session(&self) {
        self.mcp_reload_pending.store(false, Ordering::Release);
        let live = {
            let mut live = self.live.lock();
            if live.as_ref().is_some_and(|l| l.resumable && !l.peer.is_closed()) { live.take() } else { None }
        };
        if let Some(live) = live {
            tracing::debug!("agent task {}: recycling idle resumable session", self.id);
            live.peer.kill();
            self.clear_shown_background();
        }
    }

    async fn switch_discovered_model(&self, target: AgentConfigOption, value: String) -> IdeResult<()> {
        let provider = self.state.lock().task.provider.clone();
        let candidate = self.shared.paths.catalogs.listed_model(&self.shared, &provider, &value).ok_or_else(|| {
            IdeError::invalid(format!("{} has no value {value} in the current model catalog", target.name))
        })?;
        let selection = {
            let mut s = self.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            s.model_choice += 1;
            s.discovering_model = Some(s.model_choice);
            DiscoveringModel { state: &self.state, generation: s.model_choice }
        };
        let model_choice = selection.generation;
        // A prompt starting during the switch must not grab the peer we're about to recycle.
        let connecting = self.connecting.lock().await;
        {
            let s = self.state.lock();
            if s.model_choice != model_choice {
                return Ok(());
            }
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
        }
        let live = self.live.lock().clone();
        let result = if let Some(live) = live.as_ref().filter(|l| !l.peer.is_closed()) {
            let (method, mut params) = config::set_request(&target, &value);
            params["sessionId"] = json!(live.session);
            match live.peer.request::<_, Value>(method, params, None).await {
                Ok(reply) if config::accepts_model(&reply, &target.id, &value) => Ok(Some(reply)),
                Ok(_) => Err(format!("The agent did not switch to model {value}.")),
                Err(e) => Err(self.describe(e)),
            }
        } else {
            Ok(None)
        };

        let refused = match result {
            Ok(Some(reply)) => {
                let (config, model) = {
                    let mut s = self.state.lock();
                    if s.model_choice != model_choice {
                        return Ok(());
                    }
                    if s.task.status == AgentStatus::Archived {
                        return Err(IdeError::invalid("the task is archived"));
                    }
                    if let Some(options) = reply.get("configOptions") {
                        config::merge_update(&mut s.task.config, options);
                    } else if s.task.model.as_deref() != Some(value.as_str()) {
                        s.task.config.retain(|o| !config::is_per_model_option(o));
                    }
                    let model =
                        if let Some(i) = s.task.config.iter().position(|o| o.category.as_deref() == Some("model")) {
                            &mut s.task.config[i]
                        } else {
                            s.task.config.push(target.clone());
                            s.task.config.last_mut().unwrap()
                        };
                    if !model.values.iter().any(|v| v.value == value) {
                        model.values.push(candidate);
                    }
                    model.current = Some(value.clone());
                    s.task.model = Some(value.clone());
                    sync_usage_context_size(&mut s.task);
                    s.pending_model = None;
                    s.wanted.retain(|c| c.id != target.id);
                    s.wanted.push(AgentConfigChoice { id: target.id, value });
                    let model = s.task.model.clone().filter(|_| s.task.config.iter().any(config::is_per_model_option));
                    (s.task.config.clone(), model)
                };
                self.shared.remember(&provider, Some(&config), None, model.as_deref());
                self.persist();
                self.emit_task();
                return Ok(());
            }
            refused => refused,
        };
        {
            let s = self.state.lock();
            if s.model_choice != model_choice {
                return Ok(());
            }
            if s.session_id.is_none()
                || live.as_ref().is_some_and(|l| !l.resumable)
                || self.start_fresh.load(Ordering::Acquire)
            {
                return Err(IdeError::unavailable(
                    refused.err().unwrap_or_else(|| "The agent does not support resuming this session.".into()),
                ));
            }
            if s.busy || !s.background_tasks.is_empty() || !self.permissions.lock().is_empty() {
                return Err(IdeError::invalid("wait until the agent is done"));
            }
        }
        // Catalog discovery never owns the chat session. Let a newer model choice supersede it.
        drop(connecting);
        let options = self.shared.paths.catalogs.load_levels(&self.shared, &provider, &value).await;
        let _connecting = self.connecting.lock().await;
        {
            let mut s = self.state.lock();
            if s.model_choice != model_choice {
                return Ok(());
            }
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            if s.busy || !s.background_tasks.is_empty() || !self.permissions.lock().is_empty() {
                return Err(IdeError::invalid("wait until the agent is done"));
            }
            let options = options.map_err(IdeError::unavailable)?;
            let choices = s
                .pending_model
                .take()
                .filter(|pending| pending.model.value == value)
                .map(|pending| pending.choices)
                .unwrap_or_default();
            let retained_service_tier = self
                .shared
                .spec(&provider)
                .filter(|spec| spec.driver == provider::Driver::Codex)
                .and_then(|_| s.wanted.iter().find(|c| c.id == "service_tier").cloned());
            s.pending_model = Some(PendingModel {
                retained_service_tier,
                model: AgentConfigChoice { id: target.id, value },
                candidate: Some(candidate),
                options,
                choices,
            });
        }
        self.recycle_resumable_session();
        self.persist();
        self.emit_task();
        Ok(())
    }

    /// Stops the agent's process once the task has stayed idle for [`IDLE_RELEASE`], so
    /// finished tasks don't keep an agent (and what it started) running. Only an agent that
    /// reloads its session: the next message starts it again with the conversation intact.
    /// A turn's background tasks outlive it: the release waits for the last one, and the
    /// delay runs again once the agent reports it done.
    fn release_when_idle(self: &Arc<Self>) {
        let turn = self.turns.load(Ordering::Acquire);
        let epoch = self.idle_epoch.load(Ordering::Acquire);
        let shutdown = self.shared.shutdown_epoch();
        let delay = Duration::from_millis(self.shared.idle_release_ms.load(Ordering::Relaxed));
        let task = Arc::downgrade(self);
        self.shared.runtime.spawn(async move {
            tokio::time::sleep(delay).await;
            let Some(task) = task.upgrade() else { return };
            if task.shared.shut_down_since(shutdown)
                || task.turns.load(Ordering::Acquire) != turn
                || task.idle_epoch.load(Ordering::Acquire) != epoch
                || task.state.lock().busy
                || !task.permissions.lock().is_empty()
            {
                return;
            }
            // Stopping now would orphan what the agent still runs in the background: its
            // result would never reach the conversation. Wait for the last task; when it
            // is done, its report voids this schedule and starts the delay over.
            let waiting = !task.state.lock().background_tasks.is_empty()
                || !task.shared.delegation.running_children_of(&task.id).is_empty();
            if waiting && task.live.lock().as_ref().is_some_and(|l| l.resumable && !l.peer.is_closed()) {
                tracing::debug!("agent task {}: idle, waiting for its background tasks", task.id);
                task.release_when_idle();
                return;
            }
            let live = {
                let mut live = task.live.lock();
                if live.as_ref().is_some_and(|l| l.resumable && !l.peer.is_closed()) { live.take() } else { None }
            };
            if let Some(live) = live {
                tracing::debug!("agent task {}: idle, stopping the agent until the next message", task.id);
                live.peer.kill();
                task.clear_shown_background();
            }
        });
    }

    /// Ends a turn that failed: nothing it started stays open.
    fn fail(self: &Arc<Self>, failure: Failure, epoch: u64) {
        if self.shared.shut_down_since(epoch) {
            return;
        }
        self.cancel_permissions();
        let gone = self.live.lock().as_ref().is_none_or(|l| l.peer.is_closed());
        // The next message starts the agent again (loading the session): what failed may
        // be fixed outside it meanwhile (signed in, updated, another model chosen).
        if !gone && let Some(live) = self.live.lock().take() {
            live.peer.kill();
        }
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let failure_msg = failure.message.clone();
        let (dirty, is_delegation) = {
            let mut s = self.state.lock();
            let mut dirty = if gone { s.history.conversation.settle(now_ms()) } else { Vec::new() };
            let i = s.history.conversation.main.push(AgentEntry::Error { message: failure.message.clone() });
            dirty.push((None, i));
            s.task.background.clear();
            s.busy = false;
            s.active_scheduled_turn = None;
            match failure.limit {
                Some(resets) => {
                    s.task.resets_ms = resets;
                    s.change_status(AgentStatus::Limited, Some(failure.message));
                }
                None => s.change_status(AgentStatus::Failed, Some(failure.message)),
            }
            s.task.unread = true;
            (dirty, s.task.relation == TaskRelation::Delegation)
        };
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        self.mark_dirty(dirty);
        self.emit_task();
        self.emit_attention(AgentAttentionReason::Failed);
        if is_delegation {
            self.shared.delegation.finish_task(
                &self.id,
                "failed",
                None,
                Some(failure_msg),
                self.shared.delegation_cache_cap_bytes(),
            );
        }
    }

    /// Adds `prompt` to the running turn when the agent takes that; gives it back otherwise.
    async fn steer(self: &Arc<Self>, prompt: AgentPrompt) -> Result<(), AgentPrompt> {
        let live = self.live.lock().clone().filter(|l| l.capabilities.steer && !l.peer.is_closed());
        let running = {
            let s = self.state.lock();
            // During Cursor backoff the ACP turn has already ended. Send Now must
            // cancel the wait and dispatch the new prompt as a turn of its own.
            s.busy && s.task.status == AgentStatus::Running && !(s.task.provider == "cursor" && s.task.retry.is_some())
        };
        let Some((live, method)) = live
            .filter(|l| running && (prompt.images.is_empty() || l.capabilities.images))
            .and_then(|l| steer_method(&l.init).map(|m| (l, m)))
        else {
            return Err(prompt);
        };
        let content = self.content(&live, &prompt).await;
        let sent: Result<Value, RpcError> =
            live.peer.request(method, json!({ "sessionId": live.session, "prompt": content }), None).await;
        // `_session/steering` answers with an outcome: only `injected` joined the turn
        // (`promptRequired`: no turn is running any more).
        let sent = match sent {
            Ok(reply) => match reply.get("outcome").and_then(Value::as_str) {
                None | Some("injected") => Ok(()),
                Some(outcome) => Err(reply.get("reason").and_then(Value::as_str).unwrap_or(outcome).to_owned()),
            },
            Err(e) => Err(e.to_string()),
        };
        if let Err(e) = sent {
            // The turn ended meanwhile: the message waits for the next one instead.
            tracing::debug!("agent task {}: steering failed: {e}", self.id);
            return Err(prompt);
        }
        let attachments = prompt
            .files
            .iter()
            .map(|f| file_name(&f.0))
            .chain(prompt.images.iter().map(|i| i.name.clone().unwrap_or_else(|| "image".into())))
            .collect();
        self.push_entry(AgentEntry::User {
            text: prompt.text,
            attachments,
            images: prompt.images,
            sent_ms: Some(now_ms()),
            done_ms: None,
            steered: true,
            recovery: None,
            retry_attempt: None,
        });
        Ok(())
    }

    /// Adds the user's message to the conversation and shows the task starting.
    fn show_prompt(
        self: &Arc<Self>,
        prompt: &AgentPrompt,
        recovery: Option<InterruptionReason>,
        retry_attempt: Option<u32>,
        epoch: u64,
    ) -> bool {
        let attachments = prompt
            .files
            .iter()
            .map(|f| file_name(&f.0))
            .chain(prompt.images.iter().map(|i| i.name.clone().unwrap_or_else(|| "image".into())))
            .collect();
        // Launching the agent can take a while (`npx` fetches its adapter on first use).
        let starting = self.live.lock().as_ref().is_none_or(|l| l.peer.is_closed());
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return false;
        }
        let i = {
            let mut s = self.state.lock();
            s.pending_prompt = None;
            s.task.feedback.clear();
            s.consecutive_empty_feedback_checks = 0;
            let i = s.history.conversation.main.push(AgentEntry::User {
                text: prompt.text.clone(),
                attachments,
                images: prompt.images.clone(),
                sent_ms: Some(now_ms()),
                done_ms: None,
                steered: false,
                recovery,
                retry_attempt,
            });
            s.change_status(if starting { AgentStatus::Starting } else { AgentStatus::Running }, None);
            i
        };
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        self.mark_dirty([(None, i)]);
        self.emit_task();
        true
    }

    /// Sends one prompt, starting the agent first if needed; returns the stop reason.
    async fn turn(self: &Arc<Self>, prompt: &AgentPrompt, epoch: u64) -> Result<String, Failure> {
        self.turns.fetch_add(1, Ordering::AcqRel);
        self.turn_started.store(false, Ordering::Release);
        self.state.lock().task.resets_ms = None;
        let mut live = self.ensure_session(epoch).await.map_err(Failure::from)?;
        if self.shared.shut_down_since(epoch) {
            return Ok("cancelled".into());
        }
        // Stopped while the agent started: the prompt is never sent.
        if self.cancel_pending.load(Ordering::Acquire) {
            return Ok("cancelled".into());
        }
        self.resume_running(epoch);
        if !prompt.images.is_empty() && !live.capabilities.images {
            return Err(Failure::from("This agent can't read images.".to_owned()));
        }
        let shell = std::mem::take(&mut self.state.lock().shell_context);
        let with_shell = |mut content: Vec<Value>| {
            if !shell.is_empty() {
                content.insert(0, json!({ "type": "text", "text": shell.join("\n") }));
            }
            content
        };
        let mut content = with_shell(self.content(&live, prompt).await);
        let mut result: Result<Value, RpcError> =
            live.peer.request("session/prompt", json!({ "sessionId": live.session, "prompt": content }), None).await;
        if live.driver == provider::Driver::Copilot
            && !self.shared.shut_down_since(epoch)
            && !self.turn_started.load(Ordering::Acquire)
            && let Err(RpcError::Server { code, ref message, .. }) = result
            && is_headless_protocol_error(code)
            && !acp::auth_required(code, message)
        {
            tracing::warn!(
                "agent task {}: Copilot headless prompt failed ({message}); falling back to `copilot --acp`",
                self.id
            );
            if let Some(raw_spec) = self.shared.spec(&live.provider) {
                self.shared.mark_copilot_acp_fallback(&raw_spec);
            }
            live.peer.kill();
            *self.live.lock() = None;
            live = self.ensure_session(epoch).await.map_err(Failure::from)?;
            if self.shared.shut_down_since(epoch) {
                return Ok("cancelled".into());
            }
            if !prompt.images.is_empty() && !live.capabilities.images {
                return Err(Failure::from("This agent can't read images.".to_owned()));
            }
            content = with_shell(self.content(&live, prompt).await);
            result = live
                .peer
                .request("session/prompt", json!({ "sessionId": live.session, "prompt": content }), None)
                .await;
        }
        if self.shared.shut_down_since(epoch) {
            return Ok("cancelled".into());
        }
        match result {
            Ok(v) => {
                if let Some(tokens) = config::tokens_of(&v) {
                    self.state.lock().task.stats.tokens = Some(tokens);
                    self.emit_task();
                }
                Ok(v.get("stopReason").and_then(Value::as_str).unwrap_or("end_turn").to_owned())
            }
            Err(e) => Err(self.failure(e)),
        }
    }

    /// The prompt as ACP content blocks for `live`'s agent.
    async fn content(&self, live: &Live, prompt: &AgentPrompt) -> Vec<Value> {
        let contents = if live.embedded && !prompt.files.is_empty() {
            let files: Vec<PathBuf> = prompt.files.iter().map(|f| f.0.clone()).collect();
            tokio::task::spawn_blocking(move || files.iter().map(|f| embeddable(f)).collect()).await.unwrap_or_default()
        } else {
            Vec::new()
        };
        let collab = self.shared.collab_settings();
        let upload_dir = self.shared.paths.upload_dir();
        let can_delegate = collab.enabled && collab.delegation_enabled && {
            let s = self.state.lock();
            s.task.delegation_depth < collab.clamped_depth_limit()
                && s.task.mcp_overrides.get(ide_mcp::COLLAB_SERVER_NAME) != Some(&false)
        };
        if can_delegate {
            let providers: Vec<String> = self
                .shared
                .providers
                .read()
                .iter()
                .filter(|p| !provider::is_unlisted(p))
                .map(|p| p.id.clone())
                .collect();
            let mut wire_text = delegation::append_agent_mention_routing(&prompt.text, &providers);
            let team = self.state.lock().task.team.clone();
            if let Some(ref team) = team
                && team.enabled
            {
                let mut statuses = HashMap::new();
                for m in &team.members {
                    if let Some(ref child_id) = m.task_id {
                        let status = if self.shared.delegation.is_running(child_id) {
                            "running".to_owned()
                        } else if let Some(done) = self.shared.delegation.get_completed(child_id) {
                            done.status
                        } else {
                            "idle".to_owned()
                        };
                        statuses.insert(child_id.clone(), status);
                    }
                }
                wire_text = delegation::append_team_context(&wire_text, Some(team), &statuses);
            }
            if wire_text != prompt.text {
                let mut wire_prompt = prompt.clone();
                wire_prompt.text = wire_text;
                return blocks(&wire_prompt, &contents, upload_dir.as_deref());
            }
        }
        blocks(prompt, &contents, upload_dir.as_deref())
    }

    /// What a failed request means for the user: signed out, out of quota, or the agent's message.
    fn failure(&self, e: RpcError) -> Failure {
        if let Some(resets) = usage_limit(&e) {
            let message = match &e {
                RpcError::Server { message, .. } if !message.is_empty() => message.clone(),
                _ => "The usage limit was reached.".into(),
            };
            return Failure { message, limit: Some(resets), network: false };
        }
        let network = is_transient_network_error(&e);
        let guidance = self.live.lock().as_ref().map(|live| live.sign_in_message.clone());
        let message = self.sign_in_error(&e, guidance.as_deref()).unwrap_or_else(|| self.describe(e));
        Failure { message, limit: None, network }
    }

    fn sign_in_error(&self, e: &RpcError, guidance: Option<&str>) -> Option<String> {
        let RpcError::Server { code, message, .. } = e else { return None };
        if !acp::auth_required(*code, message) {
            return None;
        }
        tracing::warn!(task = %self.id, code, %message, "agent sign-in failed");
        let Some(guidance) = guidance else { return Some(message.clone()) };
        Some(if message.trim().is_empty() || guidance.contains(message) {
            guidance.to_owned()
        } else {
            format!("{guidance}\n\n{message}")
        })
    }

    /// Runs `method` and, on an auth error, tries the agent's own ACP `authenticate` once before retrying.
    /// A session open that lands while the agent is still activating its plugins fails with a
    /// retryable "service unavailable" (see [`acp::service_warming_up`]); waits that out with
    /// backoff rather than failing the task over a startup race.
    async fn request_with_auth(
        &self,
        peer: &acp::Conn,
        init: &acp::Negotiated,
        tried_auth: &mut bool,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcError> {
        let mut deadline = tokio::time::Instant::now() + WARMUP_WINDOW;
        let mut delay = WARMUP_DELAY;
        loop {
            let result = tokio::time::timeout_at(deadline, peer.request(method, &params, None))
                .await
                .unwrap_or(Err(RpcError::Timeout));
            let Err(error) = &result else {
                return result;
            };
            if !*tried_auth
                && let RpcError::Server { code, message, .. } = error
                && acp::auth_required(*code, message)
                && let Some(method_id) = init.agent_auth_method()
            {
                *tried_auth = true;
                let auth = peer.request::<_, Value>("authenticate", json!({ "methodId": method_id }), None);
                match tokio::time::timeout(WARMUP_WINDOW, auth).await.unwrap_or(Err(RpcError::Timeout)) {
                    Ok(_) => {
                        deadline = tokio::time::Instant::now() + WARMUP_WINDOW;
                        delay = WARMUP_DELAY;
                        continue;
                    }
                    Err(e) => tracing::debug!(task = %self.id, method_id, error = %e, "agent authenticate failed"),
                }
                return result;
            }
            if !acp::service_warming_up(error) || peer.is_closed() || tokio::time::Instant::now() + delay >= deadline {
                return result;
            }
            tracing::info!(task = %self.id, method, "agent still starting up; retrying session open in {delay:?}");
            tokio::time::sleep(delay).await;
            delay = (delay * 2).min(WARMUP_MAX_DELAY);
        }
    }

    /// A task holding a recorded session but none of its history (an import whose load failed or
    /// was cut short) that is idle and not yet loading it in this run.
    fn awaits_recorded_history(&self) -> bool {
        if self.recorded_load_started.load(Ordering::Acquire) || !self.adopts_replay() || self.live.lock().is_some() {
            return false;
        }
        let s = self.state.lock();
        !s.busy
            && s.session_id.is_some()
            && s.pending_native_fork.is_none()
            && RECORDED_SESSION_AGENTS.contains(&s.task.provider.as_str())
    }

    /// Opens the recorded session in the background, once per run: its replay shows the history
    /// before a first message (#312).
    fn load_recorded_session(self: &Arc<Self>, epoch: u64) {
        if self.recorded_load_started.swap(true, Ordering::AcqRel) {
            return;
        }
        let task = self.clone();
        self.shared.runtime.spawn(async move {
            match task.ensure_session_for(epoch, OpenFor::History).await {
                Ok(_) => task.release_when_idle(),
                Err(e) => tracing::warn!("agent task {}: loading its recorded session failed: {e}", task.id),
            }
        });
    }

    /// Installs a missing built-in ACP agent before its first launch. Concurrent sessions
    /// share one npm install; a failure becomes an actionable session error instead of a
    /// bare `command not found`.
    async fn ensure_agent_ready_for_launch(
        self: &Arc<Self>,
        id: &str,
        spec: &provider::ProviderSpec,
    ) -> Result<bool, SessionOpenError> {
        // Unit tests drive fake connectors; never reach the network for a real npm install.
        if cfg!(test) {
            return Ok(false);
        }
        let id = crate::catalog::canonical_id(id);
        if spec.source != AgentSource::Builtin {
            return Ok(false);
        }
        if provider::installed_with_env(spec.executable(), &spec.env) {
            return Ok(false);
        }
        let agent = crate::catalog::agent(id);
        let distribution = agent.map(|agent| agent.distribution).unwrap_or(crate::catalog::Distribution::Npx);
        let name = agent.map(|agent| agent.name.to_owned()).unwrap_or_else(|| spec.name.clone());
        if distribution == crate::catalog::Distribution::System {
            let hint = agent
                .and_then(|agent| agent.install_url)
                .map(|url| format!(" Install it from {url}."))
                .unwrap_or_default();
            return Err(SessionOpenError {
                message: format!("{name} is not installed.{hint}"),
                allow_acp_fallback: false,
            });
        }
        // A user-overridden command is the user's own path: report its missing executable
        // instead of pretending TangWorks can manage that install.
        if provider::builtin_spec(id).is_none_or(|builtin| spec.command != builtin.command) {
            return Ok(false);
        }
        if distribution == crate::catalog::Distribution::Npx && crate::cli_update::package(id).is_none() {
            return Ok(false);
        }
        let lock = crate::cli_update::install_lock(id);
        let this = self.clone();
        let spec = spec.clone();
        let installed_id = id.to_owned();
        let task = tokio::spawn(async move {
            let _guard = lock.lock().await;
            // Another session (or another window) may have installed it while we waited.
            let current = this.shared.spec(&installed_id).unwrap_or_else(|| spec.clone());
            if provider::installed_with_env(current.executable(), &current.env) {
                return Ok(true);
            }
            let cancel = ide_core::CancellationToken::new();
            let _watchdog = {
                let token = cancel.clone();
                let shared = this.shared.clone();
                let task = this.clone();
                let epoch = shared.shutdown_epoch();
                InstallWatchdog {
                    cancel: cancel.clone(),
                    task: tokio::spawn(async move {
                        while !token.is_cancelled() {
                            if shared.shut_down_since(epoch) || task.explicit_stop.load(Ordering::Acquire) {
                                token.cancel();
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                    }),
                }
            };
            let result: Result<(), SessionOpenError> = if distribution == crate::catalog::Distribution::Npx {
                let shared = this.shared.clone();
                let installed_id = installed_id.clone();
                let cancel = cancel.clone();
                let result = tokio::task::spawn_blocking(move || {
                    crate::cli_update::install_streamed(&shared.paths, &installed_id, &cancel, &|line| {
                        tracing::info!("agent {installed_id}: {line}");
                    })
                })
                .await
                .map_err(|e| SessionOpenError { message: e.to_string(), allow_acp_fallback: false })?
                .map_err(|e| SessionOpenError { message: e.message, allow_acp_fallback: false })?;
                match result {
                    crate::cli_update::AgentCliInstallResult::Installed => Ok(()),
                    crate::cli_update::AgentCliInstallResult::NodeRequired => {
                        let version = agent.and_then(|agent| agent.node_required).unwrap_or("a supported version");
                        Err(SessionOpenError {
                            message: format!(
                                "{name} needs Node.js {version} and npm. Install Node.js, then send the message again."
                            ),
                            allow_acp_fallback: false,
                        })
                    }
                    crate::cli_update::AgentCliInstallResult::Error { code } => Err(SessionOpenError {
                        message: format!("Couldn't install {name} ({code})."),
                        allow_acp_fallback: false,
                    }),
                }
            } else {
                let shared = this.shared.clone();
                let installed_id = installed_id.clone();
                let cancel = cancel.clone();
                let result = tokio::task::spawn_blocking(move || {
                    crate::binary_cache::install(&shared.paths, &installed_id, &cancel, &|event| {
                        if let ide_tools::InstallEvent::Line { text } = event {
                            tracing::info!("agent {installed_id}: {text}");
                        }
                    })
                })
                .await
                .map_err(|e| SessionOpenError { message: e.to_string(), allow_acp_fallback: false })?;
                result.map(|_| ()).map_err(|e| SessionOpenError {
                    message: crate::binary_install_failure(
                        &name,
                        &e.message,
                        agent.and_then(|agent| agent.install_url),
                    ),
                    allow_acp_fallback: false,
                })
            };
            result?;
            *this.shared.providers.write() = this.shared.paths.provider_specs();
            this.shared.probes.lock().clear();
            this.shared.emit(AgentEvent::Providers);
            Ok(true)
        });
        task.await.map_err(|e| SessionOpenError { message: e.to_string(), allow_acp_fallback: false })?
    }

    async fn ensure_session(self: &Arc<Self>, epoch: u64) -> Result<Live, String> {
        self.ensure_session_for(epoch, OpenFor::Message).await
    }

    async fn ensure_session_for(self: &Arc<Self>, epoch: u64, open_for: OpenFor) -> Result<Live, String> {
        let _guard = self.connecting.lock().await;
        if self.shared.shut_down_since(epoch) {
            return Err("The agent manager shut down.".into());
        }
        if let Some(live) = self.live.lock().clone()
            && !live.peer.is_closed()
        {
            return Ok(live);
        }
        let (provider_id, saved, pending) = {
            let s = self.state.lock();
            (s.task.provider.clone(), s.session_id.clone(), s.pending_model.clone())
        };
        let pending_model = pending.as_ref();
        let mut raw_spec = self.shared.spec(&provider_id).ok_or_else(|| format!("unknown agent {provider_id}"))?;
        if self.ensure_agent_ready_for_launch(&provider_id, &raw_spec).await.map_err(|e| e.message)? {
            raw_spec = self.shared.spec(&provider_id).ok_or_else(|| format!("unknown agent {provider_id}"))?;
        }
        let can_fallback =
            raw_spec.driver == provider::Driver::Copilot && !self.shared.uses_copilot_acp_fallback(&raw_spec);
        let primary_spec = if raw_spec.driver == provider::Driver::Copilot && !can_fallback {
            native::copilot::acp_fallback_spec(&raw_spec)
        } else {
            raw_spec.clone()
        };
        let opened =
            match self.open_session(&provider_id, primary_spec, open_for, saved.clone(), pending_model, epoch).await {
                Ok(live) => Ok(live),
                Err(err) if can_fallback && err.allow_acp_fallback && !self.shared.shut_down_since(epoch) => {
                    tracing::warn!(
                        "agent task {}: Copilot headless session setup failed ({}); falling back to `copilot --acp`",
                        self.id,
                        err.message
                    );
                    self.shared.mark_copilot_acp_fallback(&raw_spec);
                    let acp_spec = native::copilot::acp_fallback_spec(&raw_spec);
                    self.open_session(&provider_id, acp_spec, open_for, saved, pending_model, epoch).await
                }
                Err(err) => Err(err),
            };
        let live = match opened {
            Ok(live) => live,
            Err(err) => {
                if !self.shared.shut_down_since(epoch) {
                    let mut s = self.state.lock();
                    if pending.is_some() && s.pending_model == pending {
                        s.pending_model = None;
                        drop(s);
                        self.persist_for_epoch(epoch);
                        self.emit_task();
                    }
                }
                return Err(err.message);
            }
        };
        let mut slot = self.live.lock();
        if self.shared.shut_down_since(epoch) || live.peer.is_closed() {
            drop(slot);
            *self.connecting_peer.lock() = None;
            live.peer.kill();
            return Err("The agent manager shut down.".into());
        }
        *slot = Some(live.clone());
        drop(slot);
        *self.connecting_peer.lock() = None;
        Ok(live)
    }

    async fn open_session(
        self: &Arc<Self>,
        provider_id: &str,
        spec: provider::ProviderSpec,
        open_for: OpenFor,
        saved: Option<String>,
        pending_model: Option<&PendingModel>,
        epoch: u64,
    ) -> Result<Live, SessionOpenError> {
        let verified_cwd = self
            .verify_worktree_cwd_confined()
            .map_err(|e| SessionOpenError { message: e.to_string(), allow_acp_fallback: false })?;
        let cwd = verified_cwd.as_path();
        let launch_cwd = cwd.to_path_buf();
        let mut spec = tokio::task::spawn_blocking(move || {
            spec.resolve_for_launch_with_copilot_env(&launch_cwd, provider::prefer_stored_copilot_auth())
        })
        .await
        .map_err(|e| SessionOpenError { message: e.to_string(), allow_acp_fallback: false })?
        .map_err(|e| SessionOpenError { message: e, allow_acp_fallback: false })?;
        if self.shared.shut_down_since(epoch) {
            return Err(SessionOpenError { message: "The agent manager shut down.".into(), allow_acp_fallback: false });
        }
        let memory_delivery = self.stage_memory(provider_id, cwd).await;
        if spec.driver == provider::Driver::Acp && provider::is_copilot_provider(provider_id) {
            let mcp_overrides = self.state.lock().task.mcp_overrides.clone();
            for name in self.shared.mcp_servers_off_for_session(provider_id, &mcp_overrides) {
                spec.args.push("--disable-mcp-server".into());
                spec.args.push(name);
            }
            if let Some(mem) = memory_delivery.as_ref() {
                if mem.copilot_enable_memory == Some(true) {
                    spec.args.push("--enable-memory".into());
                }
                if mem.copilot_exclude_store_memory {
                    spec.args.push("--excluded-tools".into());
                    spec.args.push("store_memory".into());
                }
                if mem.copilot_disable_custom_instructions {
                    spec.args.push("--no-custom-instructions".into());
                }
            }
        }
        self.stderr.lock().clear();
        self.config_sent.lock().clear();
        let weak = Arc::downgrade(self);
        let on_stderr: Box<dyn Fn(String) + Send + Sync> = Box::new(move |line| {
            if let Some(t) = weak.upgrade()
                && !t.shared.shut_down_since(epoch)
            {
                let mut buf = t.stderr.lock();
                if buf.len() == STDERR_LINES {
                    buf.pop_front();
                }
                buf.push_back(line);
            }
        });
        // Speaks ACP v1 or v2, whichever the agent chooses; the task sees v1 either way.
        let host_tools = spec.host_tools().hosts_channels();
        let client = Client::new(self, epoch, saved.as_deref().filter(|_| pending_model.is_some()), cwd, host_tools);
        let handler = acp::Dialect::wrap(client.clone());
        let raw_peer =
            (self.shared.connector)(&spec, cwd, handler.clone(), on_stderr).map_err(|e| SessionOpenError {
                message: format!("Couldn't start {} (`{}`): {e}", spec.name, spec.command),
                allow_acp_fallback: !native::copilot::is_missing_binary_error(&e),
            })?;
        let mut stop_on_err = OpeningPeer::register(self, raw_peer.clone(), epoch).ok_or_else(|| SessionOpenError {
            message: "The agent manager shut down.".into(),
            allow_acp_fallback: false,
        })?;
        let peer = acp::Conn::new(raw_peer.clone(), handler);

        let init = peer.initialize(&client_info(), host_tools).await.map_err(|e| {
            let is_auth = matches!(&e, RpcError::Server { code, message, .. } if acp::auth_required(*code, message));
            SessionOpenError { message: self.describe(e), allow_acp_fallback: !is_auth }
        })?;
        if let Some(args) = init.auth_methods.iter().find_map(|method| {
            if method.get("type").and_then(Value::as_str) != Some("terminal") {
                return None;
            }
            method.get("args")?.as_array()?.iter().map(|v| v.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()
        }) {
            self.shared.terminal_auth_args.write().insert(provider_id.to_owned(), args);
        }
        let sign_in_message = spec.sign_in_message(&init.auth_methods);
        let can_load = init.load_session();
        let (capabilities, embedded) = capabilities_of(&init);
        let (mcp_overrides, project_root) = {
            let s = self.state.lock();
            (s.task.mcp_overrides.clone(), s.task.project_root.clone().map(|p| p.0))
        };
        let collab_on = self.shared.collab_settings().any_tool_enabled()
            && mcp_overrides.get(ide_mcp::COLLAB_SERVER_NAME) != Some(&false);
        let needs_nonce = mcp_overrides.get(mcp::BUILTIN_MCP_NAME) != Some(&false) || collab_on;
        let mcp_nonce = if !needs_nonce {
            None
        } else {
            ide_mcp::mint_session_nonce().ok().map(|nonce| {
                self.shared
                    .mcp_session_nonces
                    .lock()
                    .insert(nonce.clone(), McpNonceOwner { task_id: self.id.clone(), peer: raw_peer });
                Arc::new(McpSessionNonceGuard { nonces: self.shared.mcp_session_nonces.clone(), nonce })
            })
        };
        let mcp_root = project_root.as_deref().unwrap_or(cwd);
        let mcp_servers = self.shared.mcp_servers_for_session(
            provider_id,
            &init,
            &mcp_overrides,
            mcp_nonce.as_ref().map(|g| g.nonce.as_str()),
            Some(mcp_root),
        );
        let roots = self.shared.additional_directories(&init, cwd, project_root.as_deref());
        let skills_delivery = self.stage_skills(stage_key(spec.driver), cwd).await;
        // Agents that compare canonical paths fail in a symlinked directory (macOS `/tmp`).
        let cwd_s = dunce::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf()).to_string_lossy().into_owned();
        let pending_native_fork = self.state.lock().pending_native_fork.clone();

        let mut opening_params =
            session_params(&cwd_s, &mcp_servers, skills_delivery.as_ref(), memory_delivery.as_ref(), &roots);
        if spec.driver == provider::Driver::Codex {
            let s = self.state.lock();
            let mut wanted = s.wanted.clone();
            if let Some(pending) = pending_model {
                pending.apply(&mut wanted, &s.task.config);
            }
            // Restore intent even when the resumed model cannot expose the Fast control.
            if let Some(fast) =
                wanted.iter().find(|c| c.id == "service_tier").and_then(|c| c.value.parse::<bool>().ok())
            {
                opening_params["_meta"]["openidea"]["codexFast"] = json!(fast);
            }
        }

        let mut tried_auth = false;
        let mut session = None;
        if let Some(fork) = pending_native_fork {
            if !capabilities.fork {
                return Err(SessionOpenError {
                    message: "the agent can't continue a recorded session".into(),
                    allow_acp_fallback: false,
                });
            }
            let mut params = opening_params.clone();
            params["sessionId"] = json!(&fork.source);
            if let Some(target) = &fork.target {
                match params["_meta"].as_object_mut() {
                    Some(meta) => {
                        if let Some(openidea) = meta.entry("openidea").or_insert_with(|| json!({})).as_object_mut() {
                            openidea.insert("forkSessionId".into(), json!(target));
                        }
                    }
                    None => params["_meta"] = json!({ "openidea": { "forkSessionId": target } }),
                }
            }
            let reply = self
                .request_with_auth(&peer, &init, &mut tried_auth, "session/fork", params)
                .await
                .map_err(|e| SessionOpenError { message: self.describe(e), allow_acp_fallback: false })?;
            let id = reply
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| SessionOpenError {
                    message: "the agent returned no session".into(),
                    allow_acp_fallback: false,
                })?
                .to_owned();
            session = Some((id, reply));
        } else {
            let start_fresh = self.start_fresh.load(Ordering::Acquire);
            if pending_model.is_some() && (saved.is_none() || !can_load || start_fresh) {
                return Err(SessionOpenError {
                    message: "The agent does not support resuming this session.".into(),
                    allow_acp_fallback: false,
                });
            }
            if let (Some(id), true, false) = (saved, can_load, start_fresh) {
                // The replay goes before what this turn already showed (the user's message).
                let shown = self.adopts_replay().then(|| self.take_entries());
                self.replaying.store(true, Ordering::Release);
                let mut params = opening_params.clone();
                params["sessionId"] = json!(&id);
                let loaded = self.request_with_auth(&peer, &init, &mut tried_auth, "session/load", params).await;
                tokio::time::sleep(REPLAY_GRACE).await;
                self.replaying.store(false, Ordering::Release);
                if let Some(shown) = shown {
                    if loaded.is_ok() {
                        self.adopting_replay.store(false, Ordering::Release);
                        let changed = self.state.lock().history.conversation.end_turn(None);
                        self.mark_dirty(changed);
                    } else {
                        // A failed load may still have replayed part of it.
                        self.take_entries();
                    }
                    for entry in shown {
                        self.push_entry(entry);
                    }
                }
                match loaded {
                    Ok(v) => session = Some((id, v)),
                    // Not silently: a new session would lose the conversation and replace the saved id.
                    Err(e) => {
                        if self.shared.shut_down_since(epoch) {
                            return Err(SessionOpenError {
                                message: "The agent manager shut down.".into(),
                                allow_acp_fallback: false,
                            });
                        }
                        tracing::info!("agent task {}: session/load failed: {e}", self.id);
                        if let Some(message) = self.sign_in_error(&e, Some(&sign_in_message)) {
                            return Err(SessionOpenError { message, allow_acp_fallback: false });
                        }
                        // Warm-up, timeouts and writer conflicts can clear before the next attempt,
                        // and only a message whose failure the user sees may give up the session.
                        let writer_conflict = spec.driver == provider::Driver::Codex
                            && matches!(&e, RpcError::Server { message, .. } if message.contains("already has an active writer"));
                        if acp::service_warming_up(&e)
                            || matches!(e, RpcError::Timeout)
                            || writer_conflict
                            || pending_model.is_some()
                            || open_for == OpenFor::History
                        {
                            return Err(SessionOpenError {
                                message: format!(
                                    "Couldn't reopen this conversation's {} session: {}",
                                    spec.name,
                                    self.describe(e)
                                ),
                                allow_acp_fallback: false,
                            });
                        }
                        self.start_fresh.store(true, Ordering::Release);
                        return Err(SessionOpenError {
                            message: format!(
                                "Couldn't reopen this conversation's {} session: {}\n\nSend the message again to \
                                 continue in a new session. The agent won't see the earlier conversation.",
                                spec.name,
                                self.describe(e)
                            ),
                            allow_acp_fallback: false,
                        });
                    }
                }
            }
        }
        let resumed = session.is_some();
        let (session_id, result) = match session {
            Some(s) => s,
            None => {
                let mut params = opening_params;
                if self.state.lock().ephemeral {
                    mark_ephemeral(&mut params);
                }
                let v = self.request_with_auth(&peer, &init, &mut tried_auth, "session/new", params).await.map_err(
                    |e| match self.sign_in_error(&e, Some(&sign_in_message)) {
                        Some(msg) => SessionOpenError { message: msg, allow_acp_fallback: false },
                        None => SessionOpenError { message: self.describe(e), allow_acp_fallback: true },
                    },
                )?;
                let id = v
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| SessionOpenError {
                        message: "the agent returned no session".into(),
                        allow_acp_fallback: true,
                    })?
                    .to_owned();
                (id, v)
            }
        };

        // A fork of an earlier point: the copied session still has the later turns.
        let pending = std::mem::take(&mut self.state.lock().pending_rollback);
        if pending > 0 {
            if resumed && capabilities.rollback {
                let params = json!({ "sessionId": session_id, "turns": pending });
                if let Err(e) = peer.request::<_, Value>("_openidea/rollback", params, None).await {
                    tracing::warn!("agent task {}: dropping {pending} forked turns failed: {e}", self.id);
                }
            } else {
                tracing::warn!("agent task {}: can't drop {pending} forked turns", self.id);
            }
        }

        // The session's settings, then the user's choices on top.
        // A session that reports none keeps the last known ones, but what is set is unknown.
        let mut reported = config::options_of(&result);
        if let Some(update) = client.take_opening_config()
            && let Some(config) = update.get("configOptions")
            && reported.iter().all(|o| o.category.as_deref() != Some("model"))
        {
            config::merge_update(&mut reported, config);
        }
        let known = !reported.is_empty();
        if known {
            self.shared.remember(provider_id, Some(&reported), None, model_of(&reported).as_deref());
        }
        let (mut options, mut wanted, ceiling_active, effective_perm_mode) = {
            let s = self.state.lock();
            let options = if known { reported } else { s.task.config.clone() };
            let mut wanted = s.wanted.clone();
            if let Some(pending) = pending_model {
                pending.apply(&mut wanted, &s.task.config);
            }
            let auto_perm = s.task.automation.as_ref().map(|a| a.permissions.unwrap_or_default());
            let sched_perm = s.active_scheduled_turn.as_ref().map(|m| m.permissions);
            let ceiling_active = auto_perm.is_some() || sched_perm.is_some();
            let effective_perm_mode = sched_perm.unwrap_or(auto_perm);
            (options, wanted, ceiling_active, effective_perm_mode)
        };
        config::add_client_options(provider_id, &mut options);
        let interactive = self
            .shared
            .new_task_approvals
            .read()
            .as_ref()
            .map(|h| h())
            .unwrap_or(ide_core::settings::NewTaskApprovals::Bypass);
        if ceiling_active {
            // Compute clamped choices on a scratch copy of `options` so `options[i].current` still
            // reflects what the CLI reported and the `wanted` loop below sends any needed downgrade!
            let mut scratch = options.clone();
            config::clamp_automation_permissions(
                provider_id,
                effective_perm_mode,
                interactive,
                &mut scratch,
                &mut wanted,
            );
        }
        // Changing model can replace the effort / context-tier choices; validate those only afterwards.
        wanted.sort_by_key(|c| {
            if let Some(pending) = pending_model {
                if c == &pending.model {
                    return 0;
                }
                if pending.choices.contains(c) {
                    return 2;
                }
            }
            match options.iter().find(|o| o.id == c.id) {
                Some(o) if o.category.as_deref() == Some("model") => 0,
                Some(o) if config::is_per_model_option(o) => 2,
                _ => 1,
            }
        });
        let mut model_options = known;
        for choice in &wanted {
            let pending = pending_model.is_some_and(|p| &p.model == choice);
            let explicit = pending_model.is_some_and(|p| p.choices.contains(choice));
            if pending
                && !options.iter().any(|o| {
                    o.id == choice.id
                        && (o.values.iter().any(|v| v.value == choice.value)
                            || (known && o.current.as_deref() == Some(choice.value.as_str())))
                })
            {
                return Err(SessionOpenError {
                    message: format!("The reloaded session does not offer model {}.", choice.value),
                    allow_acp_fallback: false,
                });
            }
            if explicit
                && (!model_options
                    || !options.iter().any(|o| {
                        o.id == choice.id
                            && config::is_per_model_option(o)
                            && o.values.iter().any(|v| v.value == choice.value)
                    }))
            {
                return Err(SessionOpenError {
                    message: format!("The selected model no longer offers {} value {}.", choice.id, choice.value),
                    allow_acp_fallback: false,
                });
            }
            // An option the session doesn't offer yet is set once it does (`apply_late_choices`).
            let Some(o) = options.iter().find(|o| o.id == choice.id).cloned() else { continue };
            if o.id == config::CURSOR_APPROVAL {
                if o.values.iter().any(|v| v.value == choice.value) {
                    options.iter_mut().find(|o| o.id == choice.id).unwrap().current = Some(choice.value.clone());
                }
                continue;
            }
            if config::is_per_model_option(&o) && !model_options {
                continue;
            }
            // A displayed tier can be inherited. Preserve an explicit Fast/Standard choice
            // even when it currently looks the same, so subsequent turns receive the override.
            let already =
                o.id != "service_tier" && (known || explicit) && o.current.as_deref() == Some(choice.value.as_str());
            if already || !o.values.iter().any(|v| v.value == choice.value) {
                continue;
            }
            let required_ceiling_opt = ceiling_active && config::is_approval_option(&o);
            self.config_sent.lock().insert((choice.id.clone(), choice.value.clone()));
            let (method, mut params) = config::set_request(&o, &choice.value);
            params["sessionId"] = json!(session_id);
            match peer.request::<_, Value>(method, params, None).await {
                Ok(reply) => {
                    let observed = client.take_opening_config();
                    let report =
                        if reply.get("configOptions").is_some() { &reply } else { observed.as_ref().unwrap_or(&reply) };
                    if pending && !config::accepts_model(report, &o.id, &choice.value) {
                        return Err(SessionOpenError {
                            message: format!("The reloaded session did not switch to model {}.", choice.value),
                            allow_acp_fallback: false,
                        });
                    }
                    if let Some(fresh) = report.get("configOptions") {
                        config::merge_update(&mut options, fresh);
                        if explicit
                            && !options.iter().any(|option| {
                                option.id == choice.id && option.current.as_deref() == Some(choice.value.as_str())
                            })
                        {
                            return Err(SessionOpenError {
                                message: format!(
                                    "The selected model did not accept {} value {}.",
                                    choice.id, choice.value
                                ),
                                allow_acp_fallback: false,
                            });
                        }
                        model_options = true;
                    } else {
                        if o.category.as_deref() == Some("model") {
                            if o.current.as_deref() != Some(choice.value.as_str()) {
                                options.retain(|o| !config::is_per_model_option(o));
                            }
                            model_options = false;
                        }
                        if let Some(o) = options.iter_mut().find(|o| o.id == choice.id) {
                            o.current = Some(choice.value.clone());
                        }
                    }
                }
                Err(e) if pending || explicit || required_ceiling_opt => {
                    return Err(SessionOpenError { message: self.describe(e), allow_acp_fallback: false });
                }
                Err(e) => tracing::warn!("agent task {}: setting {} to {} failed: {e}", self.id, o.id, choice.value),
            }
        }
        if ceiling_active {
            config::verify_automation_ceiling(provider_id, effective_perm_mode, interactive, &options)
                .map_err(|message| SessionOpenError { message, allow_acp_fallback: false })?;
        }
        if self.shared.shut_down_since(epoch) {
            return Err(SessionOpenError { message: "The agent manager shut down.".into(), allow_acp_fallback: false });
        }
        let model = model_of(&options).filter(|_| model_options);
        self.shared.remember(provider_id, Some(&options), None, model.as_deref());
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return Err(SessionOpenError {
                    message: "The agent manager shut down.".into(),
                    allow_acp_fallback: false,
                });
            }
            if let Some(pending) = pending_model {
                if s.pending_model.as_ref() != Some(pending) {
                    return Err(SessionOpenError {
                        message: "The pending model settings changed while reopening the session.".into(),
                        allow_acp_fallback: false,
                    });
                }
                let TaskState { task, wanted, .. } = &mut *s;
                pending.apply(wanted, &task.config);
            }
            s.task.model = model_of(&options).or(s.task.model.take());
            s.task.config = options;
            s.pending_model = None;
            s.task.capabilities = capabilities;
            s.session_id = Some(session_id.clone());
            // The recorded session is forked (or the fork resumed): the one-shot intent is spent.
            s.pending_native_fork = None;
            self.start_fresh.store(false, Ordering::Release);
            // The (re)started process runs nothing yet: whatever it reports next is all of it.
            s.background_tasks = Vec::new();
            s.task.background.clear();
            *client.opening_config.lock() = None;
        }
        self.persist_soon_for_epoch(epoch);
        self.emit_task();
        stop_on_err.hand_off();
        Ok(Live {
            provider: provider_id.to_owned(),
            driver: spec.driver,
            sign_in_message,
            peer,
            session: session_id,
            capabilities,
            embedded,
            resumable: can_load,
            init,
            mcp_nonce,
        })
    }

    /// Sends the user's choices that the session offers only now: an option advertised
    /// after the session started, or a value that appears once a model that has it runs.
    fn apply_late_choices(self: &Arc<Self>) {
        let Some(live) = self.live.lock().clone().filter(|l| !l.peer.is_closed()) else { return };
        let due: Vec<(AgentConfigOption, String)> = {
            let s = self.state.lock();
            let mut sent = self.config_sent.lock();
            s.wanted
                .iter()
                .filter_map(|c| {
                    let o = s.task.config.iter().find(|o| o.id == c.id && o.id != config::CURSOR_APPROVAL)?;
                    let due = o.current.as_deref() != Some(c.value.as_str())
                        && o.values.iter().any(|v| v.value == c.value)
                        && sent.insert((c.id.clone(), c.value.clone()));
                    due.then(|| (o.clone(), c.value.clone()))
                })
                .collect()
        };
        if due.is_empty() {
            self.approve_pending();
            return;
        }
        let task = self.clone();
        let epoch = self.shared.shutdown_epoch();
        self.shared.runtime.spawn(async move {
            for (option, value) in due {
                if task.shared.shut_down_since(epoch) {
                    return;
                }
                let (method, mut params) = config::set_request(&option, &value);
                params["sessionId"] = json!(live.session);
                match live.peer.request::<_, Value>(method, params, None).await {
                    Ok(reply) => {
                        let mut s = task.state.lock();
                        if task.shared.shut_down_since(epoch) {
                            return;
                        }
                        if let Some(fresh) = reply.get("configOptions") {
                            config::merge_update(&mut s.task.config, fresh);
                        } else if option.category.as_deref() == Some("model") {
                            s.task.config.retain(|o| !config::is_per_model_option(o));
                        }
                        if let Some(o) = s.task.config.iter_mut().find(|o| o.id == option.id) {
                            o.current = Some(value);
                        }
                        s.task.model = model_of(&s.task.config).or(s.task.model.take());
                        sync_usage_context_size(&mut s.task);
                        // As in `set_config`: a copy without per-model options can't vouch for them.
                        let model = s.task.model.clone().filter(|_| {
                            reply.get("configOptions").is_some()
                                || (option.category.as_deref() != Some("model")
                                    && s.task.config.iter().any(config::is_per_model_option))
                        });
                        let (provider, options) = (s.task.provider.clone(), s.task.config.clone());
                        drop(s);
                        task.shared.remember(&provider, Some(&options), None, model.as_deref());
                    }
                    Err(e) if task.shared.shut_down_since(epoch) => {
                        let _ = e;
                        return;
                    }
                    Err(e) => tracing::warn!("agent task {}: setting {} to {value} failed: {e}", task.id, option.id),
                }
            }
            if task.shared.shut_down_since(epoch) {
                return;
            }
            task.approve_pending();
            task.persist_soon_for_epoch(epoch);
            task.emit_task();
        });
    }

    /// A user-facing message for a failed request, with the agent's last stderr lines when it died.
    fn describe(&self, e: RpcError) -> String {
        let warming = acp::service_warming_up(&e);
        match e {
            RpcError::Closed => {
                let tail: Vec<String> = self.stderr.lock().iter().cloned().collect();
                if tail.is_empty() {
                    "The agent process exited.".into()
                } else {
                    format!("The agent process exited:\n{}", tail.join("\n"))
                }
            }
            RpcError::Server { message, data, .. } => {
                let text = with_details(message, data.as_ref());
                if warming {
                    format!("{text}\n\nThe agent hasn't finished starting up. Try again in a moment.")
                } else {
                    text
                }
            }
            RpcError::Timeout => "The agent timed out. Try again in a moment.".into(),
            e => e.to_string(),
        }
    }

    /// Applies a `session/update` of session `session` (the task's, or one of its subagents').
    #[cfg(test)]
    fn on_update(self: &Arc<Self>, session: Option<&str>, update: &Value) {
        self.on_update_for_epoch(session, update, self.shared.shutdown_epoch());
    }

    fn on_update_for_epoch(self: &Arc<Self>, session: Option<&str>, update: &Value, epoch: u64) {
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
        // A subagent's title, settings and usage are its own, not the task's.
        if self.state.lock().history.conversation.owner(session).is_some() {
            if !SESSION_STATE.contains(&kind) && (!self.replaying.load(Ordering::Acquire) || self.adopts_replay()) {
                self.apply(session, kind, update, epoch);
            }
            return;
        }
        if kind == RETRY_UPDATE {
            if !self.replaying.load(Ordering::Acquire) {
                self.set_retry(retry_of(update, now_ms()));
            }
            return;
        }
        if kind == LIMITS_UPDATE {
            if !self.replaying.load(Ordering::Acquire) {
                let provider = self.state.lock().task.provider.clone();
                self.shared.emit(AgentEvent::Limits { provider, limits: config::limits_of(update) });
            }
            return;
        }
        if kind == BACKGROUND_TASKS_UPDATE {
            if !self.replaying.load(Ordering::Acquire) {
                let tasks = update.get("tasks").and_then(Value::as_array).cloned().unwrap_or_default();
                // The last one finished while the agent is up: the usual delay starts over.
                if self.set_background_tasks(tasks) {
                    self.release_when_idle();
                }
            }
            return;
        }
        if kind == "session_info_update" {
            let depth = update.pointer("/_meta/hermes/sessionProvenance/compressionDepth").and_then(Value::as_u64);
            if let Some(depth) = depth.and_then(|d| u32::try_from(d).ok()) {
                let changed = {
                    let mut s = self.state.lock();
                    std::mem::replace(&mut s.task.stats.compressions, depth) != depth
                };
                if changed {
                    self.persist_soon_for_epoch(epoch);
                    self.emit_task();
                }
            }
            // The agent's own title for the session replaces the first line of the prompt,
            // unless the user named the task.
            let title = update.get("title").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty());
            if let Some(title) = title {
                // Check and write under one lock: a rename landing between them would be lost.
                let mut s = self.state.lock();
                let user_named = update.get("userNamed").and_then(Value::as_bool) == Some(true);
                let flag_changed = user_named && !s.title_renamed;
                if user_named {
                    s.title_renamed = true;
                }
                if (user_named || !s.title_renamed) && s.task.title != title {
                    s.task.title = title.to_owned();
                    drop(s);
                    self.persist_soon_for_epoch(epoch);
                    self.emit_task();
                } else if flag_changed {
                    drop(s);
                    self.persist_soon_for_epoch(epoch);
                    self.emit_task();
                }
            }
            return;
        }
        // Session state (also while `session/load` replays history).
        let provider = self.state.lock().task.provider.clone();
        let task_changed = {
            let mut s = self.state.lock();
            match kind {
                "config_option_update" => {
                    if let Some(options) = update.get("configOptions") {
                        config::merge_update(&mut s.task.config, options);
                        s.task.model = model_of(&s.task.config).or(s.task.model.take());
                    }
                    true
                }
                "current_mode_update" => {
                    if let Some(mode) = update.get("currentModeId").and_then(Value::as_str) {
                        config::set_mode(&mut s.task.config, mode);
                    }
                    true
                }
                "available_commands_update" => {
                    s.task.commands = config::commands_of(update, &provider);
                    true
                }
                "usage_update" => {
                    let prev_cost = s.task.usage.as_ref().and_then(|u| u.cost.clone());
                    s.task.usage = config::usage_of(update)
                        .map(|mut u| {
                            if u.cost.is_none() {
                                u.cost = prev_cost;
                            }
                            u
                        })
                        .or(s.task.usage.take());
                    true
                }
                _ => false,
            }
        };
        if task_changed {
            let (config, commands, model) = {
                let s = self.state.lock();
                (
                    s.task.config.clone(),
                    s.task.commands.clone(),
                    s.task.model.clone().filter(|_| kind == "config_option_update"),
                )
            };
            self.shared.remember(&provider, Some(&config), Some(&commands), model.as_deref());
            if kind != "usage_update" {
                self.persist_soon_for_epoch(epoch);
            }
            self.emit_task();
            if kind == "config_option_update" && !self.replaying.load(Ordering::Acquire) {
                self.apply_late_choices();
            }
            if !self.replaying.load(Ordering::Acquire) && kind == "current_mode_update" {
                self.approve_pending();
            }
            return;
        }
        if self.replaying.load(Ordering::Acquire) {
            if self.adopts_replay() {
                if kind == "user_message_chunk" {
                    self.adopt_user_chunk(update);
                } else {
                    self.apply(session, kind, update, epoch);
                }
            }
            return;
        }
        // The first sign that the agent took the prompt: a stop sent before it is repeated.
        if !self.turn_started.swap(true, Ordering::AcqRel)
            && self.cancel_pending.load(Ordering::Acquire)
            && let Some(live) = self.live.lock().clone()
        {
            let _ = live.peer.notify("session/cancel", json!({ "sessionId": live.session }));
        }
        self.apply(session, kind, update, epoch);
    }

    fn adopts_replay(&self) -> bool {
        self.adopting_replay.load(Ordering::Acquire)
    }

    /// A user message of the adopted history: live turns show the user's own, so only a replay's count.
    fn adopt_user_chunk(self: &Arc<Self>, update: &Value) {
        let content = update.get("content");
        let image = content.and_then(images::from_content);
        let text = if image.is_some() { String::new() } else { timeline::content_text(content).unwrap_or_default() };
        if text.is_empty() && image.is_none() {
            return;
        }
        let changed = {
            let mut s = self.state.lock();
            let entries = &mut s.history.conversation.main.entries;
            // The chunks of one message arrive in a row.
            if let Some(AgentEntry::User { text: shown, images, .. }) = entries.last_mut() {
                shown.push_str(&text);
                images.extend(image);
                entries.len() - 1
            } else {
                s.history.conversation.main.push(AgentEntry::User {
                    text,
                    attachments: Vec::new(),
                    images: image.into_iter().collect(),
                    sent_ms: None,
                    done_ms: None,
                    steered: false,
                    recovery: None,
                    retry_attempt: None,
                })
            }
        };
        self.mark_dirty([(None, changed)]);
    }

    fn apply(self: &Arc<Self>, session: Option<&str>, kind: &str, update: &Value, epoch: u64) {
        // Output again: the retried request went through.
        self.set_retry(None);
        let applied = self.state.lock().history.conversation.apply(session, update, now_ms());
        self.mark_dirty(applied);
        // A subagent can start or finish after the turn that started it: nothing else saves it then.
        if matches!(kind, "subagent_update" | "user_question") {
            self.persist_soon_for_epoch(epoch);
        }
    }

    /// Blocks the calling (blocking-pool) thread until the user answers.
    fn ask_permission(self: &Arc<Self>, params: &Value, epoch: u64) -> Value {
        if self.shared.shut_down_since(epoch) {
            return json!({ "outcome": { "outcome": "cancelled" } });
        }
        let id = self.next_permission.fetch_add(1, Ordering::Relaxed);
        let (questions, by_index) = asked_questions(params);
        let title = permission_title(params);
        // An agent that answers by index titles its request "Ask user N question(s)"; its
        // first question says what it wants, as the Claude Code adapter titles its own.
        let title =
            if by_index { questions.first().map(|question| question.question.clone()).unwrap_or(title) } else { title };
        let title = self.labelled(params, title);
        let options: Vec<AgentPermissionOption> = params
            .get("options")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|o| {
                        Some(AgentPermissionOption {
                            id: o.get("optionId")?.as_str()?.to_owned(),
                            name: o.get("name").and_then(Value::as_str).unwrap_or_default().to_owned(),
                            kind: o.get("kind").and_then(Value::as_str).unwrap_or_default().to_owned(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let asked: Vec<String> = questions
            .iter()
            .map(|question| question.answer_key.clone().unwrap_or_else(|| question.question.clone()))
            .collect();
        // Internal safe / companion collaboration tools (`ask_user_question`, `get_delegation_status`,
        // `check_user_feedback`, `get_agent_session`) are auto-approved to avoid double-prompting.
        if questions.is_empty()
            && self.shared.collab_settings().auto_approve_collab_tools
            && delegation::is_auto_approved_collab_permission(params)
            && let Some(allow) = options
                .iter()
                .find(|o| o.kind == "allow_once")
                .or_else(|| options.iter().find(|o| o.kind.starts_with("allow")))
        {
            return json!({ "outcome": { "outcome": "selected", "optionId": allow.id } });
        }
        let command = security::extract_command(params);
        // What the card names as the command: not for a request that grants more than running it.
        let shown = command.as_deref().filter(|_| !security::widens_access(params)).map(shown_command);
        if let Some(hook) = self.shared.security.read().clone()
            && let Some(command) = command.as_deref()
        {
            match security::evaluate_command(command, &hook()) {
                security::PolicyDecision::Blocked(pattern) => {
                    let reject = options.iter().find(|o| o.kind.starts_with("reject")).cloned();
                    let _ = self.push_entry(AgentEntry::Permission {
                        id,
                        title,
                        command: shown.clone(),
                        options,
                        questions: Vec::new(),
                        form: None,
                        chosen: Some(format!("Blocked by policy ({pattern})")),
                    });
                    return match reject {
                        Some(option) => json!({ "outcome": { "outcome": "selected", "optionId": option.id } }),
                        None => json!({ "outcome": { "outcome": "cancelled" } }),
                    };
                }
                security::PolicyDecision::Allowed if !security::widens_access(params) => {
                    if let Some(allow) = options
                        .iter()
                        .find(|o| o.kind == "allow_once")
                        .or_else(|| options.iter().find(|o| o.kind.starts_with("allow")))
                        .cloned()
                    {
                        let _ = self.push_entry(AgentEntry::Permission {
                            id,
                            title,
                            command: shown.clone(),
                            options,
                            questions: Vec::new(),
                            form: None,
                            chosen: Some(format!("{} (whitelisted)", allow.name)),
                        });
                        return json!({ "outcome": { "outcome": "selected", "optionId": allow.id } });
                    }
                }
                security::PolicyDecision::Allowed | security::PolicyDecision::AskUser => {}
            }
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let entry = {
            let mut file = self.file.lock();
            if self.shared.shut_down_since(epoch) {
                return json!({ "outcome": { "outcome": "cancelled" } });
            }
            let entry = {
                let mut s = self.state.lock();
                let entry = s.history.conversation.main.push(AgentEntry::Permission {
                    id,
                    title,
                    command: shown,
                    options: options.clone(),
                    questions,
                    form: None,
                    chosen: None,
                });
                self.permissions.lock().insert(id, PermissionWaiter::Blocking(tx));
                s.change_status(AgentStatus::NeedsInput, None);
                entry
            };
            self.saves_asked.fetch_add(1, Ordering::AcqRel);
            self.save_locked(&mut file);
            entry
        };
        self.mark_dirty([(None, entry)]);
        self.emit_task();
        self.shared.delegation.notify_state_changed();
        self.approve_pending();
        self.emit_attention_if_input_pending(epoch);

        let answer = rx.recv().ok().flatten();
        if self.shared.shut_down_since(epoch) {
            return json!({ "outcome": { "outcome": "cancelled" } });
        }
        let answers = answer
            .as_deref()
            .filter(|_| !asked.is_empty())
            .and_then(|reply| serde_json::from_str::<serde_json::Map<String, Value>>(reply).ok());
        let name = match &answers {
            Some(answers) => asked
                .iter()
                .filter_map(|question| answers.get(question))
                .map(|items| match items {
                    Value::Array(items) => items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
                    item => item.as_str().unwrap_or_default().to_owned(),
                })
                .collect::<Vec<_>>()
                .join("; "),
            None => answer
                .as_ref()
                .and_then(|reply| options.iter().find(|option| &option.id == reply))
                .map_or_else(|| "Cancelled".to_owned(), |option| option.name.clone()),
        };
        self.settle(entry, name, epoch);
        // An agent that answers by index reads the answers beside the outcome, keyed by
        // question index, with its Submit option chosen; anything less cancels the request.
        if by_index {
            let submit = options.iter().find(|option| option.kind == "allow_once").or_else(|| options.first());
            return match (answers.as_ref(), submit) {
                (Some(answers), Some(submit)) => {
                    let picked: serde_json::Map<String, Value> = asked
                        .iter()
                        .enumerate()
                        .filter_map(|(index, question)| {
                            let items = answers.get(question)?;
                            let answer = match items {
                                Value::Array(items) => {
                                    items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")
                                }
                                item => item.as_str().unwrap_or_default().to_owned(),
                            };
                            Some((index.to_string(), json!(answer)))
                        })
                        .collect();
                    json!({ "outcome": { "outcome": "selected", "optionId": submit.id }, "answers": picked })
                }
                _ => json!({ "outcome": { "outcome": "cancelled" } }),
            };
        }
        match answer {
            Some(option) => json!({ "outcome": { "outcome": "selected", "optionId": option } }),
            None => json!({ "outcome": { "outcome": "cancelled" } }),
        }
    }

    /// A request from a subagent is answered in the task's conversation, named after the subagent.
    fn labelled(&self, params: &Value, title: String) -> String {
        let session = params.get("sessionId").and_then(Value::as_str);
        match session.and_then(|s| self.state.lock().history.conversation.label(s)) {
            Some(label) => format!("{label}: {title}"),
            None => title,
        }
    }

    /// An agent's form (`elicitation/create`): asked in the conversation like a permission
    /// request, and answered with its values, declined or cancelled. Blocks like `ask_permission`.
    fn elicit(self: &Arc<Self>, params: &Value, raw: Option<&[u8]>, epoch: u64) -> Result<Value, String> {
        let mut form = elicitation::form_of(params)?;
        if let Some(raw) = raw {
            elicitation::in_schema_order(&mut form, raw);
        }
        if self.shared.shut_down_since(epoch) {
            return Ok(elicitation::answer(&form, None).0);
        }
        let id = self.next_permission.fetch_add(1, Ordering::Relaxed);
        let message = params.get("message").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
        let questions = elicitation::questions_of(&form, params, &message);
        let (tx, rx) = std::sync::mpsc::channel();
        let entry = {
            let mut file = self.file.lock();
            if self.shared.shut_down_since(epoch) {
                return Ok(elicitation::answer(&form, None).0);
            }
            let title = self.labelled(params, message);
            let entry = {
                let mut s = self.state.lock();
                let entry = s.history.conversation.main.push(AgentEntry::Permission {
                    id,
                    title,
                    command: None,
                    options: elicitation::options(),
                    questions: questions.clone().unwrap_or_default(),
                    form: if questions.is_some() { None } else { Some(form.clone()) },
                    chosen: None,
                });
                self.permissions.lock().insert(id, PermissionWaiter::Blocking(tx));
                s.change_status(AgentStatus::NeedsInput, None);
                entry
            };
            self.saves_asked.fetch_add(1, Ordering::AcqRel);
            self.save_locked(&mut file);
            entry
        };
        self.mark_dirty([(None, entry)]);
        self.emit_task();
        self.shared.delegation.notify_state_changed();
        self.emit_attention_if_input_pending(epoch);
        let mut reply = rx.recv().ok().flatten();
        if questions.is_some() {
            reply = elicitation::answer_questions(&form, reply.as_deref());
        }
        let (response, chosen) = elicitation::answer(&form, reply.as_deref());
        if self.shared.shut_down_since(epoch) {
            return Ok(response);
        }
        self.settle(entry, chosen, epoch);
        Ok(response)
    }

    /// Records the answer to the request at `entry`; the turn runs on once nothing else waits.
    /// Saved before it returns, which is before the agent is told: a restart after that keeps the answer.
    fn settle(self: &Arc<Self>, entry: usize, chosen: String, epoch: u64) {
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let resumed = {
            let mut s = self.state.lock();
            if let Some(AgentEntry::Permission { chosen: answer, .. }) =
                s.history.conversation.main.entries.get_mut(entry)
            {
                *answer = Some(chosen);
            }
            let resumed = s.task.status == AgentStatus::NeedsInput && self.permissions.lock().is_empty();
            if resumed {
                s.change_status(AgentStatus::Running, None);
            }
            resumed
        };
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        self.mark_dirty([(None, entry)]);
        if resumed {
            self.emit_task();
            self.shared.delegation.notify_state_changed();
        }
    }

    fn approve_pending(&self) {
        let s = self.state.lock();
        if self.cancel_pending.load(Ordering::Acquire) || !config::bypass_approvals(&s.task.config) {
            return;
        }
        let mut pending = self.permissions.lock();
        for entry in s.history.conversation.main.entries.iter().rev() {
            // A request with questions is never satisfied by a bypass: its Submit option
            // would answer with no answers.
            if let AgentEntry::Permission { id, options, questions, chosen: None, .. } = entry
                && questions.is_empty()
                && let Some(option) = options.iter().find(|o| o.kind == "allow_once")
                && let Some(reply) = pending.remove(id)
            {
                reply.send(Some(option.id.clone()));
            }
        }
    }

    fn cancel_permissions(&self) {
        for (_, reply) in self.permissions.lock().drain() {
            reply.send(None);
        }
    }

    fn cancel_explicit(&self) {
        if self.state.lock().busy {
            self.explicit_stop.store(true, Ordering::Release);
        }
        self.cancel();
    }

    fn cancel(&self) {
        // Also before the turn has started; nothing to stop when idle.
        if self.state.lock().busy {
            self.cancel_pending.store(true, Ordering::Release);
        }
        self.network_poke.notify_waiters();
        self.cancel_permissions();
        if let Some(live) = self.live.lock().clone() {
            let _ = live.peer.notify("session/cancel", json!({ "sessionId": live.session }));
        }
    }

    /// Stops the agent; returns its connection, to wait for its process to exit.
    fn kill(&self) -> Option<acp::Conn> {
        self.cancel_permissions();
        if let Some(peer) = self.connecting_peer.lock().take() {
            peer.kill();
        }
        let live = self.live.lock().take()?;
        live.peer.kill();
        self.clear_shown_background();
        Some(live.peer)
    }
}

/// Answers the agent's requests on behalf of one task.
struct Client {
    task: Weak<Task>,
    epoch: u64,
    opening_config: Mutex<Option<OpeningConfig>>,
    /// The session's working directory, for relative `fs/*` paths and `terminal/create`.
    cwd: std::path::PathBuf,
    /// Whether this launch advertised ACP's `fs/*` + `terminal/*` channels.
    host_tools: bool,
    /// The child terminals and file operations behind those channels.
    host: crate::host_tools::Runtime,
}

/// Config replays belong to the candidate connection until its model and settings are confirmed.
struct OpeningConfig {
    session: String,
    options: Option<Value>,
}

/// Stops a bootstrap install's shutdown/stop watchdog as soon as the install path returns,
/// including every early `?` error, so it cannot keep polling the manager forever.
struct InstallWatchdog {
    cancel: ide_core::CancellationToken,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for InstallWatchdog {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.task.abort();
    }
}

/// The user-facing message for a failed managed-binary install. `binary_cache` already names
/// the vendor installer for Cursor/Antigravity, so the hint is appended only when missing.
pub(crate) fn binary_install_failure(name: &str, detail: &str, install_url: Option<&str>) -> String {
    let detail = detail.trim_end().trim_end_matches('.');
    let hint = install_url.map(|url| format!(" Install it from {url}.")).unwrap_or_default();
    if detail.contains("Install it from") {
        format!("Couldn't install {name}: {detail}.")
    } else {
        format!("Couldn't install {name}: {detail}.{hint}")
    }
}

impl Client {
    fn new(task: &Arc<Task>, epoch: u64, opening_session: Option<&str>, cwd: &Path, host_tools: bool) -> Arc<Self> {
        Arc::new(Self {
            task: Arc::downgrade(task),
            epoch,
            opening_config: Mutex::new(
                opening_session.map(|id| OpeningConfig { session: id.to_owned(), options: None }),
            ),
            cwd: cwd.to_path_buf(),
            host_tools,
            host: crate::host_tools::Runtime::default(),
        })
    }

    fn take_opening_config(&self) -> Option<Value> {
        self.opening_config.lock().as_mut()?.options.take()
    }
}

impl Handler for Client {
    fn on_notification(&self, method: &str, params: Value) {
        if method == WARNING_NOTIFICATION {
            if let Some(task) = self.task.upgrade()
                && !task.shared.shut_down_since(self.epoch)
                && let Some(message) = params.get("message").and_then(Value::as_str).filter(|s| !s.trim().is_empty())
            {
                task.push_entry(AgentEntry::Error { message: message.to_owned() });
                task.persist_soon_for_epoch(self.epoch);
            }
            return;
        }
        if method == "session/update"
            && let (Some(task), Some(update)) = (self.task.upgrade(), params.get("update"))
        {
            if task.shared.shut_down_since(self.epoch) {
                return;
            }
            if update.get("sessionUpdate").and_then(Value::as_str) == Some("config_option_update")
                && let Some(opening) = self.opening_config.lock().as_mut()
            {
                if params.get("sessionId").and_then(Value::as_str) == Some(opening.session.as_str()) {
                    opening.options = Some(update.clone());
                }
                return;
            }
            task.on_update_for_epoch(params.get("sessionId").and_then(Value::as_str), update, self.epoch);
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        let task = self.task.upgrade().ok_or((codes::INTERNAL_ERROR, "task closed".to_owned()))?;
        match method {
            "session/request_permission" => Ok(task.ask_permission(&params, self.epoch)),
            "elicitation/create" => task.elicit(&params, None, self.epoch).map_err(|e| (codes::INVALID_PARAMS, e)),
            "fs/read_text_file" if self.host_tools => self.host.read_text_file(&self.cwd, &params),
            "fs/write_text_file" if self.host_tools => self.host.write_text_file(&self.cwd, &params),
            "terminal/create" if self.host_tools => self.host.create_terminal(&self.cwd, &params),
            "terminal/output" if self.host_tools => self.host.terminal_output(&params),
            "terminal/wait_for_exit" if self.host_tools => self.host.wait_for_exit(&params),
            "terminal/kill" if self.host_tools => self.host.kill_terminal(&params),
            "terminal/release" if self.host_tools => self.host.release_terminal(&params),
            // Agent mode withheld both channels at initialize; an agent calling them anyway is
            // refused rather than silently served outside its own sandbox.
            m if !self.host_tools && (m.starts_with("fs/") || m.starts_with("terminal/")) => {
                Err((codes::METHOD_NOT_FOUND, "host tools are disabled for this agent".to_owned()))
            }
            _ => Err((codes::METHOD_NOT_FOUND, format!("unsupported method {method}"))),
        }
    }

    fn on_request_raw(&self, method: &str, params: Value, raw: &[u8]) -> Result<Value, (i64, String, Option<Value>)> {
        if method != "elicitation/create" {
            return self.on_request_with_data(method, params);
        }
        let task = self.task.upgrade().ok_or((codes::INTERNAL_ERROR, "task closed".to_owned(), None))?;
        task.elicit(&params, Some(raw), self.epoch).map_err(|e| (codes::INVALID_PARAMS, e, None))
    }
}

/// The prompt trimmed, or `None` when there is nothing to send.
fn clean(mut prompt: AgentPrompt) -> Option<AgentPrompt> {
    prompt.text = prompt.text.trim().to_owned();
    (!prompt.text.is_empty() || !prompt.images.is_empty() || !prompt.files.is_empty()).then_some(prompt)
}

fn permission_title(params: &Value) -> String {
    let call = &params["toolCall"];
    let title = call.get("title").and_then(Value::as_str).filter(|t| !t.is_empty());
    if call.get("kind").and_then(Value::as_str) == Some("execute") {
        if let Some(command) = call.pointer("/rawInput/command").and_then(Value::as_str).filter(|c| !c.is_empty()) {
            // Network approvals describe the host rather than approving command execution.
            if !title.is_some_and(|t| t.starts_with("Allow network access to ")) {
                return format!("Run {}", shell_script(command).unwrap_or_else(|| command.to_owned()));
            }
        }
        if title.is_none()
            && let Some(content) = call.get("content").and_then(Value::as_array)
            && let Some(text) = content.iter().find_map(|c| c.pointer("/content/text").and_then(Value::as_str))
        {
            return format!("Run {text}");
        }
    }
    title.unwrap_or("The agent asks for permission").to_owned()
}

/// A command as a permission card shows it: the script of a `<shell> -c <script>` line.
fn shown_command(command: &str) -> String {
    shell_script(command).unwrap_or_else(|| command.to_owned())
}

/// The script of a `<shell> -c <quoted script>` command line, when the whole line is exactly that.
pub(crate) fn shell_script(command: &str) -> Option<String> {
    let (shell, rest) = command.split_once(' ')?;
    if !matches!(shell.rsplit('/').next(), Some("sh" | "bash" | "zsh")) {
        return None;
    }
    let quoted = rest.strip_prefix("-lc ").or_else(|| rest.strip_prefix("-c "))?;
    let mut out = String::new();
    let mut chars = quoted.chars();
    // Adjacent quoted words, e.g. 'a'\''b' or "a \"b\"".
    while let Some(c) = chars.next() {
        match c {
            '\'' => loop {
                match chars.next()? {
                    '\'' => break,
                    c => out.push(c),
                }
            },
            '"' => loop {
                match chars.next()? {
                    '"' => break,
                    '\\' => match chars.next()? {
                        c @ ('"' | '\\' | '$' | '`') => out.push(c),
                        '\n' => {}
                        c => {
                            out.push('\\');
                            out.push(c);
                        }
                    },
                    c => out.push(c),
                }
            },
            '\\' => out.push(chars.next()?),
            _ => return None,
        }
    }
    Some(out)
}

/// The questions a permission request asks, and whether they answer by question index.
/// The Claude Code adapter carries them as `_meta.questions`, answered as the option id;
/// Qwen Code (ACP) as `_meta.qwenQuestions`, answered with `answers` keyed by index beside
/// the id of its Submit option.
fn asked_questions(params: &Value) -> (Vec<AgentQuestion>, bool) {
    for (pointer, by_index) in [("/toolCall/_meta/questions", false), ("/toolCall/_meta/qwenQuestions", true)] {
        if let Some(questions) = params
            .pointer(pointer)
            .and_then(|questions| serde_json::from_value::<Vec<AgentQuestion>>(questions.clone()).ok())
            .filter(|questions| !questions.is_empty())
        {
            return (questions, by_index);
        }
    }
    (Vec::new(), false)
}

/// ACP content blocks, with text and inline images in prompt order. File references and
/// attachments without an inline label follow the prompt.
fn blocks(prompt: &AgentPrompt, contents: &[Option<String>], upload_dir: Option<&Path>) -> Vec<Value> {
    let mut out = Vec::new();
    let mut inline: HashMap<_, _> =
        prompt.images.iter().filter_map(|image| Some((image.inline_number?, image))).collect();
    let mut start = 0;
    const LABEL: &str = "[Image #";
    if !inline.is_empty() {
        for (at, _) in prompt.text.match_indices(LABEL) {
            let digits_start = at + LABEL.len();
            let tail = &prompt.text[digits_start..];
            let count = tail.bytes().take(10).take_while(u8::is_ascii_digit).count();
            if tail.starts_with('0') || tail.as_bytes().get(count) != Some(&b']') {
                continue;
            }
            let Ok(number) = tail[..count].parse::<u32>() else { continue };
            let Some(image) = inline.remove(&number) else { continue };
            if at > start {
                out.push(json!({ "type": "text", "text": &prompt.text[start..at] }));
            }
            let mut block = image_block(image, upload_dir);
            block["_meta"] = json!({ "openideaImageNumber": number });
            out.push(block);
            start = digits_start + count + 1;
        }
    }
    if start < prompt.text.len() {
        out.push(json!({ "type": "text", "text": &prompt.text[start..] }));
    }
    for (i, f) in prompt.files.iter().enumerate() {
        let uri = file_uri(&f.0);
        out.push(match contents.get(i).cloned().flatten() {
            Some(text) => json!({ "type": "resource", "resource": { "uri": uri, "text": text } }),
            None => json!({ "type": "resource_link", "uri": uri, "name": file_name(&f.0) }),
        });
    }
    out.extend(prompt.images.iter().filter(|i| i.inline_number.is_none()).map(|image| image_block(image, upload_dir)));
    out
}

/// An image block, or an explicit text placeholder when an upload can no longer be read.
fn image_block(image: &crate::model::AgentImage, upload_dir: Option<&Path>) -> Value {
    images::content_within(image, upload_dir)
        .unwrap_or_else(|| json!({ "type": "text", "text": "[An uploaded image could not be read]" }))
}

/// The text of a referenced file, when it is a small UTF-8 file.
fn embeddable(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_EMBED {
        return None;
    }
    String::from_utf8(std::fs::read(path).ok()?).ok()
}

/// A task file from before a field existed, with that field's empty value.
fn upgrade(mut file: Value) -> Value {
    if let Some(task) = file.get_mut("task").and_then(Value::as_object_mut) {
        for (key, empty) in [
            ("config", json!([])),
            ("commands", json!([])),
            ("usage", Value::Null),
            ("queue", json!([])),
            ("mcpOverrides", json!({})),
        ] {
            task.entry(key).or_insert(empty);
        }
    }
    for entry in file.get_mut("entries").and_then(Value::as_array_mut).into_iter().flatten() {
        upgrade_entry(entry);
    }
    file
}

/// Fills in what an entry saved by an earlier version leaves out.
fn upgrade_entry(entry: &mut Value) {
    if entry.get("type").and_then(Value::as_str) == Some("user")
        && let Some(e) = entry.as_object_mut()
    {
        e.entry("attachments").or_insert(json!([]));
    }
}

enum NetworkWaitOutcome {
    Recovered { forced: bool },
    Expired,
    Cancelled,
    ShutDown,
}

/// Why a turn failed.
struct Failure {
    message: String,
    /// The usage limit was reached: `Some(when it resets, if known)`.
    limit: Option<Option<f64>>,
    /// Failed due to a transient outbound network / transport error.
    network: bool,
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        let lower = message.to_lowercase();
        let network = is_transient_network_text(&lower);
        Self { message, limit: None, network }
    }
}

fn is_transient_network_error(e: &RpcError) -> bool {
    let RpcError::Server { code, message, data } = e else { return false };
    if acp::auth_required(*code, message) || usage_limit(e).is_some() {
        return false;
    }
    if let Some(d) = data.as_ref()
        && (d.pointer("/openidea/network").and_then(Value::as_bool) == Some(true)
            || d.get("failureKind").and_then(Value::as_str) == Some("transport"))
    {
        return true;
    }
    let full = with_details(message.clone(), data.as_ref()).to_lowercase();
    is_transient_network_text(&full)
}

fn is_transient_network_text(lower: &str) -> bool {
    if ["400", "401", "403", "404", "422", "bad request", "unauthorized", "forbidden", "invalid model"]
        .iter()
        .any(|k| lower.contains(k))
    {
        return false;
    }
    [
        "network error",
        "network is unreachable",
        "connection reset",
        "connection refused",
        "connection closed",
        "connection timed out",
        "tls handshake",
        "enotfound",
        "eai_again",
        "econnreset",
        "econnrefused",
        "etimedout",
        "ehostunreach",
        "enetunreach",
        "temporary failure in name resolution",
        "failed to lookup address",
        "failed to connect",
        "transport error",
        "502 bad gateway",
        "503 service unavailable",
        "504 gateway timeout",
    ]
    .iter()
    .any(|k| lower.contains(k))
}

fn default_network_probe(provider: &str) -> bool {
    use std::net::{TcpStream, ToSocketAddrs};

    let timeout = Duration::from_secs(3);
    for key in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(raw) = std::env::var(key)
            && let Some(host_port) = proxy_host_port(&raw)
        {
            return tcp_reachable(&host_port, timeout);
        }
    }
    let targets: &[&str] = match provider {
        "copilot" => &["api.githubcopilot.com:443", "github.com:443"],
        "claude" | "claude-acp" => &["api.anthropic.com:443"],
        "codex" | "codex-acp" => &["api.openai.com:443"],
        _ => &["github.com:443", "1.1.1.1:443"],
    };
    fn tcp_reachable(target: &str, timeout: Duration) -> bool {
        let Ok(addrs) = target.to_socket_addrs() else { return false };
        for addr in addrs.take(3) {
            if TcpStream::connect_timeout(&addr, timeout).is_ok() {
                return true;
            }
        }
        false
    }
    targets.iter().any(|t| tcp_reachable(t, timeout))
}

fn proxy_host_port(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_scheme = trimmed.split_once("://").map_or(trimmed, |(_, rest)| rest);
    let authority = without_scheme.split('/').next()?;
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    if host_port.is_empty() {
        return None;
    }
    if host_port.contains(':') { Some(host_port.to_owned()) } else { Some(format!("{host_port}:80")) }
}

fn continuation_prompt_for(reason: InterruptionReason) -> AgentPrompt {
    let cause = match reason {
        InterruptionReason::WindowClose => "the project window was closed",
        InterruptionReason::Quit => "TangWorks quit",
        InterruptionReason::Restart => "TangWorks restarted",
        InterruptionReason::BackendUpgrade => "the TangWorks backend upgraded",
        InterruptionReason::BackendStop => "the TangWorks backend stopped",
        InterruptionReason::UnexpectedExit => "TangWorks exited unexpectedly",
        InterruptionReason::NetworkTimeout => "the network connection dropped",
        InterruptionReason::CursorCapacity => "Cursor reported a capacity limit",
    };
    AgentPrompt {
        text: format!(
            "The previous turn was interrupted because {cause}. Inspect the current workspace and git state before repeating any side-effecting commands, then continue from where you left off."
        ),
        files: Vec::new(),
        images: Vec::new(),
    }
}

/// Whether `e` reports a usage or rate limit, and when it resets: as native agents report
/// it (`data.openidea.usageLimit.resetsAtMs`), or as ACP agents word it.
fn usage_limit(e: &RpcError) -> Option<Option<f64>> {
    let RpcError::Server { message, data, .. } = e else { return None };
    if let Some(limit) = data.as_ref().and_then(|d| d.pointer("/openidea/usageLimit")) {
        return Some(limit.get("resetsAtMs").and_then(Value::as_f64));
    }
    let m = message.to_lowercase();
    ["usage limit", "rate limit", "rate_limit", "quota", "too many requests", "429"]
        .iter()
        .any(|k| m.contains(k))
        .then_some(None)
}

/// An error's message with the detail ACP agents put in `data` (`{"details": …}` or a string):
/// generic codes such as "Internal error" say nothing without it.
fn with_details(message: String, data: Option<&Value>) -> String {
    let details = match data {
        Some(Value::String(text)) => text.as_str(),
        Some(data) => data.get("details").and_then(Value::as_str).unwrap_or_default(),
        None => "",
    }
    .trim();
    if details.is_empty() || message.contains(details) {
        message
    } else if message.trim().is_empty() {
        details.to_owned()
    } else {
        format!("{message}: {details}")
    }
}

pub(crate) fn client_info() -> Value {
    json!({ "name": "TangWorks", "version": env!("CARGO_PKG_VERSION") })
}

/// What the agent said it can do, and whether it takes embedded files.
fn shown_background(tasks: &[Value], known: &[AgentBackgroundTask]) -> Vec<AgentBackgroundTask> {
    let now = now_ms();
    tasks
        .iter()
        .filter_map(|task| {
            let id = task.get("task_id")?.as_str()?.to_owned();
            let started_ms = known.iter().find(|seen| seen.id == id).map_or(now, |seen| seen.started_ms);
            let text = |key: &str| task.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
            Some(AgentBackgroundTask { id, kind: text("task_type"), description: text("description"), started_ms })
        })
        .collect()
}

/// The method that adds a message to the running turn: OpenIDEA's own, or the
/// `_session/steering` extension an agent advertises in the response's top-level `_meta`
/// (OMP).
fn steer_method(init: &acp::Negotiated) -> Option<&'static str> {
    let supported = |v: Option<&Value>| v.and_then(Value::as_bool) == Some(true);
    if supported(init.meta("/openidea/steer")) {
        Some("_openidea/steer")
    } else if supported(init.meta.as_ref().and_then(|m| m.pointer("/steering/supported"))) {
        Some("_session/steering")
    } else {
        None
    }
}

fn capabilities_of(init: &acp::Negotiated) -> (AgentCapabilities, bool) {
    let meta = |p: &str| init.meta(p).and_then(Value::as_bool) == Some(true);
    let capabilities = AgentCapabilities {
        images: init.prompt("image"),
        fork: init.session("fork"),
        rollback: meta("/openidea/rollback"),
        steer: steer_method(init).is_some(),
        background_tasks: meta("/openidea/backgroundTasks"),
        context_usage: meta("/openidea/contextUsage"),
    };
    (capabilities, init.prompt("embeddedContext"))
}

/// The turns of a conversation: the user's messages that started one.
fn turn_starts(entries: &[AgentEntry]) -> Vec<usize> {
    entries
        .iter()
        .enumerate()
        .filter(|(_, e)| matches!(e, AgentEntry::User { steered: false, .. }))
        .map(|(i, _)| i)
        .collect()
}

/// The MCP servers of a session, and the names of the ones off for it.
struct McpForSession {
    servers: Vec<Value>,
    off: Vec<String>,
}

/// The driver a session's staged skills are staged for (`skills::stage` matches on it):
/// the native CLIs take the farm, everything else (an ACP agent) gets the `/` menu filter.
fn stage_key(driver: provider::Driver) -> &'static str {
    match driver {
        provider::Driver::Claude => "claude",
        provider::Driver::Codex => "codex",
        provider::Driver::Copilot => "copilot",
        provider::Driver::TangWorker => "tangworker",
        provider::Driver::Acp => "acp",
    }
}

/// The session parameters `session/new`, `session/load` and `session/fork` share: the MCP
/// servers, and the ones off for this session, so an agent that also loads its own
/// configuration (Claude Code) can keep a same-named server of it off too — plus the
/// session's staged skills for the drivers that take them, and the workspace's other roots.
fn session_params(
    cwd: &str,
    mcp: &McpForSession,
    skills: Option<&skills::Delivery>,
    memory: Option<&memory::Delivery>,
    roots: &[String],
) -> Value {
    let mut params = json!({ "cwd": cwd, "mcpServers": mcp.servers });
    if !roots.is_empty() {
        params["additionalDirectories"] = json!(roots);
    }
    let mut meta = json!({});
    if !mcp.off.is_empty() {
        meta["mcpServersOff"] = json!(mcp.off);
    }
    if let Some(skills) = skills
        && let Ok(v) = serde_json::to_value(skills)
    {
        meta["skills"] = v;
    }
    if let Some(memory) = memory
        && let Ok(v) = serde_json::to_value(memory)
        && v.as_object().is_some_and(|m| !m.is_empty())
    {
        meta["memory"] = v;
    }
    if !meta.is_null() && meta.as_object().is_some_and(|m| !m.is_empty()) {
        params["_meta"] = json!({ "openidea": meta });
    }
    params
}

/// Merges a fork fingerprint into `params["_meta"]`, creating the object when
/// `session_params` omitted it. Returns whether the fingerprint was written.
fn merge_fork_meta(params: &mut Value, meta: &Value) -> bool {
    let Some(source) = meta.as_object() else { return false };
    if !params["_meta"].is_object() {
        params["_meta"] = json!({});
    }
    let Some(target) = params["_meta"].as_object_mut() else { return false };
    for (key, value) in source {
        target.insert(key.clone(), value.clone());
    }
    true
}

/// `_meta.openidea.ephemeral` of `session/new`: the native drivers start the session without
/// saving it (Claude Code `--no-session-persistence`, Codex `ephemeral` threads).
fn mark_ephemeral(params: &mut Value) {
    if !params["_meta"]["openidea"].is_object() {
        params["_meta"]["openidea"] = json!({});
    }
    params["_meta"]["openidea"]["ephemeral"] = json!(true);
}

fn is_false(b: &bool) -> bool {
    !*b
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// The retry a [`RETRY_UPDATE`] announces, timed from `now`.
fn retry_of(update: &Value, now: f64) -> Option<AgentRetry> {
    let n = |k: &str| update.get(k).and_then(Value::as_u64);
    Some(AgentRetry {
        attempt: u32::try_from(n("attempt")?).unwrap_or(u32::MAX),
        max_retries: n("maxRetries").and_then(|m| u32::try_from(m).ok()),
        retry_at_ms: now + n("retryDelayMs").unwrap_or(0) as f64,
        error: update.get("error").and_then(Value::as_str).filter(|e| !e.is_empty()).map(str::to_owned),
        deadline_ms: None,
    })
}

fn restore_config_choice(
    task: &Task,
    target: &AgentConfigOption,
    value: &str,
    previous: Option<&str>,
    model_choice: u64,
    previous_levels: Option<Vec<AgentConfigOption>>,
) {
    let option = target.id.as_str();
    let is_model = target.category.as_deref() == Some("model");
    let mut s = task.state.lock();
    if (is_model && s.model_choice != model_choice)
        || !s.task.config.iter().any(|o| o.id == option && o.current.as_deref() == Some(value))
    {
        return;
    }
    s.wanted.retain(|c| c.id != option);
    if let Some(previous) = previous {
        s.wanted.push(AgentConfigChoice { id: option.to_owned(), value: previous.to_owned() });
    }
    if let Some(o) = s.task.config.iter_mut().find(|o| o.id == option) {
        o.current = previous.map(str::to_owned);
    }
    if let Some(levels) = previous_levels {
        s.task.config.retain(|o| !config::is_per_model_option(o));
        s.task.config.extend(levels);
    }
    s.task.model = model_of(&s.task.config).or(s.task.model.take());
}

fn model_of(config: &[AgentConfigOption]) -> Option<String> {
    config.iter().find(|o| o.category.as_deref() == Some("model")).and_then(|o| o.current.clone())
}

/// Commands the agent implements on its own and never lists in `availableCommands`.
fn builtin_commands(provider: &str) -> Vec<AgentCommand> {
    match provider {
        // Codex app-server has no command-list API, so the native adapter supplies its
        // stable builtins and merges the session's dynamic skills separately.
        "codex" => native::codex::builtin_commands(),
        // OpenCode ACP handles `/compact` via session.summarize but omits it from its command list.
        "opencode" => vec![AgentCommand {
            name: "compact".into(),
            description: "compact the conversation".into(),
            hint: None,
            source: AgentCommandSource::Command,
            choices: Vec::new(),
        }],
        _ => Vec::new(),
    }
}

fn file_name(path: &Path) -> String {
    path.file_name().map_or_else(|| path.to_string_lossy().into_owned(), |n| n.to_string_lossy().into_owned())
}

/// `file://` URI of an absolute path, percent-encoded.
fn file_uri(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    let mut out = String::from(if s.starts_with('/') { "file://" } else { "file:///" });
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"/-._~:".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The title of a task: the first line of the prompt that says something. Text inside a code
/// fence (```` ```text ````) is pasted material, so a line outside the fences wins; a prompt
/// that is all one pasted block still names its task from inside it.
fn title_of(prompt: &AgentPrompt) -> String {
    let is_fence = |l: &str| l.starts_with("```") || l.starts_with("~~~");
    let (mut outside, mut inside, mut fenced) = (None, None, false);
    for l in prompt.text.lines().map(str::trim) {
        if is_fence(l) {
            fenced = !fenced;
        } else if !l.is_empty() {
            let slot = if fenced { &mut inside } else { &mut outside };
            slot.get_or_insert(l);
            if outside.is_some() {
                break;
            }
        }
    }
    let line = outside.or(inside);
    let line = match line {
        Some(l) => l.to_owned(),
        None => prompt.files.first().map(|f| file_name(&f.0)).unwrap_or_else(|| "Image".into()),
    };
    match line.char_indices().nth(60) {
        Some((cut, _)) => format!("{}…", &line[..cut]),
        None => line,
    }
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

/// The user's home, for tools that keep state there (Codex sessions).
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)
}

/// Antigravity does not replay `session/load`, so a recorded import must carry its turns
/// from the conversation DB. Empty for every other provider.
fn recorded_antigravity_entries(shared: &Shared, provider: &str, session_id: Option<&str>) -> Vec<AgentEntry> {
    if provider != "antigravity" {
        return Vec::new();
    }
    let Some(session_id) = session_id else { return Vec::new() };
    shared
        .paths
        .home_dir
        .clone()
        .or_else(home_dir)
        .map(|home| antigravity_history::history_entries(&home, session_id))
        .unwrap_or_default()
}

/// How many times each file was written, in test builds: lets a test count a task's saves.
#[cfg(test)]
static FILE_WRITES: std::sync::LazyLock<Mutex<HashMap<PathBuf, u32>>> = std::sync::LazyLock::new(Mutex::default);

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, path)).map_err(|e| e.to_string())?;
    #[cfg(test)]
    {
        *FILE_WRITES.lock().entry(path.to_owned()).or_default() += 1;
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| IdeError::internal(e.to_string()))?
}

fn git_enabled(shared: &Shared) -> bool {
    shared.git_enabled.read().as_ref().is_none_or(|hook| hook())
}

/// [`blocking`] for work that runs git: the repositories it opens run the project's git.
/// Fails without running it while Git integration is off.
async fn vcs<T: Send + 'static>(shared: &Shared, f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    if !git_enabled(shared) {
        return Err(IdeError::unavailable("Git integration is disabled"));
    }
    let git = shared.git_executable.read().as_ref().and_then(|hook| hook());
    blocking(move || ide_vcs::with_git_executable(git.as_deref(), f)).await
}

async fn read_changes<T: Send + 'static>(
    shared: &Shared,
    f: impl FnOnce() -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let permit = shared.change_reads.clone().acquire_owned().await.map_err(|e| IdeError::internal(e.to_string()))?;
    vcs(shared, move || {
        // Dropping the caller doesn't cancel a blocking job. Keep the slot with the work.
        let _permit = permit;
        f()
    })
    .await
}

#[cfg(test)]
mod replay;
#[cfg(test)]
mod replay_tests;
#[cfg(test)]
mod tests;

/// The name agents know the built-in server by (its tools are `mcp__tangtools__…` in Claude Code).
const BUILTIN_SERVER: &str = "tangtools";

fn stdio_mcp_servers(
    executable: Option<&std::path::Path>,
    supported: bool,
    root: &std::path::Path,
    session_nonce: Option<&str>,
) -> Vec<Value> {
    let Some(executable) = executable.filter(|_| supported) else { return Vec::new() };
    let command = ide_mcp::stdio_command(executable, root);
    let env = stdio_mcp_env(session_nonce);
    vec![json!({ "name": BUILTIN_SERVER, "command": command[0], "args": command[1..], "env": env })]
}

fn stdio_collab_mcp_servers(
    executable: Option<&std::path::Path>,
    supported: bool,
    root: &std::path::Path,
    session_nonce: Option<&str>,
) -> Vec<Value> {
    let Some(executable) = executable.filter(|_| supported) else { return Vec::new() };
    let command = ide_mcp::stdio_collab_command(executable, root);
    let env = stdio_mcp_env(session_nonce);
    vec![json!({ "name": ide_mcp::COLLAB_SERVER_NAME, "command": command[0], "args": command[1..], "env": env })]
}

fn stdio_mcp_env(session_nonce: Option<&str>) -> Vec<Value> {
    let mut env: Vec<Value> = ["OPENIDEA_SERVER_HOME", "OPENIDEA_DATA_DIR"]
        .into_iter()
        .filter_map(|name| std::env::var(name).ok().map(|value| json!({ "name": name, "value": value })))
        .collect();
    if let Some(nonce) = session_nonce.filter(|s| !s.is_empty()) {
        env.push(json!({ "name": ide_mcp::SESSION_NONCE_ENV, "value": nonce }));
    }
    env
}

fn last_assistant_reply(entries: &[AgentEntry]) -> Option<String> {
    for entry in entries.iter().rev() {
        match entry {
            AgentEntry::Agent { text } => {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_owned());
                }
            }
            // A steered message joins the running turn; a normal one starts a new turn. Never
            // hand the parent an answer from a previous delegation.
            AgentEntry::User { steered: false, .. } => return None,
            _ => {}
        }
    }
    None
}

/// What was sent of a streaming text: its first `bytes` (`utf16` UTF-16 units), hashed. The
/// text only grows while it streams; the hash tells one that went on from one that was replaced
/// (at its end or anywhere before) without keeping a copy of it.
struct Sent {
    index: usize,
    bytes: usize,
    utf16: usize,
    hash: u64,
}

impl Sent {
    fn new(index: usize, text: &str) -> Self {
        Self { index, bytes: text.len(), utf16: text.encode_utf16().count(), hash: Self::digest(text) }
    }

    fn digest(text: &str) -> u64 {
        let mut hasher = DefaultHasher::new();
        hasher.write(text.as_bytes());
        hasher.finish()
    }

    /// `text` at `index` as sent after this, when it is this text with more at the end.
    fn extended(&self, index: usize, text: &str) -> Option<Self> {
        if self.index != index || text.len() <= self.bytes || !text.is_char_boundary(self.bytes) {
            return None;
        }
        let mut hasher = DefaultHasher::new();
        hasher.write(&text.as_bytes()[..self.bytes]);
        if hasher.finish() != self.hash {
            return None;
        }
        let more = &text[self.bytes..];
        hasher.write(more.as_bytes());
        Some(Self { index, bytes: text.len(), utf16: self.utf16 + more.encode_utf16().count(), hash: hasher.finish() })
    }

    /// Whether `text` is exactly what was sent.
    fn is(&self, text: &str) -> bool {
        text.len() == self.bytes && Self::digest(text) == self.hash
    }
}

/// A running tool call as last sent: the entry without its output, and what was sent of that.
struct SentTool {
    call: AgentEntry,
    output: Sent,
}

/// What each window was last sent of the entries that stream, so the next flush sends the rest.
#[derive(Default)]
struct Streamed {
    /// The message each session streams now.
    messages: HashMap<Session, Sent>,
    /// The tool calls still running, by session and entry index.
    tools: HashMap<(Session, usize), SentTool>,
}

impl Streamed {
    fn clear(&mut self) {
        self.messages.clear();
        self.tools.clear();
    }
}

/// The event that brings the UI's copy of entry `i` up to date: only the new text when
/// it extends the message (or the tool output) last sent, else the whole entry; `None`
/// when the UI's copy of a tool already is the entry.
fn entry_event(
    task: &str,
    streamed: &mut Streamed,
    subagent: Session,
    i: usize,
    entry: &AgentEntry,
) -> Option<AgentEvent> {
    let whole = |subagent| AgentEvent::Entry { task: task.to_owned(), subagent, index: i as u32, entry: entry.clone() };
    let text = match entry {
        AgentEntry::Agent { text } | AgentEntry::Thought { text, .. } => Some(text),
        AgentEntry::Tool { .. } => return tool_event(task, streamed, subagent, i, entry),
        _ => None,
    };
    let Some(text) = text else {
        if streamed.messages.get(&subagent).is_some_and(|sent| sent.index == i) {
            streamed.messages.remove(&subagent);
        }
        return Some(whole(subagent));
    };
    match streamed.messages.get(&subagent).and_then(|sent| Some((sent.bytes, sent.utf16, sent.extended(i, text)?))) {
        Some((bytes, from, sent)) => {
            streamed.messages.insert(subagent.clone(), sent);
            Some(AgentEvent::Append {
                task: task.to_owned(),
                subagent,
                index: i as u32,
                from: from as u32,
                text: text[bytes..].to_owned(),
            })
        }
        None => {
            streamed.messages.insert(subagent.clone(), Sent::new(i, text));
            Some(whole(subagent))
        }
    }
}

/// [`entry_event`] for a tool call: the output it grew by while the rest of it is unchanged.
fn tool_event(
    task: &str,
    streamed: &mut Streamed,
    subagent: Session,
    i: usize,
    entry: &AgentEntry,
) -> Option<AgentEvent> {
    let AgentEntry::Tool {
        id,
        title,
        kind,
        status,
        locations,
        images,
        output,
        diffs,
        started_ms,
        ended_ms,
        command,
        mcp_server,
        input,
    } = entry
    else {
        return None;
    };
    let call = AgentEntry::Tool {
        id: id.clone(),
        title: title.clone(),
        kind: kind.clone(),
        status: *status,
        locations: locations.clone(),
        images: images.clone(),
        output: None,
        diffs: diffs.clone(),
        started_ms: *started_ms,
        ended_ms: *ended_ms,
        command: command.clone(),
        mcp_server: mcp_server.clone(),
        input: input.clone(),
    };
    let text = output.as_deref().unwrap_or_default();
    let key = (subagent, i);
    if let Some(sent) = streamed.tools.get_mut(&key).filter(|sent| sent.call == call) {
        if let Some(output) = sent.output.extended(i, text) {
            let (bytes, from) = (sent.output.bytes, sent.output.utf16);
            sent.output = output;
            return Some(AgentEvent::ToolOutput {
                task: task.to_owned(),
                subagent: key.0,
                index: i as u32,
                from: from as u32,
                text: text[bytes..].to_owned(),
            });
        }
        if sent.output.is(text) {
            return None;
        }
    }
    if matches!(status, AgentToolStatus::Pending | AgentToolStatus::Running) {
        streamed.tools.insert(key.clone(), SentTool { call, output: Sent::new(i, text) });
    } else {
        streamed.tools.remove(&key);
    }
    Some(AgentEvent::Entry { task: task.to_owned(), subagent: key.0, index: i as u32, entry: entry.clone() })
}

struct SessionOpenError {
    message: String,
    allow_acp_fallback: bool,
}

/// Why a session opens: for a message, whose failure the user sees, or to show the recorded history.
#[derive(Clone, Copy, PartialEq, Eq)]
enum OpenFor {
    Message,
    History,
}

/// Registers an opening peer on `task.connecting_peer` so `kill()` can terminate it
/// mid-handshake, and kills it on early error return.
struct OpeningPeer<'a> {
    task: &'a Task,
    peer: Option<Peer>,
}

impl<'a> OpeningPeer<'a> {
    fn register(task: &'a Task, peer: Peer, epoch: u64) -> Option<Self> {
        let mut slot = task.connecting_peer.lock();
        if task.shared.shut_down_since(epoch) {
            drop(slot);
            peer.kill();
            return None;
        }
        *slot = Some(peer.clone());
        Some(Self { task, peer: Some(peer) })
    }

    /// Hands ownership to `ensure_session`, which clears `connecting_peer` right after
    /// publishing `live` so there is no gap where `kill()` could miss the peer.
    fn hand_off(&mut self) {
        self.peer = None;
    }
}

impl Drop for OpeningPeer<'_> {
    fn drop(&mut self) {
        if let Some(peer) = self.peer.take() {
            *self.task.connecting_peer.lock() = None;
            peer.kill();
        }
    }
}

fn is_headless_protocol_error(code: i64) -> bool {
    matches!(
        code,
        ide_jsonrpc::codes::PARSE_ERROR
            | ide_jsonrpc::codes::INVALID_REQUEST
            | ide_jsonrpc::codes::METHOD_NOT_FOUND
            | ide_jsonrpc::codes::INVALID_PARAMS
    )
}

/// Keeps `task.usage.size` aligned with the active model and `context_tier` when pricing
/// metadata reports the selected tier's token limit.
fn sync_usage_context_size(task: &mut AgentTask) {
    let Some(usage) = task.usage.as_mut() else { return };
    let Some(model_opt) = task.config.iter().find(|o| o.category.as_deref() == Some("model")) else { return };
    let Some(model_id) = model_opt.current.as_deref() else { return };
    let Some(pricing) = model_opt.values.iter().find(|v| v.value == model_id).and_then(|v| v.pricing.as_deref()) else {
        return;
    };
    let tier = task
        .config
        .iter()
        .find(|o| config::is_context_option(&o.id))
        .and_then(|o| o.current.as_deref())
        .unwrap_or("default");
    if let Some(tokens) = pricing
        .tiers
        .get(tier)
        .or_else(|| pricing.tiers.get("default"))
        .or_else(|| pricing.tiers.get("long_context"))
        .and_then(|t| t.context_tokens)
        .filter(|&n| n > 0)
    {
        usage.size = tokens;
    }
}
