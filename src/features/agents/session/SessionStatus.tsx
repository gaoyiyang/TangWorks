import type { AgentChange, AgentCommit, AgentTask } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename, useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import clsx from "clsx";
import { useRef, useState } from "react";
import { Button, Icon, IconButton, Popup, showContextMenu, T } from "@/ui";
import styles from "../Session.module.css";
import { ContextMeter } from "./ContextMeter";
import { formatSentAt } from "../conversation";
import { branchLabel, hasTaskTerminal, isBusy, isNativeEngineProvider, providerIcon, statusLabel } from "../model";
import { useAgents } from "../store";
import { taskMenu } from "../taskActions";
import { providerName, useNow } from "./shared";

/** The task's terminal, at the end of its status line. */
function StatusActions({ task }: { task: AgentTask }) {
  return (
    <span className={styles.statusActions}>
      <IconButton
        size="small"
        icon="terminal"
        title="Terminal"
        onClick={() => void executeAction("terminal.openAt", task.cwd)}
      />
    </span>
  );
}

/**
 * The task's agent, model, checkout and state, just above the composer. In a narrow session it fits
 * the width as the agent panels of Zed and Cursor do: the provider shows its icon alone and the
 * changes their count, then what the IDE shows elsewhere (the project's branch, the task's state)
 * gives way, keeping the changes and the meters; tooltips keep the full text.
 */
export function SessionStatus({
  task,
  head,
  changes,
  commits,
  effortAnnouncement,
  onOpenChanges,
  onOpenMemory,
}: {
  task: AgentTask;
  head: string | null;
  changes: AgentChange[] | null;
  commits: readonly AgentCommit[];
  effortAnnouncement: string | null;
  onOpenChanges: () => void;
  onOpenMemory?: () => void;
}) {
  const tx = useTx();
  const project = useProject((s) => s.project);
  const projectRoot = task.projectRoot ?? project?.root ?? null;
  const projectName = project?.workspace && projectRoot ? basename(projectRoot) : project?.name;
  const local = task.isolation !== "worktree";
  const branch = local ? head : branchLabel(task.branch) || null;
  const pickedModel = task.status !== "archived" && task.config.some((o) => o.category === "model");
  const added = changes?.reduce((n, c) => n + c.added, 0) ?? 0;
  const removed = changes?.reduce((n, c) => n + c.removed, 0) ?? 0;
  const filesLabel = changes?.length
    ? tx(changes.length === 1 ? "1 changed file" : "{count} changed files").replace("{count}", String(changes.length))
    : "";
  const commitsLabel = tx(commits.length === 1 ? "1 commit" : "{count} commits").replace(
    "{count}",
    String(commits.length),
  );
  return (
    <div
      className={styles.statusBar}
      onContextMenu={(e) => {
        e.preventDefault();
        showContextMenu(e, taskMenu([task]));
      }}
    >
      {/* Where the task works, in one quiet line like the new-task page: project (in a workspace), branch, worktree. */}
      <span className={styles.where} title={task.cwd}>
        {/* Which agent runs the task: with several tasks side by side, this tells their answers apart. */}
        <span className={styles.fact} title={providerName(task.provider)}>
          <Icon name={providerIcon(task.provider)} size={13} />
          <span className={clsx(styles.factText, styles.providerName)}>{providerName(task.provider)}</span>
        </span>
        {project?.workspace && projectName && (
          <span className={styles.fact}>
            <Icon name="folder" size={13} />
            <span className={styles.factText}>{projectName}</span>
          </span>
        )}
        {branch && (
          // A local task's branch is the project's, which the branch widget shows.
          <span className={clsx(styles.fact, local && styles.shownElsewhere)} title={branch}>
            <Icon name="branch" size={13} />
            <span className={styles.factText}>{branch}</span>
          </span>
        )}
        {!local && (
          <span className={styles.fact}>
            <T>Worktree</T>
          </span>
        )}
        {task.model && !pickedModel && <span className={styles.fact}>{task.model}</span>}
        {!!task.stats?.compressions && (
          <span className={styles.fact} title={tx("The agent compressed the conversation to fit its context")}>
            {tx("compressed ×{count}").replace("{count}", String(task.stats.compressions))}
          </span>
        )}
      </span>
      {/* Ready is the usual state: only the others are worth a word. */}
      {task.status !== "ready" && (
        // The composer shows a running or waiting task; a usage limit says when it resets, nowhere else.
        <span className={clsx(styles.state, task.status !== "limited" && styles.shownElsewhere)}>
          <T>{statusLabel(task.status)}</T>
          {task.status === "limited" && task.resetsMs != null && ` · ${tx`resets ${formatSentAt(task.resetsMs)}`}`}
        </span>
      )}
      <span className={styles.state} role="status" aria-live="polite" aria-atomic="true">
        {effortAnnouncement ? tx("Effort: {level}").replace("{level}", effortAnnouncement) : ""}
      </span>
      {/* What changed sits before the meter, time and terminal, or above them when the row is full. */}
      <span className={styles.statusEnd}>
        {(!!changes?.length || !!commits.length) && (
          <span className={styles.statusChips}>
            {!!changes?.length && (
              <button type="button" className={styles.statusChip} title={filesLabel} onClick={onOpenChanges}>
                <Icon name="edit" size={12} />
                {/* The counts are the chip's own items, so its gap spaces them and the label can still truncate. */}
                <span className={styles.statusChipLabel}>{filesLabel}</span>
                <span className={styles.statusChipCount} aria-hidden>
                  {changes.length}
                </span>
                {added > 0 && <span className={styles.added}>+{added}</span>}
                {removed > 0 && <span className={styles.removed}>−{removed}</span>}
              </button>
            )}
            {!!commits.length && (
              <button type="button" className={styles.statusChip} title={commitsLabel} onClick={onOpenChanges}>
                <Icon name="commit" size={12} />
                <span className={styles.statusChipLabel}>{commitsLabel}</span>
                <span className={styles.statusChipCount} aria-hidden>
                  {commits.length}
                </span>
              </button>
            )}
          </span>
        )}
        <span className={styles.statusMeters}>
          <Meters task={task} onOpenMemory={onOpenMemory} />
          <AcpConnectionStatus task={task} />
          {hasTaskTerminal(task, projectRoot) && <StatusActions task={task} />}
        </span>
      </span>
    </div>
  );
}

/**
 * Compact context-window meter in the status bar; clicking it opens the unified
 * Session Info popover with cost, context breakdown, last-turn tokens and usage limits.
 */
function Meters({ task, onOpenMemory }: { task: AgentTask; onOpenMemory?: () => void }) {
  const show = useProject((s) => s.settings?.agents);
  const busy = isBusy(task.status);
  const now = useNow(60_000);
  const usage = show?.showContextUsage !== false ? task.usage : null;
  const reported = useAgents((s) => s.limits.get(task.provider));
  const limits = show?.showUsageLimits !== false ? (reported ?? []) : [];
  const cost = show?.showCost === true ? (task.usage?.cost ?? null) : null;
  const turnTokens = show?.showContextUsage !== false && !busy ? (task.stats?.tokens ?? null) : null;

  if (!usage && limits.length === 0 && !cost && !turnTokens) return null;

  return (
    <span className={styles.meters}>
      <ContextMeter
        key={task.id}
        task={task}
        usage={usage}
        limits={limits}
        cost={cost}
        turnTokens={turnTokens}
        now={now}
        onOpenMemory={onOpenMemory}
      />
    </span>
  );
}

type AcpConnState = "connected" | "connecting" | "error" | "disconnected";

/**
 * 会话右下角引擎 / ACP 连接状态指示器与重启弹窗：
 *  - 对标准 ACP 智能体展示 `ACP` 与「重启 ACP」；
 *  - 对内置 TangWorker 等非 ACP 原生引擎展示 `内置 / 引擎` 与「重启引擎」，避免误标为 ACP。
 */
function AcpConnectionStatus({ task }: { task: AgentTask }) {
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);

  const busy = isBusy(task.status);
  const archived = task.status === "archived";
  const isNative = isNativeEngineProvider(task.provider);
  const pillText = isNative ? (task.provider === "tangworker" ? tx("Built-in") : tx("Engine")) : "ACP";

  let connState: AcpConnState;
  let detailLabel: string;
  if (restarting || task.status === "starting") {
    connState = "connecting";
    detailLabel = tx("Connecting");
  } else if (task.status === "failed") {
    connState = "error";
    detailLabel = tx("Connection error");
  } else if (task.status === "running") {
    connState = "connected";
    detailLabel = tx("Responding");
  } else if (task.status === "needsInput") {
    connState = "connected";
    detailLabel = tx("Waiting for input");
  } else if (task.acpConnected) {
    connState = "connected";
    detailLabel = tx("Connected");
  } else {
    connState = "disconnected";
    detailLabel = tx("Disconnected");
  }

  const agentLabel = providerName(task.provider);
  const tooltip = task.error
    ? (isNative ? tx("Engine {status}: {error}") : tx("ACP {status}: {error}"))
        .replace("{status}", detailLabel)
        .replace("{error}", task.error)
    : (isNative ? tx("{agent} · {status}") : tx("{agent} ACP · {status}"))
        .replace("{agent}", agentLabel)
        .replace("{status}", detailLabel);

  const handleRestart = () => {
    if (restarting || archived) return;
    setRestarting(true);
    void call(commands.agentRestartSession(task.id))
      .then(() => {
        notifications().notify({
          level: "info",
          title: isNative ? tx("Engine restarted") : tx("ACP restarted"),
          body: tx("{agent} connection is ready.").replace("{agent}", agentLabel),
        });
      })
      .catch((e: unknown) => {
        notifications().notify({
          level: "error",
          title: isNative ? tx("Failed to restart engine") : tx("Failed to restart ACP"),
          body: e instanceof Error ? e.message : String(e),
        });
      })
      .finally(() => setRestarting(false));
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={styles.acpTrigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={(isNative
          ? tx("Engine connection status: {status}")
          : tx("ACP connection status: {status}")
        ).replace("{status}", detailLabel)}
        title={tooltip}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.acpDot} data-state={connState} aria-hidden="true" />
        <span>{pillText}</span>
      </button>
      <Popup
        open={open}
        anchor={anchorRef}
        placement="top-end"
        offset={6}
        aria-label={isNative ? tx("Engine connection") : tx("ACP connection")}
        className={styles.acpPopup}
        onClose={() => setOpen(false)}
      >
        <div className={styles.acpPopupHeader}>
          <span className={styles.acpPopupAgent}>
            <Icon name={providerIcon(task.provider)} size={14} />
            <span className={styles.acpPopupAgentName}>{agentLabel}</span>
          </span>
          <span className={styles.acpPopupState}>
            <span className={styles.acpDot} data-state={connState} aria-hidden="true" />
            <span>{detailLabel}</span>
          </span>
        </div>

        {task.error && <p className={styles.acpPopupError}>{task.error}</p>}

        <dl className={styles.acpPopupMeta}>
          <div className={styles.acpPopupMetaRow}>
            <dt>{tx("Working directory")}</dt>
            <dd title={task.cwd}>{task.cwd}</dd>
          </div>
          <div className={styles.acpPopupMetaRow}>
            <dt>{tx("Session ID")}</dt>
            <dd title={task.id}>{task.id}</dd>
          </div>
        </dl>

        {busy && !archived && (
          <p className={styles.acpPopupWarn}>
            {isNative
              ? tx("Restarting the engine will interrupt the current reply.")
              : tx("Restarting ACP will interrupt the current reply.")}
          </p>
        )}

        <Button size="small" className={styles.acpRestartBtn} disabled={restarting || archived} onClick={handleRestart}>
          <Icon name="refresh" size={12} className={clsx(restarting && styles.acpSpin)} />
          {isNative
            ? restarting
              ? tx("Restarting engine…")
              : tx("Restart engine")
            : restarting
              ? tx("Restarting ACP…")
              : tx("Restart ACP")}
        </Button>
      </Popup>
    </>
  );
}
