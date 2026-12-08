/**
 * 可层叠右侧子会话抽屉容器（`<SessionViewerHost>`）：
 *  - 挂载在虚拟化对话流外部，避免滚动卸载列表行时连带销毁抽屉状态
 *  - 统一承载 4 种视图：Delegation 实时流、原生 Subagent 对话流、交互式 Ask 提问抽屉、消息内文件快速预览
 *  - 内部递归渲染下一级 `<SessionViewerHost>` 与 `<SessionDrawerContext>`，支持父 -> 子 -> 孙无限层叠，`Escape` 逐层关闭
 */
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEntry } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { Button, EmptyState, Icon, IconButton, Spinner } from "@/ui";
import { confirm, showError } from "@/workbench/messages";
import { editorService } from "@/workbench/contributions";
import { FoldedContent } from "./Folds";
import { QuestionCard, type QuestionAnswer } from "./QuestionForm";
import { SessionComposer } from "./SessionComposer";
import { Stream } from "./Stream";
import { SessionDrawerContext, type SessionDrawerTarget } from "./drawerContext";
import { entriesKey, findSubagent, isBusy, providerIcon, subagentTitle, subagentWorking } from "../model";
import { cancelTask, detachSubsession, loadEntries, openTask, useAgents } from "../store";
import styles from "./SessionViewerHost.module.css";

export interface SessionViewerHostProps {
  target: SessionDrawerTarget | null;
  onClose: () => void;
  /** 最外层宿主直接并列于主画布，内嵌子抽屉覆盖在当前抽屉之上以支持无限级联。 */
  nested?: boolean;
  fontZoom?: number;
}

export function SessionViewerHost({ target, onClose, nested = false, fontZoom = 0 }: SessionViewerHostProps) {
  const tx = useTx();
  const [childTarget, setChildTarget] = useState<SessionDrawerTarget | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const askTask = useAgents((s) => (target?.kind === "ask" ? s.tasks.get(target.taskId) : undefined));
  const askEntries = useAgents((s) => (target?.kind === "ask" ? s.entries.get(target.taskId) : undefined));

  // 请求关闭最内层抽屉；对尚在连接/首轮生成中的 Ask 抽屉做一次误关确认
  const requestClose = useCallback(async () => {
    if (target?.kind === "ask" && askTask && isBusy(askTask.status) && (!askEntries || askEntries.length <= 2)) {
      const confirmed = await confirm({
        title: tx("Close Question Drawer?"),
        message: tx("The first question is still connecting or waiting for an answer. Close anyway?"),
        ok: tx("Close"),
      });
      if (!confirmed) return;
    }
    setChildTarget(null);
    onClose();
  }, [target, askTask, askEntries, onClose, tx]);

  // 清空内层抽屉当外层切换目标时
  const targetKey = target
    ? target.kind === "delegation"
      ? `del:${target.taskId}`
      : target.kind === "ask"
        ? `ask:${target.taskId}`
        : target.kind === "subagent"
          ? `sub:${target.parentTaskId}:${target.subagentId}`
          : `file:${target.path}`
    : "";
  const prevTargetKey = useRef(targetKey);
  useEffect(() => {
    if (prevTargetKey.current !== targetKey) {
      prevTargetKey.current = targetKey;
      setChildTarget(null);
    }
  }, [targetKey]);

  // 仅当自身是最内层打开抽屉（childTarget 为空）时响应 Escape 逐层关闭
  useEffect(() => {
    if (!target || childTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // 忽略内部弹窗/输入框自己拦截过的 Escape
      if (e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      void requestClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [target, childTarget, requestClose]);

  const contextValue = useMemo(
    () => ({
      openDrawer: (next: SessionDrawerTarget) => setChildTarget(next),
      closeDrawer: () => setChildTarget(null),
      // 仅交互式 Ask 抽屉开放完整引用/提问；Delegation/Subagent 只读流内嵌泡泡降级为仅复制
      readOnly: target?.kind === "delegation" || target?.kind === "subagent",
    }),
    [target?.kind],
  );

  if (!target) return null;

  return (
    <aside
      ref={rootRef}
      className={clsx(styles.drawer, nested && styles.nestedDrawer)}
      aria-label={tx("Session drawer")}
    >
      <SessionDrawerContext.Provider value={contextValue}>
        {target.kind === "delegation" && (
          <DelegationDrawerBody
            taskId={target.taskId}
            fallbackTitle={target.title}
            fontZoom={fontZoom}
            onClose={() => void requestClose()}
          />
        )}
        {target.kind === "subagent" && (
          <SubagentDrawerBody
            parentTaskId={target.parentTaskId}
            subagentId={target.subagentId}
            fontZoom={fontZoom}
            onOpenNested={(subId) =>
              setChildTarget({ kind: "subagent", parentTaskId: target.parentTaskId, subagentId: subId })
            }
            onClose={() => void requestClose()}
          />
        )}
        {target.kind === "ask" && (
          <AskDrawerBody
            taskId={target.taskId}
            fontZoom={fontZoom}
            onOpenSubagent={(subId) =>
              setChildTarget({ kind: "subagent", parentTaskId: target.taskId, subagentId: subId })
            }
            onClose={() => void requestClose()}
          />
        )}
        {target.kind === "file" && (
          <FilePreviewDrawerBody path={target.path} line={target.line} onClose={() => void requestClose()} />
        )}
        <SessionViewerHost nested target={childTarget} onClose={() => setChildTarget(null)} fontZoom={fontZoom} />
      </SessionDrawerContext.Provider>
    </aside>
  );
}

function DelegationDrawerBody({
  taskId,
  fallbackTitle,
  fontZoom,
  onClose,
}: {
  taskId: string;
  fallbackTitle?: string;
  fontZoom: number;
  onClose: () => void;
}) {
  const tx = useTx();
  const task = useAgents((s) => s.tasks.get(taskId));
  const entries = useAgents((s) => s.entries.get(taskId));
  const loadError = useAgents((s) => s.entryLoads.get(taskId)?.error);
  const drafts = useRef(new Map<string, QuestionAnswer[]>());

  useEffect(() => {
    if (!useAgents.getState().entries.has(taskId)) {
      void loadEntries(taskId).catch(() => undefined);
    }
  }, [taskId]);

  return (
    <>
      <div className={styles.header}>
        <div className={styles.titleWrap}>
          <Icon name={providerIcon(task?.provider ?? "")} size={15} />
          <span className={styles.titleText}>{task?.title || fallbackTitle || taskId.slice(0, 8)}</span>
          <span className={styles.kindBadge}>{tx("Delegation")}</span>
        </div>
        <div className={styles.actions}>
          {task && isBusy(task.status) && (
            <IconButton icon="stop" size="small" title={tx("Stop")} onClick={() => void cancelTask(taskId)} />
          )}
          <Button size="small" onClick={() => openTask(taskId, { focus: true })}>
            {tx("Open in Tab")}
          </Button>
          <IconButton icon="close" size="small" title={tx("Close")} onClick={onClose} />
        </div>
      </div>
      <div className={styles.body}>
        {!task ? (
          <div className={styles.centerState}>
            <EmptyState title={tx("This delegated session is not in memory")} />
          </div>
        ) : (
          <>
            <FoldedContent.Provider value={false}>
              <Stream
                key={`drawer-del:${taskId}`}
                task={task}
                entries={entries ?? null}
                loadError={loadError}
                subagent={null}
                onOpenSubagent={() => undefined}
                finding={false}
                findFocus={0}
                fontZoom={fontZoom}
                onCloseFind={() => undefined}
                drafts={drafts}
              />
            </FoldedContent.Provider>
            <QuestionCard task={task} entries={entries ?? null} drafts={drafts} />
            <div className={styles.readOnlyNote}>
              {tx("Delegated sub-session runs autonomously; open in tab to steer directly.")}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function SubagentDrawerBody({
  parentTaskId,
  subagentId,
  fontZoom,
  onOpenNested,
  onClose,
}: {
  parentTaskId: string;
  subagentId: string;
  fontZoom: number;
  onOpenNested: (subId: string) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const task = useAgents((s) => s.tasks.get(parentTaskId));
  const key = entriesKey(parentTaskId, subagentId);
  const parentEntries = useAgents((s) => s.entries.get(parentTaskId));
  const entries = useAgents((s) => s.entries.get(key));
  const loadError = useAgents((s) => s.entryLoads.get(key)?.error);
  const card = useMemo(() => findSubagent(parentEntries, subagentId), [parentEntries, subagentId]);
  const drafts = useRef(new Map<string, QuestionAnswer[]>());
  const working = !!card && subagentWorking(card.status);

  useEffect(() => {
    void loadEntries(parentTaskId, subagentId).catch(() => undefined);
    if (!working) return;
    // 为独立落盘日志的 CLI 子智能体补充 2s 周期拉取兜底
    const timer = window.setInterval(() => {
      void loadEntries(parentTaskId, subagentId).catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [parentTaskId, subagentId, working]);

  return (
    <>
      <div className={styles.header}>
        <div className={styles.titleWrap}>
          <Icon name="toolwindow-agents" size={15} />
          <span className={styles.titleText}>{card ? subagentTitle(card) : subagentId}</span>
          <span className={styles.kindBadge}>{tx("Subagent")}</span>
        </div>
        <div className={styles.actions}>
          {working && (
            <IconButton
              icon="stop"
              size="small"
              title={tx("Stop")}
              onClick={() => void cancelTask(parentTaskId, subagentId)}
            />
          )}
          <IconButton icon="close" size="small" title={tx("Close")} onClick={onClose} />
        </div>
      </div>
      <div className={styles.body}>
        {!task ? (
          <div className={styles.centerState}>
            <Spinner size={16} />
          </div>
        ) : (
          <>
            <FoldedContent.Provider value={false}>
              <Stream
                key={`drawer-sub:${key}`}
                task={task}
                entries={entries ?? null}
                loadError={loadError}
                subagent={card ?? null}
                onOpenSubagent={onOpenNested}
                finding={false}
                findFocus={0}
                fontZoom={fontZoom}
                onCloseFind={() => undefined}
                drafts={drafts}
              />
            </FoldedContent.Provider>
            <div className={styles.readOnlyNote}>
              {tx("Subagents take their instructions from the agent that started them.")}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function AskDrawerBody({
  taskId,
  fontZoom,
  onOpenSubagent,
  onClose,
}: {
  taskId: string;
  fontZoom: number;
  onOpenSubagent: (subId: string) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const task = useAgents((s) => s.tasks.get(taskId));
  const entries = useAgents((s) => s.entries.get(taskId));
  const loadError = useAgents((s) => s.entryLoads.get(taskId)?.error);
  const drafts = useRef(new Map<string, QuestionAnswer[]>());
  const bodyRef = useRef<HTMLDivElement>(null);
  const [inputFocus] = useState(0);
  const [detaching, setDetaching] = useState(false);

  useEffect(() => {
    if (!useAgents.getState().entries.has(taskId)) {
      void loadEntries(taskId).catch(() => undefined);
    }
  }, [taskId]);

  const handleDetach = async () => {
    if (detaching) return;
    setDetaching(true);
    try {
      await detachSubsession(taskId);
      onClose();
      openTask(taskId, { focus: true });
    } catch (err) {
      void showError("Failed to detach session", String(err));
    } finally {
      setDetaching(false);
    }
  };

  return (
    <>
      <div className={styles.header}>
        <div className={styles.titleWrap}>
          <Icon name={providerIcon(task?.provider ?? "")} size={15} />
          <span className={styles.titleText}>{task?.title || tx("Ask Session")}</span>
          <span className={styles.kindBadge}>{tx("Ask")}</span>
        </div>
        <div className={styles.actions}>
          <Button size="small" disabled={detaching} onClick={() => void handleDetach()}>
            {tx("Detach")}
          </Button>
          <IconButton icon="close" size="small" title={tx("Close")} onClick={onClose} />
        </div>
      </div>
      <div ref={bodyRef} className={styles.body}>
        {!task ? (
          <div className={styles.centerState}>
            <Spinner size={16} />
          </div>
        ) : (
          <>
            <FoldedContent.Provider value={false}>
              <Stream
                key={`drawer-ask:${taskId}`}
                task={task}
                entries={(entries ?? null) as AgentEntry[] | null}
                loadError={loadError}
                subagent={null}
                onOpenSubagent={onOpenSubagent}
                finding={false}
                findFocus={0}
                fontZoom={fontZoom}
                onCloseFind={() => undefined}
                drafts={drafts}
              />
            </FoldedContent.Provider>
            <QuestionCard task={task} entries={(entries ?? null) as AgentEntry[] | null} drafts={drafts} />
            <SessionComposer
              task={task}
              focusRequest={inputFocus}
              focusRoot={bodyRef}
              entries={(entries ?? null) as AgentEntry[] | null}
              head={null}
              changes={null}
              commits={[]}
              onOpenChanges={() => openTask(taskId, { focus: true })}
              onOpenSubagent={onOpenSubagent}
            />
          </>
        )}
      </div>
    </>
  );
}

function FilePreviewDrawerBody({ path, line, onClose }: { path: string; line?: number; onClose: () => void }) {
  const tx = useTx();
  const [loaded, setLoaded] = useState<{ path: string; content: string | null; error: string | null }>({
    path: "",
    content: null,
    error: null,
  });

  useEffect(() => {
    let alive = true;
    call(commands.fsReadText(path)).then(
      (text) => alive && setLoaded({ path, content: text, error: null }),
      (err) => alive && setLoaded({ path, content: null, error: String(err) }),
    );
    return () => {
      alive = false;
    };
  }, [path]);

  const active = loaded.path === path ? loaded : null;
  const content = active?.content ?? null;
  const error = active?.error ?? null;

  return (
    <>
      <div className={styles.header}>
        <div className={styles.titleWrap}>
          <Icon name="file" size={15} />
          <span className={styles.titleText} title={path}>
            {basename(path)}
            {line != null ? `:${line}` : ""}
          </span>
        </div>
        <div className={styles.actions}>
          <Button
            size="small"
            onClick={() =>
              void editorService().openFile(path, {
                selection: line ? { line: Math.max(0, line - 1), col: 0 } : undefined,
                focus: true,
              })
            }
          >
            {tx("Open in Editor")}
          </Button>
          <IconButton icon="close" size="small" title={tx("Close")} onClick={onClose} />
        </div>
      </div>
      <div className={styles.body}>
        {error ? (
          <div className={styles.centerState}>
            <EmptyState title={error} />
          </div>
        ) : content === null ? (
          <div className={styles.centerState}>
            <Spinner size={16} />
          </div>
        ) : (
          <pre className={styles.filePreview}>{content}</pre>
        )}
      </div>
    </>
  );
}
