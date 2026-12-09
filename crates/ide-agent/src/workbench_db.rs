//! 锐唐阁工作台本地 SQLite 会话索引库（对齐 Codeg 架构）。
//!
//! 将扫描或导入的历史会话持久化到 `<config_dir>/tangworks-sessions.db`，
//! 侧边栏加载时仅做一次毫秒级 SQLite 查询，不再每次启动遍历 `~/.claude` / `~/.codex` / `~/.copilot` 磁盘目录；
//! 外部 CLI 目录仅在用户主动点击「导入历史会话 / 刷新扫描」时按需扫描并同步写入 SQLite。

use crate::{ExternalSession, QuickMessage, SessionSearchHit};
use sqlx::{Connection, Row, sqlite::SqliteConnectOptions};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const DB_FILE: &str = "tangworks-sessions.db";
/// Databases whose schema has been initialized in this process. DDL and the FTS backfill
/// must not run on every 1.2s live-index write.
static SCHEMA_READY: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

const SCHEMA_SQL: &str = "\
CREATE TABLE IF NOT EXISTS workbench_sessions (
    root_key     TEXT NOT NULL,
    provider     TEXT NOT NULL,
    session_id   TEXT NOT NULL,
    title        TEXT NOT NULL,
    cwd          TEXT,
    updated_ms   REAL NOT NULL,
    in_use       INTEGER NOT NULL DEFAULT 0,
    deleted_ms   REAL,
    tags_json    TEXT NOT NULL DEFAULT '[]',
    summary_text TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (root_key, provider, session_id)
);
CREATE INDEX IF NOT EXISTS idx_workbench_sessions_root
    ON workbench_sessions (root_key, updated_ms DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS workbench_sessions_fts USING fts5(
    provider,
    session_id,
    title,
    cwd,
    summary_text,
    tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS quick_messages (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    content    TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
);
";

async fn ensure_schema(conn: &mut sqlx::SqliteConnection) -> Result<(), String> {
    sqlx::raw_sql(SCHEMA_SQL).execute(&mut *conn).await.map_err(|e| format!("init workbench schema: {e}"))?;
    // 对存量库安全补齐新增列（幂等忽略已存在错误）
    for col in [
        "ALTER TABLE workbench_sessions ADD COLUMN deleted_ms REAL",
        "ALTER TABLE workbench_sessions ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'",
        "ALTER TABLE workbench_sessions ADD COLUMN summary_text TEXT NOT NULL DEFAULT ''",
    ] {
        let _ = sqlx::raw_sql(col).execute(&mut *conn).await;
    }
    // Older databases created before FTS5 existed have rows but no index. Backfill once per
    // store: `user_version` keeps the full-table scan out of every search's open.
    let version = sqlx::query_scalar::<_, i64>("PRAGMA user_version").fetch_one(&mut *conn).await.unwrap_or(0);
    if version < 1 {
        let backfilled = sqlx::raw_sql(
            "INSERT INTO workbench_sessions_fts (provider, session_id, title, cwd, summary_text) \
             SELECT ws.provider, ws.session_id, MAX(ws.title), MAX(COALESCE(ws.cwd, '')), MAX(ws.summary_text) \
             FROM workbench_sessions ws \
             WHERE NOT EXISTS ( \
               SELECT 1 FROM workbench_sessions_fts f WHERE f.provider = ws.provider AND f.session_id = ws.session_id \
             ) \
             GROUP BY ws.provider, ws.session_id",
        )
        .execute(&mut *conn)
        .await;
        if backfilled.is_ok() {
            let _ = sqlx::raw_sql("PRAGMA user_version = 1").execute(&mut *conn).await;
        }
    }
    Ok(())
}

async fn open_rw(config_dir: &Path) -> Result<sqlx::SqliteConnection, String> {
    let _ = std::fs::create_dir_all(config_dir);
    let path = db_path(config_dir);
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true)
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
        .synchronous(sqlx::sqlite::SqliteSynchronous::Normal)
        .busy_timeout(Duration::from_millis(1000));
    let mut conn = sqlx::SqliteConnection::connect_with(&options)
        .await
        .map_err(|e| format!("open workbench sessions sqlite: {e}"))?;
    let ready = SCHEMA_READY.get_or_init(|| Mutex::new(HashSet::new()));
    let initialized = ready.lock().map(|set| set.contains(&path)).unwrap_or(false)
        && std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 0);
    if !initialized {
        ensure_schema(&mut conn).await?;
        if let Ok(mut set) = ready.lock() {
            set.insert(path);
        }
    }
    Ok(conn)
}

fn db_path(config_dir: &Path) -> PathBuf {
    config_dir.join(DB_FILE)
}

/// 统一路径主键（消除 Windows `\\?\` 前缀与大小写/斜杠差异）
fn root_key(path: &Path) -> String {
    let canon = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = canon.to_string_lossy().replace('\\', "/");
    let trimmed = s.trim_end_matches('/');
    if cfg!(windows) { trimmed.to_lowercase() } else { trimmed.to_owned() }
}

/// 从本地 SQLite 毫秒级读取指定工作台项目/Worktree 列表对应的历史会话（不扫描外部磁盘）。
pub async fn load_sessions_for_roots(config_dir: &Path, roots: &[PathBuf]) -> HashMap<PathBuf, Vec<ExternalSession>> {
    let mut out: HashMap<PathBuf, Vec<ExternalSession>> = HashMap::new();
    if roots.is_empty() {
        return out;
    }
    let path = db_path(config_dir);
    if !path.is_file() {
        return out;
    }

    // 建立 root_key -> 原始 PathBuf 列表的映射，方便单次查询按需分发
    let mut key_to_roots: HashMap<String, Vec<PathBuf>> = HashMap::new();
    for r in roots {
        key_to_roots.entry(root_key(r)).or_default().push(r.clone());
    }

    let options = SqliteConnectOptions::new()
        .filename(&path)
        .read_only(true)
        .create_if_missing(false)
        .busy_timeout(Duration::from_millis(200));
    let Ok(mut conn) = sqlx::SqliteConnection::connect_with(&options).await else {
        return out;
    };

    let rows = sqlx::query(
        "SELECT root_key, provider, session_id, title, cwd, updated_ms, in_use \
         FROM workbench_sessions \
         ORDER BY updated_ms DESC",
    )
    .fetch_all(&mut conn)
    .await
    .unwrap_or_default();
    let _ = conn.close().await;

    for row in rows {
        let Ok(rk) = row.try_get::<String, _>(0) else {
            continue;
        };
        let Some(matched_roots) = key_to_roots.get(&rk) else {
            continue;
        };
        let session = ExternalSession {
            provider: row.try_get::<String, _>(1).unwrap_or_default(),
            session_id: row.try_get::<String, _>(2).unwrap_or_default(),
            title: row.try_get::<String, _>(3).unwrap_or_default(),
            cwd: row.try_get::<Option<String>, _>(4).ok().flatten(),
            updated_ms: row.try_get::<f64, _>(5).unwrap_or(0.0),
            in_use: row.try_get::<i64, _>(6).unwrap_or(0) != 0,
        };
        for target in matched_roots {
            out.entry(target.clone()).or_default().push(session.clone());
        }
    }
    out
}

/// 将按需扫描到的外部历史会话批量写入（Upsert）本地 SQLite 数据库。
pub async fn save_sessions_for_roots(
    config_dir: &Path,
    sessions_by_root: &HashMap<PathBuf, Vec<ExternalSession>>,
) -> Result<(), String> {
    if sessions_by_root.is_empty() {
        return Ok(());
    }
    let mut conn = open_rw(config_dir).await?;

    let mut tx = conn.begin().await.map_err(|e| format!("begin workbench sessions tx: {e}"))?;

    for (root, list) in sessions_by_root {
        let rk = root_key(root);
        for s in list {
            sqlx::query(
                "INSERT INTO workbench_sessions (root_key, provider, session_id, title, cwd, updated_ms, in_use) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
                 ON CONFLICT(root_key, provider, session_id) DO UPDATE SET \
                   title = excluded.title, \
                   cwd = excluded.cwd, \
                   updated_ms = excluded.updated_ms, \
                   in_use = excluded.in_use",
            )
            .bind(&rk)
            .bind(&s.provider)
            .bind(&s.session_id)
            .bind(&s.title)
            .bind(&s.cwd)
            .bind(s.updated_ms)
            .bind(if s.in_use { 1_i64 } else { 0_i64 })
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("upsert workbench session: {e}"))?;

            let _ = sqlx::query("DELETE FROM workbench_sessions_fts WHERE provider = ?1 AND session_id = ?2")
                .bind(&s.provider)
                .bind(&s.session_id)
                .execute(&mut *tx)
                .await;
            // Rebuild from the main row so a rescan does not wipe a body summary indexed
            // by the live session watcher or a previous import.
            let _ = sqlx::query(
                "INSERT INTO workbench_sessions_fts (provider, session_id, title, cwd, summary_text) \
                 SELECT provider, session_id, title, COALESCE(cwd, ''), summary_text \
                 FROM workbench_sessions WHERE root_key = ?1 AND provider = ?2 AND session_id = ?3",
            )
            .bind(&rk)
            .bind(&s.provider)
            .bind(&s.session_id)
            .execute(&mut *tx)
            .await;
        }
    }

    tx.commit().await.map_err(|e| format!("commit workbench sessions tx: {e}"))?;
    let _ = conn.close().await;
    Ok(())
}

/// 将内存会话摘要/正文索引入本地 SQLite FTS5 表，支撑跨项目 `⌘K` 全文秒级检索。
pub async fn index_session_summary(
    config_dir: &Path,
    root: &Path,
    provider: &str,
    session_id: &str,
    title: &str,
    cwd: Option<&str>,
    updated_ms: f64,
    summary_text: &str,
) -> Result<(), String> {
    let mut conn = open_rw(config_dir).await?;
    let rk = root_key(root);
    // One transaction: a failure between the row upsert and the FTS rebuild must not leave
    // the search index pointing at a session row that was deleted or vice versa.
    let mut tx = conn.begin().await.map_err(|e| format!("begin session summary tx: {e}"))?;
    // A live task can move to another project; its old row must not stay behind as a
    // second search hit with the same provider/session. Keep the current root's row (and
    // therefore its in_use/deleted/tags metadata) and upsert it.
    sqlx::query("DELETE FROM workbench_sessions WHERE provider = ?1 AND session_id = ?2 AND root_key != ?3")
        .bind(provider)
        .bind(session_id)
        .bind(&rk)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("remove stale session rows: {e}"))?;
    sqlx::query(
        "INSERT INTO workbench_sessions (root_key, provider, session_id, title, cwd, updated_ms, in_use, summary_text) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7) \
         ON CONFLICT(root_key, provider, session_id) DO UPDATE SET \
           title = excluded.title, \
           cwd = COALESCE(excluded.cwd, workbench_sessions.cwd), \
           updated_ms = excluded.updated_ms, \
           summary_text = excluded.summary_text",
    )
    .bind(&rk)
    .bind(provider)
    .bind(session_id)
    .bind(title)
    .bind(cwd)
    .bind(updated_ms)
    .bind(summary_text)
    .execute(&mut *tx)
    .await
    .map_err(|e| format!("index session summary: {e}"))?;

    sqlx::query("DELETE FROM workbench_sessions_fts WHERE provider = ?1 AND session_id = ?2")
        .bind(provider)
        .bind(session_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("remove session fts row: {e}"))?;
    sqlx::query(
        "INSERT INTO workbench_sessions_fts (provider, session_id, title, cwd, summary_text) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
    .bind(provider)
    .bind(session_id)
    .bind(title)
    .bind(cwd.unwrap_or(""))
    .bind(summary_text)
    .execute(&mut *tx)
    .await
    .map_err(|e| format!("index session fts row: {e}"))?;
    tx.commit().await.map_err(|e| format!("commit session summary tx: {e}"))?;
    let _ = conn.close().await;
    Ok(())
}

/// Removes a live session's rows when its task is deleted.
pub async fn remove_session_summary(config_dir: &Path, session_id: &str) -> Result<(), String> {
    let mut conn = open_rw(config_dir).await?;
    let mut tx = conn.begin().await.map_err(|e| format!("begin remove session tx: {e}"))?;
    sqlx::query("DELETE FROM workbench_sessions_fts WHERE session_id = ?1")
        .bind(session_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("remove session fts: {e}"))?;
    sqlx::query("DELETE FROM workbench_sessions WHERE session_id = ?1")
        .bind(session_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("remove session row: {e}"))?;
    tx.commit().await.map_err(|e| format!("commit remove session tx: {e}"))?;
    let _ = conn.close().await;
    Ok(())
}

/// 使用 SQLite FTS5 跨项目检索所有历史会话标题与正文片段（若查询含特殊符号则自动回退安全 LIKE）。
pub async fn search_sessions(
    config_dir: &Path,
    query: &str,
    include_deleted: bool,
    limit: usize,
) -> Vec<SessionSearchHit> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let Ok(mut conn) = open_rw(config_dir).await else {
        return Vec::new();
    };
    let cap = (limit.clamp(1, 200)) as i64;
    let fts_query = trimmed
        .split_whitespace()
        .map(|word| format!("\"{}\"*", word.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND ");

    let fts_sql = if include_deleted {
        "WITH one AS ( \
           SELECT provider, session_id, title, cwd, updated_ms, deleted_ms, \
                  ROW_NUMBER() OVER (PARTITION BY provider, session_id ORDER BY (deleted_ms IS NULL) DESC, updated_ms DESC) AS rn \
           FROM workbench_sessions) \
         SELECT one.provider, one.session_id, one.title, snippet(workbench_sessions_fts, 4, '[', ']', '…', 14), one.cwd, one.updated_ms, one.deleted_ms \
         FROM workbench_sessions_fts \
         JOIN one ON one.provider = workbench_sessions_fts.provider AND one.session_id = workbench_sessions_fts.session_id AND one.rn = 1 \
         WHERE workbench_sessions_fts MATCH ?1 \
         ORDER BY one.updated_ms DESC LIMIT ?2"
    } else {
        "WITH one AS ( \
           SELECT provider, session_id, title, cwd, updated_ms, deleted_ms, \
                  ROW_NUMBER() OVER (PARTITION BY provider, session_id ORDER BY (deleted_ms IS NULL) DESC, updated_ms DESC) AS rn \
           FROM workbench_sessions) \
         SELECT one.provider, one.session_id, one.title, snippet(workbench_sessions_fts, 4, '[', ']', '…', 14), one.cwd, one.updated_ms, one.deleted_ms \
         FROM workbench_sessions_fts \
         JOIN one ON one.provider = workbench_sessions_fts.provider AND one.session_id = workbench_sessions_fts.session_id AND one.rn = 1 \
         WHERE workbench_sessions_fts MATCH ?1 AND one.deleted_ms IS NULL \
         ORDER BY one.updated_ms DESC LIMIT ?2"
    };

    // FTS5's unicode61 tokenizer does not split CJK runs, and an exact token hit hides
    // prefix/substring matches. Query both and merge by session instead of using LIKE only
    // when FTS happens to return nothing.
    let fts_rows = sqlx::query(fts_sql).bind(&fts_query).bind(cap * 2).fetch_all(&mut conn).await.unwrap_or_default();
    let like = format!("%{}%", escape_like(trimmed));
    let like_sql = if include_deleted {
        "SELECT provider, session_id, title, substr(summary_text, 1, 160), cwd, updated_ms, deleted_ms \
         FROM workbench_sessions \
         WHERE title LIKE ?1 ESCAPE '\\' OR summary_text LIKE ?1 ESCAPE '\\' OR session_id LIKE ?1 ESCAPE '\\' OR cwd LIKE ?1 ESCAPE '\\' \
         ORDER BY updated_ms DESC LIMIT ?2"
    } else {
        "SELECT provider, session_id, title, substr(summary_text, 1, 160), cwd, updated_ms, deleted_ms \
         FROM workbench_sessions \
         WHERE deleted_ms IS NULL AND (title LIKE ?1 ESCAPE '\\' OR summary_text LIKE ?1 ESCAPE '\\' OR session_id LIKE ?1 ESCAPE '\\' OR cwd LIKE ?1 ESCAPE '\\') \
         ORDER BY updated_ms DESC LIMIT ?2"
    };
    let like_rows = sqlx::query(like_sql).bind(&like).bind(cap * 2).fetch_all(&mut conn).await.unwrap_or_default();
    let _ = conn.close().await;

    let mut hits: Vec<SessionSearchHit> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for row in fts_rows.into_iter().chain(like_rows) {
        let provider = row.try_get::<String, _>(0).unwrap_or_default();
        let session_id = row.try_get::<String, _>(1).unwrap_or_default();
        if !seen.insert((provider.clone(), session_id.clone())) {
            continue;
        }
        hits.push(SessionSearchHit {
            provider,
            session_id,
            title: row.try_get::<String, _>(2).unwrap_or_default(),
            snippet: row.try_get::<String, _>(3).unwrap_or_default(),
            cwd: row.try_get::<Option<String>, _>(4).ok().flatten(),
            updated_ms: row.try_get::<f64, _>(5).unwrap_or(0.0),
            is_live: false,
            deleted_ms: row.try_get::<Option<f64>, _>(6).ok().flatten(),
        });
    }
    hits.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
    hits.truncate(cap as usize);
    hits
}

/// Escapes a user query for a SQL `LIKE ... ESCAPE '\'` pattern.
fn escape_like(value: &str) -> String {
    value.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// 读取全局快捷消息片段列表（按 `sort_order` 排序）。
pub async fn load_quick_messages(config_dir: &Path) -> Result<Vec<QuickMessage>, String> {
    let mut conn = open_rw(config_dir).await?;
    let rows =
        sqlx::query("SELECT id, title, content, sort_order FROM quick_messages ORDER BY sort_order ASC, title ASC")
            .fetch_all(&mut conn)
            .await
            .map_err(|e| format!("load quick messages: {e}"))?;
    let _ = conn.close().await;
    Ok(rows
        .into_iter()
        .map(|row| QuickMessage {
            id: row.try_get(0).unwrap_or_default(),
            title: row.try_get(1).unwrap_or_default(),
            content: row.try_get(2).unwrap_or_default(),
            sort_order: row.try_get(3).unwrap_or(0),
        })
        .collect())
}

/// 全量替换保存快捷消息片段库（支持拖拽排序后批量落盘）。
pub async fn save_quick_messages(config_dir: &Path, items: &[QuickMessage]) -> Result<(), String> {
    let mut conn = open_rw(config_dir).await?;
    let mut tx = conn.begin().await.map_err(|e| format!("begin quick messages tx: {e}"))?;
    sqlx::query("DELETE FROM quick_messages")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("clear quick messages: {e}"))?;
    for (idx, item) in items.iter().enumerate() {
        let title = item.title.trim();
        let content = item.content.trim();
        if title.is_empty() || content.is_empty() {
            continue;
        }
        sqlx::query("INSERT INTO quick_messages (id, title, content, sort_order) VALUES (?1, ?2, ?3, ?4)")
            .bind(&item.id)
            .bind(title)
            .bind(content)
            .bind(idx as i32)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("insert quick message: {e}"))?;
    }
    tx.commit().await.map_err(|e| format!("commit quick messages: {e}"))?;
    let _ = conn.close().await;
    Ok(())
}

/// 软删除 / 恢复已索引的外部 CLI 会话：把 `deleted_ms` 写回 SQLite，
/// 让 `⌘K` 全库检索与前端侧栏对「已删除」状态保持一致（无损可恢复）。
pub async fn set_session_deleted(
    config_dir: &Path,
    provider: &str,
    session_id: &str,
    deleted: bool,
) -> Result<(), String> {
    let mut conn = open_rw(config_dir).await?;
    let deleted_ms: Option<f64> = if deleted {
        Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as f64)
                .unwrap_or(0.0),
        )
    } else {
        None
    };
    sqlx::query("UPDATE workbench_sessions SET deleted_ms = ?1 WHERE provider = ?2 AND session_id = ?3")
        .bind(deleted_ms)
        .bind(provider)
        .bind(session_id)
        .execute(&mut conn)
        .await
        .map_err(|e| format!("set workbench session deleted: {e}"))?;
    let _ = conn.close().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn saves_and_loads_sessions_from_sqlite() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("demo-repo");
        std::fs::create_dir_all(&root).unwrap();

        let mut map = HashMap::new();
        map.insert(
            root.clone(),
            vec![
                ExternalSession {
                    provider: "claude".into(),
                    session_id: "s-1".into(),
                    title: "Fix auth flow".into(),
                    cwd: Some(root.to_string_lossy().into_owned()),
                    updated_ms: 1700000002000.0,
                    in_use: false,
                },
                ExternalSession {
                    provider: "codex".into(),
                    session_id: "s-2".into(),
                    title: "Add sqlite cache".into(),
                    cwd: None,
                    updated_ms: 1700000001000.0,
                    in_use: true,
                },
            ],
        );

        save_sessions_for_roots(dir.path(), &map).await.unwrap();
        let loaded = load_sessions_for_roots(dir.path(), std::slice::from_ref(&root)).await;
        let list = loaded.get(&root).expect("loaded sessions");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].session_id, "s-1");
        assert_eq!(list[0].title, "Fix auth flow");
        assert_eq!(list[1].session_id, "s-2");
        assert!(list[1].in_use);

        // 索引内容并验证 FTS5 跨项目毫秒检索与快捷消息存取
        index_session_summary(
            dir.path(),
            &root,
            "claude",
            "s-1",
            "Fix auth flow",
            Some(&root.to_string_lossy()),
            1700000002000.0,
            "Updated PKCE verifier token rotation handler",
        )
        .await
        .unwrap();
        let hits = search_sessions(dir.path(), "PKCE", false, 10).await;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, "s-1");

        // FTS5's unicode61 tokenizer keeps a whole CJK run as one token; search must still
        // match a substring, and an English prefix must not hide prefix hits.
        assert_eq!(search_sessions(dir.path(), "PKC", false, 10).await.len(), 1);
        index_session_summary(
            dir.path(),
            &root,
            "claude",
            "s-3",
            "中文会话",
            Some(&root.to_string_lossy()),
            1700000003000.0,
            "修复登录流程与待办事项",
        )
        .await
        .unwrap();
        let cjk = search_sessions(dir.path(), "登录", false, 10).await;
        assert_eq!(cjk.len(), 1);
        assert_eq!(cjk[0].session_id, "s-3");

        // 软删除写回 SQLite：默认检索立即隐藏，仍可带「包含已删除」无损打捞并恢复。
        set_session_deleted(dir.path(), "claude", "s-1", true).await.unwrap();
        // A live rebuild must keep the soft-delete flag instead of resetting the row.
        index_session_summary(
            dir.path(),
            &root,
            "claude",
            "s-1",
            "Fix auth flow",
            Some(&root.to_string_lossy()),
            1700000004000.0,
            "Updated PKCE verifier token rotation handler",
        )
        .await
        .unwrap();
        assert!(search_sessions(dir.path(), "PKCE", false, 10).await.is_empty());
        let deleted_hits = search_sessions(dir.path(), "PKCE", true, 10).await;
        assert_eq!(deleted_hits.len(), 1);
        assert!(deleted_hits[0].deleted_ms.is_some());
        set_session_deleted(dir.path(), "claude", "s-1", false).await.unwrap();
        assert_eq!(search_sessions(dir.path(), "PKCE", false, 10).await.len(), 1);

        let quick = vec![QuickMessage {
            id: "qm-1".into(),
            title: "Review PR".into(),
            content: "Please review for regressions".into(),
            sort_order: 0,
        }];
        save_quick_messages(dir.path(), &quick).await.unwrap();
        let loaded_qm = load_quick_messages(dir.path()).await.unwrap();
        assert_eq!(loaded_qm, quick);
    }

    #[tokio::test]
    async fn removes_a_live_session_summary() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        index_session_summary(
            dir.path(),
            &root,
            "claude",
            "live-1",
            "Live task",
            Some(&root.to_string_lossy()),
            1.0,
            "live body fingerprint",
        )
        .await
        .unwrap();
        assert_eq!(search_sessions(dir.path(), "fingerprint", false, 10).await.len(), 1);
        remove_session_summary(dir.path(), "live-1").await.unwrap();
        assert!(search_sessions(dir.path(), "fingerprint", false, 10).await.is_empty());
        let loaded = load_sessions_for_roots(dir.path(), std::slice::from_ref(&root)).await;
        assert_eq!(loaded.get(&root).map_or(0, Vec::len), 0);
    }
}
