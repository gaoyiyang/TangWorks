/**
 * 1:1 移植自 Codeg `src/lib/pet/animation.ts`（兼容 Codex `/pet` 与 `~/.codeg/pets/` 精灵图规范）：
 *  - 8 列 × 9 行（每帧 192×208），同时自适应 v2 11 行精灵图
 *  - 9 种状态：idle / running_right / running_left / waving / jumping / failed / waiting / running / review
 *  - idle 状态下每 8~15 秒自动插入一次挥手或跳跃小动作，灵动不呆板
 */
import { useEffect, useRef, useState } from "react";

export const SPRITE_SHEET_WIDTH = 1536;
export const SPRITE_SHEET_HEIGHT = 1872;
export const SPRITE_GRID_COLS = 8;
export const SPRITE_GRID_ROWS = 9;
export const SPRITE_FRAME_WIDTH = SPRITE_SHEET_WIDTH / SPRITE_GRID_COLS; // 192
export const SPRITE_FRAME_HEIGHT = SPRITE_SHEET_HEIGHT / SPRITE_GRID_ROWS; // 208

export type PetState =
  | "idle"
  | "running_right"
  | "running_left"
  | "waving"
  | "jumping"
  | "failed"
  | "waiting"
  | "running"
  | "review";

export const PET_STATE_ROW: Record<PetState, number> = {
  idle: 0,
  running_right: 1,
  running_left: 2,
  waving: 3,
  jumping: 4,
  failed: 5,
  waiting: 6,
  running: 7,
  review: 8,
};

export const PET_FRAME_DURATIONS_MS: Record<PetState, number[]> = {
  idle: [1680, 660, 660, 840, 840, 1920],
  running_right: [120, 120, 120, 120, 120, 120, 120, 220],
  running_left: [120, 120, 120, 120, 120, 120, 120, 220],
  waving: [140, 140, 140, 280],
  jumping: [140, 140, 140, 140, 280],
  failed: [140, 140, 140, 140, 140, 140, 140, 240],
  waiting: [150, 150, 150, 150, 150, 260],
  running: [120, 120, 120, 120, 120, 220],
  review: [150, 150, 150, 150, 150, 280],
};

export const IDLE_FLOURISH_MIN_MS = 8_000;
export const IDLE_FLOURISH_MAX_MS = 15_000;
export const IDLE_FLOURISH_OPTIONS: readonly PetState[] = ["waving", "jumping"] as const;

export function sumStateDurations(state: PetState): number {
  return PET_FRAME_DURATIONS_MS[state].reduce((acc, d) => acc + d, 0);
}

export function spriteRowsFromHeight(naturalHeight: number | null | undefined): number {
  if (naturalHeight == null || !Number.isFinite(naturalHeight) || naturalHeight <= 0) {
    return SPRITE_GRID_ROWS;
  }
  return Math.max(SPRITE_GRID_ROWS, Math.round(naturalHeight / SPRITE_FRAME_HEIGHT));
}

export function spriteBackgroundSize(rows: number = SPRITE_GRID_ROWS): string {
  const safeRows = Math.max(1, Math.floor(rows));
  return `${SPRITE_GRID_COLS * 100}% ${safeRows * 100}%`;
}

export function backgroundPositionFor(row: number, col: number, rows: number = SPRITE_GRID_ROWS): string {
  const x = SPRITE_GRID_COLS > 1 ? (col / (SPRITE_GRID_COLS - 1)) * 100 : 0;
  const y = rows > 1 ? (row / (rows - 1)) * 100 : 0;
  return `${x}% ${y}%`;
}

export interface AnimatorTick {
  row: number;
  col: number;
  activeState: PetState;
}

/** 驱动当前状态的逐帧播放（复刻 Codeg `usePetAnimator`） */
export function usePetAnimator(state: PetState): AnimatorTick {
  const [tick, setTick] = useState<AnimatorTick>(() => ({
    row: PET_STATE_ROW[state],
    col: 0,
    activeState: state,
  }));
  const genRef = useRef(0);

  useEffect(() => {
    const gen = ++genRef.current;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let flourishTimer: ReturnType<typeof setTimeout> | null = null;

    const playFrame = (s: PetState, col: number, onFinish?: () => void) => {
      const durations = PET_FRAME_DURATIONS_MS[s];
      if (durations.length === 0) return;
      setTick({ row: PET_STATE_ROW[s], col, activeState: s });
      const dur = durations[col] ?? durations[durations.length - 1] ?? 160;
      timer = setTimeout(() => {
        if (gen !== genRef.current) return;
        const next = col + 1;
        if (next >= durations.length) {
          if (onFinish) onFinish();
          else playFrame(s, 0);
        } else {
          playFrame(s, next, onFinish);
        }
      }, dur);
    };

    const startFlourishLoop = () => {
      const delay = IDLE_FLOURISH_MIN_MS + Math.floor(Math.random() * (IDLE_FLOURISH_MAX_MS - IDLE_FLOURISH_MIN_MS));
      flourishTimer = setTimeout(() => {
        if (gen !== genRef.current || state !== "idle") return;
        const pick = IDLE_FLOURISH_OPTIONS[Math.floor(Math.random() * IDLE_FLOURISH_OPTIONS.length)] ?? "waving";
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        playFrame(pick, 0, () => {
          if (gen !== genRef.current || state !== "idle") return;
          playFrame("idle", 0);
          startFlourishLoop();
        });
      }, delay);
    };

    // 使用微任务启动首帧以兼容 React Compiler 的 set-state-in-effect 检查
    queueMicrotask(() => {
      if (gen !== genRef.current) return;
      playFrame(state, 0);
      if (state === "idle") startFlourishLoop();
    });

    return () => {
      if (timer) clearTimeout(timer);
      if (flourishTimer) clearTimeout(flourishTimer);
    };
  }, [state]);

  return tick;
}
