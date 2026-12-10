/**
 * 锐唐阁 (TangWorks) 桌面宠物跨窗口会话状态同步协议：
 *  - 主工作台窗口 / 独立编辑器窗口各自按 `windowLabel` 上报自己的活跃 Agent 会话列表，
 *    通过 `localStorage` 持久化 + Tauri `emit` 事件实时推送到全局唯一独立桌宠窗口 (`tangworks-pet`)
 *  - 多个窗口并发存在时按任务 ID 合并去重（活跃状态优先于空闲态），避免空编辑器窗口覆盖工作台的运行中任务
 *  - 支持桌宠点击具体会话后通过 `tangworks://pet-focus-task` 反向通知主工作台聚焦并切换到对应会话
 */
import type { AgentStatus, AgentTask } from "@/bindings";

export const PET_SESSIONS_STORAGE_KEY = "tangworks.plugin.desktopPet.sessions.v1";
export const PET_SESSIONS_EVENT = "tangworks://pet-sessions";
export const PET_ONESHOT_EVENT = "tangworks://pet-oneshot";
export const PET_FOCUS_TASK_EVENT = "tangworks://pet-focus-task";

export type PetOneShotKind = "jumping" | "failed";

export interface PetSessionItem {
  id: string;
  title: string;
  status: AgentStatus;
  provider: string;
  cwd: string | null;
  projectRoot: string | null;
  updatedMs: number;
  /** 是否尚未被用户审查/已读（完成或有新回复但未打开查看） */
  unread?: boolean;
}

export interface PetSessionsSnapshot {
  runningCount: number;
  waitingCount: number;
  errorCount: number;
  unreviewedCount: number;
  sessions: PetSessionItem[];
  updatedAt: number;
}

export interface PetOneShotPayload {
  kind: PetOneShotKind;
  ts: number;
}

export interface PetFocusTaskPayload {
  taskId: string;
  ts: number;
  /**
   * Identifies one focus request. The sender retries the same request after the workbench
   * window wakes up; listeners handle it once.
   */
  eventId?: string;
}

interface StoredWindowBuckets {
  buckets: Record<string, { updatedAt: number; sessions: PetSessionItem[] }>;
}

const BUCKET_TTL_MS = 1000 * 60 * 30;

function statusPriority(status: AgentStatus): number {
  switch (status) {
    case "needsInput":
      return 4;
    case "running":
    case "starting":
      return 3;
    case "failed":
      return 2;
    case "ready":
      return 1;
    default:
      return 0;
  }
}

/** 仅展示「进行中」或「未审查/失败」会话，已读空闲的普通历史会话不再塞满桌宠列表 */
export function isPetRelevantSession(status: AgentStatus, unread?: boolean): boolean {
  if (status === "archived") return false;
  if (status === "running" || status === "starting" || status === "needsInput" || status === "failed") {
    return true;
  }
  return Boolean(unread);
}

export function toPetSessionItem(task: AgentTask, unread?: boolean): PetSessionItem {
  return {
    id: task.id,
    title: task.title || task.id.slice(0, 8),
    status: task.status,
    provider: task.provider,
    cwd: task.cwd ?? null,
    projectRoot: task.projectRoot ?? null,
    updatedMs: task.updatedMs ?? task.createdMs ?? Date.now(),
    unread: Boolean(unread || task.unread),
  };
}

function readBuckets(): StoredWindowBuckets {
  try {
    const raw = window.localStorage.getItem(PET_SESSIONS_STORAGE_KEY);
    if (!raw) return { buckets: {} };
    const parsed = JSON.parse(raw) as Partial<StoredWindowBuckets>;
    if (!parsed || typeof parsed !== "object" || !parsed.buckets || typeof parsed.buckets !== "object") {
      return { buckets: {} };
    }
    return { buckets: parsed.buckets };
  } catch {
    return { buckets: {} };
  }
}

function writeBuckets(store: StoredWindowBuckets): void {
  try {
    window.localStorage.setItem(PET_SESSIONS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // 忽略存储受限异常
  }
}

/** 聚合所有存活窗口上报的会话快照，按任务 ID 去重并按紧急程度排序（等待输入 > 运行中 > 失败 > 最近就绪） */
export function buildMergedPetSessionsSnapshot(now = Date.now()): PetSessionsSnapshot {
  const store = readBuckets();
  const byId = new Map<string, PetSessionItem>();

  for (const bucket of Object.values(store.buckets)) {
    if (!bucket || typeof bucket.updatedAt !== "number" || now - bucket.updatedAt > BUCKET_TTL_MS) {
      continue;
    }
    if (!Array.isArray(bucket.sessions)) continue;
    for (const item of bucket.sessions) {
      if (!item || typeof item.id !== "string" || !isPetRelevantSession(item.status, item.unread)) continue;
      const prev = byId.get(item.id);
      if (!prev) {
        byId.set(item.id, item);
      } else {
        // 状态更活跃或更新时间更新的一侧胜出
        const pCur = statusPriority(item.status);
        const pPrev = statusPriority(prev.status);
        if (pCur > pPrev || (pCur === pPrev && item.updatedMs >= prev.updatedMs)) {
          byId.set(item.id, item);
        }
      }
    }
  }

  const sessions = Array.from(byId.values()).sort((a, b) => {
    const rankDiff = statusPriority(b.status) - statusPriority(a.status);
    if (rankDiff !== 0) return rankDiff;
    return b.updatedMs - a.updatedMs;
  });

  let runningCount = 0;
  let waitingCount = 0;
  let errorCount = 0;
  let unreviewedCount = 0;
  for (const s of sessions) {
    if (s.status === "running" || s.status === "starting") runningCount += 1;
    else if (s.status === "needsInput") waitingCount += 1;
    else if (s.status === "failed") errorCount += 1;
    else if (s.unread) unreviewedCount += 1;
  }

  return {
    runningCount,
    waitingCount,
    errorCount,
    unreviewedCount,
    sessions,
    updatedAt: now,
  };
}

/** 更新当前窗口的活跃/未审查会话桶并返回合并后的全局快照 */
export function publishWindowPetSessions(
  windowLabel: string,
  tasks: readonly AgentTask[],
  unreadIds?: ReadonlySet<string>,
): PetSessionsSnapshot {
  const now = Date.now();
  const store = readBuckets();
  // 清理过期窗口残留
  for (const [label, bucket] of Object.entries(store.buckets)) {
    if (!bucket || now - bucket.updatedAt > BUCKET_TTL_MS) {
      delete store.buckets[label];
    }
  }
  store.buckets[windowLabel] = {
    updatedAt: now,
    sessions: tasks
      .filter((t) => {
        const isUnread = unreadIds ? unreadIds.has(t.id) : Boolean(t.unread);
        return t.deletedMs == null && isPetRelevantSession(t.status, isUnread);
      })
      .map((t) => toPetSessionItem(t, unreadIds ? unreadIds.has(t.id) : Boolean(t.unread))),
  };
  writeBuckets(store);
  return buildMergedPetSessionsSnapshot(now);
}

/** 窗口卸载时清理该窗口对应的会话桶并返回最新合并快照 */
export function removeWindowPetSessions(windowLabel: string): PetSessionsSnapshot {
  const store = readBuckets();
  if (windowLabel in store.buckets) {
    delete store.buckets[windowLabel];
    writeBuckets(store);
  }
  return buildMergedPetSessionsSnapshot();
}

/** 更新当前窗口的活跃会话桶并返回合并后的全局快照 */
