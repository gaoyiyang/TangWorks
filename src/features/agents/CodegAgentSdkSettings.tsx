/**
 * 1:1 复刻 Codeg「Agent SDK 管理」设置页（设置 › 智能体 › 智能体配置）：
 *  - 顶部标题「Agent SDK 管理」+ 副标题 + 右上角「+ 添加自定义智能体」
 *  - 左侧 Agent 列表卡片：品牌图标 + 名称 + 绿点 + `PASS ↻` / `Checking` / `FAIL` 状态胶囊
 *  - 右侧详情大卡片：头部信息、3 项可折叠预检项（版本状态 / Platform / Binary 路径）、
 *    实时流式安装终端日志框（完整展示 npm/CLI 安装输出与报错）、环境变量编辑器与保存、启动命令配置
 *  - 0ms 秒开：直接读取跨窗口 `providersCache` 缓存并后台静默刷新
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Channel } from "@tauri-apps/api/core";
import type { AgentProbe, AgentProvider_Serialize, RequestId } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { Button, Icon, IconButton, Spinner, T, copyText } from "@/ui";
import { codegAgentRank, getCodegInstallGuide } from "./codegCatalog";
import { providerIcon, slugifyId } from "./model";
import { readCachedProviders, writeCachedProviders } from "./providersCache";
import { useAgents } from "./store";
import styles from "./CodegAgentSdkSettings.module.css";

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

function kindBadgeLabel(p: AgentProvider_Serialize): string {
  if (p.source.kind === "custom") return "custom";
  if (p.source.kind === "registry") return "registry";
  return p.cliInstallCommand ? "npm" : "binary";
}

export function CodegAgentSdkSettings({ onChanged }: { onChanged?: () => void }) {
  const tx = useTx();
  // 0ms 瞬开：优先从内存 store 或跨窗口 localStorage 缓存直接渲染
  const [providers, setProviders] = useState<AgentProvider_Serialize[]>(() => {
    const inStore = useAgents.getState().providers as AgentProvider_Serialize[];
    if (inStore.length > 0) return inStore;
    return readCachedProviders() ?? [];
  });
  const [loading, setLoading] = useState(() => providers.length === 0);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(() => providers[0]?.id ?? null);

  // 预检结果缓存（按 agent id）
  const [probes, setProbes] = useState<Record<string, AgentProbe>>({});
  const [probingId, setProbingId] = useState<string | null>(null);
  const [expandedChecks, setExpandedChecks] = useState<Record<string, boolean>>({});

  // 实时安装日志流状态
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installLogs, setInstallLogs] = useState<Record<string, string[]>>({});
  const [installStatus, setInstallStatus] = useState<Record<string, "running" | "ok" | "error">>({});
  const installReqRef = useRef<RequestId | null>(null);
  const logBoxRef = useRef<HTMLPreElement>(null);

  // 环境变量 & 启动参数编辑态
  const [envDraft, setEnvDraft] = useState("");
  const [cmdDraft, setCmdDraft] = useState("");
  const [argsDraft, setArgsDraft] = useState("");
  const [savingEnv, setSavingEnv] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // 新增自定义智能体弹窗状态
  const [addingCustom, setAddingCustom] = useState(false);
  const [customName, setCustomName] = useState("");
  const [customCmd, setCustomCmd] = useState("");
  const [customArgs, setCustomArgs] = useState("");
  const [customEnv, setCustomEnv] = useState("");

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      const list = await call(commands.agentProviders());
      writeCachedProviders(list);
      setProviders(list);
      setSelectedId((prev) => (prev && list.some((p) => p.id === prev) ? prev : (list[0]?.id ?? null)));
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => {
      void refreshAll();
    });
  }, [refreshAll]);

  const orderedProviders = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = [...providers].sort((a, b) => {
      if (a.installed !== b.installed) return a.installed ? -1 : 1;
      const diff = codegAgentRank(a.id) - codegAgentRank(b.id);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });
    if (!q) return sorted;
    return sorted.filter(
      (p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q) || p.command.toLowerCase().includes(q),
    );
  }, [providers, query]);

  const selected = useMemo(
    () => orderedProviders.find((p) => p.id === selectedId) ?? orderedProviders[0] ?? null,
    [orderedProviders, selectedId],
  );

  // 切换选中智能体时同步编辑表单
  useEffect(() => {
    if (!selected) return;
    queueMicrotask(() => {
      setEnvDraft(envToText(selected.env));
      setCmdDraft(selected.commandOverridden ? selected.command : "");
      setArgsDraft(selected.args.join(" "));
      setSaveNotice(null);
      setErrorBanner(null);
    });
  }, [selected]);

  // 自动滚到底部以跟随实时安装日志
  const activeLogs = selected ? (installLogs[selected.id] ?? []) : [];
  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [activeLogs.length]);

  const runDiagnose = useCallback(async (id: string) => {
    setProbingId(id);
    try {
      const res = await call(commands.agentProbe(id, true));
      setProbes((prev) => ({ ...prev, [id]: res }));
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setProbingId((cur) => (cur === id ? null : cur));
    }
  }, []);

  // 流式安装 CLI：每一行 stdout/stderr 实时推送到终端日志面板
  const handleStreamedInstall = async (p: AgentProvider_Serialize) => {
    const req = nextRequestId();
    installReqRef.current = req;
    setInstallingId(p.id);
    setErrorBanner(null);
    setInstallStatus((prev) => ({ ...prev, [p.id]: "running" }));
    setInstallLogs((prev) => ({
      ...prev,
      [p.id]: [`[${new Date().toLocaleTimeString()}] Starting CLI installation for ${p.name}…`],
    }));

    const appendLine = (line: string) => {
      setInstallLogs((prev) => ({
        ...prev,
        [p.id]: [...(prev[p.id] ?? []), line],
      }));
    };

    const onLog = new Channel<string>();
    onLog.onmessage = (line) => {
      appendLine(line);
    };

    try {
      const res = await call(commands.agentCliInstallStreamed(p.id, req, onLog));
      if (res.status === "installed") {
        setInstallStatus((prev) => ({ ...prev, [p.id]: "ok" }));
        appendLine("✓ Installed successfully.");
        await refreshAll();
        onChanged?.();
        void runDiagnose(p.id);
      } else if (res.status === "nodeRequired") {
        setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
        appendLine("✗ Node.js / npm is required on PATH to install this CLI.");
      } else {
        setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
        appendLine(`✗ Install failed: ${res.code}`);
      }
    } catch (e) {
      if (isCancelled(e)) {
        appendLine("Installation cancelled.");
        setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        appendLine(`✗ ${msg}`);
        setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
      }
    } finally {
      if (installReqRef.current === req) installReqRef.current = null;
      setInstallingId((cur) => (cur === p.id ? null : cur));
    }
  };

  const handleCancelInstall = () => {
    if (installReqRef.current != null) {
      void commands.cancelRequest(installReqRef.current);
    }
  };

  const handleSaveConfig = async () => {
    if (!selected) return;
    setSavingEnv(true);
    setSaveNotice(null);
    setErrorBanner(null);
    try {
      const env = parseEnvText(envDraft);
      if (selected.commandEditable) {
        await call(commands.agentSetCommand(selected.id, cmdDraft.trim() || null));
      }
      await call(commands.agentSetEnv(selected.id, env));
      await refreshAll();
      onChanged?.();
      setSaveNotice(tx("Saved"));
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingEnv(false);
    }
  };

  const handleAddCustom = async () => {
    const name = customName.trim();
    const command = customCmd.trim();
    if (!name || !command) return;
    setSavingEnv(true);
    setErrorBanner(null);
    try {
      const id = slugifyId(name) || `custom-${Date.now().toString(36)}`;
      const args = customArgs.trim() ? customArgs.trim().split(/\s+/) : [];
      const env = parseEnvText(customEnv);
      await call(commands.agentCustomSave({ id, name, command, args, env }));
      setAddingCustom(false);
      setCustomName("");
      setCustomCmd("");
      setCustomArgs("");
      setCustomEnv("");
      await refreshAll();
      setSelectedId(id);
      onChanged?.();
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingEnv(false);
    }
  };

  const handleRemoveCustom = async (id: string) => {
    try {
      await call(commands.agentCustomRemove(id));
      await refreshAll();
      onChanged?.();
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleCheck = (key: string) => {
    setExpandedChecks((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const selectedProbe = selected ? probes[selected.id] : undefined;
  const selectedGuide = selected ? getCodegInstallGuide(selected.id) : null;
  const selectedInstallStatus = selected ? installStatus[selected.id] : undefined;

  return (
    <div className={styles.page}>
      {/* Codeg 顶部栏 */}
      <header className={styles.header}>
        <div>
          <h2 className={styles.title}>
            <T>Agent SDK Management</T>
          </h2>
          <p className={styles.subtitle}>
            <T>Manage Agent SDK connections, status, environment variables, configuration, and version preflight.</T>
          </p>
        </div>
        <div className={styles.headerActions}>
          <IconButton icon="refresh" title={tx("Refresh")} disabled={loading} onClick={() => void refreshAll()} />
          <Button size="small" onClick={() => setAddingCustom((v) => !v)}>
            <Icon name="plus" size={12} />
            <T>Add Custom Agent</T>
          </Button>
        </div>
      </header>

      {/* 新增自定义智能体表单 */}
      {addingCustom && (
        <div className={styles.customForm}>
          <div className={styles.customFormRow}>
            <input
              type="text"
              className={styles.input}
              placeholder={tx("Name (e.g. My Agent)")}
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
            />
            <input
              type="text"
              className={styles.input}
              placeholder={tx("Command (e.g. my-agent)")}
              value={customCmd}
              onChange={(e) => setCustomCmd(e.target.value)}
            />
            <input
              type="text"
              className={styles.input}
              placeholder={tx("Arguments (e.g. --acp)")}
              value={customArgs}
              onChange={(e) => setCustomArgs(e.target.value)}
            />
          </div>
          <textarea
            className={styles.envTextarea}
            rows={2}
            placeholder="KEY=VALUE"
            value={customEnv}
            onChange={(e) => setCustomEnv(e.target.value)}
          />
          <div className={styles.customFormActions}>
            <Button size="small" onClick={() => setAddingCustom(false)}>
              <T>Cancel</T>
            </Button>
            <Button
              size="small"
              variant="primary"
              disabled={savingEnv || !customName.trim() || !customCmd.trim()}
              onClick={() => void handleAddCustom()}
            >
              <T>Create</T>
            </Button>
          </div>
        </div>
      )}

      {errorBanner && <div className={styles.errorBanner}>{errorBanner}</div>}

      {/* 主体两栏：左 Agent 列表 + 右 详情与预检/日志/环境变量 */}
      <div className={styles.split}>
        <aside className={styles.listCard}>
          <div className={styles.listHeader}>
            <span className={styles.listTitle}>
              <T>Agent List</T> ({orderedProviders.length})
            </span>
          </div>
          <input
            type="search"
            className={styles.searchInput}
            placeholder={tx("Search agents")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className={styles.listScroll}>
            {orderedProviders.map((p) => {
              const isSelected = selected?.id === p.id;
              const isChecking = probingId === p.id || installingId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={clsx(styles.agentItem, isSelected && styles.agentItemActive)}
                  onClick={() => setSelectedId(p.id)}
                >
                  <Icon name={providerIcon(p.id)} size={16} className={styles.agentIcon} />
                  <span className={styles.agentItemName}>{p.name}</span>
                  {p.installed && <span className={styles.onlineDot} />}
                  <span
                    className={clsx(
                      styles.statusPill,
                      isChecking ? styles.pillChecking : p.installed ? styles.pillPass : styles.pillFail,
                    )}
                  >
                    {isChecking ? (
                      <>
                        Checking <Spinner size={10} />
                      </>
                    ) : p.installed ? (
                      "PASS"
                    ) : (
                      "FAIL"
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        <main className={styles.detailCard}>
          {!selected ? (
            <div className={styles.emptyDetail}>{loading ? <Spinner size={16} /> : <T>No matching agents.</T>}</div>
          ) : (
            <>
              {/* 右侧头部 */}
              <div className={styles.detailHeader}>
                <div className={styles.detailTitleRow}>
                  <Icon name={providerIcon(selected.id)} size={22} />
                  <span className={styles.detailName}>{selected.name}</span>
                  <span className={styles.kindBadge}>{kindBadgeLabel(selected)}</span>
                </div>
                <div className={styles.detailHeaderActions}>
                  {selected.source.kind === "custom" && (
                    <Button size="small" onClick={() => void handleRemoveCustom(selected.id)}>
                      <T>Remove</T>
                    </Button>
                  )}
                </div>
              </div>
              <p className={styles.detailDesc}>
                {selectedGuide?.command || `${selected.command} ${selected.args.join(" ")}`.trim()}
              </p>

              {/* 预检项区域（完全对齐 Codeg 3 项折叠预检） */}
              <div className={styles.preflightHeader}>
                <span className={styles.preflightCount}>
                  <Icon name={selected.installed ? "green-checkmark" : "close"} size={13} />
                  <T>Preflight checks</T>: 3
                </span>
                <div className={styles.preflightBtns}>
                  <Button
                    size="small"
                    disabled={probingId === selected.id}
                    onClick={() => void runDiagnose(selected.id)}
                  >
                    {probingId === selected.id ? <Spinner size={11} /> : <Icon name="refresh" size={12} />}
                    <T>Diagnose</T>
                  </Button>
                  {!selected.installed &&
                    selected.cliInstallCommand &&
                    (installingId === selected.id ? (
                      <Button size="small" onClick={handleCancelInstall}>
                        <T>Cancel</T>
                      </Button>
                    ) : (
                      <Button
                        size="small"
                        variant="primary"
                        disabled={installingId !== null}
                        onClick={() => void handleStreamedInstall(selected)}
                      >
                        <Icon name="download" size={12} />
                        <T>Install CLI</T>
                      </Button>
                    ))}
                </div>
              </div>

              <div className={styles.checkList}>
                {/* 预检 1：版本状态 */}
                <div className={styles.checkCard}>
                  <button type="button" className={styles.checkRow} onClick={() => toggleCheck("version")}>
                    <Icon name={expandedChecks.version ? "chevron-down" : "chevron-right"} size={12} />
                    <span className={styles.checkLabel}>
                      <T>Version Status</T>
                    </span>
                    <span className={clsx(styles.checkTag, selected.installed ? styles.tagPass : styles.tagFail)}>
                      {selected.installed ? "PASS" : "FAIL"}
                    </span>
                  </button>
                  {expandedChecks.version && (
                    <div className={styles.checkDetail}>
                      {selectedProbe?.version
                        ? `v${selectedProbe.version}`
                        : selected.installed
                          ? tx("Installed and ready on PATH.")
                          : selectedProbe?.error || tx("CLI not found on PATH. Click Install CLI above.")}
                    </div>
                  )}
                </div>

                {/* 预检 2：Platform */}
                <div className={styles.checkCard}>
                  <button type="button" className={styles.checkRow} onClick={() => toggleCheck("platform")}>
                    <Icon name={expandedChecks.platform ? "chevron-down" : "chevron-right"} size={12} />
                    <span className={styles.checkLabel}>Platform</span>
                    <span className={clsx(styles.checkTag, styles.tagPass)}>PASS</span>
                  </button>
                  {expandedChecks.platform && (
                    <div className={styles.checkDetail}>
                      {navigator.platform} · {selected.command} {selected.args.join(" ")}
                    </div>
                  )}
                </div>

                {/* 预检 3：Binary cache / CLI 路径 */}
                <div className={styles.checkCard}>
                  <button type="button" className={styles.checkRow} onClick={() => toggleCheck("binary")}>
                    <Icon name={expandedChecks.binary ? "chevron-down" : "chevron-right"} size={12} />
                    <span className={styles.checkLabel}>Binary / CLI</span>
                    <span className={clsx(styles.checkTag, selected.installed ? styles.tagPass : styles.tagFail)}>
                      {selected.installed ? "PASS" : "FAIL"}
                    </span>
                  </button>
                  {expandedChecks.binary && (
                    <div className={styles.checkDetail}>
                      <code>{selected.command}</code>
                      {selected.cliInstallCommand && (
                        <div className={styles.installCmdHint}>
                          <span>{selected.cliInstallCommand}</span>
                          <IconButton
                            icon="copy"
                            title={tx("Copy")}
                            onClick={() => void copyText(selected.cliInstallCommand!)}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* 实时安装终端日志面板（有日志或安装中立即展示） */}
              {activeLogs.length > 0 && (
                <div className={styles.logPanel}>
                  <div className={styles.logHeader}>
                    <span className={styles.logTitle}>
                      {selectedInstallStatus === "running" && <Spinner size={11} />}
                      <T>Install Log</T>
                    </span>
                    <div className={styles.logActions}>
                      <Button size="small" onClick={() => void copyText(activeLogs.join("\n"))}>
                        <Icon name="copy" size={11} />
                        <T>Copy</T>
                      </Button>
                      <Button size="small" onClick={() => setInstallLogs((prev) => ({ ...prev, [selected.id]: [] }))}>
                        <T>Clear</T>
                      </Button>
                    </div>
                  </div>
                  <pre ref={logBoxRef} className={styles.logPre}>
                    {activeLogs.join("\n")}
                  </pre>
                </div>
              )}

              {/* 环境变量（1:1 复刻 Codeg） */}
              <div className={styles.sectionBlock}>
                <label className={styles.sectionLabel}>
                  <T>Environment variables</T>
                </label>
                <textarea
                  className={styles.envTextarea}
                  rows={5}
                  value={envDraft}
                  placeholder={"ANTHROPIC_BASE_URL=https://...\nANTHROPIC_AUTH_TOKEN=sk-..."}
                  onChange={(e) => setEnvDraft(e.target.value)}
                />
              </div>

              {/* 启动路径与参数 */}
              <div className={styles.sectionBlock}>
                <div className={styles.launchGrid}>
                  <label className={styles.fieldGroup}>
                    <span className={styles.sectionLabel}>
                      <T>Executable</T>
                    </span>
                    <input
                      type="text"
                      className={styles.input}
                      value={cmdDraft}
                      placeholder={selected.defaultProgram || selected.command}
                      onChange={(e) => setCmdDraft(e.target.value)}
                    />
                  </label>
                  <label className={styles.fieldGroup}>
                    <span className={styles.sectionLabel}>
                      <T>Arguments</T>
                    </span>
                    <input
                      type="text"
                      className={styles.input}
                      value={argsDraft}
                      readOnly
                      placeholder={selected.args.join(" ")}
                    />
                  </label>
                </div>
              </div>

              {/* 底部保存栏 */}
              <div className={styles.saveBar}>
                {saveNotice && (
                  <span className={styles.saveNotice}>
                    <Icon name="green-checkmark" size={13} />
                    {saveNotice}
                  </span>
                )}
                <Button size="small" variant="primary" disabled={savingEnv} onClick={() => void handleSaveConfig()}>
                  {savingEnv && <Spinner size={12} />}
                  <T>Save Environment Variables</T>
                </Button>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
