//! Sessions the user started outside OpenIDEA (a terminal, another editor, the CLI):
//! scanned so they can be listed and imported as tasks instead of re-explained (#312).
//!
//! Only the native providers keep transcripts on disk in a readable form: Claude Code
//! (`<config>/projects/*/<id>.jsonl`, see `native::claude::history`), Codex
//! (`<home>/.codex/sessions/**`, rollout files with a `session_meta` line, named in
//! `<home>/.codex/session_index.jsonl`), and Copilot
//! (`<config>/session-state/<id>/workspace.yaml` plus `events.jsonl`).

use super::native::claude::history;
use parking_lot::Mutex;
use serde::Serialize;
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// A session on this machine that no task holds yet.
#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSession {
    /// The [`crate::AgentProvider`] id that owns it (`claude`, `codex`, `copilot`).
    pub provider: String,
    /// The id resuming it names (`--resume`, `thread/resume`).
    pub session_id: String,
    pub title: String,
    /// Where it ran, when the transcript names one.
    pub cwd: Option<String>,
    /// File modification time, ms since the epoch.
    pub updated_ms: f64,
    /// Another live process (VS Code, a terminal Copilot CLI) has it open: importing would let two
    /// apps write the same session, so forking a copy is the safe choice.
    pub in_use: bool,
}

/// Modification time of `path` in ms, else 0.
fn mtime(path: &Path) -> f64 {
    path.metadata()
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// 进程内文件元数据缓存键（修改时间 + 字节数），文件未变时跳过昂贵的 JSONL 磁盘解析
#[derive(Clone, Copy, PartialEq)]
struct FileStamp {
    mtime_ms: f64,
    len: u64,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = path.metadata().ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    Some(FileStamp { mtime_ms, len: meta.len() })
}

type SessionCache = Mutex<HashMap<PathBuf, (FileStamp, Option<ExternalSession>)>>;

fn claude_cache() -> &'static SessionCache {
    static CACHE: OnceLock<SessionCache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn codex_cache() -> &'static SessionCache {
    static CACHE: OnceLock<SessionCache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// Short display text: collapsed whitespace, truncated to `MAX_TITLE` chars.
fn short(text: &str) -> String {
    const MAX_TITLE: usize = 80;
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= MAX_TITLE {
        flat
    } else {
        format!("{}…", flat.chars().take(MAX_TITLE - 1).collect::<String>())
    }
}

/// The text of a Claude Code transcript entry's message, when it carries prose.
fn message_text(e: &serde_json::Value) -> Option<String> {
    match e.pointer("/message/content") {
        Some(serde_json::Value::String(s)) => Some(s.clone()),
        Some(serde_json::Value::Array(blocks)) => {
            let text: Vec<&str> = blocks
                .iter()
                .filter(|b| b.get("type").and_then(serde_json::Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(serde_json::Value::as_str))
                .collect();
            (!text.is_empty()).then(|| text.join("\n"))
        }
        _ => None,
    }
}

/// Whether a session that ran in `cwd` belongs to the project at `root` (in it or below it).
fn in_project(cwd: Option<&str>, root: &Path) -> bool {
    let Some(cwd) = cwd else { return false };
    let cwd_path = Path::new(cwd);
    cwd_path.starts_with(root) || path_belongs_to_root(cwd_path, &norm_match_key(root))
}

/// 快速流式解析单条 Claude 会话摘要：仅扫描头部若干行（获取 cwd 与首条提问）和尾部 32KB（获取最新 ai-title/custom-title），
/// 避免把几十 MB 的完整对话记录全部反序列化进内存导致工作台侧栏卡顿。
fn parse_claude_file_fast(path: &Path, id: &str, mtime_ms: f64, len: u64) -> Option<ExternalSession> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut has_any_entry = false;
    let mut cwd: Option<String> = None;
    let mut first_prompt: Option<String> = None;
    let mut latest_title: Option<String> = None;

    let extract_title = |v: &serde_json::Value| -> Option<String> {
        let ty = v.get("type").and_then(serde_json::Value::as_str)?;
        if ty == "ai-title" || ty == "custom-title" {
            return v
                .get("aiTitle")
                .or_else(|| v.get("customTitle"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        None
    };

    // 1. 头部流式读取（小文件直接一次读完；大文件最多读前 200 行以提取 cwd 与首条用户消息）
    const TAIL_BYTES: u64 = 32 * 1024;
    const HEAD_MAX_LINES: usize = 200;
    let scan_all = len <= TAIL_BYTES * 2;
    {
        let mut reader = std::io::BufReader::new(&mut file);
        let mut line = String::new();
        let mut count = 0usize;
        while scan_all || count < HEAD_MAX_LINES {
            line.clear();
            let Ok(n) = reader.read_line(&mut line) else { break };
            if n == 0 {
                break;
            }
            count += 1;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else { continue };
            has_any_entry = true;
            if cwd.is_none()
                && let Some(c) = v.get("cwd").and_then(serde_json::Value::as_str)
            {
                cwd = Some(c.to_owned());
            }
            if first_prompt.is_none()
                && history::is_turn_start(&v)
                && let Some(t) = message_text(&v)
            {
                first_prompt = Some(t);
            }
            if let Some(t) = extract_title(&v) {
                latest_title = Some(t);
            }
            if !scan_all && cwd.is_some() && first_prompt.is_some() && count >= 40 {
                break;
            }
        }
    }

    // 2. 大文件额外扫描尾部 32KB，捕获 Claude Code 后期追加的 ai-title / custom-title
    if !scan_all && file.seek(SeekFrom::Start(len.saturating_sub(TAIL_BYTES))).is_ok() {
        let mut tail_buf = Vec::with_capacity(TAIL_BYTES as usize);
        if file.read_to_end(&mut tail_buf).is_ok() {
            let tail = String::from_utf8_lossy(&tail_buf);
            // 跳过可能被截断的第一行
            let lines = tail.split('\n').skip(1);
            for raw in lines {
                let trimmed = raw.trim();
                if !trimmed.contains("-title") {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed)
                    && let Some(t) = extract_title(&v)
                {
                    latest_title = Some(t);
                }
            }
        }
    }

    if !has_any_entry {
        return None;
    }

    let title = latest_title
        .or(first_prompt)
        .map(|t| short(&t))
        .unwrap_or_else(|| format!("Claude Code session {}", &id[..id.len().min(8)]));

    Some(ExternalSession {
        provider: "claude".to_owned(),
        session_id: id.to_owned(),
        title,
        cwd,
        updated_ms: mtime_ms,
        in_use: false,
    })
}

fn claude_file_cached(path: &Path, id: &str) -> Option<ExternalSession> {
    let stamp = file_stamp(path)?;
    if let Some((cached_stamp, cached)) = claude_cache().lock().get(path)
        && *cached_stamp == stamp
    {
        return cached.clone();
    }
    let parsed = parse_claude_file_fast(path, id, stamp.mtime_ms, stamp.len);
    claude_cache().lock().insert(path.to_path_buf(), (stamp, parsed.clone()));
    parsed
}

/// Claude Code transcripts of the project at `root`: `<config>/projects/<escaped cwd>/<id>.jsonl`.
/// Only the folders named after `root` or a folder below it are read, so other projects'
/// transcripts (often gigabytes) are never opened.
pub fn claude_sessions(config_dir: &Path, root: &Path) -> Vec<ExternalSession> {
    let mut out = Vec::new();
    let projects = config_dir.join("projects");
    let escaped = history::escape(root);
    let dirs: Vec<PathBuf> = std::fs::read_dir(&projects)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|d| {
            let name = d.file_name().to_string_lossy().into_owned();
            name == escaped || name.starts_with(&format!("{escaped}-"))
        })
        .map(|d| d.path())
        .collect();
    for dir in dirs {
        let files: Vec<PathBuf> = std::fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|d| d.path())
            .filter(|p| p.extension().is_some_and(|e| e == "jsonl"))
            .collect();
        for path in files {
            let id = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            let Some(session) = claude_file_cached(&path, id) else {
                continue;
            };
            // Escaping is lossy (`a/b-c` and `a/b/c` share a folder): the transcript decides.
            if !in_project(session.cwd.as_deref(), root) {
                continue;
            }
            out.push(session);
        }
    }
    out
}

/// The `session_meta` line of a Codex rollout file: `(id, cwd)`, across shapes.
fn codex_meta(line: &serde_json::Value) -> Option<(String, Option<String>)> {
    let payload =
        line.get("payload").filter(|p| p.get("type").and_then(serde_json::Value::as_str) == Some("session_meta"));
    let inner = payload.and_then(|p| p.get("payload")).or_else(|| {
        line.get("type")
            .and_then(serde_json::Value::as_str)
            .filter(|t| *t == "session_meta")
            .map(|_| line.get("payload").unwrap_or(line))
    })?;
    let id = inner.get("id").and_then(serde_json::Value::as_str)?.to_owned();
    let cwd = inner.get("cwd").and_then(serde_json::Value::as_str).map(str::to_owned);
    Some((id, cwd))
}

/// A prose line of a Codex rollout file (a user message), across shapes.
fn codex_user_text(line: &serde_json::Value) -> Option<String> {
    let payload = line.get("payload")?;
    let ty = payload.get("type").and_then(serde_json::Value::as_str)?;
    if !(ty == "user_message" || ty == "userMessage" || ty == "event_msg") {
        return None;
    }
    let inner = payload.get("payload").unwrap_or(&serde_json::Value::Null);
    for v in [payload, inner] {
        if let Some(s) = v.get("message").and_then(serde_json::Value::as_str) {
            return Some(s.to_owned());
        }
        if let Some(s) = v.get("text").and_then(serde_json::Value::as_str) {
            return Some(s.to_owned());
        }
    }
    None
}

/// One rollout file's session, or `None` when it names no `session_meta`.
/// 带进程内 mtime+size 缓存，避免每次刷新重复打开成百上千个 Codex 历史文件。
fn codex_file(path: &Path) -> Option<ExternalSession> {
    let stamp = file_stamp(path)?;
    if let Some((cached_stamp, cached)) = codex_cache().lock().get(path)
        && *cached_stamp == stamp
    {
        return cached.clone();
    }
    let file = std::fs::File::open(path).ok()?;
    let mut id: Option<(String, Option<String>)> = None;
    let mut title: Option<String> = None;
    // `session_meta` is first, but cap the scan: giant rollouts must not stall listing.
    for line in std::io::BufReader::new(file).lines().take(200) {
        let Ok(line) = line else { break };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        if id.is_none()
            && let Some(meta) = codex_meta(&v)
        {
            id = Some(meta);
        }
        if title.is_none()
            && let Some(t) = codex_user_text(&v)
        {
            title = Some(short(&t));
        }
        if id.is_some() && title.is_some() {
            break;
        }
    }
    let parsed = id.map(|(session_id, cwd)| ExternalSession {
        provider: "codex".to_owned(),
        title: title.unwrap_or_else(|| format!("Codex session {}", &session_id[..session_id.len().min(8)])),
        session_id,
        cwd,
        updated_ms: stamp.mtime_ms,
        in_use: false,
    });
    codex_cache().lock().insert(path.to_path_buf(), (stamp, parsed.clone()));
    parsed
}

/// Collects `*.jsonl` below `dir`, up to 4 levels (`sessions/YYYY/MM/DD/<rollout>`).
fn rollout_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth == 0 {
        return;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            rollout_files(&path, depth - 1, out);
        } else if path.extension().is_some_and(|e| e == "jsonl") {
            out.push(path);
        }
    }
}

/// Thread names Codex keeps in `session_index.jsonl`, by thread id. A rename adds a line,
/// so the last one wins.
fn codex_names(codex_home: &Path) -> HashMap<String, String> {
    let Ok(file) = std::fs::File::open(codex_home.join("session_index.jsonl")) else { return HashMap::new() };
    let mut names = HashMap::new();
    for line in std::io::BufReader::new(file).lines() {
        let Ok(line) = line else { break };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        let id = v.get("id").and_then(serde_json::Value::as_str);
        let name = v.get("thread_name").and_then(serde_json::Value::as_str).map(str::trim).filter(|n| !n.is_empty());
        if let (Some(id), Some(name)) = (id, name) {
            names.insert(id.to_owned(), name.to_owned());
        }
    }
    names
}

/// 一次性扫描所有 Codex 历史会话并按需分发到多个工作台项目/Worktree，避免 N 个工作树重复遍历磁盘 N 次
pub fn codex_sessions_for_roots(codex_home: &Path, roots: &[PathBuf]) -> HashMap<PathBuf, Vec<ExternalSession>> {
    let mut by_root: HashMap<PathBuf, Vec<ExternalSession>> = roots.iter().map(|r| (r.clone(), Vec::new())).collect();
    if roots.is_empty() {
        return by_root;
    }
    let mut files = Vec::new();
    rollout_files(&codex_home.join("sessions"), 4, &mut files);
    let mut matched_any = false;
    let mut matched: Vec<(usize, ExternalSession)> = Vec::new();
    for path in &files {
        let Some(session) = codex_file(path) else { continue };
        for (idx, root) in roots.iter().enumerate() {
            if in_project(session.cwd.as_deref(), root) {
                matched_any = true;
                matched.push((idx, session.clone()));
            }
        }
    }
    if matched_any {
        let names = codex_names(codex_home);
        for (idx, mut s) in matched {
            if let Some(name) = names.get(&s.session_id) {
                s.title = short(name);
            }
            if let Some(list) = by_root.get_mut(&roots[idx]) {
                list.push(s);
            }
        }
    }
    by_root
}

/// Codex sessions of the project at `root`: `<home>/.codex/sessions/**`, titled by their
/// thread names, else by their first prompts.
#[cfg(test)]
pub fn codex_sessions(codex_home: &Path, root: &Path) -> Vec<ExternalSession> {
    let key = root.to_path_buf();
    codex_sessions_for_roots(codex_home, std::slice::from_ref(&key)).remove(&key).unwrap_or_default()
}

/// Whether `raw` is a YAML block-scalar header (`|`, `|-`, `|+`, `>`, `>-`, `>+`, with optional indent digit).
fn is_yaml_block_header(raw: &str) -> bool {
    let mut chars = raw.chars();
    matches!(chars.next(), Some('|' | '>')) && chars.all(|c| matches!(c, '-' | '+') || c.is_ascii_digit())
}

/// Unquotes a single-line YAML scalar value from Copilot's `workspace.yaml`.
fn parse_yaml_inline_value(raw: &str) -> String {
    if raw.starts_with('"') {
        serde_json::from_str(raw).unwrap_or_else(|_| raw.trim_matches('"').to_owned())
    } else if raw.starts_with('\'') && raw.ends_with('\'') && raw.len() >= 2 {
        raw[1..raw.len() - 1].replace("''", "'")
    } else {
        raw.to_owned()
    }
}

/// Metadata for one Copilot session, read without opening its potentially multi-gigabyte event log.
/// Supports both inline scalars (`name: "Fix\nbug"`) and block scalars (`name: |-\n  Fix\n  bug`).
fn copilot_metadata(path: &Path) -> Option<HashMap<String, String>> {
    let file = std::fs::File::open(path).ok()?;
    let mut lines = std::io::BufReader::new(file).lines().map_while(Result::ok).peekable();
    let mut metadata = HashMap::new();
    while let Some(line) = lines.next() {
        if line.is_empty() || line.starts_with(char::is_whitespace) || line.trim_start().starts_with('#') {
            continue;
        }
        let Some((key, raw)) = line.split_once(':') else { continue };
        let key = key.trim();
        let raw = raw.trim();
        if key.is_empty() {
            continue;
        }
        if is_yaml_block_header(raw) {
            let folded = raw.starts_with('>');
            let mut block = Vec::new();
            while let Some(next) = lines.peek() {
                if next.is_empty() || next.starts_with(' ') || next.starts_with('\t') {
                    block.push(lines.next().unwrap_or_default());
                } else {
                    break;
                }
            }
            while block.last().is_some_and(|l| l.trim().is_empty()) {
                block.pop();
            }
            let indent = block
                .iter()
                .filter(|l| !l.trim().is_empty())
                .map(|l| l.bytes().take_while(|&b| b == b' ').count())
                .min()
                .unwrap_or(0);
            let sep = if folded { " " } else { "\n" };
            let joined = block
                .iter()
                .map(|l| if l.len() >= indent { &l[indent..] } else { l.trim_start() })
                .collect::<Vec<_>>()
                .join(sep);
            if !joined.trim().is_empty() {
                metadata.insert(key.to_owned(), joined);
            }
        } else if !raw.is_empty() {
            metadata.insert(key.to_owned(), parse_yaml_inline_value(raw));
        }
    }
    (!metadata.is_empty()).then_some(metadata)
}

/// The first real prompt in a Copilot event log, used when an old or unnamed session has no title.
fn copilot_prompt(path: &Path) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    std::io::BufReader::new(file)
        .lines()
        .take(400)
        .filter_map(|line| line.ok())
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(&line).ok())
        .find_map(|event| {
            (event.get("type").and_then(serde_json::Value::as_str) == Some("user.message"))
                .then(|| event.pointer("/data/content").and_then(serde_json::Value::as_str).map(str::trim))
                .flatten()
                .filter(|text| !text.is_empty())
                .map(short)
        })
}

/// Candidate VS Code Agent Host SQLite databases (`<user>/globalStorage/agent-host.db`),
/// ordered oldest-first so a newer database wins when two editions share a session.
fn vscode_agent_host_dbs(home: &Path) -> Vec<PathBuf> {
    let mut bases = vec![home.join("Library/Application Support"), home.join(".config"), home.join("AppData/Roaming")];
    let real_home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    if real_home.as_deref().is_some_and(|h| Path::new(h) == home) {
        for var in ["XDG_CONFIG_HOME", "APPDATA"] {
            if let Some(dir) = std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from)
                && !bases.contains(&dir)
            {
                bases.push(dir);
            }
        }
    }
    let mut dbs = Vec::new();
    for base in bases {
        for app in ["Code", "Code - Insiders"] {
            dbs.push(base.join(app).join("User/globalStorage/agent-host.db"));
        }
    }
    for server in [".vscode-server", ".vscode-server-insiders"] {
        dbs.push(home.join(server).join("data/User/globalStorage/agent-host.db"));
    }
    dbs.retain(|p| p.is_file());
    dbs.sort_by(|a, b| mtime(a).total_cmp(&mtime(b)));
    dbs
}

fn is_generic_vscode_placeholder(title: &str, source: Option<&str>) -> bool {
    source != Some("user") && (title.eq_ignore_ascii_case("new session") || title.eq_ignore_ascii_case("new chat"))
}

fn pick_vscode_chat_title(
    scs_title: Option<&str>,
    scs_source: Option<&str>,
    metadata_json: Option<&str>,
    payload_json: Option<&str>,
) -> Option<String> {
    if let Some(t) = scs_title.map(str::trim).filter(|t| !t.is_empty())
        && !is_generic_vscode_placeholder(t, scs_source)
    {
        return Some(t.to_owned());
    }
    for blob in [metadata_json, payload_json].into_iter().flatten() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(blob) else { continue };
        let summary = v.pointer("/data/summary").and_then(serde_json::Value::as_str).map(str::trim);
        let source = v.pointer("/data/titleSource").and_then(serde_json::Value::as_str);
        if let Some(t) = summary.filter(|t| !t.is_empty())
            && !is_generic_vscode_placeholder(t, source)
        {
            return Some(t.to_owned());
        }
    }
    None
}

/// The rows of one `agent-host.db` that map a backing Copilot session (`sdkSessionId`) to its
/// title. Read through a read-only connection that sets no `journal_mode` or other write pragma,
/// so VS Code's database is never changed. An unknown schema (a newer VS Code) reads nothing.
async fn read_vscode_chat_rows(path: &Path) -> Vec<[Option<String>; 5]> {
    use sqlx::{Connection, Row};
    const FULL_QUERY: &str = "\
        SELECT c.provider_data, scs.title, scs.title_source, c.metadata, s.payload \
        FROM chats_v2 c \
        LEFT JOIN session_chat_state scs \
          ON scs.session_uri = c.owner_session_uri AND scs.chat_uri = c.chat_uri \
        LEFT JOIN sessions_v2 s \
          ON s.session_uri = c.owner_session_uri \
        WHERE c.tombstoned = 0 \
        ORDER BY COALESCE(s.modified_time, 0) ASC, COALESCE(c.chat_order, 0) ASC";
    const FALLBACK_QUERY: &str = "SELECT provider_data, NULL, NULL, metadata, NULL FROM chats_v2 WHERE tombstoned = 0";

    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(std::time::Duration::from_millis(200));
    let Ok(mut conn) = sqlx::SqliteConnection::connect_with(&options).await else { return Vec::new() };
    let rows = match sqlx::query(FULL_QUERY).fetch_all(&mut conn).await {
        Ok(rows) => rows,
        Err(_) => sqlx::query(FALLBACK_QUERY).fetch_all(&mut conn).await.unwrap_or_default(),
    };
    let _ = conn.close().await;
    rows.iter().map(|row| std::array::from_fn(|i| row.try_get::<Option<String>, _>(i).ok().flatten())).collect()
}

/// Session titles VS Code's Agent Host (`vscode-agent-host`) assigns to backing Copilot CLI
/// sessions (`sdkSessionId` → summary or user rename). VS Code keeps these in its own
/// `agent-host.db` rather than in Copilot's `workspace.yaml`, so without them a renamed chat
/// would be listed under its first prompt. Best-effort: any failure leaves the CLI titles.
fn vscode_copilot_titles(home: Option<&Path>) -> HashMap<String, String> {
    let Some(home) = home else { return HashMap::new() };
    let dbs = vscode_agent_host_dbs(home);
    if dbs.is_empty() {
        return HashMap::new();
    }
    // Callers are sync and may run on a runtime thread or none: a private runtime on its own
    // thread works from either without blocking a runtime worker.
    let rows: Vec<[Option<String>; 5]> = std::thread::scope(|scope| {
        scope
            .spawn(|| {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
                    return Vec::new();
                };
                rt.block_on(async {
                    let mut all = Vec::new();
                    for path in &dbs {
                        all.extend(read_vscode_chat_rows(path).await);
                    }
                    all
                })
            })
            .join()
            .unwrap_or_default()
    });
    let mut titles = HashMap::new();
    for [pdata, scs_title, scs_source, metadata, payload] in rows {
        let Some(pdata) = pdata else { continue };
        let Ok(pv) = serde_json::from_str::<serde_json::Value>(&pdata) else { continue };
        let Some(sdk_id) = pv.get("sdkSessionId").and_then(serde_json::Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(title) =
            pick_vscode_chat_title(scs_title.as_deref(), scs_source.as_deref(), metadata.as_deref(), payload.as_deref())
        {
            titles.insert(sdk_id.to_owned(), title);
        }
    }
    titles
}

/// Whether a live process holds the Copilot session in `dir`. Copilot writes `inuse.<pid>.lock`
/// while a CLI or SDK host (such as VS Code) has the session open; a crash leaves a stale one,
/// so only a lock whose process still runs counts.
fn copilot_session_in_use(dir: &Path) -> bool {
    std::fs::read_dir(dir).into_iter().flatten().flatten().any(|entry| {
        let name = entry.file_name();
        let Some(pid) = name
            .to_str()
            .and_then(|n| n.strip_prefix("inuse."))
            .and_then(|n| n.strip_suffix(".lock"))
            .and_then(|n| n.parse::<u32>().ok())
        else {
            return false;
        };
        ide_core::process::process_alive(pid)
    })
}

/// 一次性扫描所有 Copilot 历史会话并按需分发到多个工作台项目/Worktree（只打开一次 VS Code SQLite）
pub fn copilot_sessions_for_roots(
    copilot_home: &Path,
    home: Option<&Path>,
    roots: &[PathBuf],
) -> HashMap<PathBuf, Vec<ExternalSession>> {
    let mut by_root: HashMap<PathBuf, Vec<ExternalSession>> = roots.iter().map(|r| (r.clone(), Vec::new())).collect();
    if roots.is_empty() {
        return by_root;
    }
    let mut pending: Vec<(Vec<usize>, ExternalSession, bool)> = std::fs::read_dir(copilot_home.join("session-state"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let dir = entry.path();
            let events = dir.join("events.jsonl");
            if !events.is_file() {
                return None;
            }
            let metadata = copilot_metadata(&dir.join("workspace.yaml"))?;
            let session_id = metadata.get("id").cloned().or_else(|| entry.file_name().to_str().map(str::to_owned))?;
            let cwd = metadata.get("cwd").cloned().or_else(|| metadata.get("git_root").cloned());
            let hit_indices: Vec<usize> = roots
                .iter()
                .enumerate()
                .filter_map(|(i, root)| in_project(cwd.as_deref(), root).then_some(i))
                .collect();
            if hit_indices.is_empty() {
                return None;
            }
            let raw_name = metadata.get("name").map(String::as_str).map(str::trim).filter(|name| !name.is_empty());
            let cli_user_named = metadata.get("user_named").is_some_and(|v| v == "true")
                && raw_name.is_some_and(|n| !n.eq_ignore_ascii_case("new session"));
            let title = raw_name
                .map(short)
                .or_else(|| copilot_prompt(&events))
                .unwrap_or_else(|| format!("Copilot session {}", &session_id[..session_id.len().min(8)]));
            let session = ExternalSession {
                provider: "copilot".to_owned(),
                session_id,
                title,
                cwd,
                updated_ms: mtime(&events),
                in_use: copilot_session_in_use(&dir),
            };
            Some((hit_indices, session, cli_user_named))
        })
        .collect();
    if !pending.is_empty() {
        let vscode_titles = vscode_copilot_titles(home);
        for (hit_indices, mut session, cli_user_named) in pending.drain(..) {
            if !cli_user_named && let Some(title) = vscode_titles.get(&session.session_id) {
                session.title = short(title);
            }
            for idx in hit_indices {
                if let Some(list) = by_root.get_mut(&roots[idx]) {
                    list.push(session.clone());
                }
            }
        }
    }
    by_root
}

/// Copilot sessions of the project at `root`: `<config>/session-state/<id>`, titled by VS Code's
/// Agent Host summary/rename (when started from VS Code), their recorded CLI name, or first prompt.
/// Directories without an event log are unfinished sessions and are not listed.
#[cfg(test)]
pub fn copilot_sessions(copilot_home: &Path, home: Option<&Path>, root: &Path) -> Vec<ExternalSession> {
    let key = root.to_path_buf();
    copilot_sessions_for_roots(copilot_home, home, std::slice::from_ref(&key)).remove(&key).unwrap_or_default()
}

/// 简易百分号解码（支持中文目录如 `file:///D:/work/project/%E5%85%AC%E8%AF%81/gongzheng`）
fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = ((bytes[i + 1] as char).to_digit(16), (bytes[i + 2] as char).to_digit(16))
        {
            out.push(((hi << 4) | lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 解析 Antigravity `workspace_uris` 中的首个本地路径（对齐 Codeg `parsers/antigravity.rs`）
fn parse_file_uri_path(uri: &str) -> Option<PathBuf> {
    let raw = uri.strip_prefix("file://")?;
    let decoded = percent_decode_utf8(raw);
    #[cfg(windows)]
    let path_str = {
        let trimmed = decoded.strip_prefix('/').unwrap_or(&decoded);
        trimmed.replace('/', "\\")
    };
    #[cfg(not(windows))]
    let path_str = decoded;
    if path_str.is_empty() { None } else { Some(PathBuf::from(path_str)) }
}

fn norm_match_key(p: &Path) -> String {
    let canon = dunce::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = canon.to_string_lossy().replace('\\', "/");
    let trimmed = s.trim_end_matches('/');
    // Windows 与 macOS 默认文件系统均大小写不敏感，统一转小写避免 APFS 大小写或符号链接差异导致漏匹配
    if cfg!(any(windows, target_os = "macos")) { trimmed.to_lowercase() } else { trimmed.to_owned() }
}

fn path_belongs_to_root(cwd: &Path, root_key: &str) -> bool {
    let ck = norm_match_key(cwd);
    ck == root_key || ck.starts_with(&format!("{root_key}/"))
}

async fn read_antigravity_summary_rows(db_path: &Path) -> Vec<(String, String, String)> {
    use sqlx::{Connection, Row};
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(db_path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(std::time::Duration::from_millis(200));
    let Ok(mut conn) = sqlx::SqliteConnection::connect_with(&options).await else {
        return Vec::new();
    };
    let rows = sqlx::query(
        "SELECT conversation_id, COALESCE(title, ''), COALESCE(workspace_uris, '') FROM conversation_summaries",
    )
    .fetch_all(&mut conn)
    .await
    .unwrap_or_default();
    let _ = conn.close().await;
    rows.into_iter()
        .filter_map(|row| {
            let id: String = row.try_get(0).ok()?;
            let title: String = row.try_get(1).unwrap_or_default();
            let uris: String = row.try_get(2).unwrap_or_default();
            Some((id, title, uris))
        })
        .collect()
}

/// 批量扫描 Google Antigravity (`agy`) 历史会话（对齐 Codeg `parsers/antigravity.rs`：读取 `~/.gemini/antigravity-cli/conversation_summaries.db`）
pub fn antigravity_sessions_for_roots(home: &Path, roots: &[PathBuf]) -> HashMap<PathBuf, Vec<ExternalSession>> {
    let mut by_root: HashMap<PathBuf, Vec<ExternalSession>> = roots.iter().map(|r| (r.clone(), Vec::new())).collect();
    if roots.is_empty() {
        return by_root;
    }
    let gemini_home = std::env::var_os("GEMINI_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".gemini"));
    let cli_dir = gemini_home.join("antigravity-cli");
    let summary_db = cli_dir.join("conversation_summaries.db");
    if !summary_db.is_file() {
        return by_root;
    }

    let rows = match tokio::runtime::Handle::try_current() {
        Ok(handle) => tokio::task::block_in_place(|| handle.block_on(read_antigravity_summary_rows(&summary_db))),
        Err(_) => tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map(|rt| rt.block_on(read_antigravity_summary_rows(&summary_db)))
            .unwrap_or_default(),
    };
    let conv_dir = cli_dir.join("conversations");
    let root_keys: Vec<String> = roots.iter().map(|r| norm_match_key(r)).collect();

    for (session_id, raw_title, uris_json) in rows {
        let uris: Vec<String> = serde_json::from_str(&uris_json).unwrap_or_default();
        let cwd_path = uris.iter().find_map(|u| parse_file_uri_path(u));
        let Some(cwd_path) = cwd_path else { continue };
        let hits: Vec<usize> = root_keys
            .iter()
            .enumerate()
            .filter_map(|(i, rk)| path_belongs_to_root(&cwd_path, rk).then_some(i))
            .collect();
        if hits.is_empty() {
            continue;
        }
        let db_file = conv_dir.join(format!("{session_id}.db"));
        let updated_ms = if db_file.is_file() { mtime(&db_file) } else { mtime(&summary_db) };
        let title = if raw_title.trim().is_empty() {
            format!("Antigravity session {}", &session_id[..session_id.len().min(8)])
        } else {
            short(&raw_title)
        };
        let session = ExternalSession {
            provider: "antigravity".to_owned(),
            session_id,
            title,
            cwd: Some(cwd_path.to_string_lossy().into_owned()),
            updated_ms,
            in_use: false,
        };
        for idx in hits {
            if let Some(list) = by_root.get_mut(&roots[idx]) {
                list.push(session.clone());
            }
        }
    }
    by_root
}

/// 批量扫描 Gemini CLI 历史会话（对齐 Codeg `parsers/gemini.rs`：读取 `~/.gemini/projects.json` 与 `tmp/<slug>/chats/session-*.json`）
pub fn gemini_sessions_for_roots(home: &Path, roots: &[PathBuf]) -> HashMap<PathBuf, Vec<ExternalSession>> {
    let mut by_root: HashMap<PathBuf, Vec<ExternalSession>> = roots.iter().map(|r| (r.clone(), Vec::new())).collect();
    if roots.is_empty() {
        return by_root;
    }
    let gemini_dir = home.join(".gemini");
    let projects_file = gemini_dir.join("projects.json");
    let Ok(raw) = std::fs::read_to_string(&projects_file) else {
        return by_root;
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return by_root;
    };
    let Some(projects_obj) = val.get("projects").and_then(|p| p.as_object()).or_else(|| val.as_object()) else {
        return by_root;
    };
    let tmp_dir = gemini_dir.join("tmp");
    let root_keys: Vec<String> = roots.iter().map(|r| norm_match_key(r)).collect();

    for (proj_path_str, slug_val) in projects_obj {
        let Some(slug) = slug_val.as_str() else { continue };
        let proj_path = Path::new(proj_path_str);
        let hits: Vec<usize> = root_keys
            .iter()
            .enumerate()
            .filter_map(|(i, rk)| path_belongs_to_root(proj_path, rk).then_some(i))
            .collect();
        if hits.is_empty() {
            continue;
        }
        let chats_dir = tmp_dir.join(slug).join("chats");
        let Ok(entries) = std::fs::read_dir(&chats_dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("session-") || !name.ends_with(".json") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            let Ok(doc) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
            let session_id = doc
                .get("sessionId")
                .and_then(|v| v.as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| name.trim_end_matches(".json").to_owned());
            let first_msg = doc
                .get("messages")
                .and_then(|m| m.as_array())
                .and_then(|arr| {
                    arr.iter().find_map(|msg| {
                        let ty = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if ty != "user" {
                            return None;
                        }
                        msg.get("content").and_then(|c| c.as_str()).map(short)
                    })
                })
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| format!("Gemini session {}", &session_id[..session_id.len().min(8)]));
            let session = ExternalSession {
                provider: "gemini".to_owned(),
                session_id,
                title: first_msg,
                cwd: Some(proj_path_str.clone()),
                updated_ms: mtime(&path),
                in_use: false,
            };
            for &idx in &hits {
                if let Some(list) = by_root.get_mut(&roots[idx]) {
                    list.push(session.clone());
                }
            }
        }
    }
    by_root
}

/// 全盘扫描本机所有外部 CLI 历史会话（对齐 Codeg `scan_importable_sessions`：不限于工作台已添加目录，
/// 覆盖 Claude Code / Codex / Antigravity (agy) / Gemini CLI / GitHub Copilot 全部本机历史目录）。
pub fn scan_all_local_sessions(
    claude_dir: Option<&Path>,
    codex_dir: Option<&Path>,
    copilot_dir: Option<&Path>,
    home: Option<&Path>,
) -> Vec<ExternalSession> {
    let mut all: Vec<ExternalSession> = Vec::new();

    // 1. Claude Code: 遍历 ~/.claude/projects/<encoded>/*.jsonl
    if let Some(dir) = claude_dir {
        let projects_root = dir.join("projects");
        if let Ok(proj_dirs) = std::fs::read_dir(&projects_root) {
            for proj_entry in proj_dirs.flatten() {
                let pdir = proj_entry.path();
                if !pdir.is_dir() {
                    continue;
                }
                let Ok(files) = std::fs::read_dir(&pdir) else { continue };
                for file_entry in files.flatten() {
                    let path = file_entry.path();
                    if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                        continue;
                    }
                    let Some(id) = path.file_stem().and_then(|s| s.to_str()) else { continue };
                    let Some(stamp) = file_stamp(&path) else { continue };
                    if let Some(cached) = claude_cache().lock().get(&path).filter(|(s, _)| *s == stamp) {
                        if let Some(sess) = &cached.1 {
                            all.push(sess.clone());
                        }
                        continue;
                    }
                    let parsed = parse_claude_file_fast(&path, id, stamp.mtime_ms, stamp.len);
                    claude_cache().lock().insert(path, (stamp, parsed.clone()));
                    if let Some(sess) = parsed {
                        all.push(sess);
                    }
                }
            }
        }
    }

    // 2. Codex: 复用 rollout_files + codex_file（带 mtime 缓存）+ codex_names
    if let Some(dir) = codex_dir {
        let mut files = Vec::new();
        rollout_files(&dir.join("sessions"), 4, &mut files);
        let names = if files.is_empty() { HashMap::new() } else { codex_names(dir) };
        for path in &files {
            if let Some(mut sess) = codex_file(path) {
                if let Some(name) = names.get(&sess.session_id) {
                    sess.title = short(name);
                }
                all.push(sess);
            }
        }
    }

    // 3. Google Antigravity (`agy`): 读取 ~/.gemini/antigravity-cli/conversation_summaries.db 全表
    if let Some(home) = home {
        let gemini_home = std::env::var_os("GEMINI_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".gemini"));
        let cli_dir = gemini_home.join("antigravity-cli");
        let summary_db = cli_dir.join("conversation_summaries.db");
        if summary_db.is_file() {
            let rows = match tokio::runtime::Handle::try_current() {
                Ok(handle) => {
                    tokio::task::block_in_place(|| handle.block_on(read_antigravity_summary_rows(&summary_db)))
                }
                Err(_) => tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map(|rt| rt.block_on(read_antigravity_summary_rows(&summary_db)))
                    .unwrap_or_default(),
            };
            let conv_dir = cli_dir.join("conversations");
            for (session_id, raw_title, uris_json) in rows {
                let uris: Vec<String> = serde_json::from_str(&uris_json).unwrap_or_default();
                let cwd = uris.iter().find_map(|u| parse_file_uri_path(u)).map(|p| p.to_string_lossy().into_owned());
                let db_file = conv_dir.join(format!("{session_id}.db"));
                let updated_ms = if db_file.is_file() { mtime(&db_file) } else { mtime(&summary_db) };
                let title = if raw_title.trim().is_empty() {
                    format!("Antigravity session {}", &session_id[..session_id.len().min(8)])
                } else {
                    short(&raw_title)
                };
                all.push(ExternalSession {
                    provider: "antigravity".to_owned(),
                    session_id,
                    title,
                    cwd,
                    updated_ms,
                    in_use: false,
                });
            }
        }

        // 4. Gemini CLI: 读取 ~/.gemini/projects.json 全量项目
        let projects_file = home.join(".gemini").join("projects.json");
        if let Ok(raw) = std::fs::read_to_string(&projects_file)
            && let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw)
            && let Some(projects_obj) = val.get("projects").and_then(|p| p.as_object()).or_else(|| val.as_object())
        {
            let tmp_dir = home.join(".gemini").join("tmp");
            for (proj_path_str, slug_val) in projects_obj {
                let Some(slug) = slug_val.as_str() else { continue };
                let chats_dir = tmp_dir.join(slug).join("chats");
                let Ok(entries) = std::fs::read_dir(&chats_dir) else { continue };
                for entry in entries.flatten() {
                    let path = entry.path();
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !name.starts_with("session-") || !name.ends_with(".json") {
                        continue;
                    }
                    let Ok(text) = std::fs::read_to_string(&path) else { continue };
                    let Ok(doc) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
                    let session_id = doc
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .map(str::to_owned)
                        .unwrap_or_else(|| name.trim_end_matches(".json").to_owned());
                    let first_msg = doc
                        .get("messages")
                        .and_then(|m| m.as_array())
                        .and_then(|arr| {
                            arr.iter().find_map(|msg| {
                                if msg.get("type").and_then(|v| v.as_str()) != Some("user") {
                                    return None;
                                }
                                msg.get("content").and_then(|c| c.as_str()).map(short)
                            })
                        })
                        .filter(|t| !t.is_empty())
                        .unwrap_or_else(|| format!("Gemini session {}", &session_id[..session_id.len().min(8)]));
                    all.push(ExternalSession {
                        provider: "gemini".to_owned(),
                        session_id,
                        title: first_msg,
                        cwd: Some(proj_path_str.clone()),
                        updated_ms: mtime(&path),
                        in_use: false,
                    });
                }
            }
        }
    }

    // 5. GitHub Copilot: 遍历 ~/.copilot/session-state/<id>
    if let Some(dir) = copilot_dir {
        let state_dir = dir.join("session-state");
        if let Ok(entries) = std::fs::read_dir(&state_dir) {
            let vscode_titles = vscode_copilot_titles(home);
            for entry in entries.flatten() {
                let sdir = entry.path();
                if !sdir.is_dir() {
                    continue;
                }
                let events = sdir.join("events.jsonl");
                if !events.is_file() {
                    continue;
                }
                let Some(metadata) = copilot_metadata(&sdir.join("workspace.yaml")) else {
                    continue;
                };
                let session_id =
                    metadata.get("id").cloned().unwrap_or_else(|| entry.file_name().to_string_lossy().into_owned());
                let cwd = metadata
                    .get("cwd")
                    .cloned()
                    .or_else(|| metadata.get("git_root").cloned())
                    .filter(|c| !c.is_empty());
                let raw_name = metadata.get("name").map(String::as_str).map(str::trim).filter(|n| !n.is_empty());
                let cli_user_named = metadata.get("user_named").is_some_and(|v| v == "true")
                    && raw_name.is_some_and(|n| !n.eq_ignore_ascii_case("new session"));
                let mut title = raw_name
                    .map(short)
                    .or_else(|| copilot_prompt(&events))
                    .unwrap_or_else(|| format!("Copilot session {}", &session_id[..session_id.len().min(8)]));
                if !cli_user_named && let Some(vtitle) = vscode_titles.get(&session_id) {
                    title = short(vtitle);
                }
                all.push(ExternalSession {
                    provider: "copilot".to_owned(),
                    session_id,
                    title,
                    cwd,
                    updated_ms: mtime(&events),
                    in_use: copilot_session_in_use(&sdir),
                });
            }
        }
    }

    // 6. 对齐 Codeg 18+ CLI 解析器生态：OpenCode (SQLite+JSON), Cursor, Cline, Kimi, Qoder,
    //    DeepSeek, Grok, Hermes, CodeBuddy, Kiro, OpenClaw, Pi, Goose, Vibe, Auggie
    if let Some(home) = home {
        scan_opencode_sessions(home, &mut all);
        scan_extra_filesystem_clis(home, &mut all);
    }

    all.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
    all
}

/// 扫描 OpenCode 会话（~/.local/share/opencode/opencode.db + 旧版 storage/session JSON）。
fn scan_opencode_sessions(home: &Path, all: &mut Vec<ExternalSession>) {
    let base = home.join(".local").join("share").join("opencode");
    let db = base.join("opencode.db");
    if db.is_file() {
        let rows = match tokio::runtime::Handle::try_current() {
            Ok(h) => tokio::task::block_in_place(|| h.block_on(read_opencode_rows(&db))),
            Err(_) => tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map(|rt| rt.block_on(read_opencode_rows(&db)))
                .unwrap_or_default(),
        };
        for (session_id, title, cwd, updated_ms) in rows {
            all.push(ExternalSession {
                provider: "opencode".to_owned(),
                session_id,
                title: short(&title),
                cwd: cwd.filter(|s| !s.trim().is_empty()),
                updated_ms,
                in_use: false,
            });
        }
    }
    // The database is authoritative; the legacy storage JSON files often still hold the
    // same sessions. Keep one row per session id, preferring the database copy.
    let start = all.len();
    scan_json_dir_provider(&base.join("storage").join("session"), "opencode", 3, all);
    let mut seen: HashSet<String> =
        all[..start].iter().filter(|s| s.provider == "opencode").map(|s| s.session_id.clone()).collect();
    let legacy: Vec<ExternalSession> = all.drain(start..).collect();
    for session in legacy {
        if seen.insert(session.session_id.clone()) {
            all.push(session);
        }
    }
}

async fn read_opencode_rows(db_path: &Path) -> Vec<(String, String, Option<String>, f64)> {
    use sqlx::{Connection, Row, sqlite::SqliteConnectOptions};
    let options = SqliteConnectOptions::new()
        .filename(db_path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(std::time::Duration::from_millis(120));
    let Ok(mut conn) = sqlx::SqliteConnection::connect_with(&options).await else {
        return Vec::new();
    };
    let rows = sqlx::query(
        "SELECT id, COALESCE(NULLIF(trim(title), ''), id), directory, COALESCE(time_updated, 0) FROM session ORDER BY COALESCE(time_updated, 0) DESC LIMIT 200",
    )
    .fetch_all(&mut conn)
    .await
    .unwrap_or_default();
    let _ = conn.close().await;
    rows.into_iter()
        .filter_map(|r| {
            Some((
                r.try_get::<String, _>(0).ok()?,
                r.try_get::<String, _>(1).unwrap_or_default(),
                r.try_get::<Option<String>, _>(2).ok().flatten(),
                r.try_get::<f64, _>(3).unwrap_or(0.0),
            ))
        })
        .collect()
}

/// 统一扫描基于本地 JSON / JSONL 存储的历史 CLI 会话（表驱动 14 个 CLI，避免重复逻辑）。
fn scan_extra_filesystem_clis(home: &Path, all: &mut Vec<ExternalSession>) {
    const EXTRA_CLIS: &[(&str, &[&str], usize)] = &[
        ("cursor", &[".cursor/chats"], 3),
        ("cline", &[".cline/data/tasks"], 2),
        ("kimi-code", &[".kimi/sessions"], 3),
        ("qoder", &[".qoder/projects", ".qoder/sessions"], 3),
        ("deepseek-harness", &[".deepseek/sessions"], 2),
        ("grok-build", &[".grok/sessions", ".xai/sessions"], 2),
        ("hermes", &[".hermes/sessions"], 2),
        ("codebuddy-code", &[".codebuddy/projects", ".codebuddy/sessions"], 3),
        ("kiro", &[".kiro/sessions"], 2),
        ("openclaw", &[".openclaw/agents", ".openclaw/sessions"], 4),
        ("pi-acp", &[".pi/sessions"], 2),
        ("goose", &[".local/share/goose/sessions"], 2),
        ("vibe", &[".vibe/sessions"], 2),
        ("auggie", &[".augment/sessions"], 2),
    ];
    for &(provider, rel_dirs, depth) in EXTRA_CLIS {
        for rel in rel_dirs {
            let mut dir = home.to_path_buf();
            for seg in rel.split('/') {
                dir.push(seg);
            }
            if dir.is_dir() {
                scan_json_dir_provider(&dir, provider, depth, all);
            }
        }
    }
}

fn scan_json_dir_provider(dir: &Path, provider: &str, depth: usize, all: &mut Vec<ExternalSession>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if depth > 0 {
                scan_json_dir_provider(&path, provider, depth - 1, all);
            }
            continue;
        }
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or_default();
        if !matches!(ext, "json" | "jsonl") {
            continue;
        }
        let Some(sess) = parse_generic_session_file(&path, provider) else {
            continue;
        };
        all.push(sess);
    }
}

fn parse_generic_session_file(path: &Path, provider: &str) -> Option<ExternalSession> {
    let file = std::fs::File::open(path).ok()?;
    let mut head_bytes = Vec::new();
    std::io::BufReader::new(file).take(16 * 1024).read_to_end(&mut head_bytes).ok()?;
    // Truncating at 16 KB can split a multi-byte character; lossy decoding keeps the whole
    // file readable instead of silently dropping a Chinese/emoji session.
    let head = String::from_utf8_lossy(&head_bytes);
    let fallback_id = path.file_stem()?.to_string_lossy().into_owned();
    let first_json = serde_json::from_str::<serde_json::Value>(&head)
        .ok()
        .or_else(|| head.lines().find_map(|l| serde_json::from_str::<serde_json::Value>(l.trim()).ok()));
    let session_id = first_json
        .as_ref()
        .and_then(|v| v.get("sessionId").or_else(|| v.get("session_id")).or_else(|| v.get("id")))
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| fallback_id.clone());
    let title = first_json
        .as_ref()
        .and_then(|v| v.get("title").or_else(|| v.get("name")).or_else(|| v.get("summary")))
        .and_then(serde_json::Value::as_str)
        .map(short)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            let short_id: String = session_id.chars().take(8).collect();
            format!("{provider} session {short_id}")
        });
    let cwd = first_json
        .as_ref()
        .and_then(|v| v.get("cwd").or_else(|| v.get("directory")).or_else(|| v.get("projectPath")))
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned);
    Some(ExternalSession {
        provider: provider.to_owned(),
        session_id,
        title,
        cwd,
        updated_ms: mtime(path),
        in_use: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn write(path: &Path, lines: &[serde_json::Value]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut f = std::fs::File::create(path).unwrap();
        for line in lines {
            writeln!(f, "{line}").unwrap();
        }
    }

    fn claude_user(uuid: &str, text: &str) -> serde_json::Value {
        json!({"type": "user", "uuid": uuid, "parentUuid": null,
            "message": {"role": "user", "content": text}, "cwd": "/work/app"})
    }

    #[test]
    fn generic_session_fallback_title_handles_non_ascii_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("重构登录流程.json");
        std::fs::write(&path, r#"{"sessionId":"重构登录流程会话"}"#).unwrap();
        let session = parse_generic_session_file(&path, "opencode").expect("a readable session");
        // Slicing the old byte index panicked in the middle of a CJK character.
        assert_eq!(session.title, "opencode session 重构登录流程会话");
    }

    #[test]
    fn lists_claude_transcripts_with_titles() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            &tmp.path().join("projects/-work-app/abc123.jsonl"),
            &[
                claude_user("u1", "fix the login bug"),
                json!({"type": "assistant", "uuid": "a1", "parentUuid": "u1",
                    "message": {"role": "assistant", "content": []}}),
                json!({"type": "ai-title", "aiTitle": "Login fix"}),
            ],
        );
        write(&tmp.path().join("projects/-work-app/empty.jsonl"), &[]);
        let sessions = claude_sessions(tmp.path(), Path::new("/work/app"));
        assert_eq!(sessions.len(), 1);
        let s = &sessions[0];
        assert_eq!((s.provider.as_str(), s.session_id.as_str()), ("claude", "abc123"));
        assert_eq!(s.title, "Login fix");
        assert_eq!(s.cwd.as_deref(), Some("/work/app"));
        assert!(s.updated_ms > 0.0);
    }

    #[test]
    fn claude_title_falls_back_to_the_first_prompt() {
        let tmp = tempfile::tempdir().unwrap();
        write(&tmp.path().join("projects/-work-app/def456.jsonl"), &[claude_user("u1", "hello there")]);
        let sessions = claude_sessions(tmp.path(), Path::new("/work/app"));
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].title, "hello there");
    }

    #[test]
    fn codex_meta_accepts_current_and_legacy_shapes() {
        let meta = json!({"id": "thread-1", "cwd": "/work/app"});
        for line in [
            json!({"type": "session_meta", "payload": meta}),
            json!({"payload": {"type": "session_meta", "payload": meta}}),
            json!({"type": "session_meta", "id": "thread-1", "cwd": "/work/app"}),
        ] {
            assert_eq!(codex_meta(&line), Some(("thread-1".to_owned(), Some("/work/app".to_owned()))));
        }
    }

    #[test]
    fn lists_codex_rollouts_with_meta() {
        let tmp = tempfile::tempdir().unwrap();
        write(
            &tmp.path().join("sessions/2026/01/02/rollout-01.jsonl"),
            &[
                json!({"timestamp": "t", "type": "session_meta",
                    "payload": {"id": "thread-1", "cwd": "/work/app"}}),
                json!({"timestamp": "t", "type": "event_msg",
                    "payload": {"type": "user_message", "message": "add tests"}}),
            ],
        );
        write(&tmp.path().join("sessions/notes.jsonl"), &[json!({"nope": true})]);
        let sessions = codex_sessions(tmp.path(), Path::new("/work"));
        assert_eq!(sessions.len(), 1);
        let s = &sessions[0];
        assert_eq!((s.provider.as_str(), s.session_id.as_str()), ("codex", "thread-1"));
        assert_eq!(s.title, "add tests");
        assert_eq!(s.cwd.as_deref(), Some("/work/app"));

        write(
            &tmp.path().join("session_index.jsonl"),
            &[
                json!({"id": "thread-1", "thread_name": "Add tests", "updated_at": "t1"}),
                json!({"id": "thread-2", "thread_name": "Other", "updated_at": "t1"}),
                json!({"id": "thread-1", "thread_name": "Add parser tests", "updated_at": "t2"}),
            ],
        );
        assert_eq!(codex_sessions(tmp.path(), Path::new("/work"))[0].title, "Add parser tests");
    }

    #[test]
    fn missing_directories_list_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(claude_sessions(&tmp.path().join("nope"), Path::new("/work")).is_empty());
        assert!(codex_sessions(&tmp.path().join("nope"), Path::new("/work")).is_empty());
        assert!(copilot_sessions(&tmp.path().join("nope"), None, Path::new("/work")).is_empty());
    }

    fn exec_sqlite(path: &Path, sql: &'static str) {
        use sqlx::Connection;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let options = sqlx::sqlite::SqliteConnectOptions::new().filename(path).create_if_missing(true);
            let mut conn = sqlx::SqliteConnection::connect_with(&options).await.unwrap();
            sqlx::raw_sql(sql).execute(&mut conn).await.unwrap();
            conn.close().await.unwrap();
        });
    }

    #[test]
    fn lists_copilot_sessions_with_names_block_scalars_vscode_titles_and_prompt_fallbacks() {
        let tmp = tempfile::tempdir().unwrap();
        let copilot_home = tmp.path().join(".copilot");
        let session = copilot_home.join("session-state/copilot-1");
        write(
            &session.join("events.jsonl"),
            &[
                json!({"type": "session.start", "data": {}}),
                json!({"type": "user.message", "data": {"content": "fix the parser"}}),
            ],
        );
        std::fs::write(
            session.join("workspace.yaml"),
            "id: copilot-1\ncwd: /work/app/api\nname: \"Fix parser\\nand tests\"\n",
        )
        .unwrap();

        let block_scalar = copilot_home.join("session-state/copilot-block");
        write(&block_scalar.join("events.jsonl"), &[json!({"type": "session.start", "data": {}})]);
        std::fs::write(
            block_scalar.join("workspace.yaml"),
            "id: copilot-block\ncwd: /work/app\nname: |-\n  check why excalidraw font\n  is not displayed\nuser_named: false\n",
        )
        .unwrap();

        let vscode_renamed = copilot_home.join("session-state/copilot-vscode");
        write(
            &vscode_renamed.join("events.jsonl"),
            &[json!({"type": "user.message", "data": {"content": "create a branch deng/session add Create Session"}})],
        );
        std::fs::write(
            vscode_renamed.join("workspace.yaml"),
            "id: copilot-vscode\ncwd: /work/app\nclient_name: vscode-agent-host\nname: create a branch deng/session add Create Session\nuser_named: false\n",
        )
        .unwrap();

        let vscode_placeholder = copilot_home.join("session-state/copilot-placeholder");
        write(&vscode_placeholder.join("events.jsonl"), &[json!({"type": "session.start", "data": {}})]);
        std::fs::write(
            vscode_placeholder.join("workspace.yaml"),
            "id: copilot-placeholder\ncwd: /work/app\nname: Greeting exchange\nuser_named: false\n",
        )
        .unwrap();

        let unnamed = copilot_home.join("session-state/copilot-2");
        write(
            &unnamed.join("events.jsonl"),
            &[json!({"type": "user.message", "data": {"content": "add a regression test"}})],
        );
        std::fs::write(unnamed.join("workspace.yaml"), "id: copilot-2\ncwd: /work/app\n").unwrap();
        // A live holder marks the session in use; a lock left by a process that exited does not.
        std::fs::write(session.join(format!("inuse.{}.lock", std::process::id())), "").unwrap();
        std::fs::write(unnamed.join("inuse.2147483646.lock"), "").unwrap();

        let empty = copilot_home.join("session-state/copilot-empty");
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::write(empty.join("workspace.yaml"), "id: copilot-empty\ncwd: /work/app\n").unwrap();

        let other = copilot_home.join("session-state/copilot-other");
        write(
            &other.join("events.jsonl"),
            &[json!({"type": "user.message", "data": {"content": "unrelated project"}})],
        );
        std::fs::write(other.join("workspace.yaml"), "id: copilot-other\ncwd: /other\n").unwrap();

        exec_sqlite(
            &tmp.path().join(".config/Code/User/globalStorage/agent-host.db"),
            "CREATE TABLE sessions_v2 (session_uri TEXT PRIMARY KEY, payload TEXT, modified_time INTEGER);
             CREATE TABLE session_chat_state (session_uri TEXT, chat_uri TEXT, title TEXT, title_source TEXT);
             CREATE TABLE chats_v2 (chat_uri TEXT PRIMARY KEY, owner_session_uri TEXT, chat_order INTEGER, provider_data TEXT, metadata TEXT, tombstoned INTEGER);
             INSERT INTO sessions_v2 VALUES ('copilotcli:/vs1', '{}', 100);
             INSERT INTO chats_v2 VALUES ('chat:/vs1', 'copilotcli:/vs1', 0, '{\"sdkSessionId\":\"copilot-vscode\"}', '{\"data\":{\"summary\":\"Session\",\"titleSource\":\"user\"}}', 0);
             INSERT INTO sessions_v2 VALUES ('copilotcli:/vs2', '{}', 100);
             INSERT INTO chats_v2 VALUES ('chat:/vs2', 'copilotcli:/vs2', 0, '{\"sdkSessionId\":\"copilot-placeholder\"}', '{\"data\":{\"summary\":\"New session\",\"titleSource\":\"auto\"}}', 0);",
        );

        let sessions = copilot_sessions(&copilot_home, Some(tmp.path()), Path::new("/work"));
        assert_eq!(sessions.len(), 5);
        let mut by_id: HashMap<_, _> = sessions.into_iter().map(|s| (s.session_id.clone(), s)).collect();
        let named = by_id.remove("copilot-1").unwrap();
        assert_eq!((named.provider.as_str(), named.title.as_str()), ("copilot", "Fix parser and tests"));
        assert_eq!(named.cwd.as_deref(), Some("/work/app/api"));
        assert!(named.in_use);
        assert_eq!(by_id.remove("copilot-block").unwrap().title, "check why excalidraw font is not displayed");
        assert_eq!(by_id.remove("copilot-vscode").unwrap().title, "Session");
        assert_eq!(by_id.remove("copilot-placeholder").unwrap().title, "Greeting exchange");
        let unnamed = by_id.remove("copilot-2").unwrap();
        assert_eq!(unnamed.title, "add a regression test");
        assert!(!unnamed.in_use);
    }

    #[test]
    fn only_sessions_of_the_project_are_listed() {
        let tmp = tempfile::tempdir().unwrap();
        let user = |cwd: &str| {
            json!({"type": "user", "uuid": "u1", "parentUuid": null,
                "message": {"role": "user", "content": "hi"}, "cwd": cwd})
        };
        write(&tmp.path().join("projects/-work-app/in-root.jsonl"), &[user("/work/app")]);
        write(&tmp.path().join("projects/-work-app-web/below.jsonl"), &[user("/work/app/web")]);
        // `/work/app-old` escapes like a folder below `/work/app`; its transcript says otherwise.
        write(&tmp.path().join("projects/-work-app-old/sibling.jsonl"), &[user("/work/app-old")]);
        write(&tmp.path().join("projects/-other/elsewhere.jsonl"), &[user("/other")]);
        let mut ids: Vec<String> =
            claude_sessions(tmp.path(), Path::new("/work/app")).into_iter().map(|s| s.session_id).collect();
        ids.sort();
        assert_eq!(ids, ["below", "in-root"]);

        let rollout = |name: &str, cwd: &str| {
            write(
                &tmp.path().join(format!("codex/sessions/2026/01/02/{name}.jsonl")),
                &[json!({"payload": {"type": "session_meta", "payload": {"id": name, "cwd": cwd}}})],
            )
        };
        rollout("mine", "/work/app/api");
        rollout("theirs", "/other");
        let codex: Vec<String> = codex_sessions(&tmp.path().join("codex"), Path::new("/work/app"))
            .into_iter()
            .map(|s| s.session_id)
            .collect();
        assert_eq!(codex, ["mine"]);
    }
}
