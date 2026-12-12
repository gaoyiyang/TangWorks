//! Per-session collaboration and sub-session MCP tools (`tangworks-collab`):
//!  - `delegate_to_agent`, `get_delegation_status`, `cancel_delegation`, `resume_delegation`
//!  - `check_user_feedback` (pull-channel steering)
//!  - `ask_user_question` (interactive multi-choice card)
//!  - `get_agent_session` (read live or persisted conversation context)
//!
//! Independent of the IDE code tool toggle (`mcpServer.enabled`) and open-window checks:
//! authenticated solely via the live per-session `OPENIDEA_MCP_NONCE` minted at `open_session`.

use crate::Host;
use crate::mcp::sessions;
use ide_agent::{
    AgentManager, AgentQuestion, AgentQuestionOption, AgentTeamMemberInput, DelegationOptions, McpCallerSession,
};
use ide_core::{CancellationToken, IdeError};
use ide_mcp::{Tool, ToolCallError};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;

pub(super) fn tools_for_session(host: &Host, caller: &McpCallerSession, manager: &AgentManager) -> Vec<Tool> {
    let collab = host.global_settings.effective().agents.collab;
    if !collab.enabled {
        return Vec::new();
    }
    let mut out = Vec::new();
    let depth_limit = collab.clamped_depth_limit();

    if collab.delegation_enabled && !caller.host_tools_agent {
        // A sandboxed agent runs with TangWorks's host channels withheld; delegation would be
        // a second route to the same files, so the whole delegation group stays hidden.
        if caller.delegation_depth < depth_limit {
            let providers = manager.known_provider_ids();
            let agent_type_schema = if providers.is_empty() {
                json!({
                    "type": "string",
                    "description": "Target agent id (for `@Agent` / `tangworks://agent/<id>` mentions, pass `<id>`)."
                })
            } else {
                json!({
                    "type": "string",
                    "enum": providers,
                    "description": "Target agent id (for `@Agent` / `tangworks://agent/<id>` mentions, pass `<id>`)."
                })
            };
            out.push(Tool {
                name: "delegate_to_agent".into(),
                description: "Hand a self-contained sub-task to another local agent, running in its own asynchronous \
                    sub-session. Returns `{ task_id, child_conversation_id, agent_type, member_id, name, status: \"running\" }` \
                    immediately — collect results with `get_delegation_status`, stop with `cancel_delegation`, or resume an \
                    interrupted task with `resume_delegation`. Children keep running across parent turn ends. \
                    Pass `member_id` to route to a configured Agent Team member (reusing its dedicated sub-session, role, \
                    and model). Pass `new_session: true` to force a brand-new sub-session instead of reusing an idle one, \
                    and optionally supply `name`, `role`, and `model` to configure the sub-agent. \
                    The child cannot see this chat, so `task` must include all required context."
                    .into(),
                input_schema: json!({
                    "type": "object",
                    "required": ["task"],
                    "properties": {
                        "agent_type": agent_type_schema,
                        "task": {
                            "type": "string",
                            "description": "Complete self-contained prompt: goal, background, absolute paths, constraints, and expected output."
                        },
                        "working_dir": {
                            "type": "string",
                            "description": "Optional absolute directory path to run in. Defaults to this session's directory."
                        },
                        "new_session": {
                            "type": "boolean",
                            "description": "When true, always create a brand-new child sub-session instead of reusing an idle one."
                        },
                        "session_id": {
                            "type": "string",
                            "description": "Optional existing delegated sub-session id to continue explicitly."
                        },
                        "member_id": {
                            "type": "string",
                            "description": "Optional Agent Team member id (or exact name) to route this task to. Automatically inherits that member's agent_type, role, model, and dedicated sub-session."
                        },
                        "name": {
                            "type": "string",
                            "description": "Optional display name / title for this sub-agent (e.g. 'Researcher', 'Backend Dev')."
                        },
                        "role": {
                            "type": "string",
                            "description": "Optional identity and standing instructions prepended to the sub-agent's initial prompt."
                        },
                        "model": {
                            "type": "string",
                            "description": "Optional model id override requested for this sub-agent (e.g. 'minimax-m4')."
                        }
                    }
                }),
                output_schema: None,
                read_only: false,
                destructive: false,
            });

            out.push(Tool {
                name: "manage_team_member".into(),
                description: "Add, update, or remove a member in this conversation's Agent Team roster. \
                    Only permitted when Agent Team mode is enabled and auto-creation is allowed by the user."
                    .into(),
                input_schema: json!({
                    "type": "object",
                    "required": ["action"],
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["upsert", "remove"],
                            "description": "Whether to add/update a member ('upsert') or delete one ('remove')."
                        },
                        "member_id": {
                            "type": "string",
                            "description": "Existing member id (required for 'remove', optional for 'upsert' to edit an existing member)."
                        },
                        "name": {
                            "type": "string",
                            "description": "Display name of the sub-agent (required for 'upsert')."
                        },
                        "role": {
                            "type": "string",
                            "description": "Identity / responsibilities / standing instructions for this sub-agent."
                        },
                        "agent_type": agent_type_schema,
                        "model": {
                            "type": "string",
                            "description": "Optional model id override for this member."
                        }
                    }
                }),
                output_schema: None,
                read_only: false,
                destructive: false,
            });
        }

        out.push(Tool {
            name: "get_delegation_status".into(),
            description: "Inspect delegated sub-tasks' states and results. Returns `{ \"tasks\": [...] }` with \
                `task_id`, `child_conversation_id`, `agent_type`, `status` (`running` | `completed` | `failed` | \
                `canceled` | `unknown`), `result`, `error`, and `blocked_on` (when waiting on user permission or \
                question). Prefer `wait_ms` over repeated polling."
                .into(),
            input_schema: json!({
                "type": "object",
                "required": ["task_ids"],
                "properties": {
                    "task_ids": {
                        "type": "array",
                        "minItems": 1,
                        "items": { "type": "string" },
                        "description": "One or more `task_id` values returned by `delegate_to_agent`."
                    },
                    "wait_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Omit for immediate snapshot; `> 0` waits up to N ms (max 60000); `0` blocks until any task finishes or becomes `blocked_on` the user."
                    }
                }
            }),
            output_schema: None,
            read_only: true,
            destructive: false,
        });

        out.push(Tool {
            name: "cancel_delegation".into(),
            description: "Stop a running delegated sub-task and its child agent. If the child already completed, returns its completed result."
                .into(),
            input_schema: json!({
                "type": "object",
                "required": ["task_id"],
                "properties": {
                    "task_id": { "type": "string", "description": "Delegated `task_id` to stop." }
                }
            }),
            output_schema: None,
            read_only: false,
            destructive: false,
        });

        out.push(Tool {
            name: "resume_delegation".into(),
            description: "Continue a previously canceled or interrupted delegated task under its original `task_id` \
                with its prior session context intact. Never accepts new instructions; for follow-up on finished work, \
                start a new `delegate_to_agent`."
                .into(),
            input_schema: json!({
                "type": "object",
                "required": ["task_id"],
                "properties": {
                    "task_id": { "type": "string", "description": "Interrupted or canceled delegated `task_id`." },
                    "reason": { "type": "string", "description": "Optional context note only; never new instructions." }
                }
            }),
            output_schema: None,
            read_only: false,
            destructive: false,
        });
    }

    if collab.feedback_enabled {
        out.push(Tool {
            name: "check_user_feedback".into(),
            description: "Read live steering messages the user typed during the active turn (instant, non-blocking). \
                Call at natural checkpoints (before editing, before major decisions, after sub-tasks). Treat returned \
                notes as high-priority guidance; if empty, continue working without tight-loop polling."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {}
            }),
            output_schema: None,
            read_only: true,
            destructive: false,
        });
    }

    if collab.ask_enabled {
        out.push(Tool {
            name: "ask_user_question".into(),
            description: "Ask the user 1–4 structured multiple-choice questions and block until answered. Reserve for \
                genuine user decisions that cannot be settled from code or sensible defaults. The UI already lets users \
                type a custom answer, so do not include an 'Other' option."
                .into(),
            input_schema: json!({
                "type": "object",
                "required": ["questions"],
                "properties": {
                    "questions": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 4,
                        "items": {
                            "type": "object",
                            "required": ["question", "header", "multiSelect", "options"],
                            "properties": {
                                "question": { "type": "string" },
                                "header": { "type": "string", "maxLength": 12 },
                                "multiSelect": { "type": "boolean" },
                                "options": {
                                    "type": "array",
                                    "minItems": 2,
                                    "maxItems": 4,
                                    "items": {
                                        "type": "object",
                                        "required": ["label", "description"],
                                        "properties": {
                                            "label": { "type": "string" },
                                            "description": { "type": "string" }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }),
            output_schema: None,
            read_only: true,
            destructive: false,
        });
    }

    if collab.sessions_enabled {
        out.push(Tool {
            name: "get_agent_session".into(),
            description: "Read another TangWorks AI conversation by session ID, short prefix, or \
                `tangworks://session/<id>` link. Read-only snapshot with metadata, modified files, and recent turns."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "string", "description": "Session ID, prefix, or `tangworks://session/<id>` reference." },
                    "sessionId": { "type": "string", "description": "Alias of `session_id`." },
                    "max_messages": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "maxMessages": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "includeToolOutputs": { "type": "boolean" }
                }
            }),
            output_schema: None,
            read_only: true,
            destructive: false,
        });
    }

    out
}

pub(super) fn call_tool(
    host: &Arc<Host>,
    caller: &McpCallerSession,
    manager: &Arc<AgentManager>,
    name: &str,
    arguments: &str,
    cancel: CancellationToken,
) -> Option<Result<String, ToolCallError>> {
    let collab = host.global_settings.effective().agents.collab;
    if !collab.enabled {
        return None;
    }
    let args: Value = match serde_json::from_str(arguments) {
        Ok(v) => v,
        Err(e) => return Some(Err(ToolCallError::Failed(format!("invalid arguments JSON: {e}")))),
    };

    match name {
        "delegate_to_agent" if collab.delegation_enabled && !caller.host_tools_agent => Some(run_async(host, async {
            let agent_type = args.get("agent_type").and_then(Value::as_str).map(str::trim).unwrap_or("").to_owned();
            let task = req_str(&args, "task")?;
            let opt_str = |key: &str| {
                args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
            };
            let opts = DelegationOptions {
                working_dir: opt_str("working_dir").map(PathBuf::from),
                new_session: args.get("new_session").and_then(Value::as_bool).unwrap_or(false),
                session_id: opt_str("session_id"),
                member_id: opt_str("member_id"),
                name: opt_str("name"),
                role: opt_str("role"),
                model: opt_str("model"),
            };
            let report = manager.start_delegation(caller, agent_type, task, opts).await?;
            to_json_string(&report)
        })),
        "manage_team_member" if collab.delegation_enabled && !caller.host_tools_agent => Some(run_async(host, async {
            let parent_task = manager
                .list_tasks()
                .into_iter()
                .find(|t| t.id == caller.task_id)
                .ok_or_else(|| IdeError::not_found("calling conversation not found"))?;
            let team = parent_task
                .team
                .as_deref()
                .filter(|t| t.enabled)
                .ok_or_else(|| IdeError::invalid("Agent Team mode is not enabled for this conversation"))?;
            if !team.allow_auto_create {
                return Err(IdeError::invalid(
                    "auto-creating or modifying team members by the lead agent is disabled by the user",
                ));
            }
            let action = req_str(&args, "action")?;
            let opt_str = |key: &str| {
                args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
            };
            let updated = match action.as_str() {
                "upsert" => {
                    let input = AgentTeamMemberInput {
                        id: opt_str("member_id"),
                        name: req_str(&args, "name")?,
                        role: opt_str("role").unwrap_or_default(),
                        agent_type: req_str(&args, "agent_type")?,
                        model: opt_str("model"),
                    };
                    manager.upsert_team_member(&caller.task_id, input)?
                }
                "remove" => {
                    let member_id = req_str(&args, "member_id")?;
                    manager.remove_team_member(&caller.task_id, &member_id)?
                }
                other => return Err(IdeError::invalid(format!("unsupported action `{other}`"))),
            };
            to_json_string(&updated.team)
        })),
        "get_delegation_status" if collab.delegation_enabled && !caller.host_tools_agent => {
            Some(run_async(host, async {
                let ids = args
                    .get("task_ids")
                    .and_then(Value::as_array)
                    .ok_or_else(|| IdeError::invalid("`task_ids` array is required"))?
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>();
                let wait_ms = args.get("wait_ms").and_then(Value::as_u64);
                let tasks = manager.get_delegation_status(&caller.task_id, ids, wait_ms, cancel).await?;
                to_json_string(&json!({ "tasks": tasks }))
            }))
        }
        "cancel_delegation" if collab.delegation_enabled && !caller.host_tools_agent => Some(run_async(host, async {
            let task_id = req_str(&args, "task_id")?;
            let report = manager.cancel_delegation(&caller.task_id, &task_id).await?;
            to_json_string(&report)
        })),
        "resume_delegation" if collab.delegation_enabled && !caller.host_tools_agent => Some(run_async(host, async {
            let task_id = req_str(&args, "task_id")?;
            let reason = args.get("reason").and_then(Value::as_str).map(str::to_owned);
            let report = manager.resume_delegation(&caller.task_id, &task_id, reason).await?;
            to_json_string(&report)
        })),
        "check_user_feedback" if collab.feedback_enabled => {
            if cancel.is_cancelled() {
                return Some(Err(ToolCallError::Failed(IdeError::cancelled().message)));
            }
            let outcome = manager
                .pull_feedback(&caller.task_id)
                .and_then(|res| to_json_string(&res))
                .map_err(|e| ToolCallError::Failed(e.message));
            Some(outcome)
        }
        "ask_user_question" if collab.ask_enabled => Some(run_async(host, async {
            let raw_questions = args
                .get("questions")
                .and_then(Value::as_array)
                .ok_or_else(|| IdeError::invalid("`questions` array is required"))?;
            let questions = parse_questions(raw_questions)?;
            let out = manager.ask_user_question_blocking(&caller.task_id, questions, cancel).await?;
            to_json_string(&out)
        })),
        "get_agent_session" if collab.sessions_enabled => Some(run_async(host, async {
            let session_id = args
                .get("session_id")
                .or_else(|| args.get("sessionId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| IdeError::invalid("`session_id` is required"))?;
            let max_messages = args
                .get("max_messages")
                .or_else(|| args.get("maxMessages"))
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, 200))
                .unwrap_or(40);
            let include_tool_outputs = args.get("includeToolOutputs").and_then(Value::as_bool).unwrap_or(false);
            let payload =
                sessions::lookup_session_json(host.clone(), session_id, max_messages, include_tool_outputs).await?;
            to_json_string(&payload)
        })),
        _ => None,
    }
}

fn run_async<F>(host: &Host, fut: F) -> Result<String, ToolCallError>
where
    F: std::future::Future<Output = Result<String, IdeError>>,
{
    host.runtime.block_on(fut).map_err(|e| ToolCallError::Failed(e.message))
}

fn to_json_string<T: serde::Serialize>(val: &T) -> Result<String, IdeError> {
    serde_json::to_string(val).map_err(|e| IdeError::internal(format!("failed to serialize output: {e}")))
}

fn req_str(args: &Value, key: &str) -> Result<String, IdeError> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| IdeError::invalid(format!("`{key}` is required")))
}

fn parse_questions(raw: &[Value]) -> Result<Vec<AgentQuestion>, IdeError> {
    if raw.is_empty() || raw.len() > 4 {
        return Err(IdeError::invalid("`questions` must contain 1..=4 entries"));
    }
    let mut out = Vec::with_capacity(raw.len());
    for (idx, q) in raw.iter().enumerate() {
        let question = q
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| IdeError::invalid(format!("question #{idx} missing text")))?
            .to_owned();
        let header = q.get("header").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
        let multi_select = q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false);
        let raw_opts = q
            .get("options")
            .and_then(Value::as_array)
            .ok_or_else(|| IdeError::invalid(format!("question #{idx} missing options")))?;
        if raw_opts.len() < 2 || raw_opts.len() > 4 {
            return Err(IdeError::invalid(format!("question #{idx} must have 2..=4 options")));
        }
        let mut options = Vec::with_capacity(raw_opts.len());
        for opt in raw_opts {
            let label = opt
                .get("label")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| IdeError::invalid("option label cannot be empty"))?
                .to_owned();
            let description = opt.get("description").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
            let preview = opt.get("preview").and_then(Value::as_str).map(str::to_owned);
            options.push(AgentQuestionOption { label, description, preview });
        }
        out.push(AgentQuestion { answer_key: Some(question.clone()), header, question, multi_select, options });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;
    use ide_agent::{AgentPrompt, Isolation, NewAgentTask, TaskRelation};
    use ide_workspace::settings::SettingsScope;
    use std::collections::BTreeMap;

    fn setup_host_and_manager() -> (tempfile::TempDir, Arc<Host>, Arc<AgentManager>, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let project_dir = base.join("proj");
        std::fs::create_dir_all(&project_dir).unwrap();
        let host = Arc::new(Host::new(HostConfig::for_test(&base)));
        let project = host.open_project("main", &project_dir).unwrap();
        (tmp, host, project.agents.clone(), project_dir)
    }

    fn caller_at_depth(task_id: &str, depth: u32, root: &PathBuf) -> McpCallerSession {
        McpCallerSession {
            task_id: task_id.to_owned(),
            provider: "claude".to_owned(),
            cwd: root.clone(),
            project_root: Some(root.clone()),
            delegation_depth: depth,
            relation: TaskRelation::Standalone,
            host_tools_agent: false,
            is_automation_session: false,
            in_scheduled_turn: false,
            active_automation_id: None,
        }
    }

    async fn create_idle_task(manager: &AgentManager, root: &PathBuf) -> ide_agent::AgentTask {
        manager
            .create(NewAgentTask {
                project_root: Some(ide_core::IpcPath(root.clone())),
                prompt: AgentPrompt { text: "test task".into(), files: vec![], images: vec![] },
                provider: "claude".into(),
                config: vec![],
                isolation: Isolation::Local,
                base: None,
                mcp_overrides: BTreeMap::new(),
                skill_overrides: BTreeMap::new(),
                memory_overrides: None,
                idle: true,
                ephemeral: false,
            })
            .await
            .unwrap()
    }

    async fn call_blocking(
        host: Arc<Host>,
        caller: McpCallerSession,
        manager: Arc<AgentManager>,
        tool: &'static str,
        args: &'static str,
    ) -> Result<String, ToolCallError> {
        tokio::task::spawn_blocking(move || {
            call_tool(&host, &caller, &manager, tool, args, CancellationToken::new()).expect("tool should be enabled")
        })
        .await
        .unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn tools_for_session_respects_depth_limit_and_feature_flags() {
        let (_tmp, host, manager, root) = setup_host_and_manager();

        // 默认开启深度限制（如 3），depth=0 应暴露全套 7 个协作工具
        let shallow = caller_at_depth("task-root", 0, &root);
        let tools_shallow = tools_for_session(&host, &shallow, &manager);
        let names_shallow: Vec<&str> = tools_shallow.iter().map(|t| t.name.as_str()).collect();
        for expected in [
            "delegate_to_agent",
            "get_delegation_status",
            "cancel_delegation",
            "resume_delegation",
            "check_user_feedback",
            "ask_user_question",
            "get_agent_session",
        ] {
            assert!(names_shallow.contains(&expected), "missing {expected} in {names_shallow:?}");
        }

        // 当递归深度达到上限（delegation_depth >= clamped_depth_limit）时，自动隐藏 delegate_to_agent，避免子会话继续套娃
        let limit = host.global_settings.effective().agents.collab.clamped_depth_limit();
        let at_limit = caller_at_depth("task-leaf", limit, &root);
        let tools_leaf = tools_for_session(&host, &at_limit, &manager);
        let names_leaf: Vec<&str> = tools_leaf.iter().map(|t| t.name.as_str()).collect();
        assert!(!names_leaf.contains(&"delegate_to_agent"));
        assert!(names_leaf.contains(&"get_delegation_status"));
        assert!(names_leaf.contains(&"check_user_feedback"));

        // 关闭总开关后，工具列表应清空
        host.global_settings.set(SettingsScope::Global, "agents.collab.enabled", Value::Bool(false)).unwrap();
        assert!(tools_for_session(&host, &shallow, &manager).is_empty());

        // Agent 模式（宿主 fs/terminal 通道关闭）下委托工具组整体隐藏，其余协作工具保留
        host.global_settings.set(SettingsScope::Global, "agents.collab.enabled", Value::Bool(true)).unwrap();
        let agent_mode = McpCallerSession { host_tools_agent: true, ..caller_at_depth("task-sandboxed", 0, &root) };
        let sandboxed_tools = tools_for_session(&host, &agent_mode, &manager);
        let names: Vec<&str> = sandboxed_tools.iter().map(|t| t.name.as_str()).collect();
        for hidden in ["delegate_to_agent", "get_delegation_status", "cancel_delegation", "resume_delegation"] {
            assert!(!names.contains(&hidden), "{hidden} must be hidden in agent mode: {names:?}");
        }
        assert!(names.contains(&"ask_user_question"));
        assert!(names.contains(&"check_user_feedback"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pull_feedback_channel_throttles_empty_polls_and_guards_idle_queue() {
        let (_tmp, host, manager, root) = setup_host_and_manager();
        let created = create_idle_task(&manager, &root).await;
        let caller = caller_at_depth(&created.id, 0, &root);

        // 先连续三次空轮询，第 3 次应返回防死循环退避提示
        for attempt in 1..=3 {
            let res = call_tool(&host, &caller, &manager, "check_user_feedback", "{}", CancellationToken::new())
                .expect("tool should be enabled")
                .expect("pull feedback succeeds");
            let parsed: Value = serde_json::from_str(&res).unwrap();
            assert_eq!(parsed["count"], 0);
            assert_eq!(parsed["feedback"].as_array().unwrap().len(), 0);
            if attempt < 3 {
                assert_eq!(parsed["hint"], Value::Null);
            } else {
                assert!(
                    parsed["hint"].as_str().unwrap_or_default().contains("Stop polling"),
                    "expected anti-spin warning on 3rd empty poll, got {parsed}"
                );
            }
        }

        // 空闲会话不允许入队反馈便条，拒绝并发出明确提示
        let idle_err = manager.queue_feedback(&created.id, "非运行态消息".into()).unwrap_err();
        assert!(idle_err.message.contains("active turn"), "unexpected error: {}", idle_err.message);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn delegation_status_cancel_resume_and_question_validation_work() {
        let (_tmp, host, manager, root) = setup_host_and_manager();
        let created = create_idle_task(&manager, &root).await;
        let caller = caller_at_depth(&created.id, 0, &root);

        // 查询未知 task_id 返回 status="unknown"
        let status_res = call_blocking(
            host.clone(),
            caller.clone(),
            manager.clone(),
            "get_delegation_status",
            r#"{"task_ids":["missing-task-1"]}"#,
        )
        .await
        .unwrap();
        let status_json: Value = serde_json::from_str(&status_res).unwrap();
        assert_eq!(status_json["tasks"][0]["task_id"], "missing-task-1");
        assert_eq!(status_json["tasks"][0]["status"], "unknown");

        // cancel 对不存在的委派任务返回 status="unknown"，resume 返回明确错误
        let cancel_res = call_blocking(
            host.clone(),
            caller.clone(),
            manager.clone(),
            "cancel_delegation",
            r#"{"task_id":"missing-task-1"}"#,
        )
        .await
        .unwrap();
        let cancel_json: Value = serde_json::from_str(&cancel_res).unwrap();
        assert_eq!(cancel_json["task_id"], "missing-task-1");
        assert_eq!(cancel_json["status"], "unknown");
        assert!(cancel_json["error"].as_str().unwrap_or_default().contains("not found"));

        let resume_err = call_blocking(
            host.clone(),
            caller.clone(),
            manager.clone(),
            "resume_delegation",
            r#"{"task_id":"missing-task-1"}"#,
        )
        .await
        .unwrap_err();
        assert!(!format!("{resume_err:?}").is_empty());

        // parse_questions 校验题量与选项边界
        assert!(parse_questions(&[]).is_err());
        let too_few_opts = vec![json!({
            "question": "Pick one?",
            "header": "Choice",
            "multiSelect": false,
            "options": [{"label": "Only one", "description": "desc"}]
        })];
        assert!(parse_questions(&too_few_opts).is_err());

        let valid = vec![json!({
            "question": "Which runtime?",
            "header": "Runtime",
            "multiSelect": true,
            "options": [
                {"label": "Tokio", "description": "Async runtime", "preview": "tokio::main"},
                {"label": "Sync", "description": "Blocking threads"}
            ]
        })];
        let parsed_q = parse_questions(&valid).unwrap();
        assert_eq!(parsed_q.len(), 1);
        assert!(parsed_q[0].multi_select);
        assert_eq!(parsed_q[0].options[0].preview.as_deref(), Some("tokio::main"));
    }
}
