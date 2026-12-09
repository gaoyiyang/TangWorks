//! Reading Google Antigravity (`agy`) conversation DBs for history imports.
//!
//! The CLI stores each conversation as `<GEMINI_HOME>/antigravity-cli/conversations/<id>.db`.
//! Its `steps.step_payload` column is a protobuf `gemini_coder.Step`; only the
//! user prompt and the assistant reply are decoded here. Antigravity does not
//! replay these through `session/load`, so an imported session would otherwise
//! open blank even though the CLI recorded it.

use crate::model::{AgentEntry, AgentImage};
use base64::Engine;
use prost::Message;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

#[derive(Clone, PartialEq, Message)]
struct Timestamp {
    #[prost(int64, tag = "1")]
    seconds: i64,
}

#[derive(Clone, PartialEq, Message)]
struct StepMetadata {
    #[prost(message, optional, tag = "1")]
    created_at: Option<Timestamp>,
    #[prost(message, optional, tag = "8")]
    completed_at: Option<Timestamp>,
}

#[derive(Clone, PartialEq, Message)]
struct TextOrScopeItem {
    #[prost(string, tag = "1")]
    text: String,
}

#[derive(Clone, PartialEq, Message)]
struct UserMedia {
    #[prost(string, tag = "1")]
    mime_type: String,
    #[prost(bytes = "vec", tag = "2")]
    data: Vec<u8>,
}

#[derive(Clone, PartialEq, Message)]
struct UserInput {
    #[prost(string, tag = "1")]
    query: String,
    #[prost(string, tag = "2")]
    user_response: String,
    #[prost(message, repeated, tag = "3")]
    items: Vec<TextOrScopeItem>,
    #[prost(message, repeated, tag = "9")]
    media: Vec<UserMedia>,
}

#[derive(Clone, PartialEq, Message)]
struct PlannerResponse {
    #[prost(string, tag = "1")]
    response: String,
    #[prost(string, tag = "3")]
    thinking: String,
}

#[derive(Clone, PartialEq, Message)]
struct Step {
    #[prost(message, optional, tag = "5")]
    metadata: Option<StepMetadata>,
    #[prost(message, optional, tag = "19")]
    user_input: Option<UserInput>,
    #[prost(message, optional, tag = "20")]
    planner_response: Option<PlannerResponse>,
}

fn gemini_home(home: &Path) -> PathBuf {
    std::env::var_os("GEMINI_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.join(".gemini"))
}

fn safe_session_id(session_id: &str) -> Option<&str> {
    if session_id.is_empty()
        || session_id.contains('\0')
        || session_id.contains('/')
        || session_id.contains('\\')
        || session_id.contains("..")
        || Path::new(session_id).file_name() != Some(OsStr::new(session_id))
    {
        return None;
    }
    Some(session_id)
}

fn conversation_db(home: &Path, session_id: &str) -> Option<PathBuf> {
    let session_id = safe_session_id(session_id)?;
    let gemini = gemini_home(home);
    for dir in ["antigravity/conversations", "antigravity-cli/conversations", "antigravity-acp/conversations"] {
        let path = gemini.join(dir).join(format!("{session_id}.db"));
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

async fn read_payloads(path: &Path) -> Vec<Vec<u8>> {
    use sqlx::{Connection, Row};
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(std::time::Duration::from_millis(200));
    let Ok(mut conn) = sqlx::SqliteConnection::connect_with(&options).await else {
        return Vec::new();
    };
    let rows =
        sqlx::query("SELECT step_payload FROM steps ORDER BY idx").fetch_all(&mut conn).await.unwrap_or_default();
    let _ = conn.close().await;
    rows.into_iter().filter_map(|row| row.try_get::<Vec<u8>, _>(0).ok()).collect()
}

fn read_payloads_blocking(path: &Path) -> Vec<Vec<u8>> {
    // A multi-thread runtime can run the blocking database read in place; spawning a fresh
    // OS thread (and a nested runtime) for every import is both slow and unnecessary.
    if let Ok(handle) = tokio::runtime::Handle::try_current()
        && handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread
    {
        return tokio::task::block_in_place(|| handle.block_on(read_payloads(path)));
    }
    let path = path.to_path_buf();
    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map(|runtime| runtime.block_on(read_payloads(&path)))
            .unwrap_or_default()
    })
    .join()
    .unwrap_or_default()
}

fn text_of(input: &UserInput) -> String {
    if !input.query.trim().is_empty() {
        return input.query.clone();
    }
    if !input.user_response.trim().is_empty() {
        return input.user_response.clone();
    }
    input.items.iter().map(|item| item.text.trim()).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n")
}

fn millis(stamp: Option<Timestamp>) -> Option<f64> {
    stamp.map(|stamp| stamp.seconds as f64 * 1000.0)
}

fn entries_from_payload(payload: &[u8]) -> Vec<AgentEntry> {
    let Ok(step) = Step::decode(payload) else { return Vec::new() };
    let (sent_ms, done_ms) = step
        .metadata
        .as_ref()
        .map_or((None, None), |meta| (millis(meta.created_at.clone()), millis(meta.completed_at.clone())));
    let mut out = Vec::new();
    if let Some(user) = step.user_input {
        let text = text_of(&user);
        let images = user
            .media
            .into_iter()
            .filter(|media| {
                media.mime_type.starts_with("image/")
                    && !media.data.is_empty()
                    && media.data.len() as u64 <= crate::images::MAX_FILE_BYTES
            })
            .map(|media| AgentImage {
                mime_type: media.mime_type,
                data: base64::engine::general_purpose::STANDARD.encode(media.data),
                name: None,
                uri: None,
                inline_number: None,
            })
            .collect::<Vec<_>>();
        if !text.trim().is_empty() || !images.is_empty() {
            out.push(AgentEntry::User {
                text,
                attachments: Vec::new(),
                images,
                sent_ms,
                done_ms,
                steered: false,
                recovery: None,
                retry_attempt: None,
            });
        }
    }
    if let Some(planner) = step.planner_response {
        let text = planner.response.trim();
        if !text.is_empty() {
            out.push(AgentEntry::Agent { text: text.to_owned() });
        } else if !planner.thinking.trim().is_empty() {
            out.push(AgentEntry::Thought { text: planner.thinking, started_ms: sent_ms });
        }
    }
    out
}

/// The recorded user/assistant turns of an Antigravity session, oldest first.
/// An empty vec means the DB is missing or has no readable steps, never a
/// reason to fail the import itself.
pub(crate) fn history_entries(home: &Path, session_id: &str) -> Vec<AgentEntry> {
    let Some(path) = conversation_db(home, session_id) else { return Vec::new() };
    let payloads = read_payloads_blocking(&path);
    let mut out: Vec<AgentEntry> = Vec::new();
    for payload in payloads {
        for entry in entries_from_payload(&payload) {
            let duplicate = match (&entry, out.last()) {
                (AgentEntry::User { text, .. }, Some(AgentEntry::User { text: previous, .. }))
                | (AgentEntry::Agent { text }, Some(AgentEntry::Agent { text: previous })) => text == previous,
                _ => false,
            };
            if !duplicate {
                out.push(entry);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::Connection as _;

    #[tokio::test(flavor = "multi_thread")]
    async fn reads_user_and_assistant_turns_from_a_conversation_db() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let conversations = home.join(".gemini/antigravity-cli/conversations");
        std::fs::create_dir_all(&conversations).unwrap();
        let path = conversations.join("session-1.db");
        let options = sqlx::sqlite::SqliteConnectOptions::new().filename(&path).create_if_missing(true);
        let mut conn = sqlx::SqliteConnection::connect_with(&options).await.unwrap();
        sqlx::query("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB)")
            .execute(&mut conn)
            .await
            .unwrap();
        let user = Step {
            metadata: Some(StepMetadata { created_at: Some(Timestamp { seconds: 10 }), completed_at: None }),
            user_input: Some(UserInput {
                query: "fix the parser".into(),
                user_response: String::new(),
                items: Vec::new(),
                media: Vec::new(),
            }),
            planner_response: None,
        };
        let reply = Step {
            metadata: None,
            user_input: None,
            planner_response: Some(PlannerResponse { response: "done".into(), thinking: String::new() }),
        };
        let image_only = Step {
            metadata: None,
            user_input: Some(UserInput {
                query: String::new(),
                user_response: String::new(),
                items: Vec::new(),
                media: vec![UserMedia { mime_type: "image/png".into(), data: vec![1, 2, 3] }],
            }),
            planner_response: None,
        };
        for (idx, step) in [user, reply, image_only].into_iter().enumerate() {
            sqlx::query("INSERT INTO steps (idx, step_payload) VALUES (?1, ?2)")
                .bind(idx as i64)
                .bind(step.encode_to_vec())
                .execute(&mut conn)
                .await
                .unwrap();
        }
        let _ = conn.close().await;

        let entries = history_entries(home, "session-1");
        assert_eq!(entries.len(), 3);
        assert!(
            matches!(&entries[0], AgentEntry::User { text, sent_ms: Some(10_000.0), .. } if text == "fix the parser")
        );
        assert!(matches!(&entries[1], AgentEntry::Agent { text } if text == "done"));
        assert!(matches!(&entries[2], AgentEntry::User { text, images, .. } if text.is_empty() && images.len() == 1));
    }
}
