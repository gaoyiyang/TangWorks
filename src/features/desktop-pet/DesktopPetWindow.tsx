/**
 * 锐唐阁 (TangWorks) 全局唯一独立桌面宠物悬浮窗（对齐 Codeg `PetWindow` + `PetBadge` + `PetPanel` + `usePetDrag`）：
 *  - 运行在独立透明、无边框、置顶、不占任务栏的 Tauri 窗口 (`tangworks-pet`) 中
 *  - 实时订阅主工作台与编辑器窗口同步的活跃 Agent 会话状态：
 *      · `needsInput` → `waiting` 等待提醒动画 + 琥珀色徽标
 *      · `running` / `starting` → `running` 敲代码动画 + 蓝色运行数徽标
 *      · 任务完成 → 自动播放 `jumping` 庆祝动画；任务失败 → 播放 `failed` 沮丧动画 + 红色异常徽标
 *  - 点击右上角状态徽标原地向上展开「活跃会话面板」（自动扩展窗口并锚定桌宠屏幕位置不动），
 *    点击任意会话即可一键唤起并聚焦 TangWorks 工作台窗口跳转到对应会话
 *  - 通过 Pointer Events + `getCurrentWindow().setPosition(PhysicalPosition)` 实现跨全屏/多显示器自由拖拽，
 *    拖动过程中丝滑切换 `running_left` / `running_right` 奔跑动画；短按触发开心跳跃、空闲悬停挥手打招呼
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
import { LogicalSize, PhysicalPosition } from "@tauri-apps/api/dpi";
import { emit, listen } from "@tauri-apps/api/event";
import { Menu } from "@tauri-apps/api/menu";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getAllWebviewWindows } from "@tauri-apps/api/webviewWindow";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { ContextMenuHost, Icon, T, showContextMenu } from "@/ui";
import { SPRITE_FRAME_HEIGHT, SPRITE_FRAME_WIDTH, sumStateDurations, type PetState } from "./animation";
import { PetSprite } from "./PetSprite";
import {
  buildMergedPetSessionsSnapshot,
  PET_FOCUS_TASK_EVENT,
  PET_ONESHOT_EVENT,
  PET_SESSIONS_EVENT,
  PET_SESSIONS_STORAGE_KEY,
  type PetFocusTaskPayload,
  type PetOneShotPayload,
  type PetSessionsSnapshot,
} from "./sessionSync";
import { useDesktopPet } from "./store";
import styles from "./DesktopPet.module.css";

const CLICK_THRESHOLD_PX = 5;
const DIRECTION_IDLE_MS = 160;
const INTERACTION_LOOPS = 3;
const JUMP_MS = sumStateDurations("jumping") * INTERACTION_LOOPS + 80;
const WAVE_MS = sumStateDurations("waving") * INTERACTION_LOOPS + 80;
const CELEBRATE_MS = sumStateDurations("jumping") * 3 + 80;
const FAIL_MS = sumStateDurations("failed") * 2 + 80;

const PANEL_MIN_WIDTH = 272;
const PANEL_EXTRA_HEIGHT = 244;

export function petWindowDimensions(scale: number): { width: number; height: number } {
  return {
    width: Math.max(100, Math.round(SPRITE_FRAME_WIDTH * scale + 24)),
    height: Math.max(100, Math.round(SPRITE_FRAME_HEIGHT * scale + 24)),
  };
}

export function DesktopPetWindow() {
  const tx = useTx();
  const enabled = useDesktopPet((s) => s.enabled);
  const activePetId = useDesktopPet((s) => s.activePetId);
  const scale = useDesktopPet((s) => s.scale);
  const setEnabled = useDesktopPet((s) => s.setEnabled);
  const setScale = useDesktopPet((s) => s.setScale);
  const setActivePetId = useDesktopPet((s) => s.setActivePetId);
  const setScreenPosition = useDesktopPet((s) => s.setScreenPosition);

  const [spriteUrl, setSpriteUrl] = useState<string | null>(null);
  const [dragState, setDragState] = useState<PetState | null>(null);
  const [interactionState, setInteractionState] = useState<PetState | null>(null);
  const [oneShotState, setOneShotState] = useState<PetState | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [sessionSnapshot, setSessionSnapshot] = useState<PetSessionsSnapshot>(() => buildMergedPetSessionsSnapshot());

  const interactionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const oneShotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draggingRef = useRef(false);
  const dirIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 拖动期间挂在 window 上的监听清理器；组件卸载时必须执行，避免僵尸监听。 */
  const dragCleanupRef = useRef<(() => void) | null>(null);
  // 记录展开面板前桌宠的物理像素坐标，收起面板时精确还原回原位，不漂移
  const collapsedAnchorRef = useRef<{ x: number; y: number } | null>(null);

  // 若用户在任意主窗口或设置窗口关闭了桌宠，则隐藏（而非销毁）窗口，保留已解码精灵图以便下次 0ms 秒出
  useEffect(() => {
    if (!enabled) {
      queueMicrotask(() => setPanelOpen(false));
      void invoke("window_close_tangworks_pet").catch(() => void getCurrentWindow().hide());
    }
  }, [enabled]);

  // 订阅跨窗口活跃会话快照（Tauri 事件 + localStorage storage 双通道，确保零延迟且重启即恢复）
  useEffect(() => {
    let disposed = false;
    let unlistenSessions: (() => void) | null = null;
    let unlistenOneShot: (() => void) | null = null;

    const refreshFromStorage = () => {
      if (!disposed) setSessionSnapshot(buildMergedPetSessionsSnapshot());
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === PET_SESSIONS_STORAGE_KEY) refreshFromStorage();
    };
    window.addEventListener("storage", onStorage);
    refreshFromStorage();

    void Promise.all([
      listen<PetSessionsSnapshot>(PET_SESSIONS_EVENT, (ev) => {
        if (disposed || !ev.payload || !Array.isArray(ev.payload.sessions)) return;
        setSessionSnapshot(ev.payload);
      }),
      listen<PetOneShotPayload>(PET_ONESHOT_EVENT, (ev) => {
        if (disposed || draggingRef.current || !ev.payload?.kind) return;
        const kind = ev.payload.kind;
        const dur = kind === "failed" ? FAIL_MS : CELEBRATE_MS;
        if (oneShotTimerRef.current) clearTimeout(oneShotTimerRef.current);
        setOneShotState(kind);
        oneShotTimerRef.current = setTimeout(() => {
          setOneShotState(null);
          oneShotTimerRef.current = null;
        }, dur);
      }),
    ])
      .then(([offSessions, offOneShot]) => {
        if (disposed) {
          offSessions();
          offOneShot();
        } else {
          unlistenSessions = offSessions;
          unlistenOneShot = offOneShot;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      window.removeEventListener("storage", onStorage);
      unlistenSessions?.();
      unlistenOneShot?.();
    };
  }, []);

  // 拖动监听挂在 window 上：窗口隐藏/关闭卸载组件时必须解绑，否则会残留并继续拖拽。
  useEffect(() => () => dragCleanupRef.current?.(), []);

  // 动态调整透明悬浮窗尺寸：收起时贴合精灵图，展开「活跃会话面板」时原地向上向左扩展且锚定桌宠不动
  useEffect(() => {
    const win = getCurrentWindow();
    const { width: baseW, height: baseH } = petWindowDimensions(scale);

    if (!panelOpen) {
      const anchor = collapsedAnchorRef.current;
      collapsedAnchorRef.current = null;
      let cancelled = false;
      void (async () => {
        try {
          await win.setSize(new LogicalSize(baseW, baseH));
          if (cancelled) return;
          // Restore the exact anchor, including negative coordinates on a monitor left of
          // or above the primary one: clamping to 0 would teleport the pet.
          if (anchor) await win.setPosition(new PhysicalPosition(anchor.x, anchor.y));
        } catch {
          // The window can be hidden or destroyed while the panel closes.
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    let cancelled = false;
    void (async () => {
      const expandedW = Math.max(baseW, PANEL_MIN_WIDTH);
      const expandedH = baseH + PANEL_EXTRA_HEIGHT;
      try {
        const [pos, sf] = await Promise.all([win.outerPosition(), win.scaleFactor()]);
        if (cancelled) return;
        const factor = Number.isFinite(sf) && sf > 0 ? sf : window.devicePixelRatio || 1;
        if (!collapsedAnchorRef.current) {
          collapsedAnchorRef.current = { x: pos.x, y: pos.y };
        }
        const anchor = collapsedAnchorRef.current;
        // Negative coordinates are legitimate (a monitor left of or above the primary one).
        const nextX = Math.round(anchor.x - (expandedW - baseW) * factor);
        const nextY = Math.round(anchor.y - (expandedH - baseH) * factor);
        await win.setSize(new LogicalSize(expandedW, expandedH));
        if (cancelled) return;
        await win.setPosition(new PhysicalPosition(nextX, nextY));
      } catch {
        if (!cancelled) {
          await win.setSize(new LogicalSize(expandedW, expandedH)).catch(() => {});
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [scale, panelOpen]);

  // 面板展开时按 Esc 或点击桌面其他区域（blur）自动收起
  useEffect(() => {
    if (!panelOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPanelOpen(false);
    };
    const onBlur = () => setPanelOpen(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [panelOpen]);

  // 加载当前启用的真实精灵图宠物（隐藏时不释放已解码纹理，下次显示无需重新解码直接秒出）
  useEffect(() => {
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
  }, [activePetId, setActivePetId]);

  const triggerInteraction = useCallback((next: PetState, ms: number) => {
    if (interactionTimerRef.current) clearTimeout(interactionTimerRef.current);
    setInteractionState(next);
    interactionTimerRef.current = setTimeout(() => {
      setInteractionState(null);
      interactionTimerRef.current = null;
    }, ms);
  }, []);

  useEffect(
    () => () => {
      if (interactionTimerRef.current) clearTimeout(interactionTimerRef.current);
      if (oneShotTimerRef.current) clearTimeout(oneShotTimerRef.current);
      if (dirIdleTimerRef.current) clearTimeout(dirIdleTimerRef.current);
    },
    [],
  );

  /** 点击某个活跃会话：收起面板 → 优先聚焦已打开的工作台窗口（主窗口或独立工作台） → 切换到对应会话 */
  const focusTaskInWorkbench = useCallback(async (taskId: string) => {
    setPanelOpen(false);
    const eventId = `${taskId}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const payload: PetFocusTaskPayload = { taskId, ts: Date.now(), eventId };
    let focused = false;
    try {
      const windows = await getAllWebviewWindows();
      const target = windows.find((w) => w.label === "tangworks-workbench") ?? windows.find((w) => w.label === "main");
      if (target) {
        // A minimized window must be restored before it can take focus; the pet panel closes on blur.
        await target.unminimize().catch(() => {});
        await target.show().catch(() => {});
        await target.setFocus().catch(() => {});
        focused = true;
      }
    } catch {
      // Fall through to opening the workbench window.
    }
    if (!focused) {
      await invoke("window_open_tangworks_workbench", { project: null }).catch(() => {});
    }
    void emit(PET_FOCUS_TASK_EVENT, payload).catch(() => {});
    // 若工作台刚从后台恢复，补发一次确保事件必达；复用同一个 eventId，接收端只处理一次
    window.setTimeout(() => {
      void emit(PET_FOCUS_TASK_EVENT, { taskId, ts: Date.now(), eventId }).catch(() => {});
    }, 120);
  }, []);

  const { runningCount, waitingCount, errorCount, sessions } = sessionSnapshot;
  const ambientState: PetState = waitingCount > 0 ? "waiting" : runningCount > 0 ? "running" : "idle";

  // 对齐 Codeg PetBadge 优先级：error / waiting / running
  const badge = useMemo<{ kind: "waiting" | "running" | "error"; count: number } | null>(() => {
    if (waitingCount > 0) return { kind: "waiting", count: waitingCount };
    if (runningCount > 0) return { kind: "running", count: runningCount };
    if (errorCount > 0) return { kind: "error", count: errorCount };
    return null;
  }, [waitingCount, runningCount, errorCount]);

  /**
   * 复刻 Codeg `usePetDrag`：使用物理像素 `setPosition` 驱动无边框窗口在全桌面自由移动，
   * 拖动时实时判定水平方向并切换 `running_left` / `running_right`，短按 (< 5px) 触发跳跃动画。
   */
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || panelOpen) return;
    if ((e.target as HTMLElement).closest("[data-pet-interactive='true']")) return;
    e.preventDefault();
    const target = e.currentTarget;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    const startScreenX = e.screenX;
    const startScreenY = e.screenY;
    let lastScreenX = e.screenX;
    let maxMoved = 0;
    let rafId: number | null = null;
    let pending: { x: number; y: number } | null = null;
    let inFlight = false;
    let startWinPos: { x: number; y: number } | null = null;
    let scaleFactor = window.devicePixelRatio || 1;
    const win = getCurrentWindow();

    draggingRef.current = true;

    void Promise.all([win.outerPosition(), win.scaleFactor()])
      .then(([pos, sf]) => {
        startWinPos = { x: pos.x, y: pos.y };
        if (Number.isFinite(sf) && sf > 0) scaleFactor = sf;
      })
      .catch(() => {});

    const flush = () => {
      rafId = null;
      if (inFlight || !pending) return;
      const next = pending;
      pending = null;
      inFlight = true;
      void win
        .setPosition(new PhysicalPosition(Math.round(next.x), Math.round(next.y)))
        .catch(() => {})
        .finally(() => {
          inFlight = false;
          if (pending && rafId === null) rafId = requestAnimationFrame(flush);
        });
    };

    const onMove = (ev: PointerEvent) => {
      if (!draggingRef.current) return;
      const dx = ev.screenX - startScreenX;
      const dy = ev.screenY - startScreenY;
      const dist = Math.hypot(dx, dy);
      if (dist > maxMoved) maxMoved = dist;
      if (maxMoved < CLICK_THRESHOLD_PX || !startWinPos) return;

      pending = {
        x: startWinPos.x + dx * scaleFactor,
        y: startWinPos.y + dy * scaleFactor,
      };
      if (rafId === null) rafId = requestAnimationFrame(flush);

      const stepX = ev.screenX - lastScreenX;
      lastScreenX = ev.screenX;
      if (Math.abs(stepX) >= 1) {
        setDragState(stepX > 0 ? "running_right" : "running_left");
        if (dirIdleTimerRef.current) clearTimeout(dirIdleTimerRef.current);
        dirIdleTimerRef.current = setTimeout(() => {
          setDragState(null);
          dirIdleTimerRef.current = null;
        }, DIRECTION_IDLE_MS);
      }
    };

    const onUp = () => {
      cleanupDrag();
      setDragState(null);
      if (maxMoved < CLICK_THRESHOLD_PX) {
        triggerInteraction("jumping", JUMP_MS);
      } else {
        void win
          .outerPosition()
          .then((pos) => setScreenPosition(pos.x, pos.y))
          .catch(() => {});
      }
    };

    function cleanupDrag() {
      draggingRef.current = false;
      pending = null;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (dirIdleTimerRef.current) {
        clearTimeout(dirIdleTimerRef.current);
        dirIdleTimerRef.current = null;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      dragCleanupRef.current = null;
    }

    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanupDrag;
    // A stale drag's cleanup sets this false; this pointerdown owns the drag now.
    draggingRef.current = true;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const onContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const hidePet = () => {
      setPanelOpen(false);
      setEnabled(false);
      void invoke("window_close_tangworks_pet").catch(() => void getCurrentWindow().hide());
    };

    const busySessions = sessions
      .filter((s) => s.status === "needsInput" || s.status === "running" || s.status === "starting")
      .slice(0, 5);

    const nativeItems: NonNullable<Parameters<typeof Menu.new>[0]>["items"] = [
      ...(busySessions.length > 0
        ? [
            ...busySessions.map((s) => ({
              id: `pet.session.${s.id}`,
              text: `${s.status === "needsInput" ? "[!] " : ""}${s.title}`,
              action: () => void focusTaskInWorkbench(s.id),
            })),
            { item: "Separator" as const },
          ]
        : []),
      {
        id: "pet.panel",
        text: tx("Agent Activity"),
        action: () => setPanelOpen((v) => !v),
      },
      { item: "Separator" },
      { id: "pet.wave", text: tx("Wave Hello"), action: () => triggerInteraction("waving", WAVE_MS) },
      { id: "pet.jump", text: tx("Jump & Celebrate"), action: () => triggerInteraction("jumping", JUMP_MS) },
      { item: "Separator" },
      { id: "pet.smaller", text: tx("Smaller"), action: () => setScale(scale - 0.1) },
      { id: "pet.larger", text: tx("Larger"), action: () => setScale(scale + 0.1) },
      { item: "Separator" },
      { id: "pet.hide", text: tx("Hide Desktop Pet"), action: hidePet },
    ];

    // 优先弹出系统原生右键菜单：可突破桌宠小窗边界，不会被裁剪也不会遮挡桌宠本体
    void Menu.new({ items: nativeItems })
      .then((menu) => menu.popup())
      .catch(() => {
        showContextMenu({ x: e.clientX, y: e.clientY }, [
          { label: tx("Agent Activity"), run: () => setPanelOpen((v) => !v) },
          { kind: "separator" },
          { label: tx("Wave Hello"), run: () => triggerInteraction("waving", WAVE_MS) },
          { label: tx("Jump & Celebrate"), run: () => triggerInteraction("jumping", JUMP_MS) },
          { kind: "separator" },
          { label: tx("Smaller"), run: () => setScale(scale - 0.1) },
          { label: tx("Larger"), run: () => setScale(scale + 0.1) },
          { kind: "separator" },
          { label: tx("Hide Desktop Pet"), run: hidePet },
        ]);
      });
  };

  if (!enabled || !spriteUrl) return null;

  const visualState: PetState = dragState ?? interactionState ?? oneShotState ?? ambientState;
  const badgeTooltip =
    badge?.kind === "waiting"
      ? tx("Waiting for your input")
      : badge?.kind === "running"
        ? tx("Agent Activity")
        : tx("Agent Activity");

  return (
    <div
      className={clsx(styles.petWindowRoot, !panelOpen && styles.petWindowCompact)}
      style={{ cursor: panelOpen ? "default" : dragState ? "grabbing" : "grab" }}
      onPointerDown={onPointerDown}
      onMouseEnter={() => {
        if (!draggingRef.current && !panelOpen && ambientState === "idle") {
          triggerInteraction("waving", WAVE_MS);
        }
      }}
      onContextMenu={onContextMenu}
    >
      {/* 悬浮活跃任务面板（点击右上角状态徽标原地向上展开，点击条目直达主工作台对应会话） */}
      {panelOpen && (
        <div className={styles.petWindowPanelWrap} data-pet-interactive="true">
          <div className={styles.petPanel}>
            <div className={styles.petPanelHeader}>
              <span className={styles.petPanelTitle}>
                <T>Agent Activity</T>
                {sessions.length > 0 ? ` (${sessions.length})` : ""}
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
            {sessions.length === 0 ? (
              <div className={styles.petPanelEmpty}>
                <T>No active agent tasks</T>
              </div>
            ) : (
              <div className={styles.petPanelList}>
                {sessions.slice(0, 8).map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={styles.petTaskRow}
                    title={s.title}
                    onClick={() => void focusTaskInWorkbench(s.id)}
                  >
                    <span
                      className={clsx(
                        styles.petTaskDot,
                        s.status === "needsInput"
                          ? styles.dotWarn
                          : s.status === "running" || s.status === "starting"
                            ? clsx(styles.dotRun, styles.dotRunPulse)
                            : s.status === "failed"
                              ? styles.dotError
                              : s.unread
                                ? styles.dotWarn
                                : styles.dotIdle,
                      )}
                    />
                    <span className={styles.petTaskTitle}>{s.title}</span>
                    <span className={styles.petTaskProvider}>{s.provider}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 桌宠本体 + 右上角实时会话状态徽标 */}
      <div className={styles.petBody}>
        <PetSprite spritesheetUrl={spriteUrl} state={visualState} scale={scale} label={tx("Desktop Pet")} />

        {badge && (
          <button
            type="button"
            data-pet-interactive="true"
            className={clsx(
              styles.statusBadge,
              badge.kind === "waiting" && styles.statusBadgeWarn,
              badge.kind === "error" && styles.statusBadgeError,
            )}
            aria-label={badgeTooltip}
            title={badgeTooltip}
            onPointerDown={(e) => {
              // 阻止冒泡到宠物本体的拖拽处理器
              e.stopPropagation();
            }}
            onClick={(e) => {
              e.stopPropagation();
              setPanelOpen((v) => !v);
            }}
          >
            {badge.count}
          </button>
        )}
      </div>

      <ContextMenuHost />
    </div>
  );
}
