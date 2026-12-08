//! Built-in `get_agent_session` MCP tool: lets any agent read another TangWorks
//! conversation by the Session ID (full UUID or short prefix) copied from the sidebar
//! or Session Details panel.
use super::tool::{Output, Param, ParamType, Tool};
use ide_agent::{AgentEntry, AgentTask};
use ide_core::IdeError;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;

const DEFAULT_MAX_MESSAGES: usize = 40;
const HARD_MAX_MESSAGES: usize = 200;
const MAX_TEXT_CHARS: usize = 2000;
const MAX_TOOL_OUTPUT_CHARS: usize = 600;

pub fn tools() -> Vec<Tool> {
    vec![get_agent_session()]
}

#[derive(Deserialize)]
struct DiskTaskFile {
    task: AgentTask,
    #[serde(default)]
    entries: Vec<AgentEntry>,
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut it = text.chars();
    let head: String = it.by_ref().take(max_chars).collect();
    if it.next().is_some() { format!("{head}…(truncated)") } else { head }
}

fn matches_session_id(candidate_id: &str, query: &str) -> bool {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return false;
    }
    let id = candidate_id.to_ascii_lowercase();
    id == q || (q.len() >= 6 && id.starts_with(&q))
}

fn normalize_session_query(raw_id: &str) -> String {
    let mut s = raw_id.trim();
    for prefix in ["tangworks://session/", "codeg://session/"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest;
            break;
        }
    }
    if let Some((_, rest)) = s.split_once(':') {
        s = rest;
    }
    s.trim().to_owned()
}

pub(super) async fn lookup_session_json(
    host: std::sync::Arc<crate::Host>,
    raw_id: String,
    max_messages: usize,
    include_tool_outputs: bool,
) -> Result<Value, IdeError> {
    let query = normalize_session_query(&raw_id);
    if query.is_empty() {
        return Err(IdeError::invalid("`sessionId` is required"));
    }
    let found = tokio::task::spawn_blocking(move || {
        let mut best_mem: Option<(AgentTask, Vec<AgentEntry>)> = None;
        let mut scan_mgr = |mgr: &ide_agent::AgentManager| {
            for task in mgr.list_tasks() {
                if !matches_session_id(&task.id, &query) {
                    continue;
                }
                if let Ok(entries) = mgr.entries(&task.id, None) {
                    let replace = match &best_mem {
                        None => true,
                        Some((prev, _)) => task.updated_ms > prev.updated_ms,
                    };
                    if replace {
                        best_mem = Some((task, entries));
                    }
                }
            }
        };
        for proj in host.projects() {
            scan_mgr(&proj.agents);
        }
        for mgr in host.automations.all_agent_managers() {
            scan_mgr(&mgr);
        }
        if best_mem.is_some() {
            return best_mem;
        }
        load_from_disk(&host.data_dir.join("agents"), &query)
    })
    .await
    .map_err(|e| IdeError::internal(format!("failed to read agent session: {e}")))?;

    let Some((task, entries)) = found else {
        return Err(IdeError::not_found(format!("No TangWorks agent session found matching `{raw_id}`")));
    };
    Ok(format_session_response(&task, &entries, max_messages, include_tool_outputs))
}

fn load_from_disk(agents_root: &Path, query: &str) -> Option<(AgentTask, Vec<AgentEntry>)> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return None;
    }
    let mut best: Option<(AgentTask, Vec<AgentEntry>)> = None;
    for dir_entry in std::fs::read_dir(agents_root).into_iter().flatten().flatten() {
        let dir_path = dir_entry.path();
        if !dir_path.is_dir() || dir_path.file_name().and_then(|n| n.to_str()) == Some("cli") {
            continue;
        }
        for file in std::fs::read_dir(&dir_path).into_iter().flatten().flatten() {
            let path = file.path();
            if path.extension().is_none_or(|e| e != "json") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !matches_session_id(stem, &q) {
                continue;
            }
            let Ok(raw) = std::fs::read(&path) else {
                continue;
            };
            let Ok(parsed) = serde_json::from_slice::<DiskTaskFile>(&raw) else {
                continue;
            };
            let replace = match &best {
                None => true,
                Some((prev, _)) => parsed.task.updated_ms > prev.updated_ms,
            };
            if replace {
                best = Some((parsed.task, parsed.entries));
            }
        }
    }
    best
}

fn format_session_response(
    task: &AgentTask,
    entries: &[AgentEntry],
    max_messages: usize,
    include_tool_outputs: bool,
) -> Value {
    // 汇总该会话所有实际修改过的文件及增删行数
    let mut files_map: HashMap<String, (String, u32, u32)> = HashMap::new();
    for entry in entries {
        if let AgentEntry::Tool { diffs, .. } = entry {
            for d in diffs {
                let norm = d.path.0.to_string_lossy().replace('\\', "/");
                let key = norm.to_ascii_lowercase();
                let item = files_map.entry(key).or_insert_with(|| (norm, 0, 0));
                item.1 = item.1.saturating_add(d.added);
                item.2 = item.2.saturating_add(d.removed);
            }
        }
    }
    let mut modified_files: Vec<Value> = files_map
        .into_values()
        .map(|(path, added, removed)| json!({ "path": path, "added": added, "removed": removed }))
        .collect();
    modified_files.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));

    // 提取精简对话历史（用户消息、智能体回复、修改文件的工具调用），避免上下文膨胀
    let mut compact: Vec<Value> = Vec::new();
    for entry in entries {
        match entry {
            AgentEntry::User { text, sent_ms, .. } => {
                if !text.trim().is_empty() {
                    compact.push(json!({
                        "role": "user",
                        "text": truncate_chars(text.trim(), MAX_TEXT_CHARS),
                        "sentMs": sent_ms,
                    }));
                }
            }
            AgentEntry::Agent { text } => {
                if !text.trim().is_empty() {
                    compact.push(json!({
                        "role": "assistant",
                        "text": truncate_chars(text.trim(), MAX_TEXT_CHARS),
                    }));
                }
            }
            AgentEntry::Tool { title, kind, status, diffs, locations, output, .. } => {
                if diffs.is_empty() && !include_tool_outputs {
                    continue;
                }
                let mut obj = json!({
                    "role": "tool",
                    "kind": kind,
                    "title": title,
                    "status": status,
                });
                if !diffs.is_empty() {
                    obj["diffs"] = json!(
                        diffs
                            .iter()
                            .map(|d| json!({ "path": d.path, "added": d.added, "removed": d.removed }))
                            .collect::<Vec<_>>()
                    );
                } else if !locations.is_empty() {
                    obj["locations"] = json!(locations);
                }
                if include_tool_outputs && let Some(out) = output.as_deref().filter(|s| !s.trim().is_empty()) {
                    obj["output"] = json!(truncate_chars(out.trim(), MAX_TOOL_OUTPUT_CHARS));
                }
                compact.push(obj);
            }
            AgentEntry::Error { message } => {
                compact.push(json!({
                    "role": "error",
                    "text": truncate_chars(message.trim(), MAX_TOOL_OUTPUT_CHARS),
                }));
            }
            _ => {}
        }
    }

    let total_messages = compact.len();
    let truncated = total_messages > max_messages;
    let messages = if truncated { compact.split_off(total_messages - max_messages) } else { compact };

    json!({
        "sessionId": task.id,
        "title": task.title,
        "provider": task.provider,
        "status": task.status,
        "projectRoot": task.project_root,
        "cwd": task.cwd,
        "branch": task.branch,
        "updatedMs": task.updated_ms,
        "modifiedFiles": modified_files,
        "totalEntries": entries.len(),
        "totalMessages": total_messages,
        "returnedMessages": messages.len(),
        "truncated": truncated,
        "messages": messages,
    })
}

fn get_agent_session() -> Tool {
    Tool::new(
        "get_agent_session",
        "Reads another TangWorks AI conversation by its Session ID (full ID or short 8-char prefix copied from the \
sidebar or Session Details panel). Returns the session's metadata (title, provider, projectRoot, cwd, branch, status), \
modified files summary, and recent user/assistant messages so you can understand or continue context from that session.",
        |call| async move {
            let raw_id = call
                .opt_str("sessionId")?
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| IdeError::invalid("`sessionId` is required"))?;
            let max_messages = call
                .args
                .get("maxMessages")
                .and_then(Value::as_u64)
                .map(|n| (n as usize).clamp(1, HARD_MAX_MESSAGES))
                .unwrap_or(DEFAULT_MAX_MESSAGES);
            let include_tool_outputs = call.flag("includeToolOutputs", false)?;

            let payload = lookup_session_json(call.host.clone(), raw_id, max_messages, include_tool_outputs).await?;
            Output::json(payload)
        },
    )
    .param(Param::required(
        "sessionId",
        ParamType::String,
        "TangWorks Session ID (full ID or short prefix copied from the sidebar or Session Details)",
    ))
    .param(Param::optional(
        "maxMessages",
        ParamType::Integer,
        "Maximum number of recent messages to return (default 40, max 200)",
    ))
    .param(Param::optional(
        "includeToolOutputs",
        ParamType::Boolean,
        "Whether to include truncated tool outputs alongside messages and file diffs (default false)",
    ))
}
