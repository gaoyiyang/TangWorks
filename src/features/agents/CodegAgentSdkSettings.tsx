/**
 * IntelliJ IDEA 风格的「智能体配置」设置页（完整对齐 Codeg Agent SDK 管理能力）：
 *  - 左侧列表：支持拖拽（⋮⋮）+ 键盘调整顺序、每行独立状态胶囊（PASS / WARN / FAIL ↻ 点击即诊断）、已启用绿点
 *  - 右侧详情：
 *    1. 头部：图标 + 名称 + 类型/ACP 标签 + 启用开关（Toggle Switch）+ 描述
 *    2. 预检项（自动/手动触发 `agentProbe` + `agentCliUpdateCheck`）：
 *       - 版本状态：真实检测本地版本与最新版本，发现更新标 WARN，内嵌「升级」「卸载」「自定义安装 / 安装 CLI」按钮
 *       - ACP 适配器 / 启动命令（含官网链接）
 *       - Platform 运行环境
 *    3. 实时流式安装/升级日志框（主题自适应 IDEA 样式）
 *    4. 环境变量、启动可执行文件与参数配置，一键保存
 *  - 0ms 秒开：直接读取跨窗口 `providersCache` 缓存并后台静默刷新
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Channel } from "@tauri-apps/api/core";
import type {
  AgentAuthStatus,
  AgentCliUpdateResult,
  AgentConfigFile,
  AgentProbe,
  AgentProvider_Serialize,
  InstallEvent,
  PreflightResult,
  RegistryAgent,
  RequestId,
  SystemInstructions,
} from "@/bindings";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { Badge, Button, Icon, IconButton, SearchField, Spinner, T, copyText } from "@/ui";
import { AddCustomAgentDialog } from "./AddCustomAgentDialog";
import { AgentDiagnosticsDialog } from "./AgentDiagnosticsDialog";
import { agentPanel } from "./agentPanels";
import { sortProvidersByPreferences, useAgentPreferences } from "./agentPreferences";
import { getCodegInstallGuide } from "./codegCatalog";
import { envToText, parseEnvText } from "./envText";
import { hostToolsAgentMode, setHostToolsAgentMode } from "./hostTools";
import { providerIcon, TANGWORKER_PAGE } from "./model";
import { OpenCodeConfigPanel } from "./OpenCodeConfigPanel";
import { readCachedProviders, writeCachedProviders } from "./providersCache";
import { useAgents } from "./store";
import styles from "./CodegAgentSdkSettings.module.css";

function kindBadgeLabel(p: AgentProvider_Serialize): string {
  if (p.distribution) return p.distribution;
  if (p.source.kind === "custom") return "custom";
  if (p.source.kind === "registry") return "registry";
  return p.cliInstallCommand ? "npm" : "binary";
}

/** 格式化启动命令：若 `p.command` 已包含 `p.args` 则不重复拼接 */
function formatLaunchCommand(p: AgentProvider_Serialize): string {
  const cmd = p.command.trim();
  const argStr = p.args.join(" ").trim();
  if (!argStr) return cmd;
  if (cmd.endsWith(` ${argStr}`) || cmd === argStr) return cmd;
  return `${cmd} ${argStr}`.trim();
}

type AgentHealth = "pass" | "warn" | "fail";

/** 模块级预检与诊断缓存：切换左侧智能体或重新打开设置窗口时 0ms 即时呈现，无需重复等待。 */
const cachedPreflights: Record<string, PreflightResult> = {};
const cachedProbes: Record<string, AgentProbe> = {};
const cachedUpdateChecks: Record<string, AgentCliUpdateResult> = {};

/** 将后端预检项标题本地化 */
function localizeCheckLabel(label: string, tx: (key: string) => string): string {
  switch (label) {
    case "Version status":
      return tx("Version status");
    case "Node.js version":
      return tx("Node.js version");
    case "Managed binary":
      return tx("Managed binary");
    case "Platform compatibility":
      return tx("Platform compatibility");
    case "ACP adapter":
      return tx("ACP adapter");
    case "Pi runtime":
      return tx("Pi runtime");
    case "System CLI":
      return tx("System CLI");
    case "Executable":
      return tx("Executable");
    case "ACP package":
      return tx("ACP package");
    case "TangWorker runtime":
      return tx("TangWorker runtime");
    case "Provider credentials":
      return tx("Provider credentials");
    default:
      return label;
  }
}

/** 将后端预检修复按钮文案本地化 */
function localizeFixLabel(label: string, tx: (key: string) => string): string {
  switch (label) {
    case "Install":
      return tx("Install");
    case "Install adapter":
      return tx("Install adapter");
    case "Upgrade":
      return tx("Upgrade");
    case "Upgrade to recommended":
      return tx("Upgrade to recommended");
    case "Download Node.js":
      return tx("Download Node.js");
    case "Copy command":
      return tx("Copy command");
    case "Open install page":
      return tx("Open install page");
    default:
      return label;
  }
}

/** 将后端预检摘要文本本地化（不使用正则 lookbehind 以兼容 WebKit） */
function localizeCheckSummary(summary: string, tx: (key: string) => string): string {
  if (summary === "Not installed") return tx("Not installed");
  if (summary === "Installed") return tx("Installed");
  if (summary === "No API key configured yet (configure one below before chatting)") {
    return tx("No API key configured yet (configure one below before chatting)");
  }
  if (summary === "Resolved on PATH") return tx("Resolved on PATH");
  if (summary.startsWith("Node.js is not on PATH")) {
    return tx("Node.js is not on PATH (click Install to auto-download managed Node.js LTS)");
  }
  if (summary.startsWith("npm is not on PATH")) {
    return tx("npm is not on PATH (click Install to auto-download managed Node.js LTS)");
  }
  if (summary === "uv is not on PATH") return tx("uv is not on PATH");
  const notInstalledRec = /^Not installed \(recommended v([^)]+)\)$/.exec(summary);
  if (notInstalledRec) return tx("Not installed (recommended v{version})").replace("{version}", notInstalledRec[1]!);
  const installedRec = /^Installed \(recommended v([^)]+)\)$/.exec(summary);
  if (installedRec) return tx("Installed (recommended v{version})").replace("{version}", installedRec[1]!);
  const olderRec = /^v(\S+) is older than the recommended v(\S+)$/.exec(summary);
  if (olderRec) {
    return tx("v{current} is older than the recommended v{recommended}")
      .replace("{current}", olderRec[1]!)
      .replace("{recommended}", olderRec[2]!);
  }
  const verRec = /^v(\S+) \(recommended v([^)]+)\)$/.exec(summary);
  if (verRec) {
    return tx("v{current} (recommended v{recommended})")
      .replace("{current}", verRec[1]!)
      .replace("{recommended}", verRec[2]!);
  }
  const reqNode = /^Requires Node\.js >= (\S+)$/.exec(summary);
  if (reqNode) return tx("Requires Node.js >= {version}").replace("{version}", reqNode[1]!);
  const nodeOk = /^(\S+) \(requires >= ([^)]+)\)$/.exec(summary);
  if (nodeOk) {
    return tx("{current} (requires >= {required})").replace("{current}", nodeOk[1]!).replace("{required}", nodeOk[2]!);
  }
  const olderReq = /^(\S+) is older than the required (\S+)$/.exec(summary);
  if (olderReq) {
    return tx("{current} is older than the required {required}")
      .replace("{current}", olderReq[1]!)
      .replace("{required}", olderReq[2]!);
  }
  const piMissing = /^Official `pi` binary not found \(requires ([^ ]+) >= ([^)]+)\)$/.exec(summary);
  if (piMissing) {
    return tx("Official `pi` binary not found (requires {pkg} >= {version})")
      .replace("{pkg}", piMissing[1]!)
      .replace("{version}", piMissing[2]!);
  }
  const notOnPath = /^`([^`]+)` (?:is|was) not (?:found )?on PATH$/.exec(summary);
  if (notOnPath) return tx("`{cmd}` was not found on PATH").replace("{cmd}", notOnPath[1]!);
  const resolves = /^(\S+) resolves$/.exec(summary);
  if (resolves) return tx("{cmd} resolves").replace("{cmd}", resolves[1]!);
  const pkgMissing = /^(\S+) is not installed$/.exec(summary);
  if (pkgMissing) return tx("{name} is not installed").replace("{name}", pkgMissing[1]!);
  return summary;
}

/** 将内置智能体顶部的适配器关系说明本地化 */
function localizeAdapterRelation(id: string, raw: string, tx: (key: string) => string): string {
  switch (id) {
    case "claude-acp":
      return tx(
        "Runs through the Claude Agent ACP adapter. It embeds the Claude SDK and shares ~/.claude sign-in; installing the separate `claude` CLI is not required.",
      );
    case "codex-acp":
      return tx(
        "Runs through the Codex ACP adapter. It embeds the Codex runtime and shares ~/.codex sign-in; installing the separate `codex` CLI is not required.",
      );
    case "hermes":
      return tx("A bootstrap package: install keeps npm lifecycle scripts enabled and verifies `hermes --version`.");
    case "pi":
      return tx("Needs the Pi runtime >= 0.81.0; the `pi` binary can be installed separately.");
    case "grok":
      return tx("Also probes a native non-npm copy; pairs with its own OS sandbox.");
    case "cursor":
      return tx("Installed as a directory tree; its `dist-package/cursor-agent` entry is verified after extraction.");
    case "deepseek-harness":
      return tx("Supports native `_session/steering`; replaces the old `dsh --profile acp`.");
    case "antigravity":
      return tx("Uses the official Google Antigravity CLI (`agy`).");
    case "zcode":
      return tx("ACP adapter that also needs the vendor's `zcode` runtime and shares ~/.zcode.");
    default:
      return raw;
  }
}

function resolveAgentHealth(
  p: AgentProvider_Serialize,
  probe: AgentProbe | undefined,
  updateCheck: AgentCliUpdateResult | undefined,
): AgentHealth {
  const installed = probe ? !probe.error : p.installed;
  if (!installed) return "fail";
  if (updateCheck && (updateCheck.status === "available" || updateCheck.status === "permission")) {
    return "warn";
  }
  return "pass";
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
  const restoreHiddenAgents = useAgentPreferences((s) => s.restoreHiddenAgents);
  const reorderAgent = useAgentPreferences((s) => s.reorderAgent);

  // 拖拽排序状态
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  // 预检与版本检测缓存（按 agent id，初始化直接复用模块级缓存，切换 0ms 秒出）
  const [probes, setProbes] = useState<Record<string, AgentProbe>>(() => ({ ...cachedProbes }));
  const [preflights, setPreflights] = useState<Record<string, PreflightResult>>(() => ({ ...cachedPreflights }));
  const [updateChecks, setUpdateChecks] = useState<Record<string, AgentCliUpdateResult>>(() => ({
    ...cachedUpdateChecks,
  }));
  const [probingIds, setProbingIds] = useState<Set<string>>(() => new Set());
  const [expandedChecks, setExpandedChecks] = useState<Record<string, boolean>>({ version: true });
  const probedOnceRef = useRef<Set<string>>(new Set());

  // 实时安装 / 升级日志流状态
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [upgradingId, setUpgradingId] = useState<string | null>(null);
  const [installLogs, setInstallLogs] = useState<Record<string, string[]>>({});
  const [installStatus, setInstallStatus] = useState<Record<string, "running" | "ok" | "error">>({});
  const installReqRef = useRef<RequestId | null>(null);
  const logBoxRef = useRef<HTMLPreElement>(null);

  // 环境变量 & 启动参数编辑态
  const [envDraft, setEnvDraft] = useState("");
  const [cmdDraft, setCmdDraft] = useState("");
  const [argsDraft, setArgsDraft] = useState("");
  const [showCustomInstall, setShowCustomInstall] = useState(false);
  const [savingEnv, setSavingEnv] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // 弹窗与专属面板
  const [addCustomOpen, setAddCustomOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [instructions, setInstructions] = useState<SystemInstructions | null>(null);
  const [instructionsDraft, setInstructionsDraft] = useState("");
  const [savingInstructions, setSavingInstructions] = useState(false);
  const [configFile, setConfigFile] = useState<AgentConfigFile | null>(null);
  const [configDraft, setConfigDraft] = useState<Record<string, string>>({});
  const [rawConfigDraft, setRawConfigDraft] = useState("");
  const [rawConfigOpen, setRawConfigOpen] = useState(false);
  const [savingRawConfig, setSavingRawConfig] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [authStatus, setAuthStatus] = useState<AgentAuthStatus | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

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

  // 后台拉取 ACP Registry 元数据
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
        // 隐藏旧版原生 `claude`/`codex` 兼容项，设置页统一展示 Codeg 对齐的 `claude-acp`/`codex-acp`
        providers.filter((p) => !hiddenIds.includes(p.id) && p.id !== "claude" && p.id !== "codex"),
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
  const activeSelectedId = selected?.id ?? null;
  const selectedRef = useRef(selected);
  const selectedIdRef = useRef<string | null>(activeSelectedId);
  useEffect(() => {
    selectedRef.current = selected;
    selectedIdRef.current = activeSelectedId;
  }, [selected, activeSelectedId]);
  const diagnoseSeqRef = useRef<Record<string, number>>({});

  // 真实诊断：独立发起 `agentPreflight` 第一时间更新 UI，不被慢速的 `agentProbe` / `agentCliUpdateCheck` 阻塞（带请求序号防乱序覆盖）
  const runDiagnose = useCallback(async (id: string) => {
    const seq = (diagnoseSeqRef.current[id] ?? 0) + 1;
    diagnoseSeqRef.current[id] = seq;
    setProbingIds((prev) => new Set(prev).add(id));
    const req = nextRequestId();
    try {
      const preflightTask = call(commands.agentPreflight(id))
        .then((preflightRes) => {
          if (diagnoseSeqRef.current[id] !== seq || !preflightRes) return;
          cachedPreflights[id] = preflightRes;
          setPreflights((prev) => ({ ...prev, [id]: preflightRes }));
        })
        .catch(() => {});
      const probeTask = call(commands.agentProbe(id, true))
        .then((probeRes) => {
          if (diagnoseSeqRef.current[id] !== seq || !probeRes) return;
          cachedProbes[id] = probeRes;
          setProbes((prev) => ({ ...prev, [id]: probeRes }));
        })
        .catch(() => {});
      const updateTask = call(commands.agentCliUpdateCheck(id, req))
        .then((updateRes) => {
          if (diagnoseSeqRef.current[id] !== seq || !updateRes) return;
          cachedUpdateChecks[id] = updateRes;
          setUpdateChecks((prev) => ({ ...prev, [id]: updateRes }));
        })
        .catch(() => {});
      await Promise.all([preflightTask, probeTask, updateTask]);
    } finally {
      if (diagnoseSeqRef.current[id] === seq) {
        setProbingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    }
  }, []);

  // 仅在切换选中智能体 ID 时重置表单草稿与拉取指令/配置，避免 `refreshAll()` 刷新列表时冲掉未保存草稿与 "Saved" 提示
  useEffect(() => {
    const current = selectedRef.current;
    if (!current || !activeSelectedId) return;
    const id = activeSelectedId;
    let alive = true;
    queueMicrotask(() => {
      if (!alive) return;
      setEnvDraft(envToText(current.env));
      setCmdDraft(current.commandOverridden ? current.command : "");
      setArgsDraft(current.args.join(" "));
      setShowCustomInstall(false);
      setSaveNotice(null);
      setCopiedNotice(false);
      setErrorBanner(null);
      setInstructions(null);
      setInstructionsDraft("");
      setConfigFile(null);
      setConfigDraft({});
      setRawConfigDraft("");
      setRawConfigOpen(false);
      setAuthStatus(null);
      if (!probedOnceRef.current.has(id)) {
        probedOnceRef.current.add(id);
        void runDiagnose(id);
      }
    });
    void call(commands.agentSystemInstructions(id))
      .then((next) => {
        if (!alive) return;
        setInstructions(next);
        setInstructionsDraft(next.content ?? "");
      })
      .catch(() => {});
    void call(commands.agentConfigGet(id))
      .then((next) => {
        if (!alive) return;
        setConfigFile(next.path ? next : null);
        setConfigDraft({ ...next.values });
        setRawConfigDraft(next.rawContent ?? "");
      })
      .catch(() => {});
    if (agentPanel(id)?.supportsAuthStatus) {
      queueMicrotask(() => {
        if (!alive) return;
        setCheckingAuth(true);
        void call(commands.agentAuthStatus(id))
          .then((next) => {
            if (alive) setAuthStatus(next);
          })
          .catch(() => {})
          .finally(() => {
            if (alive) setCheckingAuth(false);
          });
      });
    }
    return () => {
      alive = false;
    };
  }, [activeSelectedId, runDiagnose]);

  const activeLogs = selected ? (installLogs[selected.id] ?? []) : [];
  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [activeLogs.length]);

  const appendLog = (id: string, line: string) => {
    setInstallLogs((prev) => {
      const list = prev[id] ?? [];
      // 连续的下载进度行原地刷新（类似终端进度条），避免大量 [progress] 刷屏，同时实时展示下载字节/百分比
      if (line.startsWith("[progress] ") && list.length > 0 && list[list.length - 1]!.startsWith("[progress] ")) {
        return { ...prev, [id]: [...list.slice(0, -1), line] };
      }
      return { ...prev, [id]: [...list, line] };
    });
  };

  /** 统一一键安装入口：内置 npm 流式安装 / ACP Registry 流式安装 */
  const handleStreamedInstall = async (p: AgentProvider_Serialize) => {
    const reg = registryById.get(p.id);
    const req = nextRequestId();
    installReqRef.current = req;
    setInstallingId(p.id);
    setErrorBanner(null);
    setInstallStatus((prev) => ({ ...prev, [p.id]: "running" }));
    setInstallLogs((prev) => ({
      ...prev,
      [p.id]: [`Starting installation for ${p.name}…`],
    }));

    try {
      const guide = getCodegInstallGuide(p.id);
      if (
        p.cliInstallCommand ||
        p.distribution === "npx" ||
        p.distribution === "binary" ||
        p.distribution === "uvx" ||
        p.distribution === "system" ||
        guide?.command
      ) {
        const onLog = new Channel<string>();
        onLog.onmessage = (line) => appendLog(p.id, line);
        const res = await call(commands.agentCliInstallStreamed(p.id, req, onLog));
        if (res.status === "installed") {
          setInstallStatus((prev) => ({ ...prev, [p.id]: "ok" }));
          appendLog(p.id, "✓ Installed successfully.");
          await refreshAll();
          onChanged?.();
          void runDiagnose(p.id);
        } else if (res.status === "nodeRequired") {
          setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
          appendLog(p.id, "✗ Node.js / npm is required on PATH to install this CLI.");
        } else {
          setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
          appendLog(p.id, `✗ Install failed: ${res.code}`);
        }
      } else if (reg) {
        const onEvent = new Channel<InstallEvent>();
        onEvent.onmessage = (ev) => {
          if (ev.type === "line") appendLog(p.id, ev.text);
          else if (ev.type === "progress") appendLog(p.id, `[progress] ${ev.message}`);
        };
        await call(commands.agentRegistryInstall(p.id, req, onEvent));
        setInstallStatus((prev) => ({ ...prev, [p.id]: "ok" }));
        appendLog(p.id, "✓ Installed from ACP registry.");
        await refreshAll();
        onChanged?.();
        void runDiagnose(p.id);
      } else {
        setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
        appendLog(p.id, `✗ No automatic installer available for ${p.name}.`);
      }
    } catch (e) {
      if (isCancelled(e)) {
        setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
        appendLog(p.id, "⚠ Installation cancelled.");
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
        appendLog(p.id, `✗ ${msg}`);
        setErrorBanner(msg);
      }
    } finally {
      installReqRef.current = null;
      setInstallingId((cur) => (cur === p.id ? null : cur));
    }
  };

  /** 一键升级（调用后端 `agentCliUpdate`） */
  const handleUpgrade = async (p: AgentProvider_Serialize, check: AgentCliUpdateResult) => {
    if (check.status !== "available" && check.status !== "permission") return;
    const req = nextRequestId();
    setUpgradingId(p.id);
    setErrorBanner(null);
    setInstallStatus((prev) => ({ ...prev, [p.id]: "running" }));
    appendLog(p.id, `Upgrading ${p.name} (${check.current} → ${check.latest})…`);
    try {
      const res = await call(
        commands.agentCliUpdate(p.id, { current: check.current, latest: check.latest, prefix: check.prefix }, req),
      );
      setUpdateChecks((prev) => ({ ...prev, [p.id]: res }));
      if (res.status === "updated" || res.status === "current") {
        setInstallStatus((prev) => ({ ...prev, [p.id]: "ok" }));
        appendLog(p.id, `✓ Upgraded to v${res.current}.`);
        await refreshAll();
        onChanged?.();
      } else if (res.status === "error") {
        setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
        appendLog(p.id, `✗ Upgrade failed: ${res.code}`);
        setErrorBanner(res.code);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
      appendLog(p.id, `✗ ${msg}`);
      setErrorBanner(msg);
    } finally {
      setUpgradingId((cur) => (cur === p.id ? null : cur));
    }
  };

  const handleCancelInstall = () => {
    if (installReqRef.current != null) {
      void commands.cancelRequest(installReqRef.current);
    }
  };

  const handleSaveConfig = async () => {
    if (!selected) return;
    const targetId = selected.id;
    setSavingEnv(true);
    setSaveNotice(null);
    setErrorBanner(null);
    try {
      const parsedEnv = parseEnvText(envDraft);
      const trimmedCmd = cmdDraft.trim();
      if (selected.source.kind === "custom") {
        await call(
          commands.agentCustomSave({
            id: targetId,
            name: selected.name,
            command: trimmedCmd || selected.command,
            args: argsDraft.trim() ? argsDraft.trim().split(/\s+/) : [],
            env: parsedEnv,
          }),
        );
      } else {
        await call(commands.agentSetEnv(targetId, parsedEnv));
        if (!selected.commandReadOnlyReason) {
          await call(commands.agentSetCommand(targetId, trimmedCmd || null));
        }
      }
      if (selectedIdRef.current === targetId) setSaveNotice(tx("Saved"));
      await refreshAll();
      onChanged?.();
    } catch (e) {
      if (selectedIdRef.current === targetId) setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingEnv(false);
    }
  };

  const handleSaveInstructions = async () => {
    if (!selected) return;
    const targetId = selected.id;
    const draft = instructionsDraft;
    setSavingInstructions(true);
    setErrorBanner(null);
    try {
      await call(commands.agentSaveSystemInstructions(targetId, draft));
      if (selectedIdRef.current === targetId) {
        setInstructions((prev) => ({ ...(prev ?? { path: instructions?.path }), content: draft }));
        setSaveNotice(tx("Saved"));
      }
    } catch (e) {
      if (selectedIdRef.current === targetId) setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingInstructions(false);
    }
  };

  const handleSavePanel = async () => {
    if (!selected) return;
    const targetId = selected.id;
    setSavingConfig(true);
    setErrorBanner(null);
    try {
      const spec = agentPanel(targetId);
      const configValues: Record<string, string> = {};
      // `source: "env"` 字段由面板控件直接写入 `envDraft`，不可用 `configDraft` 覆写清空
      const envValues = parseEnvText(envDraft);
      for (const field of spec?.fields ?? []) {
        if (field.source === "config") {
          configValues[field.key] = (configDraft[field.key] ?? "").trim();
        }
      }
      if (Object.keys(configValues).length > 0) {
        await call(commands.agentConfigSet(targetId, configValues));
      }
      if (spec?.fields.some((field) => field.source === "env")) {
        await call(commands.agentSetEnv(targetId, envValues));
      }
      if (selectedIdRef.current === targetId) setSaveNotice(tx("Saved"));
      await refreshAll();
      onChanged?.();
    } catch (e) {
      if (selectedIdRef.current === targetId) setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSaveRawConfig = async (overrideRaw?: string) => {
    if (!selected) return;
    const targetId = selected.id;
    const nextRaw = typeof overrideRaw === "string" ? overrideRaw : rawConfigDraft;
    setSavingRawConfig(true);
    setErrorBanner(null);
    try {
      await call(commands.agentConfigSetRaw(targetId, nextRaw));
      const refreshed = await call(commands.agentConfigGet(targetId));
      if (selectedIdRef.current === targetId) {
        setConfigFile(refreshed.path ? refreshed : null);
        setConfigDraft({ ...refreshed.values });
        setRawConfigDraft(refreshed.rawContent ?? nextRaw);
        setSaveNotice(tx("Saved"));
      }
    } catch (e) {
      if (selectedIdRef.current === targetId) setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingRawConfig(false);
    }
  };

  const handleRefreshAuth = async () => {
    if (!selected) return;
    const targetId = selected.id;
    setCheckingAuth(true);
    try {
      const next = await call(commands.agentAuthStatus(targetId));
      if (selectedIdRef.current === targetId) setAuthStatus(next);
    } finally {
      if (selectedIdRef.current === targetId) setCheckingAuth(false);
    }
  };

  const handleSignOut = async () => {
    if (!selected) return;
    const targetId = selected.id;
    setSigningOut(true);
    setErrorBanner(null);
    try {
      await call(commands.agentSignOut(targetId));
      const next = await call(commands.agentAuthStatus(targetId));
      if (selectedIdRef.current === targetId) {
        setAuthStatus(next);
        setSaveNotice(tx("Signed out"));
      }
    } catch (e) {
      if (selectedIdRef.current === targetId) setErrorBanner(e instanceof Error ? e.message : String(e));
    } finally {
      if (selectedIdRef.current === targetId) setSigningOut(false);
    }
  };

  /** 卸载 / 删除：自定义 Agent 删除配置，Registry Agent 卸载，内置 Agent 真实卸载 TangWorks 托管的 CLI/适配器文件（不隐藏卡片） */
  const handleUninstallOrRemove = async (p: AgentProvider_Serialize) => {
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
        setInstallStatus((prev) => ({ ...prev, [p.id]: "running" }));
        setInstallLogs((prev) => ({ ...prev, [p.id]: [`Uninstalling managed files for ${p.name}…`] }));
        const removed = await call(commands.agentCliUninstall(p.id));
        setInstallLogs((prev) => ({
          ...prev,
          [p.id]: [
            ...(prev[p.id] ?? []),
            removed
              ? `✓ Uninstalled TangWorks-managed CLI / adapter for ${p.name}.`
              : `No TangWorks-managed installation found for ${p.name} (it may be installed globally on system PATH).`,
          ],
        }));
        setInstallStatus((prev) => ({ ...prev, [p.id]: "ok" }));
        await refreshAll();
        void runDiagnose(p.id);
        onChanged?.();
      }
    } catch (e) {
      setInstallStatus((prev) => ({ ...prev, [p.id]: "error" }));
      setErrorBanner(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleCheck = (key: string) => setExpandedChecks((prev) => ({ ...prev, [key]: !prev[key] }));

  const selectedProbe = selected ? probes[selected.id] : undefined;
  const selectedPreflight = selected ? preflights[selected.id] : undefined;
  const selectedUpdate = selected ? updateChecks[selected.id] : undefined;
  const selectedHealth = selected ? resolveAgentHealth(selected, selectedProbe, selectedUpdate) : "fail";
  const selectedGuide = selected ? getCodegInstallGuide(selected.id) : null;
  const selectedReg = selected ? registryById.get(selected.id) : undefined;
  const selectedEnabled = selected ? !disabledIds.includes(selected.id) : true;
  const selectedInstallStatus = selected ? installStatus[selected.id] : undefined;
  const panel = selected ? agentPanel(selected.id) : null;
  const checks = selectedPreflight?.checks ?? [];
  const hasAutoInstall = Boolean(
    selected?.cliInstallCommand ||
    selectedReg ||
    selected?.distribution === "uvx" ||
    selected?.distribution === "binary" ||
    selectedGuide?.command,
  );
  const canUpgrade = selectedUpdate?.status === "available" || selectedUpdate?.status === "permission";

  const versionSummaryText = () => {
    if (!selected) return "";
    if (!selected.installed && selectedProbe?.error) {
      return selectedProbe.error;
    }
    if (!selected.installed) {
      const node = selected.nodeRequired ? ` (Node.js ${selected.nodeRequired}+)` : "";
      return tx("CLI not found on PATH. Click Install CLI to install.") + node;
    }
    if (selectedUpdate?.status === "available" || selectedUpdate?.status === "permission") {
      return `${tx("Recommended")}: ${selectedUpdate.latest} · ${tx("Local")}: ${selectedUpdate.current}`;
    }
    if (selectedUpdate?.status === "current" || selectedUpdate?.status === "updated") {
      return `${tx("Local")}: v${selectedUpdate.current}`;
    }
    if (selectedProbe?.version) {
      return `${tx("Local")}: v${selectedProbe.version}`;
    }
    return tx("Installed and ready on PATH.");
  };

  const displayedChecks =
    checks.length > 0
      ? checks
      : selected
        ? [
            {
              id: "version",
              label: "Version Status",
              status: selectedHealth === "pass" ? "pass" : selectedHealth === "warn" ? "warn" : "fail",
              summary: versionSummaryText(),
              detail: null,
              fixes: [],
            },
            {
              id: "adapter",
              label: "ACP Adapter",
              status: selected.installed ? "pass" : "fail",
              summary: formatLaunchCommand(selected),
              detail: null,
              fixes: [],
            },
            {
              id: "platform",
              label: "Platform",
              status: "pass",
              summary: `${navigator.platform} · ${formatLaunchCommand(selected)}`,
              detail: null,
              fixes: [],
            },
          ]
        : [];

  return (
    <div className={styles.page}>
      <AddCustomAgentDialog
        open={addCustomOpen}
        onClose={() => setAddCustomOpen(false)}
        onAdded={() => {
          void refreshAll();
          onChanged?.();
        }}
      />
      <AgentDiagnosticsDialog
        open={diagnosticsOpen}
        onClose={() => setDiagnosticsOpen(false)}
        agentId={selected?.id}
        agentName={selected?.name}
      />

      {errorBanner && <div className={styles.errorBanner}>{errorBanner}</div>}

      {/* IDEA Islands 左列表右详情 Split 布局 */}
      <div className={styles.split}>
        <aside className={styles.listPane}>
          <div className={styles.listToolbar}>
            <SearchField
              className={styles.searchField}
              value={query}
              onChange={setQuery}
              placeholder={tx("Search agents")}
              aria-label={tx("Search agents")}
            />
            <IconButton icon="plus" title={tx("Add Custom Agent")} onClick={() => setAddCustomOpen(true)} />
            <IconButton icon="refresh" title={tx("Refresh")} disabled={loading} onClick={() => void refreshAll()} />
          </div>

          <div className={styles.listScroll} role="listbox" aria-label={tx("Agent List")}>
            {visibleProviders.map((p) => {
              const isSelected = selected?.id === p.id;
              const isChecking = probingIds.has(p.id) || installingId === p.id || upgradingId === p.id;
              const isDisabled = disabledIds.includes(p.id);
              const health = resolveAgentHealth(p, probes[p.id], updateChecks[p.id]);
              return (
                <div
                  key={p.id}
                  role="option"
                  aria-selected={isSelected}
                  draggable={!query.trim()}
                  onDragStart={(e) => {
                    setDraggedId(p.id);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(e) => {
                    if (!draggedId || draggedId === p.id) return;
                    e.preventDefault();
                    setDragOverId(p.id);
                  }}
                  onDragLeave={() => {
                    if (dragOverId === p.id) setDragOverId(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (draggedId && draggedId !== p.id) {
                      reorderAgent(allOrderedIds, draggedId, p.id);
                    }
                    setDraggedId(null);
                    setDragOverId(null);
                  }}
                  onDragEnd={() => {
                    setDraggedId(null);
                    setDragOverId(null);
                  }}
                  className={clsx(
                    styles.listRow,
                    isSelected && styles.listRowSelected,
                    isDisabled && styles.listRowDisabled,
                    dragOverId === p.id && styles.listRowDragOver,
                  )}
                >
                  <span className={styles.dragGrip} aria-hidden="true" title={tx("Drag to reorder")}>
                    ⋮⋮
                  </span>
                  <button type="button" className={styles.listRowBtn} onClick={() => setSelectedId(p.id)}>
                    <Icon name={providerIcon(p.id)} size={15} className={styles.agentIcon} />
                    <span className={styles.agentItemName}>{p.name}</span>
                    {!isDisabled && health !== "fail" && <span className={styles.activeDot} />}
                  </button>
                  <button
                    type="button"
                    className={clsx(
                      styles.statusPill,
                      isChecking
                        ? styles.pillChecking
                        : isDisabled
                          ? styles.pillMuted
                          : health === "pass"
                            ? styles.pillPass
                            : health === "warn"
                              ? styles.pillWarn
                              : styles.pillFail,
                    )}
                    title={tx("Diagnose")}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedId(p.id);
                      void runDiagnose(p.id);
                    }}
                  >
                    {isChecking ? (
                      <Spinner size={10} />
                    ) : (
                      <>
                        <span>
                          {isDisabled ? tx("Off") : health === "pass" ? "PASS" : health === "warn" ? "WARN" : "FAIL"}
                        </span>
                        <Icon name="refresh" size={10} />
                      </>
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
              {/* 详情头部：图标 + 名称 + 类型/ACP 标签 + Toggle Switch */}
              <div className={styles.detailHeader}>
                <div className={styles.detailHeaderLeft}>
                  <div className={styles.detailTitleRow}>
                    <Icon name={providerIcon(selected.id)} size={20} />
                    <h3 className={styles.detailName}>{selected.name}</h3>
                    <Badge tone="neutral">{kindBadgeLabel(selected)}</Badge>
                    <Badge tone="neutral">ACP</Badge>
                    {selected.pinnedVersion && <Badge tone="neutral">v{selected.pinnedVersion}</Badge>}
                  </div>
                  <p className={styles.detailDesc}>
                    {selectedReg?.description || formatLaunchCommand(selected)}
                    {selectedGuide?.url && (
                      <>
                        {" · "}
                        <button
                          type="button"
                          className={styles.linkBtn}
                          onClick={() => void openExternalUrl(selectedGuide.url)}
                        >
                          <T>Website</T>
                        </button>
                      </>
                    )}
                  </p>
                  {selected.adapterRelation && (
                    <p className={styles.detailAdapter}>
                      {localizeAdapterRelation(selected.id, selected.adapterRelation, tx)}
                    </p>
                  )}
                </div>

                {/* Codeg 同款启用开关（IDEA 精致 Switch） */}
                <button
                  type="button"
                  role="switch"
                  aria-checked={selectedEnabled}
                  aria-label={tx("Enabled")}
                  className={clsx(styles.switchTrack, selectedEnabled && styles.switchOn)}
                  onClick={() => setAgentEnabled(selected.id, !selectedEnabled)}
                >
                  <span className={styles.switchThumb} />
                </button>
              </div>

              {/* 预检项分组：结构化 3~5 项，来自后端 `agent_preflight` */}
              <div className={styles.sectionHeadingRow}>
                <span className={styles.sectionHeading}>
                  <T>Preflight checks</T> ({displayedChecks.length})
                </span>
                <span className={styles.sectionRule} />
                <div className={styles.preflightBtns}>
                  <Button size="small" onClick={() => setDiagnosticsOpen(true)}>
                    <Icon name="info" size={12} />
                    <T>Diagnose</T>
                  </Button>
                  <Button
                    size="small"
                    disabled={probingIds.has(selected.id)}
                    onClick={() => void runDiagnose(selected.id)}
                  >
                    {probingIds.has(selected.id) ? <Spinner size={11} /> : <Icon name="refresh" size={12} />}
                    <T>Refresh</T>
                  </Button>
                </div>
              </div>

              <div className={styles.checkList}>
                {displayedChecks.map((check) => (
                  <div key={check.id} className={styles.checkRowWrap}>
                    <button type="button" className={styles.checkRow} onClick={() => toggleCheck(check.id)}>
                      <Icon
                        name={(expandedChecks[check.id] ?? check.id === "version") ? "chevron-down" : "chevron-right"}
                        size={12}
                      />
                      <span className={styles.checkLabel}>{localizeCheckLabel(check.label, tx)}</span>
                      <span
                        className={clsx(
                          styles.statusText,
                          check.status === "pass"
                            ? styles.tagPass
                            : check.status === "warn"
                              ? styles.tagWarn
                              : styles.tagFail,
                        )}
                      >
                        {check.status.toUpperCase()}
                      </span>
                    </button>
                    {(expandedChecks[check.id] ?? check.id === "version") && (
                      <div className={styles.versionDetail}>
                        <div className={styles.versionText}>{localizeCheckSummary(check.summary, tx)}</div>
                        {check.detail && <div className={styles.checkDetail}>{check.detail}</div>}
                        <div className={styles.versionActions}>
                          {check.fixes.map((fix) => (
                            <Button
                              key={`${fix.kind}-${fix.label}-${fix.payload}`}
                              size="small"
                              variant={fix.kind === "install" || fix.kind === "upgrade" ? "primary" : "secondary"}
                              disabled={
                                (fix.kind === "install" && (installingId !== null || upgradingId !== null)) ||
                                (fix.kind === "upgrade" &&
                                  (installingId !== null || upgradingId !== null || !selectedUpdate))
                              }
                              onClick={() => {
                                if (fix.kind === "openUrl") void openExternalUrl(fix.payload);
                                else if (fix.kind === "install") void handleStreamedInstall(selected);
                                else if (fix.kind === "upgrade" && selectedUpdate)
                                  void handleUpgrade(selected, selectedUpdate);
                                else if (fix.kind === "copyCommand") void copyText(fix.payload);
                                else if (fix.kind === "uninstall") void handleUninstallOrRemove(selected);
                                else setShowCustomInstall(true);
                              }}
                            >
                              {localizeFixLabel(fix.label, tx)}
                            </Button>
                          ))}
                          {check.id === "version" && (
                            <>
                              {canUpgrade && selectedUpdate && (
                                <Button
                                  size="small"
                                  variant="primary"
                                  disabled={upgradingId !== null || installingId !== null}
                                  onClick={() => void handleUpgrade(selected, selectedUpdate)}
                                >
                                  {upgradingId === selected.id ? (
                                    <Spinner size={11} />
                                  ) : (
                                    <Icon name="download" size={12} />
                                  )}
                                  <T>Upgrade</T>
                                </Button>
                              )}
                              {!selected.installed && (
                                <>
                                  {hasAutoInstall &&
                                    (installingId === selected.id ? (
                                      <Button size="small" onClick={handleCancelInstall}>
                                        <T>Cancel</T>
                                      </Button>
                                    ) : !check.fixes.some((f) => f.kind === "install") ? (
                                      <Button
                                        size="small"
                                        variant="primary"
                                        disabled={installingId !== null}
                                        onClick={() => void handleStreamedInstall(selected)}
                                      >
                                        <Icon name="download" size={12} />
                                        <T>Install CLI</T>
                                      </Button>
                                    ) : null)}
                                  {selectedGuide?.command && (
                                    <Button
                                      size="small"
                                      variant={hasAutoInstall ? "secondary" : "primary"}
                                      onClick={() => {
                                        void copyText(selectedGuide.command).then(() => setCopiedNotice(true));
                                      }}
                                    >
                                      <Icon name="copy" size={12} />
                                      {copiedNotice ? <T>Copied</T> : <T>Copy Install Command</T>}
                                    </Button>
                                  )}
                                </>
                              )}
                              <Button size="small" onClick={() => void handleUninstallOrRemove(selected)}>
                                <Icon name="trash" size={12} />
                                <T>Uninstall</T>
                              </Button>
                              <Button size="small" onClick={() => setShowCustomInstall((v) => !v)}>
                                <T>Custom Install</T>
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {/* 适配器 vs 原厂 CLI 说明 */}
              {selectedPreflight?.adapter && (
                <div className={styles.adapterCard}>
                  <div className={styles.adapterTitle}>
                    <Icon name="info" size={13} />
                    <span>
                      <T>ACP adapter</T>: {selectedPreflight.adapter.adapterPackage}
                    </span>
                  </div>
                  <div className={styles.adapterBody}>
                    {selectedPreflight.adapter.nativePath
                      ? `${selectedPreflight.adapter.nativeLabel}: ${selectedPreflight.adapter.nativePath}`
                      : `${selectedPreflight.adapter.nativeLabel}: ${tx("Not found")}`}
                    {" · "}
                    {selectedPreflight.adapter.sharedConfigDir}
                    {selectedPreflight.adapter.nativeRequired && ` · ${tx("Required runtime")}`}
                  </div>
                </div>
              )}

              {/* 实时安装/升级日志面板（主题自适应） */}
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

              {/* 自定义安装 / 启动可执行文件覆写 */}
              {showCustomInstall && (
                <div className={styles.customInstallBox}>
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
                        readOnly={selected.source.kind !== "custom"}
                        placeholder={selected.args.join(" ")}
                        onChange={(e) => setArgsDraft(e.target.value)}
                      />
                    </label>
                  </div>
                </div>
              )}

              {/* 环境变量 */}
              <div className={styles.sectionHeadingRow}>
                <span className={styles.sectionHeading}>
                  <T>Environment variables</T>
                </span>
                <span className={styles.sectionRule} />
              </div>
              <textarea
                className={styles.envTextarea}
                rows={5}
                value={envDraft}
                placeholder={"ANTHROPIC_BASE_URL=https://...\nANTHROPIC_AUTH_TOKEN=sk-..."}
                onChange={(e) => setEnvDraft(e.target.value)}
              />

              {/* HostToolsPolicy：由 Agent 自行处理文件与命令 */}
              <div className={styles.panelCard}>
                <div className={styles.panelCardText}>
                  <div className={styles.panelCardTitle}>
                    <T>Agent handles files and commands itself</T>
                  </div>
                  <div className={styles.panelCardHint}>
                    <T>
                      TangWorks stops advertising fs and terminal channels and hides delegation, so the agent's own
                      sandbox and permission rules apply. Only enable this when the agent has a sandbox configured.
                    </T>
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={hostToolsAgentMode(envDraft)}
                  aria-label={tx("Agent handles files and commands itself")}
                  className={clsx(styles.switchTrack, hostToolsAgentMode(envDraft) && styles.switchOn)}
                  onClick={() => setEnvDraft((prev) => setHostToolsAgentMode(prev, !hostToolsAgentMode(prev)))}
                >
                  <span className={styles.switchThumb} />
                </button>
              </div>

              {/* 保存环境变量（与 Codeg 布局一致，紧跟在环境变量与 HostTools 卡片下方） */}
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

              {/* 系统级提示词（写回各厂商自己的全局指令文件） */}
              {instructions?.path && (
                <>
                  <div className={styles.sectionHeadingRow}>
                    <span className={styles.sectionHeading}>
                      <T>System instructions</T>
                    </span>
                    <span className={styles.sectionRule} />
                  </div>
                  <div className={styles.instructionsPath} title={instructions.path}>
                    <Icon name="file" size={12} />
                    <span>{instructions.path}</span>
                    <IconButton icon="copy" title={tx("Copy")} onClick={() => void copyText(instructions.path ?? "")} />
                  </div>
                  <textarea
                    className={styles.envTextarea}
                    rows={5}
                    value={instructionsDraft}
                    placeholder={"Global instructions this agent loads in every workspace…"}
                    onChange={(e) => setInstructionsDraft(e.target.value)}
                  />
                  <div className={styles.saveBar}>
                    {instructionsDraft !== (instructions.content ?? "") && (
                      <Button size="small" onClick={() => setInstructionsDraft(instructions.content ?? "")}>
                        <T>Discard</T>
                      </Button>
                    )}
                    <Button
                      size="small"
                      variant="primary"
                      disabled={savingInstructions}
                      onClick={() => void handleSaveInstructions()}
                    >
                      {savingInstructions && <Spinner size={12} />}
                      <T>Save instructions</T>
                    </Button>
                  </div>
                </>
              )}

              {/* Agent 专属配置面板（1:1 对齐 Codeg 卡片分区、认证状态、退出登录与原始配置编辑器） */}
              {panel && (
                <>
                  <div className={styles.sectionHeadingRow}>
                    <span className={styles.sectionHeading}>{panel.title}</span>
                    <span className={styles.sectionRule} />
                  </div>
                  <p className={styles.panelDescription}>{panel.description}</p>

                  {/* 认证状态条 */}
                  {panel.supportsAuthStatus && (
                    <div className={styles.authStatusBar}>
                      <div className={styles.authStatusMain}>
                        <Badge
                          tone={
                            authStatus?.status === "loggedIn"
                              ? "success"
                              : authStatus?.status === "notLoggedIn"
                                ? "warning"
                                : "neutral"
                          }
                        >
                          {checkingAuth
                            ? tx("Checking…")
                            : authStatus?.status === "loggedIn"
                              ? tx("Signed in")
                              : authStatus?.status === "notLoggedIn"
                                ? tx("Not signed in")
                                : authStatus?.status === "notInstalled"
                                  ? tx("Not installed")
                                  : tx("Unknown")}
                        </Badge>
                        {authStatus?.detail && <span className={styles.authStatusDetail}>{authStatus.detail}</span>}
                      </div>
                      <Button size="small" disabled={checkingAuth} onClick={() => void handleRefreshAuth()}>
                        {checkingAuth ? <Spinner size={11} /> : <Icon name="refresh" size={11} />}
                        <T>Refresh</T>
                      </Button>
                    </div>
                  )}

                  {/* 官方终端登录命令 */}
                  {panel.loginCommands?.map((item) => (
                    <div key={item.command}>
                      {item.label && <div className={styles.loginCmdLabel}>{item.label}</div>}
                      <div className={styles.commandRow}>
                        <code>{item.command}</code>
                        <IconButton icon="copy" title={tx("Copy")} onClick={() => void copyText(item.command)} />
                      </div>
                    </div>
                  ))}

                  {/* 退出登录卡片（如 Google Antigravity） */}
                  {panel.supportsSignOut && (
                    <div className={styles.panelCard}>
                      <div className={styles.panelCardText}>
                        <div className={styles.panelCardTitle}>
                          <T>Signed into the wrong account?</T>
                        </div>
                        {panel.signOutHint && <div className={styles.panelCardHint}>{panel.signOutHint}</div>}
                      </div>
                      <Button size="small" disabled={signingOut} onClick={() => void handleSignOut()}>
                        {signingOut && <Spinner size={11} />}
                        <T>Sign out</T>
                      </Button>
                    </div>
                  )}

                  {/* 只读配置文件路径说明（如 Antigravity 的 settings.json） */}
                  {panel.configPathHint && configFile?.path && (
                    <div className={styles.panelSectionCard}>
                      <div className={styles.panelCardHint}>{panel.configPathHint}</div>
                      <div className={styles.instructionsPath} title={configFile.path}>
                        <Icon name="file" size={12} />
                        <span>{configFile.path}</span>
                      </div>
                    </div>
                  )}

                  {/* TangWorker 供应商与模型配置已独立至「设置 › 智能体 › TangWorker」宽屏页，此处仅保留快捷入口 */}
                  {selected.id === "tangworker" && (
                    <div className={styles.panelCard}>
                      <div className={styles.panelCardText}>
                        <div className={styles.panelCardTitle}>{tx("Providers & Models")}</div>
                        <div className={styles.panelCardHint}>
                          {tx(
                            "Configure built-in or custom providers, API keys, and per-model capabilities (image, video, context window, thinking level) on the dedicated TangWorker settings page.",
                          )}
                        </div>
                      </div>
                      <Button
                        size="small"
                        variant="primary"
                        onClick={() => void executeAction("file.settings", TANGWORKER_PAGE)}
                      >
                        <Icon name="settings" size={13} />
                        {tx("Open TangWorker Settings")}
                      </Button>
                    </div>
                  )}

                  {/* OpenCode 专属可视化配置（Provider 管理 / 权限 / 行为 / 插件） */}
                  {selected.id === "opencode" && (
                    <OpenCodeConfigPanel
                      rawConfigDraft={rawConfigDraft}
                      onChangeRawConfig={setRawConfigDraft}
                      onSaveRawConfig={handleSaveRawConfig}
                      onReloadConfig={() => {
                        void call(commands.agentConfigGet("opencode")).then((next) => {
                          setConfigFile(next.path ? next : null);
                          setRawConfigDraft(next.rawContent ?? "");
                          setConfigDraft({ ...next.values });
                        });
                      }}
                      saving={savingRawConfig}
                    />
                  )}

                  {/* 分组配置卡片 */}
                  {panel.sections.map((section) => {
                    const inputFields = section.fields.filter((field) => field.kind !== "toggle");
                    const toggleFields = section.fields.filter((field) => field.kind === "toggle");
                    return (
                      <div key={section.title} className={styles.panelSectionCard}>
                        <div className={styles.panelSectionHeader}>
                          <div className={styles.panelSectionTitle}>{section.title}</div>
                          {section.description && <div className={styles.panelCardHint}>{section.description}</div>}
                        </div>
                        {inputFields.length > 0 && (
                          <div className={styles.panelGrid}>
                            {inputFields.map((field) => {
                              const env = parseEnvText(envDraft);
                              const value =
                                field.source === "config" ? (configDraft[field.key] ?? "") : (env[field.key] ?? "");
                              const write = (next: string) => {
                                if (field.source === "config") {
                                  setConfigDraft((prev) => ({ ...prev, [field.key]: next }));
                                } else {
                                  setEnvDraft((prev) => {
                                    const current = parseEnvText(prev);
                                    if (next) current[field.key] = next;
                                    else delete current[field.key];
                                    return envToText(current);
                                  });
                                }
                              };
                              return (
                                <label key={field.key} className={styles.fieldGroup}>
                                  <span className={styles.fieldLabel}>{field.label}</span>
                                  {field.kind === "select" ? (
                                    <select
                                      className={styles.input}
                                      value={value}
                                      onChange={(e) => write(e.target.value)}
                                    >
                                      <option value="">—</option>
                                      {field.options?.map((option) => (
                                        <option key={option.value} value={option.value}>
                                          {option.label}
                                        </option>
                                      ))}
                                    </select>
                                  ) : field.kind === "password" ? (
                                    <div className={styles.passwordWrap}>
                                      <input
                                        type={revealedSecrets[`${selected.id}:${field.key}`] ? "text" : "password"}
                                        className={styles.input}
                                        value={value}
                                        placeholder={field.placeholder}
                                        onChange={(e) => write(e.target.value)}
                                      />
                                      <Button
                                        size="small"
                                        onClick={() =>
                                          setRevealedSecrets((prev) => ({
                                            ...prev,
                                            [`${selected.id}:${field.key}`]: !prev[`${selected.id}:${field.key}`],
                                          }))
                                        }
                                      >
                                        {revealedSecrets[`${selected.id}:${field.key}`] ? tx("Hide") : tx("Show")}
                                      </Button>
                                    </div>
                                  ) : (
                                    <input
                                      type="text"
                                      className={styles.input}
                                      value={value}
                                      placeholder={field.placeholder}
                                      onChange={(e) => write(e.target.value)}
                                    />
                                  )}
                                  {field.help && <span className={styles.panelCardHint}>{field.help}</span>}
                                </label>
                              );
                            })}
                          </div>
                        )}
                        {toggleFields.map((field) => {
                          const env = parseEnvText(envDraft);
                          const value =
                            field.source === "config" ? (configDraft[field.key] ?? "") : (env[field.key] ?? "");
                          const on = value === "1" || value.toLowerCase() === "true";
                          const toggle = () => {
                            const next = on ? "0" : "1";
                            if (field.source === "config") {
                              setConfigDraft((prev) => ({ ...prev, [field.key]: next }));
                            } else {
                              setEnvDraft((prev) => {
                                const current = parseEnvText(prev);
                                current[field.key] = next;
                                return envToText(current);
                              });
                            }
                          };
                          return (
                            <div key={field.key} className={styles.panelCard}>
                              <div className={styles.panelCardText}>
                                <div className={styles.panelCardTitle}>{field.label}</div>
                                {field.help && <div className={styles.panelCardHint}>{field.help}</div>}
                              </div>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={on}
                                aria-label={field.label}
                                className={clsx(styles.switchTrack, on && styles.switchOn)}
                                onClick={toggle}
                              >
                                <span className={styles.switchThumb} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}

                  {panel.fields.length > 0 && (
                    <div className={styles.saveBar}>
                      <Button
                        size="small"
                        variant="primary"
                        disabled={savingConfig}
                        onClick={() => void handleSavePanel()}
                      >
                        {savingConfig && <Spinner size={12} />}
                        <T>Save</T>
                      </Button>
                    </div>
                  )}

                  {/* 高级：原始配置文件折叠编辑器 */}
                  {panel.supportsRawConfig && configFile?.path && !configFile.readOnly && (
                    <div className={styles.panelSectionCard}>
                      <button
                        type="button"
                        className={styles.rawConfigToggle}
                        onClick={() => setRawConfigOpen((v) => !v)}
                      >
                        <Icon name={rawConfigOpen ? "chevron-down" : "chevron-right"} size={12} />
                        <T>Advanced: Edit raw config file</T>
                        <span className={styles.panelFile}>{configFile.path}</span>
                      </button>
                      {rawConfigOpen && (
                        <>
                          <textarea
                            className={styles.envTextarea}
                            rows={10}
                            value={rawConfigDraft}
                            onChange={(e) => setRawConfigDraft(e.target.value)}
                          />
                          <div className={styles.saveBar}>
                            <Button
                              size="small"
                              variant="primary"
                              disabled={savingRawConfig}
                              onClick={() => void handleSaveRawConfig()}
                            >
                              {savingRawConfig && <Spinner size={12} />}
                              <T>Save file</T>
                            </Button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
