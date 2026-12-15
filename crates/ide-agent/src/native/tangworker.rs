//! TangWorker 原生驱动：通过进程内 ACP v1 `Shim` 桥接独立打包的 `tangworker.mjs`（Pi 引擎）。
//!
//! TangWorker 与宿主之间使用独立的 stdio NDJSON 协议（`type: "request" | "response" | "event"`），
//! 与 ACP 协议完全解耦；本模块在进程内将其翻译为 TangWorks 统一的 ACP 端点，从而零改造成本复用
//! 现有会话时间线、工具权限审批、打断/转向（steer）、回滚（rollback）、分叉（fork）与 MCP 能力。

use super::Shim;
use crate::provider::ProviderSpec;
use ide_jsonrpc::{Handler, Peer, codes};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

/// 编译期嵌入单文件自包含的 `tangworker.mjs`，确保桌面端与远程 `openidea-server` 开箱即用。
const BUNDLE_BYTES: &[u8] = include_bytes!("../../../../tangworker/dist/tangworker.mjs");

/// TangWorker 专属配置与会话目录环境变量（与 `~/.pi` 彻底隔离）。
pub(crate) const HOME_ENV: &str = "TANGWORKER_HOME";

/// 预检/模型目录发现的超时时间。
const DISCOVER_TIMEOUT: Duration = if cfg!(test) { Duration::from_secs(10) } else { Duration::from_secs(20) };

/// 普通控制类请求的超时时间（`session.prompt` 本身不设短超时，跟随整轮对话结束）。
const CONTROL_TIMEOUT: Duration = Duration::from_secs(60);

/// 预会话模型目录发现结果（供 `catalogs.rs` 在新建会话前渲染模型与思考深度选择器）。
pub(crate) struct Discovered {
    pub commands: Vec<Value>,
    pub options: Value,
    pub levels: Vec<(String, Option<Value>)>,
}

/// 将内置的 `tangworker.mjs` 原子落盘至 `<cli_dir>/tangworker/tangworker.mjs`。
/// 若目标文件已存在且字节完全一致则直接复用，避免无谓写盘。
pub(crate) fn materialize_bundle(cli_dir: &Path) -> std::io::Result<PathBuf> {
    let dir = cli_dir.join("tangworker");
    let target = dir.join("tangworker.mjs");
    if let Ok(meta) = fs::metadata(&target)
        && meta.len() == BUNDLE_BYTES.len() as u64
        && let Ok(existing) = fs::read(&target)
        && existing == BUNDLE_BYTES
    {
        return Ok(target);
    }
    fs::create_dir_all(&dir)?;
    let tmp = dir.join(format!("tangworker.mjs.{}.tmp", std::process::id()));
    fs::write(&tmp, BUNDLE_BYTES)?;
    // Windows 下若目标已存在需先尝试替换，确保原子更新不因已存在报错
    if fs::rename(&tmp, &target).is_err() {
        let _ = fs::remove_file(&target);
        fs::rename(&tmp, &target)?;
    }
    Ok(target)
}

/// 解析 TangWorker 专属的 `TANGWORKER_HOME` 路径（优先 `<config_dir>/tangworker`）。
pub(crate) fn home_dir(paths: &crate::AgentPaths) -> PathBuf {
    if let Some(config_dir) = paths.custom_agents_dir.as_deref().and_then(Path::parent) {
        return config_dir.join("tangworker");
    }
    paths.cli_dir.join("tangworker-home")
}

/// 优先查找 TangWorks 托管版 Node.js（并注册进进程兜底 PATH），找不到时回退到系统 PATH 中的 `node`。
pub(crate) fn resolve_node(paths: &crate::AgentPaths) -> Option<PathBuf> {
    if let Some(tools_root) = paths.tools_dir()
        && let Some((managed_node, _managed_npm)) = ide_tools::node::managed_node_executables(&tools_root)
    {
        if let Some(bin_dir) = managed_node.parent() {
            ide_core::tool_path::register_extra_bin_dir(bin_dir.to_path_buf());
        }
        return Some(managed_node);
    }
    let sp = ide_core::tool_path::search_path();
    ide_core::process::find_executable("node", &sp)
}

/// 启动并连接一个 TangWorker 进程，返回客户端侧的进程内 ACP `Peer`。
pub(crate) fn connect(
    spec: &ProviderSpec,
    cwd: &Path,
    client: Arc<dyn Handler>,
    on_stderr: Box<dyn Fn(String) + Send + Sync>,
) -> std::io::Result<Peer> {
    let runtime = tokio::runtime::Handle::current();
    let shim = TangWorkerShim::spawn(spec, cwd, runtime, Arc::from(on_stderr))?;
    Ok(super::serve(shim, client))
}

/// 预会话发现：短生命周期拉起 TangWorker 并调用 `init`，提取全量模型与每模型支持的思考深度。
pub(crate) async fn discover(spec: ProviderSpec, cwd: PathBuf) -> Result<Discovered, String> {
    tokio::time::timeout(DISCOVER_TIMEOUT, async move {
        let launch = tokio::task::spawn_blocking({
            let cwd = cwd.clone();
            move || spec.resolve_for_launch(&cwd)
        })
        .await
        .map_err(|e| e.to_string())?;

        let worker = WorkerClient::spawn(
            &launch.command,
            &launch.args,
            &cwd,
            &launch.env,
            Arc::new(|_| {}),
            Arc::new(|_, _| {}),
            Arc::new(|| {}),
        )
        .map_err(|e| format!("Couldn't start TangWorker (`{}`): {e}", launch.command))?;

        let home = env_value(&launch.env, HOME_ENV);
        let mut init_params = json!({ "cwd": cwd.to_string_lossy() });
        if let Some(home) = home {
            init_params["home"] = json!(home);
        }
        let res = worker.request("init", init_params, Some(CONTROL_TIMEOUT)).await;
        worker.kill();
        let init = res?;

        let models = init.get("models").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut model_options = Vec::with_capacity(models.len());
        let mut levels = Vec::with_capacity(models.len());
        let mut first_levels: Option<Value> = None;

        for m in &models {
            let Some(value) = m.get("value").and_then(Value::as_str) else { continue };
            let name = m.get("name").and_then(Value::as_str).unwrap_or(value);
            let provider = m.get("provider").and_then(Value::as_str).unwrap_or_default();
            // 透传 TangWorker 构造的「供应商名称 · 上下文 · 多模态 · 思考」结构化描述，供前端按供应商树展示
            let description = m.get("description").and_then(Value::as_str).unwrap_or(provider);
            model_options.push(json!({
                "value": value,
                "name": name,
                "description": description,
            }));
            let thinking_levels: Vec<String> = m
                .get("thinkingLevels")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
                .unwrap_or_default();
            let level_opt = if thinking_levels.is_empty() {
                None
            } else {
                // 优先使用模型配置页指定的默认思考挡位，否则在允许挡位中优先 medium 或首项
                let configured_default = m
                    .get("defaultThinkingLevel")
                    .and_then(Value::as_str)
                    .filter(|d| thinking_levels.iter().any(|l| l == d));
                let default_level = if let Some(d) = configured_default {
                    d.to_owned()
                } else if thinking_levels.iter().any(|l| l == "medium") {
                    "medium".to_owned()
                } else {
                    thinking_levels[0].clone()
                };
                Some(json!({
                    "id": "thinking_level",
                    "name": "Thinking level",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": default_level,
                    "options": thinking_levels.iter().map(|l| json!({ "value": l, "name": l })).collect::<Vec<_>>(),
                }))
            };
            if first_levels.is_none() && level_opt.is_some() {
                first_levels = level_opt.clone();
            }
            levels.push((value.to_owned(), level_opt));
        }

        let mut options = Vec::new();
        if !model_options.is_empty() {
            let current = model_options[0]["value"].as_str().unwrap_or_default().to_owned();
            options.push(json!({
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": current,
                "options": model_options,
            }));
        }
        if let Some(level_opt) = first_levels {
            options.push(level_opt);
        }
        // 暴露标准权限模式配置项，使新任务面板及「默认跳过权限确认」策略均可直接控制 TangWorker 权限
        let default_mode = init
            .get("defaultPermissionMode")
            .and_then(Value::as_str)
            .filter(|m| matches!(*m, "default" | "acceptEdits" | "bypassPermissions"))
            .unwrap_or("default");
        options.push(json!({
            "id": "mode",
            "name": "Mode",
            "category": "mode",
            "type": "select",
            "currentValue": default_mode,
            "options": [
                {
                    "value": "default",
                    "name": "Ask",
                    "description": "Ask before editing files or running shell commands",
                },
                {
                    "value": "acceptEdits",
                    "name": "Accept edits",
                    "description": "Automatically allow file edits; ask before running shell commands",
                },
                {
                    "value": "bypassPermissions",
                    "name": "Bypass permissions",
                    "description": "Allow all file edits and shell commands without asking",
                },
            ],
        }));

        Ok(Discovered { commands: Vec::new(), options: Value::Array(options), levels })
    })
    .await
    .map_err(|_| "TangWorker model discovery timed out".to_owned())?
}

fn env_value(env: &[(String, String)], key: &str) -> Option<String> {
    env.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v.clone())
}

// ---- 底层 NDJSON 进程客户端 ----

type PendingMap = Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>;

struct WorkerClient {
    tx: mpsc::UnboundedSender<String>,
    pending: Arc<PendingMap>,
    next_id: AtomicU64,
    child: Mutex<Option<tokio::process::Child>>,
}

impl WorkerClient {
    fn spawn(
        program: &str,
        args: &[String],
        cwd: &Path,
        env: &[(String, String)],
        on_stderr: Arc<dyn Fn(String) + Send + Sync>,
        on_event: Arc<dyn Fn(String, Value) + Send + Sync>,
        on_exit: Arc<dyn Fn() + Send + Sync>,
    ) -> std::io::Result<Arc<Self>> {
        let mut cmd = tokio::process::Command::new(program);
        ide_core::process::prepare(cmd.as_std_mut());
        cmd.args(args)
            .current_dir(cwd)
            .envs(ide_core::process::shell_env())
            .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn()?;
        let mut stdin = child.stdin.take().ok_or_else(|| std::io::Error::other("missing worker stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| std::io::Error::other("missing worker stdout"))?;
        let stderr = child.stderr.take().ok_or_else(|| std::io::Error::other("missing worker stderr"))?;

        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let pending: Arc<PendingMap> = Arc::new(Mutex::new(HashMap::new()));

        // 写协程：顺序将 NDJSON 报文写入子进程 stdin
        tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });

        // stderr 透传协程
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                on_stderr(line);
            }
        });

        // stdout NDJSON 读协程：分发 response 与 event
        let pending_reader = Arc::clone(&pending);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                match msg.get("type").and_then(Value::as_str) {
                    Some("response") => {
                        let Some(id) = msg.get("id").and_then(Value::as_str) else { continue };
                        if let Some(waiter) = pending_reader.lock().remove(id) {
                            if let Some(err) = msg.get("error").and_then(|e| e.get("message")).and_then(Value::as_str) {
                                let _ = waiter.send(Err(err.to_owned()));
                            } else {
                                let _ = waiter.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                            }
                        }
                    }
                    Some("event") => {
                        let Some(method) = msg.get("method").and_then(Value::as_str) else { continue };
                        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                        on_event(method.to_owned(), params);
                    }
                    _ => {}
                }
            }
            // 子进程 stdout 关闭：唤醒所有未完成请求并通知上层连接关闭
            let drained: Vec<_> = pending_reader.lock().drain().map(|(_, tx)| tx).collect();
            for waiter in drained {
                let _ = waiter.send(Err("TangWorker process exited".to_owned()));
            }
            on_exit();
        });

        Ok(Arc::new(Self { tx, pending, next_id: AtomicU64::new(1), child: Mutex::new(Some(child)) }))
    }

    async fn request(&self, method: &str, params: Value, timeout: Option<Duration>) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(id.clone(), tx);
        let payload = json!({
            "type": "request",
            "id": id,
            "method": method,
            "params": params,
        });
        if self.tx.send(payload.to_string()).is_err() {
            self.pending.lock().remove(&id);
            return Err("TangWorker stdin is closed".to_owned());
        }
        let res = match timeout {
            Some(dur) => match tokio::time::timeout(dur, rx).await {
                Ok(inner) => inner,
                Err(_) => {
                    self.pending.lock().remove(&id);
                    return Err(format!("TangWorker request `{method}` timed out"));
                }
            },
            None => rx.await,
        };
        res.map_err(|_| format!("TangWorker request `{method}` cancelled"))?
    }

    /// 发送无需等待响应的控制请求（例如 `session.cancel` / `permission.reply`）。
    fn send_fire_and_forget(&self, method: &str, params: Value) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
        let payload = json!({
            "type": "request",
            "id": id,
            "method": method,
            "params": params,
        });
        let _ = self.tx.send(payload.to_string());
    }

    fn kill(&self) {
        if let Some(mut child) = self.child.lock().take() {
            let _ = child.start_kill();
        }
    }
}

impl Drop for WorkerClient {
    fn drop(&mut self) {
        self.kill();
    }
}

// ---- 进程内 ACP Shim ----

struct TangWorkerShim {
    me: Weak<Self>,
    runtime: tokio::runtime::Handle,
    worker: OnceLock<Arc<WorkerClient>>,
    client: OnceLock<Peer>,
    home: Option<String>,
    cwd: PathBuf,
}

impl TangWorkerShim {
    fn spawn(
        spec: &ProviderSpec,
        cwd: &Path,
        runtime: tokio::runtime::Handle,
        on_stderr: Arc<dyn Fn(String) + Send + Sync>,
    ) -> std::io::Result<Arc<Self>> {
        let home = env_value(&spec.env, HOME_ENV);
        let shim = Arc::new_cyclic(|me| Self {
            me: me.clone(),
            runtime: runtime.clone(),
            worker: OnceLock::new(),
            client: OnceLock::new(),
            home,
            cwd: cwd.to_path_buf(),
        });

        let weak_events = Arc::downgrade(&shim);
        let weak_exit = Arc::downgrade(&shim);
        let on_event: Arc<dyn Fn(String, Value) + Send + Sync> = Arc::new(move |method, params| {
            if let Some(me) = weak_events.upgrade() {
                me.handle_worker_event(&method, params);
            }
        });
        let on_exit: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if let Some(me) = weak_exit.upgrade()
                && let Some(client) = me.client.get()
            {
                client.kill();
            }
        });

        let worker = WorkerClient::spawn(spec.executable(), &spec.args, cwd, &spec.env, on_stderr, on_event, on_exit)?;
        let _ = shim.worker.set(worker);
        Ok(shim)
    }

    fn worker(&self) -> Result<&Arc<WorkerClient>, (i64, String)> {
        self.worker.get().ok_or_else(|| (codes::INTERNAL_ERROR, "TangWorker not started".to_owned()))
    }

    fn emit_update(&self, session_id: &str, update: Value) {
        if let Some(client) = self.client.get() {
            let _ = client.notify("session/update", json!({ "sessionId": session_id, "update": update }));
        }
    }

    /// 将 TangWorker 事件实时翻译为标准 ACP `session/update` 通知或权限请求。
    fn handle_worker_event(self: &Arc<Self>, method: &str, params: Value) {
        let session_id = params.get("sessionId").and_then(Value::as_str).unwrap_or_default().to_owned();
        match method {
            "event.message_delta" => {
                if let Some(text) = params.get("text").and_then(Value::as_str) {
                    self.emit_update(
                        &session_id,
                        json!({
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": text },
                        }),
                    );
                }
            }
            "event.thought_delta" => {
                if let Some(text) = params.get("text").and_then(Value::as_str) {
                    self.emit_update(
                        &session_id,
                        json!({
                            "sessionUpdate": "agent_thought_chunk",
                            "content": { "type": "text", "text": text },
                        }),
                    );
                }
            }
            "event.tool_start" => {
                let mut update = json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": params.get("toolCallId").and_then(Value::as_str).unwrap_or_default(),
                    "title": params.get("title").and_then(Value::as_str).unwrap_or("Tool"),
                    "kind": params.get("kind").and_then(Value::as_str).unwrap_or("other"),
                    "status": "in_progress",
                });
                if let Some(raw_input) = params.get("rawInput") {
                    update["rawInput"] = raw_input.clone();
                }
                if let Some(mcp_server) = params.get("mcpServer").and_then(Value::as_str)
                    && !mcp_server.is_empty()
                {
                    update["_meta"] = json!({ "mcpServer": mcp_server });
                }
                self.emit_update(&session_id, update);
            }
            "event.tool_output" => {
                if let Some(text) = params.get("text").and_then(Value::as_str) {
                    self.emit_update(
                        &session_id,
                        json!({
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": params.get("toolCallId").and_then(Value::as_str).unwrap_or_default(),
                            "status": "in_progress",
                            "content": [{ "type": "content", "content": { "type": "text", "text": text } }],
                        }),
                    );
                }
            }
            "event.tool_end" => {
                let mut content = Vec::new();
                if let Some(text) = params.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    content.push(json!({ "type": "content", "content": { "type": "text", "text": text } }));
                }
                if let Some(diff) = params.get("diff")
                    && diff.is_object()
                {
                    content.push(json!({
                        "type": "diff",
                        "path": diff.get("path").and_then(Value::as_str).unwrap_or_default(),
                        "oldText": diff.get("oldText").and_then(Value::as_str).unwrap_or_default(),
                        "newText": diff.get("newText").and_then(Value::as_str).unwrap_or_default(),
                    }));
                }
                let mut update = json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": params.get("toolCallId").and_then(Value::as_str).unwrap_or_default(),
                    "status": params.get("status").and_then(Value::as_str).unwrap_or("completed"),
                });
                if !content.is_empty() {
                    update["content"] = Value::Array(content);
                }
                if let Some(locations) = params.get("locations") {
                    update["locations"] = locations.clone();
                }
                self.emit_update(&session_id, update);
            }
            "event.plan" => {
                if let Some(entries) = params.get("entries") {
                    self.emit_update(&session_id, json!({ "sessionUpdate": "plan", "entries": entries }));
                }
            }
            "event.config_options" => {
                if let Some(options) = params.get("configOptions") {
                    self.emit_update(
                        &session_id,
                        json!({ "sessionUpdate": "config_option_update", "configOptions": options }),
                    );
                }
            }
            "event.commands" => {
                if let Some(commands) = params.get("commands") {
                    self.emit_update(
                        &session_id,
                        json!({ "sessionUpdate": "available_commands_update", "availableCommands": commands }),
                    );
                }
            }
            "event.session_info" => {
                // 将 TangWorker 自动生成或通过 set_session_title 工具更新的标题翻译为标准 ACP `session_info_update`
                if let Some(title) =
                    params.get("title").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty())
                {
                    let mut update = json!({
                        "sessionUpdate": "session_info_update",
                        "title": title,
                    });
                    if params.get("userNamed").and_then(Value::as_bool) == Some(true) {
                        update["userNamed"] = json!(true);
                    }
                    self.emit_update(&session_id, update);
                }
            }
            "event.retry" => {
                // 翻译为原生 `openidea_retry` 更新：携带 attempt 时展示断连原因与重试倒计时，缺省时清空重试横幅
                let mut update = json!({ "sessionUpdate": crate::RETRY_UPDATE });
                if let Some(attempt) = params.get("attempt").and_then(Value::as_u64) {
                    update["attempt"] = json!(attempt);
                    if let Some(max) = params.get("maxRetries").and_then(Value::as_u64) {
                        update["maxRetries"] = json!(max);
                    }
                    if let Some(delay) = params.get("retryDelayMs").and_then(Value::as_u64) {
                        update["retryDelayMs"] = json!(delay);
                    }
                    if let Some(err) = params.get("error").and_then(Value::as_str)
                        && !err.is_empty()
                    {
                        update["error"] = json!(err);
                    }
                }
                self.emit_update(&session_id, update);
            }
            "event.error" => {
                if let Some(message) = params.get("message").and_then(Value::as_str)
                    && let Some(client) = self.client.get()
                {
                    let _ = client.notify("_openidea/warning", json!({ "message": message }));
                }
            }
            "request.permission" => {
                // 异步向宿主 UI 发起标准 ACP 权限审批，并将用户结果回传给 worker
                let Some(client) = self.client.get().cloned() else { return };
                let Some(worker) = self.worker.get().cloned() else { return };
                let request_id = params.get("requestId").and_then(Value::as_str).unwrap_or_default().to_owned();
                let tool_call = params.get("toolCall").cloned().unwrap_or_else(|| json!({}));
                let options = params.get("options").cloned().unwrap_or_else(|| json!([]));
                self.runtime.spawn(async move {
                    let acp_req = json!({
                        "sessionId": session_id,
                        "toolCall": tool_call,
                        "options": options,
                    });
                    let outcome = match client.request::<_, Value>("session/request_permission", acp_req, None).await {
                        Ok(reply) => {
                            let selected = reply.pointer("/outcome/optionId").and_then(Value::as_str).unwrap_or("deny");
                            let kind = reply.pointer("/outcome/outcome").and_then(Value::as_str).unwrap_or("cancelled");
                            if kind == "selected" { selected.to_owned() } else { "cancel".to_owned() }
                        }
                        Err(_) => "cancel".to_owned(),
                    };
                    worker.send_fire_and_forget(
                        "permission.reply",
                        json!({
                            "sessionId": session_id,
                            "requestId": request_id,
                            "outcome": outcome,
                        }),
                    );
                });
            }
            _ => {}
        }
    }

    async fn handle(self: &Arc<Self>, method: &str, params: Value) -> Result<Value, (i64, String)> {
        let worker = self.worker()?;
        match method {
            "initialize" => {
                let mut init_params = json!({ "cwd": self.cwd.to_string_lossy() });
                if let Some(home) = &self.home {
                    init_params["home"] = json!(home);
                }
                let res = worker
                    .request("init", init_params, Some(CONTROL_TIMEOUT))
                    .await
                    .map_err(|e| (codes::INTERNAL_ERROR, e))?;
                let agent_info = res
                    .get("agentInfo")
                    .cloned()
                    .unwrap_or_else(|| json!({ "name": "tangworker", "title": "TangWorker", "version": "0.1.0" }));
                Ok(json!({
                    "protocolVersion": 1,
                    "agentInfo": agent_info,
                    "agentCapabilities": {
                        "loadSession": true,
                        "promptCapabilities": { "image": true, "embeddedContext": true },
                        "mcpCapabilities": { "stdio": true, "http": true, "sse": true },
                        "sessionCapabilities": { "fork": {} },
                        "_meta": {
                            "openidea": {
                                "rollback": true,
                                "steer": true,
                            }
                        }
                    }
                }))
            }
            "session/new" => {
                let req = session_request_params(&params, None);
                let res = worker
                    .request("session.create", req, Some(CONTROL_TIMEOUT))
                    .await
                    .map_err(|e| (codes::INTERNAL_ERROR, e))?;
                Ok(json!({
                    "sessionId": res.get("sessionId").cloned().unwrap_or(Value::Null),
                    "configOptions": res.get("configOptions").cloned().unwrap_or_else(|| json!([])),
                }))
            }
            "session/load" => {
                let sid = params.get("sessionId").and_then(Value::as_str).unwrap_or_default().to_owned();
                let req = session_request_params(&params, Some(&sid));
                let res = worker
                    .request("session.load", req, Some(CONTROL_TIMEOUT))
                    .await
                    .map_err(|e| (codes::INTERNAL_ERROR, e))?;
                // 回放历史消息到客户端时间线
                if let Some(history) = res.get("history").and_then(Value::as_array) {
                    for entry in history {
                        self.replay_history_entry(&sid, entry);
                    }
                }
                Ok(json!({
                    "configOptions": res.get("configOptions").cloned().unwrap_or_else(|| json!([])),
                }))
            }
            "session/fork" => {
                let sid = params.get("sessionId").and_then(Value::as_str).unwrap_or_default().to_owned();
                let req = session_request_params(&params, Some(&sid));
                let res = worker
                    .request("session.fork", req, Some(CONTROL_TIMEOUT))
                    .await
                    .map_err(|e| (codes::INTERNAL_ERROR, e))?;
                Ok(json!({
                    "sessionId": res.get("sessionId").cloned().unwrap_or(Value::Null),
                    "configOptions": res.get("configOptions").cloned().unwrap_or_else(|| json!([])),
                }))
            }
            "session/prompt" => {
                // `session.prompt` 持续整轮工具执行，不加短超时；若重试耗尽或模型报错则显式返回错误给时间线展示
                let res =
                    worker.request("session.prompt", params, None).await.map_err(|e| (codes::INTERNAL_ERROR, e))?;
                if let Some(err) = res.get("error").and_then(Value::as_str).filter(|e| !e.is_empty()) {
                    return Err((codes::INTERNAL_ERROR, err.to_owned()));
                }
                let stop_reason = res.get("stopReason").and_then(Value::as_str).unwrap_or("end_turn");
                Ok(json!({ "stopReason": stop_reason }))
            }
            "_openidea/steer" => {
                worker
                    .request("session.steer", params, Some(CONTROL_TIMEOUT))
                    .await
                    .map_err(|e| (codes::INTERNAL_ERROR, e))?;
                Ok(json!({}))
            }
            "_openidea/rollback" => {
                worker
                    .request("session.rollback", params, Some(CONTROL_TIMEOUT))
                    .await
                    .map_err(|e| (codes::INTERNAL_ERROR, e))?;
                Ok(json!({}))
            }
            "session/set_config_option" => {
                let req = json!({
                    "sessionId": params.get("sessionId"),
                    "configId": params.get("configId"),
                    "value": params.get("value"),
                });
                let res = worker
                    .request("session.set_config", req, Some(CONTROL_TIMEOUT))
                    .await
                    .map_err(|e| (codes::INTERNAL_ERROR, e))?;
                Ok(json!({
                    "configOptions": res.get("configOptions").cloned().unwrap_or_else(|| json!([])),
                }))
            }
            other => Err((codes::METHOD_NOT_FOUND, format!("TangWorker does not support `{other}`"))),
        }
    }

    fn replay_history_entry(&self, session_id: &str, entry: &Value) {
        let role = entry.get("role").and_then(Value::as_str).unwrap_or_default();
        let text = entry.get("text").and_then(Value::as_str).unwrap_or_default();
        match role {
            "user" => self.emit_update(
                session_id,
                json!({ "sessionUpdate": "user_message_chunk", "content": { "type": "text", "text": text } }),
            ),
            "assistant" => self.emit_update(
                session_id,
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": text } }),
            ),
            "thought" => self.emit_update(
                session_id,
                json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": text } }),
            ),
            "tool" => {
                let id = entry.get("toolCallId").and_then(Value::as_str).unwrap_or_default();
                let title = entry.get("title").and_then(Value::as_str).unwrap_or("Tool");
                let status = entry.get("status").and_then(Value::as_str).unwrap_or("completed");
                self.emit_update(
                    session_id,
                    json!({
                        "sessionUpdate": "tool_call",
                        "toolCallId": id,
                        "title": title,
                        "kind": entry.get("kind").and_then(Value::as_str).unwrap_or("other"),
                        "status": status,
                    }),
                );
            }
            _ => {}
        }
    }
}

fn session_request_params(params: &Value, session_id: Option<&str>) -> Value {
    let mut out = json!({
        "cwd": params.get("cwd").and_then(Value::as_str).unwrap_or("."),
        "mcpServers": params.get("mcpServers").cloned().unwrap_or_else(|| json!([])),
    });
    if let Some(id) = session_id {
        out["sessionId"] = json!(id);
    }
    if let Some(off) = params.pointer("/_meta/openidea/mcpServersOff") {
        out["mcpServersOff"] = off.clone();
    }
    if let Some(skills) = params.pointer("/_meta/openidea/skills/tangworkerSkills") {
        out["skills"] = skills.clone();
    }
    out
}

impl Handler for TangWorkerShim {
    fn on_notification(&self, method: &str, params: Value) {
        if method == "session/cancel"
            && let Some(worker) = self.worker.get()
        {
            worker.send_fire_and_forget("session.cancel", params);
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        let Some(me) = self.me.upgrade() else {
            return Err((codes::INTERNAL_ERROR, "closed".to_owned()));
        };
        self.runtime.block_on(me.handle(method, params))
    }
}

impl Shim for TangWorkerShim {
    fn attach(&self, client: Peer) {
        let _ = self.client.set(client.clone());
        let me = self.me.upgrade();
        self.runtime.spawn(async move {
            client.closed().await;
            if let Some(me) = me
                && let Some(worker) = me.worker.get()
            {
                worker.kill();
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn materialize_bundle_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let first = materialize_bundle(dir.path()).unwrap();
        assert!(first.is_file());
        assert_eq!(fs::read(&first).unwrap().len(), BUNDLE_BYTES.len());
        let second = materialize_bundle(dir.path()).unwrap();
        assert_eq!(first, second);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn shim_initializes_creates_and_switches_config_against_real_bundle() {
        let Some(node) = ide_core::process::find_executable("node", &ide_core::tool_path::search_path()) else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let bundle = materialize_bundle(dir.path()).unwrap();
        let home = dir.path().join("home");
        let spec = ProviderSpec {
            id: "tangworker".into(),
            name: "TangWorker".into(),
            driver: crate::provider::Driver::TangWorker,
            command: node.to_string_lossy().into_owned(),
            managed_cli: None,
            args: vec![bundle.to_string_lossy().into_owned()],
            additional_args_len: 0,
            env: vec![(HOME_ENV.into(), home.to_string_lossy().into_owned())],
            login_hint: String::new(),
            source: crate::AgentSource::Builtin,
        };

        let peer = connect(&spec, dir.path(), Arc::new(ide_jsonrpc::NoopHandler), Box::new(|_| {})).unwrap();
        let init: Value = peer.request("initialize", json!({ "protocolVersion": 1 }), None).await.unwrap();
        assert_eq!(init["agentInfo"]["name"], "tangworker");
        assert_eq!(init["agentCapabilities"]["promptCapabilities"]["image"], json!(true));
        assert_eq!(init["agentCapabilities"]["mcpCapabilities"]["stdio"], json!(true));
        assert_eq!(init["agentCapabilities"]["mcpCapabilities"]["http"], json!(true));
        assert_eq!(init["agentCapabilities"]["mcpCapabilities"]["sse"], json!(true));
        assert_eq!(init["agentCapabilities"]["sessionCapabilities"]["fork"], json!({}));
        assert_eq!(init["agentCapabilities"]["_meta"]["openidea"]["rollback"], json!(true));
        assert_eq!(init["agentCapabilities"]["_meta"]["openidea"]["steer"], json!(true));

        let created: Value = peer
            .request("session/new", json!({ "cwd": dir.path().to_string_lossy(), "mcpServers": [] }), None)
            .await
            .unwrap();
        let sid = created["sessionId"].as_str().unwrap();
        assert!(sid.starts_with("tw-"));
        let config_options = created["configOptions"].as_array().unwrap();
        assert!(!config_options.is_empty());
        assert!(config_options.iter().any(|o| o["id"] == "mode" && o["category"] == "mode"));

        // 验证权限模式切换为完全允许（bypassPermissions）可正常生效
        let switched: Value = peer
            .request(
                "session/set_config_option",
                json!({ "sessionId": sid, "configId": "mode", "value": "bypassPermissions" }),
                None,
            )
            .await
            .unwrap();
        assert!(
            switched["configOptions"]
                .as_array()
                .is_some_and(|opts| opts.iter().any(|o| o["id"] == "mode" && o["currentValue"] == "bypassPermissions"))
        );

        // 验证 rollback 与 fork 均可通过进程内 Shim 正常响应
        let _: Value = peer.request("_openidea/rollback", json!({ "sessionId": sid, "turns": 1 }), None).await.unwrap();
        let forked: Value = peer
            .request(
                "session/fork",
                json!({ "sessionId": sid, "cwd": dir.path().to_string_lossy(), "mcpServers": [] }),
                None,
            )
            .await
            .unwrap();
        assert_ne!(forked["sessionId"].as_str().unwrap(), sid);
        peer.kill();
    }
}
