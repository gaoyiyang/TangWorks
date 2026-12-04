/**
 * IntelliJ IDEA 风格的「智能体配置」设置页（融合 Codeg Agent SDK 管理能力）：
 *  - IDEA 原生左列表右详情 Split 布局：紧凑平铺行、顶部工具条（添加 / 上移 / 下移 / 刷新）、清晰分组横线
 *  - 支持每个 Agent 的启用/禁用开关与顺序调整（上移/下移）
 *  - 支持全部未安装 Agent 的安装：内置 npm 流式安装 / ACP Registry 流式安装 / 官方脚本一键复制与打开文档
 *  - 实时流式安装终端日志框，完整输出每行 stdout/stderr
 *  - 0ms 秒开：直接读取跨窗口 `providersCache` 缓存并后台静默刷新
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Channel } from "@tauri-apps/api/core";
import type { AgentProbe, AgentProvider_Serialize, InstallEvent, RegistryAgent, RequestId } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { Badge, Button, Checkbox, Icon, IconButton, SearchField, Spinner, T, copyText } from "@/ui";
import { sortProvidersByPreferences, useAgentPreferences } from "./agentPreferences";
import { getCodegInstallGuide } from "./codegCatalog";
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

/** 格式化启动命令：若 `p.command` 已包含 `p.args` 则不重复拼接，避免出现 `cline --acp --acp` */
function formatLaunchCommand(p: AgentProvider_Serialize): string {
  const cmd = p.command.trim();
  const argStr = p.args.join(" ").trim();
  if (!argStr) return cmd;
  if (cmd.endsWith(` ${argStr}`) || cmd === argStr) return cmd;
  return `${cmd} ${argStr}`.trim();
}

export function CodegAgentSdkSettings({ onChanged }: { onChanged?: () => void }) {
  const tx = useTx();
  const [providers, setProviders] = useState<AgentProvider_Serialize[]>(() => {
    const inStore = useAgents.getState().providers as AgentProvider_Serialize[];
    if (inStore.length > 0) return inStore;
    return readCachedProviders() ?? [];
  });
  const [loading, setLoading] = useState(() => providers.length === 0);
  const [registryById, setRegistryById] = useState<Map<string, RegistryAgent>>(() => new Map());
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(() => providers[0]?.id ?? null);

  const disabledIds = useAgentPreferences((s) => s.disabledIds);
  const hiddenIds = useAgentPreferences((s) => s.hiddenIds);
  const customOrder = useAgentPreferences((s) => s.order);
  const setAgentEnabled = useAgentPreferences((s) => s.setAgentEnabled);
  const hideAgent = useAgentPreferences((s) => s.hideAgent);
  const restoreHiddenAgents = useAgentPreferences((s) => s.restoreHiddenAgents);
  const moveAgent = useAgentPreferences((s) => s.moveAgent);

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
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // 新增自定义智能体表单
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

  // 后台拉取 ACP Registry 元数据，用于给无内置 npm 安装器的 Agent（如部分 registry Agent）提供一键安装
  useEffect(() => {
    let alive = true;
    const req = nextRequestId();
    void call(commands.agentRegistryList(req))
      .then((reg) => {
        if (alive) setRegistryById(new Map(reg.agents.map((a) => [a.id, a])));
      })
      .catch(() => {});
    return () => {
      alive = false;
      void commands.cancelRequest(req);
    };
  }, []);

  const allOrdered = useMemo(
    () =>
      sortProvidersByPreferences(
        providers.filter((p) => !hiddenIds.includes(p.id)),
        customOrder,
      ),
    [providers, hiddenIds, customOrder],
  );
  const allOrderedIds = useMemo(() => allOrdered.map((p) => p.id), [allOrdered]);

  const visibleProviders = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allOrdered;
    return allOrdered.filter(
      (p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q) || p.command.toLowerCase().includes(q),
    );
  }, [allOrdered, query]);

  const selected = useMemo(
    () => visibleProviders.find((p) => p.id === selectedId) ?? visibleProviders[0] ?? null,
    [visibleProviders, selectedId],
  );

  const selectedIdx = selected ? allOrderedIds.indexOf(selected.id) : -1;
  const canMoveUp = selectedIdx > 0 && !query.trim();
  const canMoveDown = selectedIdx >= 0 && selectedIdx < allOrderedIds.length - 1 && !query.trim();

  // 切换选中智能体时同步编辑表单
  useEffect(() => {
    if (!selected) return;
    queueMicrotask(() => {
      setEnvDraft(envToText(selected.env));
      setCmdDraft(selected.commandOverridden ? selected.command : "");
      setArgsDraft(selected.args.join(" "));
      setSaveNotice(null);
      setCopiedNotice(false);
      setErrorBanner(null);
    });
  }, [selected]);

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

  /** 统一一键安装入口：优先走内置 npm 流式安装，其次走 ACP Registry 流式安装 */
  const handleStreamedInstall = async (p: AgentProvider_Serialize) => {
    const reg = registryById.get(p.id);
    const req = nextRequestId();
    installReqRef.current = req;
    setInstallingId(p.id);
    setErrorBanner(null);
    setInstallStatus((prev) => ({ ...prev, [p.id]: "running" }));
    setInstallLogs((prev) => ({
      ...prev,
      [p.id]: [`[${new Date().toLocaleTimeString()}] Starting installation for ${p.name}…`],
    }));

    const appendLine = (line: string) => {
      setInstallLogs((prev) => ({
        ...prev,
        [p.id]: [...(prev[p.id] ?? []), line],
      }));
    };

    try {
      if (p.cliInstallCommand) {
        const onLog = new Channel<string>();
        onLog.onmessage = (line) => appendLine(line);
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
        return;
      }

      if (reg?.distribution) {
        const ch = new Channel<InstallEvent>();
        ch.onmessage = (ev) => {
          const text = ev.type === "progress" ? ev.message : ev.text;
          if (text) appendLine(text);
        };
        await call(commands.agentRegistryInstall(p.id, req, ch));
        setInstallStatus((prev) => ({ ...prev, [p.id]: "ok" }));
        appendLine("✓ Installed from ACP Registry.");
        await refreshAll();
        onChanged?.();
        void runDiagnose(p.id);
        return;
      }

      // 无内置自动安装器时，将官方安装命令清晰输出到日志框并方便一键复制
      const guide = getCodegInstallGuide(p.id);
      if (guide?.command) {
        appendLine(`Run in your terminal:\n  ${guide.command}`);
      } else {
        appendLine(`No automatic installer available for ${p.name}. Install ${p.command} manually.`);
      }
      setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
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

  const handleDeleteAgent = async (p: AgentProvider_Serialize) => {
    setErrorBanner(null);
    try {
      if (p.source.kind === "custom") {
        await call(commands.agentCustomRemove(p.id));
        await refreshAll();
        onChanged?.();
      } else if (p.source.kind === "registry") {
        await call(commands.agentRegistryRemove(p.id));
        await refreshAll();
        onChanged?.();
      } else {
        // 内置 Agent 隐藏出列表，可随时点击底部“恢复隐藏”找回
        hideAgent(p.id);
      }
    } catch (e) {
      setErrorBanner(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleCheck = (key: string) => {
    setExpandedChecks((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const selectedProbe = selected ? probes[selected.id] : undefined;
  const selectedGuide = selected ? getCodegInstallGuide(selected.id) : null;
  const selectedReg = selected ? registryById.get(selected.id) : undefined;
  const selectedInstallStatus = selected ? installStatus[selected.id] : undefined;
  const selectedEnabled = selected ? !disabledIds.includes(selected.id) : true;
  const hasAutoInstall = Boolean(selected && (selected.cliInstallCommand || selectedReg?.distribution));

  return (
    <div className={styles.page}>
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

      {/* IDEA 原生左列表右详情 Split 布局 */}
      <div className={styles.split}>
        <aside className={styles.listPane}>
          {/* IDEA 经典列表顶栏：搜索 + 添加/上移/下移/刷新 */}
          <div className={styles.listToolbar}>
            <SearchField
              className={styles.searchField}
              value={query}
              onChange={setQuery}
              placeholder={tx("Search agents")}
              aria-label={tx("Search agents")}
            />
            <IconButton icon="plus" title={tx("Add Custom Agent")} onClick={() => setAddingCustom((v) => !v)} />
            <IconButton
              icon="trash"
              title={tx("Delete")}
              disabled={!selected}
              onClick={() => selected && void handleDeleteAgent(selected)}
            />
            <IconButton
              icon="chevron-up"
              title={tx("Move Up")}
              disabled={!canMoveUp}
              onClick={() => selected && moveAgent(allOrderedIds, selected.id, -1)}
            />
            <IconButton
              icon="chevron-down"
              title={tx("Move Down")}
              disabled={!canMoveDown}
              onClick={() => selected && moveAgent(allOrderedIds, selected.id, 1)}
            />
            <IconButton icon="refresh" title={tx("Refresh")} disabled={loading} onClick={() => void refreshAll()} />
          </div>

          <div className={styles.listScroll} role="listbox" aria-label={tx("Agent List")}>
            {visibleProviders.map((p) => {
              const isSelected = selected?.id === p.id;
              const isChecking = probingId === p.id || installingId === p.id;
              const isDisabled = disabledIds.includes(p.id);
              return (
                <div
                  key={p.id}
                  role="option"
                  aria-selected={isSelected}
                  className={clsx(
                    styles.listRow,
                    isSelected && styles.listRowSelected,
                    isDisabled && styles.listRowDisabled,
                  )}
                >
                  <button type="button" className={styles.listRowBtn} onClick={() => setSelectedId(p.id)}>
                    <Icon name={providerIcon(p.id)} size={15} className={styles.agentIcon} />
                    <span className={styles.agentItemName}>{p.name}</span>
                    {!isDisabled && p.installed && <span className={styles.activeDot} />}
                    {isChecking ? (
                      <Spinner size={11} />
                    ) : isDisabled ? (
                      <span className={clsx(styles.statusTag, styles.tagMuted)}>
                        <T>Disabled</T>
                      </span>
                    ) : p.installed ? (
                      <span className={clsx(styles.statusTag, styles.tagPass)}>PASS</span>
                    ) : (
                      <span className={clsx(styles.statusTag, styles.tagFail)}>FAIL</span>
                    )}
                  </button>
                </div>
              );
            })}
          </div>

          {hiddenIds.length > 0 && (
            <div className={styles.restoreRow}>
              <span>{hiddenIds.length} hidden</span>
              <button type="button" className={styles.linkBtn} onClick={restoreHiddenAgents}>
                <T>Restore</T>
              </button>
            </div>
          )}
        </aside>

        <main className={styles.detailPane}>
          {!selected ? (
            <div className={styles.emptyDetail}>{loading ? <Spinner size={16} /> : <T>No matching agents.</T>}</div>
          ) : (
            <>
              {/* IDEA 详情头部：图标 + 名称 + 类型徽标 + 启用复选框 + 操作按钮 */}
              <div className={styles.detailHeader}>
                <div className={styles.detailTitleRow}>
                  <Icon name={providerIcon(selected.id)} size={20} />
                  <h3 className={styles.detailName}>{selected.name}</h3>
                  <Badge tone="neutral">{kindBadgeLabel(selected)}</Badge>
                  <Badge tone={selected.installed ? "success" : "danger"}>{selected.installed ? "PASS" : "FAIL"}</Badge>
                </div>
                <div className={styles.detailHeaderActions}>
                  <Checkbox
                    checked={selectedEnabled}
                    label={tx("Enabled")}
                    onChange={(next) => setAgentEnabled(selected.id, next)}
                  />
                  <Button size="small" onClick={() => void handleDeleteAgent(selected)}>
                    <Icon name="trash" size={12} />
                    <T>Delete</T>
                  </Button>
                </div>
              </div>

              <div className={styles.commandLine}>
                <code>{formatLaunchCommand(selected)}</code>
                {selectedGuide?.url && (
                  <button
                    type="button"
                    className={styles.linkBtn}
                    onClick={() => void openExternalUrl(selectedGuide.url)}
                  >
                    <T>Website</T>
                  </button>
                )}
              </div>

              {/* IDEA 分组 1：预检与安装 */}
              <div className={styles.sectionHeadingRow}>
                <span className={styles.sectionHeading}>
                  <T>Preflight checks</T> (3)
                </span>
                <span className={styles.sectionRule} />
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
                    (hasAutoInstall ? (
                      installingId === selected.id ? (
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
                      )
                    ) : selectedGuide?.command ? (
                      <Button
                        size="small"
                        variant="primary"
                        onClick={() => {
                          void copyText(selectedGuide.command).then(() => setCopiedNotice(true));
                        }}
                      >
                        <Icon name="copy" size={12} />
                        {copiedNotice ? <T>Copied</T> : <T>Copy Install Command</T>}
                      </Button>
                    ) : null)}
                </div>
              </div>

              <div className={styles.checkList}>
                <div className={styles.checkRowWrap}>
                  <button type="button" className={styles.checkRow} onClick={() => toggleCheck("version")}>
                    <Icon name={expandedChecks.version ? "chevron-down" : "chevron-right"} size={12} />
                    <span className={styles.checkLabel}>
                      <T>Version Status</T>
                    </span>
                    <span className={clsx(styles.statusTag, selected.installed ? styles.tagPass : styles.tagFail)}>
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

                <div className={styles.checkRowWrap}>
                  <button type="button" className={styles.checkRow} onClick={() => toggleCheck("platform")}>
                    <Icon name={expandedChecks.platform ? "chevron-down" : "chevron-right"} size={12} />
                    <span className={styles.checkLabel}>Platform</span>
                    <span className={clsx(styles.statusTag, styles.tagPass)}>PASS</span>
                  </button>
                  {expandedChecks.platform && (
                    <div className={styles.checkDetail}>
                      {navigator.platform} · {formatLaunchCommand(selected)}
                    </div>
                  )}
                </div>

                <div className={styles.checkRowWrap}>
                  <button type="button" className={styles.checkRow} onClick={() => toggleCheck("binary")}>
                    <Icon name={expandedChecks.binary ? "chevron-down" : "chevron-right"} size={12} />
                    <span className={styles.checkLabel}>Binary / CLI</span>
                    <span className={clsx(styles.statusTag, selected.installed ? styles.tagPass : styles.tagFail)}>
                      {selected.installed ? "PASS" : "FAIL"}
                    </span>
                  </button>
                  {expandedChecks.binary && (
                    <div className={styles.checkDetail}>
                      <code>{selected.command}</code>
                      {(selected.cliInstallCommand || selectedGuide?.command) && (
                        <div className={styles.installCmdHint}>
                          <span>{selected.cliInstallCommand || selectedGuide?.command}</span>
                          <IconButton
                            icon="copy"
                            title={tx("Copy")}
                            onClick={() => void copyText((selected.cliInstallCommand || selectedGuide?.command)!)}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* 实时安装终端日志面板 */}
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

              {/* IDEA 分组 2：环境变量 */}
              <div className={styles.sectionHeadingRow}>
                <span className={styles.sectionHeading}>
                  <T>Environment variables</T>
                </span>
                <span className={styles.sectionRule} />
              </div>
              <textarea
                className={styles.envTextarea}
                rows={4}
                value={envDraft}
                placeholder={"ANTHROPIC_BASE_URL=https://...\nANTHROPIC_AUTH_TOKEN=sk-..."}
                onChange={(e) => setEnvDraft(e.target.value)}
              />

              {/* IDEA 分组 3：启动配置 */}
              <div className={styles.sectionHeadingRow}>
                <span className={styles.sectionHeading}>
                  <T>Launch</T>
                </span>
                <span className={styles.sectionRule} />
              </div>
              <div className={styles.launchGrid}>
                <label className={styles.fieldGroup}>
                  <span className={styles.fieldLabel}>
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
                  <span className={styles.fieldLabel}>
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
