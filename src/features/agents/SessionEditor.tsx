/** An agent task as an editor tab: the conversation and a composer. */
import type { AgentTask } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { Button, EmptyState, Icon, IconButton, Spinner, T } from "@/ui";
import { notifications, useEditorShown, useToolWindowShown, type EditorInput } from "@/workbench/contributions";
import clsx from "clsx";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useShallow } from "zustand/react/shallow";
import styles from "./Session.module.css";
import autoStyles from "./Automations.module.css";
import { useAgentSettings } from "./agentSettings";
import {
  defaultAutomationsBackend,
  formatShortTimestamp,
  openAutomations,
  refreshAutomations,
  useAutomations,
} from "./automationsModel";
import { useAgentFontZoomSurface } from "./fontZoom";
import {
  entriesKey,
  findSubagent,
  sessionKey,
  subagentStatusLabel,
  subagentTitle,
  subagentWorking,
  type SubagentEntry,
} from "./model";
import { openTaskChanges, useChangesRefresh, useLocalHead, useTaskChanges } from "./session/ChangesTab";
import { FoldedContent } from "./session/Folds";
import { QuestionCard, type QuestionAnswer } from "./session/QuestionForm";
import { SessionComposer } from "./session/SessionComposer";
import { SessionViewerHost } from "./session/SessionViewerHost";
import { SessionDrawerContext, type SessionDrawerTarget } from "./session/drawerContext";
import { openSessionById } from "./sessionRefs";
import { Stream } from "./session/Stream";
import { focusedSession, registerReachableSession, setFocusedSession, type FocusedSession } from "./sessionFocus";
import { cancelTask, loadEntries, loadEntriesTail, markVisible, useAgents } from "./store";

export function SessionEditor({ input, docked = false }: { input: EditorInput; docked?: boolean }) {
  const id = (input.data as { task: string }).task;
  return <TaskSession key={id} id={id} docked={docked} />;
}

/**
 * What `select` reads from the store while this tab is `shown`. Hidden behind another tab, it keeps
 * what it had when it was hidden: a conversation streaming in the background renders nothing here,
 * and the tab catches up in one render when it is shown again.
 */
function useAgentsWhileShown<T>(shown: boolean, select: (s: ReturnType<typeof useAgents.getState>) => T): T {
  const held = useRef<{ value: T } | null>(null);
  return useAgents((s) => {
    if (shown || !held.current) held.current = { value: select(s) };
    return held.current.value;
  });
}

function TaskSession({ id, docked }: { id: string; docked: boolean }) {
  const tx = useTx();
  // A kept-alive tab stays mounted behind the shown one: it isn't read there, nor searched.
  const shown = useEditorShown();
  // A docked task is on screen while its tool window is; a tab's own `shown` is its editor slot's.
  const toolWindowShown = useToolWindowShown();
  const onScreen = docked ? toolWindowShown : shown;
  const loaded = useAgents((s) => s.loaded);
  // Hidden tabs keep the task object they had when hidden: task events (usage updates from every
  // running session) must not re-render every open conversation. They catch up when shown again.
  const task = useAgentsWhileShown(onScreen, (s) => s.tasks.get(id));
  const entries = useAgentsWhileShown(onScreen, (s) => s.entries.get(id));
  const { changes, commits } = useTaskChanges(id);
  useChangesRefresh(id, onScreen);
  const project = useProject((s) => s.project);
  const head = useLocalHead(
    task?.isolation === "local" ? task.status : null,
    project?.workspace ? (task?.projectRoot ?? project.root) : null,
  );
  // The subagent conversation shown, with the subagents that lead to it (empty: the task's own).
  const [path, setPath] = useState<string[]>([]);
  const [drawerTarget, setDrawerTarget] = useState<SessionDrawerTarget | null>(null);
  const view = docked ? (path.at(-1) ?? null) : null;
  const viewEntries = useAgentsWhileShown(shown, (s) => s.entries.get(entriesKey(id, view)));
  const loadError = useAgents((s) => s.entryLoads.get(entriesKey(id, view))?.error);
  // Each subagent's card, from its parent's conversation.
  const cards = useAgentsWhileShown(
    shown,
    useShallow((s) => path.map((sub, i) => findSubagent(s.entries.get(entriesKey(id, path[i - 1] ?? null)), sub))),
  );
  // Connecting to the project's agents clears what was loaded before: a tab restored with the
  // project reads its conversation once that is done, not before (#2414).
  const connected = useAgents((s) => s.loaded);
  useEffect(() => {
    // A hidden tab loads nothing: with many open conversations, fetching every history on
    // startup (or after switching projects) is what made switching and typing stutter.
    if (!connected || !onScreen) return;
    // Loaded entries are kept current by the task's events: reopening the tab needn't fetch them again.
    if (useAgents.getState().entries.has(id)) return;
    // A running task publishes absolute entry indices, so it needs the whole history at once.
    // An idle one opens on its newest 120 turns and pulls earlier pages as the reader scrolls up.
    const busy = task?.status === "running" || task?.status === "starting" || task?.status === "needsInput";
    void (busy ? loadEntries(id) : loadEntriesTail(id)).catch(() => undefined);
  }, [id, connected, onScreen, task?.status]);
  useEffect(() => {
    if (shown) return markVisible(id);
  }, [id, shown]);
  useEffect(() => {
    if (!connected || !onScreen) return;
    if (view && !useAgents.getState().entries.has(entriesKey(id, view))) {
      void loadEntries(id, view).catch(() => undefined);
    }
  }, [id, view, connected, onScreen]);
  useEffect(() => {
    if (!shown || docked) return;
    const onSessionRef = (e: Event) => {
      const sid = (e as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (sid && sid !== id) {
        // 统一跳转打开原会话标签页
        openSessionById(sid);
      }
    };
    const onOpenDrawer = (e: Event) => {
      const detail = (e as CustomEvent<SessionDrawerTarget>).detail;
      if (detail) setDrawerTarget(detail);
    };
    window.addEventListener("tangworks:open-session-ref", onSessionRef);
    window.addEventListener("tangworks:open-session-drawer", onOpenDrawer);
    return () => {
      window.removeEventListener("tangworks:open-session-ref", onSessionRef);
      window.removeEventListener("tangworks:open-session-drawer", onOpenDrawer);
    };
  }, [id, shown, docked]);
  const openSubagent = useCallback(
    (sub: string) => {
      if (docked) setPath((p) => [...p, sub]);
      else setDrawerTarget({ kind: "subagent", parentTaskId: id, subagentId: sub });
    },
    [docked, id],
  );
  // Answers in flight, kept across entry reloads so a refresh doesn't lose what was typed.
  const drafts = useRef(new Map<string, QuestionAnswer[]>());
  const [finding, setFinding] = useState(false);
  const [findFocus, setFindFocus] = useState(0);
  const [inputFocus, setInputFocus] = useState(0);
  const { fitWindowWidth, chatMaxWidthPx } = useAgentSettings();
  const sessionRoot = useRef<HTMLDivElement>(null);
  // 会话内容列宽：未设置时跟随主题默认（--agent-conversation-width），拖拽右侧把手后持久化。
  const [widthOverride, setWidthOverride] = useState<number | null>(null);
  const [widthDragging, setWidthDragging] = useState(false);
  const widthRef = useRef<number | null>(null);
  /** 拖动分栏时挂在 window 上的监听清理器；组件卸载时必须执行。 */
  const widthDragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => widthDragCleanupRef.current?.(), []);
  const conversationWidth = fitWindowWidth
    ? null
    : (widthOverride ?? (chatMaxWidthPx && chatMaxWidthPx > 0 ? chatMaxWidthPx : null));
  const persistConversationWidth = (value: number) => {
    setWidthOverride(value > 0 ? value : null);
    void call(commands.settingsSet("global", "agents.chatMaxWidthPx", JSON.stringify(value))).catch((err: unknown) =>
      notifications().notify({
        level: "error",
        title: "Couldn't save the chat width",
        body: String(err),
      }),
    );
  };
  const startConversationWidthDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const root = sessionRoot.current;
    if (!root) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const startX = e.clientX;
    const startWidth = conversationWidth ?? Math.min(root.clientWidth - 24, 900);
    widthRef.current = startWidth;
    setWidthDragging(true);
    handle.setPointerCapture(e.pointerId);
    const move = (event: PointerEvent) => {
      const next = Math.round(Math.min(1400, Math.max(420, startWidth + (event.clientX - startX) * 2)));
      widthRef.current = next;
      root.style.setProperty("--agent-conversation-width", `${next}px`);
    };
    const finish = (commit: boolean) => {
      cleanup();
      setWidthDragging(false);
      const value = widthRef.current;
      widthRef.current = null;
      if (commit && value != null) persistConversationWidth(value);
    };
    function cleanup() {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      widthDragCleanupRef.current = null;
    }
    const up = () => finish(true);
    const cancel = () => finish(false);
    // A previous drag can still own window listeners if a new one starts before pointerup.
    widthDragCleanupRef.current?.();
    widthDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };
  const resetConversationWidth = () => {
    sessionRoot.current?.style.removeProperty("--agent-conversation-width");
    persistConversationWidth(0);
  };
  const { fontZoom, zoomStyle } = useAgentFontZoomSurface(sessionRoot, sessionKey(id), docked, !!task);
  const canFocusInput = onScreen && !!task && task.status !== "archived" && !view;
  const session = useMemo<FocusedSession>(
    () => ({
      openFind: () => {
        setFinding(true);
        setFindFocus((n) => n + 1);
      },
      focusInput: canFocusInput ? () => setInputFocus((n) => n + 1) : undefined,
    }),
    [canFocusInput],
  );
  useLayoutEffect(() => {
    if (shown && sessionRoot.current?.contains(document.activeElement)) setFocusedSession(session);
    return () => {
      if (focusedSession() === session) setFocusedSession(null);
    };
  }, [session, shown]);
  useLayoutEffect(() => {
    if (session.focusInput) return registerReachableSession(session);
  }, [session]);
  const drawerContextValue = useMemo(
    () => ({
      openDrawer: setDrawerTarget,
      closeDrawer: () => setDrawerTarget(null),
    }),
    [],
  );
  const activeDrawer = !docked ? drawerTarget : null;
  if (!task) {
    if (!loaded) {
      return (
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <Spinner size={16} />
        </div>
      );
    }
    return <EmptyState title="This agent task no longer exists" />;
  }
  return (
    <SessionDrawerContext.Provider value={drawerContextValue}>
      <div
        ref={sessionRoot}
        className={clsx(
          styles.session,
          activeDrawer && styles.sessionWithDrawer,
          docked && styles.docked,
          fitWindowWidth && styles.fitWidth,
        )}
        style={
          {
            ...zoomStyle,
            ...(conversationWidth ? { "--agent-conversation-width": `${conversationWidth}px` } : {}),
          } as CSSProperties
        }
        onFocusCapture={() => shown && setFocusedSession(session)}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null) && focusedSession() === session) {
            setFocusedSession(null);
          }
        }}
      >
        <div className={styles.conversation}>
          {task.automation && <AutomationProvenanceBanner task={task} />}
          {view && <SubagentBar task={task} path={path} cards={cards} onNavigate={setPath} />}
          <FoldedContent.Provider value={finding && shown}>
            <Stream
              key={`${task.id}:${view ?? ""}`}
              task={task}
              entries={viewEntries ?? null}
              loadError={loadError}
              subagent={view ? (cards.at(-1) ?? null) : null}
              onOpenSubagent={openSubagent}
              finding={finding && shown}
              findFocus={findFocus}
              fontZoom={fontZoom}
              onCloseFind={() => setFinding(false)}
              drafts={drafts}
            />
          </FoldedContent.Provider>
          {view ? (
            <div className={styles.readOnly}>
              <T>Subagents take their instructions from the agent that started them.</T>
            </div>
          ) : (
            <>
              <QuestionCard task={task} entries={entries ?? null} drafts={drafts} />
              <SessionComposer
                task={task}
                focusRequest={inputFocus}
                focusRoot={sessionRoot}
                entries={entries ?? null}
                head={head}
                changes={changes ?? null}
                commits={commits}
                onOpenChanges={() => openTaskChanges(id)}
                onOpenSubagent={openSubagent}
              />
            </>
          )}
          {!fitWindowWidth && (
            <div
              role="separator"
              aria-label={tx("Resize conversation column")}
              aria-orientation="vertical"
              className={styles.conversationWidthHandle}
              data-dragging={widthDragging || undefined}
              title={tx("Drag to resize the conversation; double-click to reset")}
              onPointerDown={startConversationWidthDrag}
              onDoubleClick={resetConversationWidth}
            />
          )}
        </div>
        <SessionViewerHost target={activeDrawer} onClose={() => setDrawerTarget(null)} fontZoom={fontZoom} />
      </div>
    </SessionDrawerContext.Provider>
  );
}

/** Where a subagent conversation sits: the way back to the task, and the subagent's state. */
function SubagentBar({
  task,
  path,
  cards,
  onNavigate,
}: {
  task: AgentTask;
  path: string[];
  cards: Array<SubagentEntry | undefined>;
  onNavigate: (path: string[]) => void;
}) {
  const tx = useTx();
  const card = cards.at(-1);
  return (
    <div className={styles.subagentBar}>
      <IconButton icon="arrow-left" title="Back" onClick={() => onNavigate(path.slice(0, -1))} />
      <nav className={styles.crumbs} aria-label={tx("Subagent")}>
        <button type="button" className={styles.crumb} onClick={() => onNavigate([])} title={task.title}>
          {task.title}
        </button>
        {path.map((sub, i) => {
          const title = cards[i] ? subagentTitle(cards[i]) : tx("Subagent");
          return (
            <Fragment key={sub}>
              <Icon name="chevron-right" size={12} className={styles.muted} />
              {i === path.length - 1 ? (
                <span className={styles.crumbCurrent} title={cards[i]?.description ?? title}>
                  {title}
                </span>
              ) : (
                <button type="button" className={styles.crumb} onClick={() => onNavigate(path.slice(0, i + 1))}>
                  {title}
                </button>
              )}
            </Fragment>
          );
        })}
      </nav>
      {card && (
        <span className={styles.muted}>
          <T>{subagentStatusLabel(card.status)}</T>
        </span>
      )}
      {card && subagentWorking(card.status) && card.cancellable && (
        <IconButton icon="stop" title="Stop Subagent" onClick={() => void cancelTask(task.id, card.id)} />
      )}
    </div>
  );
}

function AutomationProvenanceBanner({ task }: { task: AgentTask }) {
  const meta = task.automation!;
  const parent = useAutomations((s) => s.snapshot.automations.find((a) => a.id === meta.automationId));
  return (
    <div className={autoStyles.provenanceBanner} data-testid="automation-provenance-banner">
      <div className={autoStyles.provenanceLeft}>
        <Icon name="clock" size={13} />
        <span>
          <T>Automated by</T> <strong>{meta.automationName}</strong>
        </span>
        <span className={autoStyles.mono}>#{meta.runNumber}</span>
        {parent?.enabled && parent.nextRunMs ? (
          <span className={autoStyles.provenanceNext} data-testid="automation-provenance-next">
            <span>·</span>
            <span>
              {parent.nextRunOverrideMs != null ? <T>Next (by agent):</T> : <T>Next:</T>}{" "}
              {formatShortTimestamp(parent.nextRunMs)}
            </span>
          </span>
        ) : null}
        {task.status === "needsInput" && (
          <span className={clsx(autoStyles.tag, autoStyles.tagWarn)}>
            <Icon name="warning" size={11} />
            <T>Waiting for approval</T>
          </span>
        )}
      </div>
      <div className={autoStyles.provenanceActions}>
        {parent?.enabled && (
          <Button
            size="small"
            icon="pause"
            onClick={() => void defaultAutomationsBackend.setEnabled(parent.id, false).then(() => refreshAutomations())}
          >
            <T>Pause Schedule</T>
          </Button>
        )}
        <Button size="small" onClick={() => openAutomations({ tab: "schedules", automationId: meta.automationId })}>
          <T>Open Automation</T>
        </Button>
      </div>
    </div>
  );
}
