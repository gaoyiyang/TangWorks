//! Live session bodies in the global `⌘K` index.
//!
//! External CLI history is indexed when the import scanner sees it. A session
//! created or continued in TangWorks only lives in memory until its next save,
//! so this watcher debounces the agent's task/entry events and writes a compact
//! text digest into the same SQLite FTS table.

use ide_agent::{AgentEntry, AgentEvent, AgentManager};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::Duration;

const DEBOUNCE: Duration = Duration::from_millis(1200);
const SUMMARY_LIMIT: usize = 256 * 1024;

struct LiveSessionIndexer {
    config_dir: PathBuf,
    root: PathBuf,
    manager: Weak<AgentManager>,
    runtime: tokio::runtime::Handle,
    /// Task id -> generation of the latest scheduled rebuild.
    pending: Mutex<HashMap<String, u64>>,
}

/// Subscribes `agents` to the live index. `__`-prefixed, so closing the UI does
/// not detach it while the project stays alive (automations continue running).
pub(crate) fn attach(agents: &Arc<AgentManager>, config_dir: PathBuf, root: PathBuf, runtime: tokio::runtime::Handle) {
    let indexer = Arc::new(LiveSessionIndexer {
        config_dir,
        root,
        manager: Arc::downgrade(agents),
        runtime,
        pending: Mutex::new(HashMap::new()),
    });
    let sink = indexer.clone();
    let tasks = agents.subscribe_as("__workbench-live-index", Arc::new(move |event| sink.on_event(event)));
    for task in tasks {
        indexer.schedule(&task.id);
    }
}

impl LiveSessionIndexer {
    fn on_event(self: &Arc<Self>, event: AgentEvent) {
        match event {
            AgentEvent::Task { task } => self.schedule(&task.id),
            AgentEvent::Entry { task, .. } => self.schedule(&task),
            AgentEvent::Removed { id } => self.remove(&id),
            _ => {}
        }
    }

    fn schedule(self: &Arc<Self>, id: &str) {
        let generation = {
            let mut pending = self.pending.lock();
            let generation = pending.entry(id.to_owned()).or_insert(0);
            *generation += 1;
            *generation
        };
        let this = self.clone();
        let id = id.to_owned();
        self.runtime.spawn(async move {
            tokio::time::sleep(DEBOUNCE).await;
            if this.pending.lock().get(&id).copied() != Some(generation) {
                return;
            }
            this.index(&id).await;
        });
    }

    fn remove(self: &Arc<Self>, id: &str) {
        self.pending.lock().remove(id);
        let config_dir = self.config_dir.clone();
        let id = id.to_owned();
        self.runtime.spawn(async move {
            let _ = ide_agent::workbench_db::remove_session_summary(&config_dir, &id).await;
        });
    }

    async fn index(&self, id: &str) {
        let Some(manager) = self.manager.upgrade() else { return };
        let Some(task) = manager.task_snapshot(id) else { return };
        if task.deleted_ms.is_some() {
            let _ = ide_agent::workbench_db::remove_session_summary(&self.config_dir, id).await;
            return;
        }
        let Ok(entries) = manager.entries(id, None) else { return };
        let summary = summary_text(&entries);
        let cwd = task.cwd.0.to_string_lossy().into_owned();
        let _ = ide_agent::workbench_db::index_session_summary(
            &self.config_dir,
            &self.root,
            &task.provider,
            &task.id,
            &task.title,
            Some(&cwd),
            task.updated_ms,
            &summary,
        )
        .await;
    }
}

fn push(out: &mut String, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    out.push_str(text);
    out.push('\n');
}

fn summary_text(entries: &[AgentEntry]) -> String {
    let mut out = String::new();
    for entry in entries {
        match entry {
            AgentEntry::User { text, attachments, .. } => {
                push(&mut out, text);
                for attachment in attachments {
                    push(&mut out, attachment);
                }
            }
            AgentEntry::Agent { text } | AgentEntry::Thought { text, .. } | AgentEntry::Message { text, .. } => {
                push(&mut out, text)
            }
            AgentEntry::Tool { title, output, command, locations, .. } => {
                push(&mut out, title);
                if let Some(command) = command {
                    push(&mut out, command);
                }
                if let Some(output) = output {
                    push(&mut out, output);
                }
                for location in locations {
                    push(&mut out, &location.0.to_string_lossy());
                }
            }
            AgentEntry::Question { title, questions, .. } => {
                push(&mut out, title);
                for question in questions {
                    push(&mut out, &question.header);
                    push(&mut out, &question.question);
                }
            }
            AgentEntry::Plan { items } => {
                for item in items {
                    push(&mut out, &item.content);
                }
            }
            AgentEntry::Subagent { title, description, prompt, reply, activity, .. } => {
                for text in
                    [title.as_deref(), description.as_deref(), prompt.as_deref(), reply.as_deref(), activity.as_deref()]
                        .into_iter()
                        .flatten()
                {
                    push(&mut out, text);
                }
            }
            AgentEntry::Permission { title, command, .. } => {
                push(&mut out, title);
                if let Some(command) = command {
                    push(&mut out, command);
                }
            }
            AgentEntry::Compaction { summary, error, .. } => {
                if let Some(summary) = summary {
                    push(&mut out, summary);
                }
                if let Some(error) = error {
                    push(&mut out, error);
                }
            }
            AgentEntry::Error { message } => push(&mut out, message),
        }
        if out.len() >= SUMMARY_LIMIT {
            break;
        }
    }
    if out.len() > SUMMARY_LIMIT {
        out.truncate(SUMMARY_LIMIT);
        while !out.is_char_boundary(out.len()) {
            out.pop();
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_agent::AgentPlanItem;

    #[test]
    fn digest_keeps_user_agent_and_tool_text() {
        let summary = summary_text(&[
            AgentEntry::User {
                text: "fix PKCE".into(),
                attachments: vec!["a.ts".into()],
                images: vec![],
                sent_ms: None,
                done_ms: None,
                steered: false,
                recovery: None,
                retry_attempt: None,
            },
            AgentEntry::Agent { text: "done".into() },
            AgentEntry::Tool {
                id: "t".into(),
                title: "run tests".into(),
                kind: "execute".into(),
                status: ide_agent::AgentToolStatus::Completed,
                locations: vec![],
                images: vec![],
                output: Some("ok".into()),
                diffs: vec![],
                started_ms: None,
                ended_ms: None,
                command: Some("pnpm test".into()),
            },
            AgentEntry::Plan { items: vec![AgentPlanItem { content: "verify".into(), status: "completed".into() }] },
        ]);
        for text in ["fix PKCE", "a.ts", "done", "run tests", "pnpm test", "verify"] {
            assert!(summary.contains(text), "{text} missing from {summary:?}");
        }
    }
}
