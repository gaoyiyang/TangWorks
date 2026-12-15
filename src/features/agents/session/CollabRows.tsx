/**
 * 内部协作 MCP 工具专用时间线行组件（`DelegationRow` / `CollabToolRow`）：
 *  - 识别 `delegate_to_agent`、`get_delegation_status`、`cancel_delegation`、`resume_delegation`、
 *    `check_user_feedback`、`ask_user_question`、`get_agent_session`
 *  - 将原始 JSON 工具输出渲染为紧凑状态卡与查看抽屉入口
 *  - 在子任务最新一次状态查询行上实时订阅子任务待审批权限/异步问题并就地冒泡接管（支持输入暂留防跳失）
 */
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentEntry } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { Button, Icon, IconButton, Spinner } from "@/ui";
import { isBusy, providerIcon } from "../model";
import { asksInCard, type PermissionEntry } from "../permission";
import { loadEntries, useAgents } from "../store";
import { useSessionDrawer } from "./drawerContext";
import { PermissionLine, QuestionCard, type QuestionAnswer } from "./QuestionForm";
import { providerName } from "./shared";
import styles from "./CollabRows.module.css";

export type CollabToolKind =
  | "delegate_to_agent"
  | "get_delegation_status"
  | "cancel_delegation"
  | "resume_delegation"
  | "check_user_feedback"
  | "ask_user_question"
  | "get_agent_session";

interface ParsedDelegationReport {
  task_id: string;
  child_conversation_id?: string;
  agent_type?: string;
  status: string;
  result?: string;
  error?: string;
  blocked_on?: { kind: string; summary: string };
}

interface ParsedFeedbackResult {
  count?: number;
  feedback?: Array<{ id: string; text: string; createdMs?: number }>;
  hint?: string;
}

const COLLAB_TOOL_NAMES: readonly CollabToolKind[] = [
  "delegate_to_agent",
  "get_delegation_status",
  "cancel_delegation",
  "resume_delegation",
  "check_user_feedback",
  "ask_user_question",
  "get_agent_session",
];

/** 提取标准 MCP 工具名后缀（匹配 `mcp__tangworks-collab__<tool>`、`tangworks-collab: <tool>` 或裸名）。 */
export function collabToolKind(title: string): CollabToolKind | null {
  const lower = title.trim().toLowerCase().replace(/:\s+/g, ":");
  for (const name of COLLAB_TOOL_NAMES) {
    if (
      lower === name ||
      lower.endsWith(`__${name}`) ||
      lower.endsWith(`/${name}`) ||
      lower.endsWith(`:${name}`) ||
      lower.includes(`${name} `) ||
      lower.includes(`(${name})`)
    ) {
      return name;
    }
  }
  return null;
}

function parseJsonSafe<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}

function reportBadgeClass(status: string): string {
  if (status === "completed") return styles.badgeOk!;
  if (status === "failed" || status === "canceled") return styles.badgeErr!;
  if (status === "running") return styles.badgeWarn!;
  return "";
}

/** 从委派报告里取出可供跳转的子任务 ID（若任务尚运行/阻塞或仍在内存中）。 */
function reportTaskId(r: ParsedDelegationReport): string {
  return r.child_conversation_id || r.task_id;
}

/** 委派任务卡及状态轮询/就地审批冒泡卡。 */
export function CollabToolRow({
  entry,
  isLatestPoll = true,
  pollHistory,
}: {
  entry: Extract<AgentEntry, { type: "tool" }>;
  isLatestPoll?: boolean;
  pollHistory?: readonly Extract<AgentEntry, { type: "tool" }>[];
}) {
  const tx = useTx();
  const { openDrawer } = useSessionDrawer();
  const kind = collabToolKind(entry.title);
  const [pageIdx, setPageIdx] = useState<number | null>(null);

  // Delegation cards show the child's live status; subscribing keeps the badge fresh when it
  // finishes. `getState()` here would only ever paint the status from the first render.
  const isDelegationCard = kind === "delegate_to_agent" || kind === "cancel_delegation" || kind === "resume_delegation";
  const report = isDelegationCard ? parseJsonSafe<ParsedDelegationReport>(entry.output) : null;
  const liveTaskId = report ? reportTaskId(report) : null;
  const liveTask = useAgents((s) => (liveTaskId ? s.tasks.get(liveTaskId) : undefined));

  const history = pollHistory && pollHistory.length > 0 ? pollHistory : [entry];
  const shownIdx = pageIdx === null ? history.length - 1 : Math.min(Math.max(0, pageIdx), history.length - 1);
  const shownEntry = history[shownIdx] ?? entry;

  if (!kind) return null;

  if (isDelegationCard) {
    const status = liveTask?.status ?? report?.status ?? (entry.status === "failed" ? "failed" : "running");
    const agentId = report?.agent_type ?? liveTask?.provider ?? "";
    const verb =
      kind === "delegate_to_agent"
        ? tx("Delegate task")
        : kind === "cancel_delegation"
          ? tx("Cancel delegation")
          : tx("Resume delegation");
    return (
      <div className={styles.card}>
        <div className={styles.header}>
          <Icon name={agentId ? providerIcon(agentId) : "toolwindow-agents"} size={14} />
          <span className={styles.title}>
            {verb}
            {agentId ? ` · ${providerName(agentId)}` : ""}
          </span>
          <span className={clsx(styles.badge, reportBadgeClass(status))}>{status}</span>
          {entry.status !== "completed" && entry.status !== "failed" && <Spinner size={11} />}
          {report && (
            <Button
              size="small"
              onClick={() =>
                openDrawer({
                  kind: "delegation",
                  taskId: reportTaskId(report),
                  title: liveTask?.title || `${providerName(agentId || "agent")}`,
                })
              }
            >
              {tx("Inspect")}
            </Button>
          )}
        </div>
        {report?.error && <div className={styles.snippet}>{report.error}</div>}
        {report?.result && <div className={styles.snippet}>{report.result}</div>}
      </div>
    );
  }

  if (kind === "get_delegation_status") {
    const parsed = parseJsonSafe<{ tasks?: ParsedDelegationReport[] }>(shownEntry.output);
    const reports = parsed?.tasks ?? [];
    return (
      <div className={styles.card}>
        <div className={styles.header}>
          <Icon name="toolwindow-agents" size={14} />
          <span className={styles.title}>{tx("Delegation status check")}</span>
          {history.length > 1 && (
            <div className={styles.pager}>
              <span className={styles.badge}>×{history.length}</span>
              <IconButton
                icon="chevron-left"
                size="small"
                title={tx("Previous check")}
                disabled={shownIdx <= 0}
                onClick={() => setPageIdx(shownIdx - 1)}
              />
              <span>
                {shownIdx + 1} / {history.length}
              </span>
              <IconButton
                icon="chevron-right"
                size="small"
                title={tx("Next check")}
                disabled={shownIdx >= history.length - 1}
                onClick={() => setPageIdx(shownIdx + 1)}
              />
            </div>
          )}
          {shownEntry.status !== "completed" && shownEntry.status !== "failed" && <Spinner size={11} />}
        </div>
        {reports.length > 0 && (
          <div className={styles.taskList}>
            {reports.map((report) => (
              <DelegatedTaskLine
                key={report.task_id}
                report={report}
                canBubbleInput={isLatestPoll && shownIdx === history.length - 1}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  if (kind === "check_user_feedback") {
    const parsed = parseJsonSafe<ParsedFeedbackResult>(entry.output);
    const notes = parsed?.feedback ?? [];
    return (
      <div className={styles.card}>
        <div className={styles.header}>
          <Icon name="todo" size={14} />
          <span className={styles.title}>{tx("Checked user feedback")}</span>
          <span className={clsx(styles.badge, notes.length > 0 && styles.badgeOk)}>
            {notes.length > 0 ? tx("{count} note(s)").replace("{count}", String(notes.length)) : tx("No new notes")}
          </span>
        </div>
        {notes.map((n) => (
          <div key={n.id} className={styles.noteItem}>
            {n.text}
          </div>
        ))}
      </div>
    );
  }

  if (kind === "ask_user_question") {
    return (
      <div className={styles.card}>
        <div className={styles.header}>
          <Icon name="help" size={14} />
          <span className={styles.title}>{tx("Asked user question")}</span>
          <span className={clsx(styles.badge, entry.status === "completed" && styles.badgeOk)}>{entry.status}</span>
        </div>
        {entry.output && <div className={styles.snippet}>{entry.output}</div>}
      </div>
    );
  }

  // get_agent_session
  const sessionMeta = parseJsonSafe<{ id?: string; title?: string; provider?: string }>(entry.output);
  return (
    <div className={styles.card}>
      <div className={styles.header}>
        <Icon name="history" size={14} />
        <span className={styles.title}>
          {sessionMeta?.title
            ? tx("Read session: {title}").replace("{title}", sessionMeta.title)
            : tx("Read referenced session")}
        </span>
        {sessionMeta?.id && (
          <Button
            size="small"
            onClick={() =>
              openDrawer({
                kind: "delegation",
                taskId: sessionMeta.id!,
                title: sessionMeta.title,
              })
            }
          >
            {tx("Open")}
          </Button>
        )}
      </div>
    </div>
  );
}

/** 单个被委派任务的实时状态条 + 阻塞时自动就地冒泡审批/多选题回答卡片。 */
function DelegatedTaskLine({ report, canBubbleInput }: { report: ParsedDelegationReport; canBubbleInput: boolean }) {
  const tx = useTx();
  const { openDrawer } = useSessionDrawer();
  const childId = reportTaskId(report);
  const childTask = useAgents((s) => s.tasks.get(childId));
  const childEntries = useAgents((s) => s.entries.get(childId));
  const drafts = useRef(new Map<string, QuestionAnswer[]>());
  const [held, setHeld] = useState(false);

  const liveStatus = childTask?.status ?? report.status;
  const needsUser =
    childTask?.status === "needsInput" ||
    report.blocked_on != null ||
    !!childEntries?.some((e) => (e.type === "permission" || e.type === "question") && !e.chosen);

  // 若子任务需要用户输入且尚未加载其条目，自动拉取条目以便内联渲染审批卡
  useEffect(() => {
    if ((canBubbleInput || held) && needsUser && childTask && !childEntries) {
      void loadEntries(childId).catch(() => undefined);
    }
  }, [canBubbleInput, held, needsUser, childTask, childEntries, childId]);

  const inlinePermissions = useMemo(
    () =>
      (childEntries ?? []).filter((e): e is PermissionEntry => e.type === "permission" && !e.chosen && !asksInCard(e)),
    [childEntries],
  );
  const showBubble = (canBubbleInput || held) && needsUser && !!childTask;

  return (
    <div className={styles.taskRow}>
      <div className={styles.taskHead}>
        <Icon name={report.agent_type ? providerIcon(report.agent_type) : "toolwindow-agents"} size={13} />
        <span className={styles.taskName}>{childTask?.title || providerName(report.agent_type || "agent")}</span>
        {childTask && isBusy(childTask.status) && <Spinner size={10} />}
        <span className={clsx(styles.badge, reportBadgeClass(liveStatus))}>{liveStatus}</span>
        <Button
          size="small"
          onClick={() =>
            openDrawer({
              kind: "delegation",
              taskId: childId,
              title: childTask?.title || report.agent_type,
            })
          }
        >
          {tx("Inspect")}
        </Button>
      </div>
      {report.error && <div className={styles.snippet}>{report.error}</div>}
      {report.result && <div className={styles.snippet}>{report.result}</div>}
      {showBubble && (
        <div className={styles.bubbleZone} onFocusCapture={() => setHeld(true)}>
          <div className={styles.bubbleHeader}>
            <Icon name="warning" size={13} />
            <span>{report.blocked_on?.summary || tx("Child session is waiting for your input")}</span>
          </div>
          {inlinePermissions.map((perm) => (
            <PermissionLine key={perm.id} task={childTask} entry={perm} />
          ))}
          <QuestionCard task={childTask} entries={childEntries ?? null} drafts={drafts} />
        </div>
      )}
    </div>
  );
}
