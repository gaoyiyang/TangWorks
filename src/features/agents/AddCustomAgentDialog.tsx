/**
 * 「添加自定义智能体」弹窗（对齐 Codeg 的双 Tab）：
 *  - 从 ACP Registry 添加：列出远程 Registry，选中后走流式安装；
 *  - 手动配置：支持粘贴 ACP JSON（`agent_custom_import`）或直接填命令表单。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Channel } from "@tauri-apps/api/core";
import type { InstallEvent, RegistryAgent, RequestId } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { Button, Dialog, Icon, SearchField, Spinner, T } from "@/ui";
import { parseEnvText } from "./envText";
import styles from "./AddCustomAgentDialog.module.css";

type Tab = "registry" | "manual";

export function AddCustomAgentDialog({
  open,
  onClose,
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
}) {
  const tx = useTx();
  const [tab, setTab] = useState<Tab>("registry");
  const [agents, setAgents] = useState<RegistryAgent[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const installReq = useRef<RequestId | null>(null);

  const [json, setJson] = useState("");
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [env, setEnv] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || agents.length > 0) return;
    let alive = true;
    const req = nextRequestId();
    queueMicrotask(() => {
      if (!alive) return;
      setLoading(true);
      void call(commands.agentRegistryList(req))
        .then((registry) => {
          if (alive) setAgents(registry.agents);
        })
        .catch((e) => {
          if (alive) setError(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    });
    return () => {
      alive = false;
      void commands.cancelRequest(req);
    };
  }, [open, agents.length]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return agents;
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q) || a.description.toLowerCase().includes(q),
    );
  }, [agents, query]);

  const reset = () => {
    setQuery("");
    setError(null);
    setLogs([]);
    setJson("");
    setName("");
    setCommand("");
    setArgs("");
    setEnv("");
  };

  const closeAndReset = () => {
    if (installReq.current != null) void commands.cancelRequest(installReq.current);
    reset();
    onClose();
  };

  const install = async (agent: RegistryAgent) => {
    const req = nextRequestId();
    installReq.current = req;
    setInstalling(agent.id);
    setError(null);
    setLogs([`Installing ${agent.name}…`]);
    try {
      const channel = new Channel<InstallEvent>();
      channel.onmessage = (event) => {
        if (event.type === "line") setLogs((prev) => [...prev, event.text]);
        else if (event.type === "progress") setLogs((prev) => [...prev, `[progress] ${event.message}`]);
      };
      await call(commands.agentRegistryInstall(agent.id, req, channel));
      setLogs((prev) => [...prev, "✓ Installed."]);
      onAdded();
    } catch (e) {
      if (isCancelled(e)) setLogs((prev) => [...prev, "⚠ Installation cancelled."]);
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (installReq.current === req) {
        installReq.current = null;
        setInstalling(null);
      }
    }
  };

  const importJson = async () => {
    if (!json.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const outcomes = await call(commands.agentCustomImport(json));
      if (outcomes.length === 0) {
        setError(tx("No agent_servers entries found in JSON."));
        return;
      }
      const failed = outcomes.filter((o) => !o.saved);
      if (outcomes.some((o) => o.saved)) onAdded();
      if (failed.length > 0) {
        setError(failed.map((o) => o.reason || o.id).join("\n"));
      } else {
        closeAndReset();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const create = async () => {
    const displayName = name.trim();
    const program = command.trim();
    if (!displayName || !program) return;
    setSaving(true);
    setError(null);
    try {
      const id =
        displayName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || `custom-${Date.now().toString(36)}`;
      await call(
        commands.agentCustomSave({
          id,
          name: displayName,
          command: program,
          args: args.trim() ? args.trim().split(/\s+/) : [],
          env: parseEnvText(env),
        }),
      );
      onAdded();
      closeAndReset();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (installReq.current != null) void commands.cancelRequest(installReq.current);
        reset();
        onClose();
      }}
      title={tx("Add Custom Agent")}
      width={620}
      buttons={[{ label: tx("Close"), role: "cancel" }]}
    >
      <div className={styles.body}>
        <div className={styles.tabs} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "registry"}
            className={clsx(styles.tab, tab === "registry" && styles.tabActive)}
            onClick={() => setTab("registry")}
          >
            <T>From ACP registry</T>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "manual"}
            className={clsx(styles.tab, tab === "manual" && styles.tabActive)}
            onClick={() => setTab("manual")}
          >
            <T>Manual configuration</T>
          </button>
        </div>

        {error && <div className={styles.error}>{error}</div>}

        {tab === "registry" ? (
          <>
            <SearchField
              value={query}
              onChange={setQuery}
              placeholder={tx("Search registry")}
              aria-label={tx("Search registry")}
            />
            <div className={styles.list}>
              {loading && (
                <div className={styles.loading}>
                  <Spinner size={14} />
                  <T>Loading the registry…</T>
                </div>
              )}
              {!loading &&
                visible.map((agent) => (
                  <div key={agent.id} className={styles.row}>
                    <div className={styles.rowMain}>
                      <div className={styles.rowTitle}>
                        <span>{agent.name}</span>
                        <span className={styles.version}>v{agent.version}</span>
                        {agent.distribution && <span className={styles.distribution}>{agent.distribution}</span>}
                      </div>
                      <div className={styles.rowDescription}>{agent.description}</div>
                    </div>
                    <Button
                      size="small"
                      variant="primary"
                      disabled={installing !== null}
                      onClick={() => void install(agent)}
                    >
                      {installing === agent.id ? <Spinner size={11} /> : <Icon name="download" size={12} />}
                      <T>Install</T>
                    </Button>
                  </div>
                ))}
              {!loading && visible.length === 0 && (
                <div className={styles.empty}>
                  <T>No matching agents.</T>
                </div>
              )}
            </div>
            {logs.length > 0 && <pre className={styles.log}>{logs.join("\n")}</pre>}
          </>
        ) : (
          <>
            <label className={styles.field}>
              <span className={styles.label}>
                <T>ACP JSON</T>
              </span>
              <textarea
                className={styles.textarea}
                rows={5}
                value={json}
                placeholder={'{ "agent_servers": { "my-agent": { "command": "my-agent", "args": ["--acp"] } } }'}
                onChange={(e) => setJson(e.target.value)}
              />
            </label>
            <div className={styles.inlineActions}>
              <Button size="small" disabled={saving || !json.trim()} onClick={() => void importJson()}>
                <T>Import JSON</T>
              </Button>
            </div>

            <div className={styles.grid}>
              <label className={styles.field}>
                <span className={styles.label}>
                  <T>Display Name</T>
                </span>
                <input className={styles.input} value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label className={styles.field}>
                <span className={styles.label}>
                  <T>Command</T>
                </span>
                <input
                  className={styles.input}
                  value={command}
                  placeholder="my-agent --acp"
                  onChange={(e) => setCommand(e.target.value)}
                />
              </label>
              <label className={styles.field}>
                <span className={styles.label}>
                  <T>Arguments</T>
                </span>
                <input className={styles.input} value={args} onChange={(e) => setArgs(e.target.value)} />
              </label>
            </div>
            <label className={styles.field}>
              <span className={styles.label}>
                <T>Environment variables</T>
              </span>
              <textarea
                className={styles.textarea}
                rows={3}
                value={env}
                placeholder="KEY=VALUE"
                onChange={(e) => setEnv(e.target.value)}
              />
            </label>
            <div className={styles.inlineActions}>
              <Button
                size="small"
                variant="primary"
                disabled={saving || !name.trim() || !command.trim()}
                onClick={() => void create()}
              >
                {saving ? <Spinner size={11} /> : <Icon name="plus" size={12} />}
                <T>Create</T>
              </Button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
