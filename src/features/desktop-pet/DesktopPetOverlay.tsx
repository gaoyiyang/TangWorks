/**
 * 锐唐阁 (TangWorks) 内置「桌面宠物」全局悬浮层（复刻 Codeg PetWindow + PetBadge + PetPanel）：
 *  - Pointer Events 自由拖拽：拖动时根据水平方向自动切换 running_left / running_right 奔跑动画
 *  - 交互动画：鼠标悬停挥手打招呼（waving）、点击开心跳跃（jumping）
 *  - 实时联动 `useAgents` 任务表：running → 敲代码动画、needsInput → 等待提醒 + 徽标、完成 → 跳跃庆祝、失败 → 沮丧
 *  - 点击徽标可展开悬浮活跃任务面板，右键支持切换动作、调整大小、直达设置/市场或关闭桌宠
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import clsx from "clsx";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { Icon, T, showContextMenu } from "@/ui";
import { useAgents } from "@/features/agents/store";
import { sumStateDurations, type PetState } from "./animation";
import { petWindowDimensions } from "./DesktopPetWindow";
import { PetSprite } from "./PetSprite";
import {
  PET_FOCUS_TASK_EVENT,
  PET_ONESHOT_EVENT,
  PET_SESSIONS_EVENT,
  isPetRelevantSession,
  publishWindowPetSessions,
  removeWindowPetSessions,
  type PetFocusTaskPayload,
  type PetOneShotPayload,
} from "./sessionSync";
import { useDesktopPet } from "./store";
import styles from "./DesktopPet.module.css";

const INTERACTION_LOOPS = 3;
const JUMP_MS = sumStateDurations("jumping") * INTERACTION_LOOPS + 80;
const WAVE_MS = sumStateDurations("waving") * INTERACTION_LOOPS + 80;
const CELEBRATE_MS = sumStateDurations("jumping") * 3 + 80;
const FAIL_MS = sumStateDurations("failed") * 2 + 80;

export function DesktopPetOverlay() {
  const tx = useTx();
  const enabled = useDesktopPet((s) => s.enabled);
  const activePetId = useDesktopPet((s) => s.activePetId);
  const scale = useDesktopPet((s) => s.scale);
  const right = useDesktopPet((s) => s.right);
  const bottom = useDesktopPet((s) => s.bottom);
  const screenX = useDesktopPet((s) => s.screenX);
  const screenY = useDesktopPet((s) => s.screenY);
  const showBubble = useDesktopPet((s) => s.showBubble);
  const setPosition = useDesktopPet((s) => s.setPosition);
  const setScale = useDesktopPet((s) => s.setScale);
  const setEnabled = useDesktopPet((s) => s.setEnabled);
  const setActivePetId = useDesktopPet((s) => s.setActivePetId);
  const resetPosition = useDesktopPet((s) => s.resetPosition);

  const desktop = isTauri();

  // 桌面端：由全局唯一透明置顶窗口 (`tangworks-pet`) 承载桌宠，可在整个桌面任意拖拽；
  // 任意 IDE 窗口内不再重复渲染窗口内浮层，确保全局只存在 1 只桌宠。Web 模式保留页内悬浮层。
  useEffect(() => {
    if (!desktop) return;
    if (!enabled) {
      void invoke("window_close_tangworks_pet").catch(() => {});
      return;
    }
    let alive = true;
    void (async () => {
      let targetId = activePetId;
      if (!targetId) {
        const list = await call(commands.petList()).catch(() => []);
        if (!alive || list.length === 0) return;
        targetId = list[0]!.id;
        setActivePetId(targetId);
      }
      if (!alive) return;
      const { width, height } = petWindowDimensions(scale);
      await invoke("window_open_tangworks_pet", {
        width,
        height,
        x: screenX,
        y: screenY,
      }).catch((err) => console.warn("[DesktopPet] failed to open global pet window:", err));
    })();
    return () => {
      alive = false;
    };
  }, [desktop, enabled, activePetId, scale, screenX, screenY, setActivePetId]);

  // 只跟踪桌宠关心的状态字段：usage / token 等高频更新不再驱动桌宠重绘和跨窗口广播
  const petTaskSignature = useAgents((s) => {
    let signature = "";
    for (const t of s.tasks.values()) {
      signature += `${t.id}\u0000${t.status}\u0000${t.title}\u0000${t.provider}\u0000${t.cwd}\u0000${t.projectRoot}\u0000${t.updatedMs}\n`;
    }
    return signature;
  });
  const tasksMap = useMemo(() => useAgents.getState().tasks, [petTaskSignature]);

  const [spriteUrl, setSpriteUrl] = useState<string | null>(null);
  const [interactionState, setInteractionState] = useState<PetState | null>(null);
  const [oneShotState, setOneShotState] = useState<PetState | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);

  const interactionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const oneShotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draggingRef = useRef(false);
  /** 拖动期间挂在 window 上的监听清理器；组件卸载时必须执行。 */
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);
  const prevBusyIdsRef = useRef<Set<string>>(new Set());
  /** 桌宠会对同一次点击补发事件；保留最近几条 eventId 去重，A→B 连点也不误杀 A 的重试。 */
  const lastFocusEventIdsRef = useRef<string[]>([]);

  // 加载真实精灵图宠物（仅 Web 模式页内浮层需要，桌面端由独立全局窗口加载）
  useEffect(() => {
    if (desktop || !enabled) {
      queueMicrotask(() => setSpriteUrl(null));
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    void (async () => {
      let targetId = activePetId;
      if (!targetId) {
        const list = await call(commands.petList()).catch(() => []);
        if (!alive) return;
        if (list.length === 0) {
          setSpriteUrl(null);
          return;
        }
        targetId = list[0]!.id;
        setActivePetId(targetId);
      }
      try {
        const asset = await call(commands.petReadSprite(targetId));
        if (!alive) return;
        const bin = atob(asset.dataBase64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: asset.mime });
        objectUrl = URL.createObjectURL(blob);
        setSpriteUrl(objectUrl);
      } catch {
        if (alive) setSpriteUrl(null);
      }
    })();
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [enabled, activePetId, setActivePetId]);

  // 仅保留「进行中」与「未审查/失败」会话（以 useAgents.unread 为单一事实源，避免已读会话因旧 t.unread 残留）
  const unreadSet = useAgents((s) => s.unread);
  const activeTasks = useMemo(() => {
    const list = Array.from(tasksMap.values()).filter(
      (t) => t.deletedMs == null && isPetRelevantSession(t.status, unreadSet.has(t.id)),
    );
    list.sort((a, b) => (b.updatedMs ?? b.createdMs ?? 0) - (a.updatedMs ?? a.createdMs ?? 0));
    return list;
  }, [tasksMap, unreadSet]);

  const waitingTasks = useMemo(() => activeTasks.filter((t) => t.status === "needsInput"), [activeTasks]);
  const runningTasks = useMemo(
    () => activeTasks.filter((t) => t.status === "running" || t.status === "starting"),
    [activeTasks],
  );

  // 桌面端：实时将本窗口的活跃/未审查 Agent 任务同步到全局唯一桌宠独立窗口（tangworks-pet）
  useEffect(() => {
    if (!desktop) return;
    let label = "main";
    try {
      label = getCurrentWindow().label;
    } catch {
      // ignore
    }
    const snapshot = publishWindowPetSessions(label, activeTasks, unreadSet);
    void emit(PET_SESSIONS_EVENT, snapshot).catch(() => {});
  }, [desktop, activeTasks, unreadSet]);

  // 窗口卸载时清理当前窗口上报的会话桶，避免关闭编辑器窗口后桌宠残留旧状态
  useEffect(() => {
    if (!desktop) return;
    let label = "main";
    try {
      label = getCurrentWindow().label;
    } catch {
      // ignore
    }
    return () => {
      const snapshot = removeWindowPetSessions(label);
      void emit(PET_SESSIONS_EVENT, snapshot).catch(() => {});
    };
  }, [desktop]);

  // 响应桌宠窗口点击某个活跃会话：通知当前工作台切换到该会话
  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<PetFocusTaskPayload>(PET_FOCUS_TASK_EVENT, (ev) => {
      if (disposed) return;
      const taskId = ev.payload?.taskId;
      if (!taskId) return;
      const eventId = ev.payload?.eventId;
      if (eventId) {
        const handled = lastFocusEventIdsRef.current;
        if (handled.includes(eventId)) return;
        handled.push(eventId);
        if (handled.length > 8) handled.shift();
      }
      window.dispatchEvent(new CustomEvent("tangworks:focus-task", { detail: { taskId } }));
      const task = useAgents.getState().tasks.get(taskId);
      if (task) {
        void executeAction("agents.adoptTask", { task });
      }
    })
      .then((off) => {
        if (disposed) off();
        else unlisten = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [desktop]);

  // 监测任务完成/出错，自动触发一次庆祝或沮丧一次性动画（同时推送给桌面端独立桌宠窗口）
  useEffect(() => {
    const prev = prevBusyIdsRef.current;
    const nowBusy = new Set<string>();
    let celebrated = false;
    let failed = false;

    for (const t of tasksMap.values()) {
      if (t.deletedMs != null || t.status === "archived") continue;
      if (t.status === "running" || t.status === "starting" || t.status === "needsInput") {
        nowBusy.add(t.id);
      } else if (prev.has(t.id)) {
        if (t.status === "failed") failed = true;
        else if (t.status === "ready") celebrated = true;
      }
    }
    prevBusyIdsRef.current = nowBusy;

    if (failed || celebrated) {
      const nextState: PetState = failed ? "failed" : "jumping";
      const dur = failed ? FAIL_MS : CELEBRATE_MS;
      if (desktop) {
        const payload: PetOneShotPayload = { kind: failed ? "failed" : "jumping", ts: Date.now() };
        void emit(PET_ONESHOT_EVENT, payload).catch(() => {});
      }
      queueMicrotask(() => {
        if (oneShotTimerRef.current) clearTimeout(oneShotTimerRef.current);
        setOneShotState(nextState);
        oneShotTimerRef.current = setTimeout(() => {
          setOneShotState(null);
          oneShotTimerRef.current = null;
        }, dur);
      });
    }
  }, [tasksMap, desktop]);

  useEffect(() => {
    return () => {
      if (interactionTimerRef.current) clearTimeout(interactionTimerRef.current);
      if (oneShotTimerRef.current) clearTimeout(oneShotTimerRef.current);
    };
  }, []);

  const triggerInteraction = useCallback((next: PetState, durationMs: number) => {
    if (interactionTimerRef.current) clearTimeout(interactionTimerRef.current);
    setInteractionState(next);
    interactionTimerRef.current = setTimeout(() => {
      setInteractionState(null);
      interactionTimerRef.current = null;
    }, durationMs);
  }, []);

  const ambientState: PetState = waitingTasks.length > 0 ? "waiting" : runningTasks.length > 0 ? "running" : "idle";
  const effectiveState: PetState = interactionState ?? oneShotState ?? ambientState;

  // Pointer Events 自由拖拽：拖动时根据移动方向播放奔跑动画，松手自动持久化位置
  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("[data-pet-interactive='true']")) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const startRight = right;
    const startBottom = bottom;
    let moved = false;
    let lastX = startX;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      draggingRef.current = true;

      const stepDx = ev.clientX - lastX;
      lastX = ev.clientX;
      if (Math.abs(stepDx) >= 1) {
        if (interactionTimerRef.current) {
          clearTimeout(interactionTimerRef.current);
          interactionTimerRef.current = null;
        }
        setInteractionState(stepDx > 0 ? "running_right" : "running_left");
      }

      const maxRight = Math.max(16, window.innerWidth - 140);
      const maxBottom = Math.max(40, window.innerHeight - 150);
      const nextRight = Math.min(maxRight, Math.max(8, startRight - dx));
      const nextBottom = Math.min(maxBottom, Math.max(28, startBottom - dy));
      setPosition(nextRight, nextBottom);
    };

    const onUp = () => {
      cleanup();
      if (moved) {
        draggingRef.current = false;
        setInteractionState(null);
      } else {
        // 轻点桌宠：开心跳一下
        triggerInteraction("jumping", JUMP_MS);
      }
    };
    function cleanup() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      dragCleanupRef.current = null;
    }

    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const handleContextMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    showContextMenu(e, [
      {
        id: "pet-wave",
        label: tx("Wave Hello"),
        verbatim: true,
        run: () => triggerInteraction("waving", WAVE_MS),
      },
      {
        id: "pet-jump",
        label: tx("Jump & Celebrate"),
        verbatim: true,
        run: () => triggerInteraction("jumping", JUMP_MS),
      },
      { kind: "separator" },
      {
        id: "pet-scale",
        label: tx("Pet Size"),
        verbatim: true,
        submenu: [
          {
            id: "pet-s-sm",
            label: tx("Small (60%)"),
            verbatim: true,
            checked: scale <= 0.65,
            run: () => setScale(0.6),
          },
          {
            id: "pet-s-md",
            label: tx("Medium (75%)"),
            verbatim: true,
            checked: scale > 0.65 && scale < 0.95,
            run: () => setScale(0.75),
          },
          {
            id: "pet-s-lg",
            label: tx("Large (100%)"),
            verbatim: true,
            checked: scale >= 0.95,
            run: () => setScale(1.0),
          },
        ],
      },
      {
        id: "pet-reset-pos",
        label: tx("Reset Pet Position"),
        verbatim: true,
        run: () => resetPosition(),
      },
      {
        id: "pet-settings",
        label: tx("Desktop Pet Settings & Marketplace…"),
        verbatim: true,
        icon: "settings",
        run: () => void executeAction("desktopPet.settings"),
      },
      { kind: "separator" },
      {
        id: "pet-hide",
        label: tx("Hide Desktop Pet"),
        verbatim: true,
        icon: "close",
        run: () => setEnabled(false),
      },
    ]);
  };

  // 桌面端由独立全局透明悬浮窗 (`tangworks-pet`) 渲染，IDE 窗口内不再渲染页内浮层
  if (desktop || !enabled || !spriteUrl) return null;

  const badgeCount = waitingTasks.length + runningTasks.length;
  const bubbleText =
    waitingTasks.length > 0 ? tx("Waiting for your input") : runningTasks.length > 0 ? runningTasks[0]!.title : null;

  return (
    <div
      className={styles.overlayRoot}
      style={{ right: `${right}px`, bottom: `${bottom}px` }}
      onPointerDown={handlePointerDown}
      onContextMenu={handleContextMenu}
      onMouseEnter={() => {
        if (!draggingRef.current && effectiveState === "idle") {
          triggerInteraction("waving", WAVE_MS);
        }
      }}
    >
      {/* 悬浮活跃任务面板（点击状态徽标展开） */}
      {panelOpen && (
        <div className={styles.petPanel} data-pet-interactive="true">
          <div className={styles.petPanelHeader}>
            <span className={styles.petPanelTitle}>
              <T>Agent Activity</T>
            </span>
            <button
              type="button"
              className={styles.petPanelClose}
              aria-label={tx("Close")}
              onClick={() => setPanelOpen(false)}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
          {activeTasks.length === 0 ? (
            <div className={styles.petPanelEmpty}>
              <T>No active agent tasks</T>
            </div>
          ) : (
            <div className={styles.petPanelList}>
              {activeTasks.slice(0, 6).map((task) => (
                <button
                  key={task.id}
                  type="button"
                  className={styles.petTaskRow}
                  onClick={() => {
                    setPanelOpen(false);
                    void executeAction("agents.adoptTask", { task });
                  }}
                >
                  <span
                    className={clsx(
                      styles.petTaskDot,
                      task.status === "needsInput"
                        ? styles.dotWarn
                        : task.status === "running" || task.status === "starting"
                          ? styles.dotRun
                          : styles.dotIdle,
                    )}
                  />
                  <span className={styles.petTaskTitle}>{task.title}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 状态气泡 */}
      {showBubble && bubbleText && !panelOpen && (
        <button
          type="button"
          data-pet-interactive="true"
          className={clsx(styles.statusBubble, waitingTasks.length > 0 && styles.statusBubbleWarn)}
          onClick={() => setPanelOpen(true)}
          title={bubbleText}
        >
          <span className={styles.statusBubbleText}>{bubbleText}</span>
        </button>
      )}

      {/* 桌宠本体（仅渲染真实精灵图宠物，不再渲染占位矢量图） + 右上角任务状态徽标 */}
      <div className={styles.petBody}>
        <PetSprite spritesheetUrl={spriteUrl} state={effectiveState} scale={scale} label={tx("Desktop Pet")} />

        {badgeCount > 0 && (
          <button
            type="button"
            data-pet-interactive="true"
            className={clsx(styles.statusBadge, waitingTasks.length > 0 && styles.statusBadgeWarn)}
            title={tx("Agent Activity")}
            onClick={(e) => {
              e.stopPropagation();
              setPanelOpen((v) => !v);
            }}
          >
            {badgeCount}
          </button>
        )}
      </div>
    </div>
  );
}
