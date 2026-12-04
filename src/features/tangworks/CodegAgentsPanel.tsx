/**
 * Codeg 风格智能体管理面板（替代原 OpenIDEA 的 ACP 注册表设置页）。
 *
 * 直接以 Codeg 卡片流的方式管理本机已探测与自定义的编码智能体：
 *  - 支持 Chat (ACP) 与 CLI (PTY 终端) 双模式一键启动
 *  - 自动注入 TangWorks 内置 IDE MCP（LSP / 诊断 / 调试 / 构建 / Git）
 *  - 行内配置命令路径、环境变量（如 API Base URL / Token）以及新增自定义 ACP/CLI Agent
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Channel } from "@tauri-apps/api/core";
import type { AgentProvider_Serialize, InstallEvent, RegistryAgent, RequestId } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { Button, Icon, ProgressBar, Spinner, T } from "@/ui";
import { isIconName } from "@/ui/icons";
import { codegAgentRank, getCodegInstallGuide } from "@/features/agents/codegCatalog";
import { readCachedProviders, writeCachedProviders } from "@/features/agents/providersCache";
import styles from "./TangWorksWorkbench.module.css";

/** 模块级智能体探测缓存：避免在 Windows 上每次切页都重复扫描 PATH（耗时 ~3-4s） */
let cachedProviders: AgentProvider_Serialize[] | null = null;
let inflightProviders: Promise<AgentProvider_Serialize[]> | null = null;

export function getCachedAgentProviders(): AgentProvider_Serialize[] | null {
  return cachedProviders ?? readCachedProviders();
}

export function loadCachedAgentProviders(force = false): Promise<AgentProvider_Serialize[]> {
  if (!force && cachedProviders) return Promise.resolve(cachedProviders);
  if (!force && inflightProviders) return inflightProviders;
  const req = call(commands.agentProviders())
    .then((list) => {
      cachedProviders = list;
      writeCachedProviders(list);
      return list;
    })
    .finally(() => {
      if (inflightProviders === req) inflightProviders = null;
    });
  inflightProviders = req;
  return req;
}

function agentIcon(id: string): string {
  const alias: Record<string, string> = {
    "claude-acp": "claude",
    "codex-acp": "codex",
    "kimi-code": "kimi",
    "opencode-v2": "opencode",
    antigravity: "antigravity-acp",
    codebuddy: "codebuddy-code",
    grok: "grok-build",
    pi: "pi-acp",
  };
  const key = alias[id] ?? (id.startsWith("hermes-") ? "hermes" : id);
  return isIconName(`agent-${key}`) ? `agent-${key}` : "toolwindow-agents";
}

function envToText(env: Record<string, string | undefined>): string {
  return Object.entries(env)
    .filter(([, v]) => typeof v === "string")
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function parseEnvText(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

export function CodegAgentsPanel({
  onLaunchChat,
  onLaunchCli,
  onProvidersUpdated,
}: {
  onLaunchChat: (providerId: string) => void;
  onLaunchCli: (name: string, command: string) => void;
  onProvidersUpdated?: (providers: AgentProvider_Serialize[]) => void;
}) {
  const tx = useTx();
  const [providers, setProviders] = useState<AgentProvider_Serialize[]>(() => getCachedAgentProviders() ?? []);
  const [loading, setLoading] = useState(() => getCachedAgentProviders() === null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editCommand, setEditCommand] = useState("");
  const [editEnvText, setEditEnvText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [registryById, setRegistryById] = useState<Map<string, RegistryAgent>>(() => new Map());
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installMessage, setInstallMessage] = useState<string>("");
  const [installLogs, setInstallLogs] = useState<string[]>([]);
  const installReqRef = useRef<RequestId | null>(null);

  // 新增自定义 ACP / CLI 智能体表单
  const [addingCustom, setAddingCustom] = useState(false);
  const [customName, setCustomName] = useState("");
  const [customCommand, setCustomCommand] = useState("");
  const [customArgs, setCustomArgs] = useState("");
  const [customEnv, setCustomEnv] = useState("");

  // 手动刷新智能体提供方列表（保存、删除或点击刷新按钮后强制重新探测）
  const loadProviders = useCallback(async () => {
    setLoading(true);
    try {
      const list = await loadCachedAgentProviders(true);
      setProviders(list);
      onProvidersUpdated?.(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [onProvidersUpdated]);

  // 挂载时复用共享缓存（若工作台启动时已发起探测，直接复用同一 Promise，避免双倍耗时）
  useEffect(() => {
    if (getCachedAgentProviders()) return;
    let cancelled = false;
    void loadCachedAgentProviders(false)
      .then((list) => {
        if (!cancelled) {
          setProviders(list);
          onProvidersUpdated?.(list);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [onProvidersUpdated]);

  const sortedProviders = useMemo(() => {
    const rank = (p: AgentProvider_Serialize) => {
      if (p.source.kind === "custom") return 50;
      return codegAgentRank(p.id);
    };
    return [...providers].sort((a, b) => {
      if (a.installed !== b.installed) return a.installed ? -1 : 1;
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });
  }, [providers]);

  const installedCount = useMemo(() => providers.filter((p) => p.installed).length, [providers]);

  const beginEdit = (p: AgentProvider_Serialize) => {
    setEditingId(p.id);
    setEditCommand(p.command || p.program || "");
    setEditEnvText(envToText(p.env));
    setError(null);
  };

  const saveEdit = async (p: AgentProvider_Serialize) => {
    setSaving(true);
    setError(null);
    try {
      const cmd = editCommand.trim();
      if (p.commandEditable) {
        await call(commands.agentSetCommand(p.id, cmd || null));
      }
      await call(commands.agentSetEnv(p.id, parseEnvText(editEnvText)));
      setEditingId(null);
      await loadProviders();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const saveCustomAgent = async () => {
    const name = customName.trim();
    const command = customCommand.trim();
    if (!name || !command) return;
    setSaving(true);
    setError(null);
    try {
      const id =
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || `custom-${Date.now().toString(36)}`;
      const args = customArgs
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await call(
        commands.agentCustomSave({
          id,
          name,
          command,
          args,
          env: parseEnvText(customEnv),
        }),
      );
      setCustomName("");
      setCustomCommand("");
      setCustomArgs("");
      setCustomEnv("");
      setAddingCustom(false);
      await loadProviders();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  // 拉取 ACP Registry 元数据（用于为未安装智能体提供一键安装能力，不污染内置 Codeg 列表顺序）
  useEffect(() => {
    let alive = true;
    void call(commands.agentRegistryList(nextRequestId()))
      .then((reg) => {
        if (!alive) return;
        setRegistryById(new Map(reg.agents.map((a) => [a.id, a])));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  /** 未安装智能体一键安装（使用流式 CLI 安装器，实时输出 npm 每行日志，不再吞掉报错） */
  const handleInstallAgent = async (p: AgentProvider_Serialize) => {
    if (installingId) return;
    const req = nextRequestId();
    installReqRef.current = req;
    setInstallingId(p.id);
    setInstallMessage(tx("Installing…"));
    setInstallLogs([`> Installing ${p.name}…`]);
    setError(null);
    try {
      if (p.cliInstallCommand) {
        const ch = new Channel<string>();
        ch.onmessage = (line) => {
          setInstallMessage(line);
          setInstallLogs((prev) => [...prev.slice(-120), line]);
        };
        const res = await call(commands.agentCliInstallStreamed(p.id, req, ch));
        if (res.status === "nodeRequired") {
          setError(tx("Install Node.js with npm on the project host, then try again."));
          return;
        }
        if (res.status === "error") {
          setError(res.code);
          return;
        }
        await loadProviders();
        return;
      }
      const reg = registryById.get(p.id);
      if (reg?.distribution) {
        const ch = new Channel<InstallEvent>();
        ch.onmessage = (ev) => {
          const msg = ev.type === "progress" ? ev.message : ev.text;
          if (msg) {
            setInstallMessage(msg);
            setInstallLogs((prev) => [...prev.slice(-120), msg]);
          }
        };
        await call(commands.agentRegistryInstall(p.id, req, ch));
        await loadProviders();
        return;
      }
      setError(`${p.name}: ${p.loginHint || p.command || p.program}`);
    } catch (e) {
      if (!isCancelled(e)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (installReqRef.current === req) {
        installReqRef.current = null;
        setInstallingId(null);
        setInstallMessage("");
      }
    }
  };

  const cancelInstall = () => {
    if (installReqRef.current != null) {
      void commands.cancelRequest(installReqRef.current);
    }
  };

  const removeCustomAgent = async (id: string) => {
    try {
      await call(commands.agentCustomRemove(id));
      await loadProviders();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className={styles.agentsPanel}>
      <div className={styles.agentsPanelHeader}>
        <div className={styles.agentsPanelTitleCol}>
          <h2 className={styles.agentsPanelTitle}>
            <T>Agents</T>
          </h2>
        </div>
        <div className={styles.headerActions}>
          <span className={clsx(styles.badge, installedCount > 0 && styles.badgeLive)}>
            {installedCount}/{providers.length} <T>Detected</T>
          </span>
          <Button size="small" onClick={() => void loadProviders()} disabled={loading}>
            <T>Refresh</T>
          </Button>
          <Button size="small" variant="primary" onClick={() => setAddingCustom((v) => !v)}>
            <T>Add Custom Agent</T>
          </Button>
        </div>
      </div>

      {error && (
        <div className={styles.errorBanner}>
          <span className={styles.errorBannerText}>{error}</span>
        </div>
      )}

      {installLogs.length > 0 && (
        <div className={styles.customAgentForm}>
          <div className={styles.sectionHeader}>
            <span className={styles.sectionLabel}>
              {installingId && <Spinner size={11} />} <T>Install Log</T>
            </span>
            <Button size="small" onClick={() => setInstallLogs([])}>
              <T>Clear</T>
            </Button>
          </div>
          <pre
            style={{
              margin: 0,
              padding: "var(--space-2)",
              maxHeight: "160px",
              overflow: "auto",
              borderRadius: "var(--radius-sm, 6px)",
              background: "hsl(222 18% 12%)",
              color: "hsl(210 20% 88%)",
              fontFamily: "var(--font-code)",
              fontSize: "11.5px",
              lineHeight: 1.45,
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
            }}
          >
            {installLogs.join("\n")}
          </pre>
        </div>
      )}

      {addingCustom && (
        <div className={styles.customAgentForm}>
          <div className={styles.sectionLabel}>
            <T>Add Custom Agent</T>
          </div>
          <div className={styles.formRow}>
            <input
              type="text"
              className={styles.searchInput}
              placeholder={tx("Display name (e.g. My Claude Proxy)")}
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
            />
            <input
              type="text"
              className={styles.searchInput}
              placeholder={tx("Executable / command (e.g. claude-agent-acp)")}
              value={customCommand}
              onChange={(e) => setCustomCommand(e.target.value)}
            />
          </div>
          <input
            type="text"
            className={styles.searchInput}
            placeholder={tx("Arguments (space-separated, optional)")}
            value={customArgs}
            onChange={(e) => setCustomArgs(e.target.value)}
          />
          <textarea
            className={styles.envTextarea}
            rows={3}
            placeholder={tx("Environment variables (KEY=VALUE per line, optional)")}
            value={customEnv}
            onChange={(e) => setCustomEnv(e.target.value)}
          />
          <div className={styles.mcpActions}>
            <Button
              size="small"
              variant="primary"
              disabled={saving || !customName.trim() || !customCommand.trim()}
              onClick={() => void saveCustomAgent()}
            >
              {saving && <Spinner size={12} />}
              <T>Save Agent</T>
            </Button>
            <Button size="small" onClick={() => setAddingCustom(false)}>
              <T>Cancel</T>
            </Button>
          </div>
        </div>
      )}

      {loading && providers.length === 0 ? (
        <div className={styles.emptyHint}>
          <Spinner size={16} />
        </div>
      ) : (
        <div className={styles.agentCardsGrid}>
          {sortedProviders.map((p) => {
            const isEditing = editingId === p.id;
            const isCustom = p.source.kind === "custom";
            const cliCmd = p.defaultProgram || p.program || p.id;
            const reg = registryById.get(p.id);
            const guide = !p.installed ? getCodegInstallGuide(p.id) : null;
            const canOneClickInstall = !p.installed && (!!p.cliInstallCommand || !!reg?.distribution);
            const isInstallingThis = installingId === p.id;
            return (
              <div key={p.id} className={clsx(styles.agentCard, p.installed && styles.agentCardInstalled)}>
                <div className={styles.agentCardTop}>
                  <div className={styles.agentCardIdentity}>
                    <Icon name={agentIcon(p.id)} size={18} />
                    <div className={styles.detailTitleCol}>
                      <span className={styles.detailTitle}>{p.name}</span>
                      <span className={styles.rowSub}>{p.command || p.program || p.id}</span>
                    </div>
                  </div>
                  <span className={clsx(styles.badge, p.installed && styles.badgeLive)}>
                    {p.installed ? <T>Ready</T> : <T>Not Installed</T>}
                  </span>
                </div>

                <div className={styles.agentCardBadges}>
                  <span className={styles.pill}>Chat (ACP)</span>
                  <span className={styles.pill}>CLI (PTY)</span>
                  <span className={styles.pill}>IDE MCP</span>
                  {isCustom && <span className={styles.pill}>Custom</span>}
                </div>

                {isInstallingThis && (
                  <div className={styles.agentEditBox}>
                    <ProgressBar value={null} aria-label={tx("Installing…")} />
                    <span className={styles.rowSub}>{installMessage || tx("Installing…")}</span>
                  </div>
                )}

                {isEditing ? (
                  <div className={styles.agentEditBox}>
                    {p.commandEditable && (
                      <input
                        type="text"
                        className={styles.searchInput}
                        value={editCommand}
                        onChange={(e) => setEditCommand(e.target.value)}
                        placeholder={tx("Command / binary path")}
                      />
                    )}
                    <textarea
                      className={styles.envTextarea}
                      rows={3}
                      value={editEnvText}
                      onChange={(e) => setEditEnvText(e.target.value)}
                      placeholder={tx("Environment variables (KEY=VALUE per line)")}
                    />
                    <div className={styles.mcpActions}>
                      <Button size="small" variant="primary" disabled={saving} onClick={() => void saveEdit(p)}>
                        <T>Save</T>
                      </Button>
                      <Button size="small" onClick={() => setEditingId(null)}>
                        <T>Cancel</T>
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className={styles.agentCardActions}>
                    {p.installed ? (
                      <>
                        <Button size="small" variant="primary" onClick={() => onLaunchChat(p.id)}>
                          <T>Start Chat</T>
                        </Button>
                        <Button size="small" onClick={() => onLaunchCli(`${p.name} CLI`, cliCmd)}>
                          <T>Open CLI</T>
                        </Button>
                      </>
                    ) : isInstallingThis ? (
                      <Button size="small" onClick={cancelInstall}>
                        <T>Cancel</T>
                      </Button>
                    ) : canOneClickInstall ? (
                      <Button
                        size="small"
                        variant="primary"
                        disabled={installingId !== null}
                        onClick={() => void handleInstallAgent(p)}
                      >
                        <T>Install</T>
                      </Button>
                    ) : guide ? (
                      <Button
                        size="small"
                        variant="primary"
                        onClick={() => onLaunchCli(`${p.name} Install`, guide.command)}
                      >
                        <T>Install</T>
                      </Button>
                    ) : (
                      <Button size="small" onClick={() => onLaunchCli(`${p.name} Install`, "")}>
                        <T>Open CLI</T>
                      </Button>
                    )}
                    <Button size="small" onClick={() => beginEdit(p)}>
                      <T>Configure</T>
                    </Button>
                    {isCustom && (
                      <Button size="small" onClick={() => void removeCustomAgent(p.id)}>
                        <T>Remove</T>
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
