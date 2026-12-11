//! Folds ACP `session/update` notifications into a task's entries.

use crate::model::{AgentEntry, AgentImage, AgentPlanItem, AgentSubagentStatus, AgentToolDiff, AgentToolStatus};
use ide_core::IpcPath;
use serde_json::Value;
use std::collections::HashMap;

/// Tool output kept per call; longer output keeps its tail.
const MAX_OUTPUT: usize = 64 * 1024;

/// Image files a read tool names that are shown when it reports none itself.
const MAX_READ_IMAGES: usize = 4;

#[derive(Default)]
pub(crate) struct Timeline {
    pub entries: Vec<AgentEntry>,
    tools: HashMap<String, usize>,
    plan: Option<usize>,
    /// Subagent cards, by the subagent's session id.
    cards: HashMap<String, usize>,
    /// Context compaction boundary dividers, by compaction id.
    compactions: HashMap<String, usize>,
    /// Session messages, by message id.
    messages: HashMap<String, usize>,
}

/// What a `session/update` changed in the timeline.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Applied {
    /// Indices of the entries added or changed.
    pub changed: Vec<usize>,
}

impl Timeline {
    pub fn from_entries(entries: Vec<AgentEntry>) -> Self {
        let mut t = Self { entries, ..Self::default() };
        for (i, e) in t.entries.iter().enumerate() {
            match e {
                AgentEntry::Tool { id, .. } => {
                    t.tools.insert(id.clone(), i);
                }
                AgentEntry::Plan { .. } => t.plan = Some(i),
                AgentEntry::Subagent { id, .. } => {
                    t.cards.insert(id.clone(), i);
                }
                AgentEntry::Compaction { id, .. } => {
                    t.compactions.insert(id.clone(), i);
                }
                _ => {}
            }
        }
        t
    }

    pub fn push(&mut self, entry: AgentEntry) -> usize {
        self.entries.push(entry);
        self.entries.len() - 1
    }

    /// Applies one `session/update` `update` object.
    pub fn apply(&mut self, update: &Value) -> Applied {
        let mut out = Applied::default();
        let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
        match kind {
            "user_question" => {
                let id = str_field(update, "id");
                let Ok(questions) = serde_json::from_value::<Vec<crate::model::AgentQuestion>>(
                    update.get("questions").cloned().unwrap_or(Value::Null),
                ) else {
                    return out;
                };
                if id.is_empty()
                    || questions.is_empty()
                    || self.entries.iter().any(|e| matches!(e, AgentEntry::Question { id: known, .. } if known == &id))
                {
                    return out;
                }
                let index =
                    self.push(AgentEntry::Question { id, title: str_field(update, "title"), questions, chosen: None });
                out.changed.push(index);
            }
            "compaction" => {
                let id = str_field(update, "compactionId");
                if id.is_empty() {
                    return out;
                }
                let trigger = str_field(update, "trigger");
                let status = str_field(update, "status");
                let pre_tokens = update.get("preTokens").and_then(Value::as_u64);
                let post_tokens = update.get("postTokens").and_then(Value::as_u64);
                let summary = update.get("summary").and_then(Value::as_str).map(str::to_owned);
                let error = update.get("error").and_then(Value::as_str).map(str::to_owned);
                let index = match self.compactions.get(&id).copied() {
                    Some(existing) => {
                        if let Some(AgentEntry::Compaction {
                            trigger: t,
                            status: st,
                            pre_tokens: pre,
                            post_tokens: post,
                            summary: sum,
                            error: err,
                            ..
                        }) = self.entries.get_mut(existing)
                        {
                            if !trigger.is_empty() {
                                *t = trigger;
                            }
                            if !status.is_empty() {
                                *st = status;
                            }
                            if pre_tokens.is_some() {
                                *pre = pre_tokens;
                            }
                            if post_tokens.is_some() {
                                *post = post_tokens;
                            }
                            if summary.is_some() {
                                *sum = summary;
                            }
                            if error.is_some() {
                                *err = error;
                            }
                        }
                        existing
                    }
                    None => {
                        let i = self.push(AgentEntry::Compaction {
                            id: id.clone(),
                            trigger: if trigger.is_empty() { "auto".into() } else { trigger },
                            status: if status.is_empty() { "in_progress".into() } else { status },
                            pre_tokens,
                            post_tokens,
                            summary,
                            error,
                        });
                        self.compactions.insert(id, i);
                        i
                    }
                };
                out.changed.push(index);
            }
            "agent_message_chunk" | "agent_thought_chunk" => {
                let Some(text) = content_text(update.get("content")) else { return out };
                out.changed.push(self.append_text(kind == "agent_thought_chunk", &text));
            }
            "tool_call" => {
                let id = str_field(update, "toolCallId");
                let entry = AgentEntry::Tool {
                    id: id.clone(),
                    title: str_field(update, "title"),
                    kind: update.get("kind").and_then(Value::as_str).unwrap_or("other").to_owned(),
                    status: tool_status(update.get("status")).unwrap_or(AgentToolStatus::Pending),
                    locations: locations(update.get("locations")),
                    output: None,
                    images: Vec::new(),
                    diffs: Vec::new(),
                    started_ms: Some(crate::now_ms()),
                    ended_ms: None,
                    command: None,
                    mcp_server: None,
                    input: None,
                };
                let index = match self.tools.get(&id) {
                    Some(&i) => {
                        self.entries[i] = entry;
                        i
                    }
                    None => {
                        let i = self.push(entry);
                        self.tools.insert(id, i);
                        i
                    }
                };
                self.merge_tool(index, update);
                out.changed.push(index);
                if let Some(plan_idx) = self.maybe_update_plan_from_tool(index, update) {
                    out.changed.push(plan_idx);
                }
            }
            "tool_call_update" => {
                let Some(&index) = self.tools.get(&str_field(update, "toolCallId")) else { return out };
                self.merge_tool(index, update);
                out.changed.push(index);
                if let Some(plan_idx) = self.maybe_update_plan_from_tool(index, update) {
                    out.changed.push(plan_idx);
                }
            }
            "plan" => {
                let items = update
                    .get("entries")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .map(|e| AgentPlanItem { content: str_field(e, "content"), status: str_field(e, "status") })
                            .collect()
                    })
                    .unwrap_or_default();
                let index = self.upsert_plan(items);
                out.changed.push(index);
            }
            _ => {}
        }
        out
    }

    fn upsert_plan(&mut self, items: Vec<AgentPlanItem>) -> usize {
        let entry = AgentEntry::Plan { items };
        let index = match self.plan {
            Some(i) => {
                self.entries[i] = entry;
                i
            }
            None => self.push(entry),
        };
        self.plan = Some(index);
        index
    }

    /// 兼容 Google Antigravity (`update_steps` / `Run update_steps`)、Claude (`TodoWrite`)、
    /// Codex (`update_plan`) 等不单独发送 ACP `plan` 事件的智能体：从工具调用 `rawInput` 提取步骤同步为 `AgentEntry::Plan`。
    fn maybe_update_plan_from_tool(&mut self, tool_index: usize, update: &Value) -> Option<usize> {
        let title = match &self.entries[tool_index] {
            AgentEntry::Tool { title, .. } => title.as_str(),
            _ => return None,
        };
        let items = extract_plan_items_from_tool(title, update)?;
        Some(self.upsert_plan(items))
    }

    fn append_text(&mut self, thought: bool, text: &str) -> usize {
        match self.entries.last_mut() {
            Some(AgentEntry::Agent { text: t }) if !thought => t.push_str(text),
            Some(AgentEntry::Thought { text: t, .. }) if thought => t.push_str(text),
            _ => {
                let text = text.to_owned();
                return self.push(if thought {
                    AgentEntry::Thought { text, started_ms: Some(crate::now_ms()) }
                } else {
                    AgentEntry::Agent { text }
                });
            }
        }
        self.entries.len() - 1
    }

    fn merge_tool(&mut self, index: usize, update: &Value) {
        let AgentEntry::Tool {
            title,
            kind,
            status,
            locations: locs,
            output,
            images,
            diffs,
            ended_ms,
            command,
            mcp_server,
            input,
            ..
        } = &mut self.entries[index]
        else {
            return;
        };
        if let Some(t) = update.get("title").and_then(Value::as_str) {
            *title = t.to_owned();
        }
        if let Some(k) = update.get("kind").and_then(Value::as_str) {
            *kind = k.to_owned();
        }
        if let Some(s) = tool_status(update.get("status")) {
            *status = s;
            if matches!(s, AgentToolStatus::Completed | AgentToolStatus::Failed) && ended_ms.is_none() {
                *ended_ms = Some(crate::now_ms());
            }
        }
        if let Some(raw) = update.pointer("/rawInput/command").or_else(|| update.pointer("/rawInput/cmd"))
            && let Some(cmd) = crate::security::command_from_value(raw)
        {
            *command = Some(crate::shell_script(&cmd).unwrap_or(cmd));
        }
        // 提取 MCP 服务器名称、规范化工具名与入参 JSON（兼容 Antigravity call_mcp_tool / mcp_<server>_<tool> 与 Claude/Codex mcp__<server>__<tool>）
        if command.is_none() {
            if let Some((server, tool_opt)) = extract_mcp_info(update, title) {
                *mcp_server = Some(server);
                if let Some(clean_tool) = tool_opt {
                    *title = clean_tool;
                }
                *kind = "mcp".to_owned();
            } else if is_mcp_like_title(title) && (kind == "execute" || kind == "other") {
                *kind = "mcp".to_owned();
            }
            if kind == "mcp"
                && let Some(formatted) = extract_mcp_input(update)
            {
                *input = Some(formatted);
            }
        }
        if update.get("locations").is_some_and(Value::is_array) {
            *locs = locations(update.get("locations"));
        }
        if let Some(content) = update.get("content").and_then(Value::as_array) {
            merge_content(content, output, images, diffs);
        }
        // Agents that only name the image a read tool opened (Cursor): show the file itself.
        if *status == AgentToolStatus::Completed && kind == "read" && images.is_empty() {
            images.extend(
                locs.iter()
                    .filter(|p| p.0.is_absolute())
                    .take(MAX_READ_IMAGES)
                    .filter_map(|p| crate::images::from_file(&p.0)),
            );
        }
    }

    /// Adds or updates the card of subagent `id` from its `subagent_update`; returns the
    /// card's index and whether the subagent just stopped working.
    pub fn subagent(&mut self, id: &str, update: &Value, now: f64) -> (usize, bool) {
        let index = match self.cards.get(id) {
            Some(&i) => i,
            None => {
                let i = self.push(AgentEntry::Subagent {
                    id: id.to_owned(),
                    title: None,
                    description: None,
                    status: AgentSubagentStatus::Running,
                    error: None,
                    prompt: None,
                    reply: None,
                    tools: 0,
                    activity: None,
                    started_ms: now,
                    ended_ms: None,
                    cancellable: false,
                });
                self.cards.insert(id.to_owned(), i);
                i
            }
        };
        let AgentEntry::Subagent { title, description, status, error, ended_ms, cancellable, .. } =
            &mut self.entries[index]
        else {
            return (index, false);
        };
        // Patch semantics: an omitted field is unchanged, `null` clears it.
        if let Some(v) = update.get("title") {
            *title = v.as_str().map(str::to_owned);
        }
        if let Some(v) = update.get("description") {
            *description = v.as_str().map(str::to_owned);
        }
        if let Some(v) = update.get("capabilities") {
            *cancellable = v.get("cancel").is_some_and(Value::is_object);
        }
        let mut stopped = false;
        if let Some((next, message)) = update.get("state").and_then(subagent_status) {
            let working = matches!(next, AgentSubagentStatus::Running | AgentSubagentStatus::NeedsInput);
            stopped = !working && ended_ms.is_none();
            *ended_ms = if working { None } else { ended_ms.or(Some(now)) };
            *status = next;
            *error = message;
        }
        (index, stopped)
    }

    /// Sets (or with `append`, extends) what subagent `id` was asked or answered, on its card.
    pub fn card_message(&mut self, id: &str, reply: bool, text: &str, append: bool) -> Option<usize> {
        let &index = self.cards.get(id)?;
        let AgentEntry::Subagent { prompt, reply: answer, .. } = &mut self.entries[index] else { return None };
        let field = if reply { answer } else { prompt };
        match field {
            Some(t) if append => t.push_str(text),
            _ => *field = Some(text.to_owned()),
        }
        Some(index)
    }

    /// Adds, replaces or (with `append`) extends session message `id`.
    pub fn message(&mut self, id: &str, incoming: bool, text: &str, append: bool) -> usize {
        if let Some(&i) = self.messages.get(id)
            && let AgentEntry::Message { text: t, .. } = &mut self.entries[i]
        {
            if append {
                t.push_str(text);
            } else {
                *t = text.to_owned();
            }
            return i;
        }
        let i = self.push(AgentEntry::Message { incoming, text: text.to_owned() });
        self.messages.insert(id.to_owned(), i);
        i
    }

    /// Updates subagent `id`'s card with what its own timeline `of` shows: how many tool
    /// calls it made and its latest one. Returns the card's index when it changed.
    pub fn card_activity(&mut self, id: &str, of: &Timeline) -> Option<usize> {
        let &index = self.cards.get(id)?;
        let AgentEntry::Subagent { tools, activity, .. } = &mut self.entries[index] else { return None };
        let calls = of.entries.iter().filter_map(|e| match e {
            AgentEntry::Tool { title, kind, .. } => Some(if title.is_empty() { kind } else { title }),
            _ => None,
        });
        let count = calls.clone().count() as u32;
        let latest = calls.clone().next_back().cloned();
        if *tools == count && *activity == latest {
            return None;
        }
        *tools = count;
        *activity = latest;
        Some(index)
    }

    /// Marks the subagents still working as stopped (their agent is gone).
    pub fn stop_subagents(&mut self, now: f64) -> Vec<usize> {
        let mut changed = Vec::new();
        for (i, e) in self.entries.iter_mut().enumerate() {
            if let AgentEntry::Subagent { status, ended_ms, .. } = e
                && matches!(status, AgentSubagentStatus::Running | AgentSubagentStatus::NeedsInput)
            {
                *status = AgentSubagentStatus::Cancelled;
                *ended_ms = Some(now);
                changed.push(i);
            }
        }
        changed
    }

    /// Settles what an ended turn left open: running tools and pending permissions,
    /// and records when the turn ended (`done`) on the message that started it.
    pub fn end_turn(&mut self, done: Option<f64>) -> Vec<usize> {
        let mut changed = Vec::new();
        // A steered message rides along in a running turn; the one that started it owns its end.
        let started = self.entries.iter().rposition(|e| matches!(e, AgentEntry::User { steered: false, .. }));
        for (i, e) in self.entries.iter_mut().enumerate() {
            match e {
                AgentEntry::User { done_ms, .. } if Some(i) == started && done.is_some() && done_ms.is_none() => {
                    *done_ms = done;
                    changed.push(i);
                }
                AgentEntry::Tool { status, .. }
                    if matches!(status, AgentToolStatus::Pending | AgentToolStatus::Running) =>
                {
                    *status = AgentToolStatus::Failed;
                    changed.push(i);
                }
                AgentEntry::Permission { chosen, .. } if chosen.is_none() => {
                    *chosen = Some("Cancelled".into());
                    changed.push(i);
                }
                _ => {}
            }
        }
        changed
    }
}

fn str_field(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// The status a subagent `state` reports, with its error message; `None` for an unknown state.
fn subagent_status(state: &Value) -> Option<(AgentSubagentStatus, Option<String>)> {
    Some(match state.get("state")?.as_str()? {
        "running" => (AgentSubagentStatus::Running, None),
        "requires_action" => (AgentSubagentStatus::NeedsInput, None),
        "idle" => match state.get("stopReason").and_then(Value::as_str) {
            Some("cancelled") => (AgentSubagentStatus::Cancelled, None),
            Some("error") => (
                AgentSubagentStatus::Failed,
                state.pointer("/error/message").and_then(Value::as_str).map(str::to_owned),
            ),
            _ => (AgentSubagentStatus::Done, None),
        },
        _ => return None,
    })
}

/// Folds a tool update's content into its output, diffs and images.
fn merge_content(
    content: &[Value],
    output: &mut Option<String>,
    images: &mut Vec<AgentImage>,
    diffs: &mut Vec<AgentToolDiff>,
) {
    let mut text = String::new();
    let mut new_diffs = Vec::new();
    let mut new_images = Vec::new();
    for item in content {
        match item.get("type").and_then(Value::as_str) {
            Some("content") => {
                let content = item.get("content");
                if let Some(image) = content.and_then(crate::images::from_content) {
                    new_images.push(image);
                } else if let Some(t) = content_text(content) {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(&t);
                }
            }
            Some("diff") => {
                let old = item.get("oldText").and_then(Value::as_str).unwrap_or_default();
                let new = item.get("newText").and_then(Value::as_str).unwrap_or_default();
                let (added, removed) = line_stats(old, new);
                new_diffs.push(AgentToolDiff { path: IpcPath(str_field(item, "path").into()), added, removed });
            }
            _ => {}
        }
    }
    if !text.is_empty() {
        // The command a call announced (`$ cmd`) stays above the result that replaces it.
        let command = output.as_deref().and_then(|o| o.lines().next()).filter(|l| l.starts_with("$ "));
        if let Some(command) = command.filter(|c| !text.starts_with(c)) {
            text = format!("{command}\n{text}");
        }
        *output = Some(tail(text));
    }
    if !new_diffs.is_empty() {
        *diffs = new_diffs;
    }
    if !new_images.is_empty() {
        *images = new_images;
    }
}

/// The text of a list of content blocks, one per line.
pub(crate) fn blocks_text(content: Option<&Value>) -> String {
    let blocks = content.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    blocks.iter().filter_map(|b| content_text(Some(b))).collect::<Vec<_>>().join("\n")
}

pub(crate) fn content_text(content: Option<&Value>) -> Option<String> {
    let c = content?;
    match c.get("type").and_then(Value::as_str) {
        Some("text") => c.get("text").and_then(Value::as_str).map(str::to_owned),
        Some("resource_link") => c.get("uri").and_then(Value::as_str).map(str::to_owned),
        Some("resource") => c.pointer("/resource/text").and_then(Value::as_str).map(str::to_owned),
        _ => None,
    }
}

fn tool_status(v: Option<&Value>) -> Option<AgentToolStatus> {
    Some(match v?.as_str()? {
        "pending" => AgentToolStatus::Pending,
        "in_progress" => AgentToolStatus::Running,
        "completed" => AgentToolStatus::Completed,
        "failed" => AgentToolStatus::Failed,
        _ => return None,
    })
}

fn locations(v: Option<&Value>) -> Vec<IpcPath> {
    v.and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|l| l.get("path")?.as_str()).map(|p| IpcPath(p.into())).collect())
        .unwrap_or_default()
}

fn line_stats(old: &str, new: &str) -> (u32, u32) {
    ide_vcs::diff_hunks(old, new).iter().fold((0, 0), |(a, r), h| (a + h.lines, r + h.old_lines))
}

fn tail(mut text: String) -> String {
    if text.len() > MAX_OUTPUT {
        let mut cut = text.len() - MAX_OUTPUT;
        while !text.is_char_boundary(cut) {
            cut += 1;
        }
        text.replace_range(..cut, "…");
    }
    text
}

fn normalize_plan_tool_name(title: &str) -> String {
    let trimmed = title.trim();
    let bare = trimmed.strip_prefix("Run ").or_else(|| trimmed.strip_prefix("run ")).unwrap_or(trimmed);
    bare.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_lowercase()).collect()
}

fn normalize_plan_status(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "done" | "completed" | "complete" | "finished" | "success" => "completed".to_owned(),
        "in_progress" | "inprogress" | "running" | "active" | "working" => "in_progress".to_owned(),
        "skipped" | "cancelled" | "canceled" => "skipped".to_owned(),
        "failed" | "error" => "failed".to_owned(),
        _ => "pending".to_owned(),
    }
}

/// 从 Antigravity `update_steps` / `update_step` / `Run update_steps`、Claude `TodoWrite`、
/// Codex `update_plan`、Kimi `TodoList` 等工具的 `rawInput` 中解析出计划步骤列表。
fn extract_plan_items_from_tool(title: &str, update: &Value) -> Option<Vec<AgentPlanItem>> {
    let is_plan_tool = |candidate: &str| {
        let name = normalize_plan_tool_name(candidate);
        matches!(name.as_str(), "updatesteps" | "updatestep" | "todowrite" | "todolist" | "updateplan")
            || name.starts_with("updatesteps")
            || name.starts_with("updatestep")
    };
    let meta_name = update
        .pointer("/_meta/toolName")
        .or_else(|| update.pointer("/_meta/name"))
        .or_else(|| update.get("name"))
        .and_then(Value::as_str);
    if !is_plan_tool(title) && !meta_name.is_some_and(is_plan_tool) {
        return None;
    }
    let raw = update.get("rawInput").or_else(|| update.get("input")).or_else(|| update.get("arguments"))?;
    let parsed_owned: Value;
    let obj = match raw {
        Value::Object(_) => raw,
        Value::String(s) => {
            parsed_owned = serde_json::from_str(s).ok()?;
            &parsed_owned
        }
        _ => return None,
    };
    let container = obj.get("input").or_else(|| obj.get("arguments")).filter(|v| v.is_object()).unwrap_or(obj);
    let arr = container
        .get("steps")
        .or_else(|| container.get("todos"))
        .or_else(|| container.get("plan"))
        .or_else(|| container.get("items"))
        .and_then(Value::as_array)?;
    let items: Vec<AgentPlanItem> = arr
        .iter()
        .filter_map(|item| {
            let content = item
                .get("title")
                .or_else(|| item.get("content"))
                .or_else(|| item.get("step"))
                .and_then(Value::as_str)?
                .trim();
            if content.is_empty() {
                return None;
            }
            let status = item
                .get("status")
                .and_then(Value::as_str)
                .map(normalize_plan_status)
                .unwrap_or_else(|| "pending".to_owned());
            Some(AgentPlanItem { content: content.to_owned(), status })
        })
        .collect();
    (!items.is_empty()).then_some(items)
}

/// MCP 入参 JSON 最大保留字节数，避免超长入参撑爆时间线内存与磁盘快照。
const MAX_MCP_INPUT_BYTES: usize = 16 * 1024;

/// 判断标题是否明显表示 MCP 工具调用（兼容 `MCP Tool …`、`MCP · …`、`call_mcp_tool`、`mcp__…`）。
fn is_mcp_like_title(title: &str) -> bool {
    let t = title.trim();
    t.starts_with("MCP Tool ")
        || t.starts_with("MCP · ")
        || t.eq_ignore_ascii_case("call_mcp_tool")
        || t.starts_with("mcp__")
}

/// 从 `mcp__<server>__<tool>` 或 `mcp_<server>_<tool>` 中拆出 `(server, tool)`。
fn parse_mcp_qualified_name(name: &str) -> Option<(String, String)> {
    let trimmed = name.trim();
    if let Some(rest) = trimmed.strip_prefix("mcp__")
        && let Some((server, tool)) = rest.split_once("__")
        && !server.is_empty()
        && !tool.is_empty()
    {
        return Some((server.to_owned(), tool.to_owned()));
    }
    if let Some(rest) = trimmed.strip_prefix("mcp_")
        && !rest.starts_with('_')
        && let Some((server, tool)) = rest.split_once('_')
        && !server.is_empty()
        && !tool.is_empty()
    {
        return Some((server.to_owned(), tool.to_owned()));
    }
    None
}

/// 从 ACP `tool_call` / `tool_call_update` 的 `rawInput`、`_meta` 和 `title` 中提取 `(mcp_server, clean_tool_name)`。
fn extract_mcp_info(update: &Value, current_title: &str) -> Option<(String, Option<String>)> {
    let raw_input = update.get("rawInput").or_else(|| update.get("input"));
    let meta = update.get("_meta");

    // 1. 显式字段（Antigravity `call_mcp_tool` 的 `ServerName`/`ToolName` 或标准 `_meta.mcpServer`）
    let explicit_server = raw_input
        .and_then(|v| {
            v.get("ServerName")
                .or_else(|| v.get("serverName"))
                .or_else(|| v.get("server_name"))
                .or_else(|| v.get("mcpServer"))
                .or_else(|| v.get("server"))
        })
        .or_else(|| {
            meta.and_then(|m| {
                m.get("mcpServer")
                    .or_else(|| m.get("serverName"))
                    .or_else(|| m.get("server_name"))
                    .or_else(|| m.get("server"))
            })
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let explicit_tool = raw_input
        .and_then(|v| {
            v.get("ToolName").or_else(|| v.get("toolName")).or_else(|| v.get("tool_name")).or_else(|| v.get("tool"))
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    if let Some(server) = explicit_server {
        let tool = explicit_tool.or_else(|| {
            let stripped = current_title.trim().strip_prefix("MCP Tool ").map(str::trim);
            stripped.filter(|s| !s.is_empty()).map(str::to_owned)
        });
        return Some((server, tool));
    }

    // 2. 从 `_meta.toolName`、`rawInput._toolName` 或 `title` 的 `mcp__<server>__<tool>` / `mcp_<server>_<tool>` 中解析
    let candidates = [
        meta.and_then(|m| m.get("toolName").or_else(|| m.get("tool_name"))).and_then(Value::as_str),
        raw_input.and_then(|v| v.get("_toolName")).and_then(Value::as_str),
        Some(current_title),
    ];
    for candidate in candidates.into_iter().flatten() {
        let stripped = candidate.trim().strip_prefix("MCP Tool ").unwrap_or(candidate).trim();
        if let Some((server, tool)) = parse_mcp_qualified_name(stripped) {
            return Some((server, Some(tool)));
        }
    }
    None
}

/// 提取 MCP 工具调用的结构化入参 JSON（优先取 `Arguments` / `arguments`，否则取 `rawInput` 本体）。
fn extract_mcp_input(update: &Value) -> Option<String> {
    let raw = update.get("rawInput").or_else(|| update.get("input"))?;
    let payload = raw.get("Arguments").or_else(|| raw.get("arguments")).unwrap_or(raw);
    if payload.is_null() {
        return None;
    }
    if let Some(obj) = payload.as_object()
        && obj.is_empty()
    {
        return None;
    }
    let text = serde_json::to_string_pretty(payload).ok()?;
    if text.len() <= MAX_MCP_INPUT_BYTES {
        Some(text)
    } else {
        let mut end = MAX_MCP_INPUT_BYTES;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        Some(format!("{}…", &text[..end]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::AgentImage;
    use serde_json::json;

    #[test]
    fn antigravity_update_steps_tool_call_populates_and_updates_plan() {
        let mut t = Timeline::default();
        let first = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "s1",
            "title": "Run update_steps",
            "kind": "other",
            "status": "completed",
            "rawInput": {
                "steps": [
                    { "title": "Tag v0.0.4", "status": "done" },
                    { "title": "Fix timeout", "status": "in_progress" },
                    { "title": "Verify build", "status": "pending" }
                ]
            }
        });
        t.apply(&first);
        let plan_idx = t.plan.expect("plan should be created from Run update_steps");
        assert_eq!(
            t.entries[plan_idx],
            AgentEntry::Plan {
                items: vec![
                    AgentPlanItem { content: "Tag v0.0.4".into(), status: "completed".into() },
                    AgentPlanItem { content: "Fix timeout".into(), status: "in_progress".into() },
                    AgentPlanItem { content: "Verify build".into(), status: "pending".into() },
                ]
            }
        );

        let second = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "s2",
            "title": "update_steps",
            "kind": "other",
            "status": "completed",
            "rawInput": "{\"steps\":[{\"title\":\"Tag v0.0.4\",\"status\":\"done\"},{\"title\":\"Fix timeout\",\"status\":\"done\"}]}"
        });
        t.apply(&second);
        assert_eq!(t.plan, Some(plan_idx));
        assert_eq!(
            t.entries[plan_idx],
            AgentEntry::Plan {
                items: vec![
                    AgentPlanItem { content: "Tag v0.0.4".into(), status: "completed".into() },
                    AgentPlanItem { content: "Fix timeout".into(), status: "completed".into() },
                ]
            }
        );
    }

    #[test]
    fn asynchronous_questions_survive_turn_end_restart_and_duplicate_notifications() {
        let mut t = Timeline::default();
        let update = json!({"sessionUpdate":"user_question","id":"call-1","title":"Which?",
            "questions":[{"answerKey":"q1","question":"Which?","options":[]}]});
        assert_eq!(t.apply(&update).changed, vec![0]);
        assert!(t.end_turn(None).is_empty());
        assert!(matches!(&t.entries[0], AgentEntry::Question { chosen: None, .. }));
        let saved = serde_json::to_string(&t.entries).unwrap();
        let mut t = Timeline::from_entries(serde_json::from_str(&saved).unwrap());
        assert!(t.apply(&update).changed.is_empty());
        assert_eq!(t.entries.len(), 1);
        if let AgentEntry::Question { chosen, .. } = &mut t.entries[0] {
            *chosen = Some("One".into());
        }
        assert!(t.apply(&update).changed.is_empty());
        assert!(matches!(&t.entries[0], AgentEntry::Question { chosen: Some(answer), .. } if answer == "One"));
    }

    #[test]
    fn an_execute_call_keeps_the_command_from_its_structured_input() {
        let mut t = Timeline::default();
        let command = |t: &Timeline, i: usize| match &t.entries[i] {
            AgentEntry::Tool { command, .. } => command.clone(),
            _ => panic!(),
        };
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "a", "title": "Run command", "kind": "execute",
            "rawInput": {"command": "python hello_world.py"}}));
        assert_eq!(command(&t, 0).as_deref(), Some("python hello_world.py"));
        // An argv array whose shell wraps the script, sent with a later update.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "b", "title": "Run command", "kind": "execute"}));
        assert_eq!(command(&t, 1), None);
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "b",
            "rawInput": {"cmd": ["bash", "-lc", "cargo test -p ide-agent"]}}));
        assert_eq!(command(&t, 1).as_deref(), Some("cargo test -p ide-agent"));
        // One shell line, unwrapped as the permission card does.
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "c", "kind": "execute",
            "rawInput": {"command": "/bin/zsh -lc 'node hello.js'"}}));
        assert_eq!(command(&t, 2).as_deref(), Some("node hello.js"));
        // A later update without one keeps it; tasks saved before the field load without it.
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "c", "status": "completed"}));
        assert_eq!(command(&t, 2).as_deref(), Some("node hello.js"));
        let mut old = serde_json::to_value(&t.entries[2]).unwrap();
        old.as_object_mut().unwrap().remove("command");
        assert!(matches!(serde_json::from_value(old).unwrap(), AgentEntry::Tool { command: None, .. }));
    }

    #[test]
    fn tool_images_survive_updates_text_truncation_and_serialization() {
        use base64::Engine;
        let mut t = Timeline::default();
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "preview", "title": "Render", "kind": "execute"}));
        let mut old = serde_json::to_value(&t.entries[0]).unwrap();
        old.as_object_mut().unwrap().remove("images");
        let legacy: AgentEntry = serde_json::from_value(old).unwrap();
        assert!(matches!(legacy, AgentEntry::Tool { images, .. } if images.is_empty()));
        let data = base64::engine::general_purpose::STANDARD.encode(vec![0; MAX_OUTPUT]);
        let update = json!({"sessionUpdate": "tool_call_update", "toolCallId": "preview", "content": [
            {"type": "content", "content": {"type": "text", "text": "x".repeat(MAX_OUTPUT + 100)}},
            {"type": "content", "content": {"type": "image", "mimeType": "image/png", "data": data}}
        ]});
        t.apply(&update);
        t.apply(&update);
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "preview", "status": "completed"}));
        let AgentEntry::Tool { images, output, status, .. } = &t.entries[0] else { panic!() };
        assert_eq!(
            images,
            &vec![AgentImage { mime_type: "image/png".into(), data, name: None, uri: None, inline_number: None }]
        );
        assert!(output.as_ref().unwrap().len() < MAX_OUTPUT + 100);
        assert_eq!(*status, AgentToolStatus::Completed);
        let saved = serde_json::to_string(&t.entries[0]).unwrap();
        assert_eq!(serde_json::from_str::<AgentEntry>(&saved).unwrap(), t.entries[0]);
    }

    #[test]
    fn tool_images_come_from_linked_files_and_resource_blobs() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("out.png");
        std::fs::write(&png, b"\x89PNG\r\n").unwrap();
        let mut t = Timeline::default();
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "r", "title": "Read", "kind": "read"}));
        t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "r", "content": [
            {"type": "content", "content": {"type": "text", "text": "Read the image"}},
            {"type": "content", "content": {"type": "resource_link", "uri": crate::file_uri(&png), "name": "out.png"}},
            {"type": "content", "content": {"type": "resource", "resource": {"uri": "mem:1", "mimeType": "image/gif", "blob": "R0lG"}}}
        ]}));
        let AgentEntry::Tool { images, output, .. } = &t.entries[0] else { panic!() };
        let types: Vec<&str> = images.iter().map(|i| i.mime_type.as_str()).collect();
        assert_eq!(types, ["image/png", "image/gif"]);
        assert_eq!(output.as_deref(), Some("Read the image"));
    }

    #[test]
    fn a_completed_read_shows_the_image_file_it_names() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("icon.png");
        std::fs::write(&png, b"\x89PNG\r\n").unwrap();
        let text = dir.path().join("a.rs");
        std::fs::write(&text, b"fn main() {}").unwrap();
        let mut t = Timeline::default();
        for (id, path) in [("img", &png), ("src", &text)] {
            t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": "Read", "kind": "read",
                "locations": [{"path": path}]}));
        }
        let images = |t: &Timeline, i: usize| match &t.entries[i] {
            AgentEntry::Tool { images, .. } => images.len(),
            _ => panic!(),
        };
        assert_eq!(images(&t, 0), 0, "not before the read completes");
        for id in ["img", "src"] {
            t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed"}));
        }
        assert_eq!((images(&t, 0), images(&t, 1)), (1, 0));
    }

    #[test]
    fn chunks_merge_into_one_message_until_another_entry_comes() {
        let mut t = Timeline::default();
        let chunk = |s: &str| json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": s}});
        assert_eq!(t.apply(&chunk("Hel")).changed, vec![0]);
        assert_eq!(t.apply(&chunk("lo")).changed, vec![0]);
        t.apply(&json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "hmm"}}));
        t.apply(&chunk("again"));
        // The thought's start is the clock's: it is there, and the rest compares exactly.
        let AgentEntry::Thought { started_ms, .. } = &mut t.entries[1] else { panic!("{:?}", t.entries) };
        assert!(started_ms.take().is_some());
        assert_eq!(
            t.entries,
            vec![
                AgentEntry::Agent { text: "Hello".into() },
                AgentEntry::Thought { text: "hmm".into(), started_ms: None },
                AgentEntry::Agent { text: "again".into() },
            ]
        );
    }

    #[test]
    fn tool_calls_update_in_place() {
        let mut t = Timeline::default();
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "Edit a.rs", "kind": "edit",
            "status": "pending", "locations": [{"path": "/p/a.rs", "line": 3}]}));
        let applied = t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed",
        "content": [
            {"type": "diff", "path": "/p/a.rs", "oldText": "a\nb\n", "newText": "a\nB\nc\n"},
            {"type": "content", "content": {"type": "text", "text": "done"}}
        ]}));
        assert_eq!(applied.changed, vec![0]);
        let AgentEntry::Tool { status, diffs, output, locations, .. } = &t.entries[0] else { panic!() };
        assert_eq!(*status, AgentToolStatus::Completed);
        assert_eq!(diffs, &vec![AgentToolDiff { path: IpcPath("/p/a.rs".into()), added: 2, removed: 1 }]);
        assert_eq!(output.as_deref(), Some("done"));
        assert_eq!(locations, &vec![IpcPath("/p/a.rs".into())]);
        // Unknown calls are ignored.
        assert!(t.apply(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "zz"})).changed.is_empty());
    }

    #[test]
    fn plan_is_one_entry_and_end_turn_settles_open_items() {
        let mut t = Timeline::default();
        let plan =
            |s: &str| json!({"sessionUpdate": "plan", "entries": [{"content": "x", "priority": "high", "status": s}]});
        t.apply(&plan("pending"));
        t.push(AgentEntry::Agent { text: "between".into() });
        assert_eq!(t.apply(&plan("completed")).changed, vec![0]);
        t.apply(&json!({"sessionUpdate": "tool_call", "toolCallId": "c", "title": "Run", "status": "in_progress"}));
        t.push(AgentEntry::Permission {
            id: 1,
            title: "Run?".into(),
            command: None,
            options: vec![],
            questions: vec![],
            form: None,
            chosen: None,
        });
        assert_eq!(t.end_turn(None), vec![2, 3]);
        let again = Timeline::from_entries(t.entries.clone());
        assert_eq!(again.plan, Some(0));
        assert_eq!(again.tools.get("c"), Some(&2));
    }

    #[test]
    fn end_turn_records_when_the_last_message_was_answered() {
        let user = |sent: f64| AgentEntry::User {
            text: "q".into(),
            attachments: vec![],
            images: vec![],
            sent_ms: Some(sent),
            done_ms: None,
            steered: false,
            recovery: None,
            retry_attempt: None,
        };
        let mut t = Timeline::default();
        t.push(user(1.0));
        t.push(AgentEntry::Agent { text: "a".into() });
        t.push(user(2.0));
        assert_eq!(t.end_turn(Some(5.0)), vec![2]);
        assert!(matches!(t.entries[0], AgentEntry::User { done_ms: None, .. }));
        assert!(matches!(t.entries[2], AgentEntry::User { done_ms: Some(5.0), .. }));
        // Settled once: a later end (a restart) doesn't move it.
        assert_eq!(t.end_turn(Some(9.0)), Vec::<usize>::new());
    }

    #[test]
    fn end_turn_records_on_the_message_that_started_the_turn() {
        let user = |sent: f64, steered: bool| AgentEntry::User {
            text: "q".into(),
            attachments: vec![],
            images: vec![],
            sent_ms: Some(sent),
            done_ms: None,
            steered,
            recovery: None,
            retry_attempt: None,
        };
        let mut t = Timeline::default();
        t.push(user(1.0, false));
        t.push(AgentEntry::Agent { text: "a".into() });
        t.push(user(2.0, true));
        // The steered message rides along in the turn: the reply's time belongs to the
        // message that started it.
        assert_eq!(t.end_turn(Some(5.0)), vec![0]);
        assert!(matches!(t.entries[0], AgentEntry::User { done_ms: Some(5.0), .. }));
        assert!(matches!(t.entries[2], AgentEntry::User { done_ms: None, .. }));
    }

    #[test]
    fn a_hermes_terminal_call_keeps_its_command_and_times() {
        let text = |t: &str| serde_json::json!([{"type": "content", "content": {"type": "text", "text": t}}]);
        let mut t = Timeline::default();
        t.apply(&serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "tc-0b98b5e30a28",
            "kind": "execute", "title": "terminal: echo ok + 2 commands", "locations": [],
            "content": text("$ echo ok >> notes.txt && wc -l notes.txt")}));
        let AgentEntry::Tool { started_ms, ended_ms, .. } = &t.entries[0] else { panic!() };
        assert!(started_ms.is_some() && ended_ms.is_none());
        t.apply(&serde_json::json!({"sessionUpdate": "tool_call_update", "toolCallId": "tc-0b98b5e30a28",
            "kind": "execute", "status": "completed",
            "content": text("terminal result\n- **output:** 3 notes.txt\n- **exit_code:** 0")}));
        let AgentEntry::Tool { output, status, ended_ms, .. } = &t.entries[0] else { panic!() };
        assert_eq!(*status, AgentToolStatus::Completed);
        assert!(ended_ms.is_some());
        let expected = "$ echo ok >> notes.txt && wc -l notes.txt\nterminal result\n- **output:** 3 notes.txt\n";
        assert_eq!(output.as_deref(), Some(format!("{expected}- **exit_code:** 0").as_str()));
    }

    #[test]
    fn long_output_keeps_its_tail() {
        let s = tail("é".repeat(MAX_OUTPUT));
        assert!(s.starts_with('…') && s.len() <= MAX_OUTPUT + 3);
    }

    #[test]
    fn antigravity_update_step_meta_tool_name_and_input_populate_plan() {
        let mut t = Timeline::default();
        t.apply(&serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tc-step-1",
            "title": "更新步骤",
            "_meta": { "toolName": "update_step" },
            "input": {
                "steps": [
                    { "title": "排查问题", "status": "done" },
                    { "title": "修复跳转", "status": "in_progress" }
                ]
            }
        }));
        let plan = t.entries.iter().find_map(|e| match e {
            AgentEntry::Plan { items } => Some(items),
            _ => None,
        });
        let items = plan.expect("update_step via _meta.toolName should populate Plan");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].content, "排查问题");
        assert_eq!(items[0].status, "completed");
        assert_eq!(items[1].content, "修复跳转");
        assert_eq!(items[1].status, "in_progress");
    }

    #[test]
    fn mcp_tool_extracts_server_clean_title_and_arguments() {
        let mut t = Timeline::default();
        // 1. Antigravity call_mcp_tool 风格
        t.apply(&serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "mcp-1",
            "title": "MCP Tool get_artboard_spec",
            "kind": "execute",
            "rawInput": {
                "ServerName": "codesign-mcp",
                "ToolName": "get_artboard_spec",
                "Arguments": { "artboardId": "art-42" }
            }
        }));
        let AgentEntry::Tool { title, kind, mcp_server, input, .. } = &t.entries[0] else { panic!() };
        assert_eq!(kind, "mcp");
        assert_eq!(mcp_server.as_deref(), Some("codesign-mcp"));
        assert_eq!(title, "get_artboard_spec");
        assert!(input.as_deref().unwrap_or("").contains("\"artboardId\": \"art-42\""));

        // 2. Claude / Codex 标准 mcp__<server>__<tool> 风格
        t.apply(&serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "mcp-2",
            "title": "mcp__dbx__dbx_execute_query",
            "kind": "other",
            "rawInput": { "sql": "SELECT 1" }
        }));
        let AgentEntry::Tool { title, kind, mcp_server, input, .. } = &t.entries[1] else { panic!() };
        assert_eq!(kind, "mcp");
        assert_eq!(mcp_server.as_deref(), Some("dbx"));
        assert_eq!(title, "dbx_execute_query");
        assert!(input.as_deref().unwrap_or("").contains("\"sql\": \"SELECT 1\""));

        // 3. Antigravity eager mcp_<server>_<tool> 风格
        t.apply(&serde_json::json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "mcp-3",
            "title": "mcp_OpenIDEA_get_workspace_roots",
            "kind": "execute"
        }));
        let AgentEntry::Tool { title, kind, mcp_server, .. } = &t.entries[2] else { panic!() };
        assert_eq!(kind, "mcp");
        assert_eq!(mcp_server.as_deref(), Some("OpenIDEA"));
        assert_eq!(title, "get_workspace_roots");
    }
}
