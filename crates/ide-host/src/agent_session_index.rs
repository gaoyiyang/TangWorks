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
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

const DEBOUNCE: Duration = Duration::from_millis(1200);
const SUMMARY_LIMIT: usize = 256 * 1024;

enum IndexJob {
    Rebuild { id: String, generation: u64 },
    Remove { id: String },
}

struct LiveSessionIndexer {
    config_dir: PathBuf,
    root: PathBuf,
    manager: Weak<AgentManager>,
    runtime: tokio::runtime::Handle,
    /// Task id -> latest generation and its debounce timer. One lock keeps scheduling,
    /// cancellation and the generation check atomic, so an older event can never abort a
    /// newer timer.
    states: Mutex<HashMap<String, (u64, Option<JoinHandle<()>>)>>,
    /// Serializes writes so a removal can never lose a race with an in-flight rebuild.
    jobs: mpsc::UnboundedSender<IndexJob>,
}

/// Subscribes `agents` to the live index. `__`-prefixed, so closing the UI does
/// not detach it while the project stays alive (automations continue running).
pub(crate) fn attach(agents: &Arc<AgentManager>, config_dir: PathBuf, root: PathBuf, runtime: tokio::runtime::Handle) {
    let (jobs, mut received) = mpsc::unbounded_channel();
    let indexer = Arc::new(LiveSessionIndexer {
        config_dir,
        root,
        manager: Arc::downgrade(agents),
        runtime: runtime.clone(),
        states: Mutex::new(HashMap::new()),
        jobs,
    });
    let worker = Arc::downgrade(&indexer);
    runtime.spawn(async move {
        while let Some(job) = received.recv().await {
            let Some(indexer) = worker.upgrade() else { break };
            match job {
                IndexJob::Rebuild { id, generation } => indexer.rebuild(&id, generation).await,
                IndexJob::Remove { id } => indexer.remove_now(&id).await,
            }
        }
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
        let mut states = self.states.lock();
        let entry = states.entry(id.to_owned()).or_insert((0, None));
        entry.0 += 1;
        let generation = entry.0;
        if let Some(previous) = entry.1.take() {
            previous.abort();
        }
        let this = self.clone();
        let task_id = id.to_owned();
        let timer_id = task_id.clone();
        let handle = self.runtime.spawn(async move {
            tokio::time::sleep(DEBOUNCE).await;
            let still_latest = {
                let mut states = this.states.lock();
                match states.get_mut(&timer_id) {
                    Some((current, handle)) if *current == generation => {
                        // Keep the generation until the rebuild finishes; only the timer is done.
                        *handle = None;
                        true
                    }
                    _ => false,
                }
            };
            if still_latest {
                let _ = this.jobs.send(IndexJob::Rebuild { id: task_id, generation });
            }
        });
        entry.1 = Some(handle);
    }

    fn remove(self: &Arc<Self>, id: &str) {
        if let Some((_, timer)) = self.states.lock().remove(id)
            && let Some(timer) = timer
        {
            timer.abort();
        }
        let _ = self.jobs.send(IndexJob::Remove { id: id.to_owned() });
    }

    async fn rebuild(&self, id: &str, generation: u64) {
        if self.states.lock().get(id).map(|(current, _)| *current) != Some(generation) {
            return;
        }
        let Some(manager) = self.manager.upgrade() else {
            self.clear_pending(id, generation);
            return;
        };
        let Some(task) = manager.task_snapshot(id) else {
            self.clear_pending(id, generation);
            return;
        };
        if task.deleted_ms.is_some() {
            if let Err(error) = ide_agent::workbench_db::remove_session_summary(&self.config_dir, id).await {
                tracing::warn!("live index: cannot remove deleted session {id}: {error}");
            }
            self.clear_pending(id, generation);
            return;
        }
        let Ok(entries) = manager.entries(id, None) else {
            self.clear_pending(id, generation);
            return;
        };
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
        self.clear_pending(id, generation);
    }

    async fn remove_now(&self, id: &str) {
        if let Err(error) = ide_agent::workbench_db::remove_session_summary(&self.config_dir, id).await {
            tracing::warn!("live index: cannot remove session {id}: {error}");
        }
    }

    fn clear_pending(&self, id: &str, generation: u64) {
        let mut states = self.states.lock();
        if states.get(id).map(|(current, _)| *current) == Some(generation) {
            states.remove(id);
        }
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
        // `String::truncate` panics when the index is inside a multi-byte character.
        let mut end = SUMMARY_LIMIT;
        while end > 0 && !out.is_char_boundary(end) {
            end -= 1;
        }
        out.truncate(end);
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
                input: None,
                mcp_server: None,
            },
            AgentEntry::Plan { items: vec![AgentPlanItem { content: "verify".into(), status: "completed".into() }] },
        ]);
        for text in ["fix PKCE", "a.ts", "done", "run tests", "pnpm test", "verify"] {
            assert!(summary.contains(text), "{text} missing from {summary:?}");
        }
    }

    #[test]
    fn digest_truncates_a_large_multibyte_body_on_a_char_boundary() {
        let summary = summary_text(&[AgentEntry::Agent { text: "中".repeat(SUMMARY_LIMIT) }]);
        assert!(summary.len() <= SUMMARY_LIMIT);
        assert!(summary.is_char_boundary(summary.len()));
        assert!(summary.ends_with('中'));
    }
}
