/**
 * 锐唐阁 (TangWorks) 全局唯一独立桌面宠物悬浮窗（对齐 Codeg `PetWindow` + `usePetDrag`）：
 *  - 运行在独立透明、无边框、置顶、不占任务栏的 Tauri 窗口 (`tangworks-pet`) 中
 *  - 通过 Pointer Events + `getCurrentWindow().setPosition(PhysicalPosition)` 实现跨全屏/多显示器自由拖拽，
 *    拖动过程中不阻塞 JS 定时器，能够丝滑切换 `running_left` / `running_right` 奔跑动画
 *  - 短按触发开心跳跃、悬停触发挥手打招呼，右键菜单支持快速切换动作/缩放/隐藏
 *  - 与所有 IDE 窗口通过 `localStorage` `storage` 事件实时同步开关、皮肤与缩放
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { LogicalSize, PhysicalPosition } from "@tauri-apps/api/dpi";
import { Menu } from "@tauri-apps/api/menu";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { ContextMenuHost, showContextMenu } from "@/ui";
import { SPRITE_FRAME_HEIGHT, SPRITE_FRAME_WIDTH, sumStateDurations, type PetState } from "./animation";
import { PetSprite } from "./PetSprite";
import { useDesktopPet } from "./store";

const CLICK_THRESHOLD_PX = 5;
const DIRECTION_IDLE_MS = 160;
const INTERACTION_LOOPS = 3;
const JUMP_MS = sumStateDurations("jumping") * INTERACTION_LOOPS + 80;
const WAVE_MS = sumStateDurations("waving") * INTERACTION_LOOPS + 80;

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

  const interactionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draggingRef = useRef(false);
  const dirIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 若用户在任意主窗口或设置窗口关闭了桌宠，则隐藏（而非销毁）窗口，保留已解码精灵图以便下次 0ms 秒出
  useEffect(() => {
    if (!enabled) {
      void invoke("window_close_tangworks_pet").catch(() => void getCurrentWindow().hide());
    }
  }, [enabled]);

  // 缩放比例变化时自动调整透明悬浮窗尺寸
  useEffect(() => {
    const { width, height } = petWindowDimensions(scale);
    void getCurrentWindow()
      .setSize(new LogicalSize(width, height))
      .catch(() => {});
  }, [scale]);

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
      if (dirIdleTimerRef.current) clearTimeout(dirIdleTimerRef.current);
    },
    [],
  );

  /**
   * 复刻 Codeg `usePetDrag`：使用物理像素 `setPosition` 驱动无边框窗口在全桌面自由移动，
   * 拖动时实时判定水平方向并切换 `running_left` / `running_right`，短按 (< 5px) 触发跳跃动画。
   */
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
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
      draggingRef.current = false;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (dirIdleTimerRef.current) {
        clearTimeout(dirIdleTimerRef.current);
        dirIdleTimerRef.current = null;
      }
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

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const onContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const hidePet = () => {
      setEnabled(false);
      void invoke("window_close_tangworks_pet").catch(() => void getCurrentWindow().hide());
    };
    // 优先弹出系统原生右键菜单：可突破桌宠小窗边界，不会被裁剪也不会遮挡桌宠本体
    void Menu.new({
      items: [
        { id: "pet.wave", text: tx("Wave Hello"), action: () => triggerInteraction("waving", WAVE_MS) },
        { id: "pet.jump", text: tx("Jump & Celebrate"), action: () => triggerInteraction("jumping", JUMP_MS) },
        { item: "Separator" },
        { id: "pet.smaller", text: tx("Smaller"), action: () => setScale(scale - 0.1) },
        { id: "pet.larger", text: tx("Larger"), action: () => setScale(scale + 0.1) },
        { item: "Separator" },
        { id: "pet.hide", text: tx("Hide Desktop Pet"), action: hidePet },
      ],
    })
      .then((menu) => menu.popup())
      .catch(() => {
        showContextMenu({ x: e.clientX, y: e.clientY }, [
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

  const visualState: PetState = dragState ?? interactionState ?? "idle";

  return (
    <div
      style={{
        width: "100vw",
        height: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "transparent",
        userSelect: "none",
        cursor: dragState ? "grabbing" : "grab",
        overflow: "hidden",
      }}
      onPointerDown={onPointerDown}
      onMouseEnter={() => {
        if (!draggingRef.current) triggerInteraction("waving", WAVE_MS);
      }}
      onContextMenu={onContextMenu}
    >
      <PetSprite spritesheetUrl={spriteUrl} state={visualState} scale={scale} label={tx("Desktop Pet")} />
      <ContextMenuHost />
    </div>
  );
}
