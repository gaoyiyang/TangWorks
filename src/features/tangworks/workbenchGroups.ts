/**
 * 锐唐阁 (TangWorks) 工作台左侧状态持久化：
 *  - 自定义文件夹分组（创建 / 重命名 / 删除 / 拖拽排序 / 拖拽项目归组）
 *  - Codeg 风格按需引入的工作树（默认只展示主工作树；切换分支或新建工作树时引入左侧，支持随时移除）
 *  - 项目移除列表（立即生效，重新添加文件夹时自动恢复）
 *  - 最近会话显示条数配置（默认 10 条，支持自定义 N 或 0=全部）与按时间段分组偏好
 *  - 外部 CLI 会话归档列表（与实时任务后端归档状态统一呈现于「已归档」分区）
 */
import { create } from "zustand";

export interface WorkbenchCustomGroup {
  id: string;
  name: string;
}

/** 左侧项目与分组可选颜色标记（在浅色/深色主题下均有高对比度语义色） */
export type WorkbenchColorTag = "blue" | "green" | "amber" | "purple" | "rose" | "cyan";

export const WORKBENCH_COLOR_TAGS: readonly WorkbenchColorTag[] = ["blue", "green", "amber", "purple", "rose", "cyan"];

function isValidColorTag(v: unknown): v is WorkbenchColorTag {
  return typeof v === "string" && (WORKBENCH_COLOR_TAGS as readonly string[]).includes(v);
}

function sanitizeColorMap(raw: unknown): Record<string, WorkbenchColorTag> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, WorkbenchColorTag> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k && isValidColorTag(v)) out[k] = v;
  }
  return out;
}

interface StoredWorkbenchState {
  groups: WorkbenchCustomGroup[];
  /** key: 规范化项目路径 -> value: custom group id */
  assignments: Record<string, string>;
  /** key: 规范化项目路径 -> value: 已在左侧引入显示的 worktree 规范化路径集合 */
  pinnedWorktrees: Record<string, string[]>;
  /** 用户从左侧显式移除的工作树规范化路径（不再自动重新弹出，直到手动切换引入） */
  dismissedWorktrees: string[];
  /** 用户从左侧显式移除的项目规范化路径 */
  hiddenProjects: string[];
  /** 每个工作树及「最近」分区默认显示的最近 N 条会话（0 表示显示全部） */
  recentSessionLimit: number;
  /** 「最近」分区是否参考 Codeg 按时间段分组（进行中 / 今天 / 昨天 / 最近 7 天 / 最近 30 天 / 更早） */
  recentGroupedByTime: boolean;
  /** 已归档的外部磁盘会话键（`${provider}:${sessionId}`） */
  archivedExternalIds: string[];
  /** key: 规范化项目路径 -> value: 颜色标记 */
  projectColors: Record<string, WorkbenchColorTag>;
  /** key: 自定义分组 ID -> value: 颜色标记 */
  groupColors: Record<string, WorkbenchColorTag>;
}

const STORAGE_KEY = "tangworks.workbench.groups.v2";
const LEGACY_KEY = "tangworks.workbench.groups.v1";

export const DEFAULT_RECENT_SESSION_LIMIT = 10;

export function normWorkbenchPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function defaultState(): StoredWorkbenchState {
  return {
    groups: [],
    assignments: {},
    pinnedWorktrees: {},
    dismissedWorktrees: [],
    hiddenProjects: [],
    recentSessionLimit: DEFAULT_RECENT_SESSION_LIMIT,
    recentGroupedByTime: true,
    archivedExternalIds: [],
    projectColors: {},
    groupColors: {},
  };
}

function loadStored(): StoredWorkbenchState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY) ?? window.localStorage.getItem(LEGACY_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw) as Partial<StoredWorkbenchState>;
    const rawLimit =
      typeof parsed.recentSessionLimit === "number" && Number.isFinite(parsed.recentSessionLimit)
        ? Math.max(0, Math.min(500, Math.floor(parsed.recentSessionLimit)))
        : DEFAULT_RECENT_SESSION_LIMIT;
    return {
      groups: Array.isArray(parsed.groups) ? parsed.groups.filter((g) => g && g.id && g.name) : [],
      assignments: parsed.assignments && typeof parsed.assignments === "object" ? parsed.assignments : {},
      pinnedWorktrees:
        parsed.pinnedWorktrees && typeof parsed.pinnedWorktrees === "object" ? parsed.pinnedWorktrees : {},
      dismissedWorktrees: Array.isArray(parsed.dismissedWorktrees) ? parsed.dismissedWorktrees : [],
      hiddenProjects: Array.isArray(parsed.hiddenProjects) ? parsed.hiddenProjects : [],
      recentSessionLimit: rawLimit,
      recentGroupedByTime: typeof parsed.recentGroupedByTime === "boolean" ? parsed.recentGroupedByTime : true,
      archivedExternalIds: Array.isArray(parsed.archivedExternalIds)
        ? parsed.archivedExternalIds.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [],
      projectColors: sanitizeColorMap(parsed.projectColors),
      groupColors: sanitizeColorMap(parsed.groupColors),
    };
  } catch {
    return defaultState();
  }
}

function saveStored(state: StoredWorkbenchState) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // 忽略受限存储异常
  }
}

interface WorkbenchGroupsStore extends StoredWorkbenchState {
  createGroup: (name: string) => WorkbenchCustomGroup | null;
  renameGroup: (id: string, name: string) => void;
  deleteGroup: (id: string) => void;
  reorderGroups: (fromId: string, toId: string) => void;
  assignProject: (projectPath: string, groupId: string | null) => void;
  /** 引入/固定指定工作树到左侧项目树下（切换分支或新建工作树时调用） */
  pinWorktree: (projectPath: string, worktreePath: string) => void;
  /** 从左侧移除某个工作树（不删除磁盘文件） */
  removeWorktree: (projectPath: string, worktreePath: string) => void;
  /** 从左侧隐藏某个项目（配合后端 remove 立即生效） */
  hideProject: (projectPath: string) => void;
  /** 重新添加项目时解除隐藏 */
  unhideProject: (projectPath: string) => void;
  /** 设置默认显示的最近会话条数 N（0 表示全部） */
  setRecentSessionLimit: (limit: number) => void;
  /** 切换「最近」分区是否按时间段分组 */
  setRecentGroupedByTime: (grouped: boolean) => void;
  /** 归档外部 CLI 会话 */
  archiveExternal: (extKey: string) => void;
  /** 取消归档外部 CLI 会话 */
  unarchiveExternal: (extKey: string) => void;
  /** 为项目设置或清除颜色标记 */
  setProjectColor: (projectPath: string, color: WorkbenchColorTag | null) => void;
  /** 为自定义分组设置或清除颜色标记 */
  setGroupColor: (groupId: string, color: WorkbenchColorTag | null) => void;
}

const initial = loadStored();

function extractStored(s: WorkbenchGroupsStore): StoredWorkbenchState {
  return {
    groups: s.groups,
    assignments: s.assignments,
    pinnedWorktrees: s.pinnedWorktrees,
    dismissedWorktrees: s.dismissedWorktrees,
    hiddenProjects: s.hiddenProjects,
    recentSessionLimit: s.recentSessionLimit,
    recentGroupedByTime: s.recentGroupedByTime,
    archivedExternalIds: s.archivedExternalIds,
    projectColors: s.projectColors,
    groupColors: s.groupColors,
  };
}

function persist(s: StoredWorkbenchState): StoredWorkbenchState {
  saveStored(s);
  return s;
}

export const useWorkbenchGroups = create<WorkbenchGroupsStore>((set) => ({
  ...initial,

  createGroup: (rawName) => {
    const name = rawName.trim();
    if (!name) return null;
    const created: WorkbenchCustomGroup = {
      id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name,
    };
    set((s) => persist({ ...extractStored(s), groups: [...s.groups, created] }));
    return created;
  },

  renameGroup: (id, rawName) => {
    const name = rawName.trim();
    if (!name) return;
    set((s) =>
      persist({
        ...extractStored(s),
        groups: s.groups.map((g) => (g.id === id ? { ...g, name } : g)),
      }),
    );
  },

  deleteGroup: (id) => {
    set((s) => {
      const assignments: Record<string, string> = {};
      for (const [k, v] of Object.entries(s.assignments)) {
        if (v !== id) assignments[k] = v;
      }
      const groupColors = { ...s.groupColors };
      delete groupColors[id];
      return persist({
        ...extractStored(s),
        groups: s.groups.filter((g) => g.id !== id),
        assignments,
        groupColors,
      });
    });
  },

  reorderGroups: (fromId, toId) => {
    if (fromId === toId) return;
    set((s) => {
      const fromIdx = s.groups.findIndex((g) => g.id === fromId);
      const toIdx = s.groups.findIndex((g) => g.id === toId);
      if (fromIdx < 0 || toIdx < 0) return s;
      const next = [...s.groups];
      const [moved] = next.splice(fromIdx, 1);
      if (moved) next.splice(toIdx, 0, moved);
      return persist({ ...extractStored(s), groups: next });
    });
  },

  assignProject: (projectPath, groupId) => {
    const key = normWorkbenchPath(projectPath);
    set((s) => {
      const assignments = { ...s.assignments };
      if (groupId) assignments[key] = groupId;
      else delete assignments[key];
      return persist({ ...extractStored(s), assignments });
    });
  },

  pinWorktree: (projectPath, worktreePath) => {
    const pKey = normWorkbenchPath(projectPath);
    const wKey = normWorkbenchPath(worktreePath);
    set((s) => {
      const existing = s.pinnedWorktrees[pKey] ?? [];
      const nextList = existing.includes(wKey) ? existing : [...existing, wKey];
      return persist({
        ...extractStored(s),
        pinnedWorktrees: { ...s.pinnedWorktrees, [pKey]: nextList },
        dismissedWorktrees: s.dismissedWorktrees.filter((d) => d !== wKey),
      });
    });
  },

  removeWorktree: (projectPath, worktreePath) => {
    const pKey = normWorkbenchPath(projectPath);
    const wKey = normWorkbenchPath(worktreePath);
    set((s) => {
      const existing = s.pinnedWorktrees[pKey] ?? [];
      const nextList = existing.filter((x) => x !== wKey);
      const dismissed = s.dismissedWorktrees.includes(wKey) ? s.dismissedWorktrees : [...s.dismissedWorktrees, wKey];
      return persist({
        ...extractStored(s),
        pinnedWorktrees: { ...s.pinnedWorktrees, [pKey]: nextList },
        dismissedWorktrees: dismissed,
      });
    });
  },

  hideProject: (projectPath) => {
    const pKey = normWorkbenchPath(projectPath);
    set((s) =>
      persist({
        ...extractStored(s),
        hiddenProjects: s.hiddenProjects.includes(pKey) ? s.hiddenProjects : [...s.hiddenProjects, pKey],
      }),
    );
  },

  unhideProject: (projectPath) => {
    const pKey = normWorkbenchPath(projectPath);
    set((s) =>
      persist({
        ...extractStored(s),
        hiddenProjects: s.hiddenProjects.filter((p) => p !== pKey),
      }),
    );
  },

  setRecentSessionLimit: (limit) => {
    const clean = Number.isFinite(limit) ? Math.max(0, Math.min(500, Math.floor(limit))) : DEFAULT_RECENT_SESSION_LIMIT;
    set((s) => persist({ ...extractStored(s), recentSessionLimit: clean }));
  },

  setRecentGroupedByTime: (grouped) => {
    set((s) => persist({ ...extractStored(s), recentGroupedByTime: grouped }));
  },

  archiveExternal: (extKey) => {
    set((s) =>
      persist({
        ...extractStored(s),
        archivedExternalIds: s.archivedExternalIds.includes(extKey)
          ? s.archivedExternalIds
          : [...s.archivedExternalIds, extKey],
      }),
    );
  },

  unarchiveExternal: (extKey) => {
    set((s) =>
      persist({
        ...extractStored(s),
        archivedExternalIds: s.archivedExternalIds.filter((k) => k !== extKey),
      }),
    );
  },

  setProjectColor: (projectPath, color) => {
    const key = normWorkbenchPath(projectPath);
    set((s) => {
      const projectColors = { ...s.projectColors };
      if (color) projectColors[key] = color;
      else delete projectColors[key];
      return persist({ ...extractStored(s), projectColors });
    });
  },

  setGroupColor: (groupId, color) => {
    set((s) => {
      const groupColors = { ...s.groupColors };
      if (color) groupColors[groupId] = color;
      else delete groupColors[groupId];
      return persist({ ...extractStored(s), groupColors });
    });
  },
}));
