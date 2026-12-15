/**
 * 1:1 复刻 Codeg 右侧「会话详情」（SessionDetailsTab + SessionDetailsInsights）：
 *  - 顶部身份区：28px Agent 图标 + 右下角状态圆点、双行粗体标题、Provider · Model 副标题
 *  - 三栏圆角统计条（竖线分隔）：Git 分支 | 会话 ID（点击复制）| 会话索引/状态
 *  - 「计划任务」分区：分段式彩色进度条（绿=完成、蓝=进行中、灰=待办）+ 20px 左栏状态图标 + 删除线已完成项
 *  - 「消息导航」分区：按用户提问轮次编号（1..N，当前轮蓝底白字圆标）、运行中实时耗时、涉及文件数可展开点击预览、点击平滑滚至对应消息
 *  - 草稿态（未发送首条消息）：展示灰显预览分组与引导提示，不显示宿主项目名或内部路径
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import type { AgentEntry, AgentPlanItem, AgentTask, AgentTeamMember } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { Button, Icon, Spinner, T, copyText } from "@/ui";
import { fileIconName } from "@/ui/icons";
import {
  createAskSession,
  detachSubsession,
  removeAgentTeamMember,
  setAgentTeamEnabled,
  upsertAgentTeamMember,
  useAgents,
} from "@/features/agents/store";
import { filterSupersededLegacyProviders } from "@/features/agents/providerOptions";
import { showError } from "@/workbench/messages";
import type { SessionDrawerTarget } from "@/features/agents/session/drawerContext";
import styles from "./SessionDetailsPanel.module.css";

interface TurnChangedFile {
  path: string;
  added: number;
  removed: number;
  kind: "added" | "modified" | "deleted";
}

interface TurnChildRef {
  key: string;
  title: string;
  status: string;
  target: SessionDrawerTarget;
}

interface MessageNavTurn {
  key: string;
  index: number;
  /** Absolute turn number in the whole conversation (1-based; paginated windows shift it). */
  label: number;
  title: string;
  timeMs: number | null;
  doneMs: number | null;
  files: TurnChangedFile[];
  subagents: TurnChildRef[];
  added: number;
  removed: number;
}

/** 规范化工具上报路径并解析相对路径，避免 Windows 前导斜杠 `/D:/...` 触发 `os error 123`。 */
function normalizeTurnPath(raw: string, cwd?: string): string {
  let s = raw.trim();
  if (!s) return s;
  if (/^file:\/\//i.test(s)) {
    const local = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(s);
    if (local?.[1]) {
      try {
        s = decodeURIComponent(local[1]);
      } catch {
        s = local[1];
      }
    }
  }
  s = s.replace(/^\/+(?=[A-Za-z]:[\\/])/, "");
  if (/^[A-Za-z]:[\\/]/.test(s)) return s.replace(/\\/g, "/");
  if (s.startsWith("/") || s.startsWith("\\\\")) return s;
  if (cwd) {
    const base = cwd
      .trim()
      .replace(/^\/+(?=[A-Za-z]:[\\/])/, "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (base) return `${base}/${s.replace(/\\/g, "/").replace(/^\.\//, "")}`;
  }
  return s.replace(/\\/g, "/");
}

function formatAge(ms: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  return `${Math.floor(diffHour / 24)}d`;
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min === 0) return `${sec}s`;
  return `${min}m ${sec}s`;
}

export interface SessionDetailsPanelProps {
  task: AgentTask | null;
  entries: readonly AgentEntry[] | undefined;
  agentIcon: string;
  isStandaloneChat: boolean;
  projectName: string;
  branch: string | null;
  onReviewDiff: () => void;
  onPreviewFile: (path: string) => void;
}

export function SessionDetailsPanel({
  task,
  entries,
  agentIcon,
  isStandaloneChat,
  projectName,
  branch,
  onReviewDiff,
  onPreviewFile,
}: SessionDetailsPanelProps) {
  const tx = useTx();
  const [askSectionOpen, setAskSectionOpen] = useState(true);
  const [askInputOpen, setAskInputOpen] = useState(false);
  const [askPrompt, setAskPrompt] = useState("");
  const [askSending, setAskSending] = useState(false);
  const [teamSectionOpen, setTeamSectionOpen] = useState(true);
  const [teamBusy, setTeamBusy] = useState(false);
  const [teamFormTaskId, setTeamFormTaskId] = useState<string | null>(null);
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [memberName, setMemberName] = useState("");
  const [memberRole, setMemberRole] = useState("");
  const [memberAgentType, setMemberAgentType] = useState("");
  const [memberModel, setMemberModel] = useState("");
  const rawProviders = useAgents((s) => s.providers);
  // 隐藏已被新版 ACP 适配器取代的旧版 Claude/Codex Legacy 条目，避免团队成员下拉重复
  const providers = useMemo(() => filterSupersededLegacyProviders(rawProviders), [rawProviders]);
  const teamFormOpen = Boolean(task && teamFormTaskId === task.id);
  const [planOpen, setPlanOpen] = useState(true);
  const [navOpen, setNavOpen] = useState(true);
  const [activeTurn, setActiveTurn] = useState<{ taskId: string; index: number } | null>(null);
  // 对齐 Codeg MessageNavList：默认自动展开最近一轮有修改文件的对话，点击其他轮或折叠箭头时再切换
  const [chosenFilesTurn, setChosenFilesTurn] = useState<{ taskId: string; key: string | null } | null>(null);
  const [copiedId, setCopiedId] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // 只跟踪「子会话相关字段」的签名：所有运行中会话的 usage / 正文更新不再重绘右侧详情面板
  const childTaskSignature = useAgents((s) => {
    if (!task) return "";
    let signature = "";
    for (const t of s.tasks.values()) {
      if (t.parentTaskId === task.id && (t.relation === "ask" || t.relation === "delegation")) {
        signature += `${t.id}\u0000${t.status}\u0000${t.title}\u0000${t.relation}\u0000${t.updatedMs}\n`;
      }
    }
    return signature;
  });
  const allTasks = useMemo(() => useAgents.getState().tasks, [childTaskSignature, task?.id]);
  // A paginated conversation starts at `startTurn`: the message nav shows absolute turn numbers.
  const entryStartTurn = useAgents((s) => (task ? (s.entryPages.get(task.id)?.startTurn ?? 0) : 0));

  // 当前会话归属的 Ask 提问子会话（按最新更新倒序）与全部子会话（用于按轮归属映射）
  const childSessions = useMemo(() => {
    if (!task) return [];
    return [...allTasks.values()]
      .filter((t) => t.parentTaskId === task.id && (t.relation === "ask" || t.relation === "delegation"))
      .sort((a, b) => (b.updatedMs ?? 0) - (a.updatedMs ?? 0));
  }, [allTasks, task]);
  const askSessions = useMemo(() => childSessions.filter((t) => t.relation === "ask"), [childSessions]);

  const openInSessionDrawer = useCallback((detail: SessionDrawerTarget) => {
    window.dispatchEvent(new CustomEvent("tangworks:open-session-drawer", { detail }));
  }, []);

  const resetTeamForm = useCallback(() => {
    setTeamFormTaskId(null);
    setEditingMemberId(null);
    setMemberName("");
    setMemberRole("");
    setMemberAgentType(providers[0]?.id ?? task?.provider ?? "");
    setMemberModel("");
  }, [providers, task?.provider]);

  const openAddTeamMember = useCallback(() => {
    if (!task) return;
    setEditingMemberId(null);
    setMemberName("");
    setMemberRole("");
    setMemberAgentType(providers[0]?.id ?? task.provider);
    setMemberModel("");
    setTeamFormTaskId(task.id);
  }, [providers, task]);

  const openEditTeamMember = useCallback(
    (member: AgentTeamMember) => {
      if (!task) return;
      setEditingMemberId(member.id);
      setMemberName(member.name);
      setMemberRole(member.role ?? "");
      setMemberAgentType(member.agentType);
      setMemberModel(member.model ?? "");
      setTeamFormTaskId(task.id);
    },
    [task],
  );

  const isRunning = task?.status === "running" || task?.status === "starting";

  // 运行中时每秒刷新一次计时，实现与 Codeg 一致的实时耗时跳动
  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  // 提取最新一次 Agent Plan 条目
  const planItems = useMemo<AgentPlanItem[]>(() => {
    const list = entries ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const e = list[i]!;
      if (e.type === "plan" && e.items.length > 0) {
        return e.items;
      }
    }
    return [];
  }, [entries]);

  const planDoneCount = useMemo(
    () => planItems.filter((item) => item.status === "completed" || item.status === "done").length,
    [planItems],
  );

  // 按用户提问轮次聚合消息导航及每轮实际修改/新增/删除的文件列表（对齐 Codeg MessageNavList）
  const turns = useMemo<MessageNavTurn[]>(() => {
    const list = entries ?? [];
    const cwd = task?.cwd;
    const out: MessageNavTurn[] = [];
    let current: MessageNavTurn | null = null;
    let fileMap = new Map<string, TurnChangedFile>();

    const finalize = (turn: MessageNavTurn | null) => {
      if (!turn) return;
      const files = [...fileMap.values()];
      turn.files = files;
      turn.added = files.reduce((s, f) => s + f.added, 0);
      turn.removed = files.reduce((s, f) => s + f.removed, 0);
    };

    const record = (rawPath: string, added: number, removed: number, kind: TurnChangedFile["kind"]) => {
      const path = normalizeTurnPath(rawPath, cwd);
      if (!path) return;
      const key = /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path;
      const prev = fileMap.get(key);
      if (!prev) {
        fileMap.set(key, { path, added, removed, kind });
      } else {
        prev.added += added;
        prev.removed += removed;
        if (kind === "deleted") prev.kind = "deleted";
      }
    };

    for (let i = 0; i < list.length; i += 1) {
      const e = list[i]!;
      if (e.type === "user") {
        if (!e.steered) {
          finalize(current);
          fileMap = new Map();
          const firstLine = e.text.trim().split(/\r?\n/)[0]?.trim() || tx("User message");
          current = {
            key: `turn-${out.length}-${i}`,
            index: out.length,
            label: out.length + 1 + entryStartTurn,
            title: firstLine,
            timeMs: e.sentMs ?? null,
            doneMs: e.doneMs ?? null,
            files: [],
            subagents: [],
            added: 0,
            removed: 0,
          };
          out.push(current);
        }
      } else if (e.type === "subagent" && current && task) {
        current.subagents.push({
          key: `sub:${e.id}`,
          title: e.title || e.description || e.id,
          status: e.status,
          target: { kind: "subagent", parentTaskId: task.id, subagentId: e.id },
        });
      } else if (e.type === "tool" && current) {
        const isDelete = e.kind === "delete";
        const isWriteLike = e.kind === "edit" || e.kind === "delete" || e.kind === "move";
        const seenInTool = new Set<string>();
        for (const diff of e.diffs ?? []) {
          if (!diff.path) continue;
          const norm = normalizeTurnPath(diff.path, cwd);
          seenInTool.add(/^[A-Za-z]:\//.test(norm) ? norm.toLowerCase() : norm);
          const kind: TurnChangedFile["kind"] = isDelete
            ? "deleted"
            : diff.removed === 0 && diff.added > 0 && /write|create|new/i.test(e.title)
              ? "added"
              : "modified";
          record(diff.path, diff.added ?? 0, diff.removed ?? 0, kind);
        }
        if (isWriteLike) {
          for (const loc of e.locations ?? []) {
            if (!loc) continue;
            const norm = normalizeTurnPath(loc, cwd);
            const key = /^[A-Za-z]:\//.test(norm) ? norm.toLowerCase() : norm;
            if (seenInTool.has(key)) continue;
            const kind: TurnChangedFile["kind"] = isDelete
              ? "deleted"
              : /write|create|new/i.test(e.title)
                ? "added"
                : "modified";
            record(loc, 0, 0, kind);
          }
        }
      }
    }
    finalize(current);
    // 将创建在各轮时间窗口内的跨智能体 Delegation / Ask 子会话并入对应轮次明细
    if (out.length > 0 && childSessions.length > 0) {
      for (const child of childSessions) {
        let matchedIdx = out.length - 1;
        for (let idx = out.length - 1; idx >= 0; idx -= 1) {
          const turnStart = out[idx]!.timeMs;
          if (turnStart != null && child.createdMs != null && child.createdMs >= turnStart - 500) {
            matchedIdx = idx;
            break;
          }
        }
        out[matchedIdx]!.subagents.push({
          key: `child:${child.id}`,
          title: child.title,
          status: child.status,
          target:
            child.relation === "ask" && task
              ? { kind: "ask", taskId: child.id, parentTaskId: task.id }
              : { kind: "delegation", taskId: child.id, title: child.title },
        });
      }
    }
    return out;
  }, [entries, task, childSessions, tx, entryStartTurn]);

  // 默认自动展开最近一轮有修改文件的对话（对齐 Codeg `chosen ? chosen.turnId : lastTurnId`）
  const defaultExpandedFilesTurn = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]!.files.length > 0) return turns[i]!.key;
    }
    return null;
  }, [turns]);
  const expandedFilesTurn =
    chosenFilesTurn && chosenFilesTurn.taskId === task?.id ? chosenFilesTurn.key : defaultExpandedFilesTurn;

  // 对齐 Codeg MessageNavList：运行中时将最新一轮置顶到「消息导航」最上方，历史轮次 1..N-1 展示在分割线下方
  const runningTurn = isRunning && turns.length > 0 ? turns[turns.length - 1]! : null;
  const listedTurns = useMemo(() => (runningTurn ? turns.slice(0, -1) : turns), [runningTurn, turns]);

  const jumpToTurn = useCallback(
    (index: number, turnKey?: string) => {
      if (!task) return;
      setActiveTurn({ taskId: task.id, index });
      if (turnKey) setChosenFilesTurn({ taskId: task.id, key: turnKey });
      // 交由可见的 Stream 组件处理：若目标轮次尚未渲染进 DOM（处于 ENTRY_BATCH 或分页窗口之外），
      // Stream 会自动展开批次/拉取全量历史并在布局完成后精准滚动定位。
      window.dispatchEvent(
        new CustomEvent("tangworks:jump-to-turn", {
          detail: { taskId: task.id, turn: index + entryStartTurn },
        }),
      );
    },
    [task, entryStartTurn],
  );

  const handleCopySessionId = () => {
    if (!task) return;
    void copyText(task.id).then(() => {
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1400);
    });
  };

  // 草稿态（新建会话，尚未发送第一条消息）：1:1 对齐 Codeg DraftSessionDetails
  if (!task) {
    return (
      <div className={styles.column}>
        <div className={styles.identity}>
          <div className={styles.avatarWrap}>
            <Icon name="toolwindow-agents" size={26} />
            <span className={clsx(styles.statusDot, styles.dotIdle)} />
          </div>
          <div className={styles.identityText}>
            <div className={styles.title}>{isStandaloneChat ? tx("Free Chat") : projectName}</div>
            <div className={styles.subtitle}>{tx("New Conversation")}</div>
          </div>
        </div>

        <div className={styles.statsCard}>
          <div className={styles.statCol}>
            <span className={styles.statValue}>{isStandaloneChat ? "—" : branch || "—"}</span>
            <span className={styles.statLabel}>
              <T>Git Branch</T>
            </span>
          </div>
          <div className={styles.statCol}>
            <span className={styles.statValue}>—</span>
            <span className={styles.statLabel}>
              <T>Session ID</T>
            </span>
          </div>
          <div className={styles.statCol}>
            <span className={styles.statValue}>{tx("Ready")}</span>
            <span className={styles.statLabel}>
              <T>Status</T>
            </span>
          </div>
        </div>

        <div className={styles.divider} />
        <div className={styles.draftRow}>
          <span className={styles.sectionIcon}>
            <Icon name="toolwindow-todo" size={14} />
          </span>
          <span>
            <T>Plan</T>
          </span>
        </div>
        <div className={styles.draftRow}>
          <span className={styles.sectionIcon}>
            <Icon name="toolwindow-documentation" size={14} />
          </span>
          <span>
            <T>Message Navigation</T>
          </span>
        </div>
        <p className={styles.draftHint}>
          <T>Send your first message to see the plan and message navigation here.</T>
        </p>
      </div>
    );
  }

  const statusDotClass =
    task.status === "running" || task.status === "starting"
      ? styles.dotRunning
      : task.status === "needsInput"
        ? styles.dotWarning
        : task.status === "failed"
          ? styles.dotError
          : styles.dotReady;

  const selectedTurnIdx =
    activeTurn && activeTurn.taskId === task.id ? activeTurn.index : Math.max(0, turns.length - 1);

  // 单轮导航渲染：同时用于顶部固定运行中轮次与下方历史轮次列表
  const renderTurnBlock = (turn: MessageNavTurn, pinnedRunning: boolean) => {
    const isCurrent = turn.index === selectedTurnIdx;
    const filesExpanded = expandedFilesTurn === turn.key;
    const hasDetails = turn.files.length > 0 || turn.subagents.length > 0;
    return (
      <div key={turn.key} className={styles.navTurnBlock}>
        <div className={styles.navTurnRow}>
          <button
            type="button"
            className={styles.navTurnMain}
            title={turn.title}
            onClick={() => jumpToTurn(turn.index, hasDetails ? turn.key : undefined)}
          >
            <span className={clsx(styles.navBadge, isCurrent && styles.navBadgeActive)}>{turn.label}</span>
            <span className={clsx(styles.navTitle, isCurrent && styles.navTitleActive)}>{turn.title}</span>
          </button>
          {pinnedRunning && turn.timeMs != null ? (
            <span className={styles.navRunningMeta}>
              <span className={styles.navRunningDot} />
              <span>{formatElapsed(nowMs - turn.timeMs)}</span>
            </span>
          ) : hasDetails ? (
            <button
              type="button"
              className={styles.navFilesBtn}
              title={tx("Files & sub-sessions")}
              onClick={() => setChosenFilesTurn({ taskId: task.id, key: filesExpanded ? null : turn.key })}
            >
              {turn.added > 0 && <span className={styles.statAdded}>+{turn.added}</span>}
              {turn.removed > 0 && <span className={styles.statRemoved}>−{turn.removed}</span>}
              {turn.subagents.length > 0 && (
                <>
                  <Icon name="toolwindow-agents" size={12} />
                  <span>{turn.subagents.length}</span>
                </>
              )}
              {turn.files.length > 0 && (
                <>
                  <Icon name="file-text" size={12} />
                  <span>{turn.files.length}</span>
                </>
              )}
              <Icon name={filesExpanded ? "chevron-down" : "chevron-right"} size={10} />
            </button>
          ) : turn.timeMs != null ? (
            <span className={styles.navAge}>{formatAge(turn.timeMs, nowMs)}</span>
          ) : null}
        </div>
        {filesExpanded && hasDetails && (
          <div className={styles.navFileSublist}>
            {turn.subagents.map((sub) => (
              <button
                key={sub.key}
                type="button"
                className={styles.turnChildRow}
                title={sub.title}
                onClick={() => openInSessionDrawer(sub.target)}
              >
                <Icon name="toolwindow-agents" size={12} />
                <span className={styles.askChildTitle}>{sub.title}</span>
                <span className={styles.sectionSummary}>{sub.status}</span>
              </button>
            ))}
            {turn.files.map((file) => (
              <button
                key={file.path}
                type="button"
                className={styles.navFileItem}
                disabled={file.kind === "deleted"}
                title={file.path}
                onClick={() => onPreviewFile(file.path)}
              >
                <Icon name={fileIconName(basename(file.path), file.path)} size={12} />
                <span className={clsx(styles.navFileName, file.kind === "deleted" && styles.navFileDeleted)}>
                  {basename(file.path)}
                </span>
                {(file.added > 0 || file.removed > 0) && (
                  <span className={styles.navFileStats}>
                    {file.added > 0 && <span className={styles.statAdded}>+{file.added}</span>}
                    {file.removed > 0 && <span className={styles.statRemoved}>−{file.removed}</span>}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={styles.column}>
      {/* 顶部会话身份信息（无外框，大图标 + 右下角状态圆点 + 粗体双行标题） */}
      <div className={styles.identity}>
        <div className={styles.avatarWrap}>
          <Icon name={agentIcon} size={26} />
          <span className={clsx(styles.statusDot, statusDotClass)} />
        </div>
        <div className={styles.identityText}>
          <div className={styles.title} title={task.title}>
            {task.title}
          </div>
          <div className={styles.subtitle}>
            {task.provider}
            {task.model ? ` · ${task.model}` : ""}
          </div>
        </div>
      </div>

      {/* 三栏统计卡片（竖线分隔：Git 分支 | 会话 ID | 会话状态） */}
      <div className={styles.statsCard}>
        <div className={styles.statCol} title={isStandaloneChat ? undefined : branch || undefined}>
          <span className={styles.statValue}>{isStandaloneChat ? "—" : branch || "—"}</span>
          <span className={styles.statLabel}>
            <T>Git Branch</T>
          </span>
        </div>
        <button
          type="button"
          className={clsx(styles.statCol, styles.statColBtn)}
          title={tx("Copy Session ID")}
          onClick={handleCopySessionId}
        >
          <span className={styles.statValue}>{copiedId ? tx("Copied") : task.id.slice(0, 8)}</span>
          <span className={styles.statLabel}>
            <T>Session ID</T>
          </span>
        </button>
        <div className={styles.statCol}>
          <span className={styles.statValue}>{task.status}</span>
          <span className={styles.statLabel}>
            <T>Status</T>
          </span>
        </div>
      </div>

      {/* Agent 团队分区：仅在主会话展示，手动开关，变更在下一次输入前无侵入同步给主代理 */}
      {!task.parentTaskId && (
        <section className={styles.section}>
          <button
            type="button"
            className={styles.sectionHeader}
            aria-expanded={teamSectionOpen}
            onClick={() => setTeamSectionOpen((v) => !v)}
          >
            <span className={styles.sectionIcon}>
              <Icon name="toolwindow-agents" size={14} />
            </span>
            <span className={styles.sectionTitle}>
              <T>Agent Team</T>
            </span>
            {task.team?.enabled && <span className={styles.sectionSummary}>{(task.team.members ?? []).length}</span>}
            <Icon name={teamSectionOpen ? "chevron-down" : "chevron-right"} size={12} />
          </button>

          {teamSectionOpen && (
            <div className={styles.teamBox}>
              <label className={styles.teamToggleRow}>
                <span className={styles.teamToggleLabel}>{tx("Enable Agent Team")}</span>
                <input
                  type="checkbox"
                  className={styles.teamCheckbox}
                  checked={Boolean(task.team?.enabled)}
                  disabled={teamBusy}
                  onChange={(e) => {
                    const nextEnabled = e.target.checked;
                    setTeamBusy(true);
                    void setAgentTeamEnabled(task.id, nextEnabled, task.team?.allowAutoCreate ?? true)
                      .catch((err) => void showError("Failed to update Agent Team", String(err)))
                      .finally(() => setTeamBusy(false));
                  }}
                />
              </label>

              {task.team?.enabled && (
                <>
                  <label className={styles.teamToggleRow}>
                    <span className={styles.teamToggleLabel}>{tx("Allow lead agent to create members on demand")}</span>
                    <input
                      type="checkbox"
                      className={styles.teamCheckbox}
                      checked={task.team.allowAutoCreate}
                      disabled={teamBusy}
                      onChange={(e) => {
                        const nextAuto = e.target.checked;
                        setTeamBusy(true);
                        void setAgentTeamEnabled(task.id, true, nextAuto)
                          .catch((err) => void showError("Failed to update Agent Team", String(err)))
                          .finally(() => setTeamBusy(false));
                      }}
                    />
                  </label>

                  {(task.team.members ?? []).length > 0 && (
                    <div className={styles.teamMembers}>
                      {(task.team.members ?? []).map((member) => {
                        const linkedChild = member.taskId ? allTasks.get(member.taskId) : undefined;
                        return (
                          <div key={member.id} className={styles.teamMemberCard}>
                            <div className={styles.teamMemberHeader}>
                              <span className={styles.teamMemberName} title={member.name}>
                                {member.name}
                              </span>
                              {linkedChild && <span className={styles.sectionSummary}>{linkedChild.status}</span>}
                            </div>
                            <div className={styles.teamMemberMeta}>
                              <span className={styles.teamBadge}>{member.agentType}</span>
                              {member.model && <span className={styles.teamBadge}>{member.model}</span>}
                            </div>
                            {member.role && <p className={styles.teamMemberRole}>{member.role}</p>}
                            <div className={styles.teamMemberActions}>
                              {linkedChild && (
                                <button
                                  type="button"
                                  className={styles.teamActionBtn}
                                  onClick={() =>
                                    openInSessionDrawer({
                                      kind: "delegation",
                                      taskId: linkedChild.id,
                                      title: member.name,
                                    })
                                  }
                                >
                                  {tx("Open")}
                                </button>
                              )}
                              <button
                                type="button"
                                className={styles.teamActionBtn}
                                disabled={teamBusy}
                                onClick={() => openEditTeamMember(member)}
                              >
                                {tx("Edit")}
                              </button>
                              <button
                                type="button"
                                className={clsx(styles.teamActionBtn, styles.teamActionDanger)}
                                disabled={teamBusy}
                                onClick={() => {
                                  setTeamBusy(true);
                                  void removeAgentTeamMember(task.id, member.id)
                                    .catch((err) => void showError("Failed to remove member", String(err)))
                                    .finally(() => setTeamBusy(false));
                                }}
                              >
                                {tx("Remove")}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {!teamFormOpen ? (
                    <Button size="small" disabled={teamBusy} onClick={openAddTeamMember}>
                      {tx("Add Sub-agent")}
                    </Button>
                  ) : (
                    <form
                      className={styles.teamForm}
                      onSubmit={(e) => {
                        e.preventDefault();
                        const name = memberName.trim();
                        const agentType = memberAgentType.trim() || providers[0]?.id || task.provider;
                        if (!name || !agentType || teamBusy) return;
                        setTeamBusy(true);
                        void upsertAgentTeamMember(task.id, {
                          id: editingMemberId,
                          name,
                          role: memberRole.trim(),
                          agentType,
                          model: memberModel.trim() || null,
                        })
                          .then(() => resetTeamForm())
                          .catch((err) => void showError("Failed to save team member", String(err)))
                          .finally(() => setTeamBusy(false));
                      }}
                    >
                      <label className={styles.teamField}>
                        <span className={styles.teamFieldLabel}>{tx("Name")}</span>
                        <input
                          autoFocus
                          type="text"
                          className={styles.teamInput}
                          placeholder={tx("e.g. Researcher, Backend Dev")}
                          value={memberName}
                          onChange={(e) => setMemberName(e.target.value)}
                        />
                      </label>
                      <label className={styles.teamField}>
                        <span className={styles.teamFieldLabel}>{tx("Agent")}</span>
                        <select
                          className={styles.teamSelect}
                          value={memberAgentType}
                          onChange={(e) => setMemberAgentType(e.target.value)}
                        >
                          {providers.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} ({p.id})
                            </option>
                          ))}
                          {providers.length === 0 && <option value={task.provider}>{task.provider}</option>}
                        </select>
                      </label>
                      <label className={styles.teamField}>
                        <span className={styles.teamFieldLabel}>{tx("Model (optional)")}</span>
                        <input
                          type="text"
                          className={styles.teamInput}
                          placeholder={tx("Leave empty to use agent default")}
                          value={memberModel}
                          onChange={(e) => setMemberModel(e.target.value)}
                        />
                      </label>
                      <label className={styles.teamField}>
                        <span className={styles.teamFieldLabel}>{tx("Role / Identity")}</span>
                        <textarea
                          className={styles.teamTextarea}
                          placeholder={tx("Describe responsibilities and constraints for this sub-agent…")}
                          value={memberRole}
                          onChange={(e) => setMemberRole(e.target.value)}
                        />
                      </label>
                      <div className={styles.teamFormActions}>
                        <Button size="small" type="button" onClick={resetTeamForm}>
                          {tx("Cancel")}
                        </Button>
                        <Button size="small" type="submit" disabled={teamBusy || !memberName.trim()}>
                          {editingMemberId ? tx("Save") : tx("Add")}
                        </Button>
                      </div>
                    </form>
                  )}

                  <p className={styles.teamHint}>
                    {tx("Team changes are non-intrusively synced to the lead agent before your next message.")}
                  </p>
                </>
              )}
            </div>
          )}
        </section>
      )}

      {/* 提问会话分区：随时针对当前整段对话发起交互式侧边追问 */}
      <section className={styles.section}>
        <button
          type="button"
          className={styles.sectionHeader}
          aria-expanded={askSectionOpen}
          onClick={() => setAskSectionOpen((v) => !v)}
        >
          <span className={styles.sectionIcon}>
            <Icon name="help" size={14} />
          </span>
          <span className={styles.sectionTitle}>
            <T>Ask Sessions</T>
          </span>
          {askSessions.length > 0 && <span className={styles.sectionSummary}>{askSessions.length}</span>}
          <Icon name={askSectionOpen ? "chevron-down" : "chevron-right"} size={12} />
        </button>

        {askSectionOpen && (
          <div className={styles.askBox}>
            {!askInputOpen ? (
              <Button size="small" onClick={() => setAskInputOpen(true)}>
                {tx("Ask about this session…")}
              </Button>
            ) : (
              <form
                className={styles.askPromptForm}
                onSubmit={(e) => {
                  e.preventDefault();
                  const prompt = askPrompt.trim();
                  if (!prompt || askSending) return;
                  setAskSending(true);
                  void createAskSession({
                    parentTaskId: task.id,
                    quoteText: null,
                    prompt: { text: prompt, files: [], images: [] },
                    provider: null,
                    config: [],
                  })
                    .then((created) => {
                      setAskPrompt("");
                      setAskInputOpen(false);
                      openInSessionDrawer({ kind: "ask", taskId: created.id, parentTaskId: task.id });
                    })
                    .catch((err) => void showError("Failed to create ask session", String(err)))
                    .finally(() => setAskSending(false));
                }}
              >
                <input
                  autoFocus
                  type="text"
                  className={styles.askPromptInput}
                  placeholder={tx("Ask a question about this session…")}
                  value={askPrompt}
                  onChange={(e) => setAskPrompt(e.target.value)}
                />
                <Button size="small" type="submit" disabled={askSending || !askPrompt.trim()}>
                  {tx("Ask")}
                </Button>
              </form>
            )}
            {askSessions.map((sub) => (
              <div key={sub.id} className={styles.askChildRow}>
                <button
                  type="button"
                  className={styles.askChildBtn}
                  onClick={() => openInSessionDrawer({ kind: "ask", taskId: sub.id, parentTaskId: task.id })}
                  title={sub.title}
                >
                  <Icon name="help" size={12} />
                  <span className={styles.askChildTitle}>{sub.title}</span>
                  <span className={styles.sectionSummary}>{sub.status}</span>
                </button>
                <button
                  type="button"
                  className={styles.askDetachBtn}
                  title={tx("Detach to standalone session")}
                  onClick={() =>
                    void detachSubsession(sub.id).catch((err) => void showError("Detach failed", String(err)))
                  }
                >
                  {tx("Detach")}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 计划任务分区（仅当会话存在 Plan 条目时显示，完全对齐 Codeg PlanSection + PlanProgress） */}
      {planItems.length > 0 && (
        <section className={styles.section}>
          <button
            type="button"
            className={styles.sectionHeader}
            aria-expanded={planOpen}
            onClick={() => setPlanOpen((v) => !v)}
          >
            <span className={styles.sectionIcon}>
              <Icon name="toolwindow-todo" size={14} />
            </span>
            <span className={styles.sectionTitle}>
              <T>Plan</T>
            </span>
            <span className={styles.sectionSummary}>
              {planDoneCount}/{planItems.length}
            </span>
            <Icon name={planOpen ? "chevron-down" : "chevron-right"} size={12} />
          </button>

          <div className={styles.planProgress} aria-hidden="true">
            {planItems.map((item) => (
              <span
                key={`seg-${item.status}-${item.content}`}
                className={clsx(
                  styles.planSegment,
                  item.status === "completed" || item.status === "done"
                    ? styles.planSegmentDone
                    : item.status === "in_progress"
                      ? styles.planSegmentActive
                      : styles.planSegmentPending,
                )}
              />
            ))}
          </div>

          {planOpen && (
            <div className={styles.planList}>
              {planItems.map((item) => {
                const done = item.status === "completed" || item.status === "done";
                const inProgress = item.status === "in_progress";
                return (
                  <div key={`row-${item.status}-${item.content}`} className={styles.planRow}>
                    <span className={styles.sectionIcon}>
                      {done ? (
                        <span className={styles.planCheckDone}>✓</span>
                      ) : inProgress ? (
                        isRunning ? (
                          <Spinner size={12} />
                        ) : (
                          <span className={styles.planDotActive} />
                        )
                      ) : (
                        <span className={styles.planCirclePending} />
                      )}
                    </span>
                    <span className={clsx(styles.planText, done && styles.planTextDone)}>{item.content}</span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 任务 Diff 快捷入口（紧凑单行，不喧宾夺主） */}
      <div className={styles.diffRow}>
        <Button size="small" onClick={onReviewDiff}>
          <T>Review Diff</T>
        </Button>
      </div>

      {/* 消息导航分区（1:1 对齐 Codeg MessageNavSection） */}
      <section className={styles.section}>
        <button
          type="button"
          className={styles.sectionHeader}
          aria-expanded={navOpen}
          onClick={() => setNavOpen((v) => !v)}
        >
          <span className={styles.sectionIcon}>
            <Icon name="toolwindow-documentation" size={14} />
          </span>
          <span className={styles.sectionTitle}>
            <T>Message Navigation</T>
          </span>
          <span className={styles.sectionSummary}>{tx("{n} messages").replace("{n}", String(turns.length))}</span>
          <Icon name={navOpen ? "chevron-down" : "chevron-right"} size={12} />
        </button>

        {navOpen && (
          <div className={styles.navList}>
            {turns.length === 0 ? (
              <div className={styles.emptyHint}>
                <T>No messages yet.</T>
              </div>
            ) : (
              <>
                {runningTurn && (
                  <div
                    className={clsx(styles.navRunningPinned, listedTurns.length > 0 && styles.navRunningPinnedDivider)}
                  >
                    {renderTurnBlock(runningTurn, true)}
                  </div>
                )}
                {listedTurns.map((turn) => renderTurnBlock(turn, false))}
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
