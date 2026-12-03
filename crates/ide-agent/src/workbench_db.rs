//! 锐唐阁工作台本地 SQLite 会话索引库（对齐 Codeg 架构）。
//!
//! 将扫描或导入的历史会话持久化到 `<config_dir>/tangworks-sessions.db`，
//! 侧边栏加载时仅做一次毫秒级 SQLite 查询，不再每次启动遍历 `~/.claude` / `~/.codex` / `~/.copilot` 磁盘目录；
//! 外部 CLI 目录仅在用户主动点击「导入历史会话 / 刷新扫描」时按需扫描并同步写入 SQLite。

use crate::ExternalSession;
use sqlx::{Connection, Row, sqlite::SqliteConnectOptions};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DB_FILE: &str = "tangworks-sessions.db";

const SCHEMA_SQL: &str = "\
CREATE TABLE IF NOT EXISTS workbench_sessions (
    root_key    TEXT NOT NULL,
    provider    TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    title       TEXT NOT NULL,
    cwd         TEXT,
    updated_ms  REAL NOT NULL,
    in_use      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (root_key, provider, session_id)
);
CREATE INDEX IF NOT EXISTS idx_workbench_sessions_root
    ON workbench_sessions (root_key, updated_ms DESC);
";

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

    sqlx::raw_sql(SCHEMA_SQL).execute(&mut conn).await.map_err(|e| format!("init workbench sessions schema: {e}"))?;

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
        }
    }

    tx.commit().await.map_err(|e| format!("commit workbench sessions tx: {e}"))?;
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
    }
}
