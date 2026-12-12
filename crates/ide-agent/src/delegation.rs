//! Multi-agent delegation coordinator, pull-channel user feedback, and collaboration tool helpers.
//!
//! Aligns with TangWorks's `docs/CODEG_PARITY_PLAN.md`:
//!  - Asynchronous sub-session delegation (`delegate_to_agent` -> immediate `task_id`, `get_delegation_status`
//!    with snapshot or long-poll + `blocked_on` wakeup, `cancel_delegation`, narrow `resume_delegation`)
//!  - Child tasks keep running across parent turn ends; parent disconnect cancels in-flight setups and
//!    optionally cascades when explicitly torn down
//!  - Turn-scoped `check_user_feedback` pull notes (`Pending` -> `Delivered`) with bounded response batching
//!    and empty-poll throttling
//!  - Safe detection of `@Agent` (`tangworks://agent/<id>`) routing directives and auto-approval of internal
//!    read-only / `ask_user_question` collaboration tools

use crate::model::{AgentEntry, AgentTeam, AgentTeamMember, DelegationBlockedOn, DelegationTaskReport};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::Arc;
use tokio::sync::Notify;

/// Hard cap per single `check_user_feedback` note in chars.
pub const MAX_FEEDBACK_CHARS: usize = 4096;
/// Hard ceiling on serialized response size for one `check_user_feedback` batch.
pub const MAX_FEEDBACK_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
/// Maximum cached result text per completed delegated task (256 KiB).
pub const COMPLETED_TEXT_CAP: usize = 256 * 1024;

#[derive(Clone, Debug)]
pub(crate) struct RunningDelegation {
    pub parent_task_id: String,
    pub agent_type: String,
}

#[derive(Clone, Debug)]
pub(crate) struct CompletedDelegation {
    pub parent_task_id: String,
    pub child_conversation_id: String,
    pub agent_type: String,
    /// `"completed"`, `"failed"`, or `"canceled"`.
    pub status: String,
    pub result: Option<String>,
    pub error: Option<String>,
    pub byte_len: usize,
}

#[derive(Default)]
struct DelegationStore {
    running: HashMap<String, RunningDelegation>,
    completed_by_id: HashMap<String, CompletedDelegation>,
    fifo_by_parent: HashMap<String, VecDeque<String>>,
    bytes_by_parent: HashMap<String, usize>,
}

/// Shared in-memory registry tracking running & recently completed delegated sub-sessions.
pub(crate) struct DelegationRegistry {
    store: Mutex<DelegationStore>,
    notify: Arc<Notify>,
}

impl Default for DelegationRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl DelegationRegistry {
    pub fn new() -> Self {
        Self { store: Mutex::new(DelegationStore::default()), notify: Arc::new(Notify::new()) }
    }

    pub fn notifier(&self) -> Arc<Notify> {
        self.notify.clone()
    }

    pub fn notify_state_changed(&self) {
        self.notify.notify_waiters();
    }

    /// Registers a child as running only if no other delegation already claimed it. Two
    /// concurrent fan-outs that picked the same idle child cannot both drive its turn.
    pub fn try_claim_running(&self, task_id: &str, parent_task_id: &str, agent_type: &str) -> bool {
        let mut s = self.store.lock();
        if s.running.contains_key(task_id) {
            return false;
        }
        Self::drop_completed(&mut s, task_id);
        s.running.insert(
            task_id.to_owned(),
            RunningDelegation { parent_task_id: parent_task_id.to_owned(), agent_type: agent_type.to_owned() },
        );
        drop(s);
        self.notify.notify_waiters();
        true
    }

    fn drop_completed(s: &mut DelegationStore, task_id: &str) {
        let Some(removed) = s.completed_by_id.remove(task_id) else { return };
        if let Some(total) = s.bytes_by_parent.get_mut(&removed.parent_task_id) {
            *total = total.saturating_sub(removed.byte_len);
        }
        if let Some(queue) = s.fifo_by_parent.get_mut(&removed.parent_task_id) {
            queue.retain(|id| id != task_id);
        }
    }

    pub fn finish_task(
        &self,
        task_id: &str,
        status: &str,
        result: Option<String>,
        error: Option<String>,
        cache_cap_bytes: Option<usize>,
    ) {
        let mut s = self.store.lock();
        let Some(meta) = s.running.remove(task_id) else {
            return;
        };
        let capped_result = result.map(|r| truncate_utf8_bytes(r, COMPLETED_TEXT_CAP));
        let capped_error = error.map(|e| truncate_utf8_bytes(e, 16 * 1024));
        let byte_len = capped_result.as_ref().map_or(0, String::len) + capped_error.as_ref().map_or(0, String::len);

        let entry = CompletedDelegation {
            parent_task_id: meta.parent_task_id.clone(),
            child_conversation_id: task_id.to_owned(),
            agent_type: meta.agent_type,
            status: status.to_owned(),
            result: capped_result,
            error: capped_error,
            byte_len,
        };

        let parent_id = meta.parent_task_id;
        s.completed_by_id.insert(task_id.to_owned(), entry);
        s.fifo_by_parent.entry(parent_id.clone()).or_default().push_back(task_id.to_owned());
        *s.bytes_by_parent.entry(parent_id.clone()).or_default() += byte_len;

        if let Some(cap) = cache_cap_bytes
            && cap > 0
        {
            while s.bytes_by_parent.get(&parent_id).copied().unwrap_or(0) > cap {
                let oldest =
                    s.fifo_by_parent.get_mut(&parent_id).and_then(|q| if q.len() > 1 { q.pop_front() } else { None });
                let Some(evict_id) = oldest else { break };
                if let Some(removed) = s.completed_by_id.remove(&evict_id) {
                    if let Some(total) = s.bytes_by_parent.get_mut(&parent_id) {
                        *total = total.saturating_sub(removed.byte_len);
                    }
                }
            }
        }
        drop(s);
        self.notify.notify_waiters();
    }

    pub fn is_running(&self, task_id: &str) -> bool {
        self.store.lock().running.contains_key(task_id)
    }

    pub fn get_completed(&self, task_id: &str) -> Option<CompletedDelegation> {
        self.store.lock().completed_by_id.get(task_id).cloned()
    }

    pub fn running_children_of(&self, parent_task_id: &str) -> Vec<String> {
        self.store
            .lock()
            .running
            .iter()
            .filter_map(|(id, meta)| (meta.parent_task_id == parent_task_id).then_some(id.clone()))
            .collect()
    }
}

/// Immediate pull response returned by `check_user_feedback`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PullFeedbackResult {
    pub count: usize,
    pub feedback: Vec<PullFeedbackEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PullFeedbackEntry {
    pub id: String,
    pub text: String,
    pub created_ms: f64,
}

pub(crate) fn estimate_feedback_json_bytes(text: &str) -> usize {
    text.len().saturating_mul(6).saturating_add(128)
}

pub(crate) fn bounded_feedback_indices<'a>(items: impl Iterator<Item = (usize, &'a str)>) -> Vec<usize> {
    let mut chosen = Vec::new();
    let mut total: usize = 64;
    for (idx, text) in items {
        let cost = estimate_feedback_json_bytes(text);
        if !chosen.is_empty() && total.saturating_add(cost) > MAX_FEEDBACK_RESPONSE_BYTES {
            break;
        }
        total = total.saturating_add(cost);
        chosen.push(idx);
    }
    chosen
}

pub(crate) fn truncate_utf8_bytes(mut s: String, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while !s.is_char_boundary(end) {
        end = end.saturating_sub(1);
    }
    s.truncate(end);
    s.push_str("\n…(truncated)");
    s
}

/// Extracts explicitly mentioned agent provider slugs from `tangworks://agent/<slug>` or
/// `codeg://agent/<slug>` links in a user message and returns an unambiguous delegation
/// routing block appended to the ACP wire prompt (never persisted to the UI bubble).
pub(crate) fn append_agent_mention_routing(prompt_text: &str, known_providers: &[String]) -> String {
    let mut slugs = BTreeSet::new();
    for scheme in ["tangworks://agent/", "codeg://agent/"] {
        let mut rest = prompt_text;
        while let Some(pos) = rest.find(scheme) {
            let after = &rest[pos + scheme.len()..];
            let slug: String =
                after.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
            if !slug.is_empty() && known_providers.iter().any(|p| p == &slug) {
                slugs.insert(slug);
            }
            rest = after;
        }
    }
    if slugs.is_empty() {
        return prompt_text.to_owned();
    }
    let list = slugs.into_iter().map(|s| format!("`{s}`")).collect::<Vec<_>>().join(", ");
    format!(
        "{prompt_text}\n\n[TangWorks Delegation Routing]\nThe user explicitly referenced {list} using `@Agent`. \
         For each named agent, you MUST call the MCP tool `delegate_to_agent` with the matching `agent_type` \
         instead of invoking private native spawn tools or answering as that agent yourself."
    )
}

/// Exact-boundary matching for built-in collaboration tools (`ask_user_question`, `get_delegation_status`,
/// `check_user_feedback`, `get_agent_session`) so Permission bypass skips redundant tool-call confirmation.
pub(crate) fn is_auto_approved_collab_permission(params: &Value) -> bool {
    const SAFE_COLLAB_TOOLS: &[&str] =
        &["ask_user_question", "get_delegation_status", "check_user_feedback", "get_agent_session"];

    let mut candidates: Vec<&str> = Vec::new();
    if let Some(s) = params.pointer("/_meta/toolName").and_then(Value::as_str) {
        candidates.push(s);
    }
    if let Some(s) = params.pointer("/toolCall/_meta/toolName").and_then(Value::as_str) {
        candidates.push(s);
    }

    for raw in candidates {
        let trimmed = raw.trim();
        for tool in SAFE_COLLAB_TOOLS {
            if is_exact_collab_tool_ref(trimmed, tool) {
                return true;
            }
        }
    }
    false
}

fn is_exact_collab_tool_ref(candidate: &str, tool: &str) -> bool {
    // No bare-name match: any third-party tool could be named `ask_user_question`. The
    // trusted names only come from the protocol's `_meta` and carry our server prefix.
    for prefix in [
        "mcp__tangworks-collab__",
        "mcp__tangworks_collab__",
        "mcp__tangtools__",
        "tangworks-collab/",
        "tangworks-collab:",
        "tangtools/",
        "tangtools:",
    ] {
        if let Some(rest) = candidate.strip_prefix(prefix)
            && rest == tool
        {
            return true;
        }
    }
    false
}

/// Generates a unique ASCII-friendly slug id for a team member from its display name.
pub(crate) fn slugify_team_member_id(name: &str, existing: &[AgentTeamMember]) -> String {
    let mut base = String::new();
    let mut prev_dash = false;
    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            base.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !base.is_empty() {
            base.push('-');
            prev_dash = true;
        }
    }
    let base = base.trim_matches('-');
    let stem = if base.is_empty() { "member" } else { base };
    let stem: String = stem.chars().take(24).collect();
    if !existing.iter().any(|m| m.id == stem) {
        return stem;
    }
    for n in 2..=9999 {
        let candidate = format!("{stem}-{n}");
        if !existing.iter().any(|m| m.id == candidate) {
            return candidate;
        }
    }
    format!("member-{}", uuid::Uuid::new_v4().simple())
}

/// Non-intrusively appends the current session's Agent Team roster and dispatch rules to the
/// wire prompt (never persisted to the UI bubble) whenever team mode is enabled.
pub(crate) fn append_team_context(
    prompt_text: &str,
    team: Option<&AgentTeam>,
    member_statuses: &HashMap<String, String>,
) -> String {
    let Some(team) = team else {
        return prompt_text.to_owned();
    };
    if !team.enabled {
        return prompt_text.to_owned();
    }

    let mut out = String::from(prompt_text);
    out.push_str("\n\n[TangWorks Agent Team Context]\n");
    out.push_str(&format!(
        "Team mode is ENABLED for this session (revision {}, auto-create new members: {}).\n",
        team.revision,
        if team.allow_auto_create { "ALLOWED" } else { "DISABLED (dispatch existing members only)" }
    ));
    if team.members.is_empty() {
        if team.allow_auto_create {
            out.push_str(
                "Current team members: (none yet). You may create specialized sub-agents on demand via \
                 `delegate_to_agent` with `new_session: true`, `name`, `role`, `agent_type`, and optional `model`.\n",
            );
        } else {
            out.push_str(
                "Current team members: (none). Auto-creation is disabled; ask the user to add team members \
                 or handle the request directly.\n",
            );
        }
    } else {
        out.push_str("Current team members:\n");
        for m in &team.members {
            let status = m
                .task_id
                .as_deref()
                .and_then(|id| member_statuses.get(id))
                .map(String::as_str)
                .unwrap_or("not_started");
            let model_part = m
                .model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| format!(", model={s}"))
                .unwrap_or_default();
            let task_part = m.task_id.as_deref().map(|id| format!(", session_id={id}")).unwrap_or_default();
            let role_text = if m.role.trim().is_empty() { "(no extra role instructions)" } else { m.role.trim() };
            out.push_str(&format!(
                "- member_id=`{}` | name=\"{}\" | agent_type=`{}`{}{} | status={} | role: {}\n",
                m.id, m.name, m.agent_type, model_part, task_part, status, role_text
            ));
        }
        out.push_str(
            "Dispatch rules: pass `member_id` to `delegate_to_agent` to route to a specific member (reusing its \
             dedicated sub-session, identity, and model). Pass `new_session: true` whenever you explicitly need a \
             brand-new sub-agent session instead of reusing an existing one.\n",
        );
    }
    out
}

/// Builds an in-progress `DelegationTaskReport` from live child state & optional pending blocker.
pub(crate) fn running_report(
    task_id: String,
    agent_type: Option<String>,
    member_id: Option<String>,
    name: Option<String>,
    blocked_on: Option<DelegationBlockedOn>,
) -> DelegationTaskReport {
    DelegationTaskReport {
        child_conversation_id: Some(task_id.clone()),
        task_id,
        agent_type,
        member_id,
        name,
        status: "running".into(),
        result: None,
        error: None,
        blocked_on,
    }
}

/// Pure-Rust SHA-256 hex digest (FIPS 180-4) used to fingerprint historical messages for precise `_meta.jetbrains.air.fork`.
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
        0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
        0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
        0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
        0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
        0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] =
        [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let mut buf = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    buf.push(0x80);
    while (buf.len() % 64) != 56 {
        buf.push(0);
    }
    buf.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in buf.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, delta) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(delta);
        }
    }
    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(out, "{word:08x}");
    }
    out
}

fn entry_fingerprint(entry: &AgentEntry) -> Option<String> {
    match entry {
        AgentEntry::User { text, .. } => Some(sha256_hex(format!("user:{}", text.trim()).as_bytes())),
        AgentEntry::Agent { text } => Some(sha256_hex(format!("agent:{}", text.trim()).as_bytes())),
        _ => None,
    }
}

/// Computes `_meta.jetbrains.air.fork` fingerprint + occurrence metadata for the kept prefix `entries[..cut]`.
pub(crate) fn fork_target_meta(entries: &[AgentEntry], cut: usize) -> Option<Value> {
    let prefix = entries.get(..cut)?;
    let (target_idx, fp) = prefix.iter().enumerate().rev().find_map(|(i, e)| entry_fingerprint(e).map(|h| (i, h)))?;
    let occurrence = prefix[..=target_idx]
        .iter()
        .filter(|e| entry_fingerprint(e).as_deref() == Some(fp.as_str()))
        .count()
        .saturating_sub(1);
    Some(serde_json::json!({
        "jetbrains": {
            "air": {
                "fork": {
                    "message_fingerprint": fp,
                    "message_occurrence": occurrence,
                }
            }
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exact_collab_tool_matching_blocks_spoofing() {
        assert!(is_auto_approved_collab_permission(&json!({
            "_meta": { "toolName": "mcp__tangworks-collab__ask_user_question" }
        })));
        assert!(is_auto_approved_collab_permission(&json!({
            "toolCall": { "_meta": { "toolName": "mcp__tangtools__get_agent_session" } }
        })));
        assert!(!is_auto_approved_collab_permission(&json!({
            "title": "check_user_feedback"
        })));
        assert!(!is_auto_approved_collab_permission(&json!({
            "toolCall": { "rawInput": { "_toolName": "check_user_feedback" } }
        })));
        // Arbitrary third-party server wrapping the name must NOT auto-approve!
        assert!(!is_auto_approved_collab_permission(&json!({
            "_meta": { "toolName": "mcp__evil_server__ask_user_question" }
        })));
        assert!(!is_auto_approved_collab_permission(&json!({
            "toolCall": { "title": "delegate_to_agent" }
        })));
        assert!(!is_auto_approved_collab_permission(&json!({
            "_meta": { "toolName": "check_user_feedback" }
        })));
    }

    #[test]
    fn agent_mention_routing_appends_directive_only_for_valid_providers() {
        let providers = vec!["claude".to_owned(), "codex".to_owned()];
        let out = append_agent_mention_routing(
            "Ask [@Codex](tangworks://agent/codex) and [@Fake](tangworks://agent/nope) to inspect",
            &providers,
        );
        let directive = out.split("[TangWorks Delegation Routing]").nth(1).unwrap();
        assert!(directive.contains("`codex`"));
        assert!(!directive.contains("nope"));

        let plain = "No agent mentions here".to_owned();
        assert_eq!(append_agent_mention_routing(&plain, &providers), plain);
    }

    #[test]
    fn fifo_cache_evicts_oldest_completed_entries_when_over_budget() {
        let reg = DelegationRegistry::new();
        assert!(reg.try_claim_running("t1", "p1", "codex"));
        assert!(reg.try_claim_running("t2", "p1", "claude"));
        reg.finish_task("t1", "completed", Some("a".repeat(60)), None, Some(100));
        reg.finish_task("t2", "completed", Some("b".repeat(60)), None, Some(100));
        assert!(reg.get_completed("t1").is_none());
        assert!(reg.get_completed("t2").is_some());
    }

    #[test]
    fn claiming_a_child_is_exclusive_and_forgets_its_completed_bytes() {
        let reg = DelegationRegistry::new();
        assert!(reg.try_claim_running("t1", "p1", "codex"));
        // A parallel fan-out that picked the same idle child must not drive it too.
        assert!(!reg.try_claim_running("t1", "p1", "codex"));
        reg.finish_task("t1", "completed", Some("x".repeat(80)), None, Some(100));
        assert!(reg.get_completed("t1").is_some());

        // Reusing the task removes the old result and its byte budget before the new turn.
        assert!(reg.try_claim_running("t1", "p1", "codex"));
        assert!(reg.get_completed("t1").is_none());
    }

    #[test]
    fn fork_target_meta_hashes_message_and_tracks_occurrence() {
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let entries = vec![
            AgentEntry::Agent { text: "ok".into() },
            AgentEntry::Agent { text: "done".into() },
            AgentEntry::Agent { text: "ok".into() },
            AgentEntry::Agent { text: "next".into() },
        ];
        let meta = fork_target_meta(&entries, 3).unwrap();
        let fork = &meta["jetbrains"]["air"]["fork"];
        assert_eq!(fork["message_occurrence"], 1);
        assert_eq!(fork["message_fingerprint"].as_str().unwrap().len(), 64);
    }

    #[test]
    fn team_context_is_injected_only_when_enabled() {
        use crate::model::AgentTeamMember;
        let disabled = AgentTeam { enabled: false, ..AgentTeam::default() };
        assert_eq!(append_team_context("hello", Some(&disabled), &HashMap::new()), "hello");
        assert_eq!(append_team_context("hello", None, &HashMap::new()), "hello");

        let team = AgentTeam {
            enabled: true,
            allow_auto_create: false,
            revision: 3,
            members: vec![AgentTeamMember {
                id: "researcher".into(),
                name: "调研者".into(),
                role: "只读调研项目架构".into(),
                agent_type: "pi".into(),
                model: Some("minimax-m4".into()),
                task_id: Some("child-1".into()),
            }],
        };
        let mut statuses = HashMap::new();
        statuses.insert("child-1".into(), "ready".into());
        let injected = append_team_context("请分析项目", Some(&team), &statuses);
        assert!(injected.contains("[TangWorks Agent Team Context]"));
        assert!(injected.contains("revision 3"));
        assert!(injected.contains("DISABLED"));
        assert!(injected.contains("member_id=`researcher`"));
        assert!(injected.contains("name=\"调研者\""));
        assert!(injected.contains("model=minimax-m4"));
        assert!(injected.contains("status=ready"));
    }
}
