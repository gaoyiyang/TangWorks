//! Which side of the ACP connection touches the disk and spawns commands.
//!
//! TangWorks can either service ACP's `fs/*` and `terminal/*` channels itself (the IDE mode)
//! or withhold them so the agent uses its own file and shell backends under its own sandbox
//! (the agent mode). Agent mode also hides the collaboration server's delegation tools: a
//! sandboxed agent that cannot read a file itself must not be able to ask a sibling to read it.
//!
//! The switch lives in the agent's environment (`TANGWORKS_ACP_HOST_TOOLS=agent`, with Codeg's
//! `CODEG_ACP_HOST_TOOLS` accepted as a legacy alias), so it travels with the existing agent
//! file and needs no new settings storage.

use ide_jsonrpc::codes;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub(crate) const HOST_TOOLS_ENV: &str = "TANGWORKS_ACP_HOST_TOOLS";
pub(crate) const LEGACY_HOST_TOOLS_ENV: &str = "CODEG_ACP_HOST_TOOLS";
pub(crate) const HOST_TOOLS_AGENT: &str = "agent";
pub(crate) const HOST_TOOLS_DEFAULT: &str = "default";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HostToolsPolicy {
    /// TangWorks advertises and services `fs/*` + `terminal/*` (default, matching Codeg).
    Ide,
    /// TangWorks advertises neither channel and refuses both if called anyway, and also
    /// withholds delegation tools so a sandboxed agent cannot bypass its own sandbox.
    Agent,
}

impl HostToolsPolicy {
    pub(crate) fn from_env(env: &[(String, String)]) -> Self {
        // 大小写不敏感且同名键以后项覆盖前项；`TANGWORKS_ACP_HOST_TOOLS` 优先于 `CODEG_ACP_HOST_TOOLS`
        let find = |name: &str| {
            env.iter().rev().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.trim())
        };
        match find(HOST_TOOLS_ENV).or_else(|| find(LEGACY_HOST_TOOLS_ENV)) {
            Some(v) if v.eq_ignore_ascii_case(HOST_TOOLS_AGENT) => Self::Agent,
            Some("") | Some(HOST_TOOLS_DEFAULT) | Some("ide") | None => Self::Ide,
            Some(v) if v.eq_ignore_ascii_case(HOST_TOOLS_DEFAULT) || v.eq_ignore_ascii_case("ide") => Self::Ide,
            _ => Self::Ide,
        }
    }

    pub(crate) fn hosts_channels(self) -> bool {
        matches!(self, Self::Ide)
    }

    pub(crate) fn agent_mode(self) -> bool {
        matches!(self, Self::Agent)
    }
}

struct Terminal {
    child: Arc<Mutex<Child>>,
    output: Arc<Mutex<Vec<u8>>>,
    truncated: Arc<AtomicBool>,
    exit: Arc<(Mutex<Option<i32>>, Condvar)>,
}

impl Drop for Terminal {
    fn drop(&mut self) {
        // The connection ended (or the terminal was released) with the command still running:
        // never leave a child behind. Because the waiter thread only takes short `try_wait`
        // locks, this kill never deadlocks.
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
        }
    }
}

/// The per-connection `fs/*` + `terminal/*` runtime. Terminals live until released or the
/// connection drops; a failed `terminal/create` leaves no child behind.
#[derive(Default)]
pub(crate) struct Runtime {
    terminals: Mutex<HashMap<String, Terminal>>,
    next: AtomicU64,
}

fn invalid(message: impl Into<String>) -> (i64, String) {
    (codes::INVALID_PARAMS, message.into())
}

fn internal(message: impl Into<String>) -> (i64, String) {
    (codes::INTERNAL_ERROR, message.into())
}

fn resolve_path(cwd: &Path, params: &Value) -> Result<PathBuf, (i64, String)> {
    let raw = params.get("path").and_then(Value::as_str).ok_or_else(|| invalid("path is required"))?;
    let path = PathBuf::from(raw);
    Ok(if path.is_absolute() { path } else { cwd.join(path) })
}

impl Runtime {
    pub(crate) fn read_text_file(&self, cwd: &Path, params: &Value) -> Result<Value, (i64, String)> {
        let path = resolve_path(cwd, params)?;
        let text =
            std::fs::read_to_string(&path).map_err(|e| internal(format!("could not read {}: {e}", path.display())))?;
        let line = params.get("line").and_then(Value::as_u64).unwrap_or(1).max(1) as usize;
        let limit = params.get("limit").and_then(Value::as_u64).map(|n| n as usize);
        let content = match limit {
            None if line == 1 => text,
            _ => text.lines().skip(line - 1).take(limit.unwrap_or(usize::MAX)).collect::<Vec<_>>().join("\n"),
        };
        Ok(json!({ "content": content }))
    }

    pub(crate) fn write_text_file(&self, cwd: &Path, params: &Value) -> Result<Value, (i64, String)> {
        let path = resolve_path(cwd, params)?;
        let content = params.get("content").and_then(Value::as_str).ok_or_else(|| invalid("content is required"))?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| internal(format!("could not create {}: {e}", dir.display())))?;
        }
        std::fs::write(&path, content).map_err(|e| internal(format!("could not write {}: {e}", path.display())))?;
        Ok(json!({}))
    }

    pub(crate) fn create_terminal(&self, cwd: &Path, params: &Value) -> Result<Value, (i64, String)> {
        let command = params.get("command").and_then(Value::as_str).ok_or_else(|| invalid("command is required"))?;
        let mut cmd = Command::new(command);
        if let Some(args) = params.get("args").and_then(Value::as_array) {
            cmd.args(args.iter().filter_map(Value::as_str));
        }
        if let Some(run_cwd) = params.get("cwd").and_then(Value::as_str) {
            let dir = PathBuf::from(run_cwd);
            cmd.current_dir(if dir.is_absolute() { dir } else { cwd.join(dir) });
        } else {
            cmd.current_dir(cwd);
        }
        if let Some(env) = params.get("env").and_then(Value::as_array) {
            for entry in env {
                if let (Some(name), Some(value)) =
                    (entry.get("name").and_then(Value::as_str), entry.get("value").and_then(Value::as_str))
                {
                    cmd.env(name, value);
                }
            }
        }
        ide_core::process::prepare(&mut cmd);
        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| internal(format!("could not start `{command}`: {e}")))?;
        let limit = params
            .get("outputByteLimit")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .filter(|n| *n > 0)
            .unwrap_or(1024 * 1024);
        let output = Arc::new(Mutex::new(Vec::new()));
        let truncated = Arc::new(AtomicBool::new(false));
        for pipe in [
            child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>),
            child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>),
        ]
        .into_iter()
        .flatten()
        {
            let sink = output.clone();
            let full = truncated.clone();
            std::thread::spawn(move || {
                let mut pipe = pipe;
                let mut buf = [0u8; 8192];
                while let Ok(n) = pipe.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    let mut stored = sink.lock().unwrap_or_else(|e| e.into_inner());
                    let room = limit.saturating_sub(stored.len());
                    if room == 0 {
                        full.store(true, Ordering::Release);
                        continue;
                    }
                    stored.extend_from_slice(&buf[..n.min(room)]);
                    if n > room {
                        full.store(true, Ordering::Release);
                    }
                }
            });
        }
        let child = Arc::new(Mutex::new(child));
        let exit = Arc::new((Mutex::new(None), Condvar::new()));
        {
            let child = child.clone();
            let exit = exit.clone();
            std::thread::spawn(move || {
                // 使用短锁 `try_wait()` 轮询，绝不在持锁状态下阻塞 `wait()`，确保 `kill_terminal` /
                // `release_terminal` / `Drop` 永远不会死锁。
                let code = loop {
                    let status = {
                        let mut guard = child.lock().unwrap_or_else(|e| e.into_inner());
                        guard.try_wait()
                    };
                    match status {
                        Ok(Some(s)) => break s.code(),
                        Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                        Err(_) => break None,
                    }
                };
                let (lock, cvar) = &*exit;
                *lock.lock().unwrap_or_else(|e| e.into_inner()) = Some(code.unwrap_or(-1));
                cvar.notify_all();
            });
        }
        let id = format!("tangworks-term-{}", self.next.fetch_add(1, Ordering::Relaxed) + 1);
        self.terminals
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), Terminal { child, output, truncated, exit });
        Ok(json!({ "terminalId": id }))
    }

    fn with_terminal<T>(&self, params: &Value, f: impl FnOnce(&Terminal) -> T) -> Result<T, (i64, String)> {
        let id = params.get("terminalId").and_then(Value::as_str).ok_or_else(|| invalid("terminalId is required"))?;
        let terminals = self.terminals.lock().unwrap_or_else(|e| e.into_inner());
        let terminal = terminals.get(id).ok_or_else(|| invalid(format!("unknown terminal `{id}`")))?;
        Ok(f(terminal))
    }

    pub(crate) fn terminal_output(&self, params: &Value) -> Result<Value, (i64, String)> {
        self.with_terminal(params, |terminal| {
            let output = terminal.output.lock().unwrap_or_else(|e| e.into_inner());
            let text = String::from_utf8_lossy(&output).into_owned();
            let truncated = terminal.truncated.load(Ordering::Acquire);
            drop(output);
            let exit = *terminal.exit.0.lock().unwrap_or_else(|e| e.into_inner());
            let mut value = json!({ "output": text, "truncated": truncated });
            if let Some(code) = exit {
                value["exitStatus"] = json!({ "exitCode": code });
            }
            value
        })
    }

    pub(crate) fn wait_for_exit(&self, params: &Value) -> Result<Value, (i64, String)> {
        // 先克隆 exit Arc 后立刻释放 `self.terminals` 锁，避免阻塞同连接上的其他 terminal/* 请求
        let exit = self.with_terminal(params, |terminal| terminal.exit.clone())?;
        let (lock, cvar) = &*exit;
        let deadline = Instant::now() + Duration::from_secs(600);
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while guard.is_none() {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Err(internal("the command is still running after 10 minutes"));
            };
            let (next, timeout) = cvar.wait_timeout(guard, remaining).unwrap_or_else(|e| e.into_inner());
            guard = next;
            if guard.is_none() && timeout.timed_out() {
                return Err(internal("the command is still running after 10 minutes"));
            }
        }
        Ok(json!({ "exitCode": guard.unwrap_or(-1) }))
    }

    pub(crate) fn kill_terminal(&self, params: &Value) -> Result<Value, (i64, String)> {
        self.with_terminal(params, |terminal| {
            let _ = terminal.child.lock().unwrap_or_else(|e| e.into_inner()).kill();
        })?;
        Ok(json!({}))
    }

    pub(crate) fn release_terminal(&self, params: &Value) -> Result<Value, (i64, String)> {
        let id = params.get("terminalId").and_then(Value::as_str).ok_or_else(|| invalid("terminalId is required"))?;
        let removed = self.terminals.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
        if let Some(terminal) = removed {
            // The agent will not read the output again; stop the child rather than leak it.
            let _ = terminal.child.lock().unwrap_or_else(|e| e.into_inner()).kill();
        }
        Ok(json!({}))
    }
}

/// Serializes a value the way an agent would see it: useful in tests and diagnostics.
#[cfg(test)]
fn _json_text(value: Value) -> String {
    serde_json::to_string_pretty(&value).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(name: &str, value: &str) -> Vec<(String, String)> {
        vec![(name.to_string(), value.to_string())]
    }

    #[test]
    fn policy_resolution() {
        assert_eq!(HostToolsPolicy::from_env(&[]), HostToolsPolicy::Ide);
        assert_eq!(HostToolsPolicy::from_env(&env(HOST_TOOLS_ENV, "agent")), HostToolsPolicy::Agent);
        assert_eq!(HostToolsPolicy::from_env(&env(HOST_TOOLS_ENV, " default ")), HostToolsPolicy::Ide);
        assert_eq!(HostToolsPolicy::from_env(&env(LEGACY_HOST_TOOLS_ENV, "agent")), HostToolsPolicy::Agent);
        assert_eq!(HostToolsPolicy::from_env(&env(HOST_TOOLS_ENV, "typo")), HostToolsPolicy::Ide);
        // `TANGWORKS_ACP_HOST_TOOLS` 优先于 `CODEG_ACP_HOST_TOOLS`，同名键后项覆盖前项
        let mixed = vec![
            (LEGACY_HOST_TOOLS_ENV.to_string(), "agent".to_string()),
            (HOST_TOOLS_ENV.to_string(), "default".to_string()),
        ];
        assert_eq!(HostToolsPolicy::from_env(&mixed), HostToolsPolicy::Ide);
    }

    #[test]
    fn files_round_trip_and_terminals_run() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = Runtime::default();
        runtime.write_text_file(dir.path(), &json!({ "path": "notes.txt", "content": "one\ntwo\nthree" })).unwrap();
        let read = runtime
            .read_text_file(dir.path(), &json!({ "path": dir.path().join("notes.txt"), "line": 2, "limit": 1 }))
            .unwrap();
        assert_eq!(read["content"], "two");

        let shell = if cfg!(windows) { "cmd" } else { "sh" };
        let flag = if cfg!(windows) { "/C" } else { "-c" };
        let created =
            runtime.create_terminal(dir.path(), &json!({ "command": shell, "args": [flag, "echo hello"] })).unwrap();
        let id = created["terminalId"].clone();
        let exit = runtime.wait_for_exit(&json!({ "terminalId": id })).unwrap();
        assert_eq!(exit["exitCode"], 0);
        let output = runtime.terminal_output(&json!({ "terminalId": id })).unwrap();
        assert!(output["output"].as_str().unwrap_or_default().contains("hello"));
        runtime.release_terminal(&json!({ "terminalId": id })).unwrap();
    }
}
