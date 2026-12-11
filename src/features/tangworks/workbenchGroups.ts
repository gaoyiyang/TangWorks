/**
 * 锐唐阁 (TangWorks) 工作台左侧状态持久化：
 *  - 自定义文件夹分组（创建 / 重命名 / 删除 / 拖拽排序 / 拖拽项目归组）
 *  - Codeg 风格按需引入的工作树（默认只展示主工作树；切换分支或新建工作树时引入左侧，支持随时移除）
 *  - 项目移除列表（立即生效，重新添加文件夹时自动恢复）
 *  - 最近会话显示条数配置（默认 10 条，支持自定义 N 或 0=全部）与按时间段分组偏好
 *  - 外部 CLI 会话归档列表（与实时任务后端归档状态统一呈现于「已归档」分区）
 */
import { create } from "zustand";
import { call, commands } from "@/platform/ipc";

export interface WorkbenchCustomGroup {
  id: string;
  name: string;
}

/** 左侧项目与分组可选颜色标记（在浅色/深色主题下均有高对比度语义色） */
export type WorkbenchColorTag = "blue" | "green" | "amber" | "purple" | "rose" | "cyan";

export const WORKBENCH_COLOR_TAGS: readonly WorkbenchColorTag[] = ["blue", "green", "amber", "purple", "rose", "cyan"];

/** 左侧四大折叠分区标识（置顶 / 文件夹 / 聊天 / 最近，支持拖拽排序与显示/隐藏） */
export type WorkbenchSectionId = "pinned" | "folders" | "chats" | "recent";

/** 工作台顶部标签栏宽度模式：maxWidth = 自适应并限制最大宽（默认）、fixed = 统一定宽、full = 展示完整名称 */
export type WorkbenchTabWidthMode = "maxWidth" | "fixed" | "full";

function isValidTabWidthMode(v: unknown): v is WorkbenchTabWidthMode {
  return v === "maxWidth" || v === "fixed" || v === "full";
}

export const DEFAULT_SECTION_ORDER: readonly WorkbenchSectionId[] = ["pinned", "folders", "chats", "recent"];

/** 左侧顶部快捷操作按钮标识（支持配置显示/隐藏，隐藏项自动收纳到「更多」抽屉） */
export type WorkbenchNavActionId =
  | "newChat"
  | "automations"
  | "agents"
  | "addFolder"
  | "newLinkedWorkspace"
  | "importSessions";

export const ALL_NAV_ACTION_IDS: readonly WorkbenchNavActionId[] = [
  "newChat",
  "automations",
  "agents",
  "addFolder",
  "newLinkedWorkspace",
  "importSessions",
];

function isValidNavActionId(v: unknown): v is WorkbenchNavActionId {
  return typeof v === "string" && (ALL_NAV_ACTION_IDS as readonly string[]).includes(v);
}

function isValidSectionId(v: unknown): v is WorkbenchSectionId {
  return v === "pinned" || v === "folders" || v === "chats" || v === "recent";
}

function sanitizeSectionOrder(raw: unknown): WorkbenchSectionId[] {
  const seen = new Set<WorkbenchSectionId>();
  const out: WorkbenchSectionId[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isValidSectionId(item) && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  // 升级兼容：老配置里还没有 "pinned" 时，默认插入到最顶部（与文件夹/聊天/最近同级）
  if (!seen.has("pinned")) {
    seen.add("pinned");
    out.unshift("pinned");
  }
  for (const id of DEFAULT_SECTION_ORDER) {
    if (!seen.has(id)) out.push(id);
  }
  return out;
}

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

/** 把外部会话的软删除状态同步写回 SQLite，让 FTS 检索与侧栏过滤保持一致。 */
function syncExternalSessionDeleted(extKey: string, deleted: boolean) {
  const sep = extKey.indexOf(":");
  if (sep <= 0) return;
  const provider = extKey.slice(0, sep);
  const sessionId = extKey.slice(sep + 1);
  if (typeof (commands as Partial<typeof commands>).workbenchSetSessionDeleted !== "function") return;
  void call(commands.workbenchSetSessionDeleted(provider, sessionId, deleted)).catch(() => {
    // 本地索引写回失败不影响侧栏的即时软删除；下次扫描/导入会重新同步。
  });
}

interface StoredWorkbenchState {
  groups: WorkbenchCustomGroup[];
  /** key: 规范化项目路径 -> value: custom group id */
  assignments: Record<string, string>;
  /** 左侧文件夹/项目的自定义拖拽顺序（规范化项目路径列表） */
  projectOrder: string[];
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
  /** 已删除的外部磁盘会话键（必须先归档再删除，删除后不再展示） */
  deletedExternalIds: string[];
  /** 归档时间戳记录（key: `live:<taskId>` 或 `ext:<provider>:<sessionId>` -> ms），供自动删除已归档 N 天会话使用 */
  archivedAt: Record<string, number>;
  /** 是否在左侧项目树/聊天/最近列表中展示已归档会话（默认关闭，不单独分区） */
  showArchivedSessions: boolean;
  /** 是否展示软删除（deleted_at）会话，便于无损打捞恢复（默认关闭） */
  showDeletedSessions: boolean;
  /** 自动归档 N 天未活跃会话（0 表示关闭） */
  autoArchiveDays: number;
  /** 自动删除已归档 N 天会话（0 表示关闭） */
  autoDeleteArchivedDays: number;
  /** key: 规范化项目路径 -> value: 颜色标记 */
  projectColors: Record<string, WorkbenchColorTag>;
  /** key: 自定义分组 ID -> value: 颜色标记 */
  groupColors: Record<string, WorkbenchColorTag>;
  /** 左侧工作区边栏是否展开 */
  leftSidebarOpen: boolean;
  /** 左侧工作区边栏宽度（px） */
  leftSidebarWidth: number;
  /** 右侧检查器边栏是否展开 */
  rightInspectorOpen: boolean;
  /** 右侧检查器边栏宽度（px） */
  rightInspectorWidth: number;
  /** 工作台顶部标签栏是否启用多行显示（null 表示跟随编辑器设置） */
  tabMultipleRows: boolean | null;
  /** 工作台顶部标签栏宽度模式：maxWidth（限制最大宽）/ fixed（定宽）/ full（完整名称） */
  tabWidthMode: WorkbenchTabWidthMode;
  /** 左侧三大分区（文件夹 / 聊天 / 最近）的自定义拖拽顺序 */
  sectionOrder: WorkbenchSectionId[];
  /** 被用户隐藏的左侧大类分区 */
  hiddenSections: WorkbenchSectionId[];
  /** 被用户收纳进「更多」抽屉的左侧顶部快捷入口 */
  hiddenNavActions: WorkbenchNavActionId[];
  /** 已置顶的会话键（`live:<taskId>` 或 `ext:<provider>:<sessionId>`），按置顶先后倒序或排在列表顶部 */
  pinnedSessionKeys: string[];
}

const STORAGE_KEY = "tangworks.workbench.groups.v2";
const LEGACY_KEY = "tangworks.workbench.groups.v1";

export const DEFAULT_RECENT_SESSION_LIMIT = 10;
export const DEFAULT_LEFT_SIDEBAR_WIDTH = 300;
export const MIN_LEFT_SIDEBAR_WIDTH = 220;
export const MAX_LEFT_SIDEBAR_WIDTH = 560;
export const DEFAULT_RIGHT_INSPECTOR_WIDTH = 316;
export const MIN_RIGHT_INSPECTOR_WIDTH = 240;
export const MAX_RIGHT_INSPECTOR_WIDTH = 640;

function clampSidebarWidth(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(max, Math.max(min, value)));
}

export function normWorkbenchPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function defaultState(): StoredWorkbenchState {
  return {
    groups: [],
    assignments: {},
    projectOrder: [],
    pinnedWorktrees: {},
    dismissedWorktrees: [],
    hiddenProjects: [],
    recentSessionLimit: DEFAULT_RECENT_SESSION_LIMIT,
    recentGroupedByTime: true,
    archivedExternalIds: [],
    deletedExternalIds: [],
    archivedAt: {},
    showArchivedSessions: false,
    showDeletedSessions: false,
    autoArchiveDays: 0,
    autoDeleteArchivedDays: 0,
    projectColors: {},
    groupColors: {},
    leftSidebarOpen: true,
    leftSidebarWidth: DEFAULT_LEFT_SIDEBAR_WIDTH,
    rightInspectorOpen: true,
    rightInspectorWidth: DEFAULT_RIGHT_INSPECTOR_WIDTH,
    tabMultipleRows: null,
    tabWidthMode: "maxWidth",
    sectionOrder: [...DEFAULT_SECTION_ORDER],
    hiddenSections: [],
    hiddenNavActions: [],
    pinnedSessionKeys: [],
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
      projectOrder: Array.isArray(parsed.projectOrder)
        ? parsed.projectOrder.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [],
      pinnedWorktrees:
        parsed.pinnedWorktrees && typeof parsed.pinnedWorktrees === "object" ? parsed.pinnedWorktrees : {},
      dismissedWorktrees: Array.isArray(parsed.dismissedWorktrees) ? parsed.dismissedWorktrees : [],
      hiddenProjects: Array.isArray(parsed.hiddenProjects) ? parsed.hiddenProjects : [],
      recentSessionLimit: rawLimit,
      recentGroupedByTime: typeof parsed.recentGroupedByTime === "boolean" ? parsed.recentGroupedByTime : true,
      archivedExternalIds: Array.isArray(parsed.archivedExternalIds)
        ? parsed.archivedExternalIds.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [],
      deletedExternalIds: Array.isArray(parsed.deletedExternalIds)
        ? parsed.deletedExternalIds.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [],
      archivedAt:
        parsed.archivedAt && typeof parsed.archivedAt === "object"
          ? Object.fromEntries(
              Object.entries(parsed.archivedAt).filter(
                ([k, v]) => typeof k === "string" && typeof v === "number" && Number.isFinite(v),
              ),
            )
          : {},
      showArchivedSessions: typeof parsed.showArchivedSessions === "boolean" ? parsed.showArchivedSessions : false,
      showDeletedSessions: typeof parsed.showDeletedSessions === "boolean" ? parsed.showDeletedSessions : false,
      autoArchiveDays:
        typeof parsed.autoArchiveDays === "number" && Number.isFinite(parsed.autoArchiveDays)
          ? Math.max(0, Math.min(3650, Math.floor(parsed.autoArchiveDays)))
          : 0,
      autoDeleteArchivedDays:
        typeof parsed.autoDeleteArchivedDays === "number" && Number.isFinite(parsed.autoDeleteArchivedDays)
          ? Math.max(0, Math.min(3650, Math.floor(parsed.autoDeleteArchivedDays)))
          : 0,
      projectColors: sanitizeColorMap(parsed.projectColors),
      groupColors: sanitizeColorMap(parsed.groupColors),
      leftSidebarOpen: typeof parsed.leftSidebarOpen === "boolean" ? parsed.leftSidebarOpen : true,
      leftSidebarWidth: clampSidebarWidth(
        parsed.leftSidebarWidth,
        DEFAULT_LEFT_SIDEBAR_WIDTH,
        MIN_LEFT_SIDEBAR_WIDTH,
        MAX_LEFT_SIDEBAR_WIDTH,
      ),
      rightInspectorOpen: typeof parsed.rightInspectorOpen === "boolean" ? parsed.rightInspectorOpen : true,
      rightInspectorWidth: clampSidebarWidth(
        parsed.rightInspectorWidth,
        DEFAULT_RIGHT_INSPECTOR_WIDTH,
        MIN_RIGHT_INSPECTOR_WIDTH,
        MAX_RIGHT_INSPECTOR_WIDTH,
      ),
      tabMultipleRows: typeof parsed.tabMultipleRows === "boolean" ? parsed.tabMultipleRows : null,
      tabWidthMode: isValidTabWidthMode(parsed.tabWidthMode)
        ? parsed.tabWidthMode
        : (parsed as { tabFixedWidth?: unknown }).tabFixedWidth === true
          ? "fixed"
          : "maxWidth",
      sectionOrder: sanitizeSectionOrder(parsed.sectionOrder),
      hiddenSections: Array.isArray(parsed.hiddenSections)
        ? Array.from(new Set(parsed.hiddenSections.filter(isValidSectionId)))
        : [],
      hiddenNavActions: Array.isArray(parsed.hiddenNavActions)
        ? Array.from(new Set(parsed.hiddenNavActions.filter(isValidNavActionId)))
        : [],
      pinnedSessionKeys: Array.isArray(parsed.pinnedSessionKeys)
        ? Array.from(
            new Set(parsed.pinnedSessionKeys.filter((x): x is string => typeof x === "string" && x.length > 0)),
          )
        : [],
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
  /** 拖拽排序左侧项目文件夹（支持插入到目标项目之前或之后，并持久化顺序） */
  reorderProjects: (
    fromPath: string,
    toPath: string,
    place: "before" | "after",
    visiblePaths: readonly string[],
  ) => void;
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
  /** 归档外部 CLI 会话（同时记录归档时间戳） */
  archiveExternal: (extKey: string) => void;
  /** 取消归档外部 CLI 会话 */
  unarchiveExternal: (extKey: string) => void;
  /** 删除已归档的外部 CLI 会话（强制要求先归档才能删除） */
  deleteArchivedExternal: (extKey: string) => void;
  /** 从「已删除」中恢复外部 CLI 会话（无损打捞） */
  restoreDeletedExternal: (extKey: string) => void;
  /** 记录或清除实时任务的归档时间戳 */
  markLiveArchived: (taskId: string, archived: boolean) => void;
  /** 切换是否在左侧列表中展示已归档会话 */
  setShowArchivedSessions: (show: boolean) => void;
  /** 切换是否展示软删除会话（用于恢复） */
  setShowDeletedSessions: (show: boolean) => void;
  /** 设置自动归档 N 天未活跃会话（0 = 关闭） */
  setAutoArchiveDays: (days: number) => void;
  /** 设置自动删除已归档 N 天会话（0 = 关闭） */
  setAutoDeleteArchivedDays: (days: number) => void;
  /** 为项目设置或清除颜色标记 */
  setProjectColor: (projectPath: string, color: WorkbenchColorTag | null) => void;
  /** 为自定义分组设置或清除颜色标记 */
  setGroupColor: (groupId: string, color: WorkbenchColorTag | null) => void;
  /** 设置左侧工作区边栏是否展开 */
  setLeftSidebarOpen: (open: boolean) => void;
  /** 设置左侧工作区边栏宽度 */
  setLeftSidebarWidth: (width: number) => void;
  /** 设置右侧检查器边栏是否展开 */
  setRightInspectorOpen: (open: boolean) => void;
  /** 设置右侧检查器边栏宽度 */
  setRightInspectorWidth: (width: number) => void;
  /** 设置工作台顶部标签栏是否多行显示 */
  setTabMultipleRows: (multipleRows: boolean) => void;
  /** 设置工作台顶部标签栏宽度模式 */
  setTabWidthMode: (mode: WorkbenchTabWidthMode) => void;
  /** 拖拽排序左侧三大分区（文件夹 / 聊天 / 最近） */
  reorderSections: (fromId: WorkbenchSectionId, toId: WorkbenchSectionId, place: "before" | "after") => void;
  /** 设置某个左侧大类分区是否隐藏 */
  setSectionHidden: (id: WorkbenchSectionId, hidden: boolean) => void;
  /** 切换某个左侧大类分区的显示/隐藏 */
  toggleSectionHidden: (id: WorkbenchSectionId) => void;
  /** 切换某个左侧顶部快捷入口在主栏显示或收纳到「更多」抽屉 */
  toggleNavActionHidden: (id: WorkbenchNavActionId) => void;
  /** 置顶或取消置顶一条会话（key 格式：`live:<taskId>` 或 `ext:<provider>:<sessionId>`） */
  togglePinSession: (sessionKey: string) => void;
}

const initial = loadStored();

function extractStored(s: WorkbenchGroupsStore): StoredWorkbenchState {
  return {
    groups: s.groups,
    assignments: s.assignments,
    projectOrder: s.projectOrder,
    pinnedWorktrees: s.pinnedWorktrees,
    dismissedWorktrees: s.dismissedWorktrees,
    hiddenProjects: s.hiddenProjects,
    recentSessionLimit: s.recentSessionLimit,
    recentGroupedByTime: s.recentGroupedByTime,
    archivedExternalIds: s.archivedExternalIds,
    deletedExternalIds: s.deletedExternalIds,
    archivedAt: s.archivedAt,
    showArchivedSessions: s.showArchivedSessions,
    showDeletedSessions: s.showDeletedSessions,
    autoArchiveDays: s.autoArchiveDays,
    autoDeleteArchivedDays: s.autoDeleteArchivedDays,
    projectColors: s.projectColors,
    groupColors: s.groupColors,
    leftSidebarOpen: s.leftSidebarOpen,
    leftSidebarWidth: s.leftSidebarWidth,
    rightInspectorOpen: s.rightInspectorOpen,
    rightInspectorWidth: s.rightInspectorWidth,
    tabMultipleRows: s.tabMultipleRows,
    tabWidthMode: s.tabWidthMode,
    sectionOrder: s.sectionOrder,
    hiddenSections: s.hiddenSections,
    hiddenNavActions: s.hiddenNavActions,
    pinnedSessionKeys: s.pinnedSessionKeys,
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

  reorderProjects: (fromPath, toPath, place, visiblePaths) => {
    const fromKey = normWorkbenchPath(fromPath);
    const toKey = normWorkbenchPath(toPath);
    if (!fromKey || !toKey || fromKey === toKey) return;
    set((s) => {
      // 以当前持久化顺序 + 当前可见项目顺序构建完整不重复列表，确保未记录的新项目也参与稳定排序
      const order: string[] = [];
      const seen = new Set<string>();
      for (const p of s.projectOrder) {
        const k = normWorkbenchPath(p);
        if (k && !seen.has(k)) {
          seen.add(k);
          order.push(k);
        }
      }
      for (const p of visiblePaths) {
        const k = normWorkbenchPath(p);
        if (k && !seen.has(k)) {
          seen.add(k);
          order.push(k);
        }
      }
      if (!seen.has(fromKey)) order.push(fromKey);
      if (!seen.has(toKey)) order.push(toKey);
      const fromIdx = order.indexOf(fromKey);
      if (fromIdx < 0) return s;
      order.splice(fromIdx, 1);
      const targetIdx = order.indexOf(toKey);
      if (targetIdx < 0) return s;
      order.splice(place === "after" ? targetIdx + 1 : targetIdx, 0, fromKey);
      return persist({ ...extractStored(s), projectOrder: order });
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
    set((s) => {
      const archivedAt = { ...s.archivedAt };
      if (!archivedAt[`ext:${extKey}`]) archivedAt[`ext:${extKey}`] = Date.now();
      return persist({
        ...extractStored(s),
        archivedExternalIds: s.archivedExternalIds.includes(extKey)
          ? s.archivedExternalIds
          : [...s.archivedExternalIds, extKey],
        archivedAt,
      });
    });
  },

  unarchiveExternal: (extKey) => {
    set((s) => {
      const archivedAt = { ...s.archivedAt };
      delete archivedAt[`ext:${extKey}`];
      return persist({
        ...extractStored(s),
        archivedExternalIds: s.archivedExternalIds.filter((k) => k !== extKey),
        archivedAt,
      });
    });
  },

  deleteArchivedExternal: (extKey) => {
    let changed = false;
    set((s) => {
      // 强制规则：必须先归档才能删除
      if (!s.archivedExternalIds.includes(extKey)) return s;
      changed = true;
      const archivedAt = { ...s.archivedAt };
      delete archivedAt[`ext:${extKey}`];
      return persist({
        ...extractStored(s),
        archivedExternalIds: s.archivedExternalIds.filter((k) => k !== extKey),
        deletedExternalIds: s.deletedExternalIds.includes(extKey)
          ? s.deletedExternalIds
          : [...s.deletedExternalIds, extKey],
        archivedAt,
      });
    });
    if (changed) syncExternalSessionDeleted(extKey, true);
  },

  restoreDeletedExternal: (extKey) => {
    let changed = false;
    set((s) => {
      if (!s.deletedExternalIds.includes(extKey)) return s;
      changed = true;
      return persist({
        ...extractStored(s),
        deletedExternalIds: s.deletedExternalIds.filter((k) => k !== extKey),
      });
    });
    if (changed) syncExternalSessionDeleted(extKey, false);
  },

  markLiveArchived: (taskId, archived) => {
    set((s) => {
      const archivedAt = { ...s.archivedAt };
      if (archived) {
        if (!archivedAt[`live:${taskId}`]) archivedAt[`live:${taskId}`] = Date.now();
      } else {
        delete archivedAt[`live:${taskId}`];
      }
      return persist({ ...extractStored(s), archivedAt });
    });
  },

  setShowArchivedSessions: (showArchivedSessions) => {
    set((s) => persist({ ...extractStored(s), showArchivedSessions }));
  },

  setShowDeletedSessions: (showDeletedSessions) => {
    set((s) => persist({ ...extractStored(s), showDeletedSessions }));
  },

  setAutoArchiveDays: (days) => {
    const clean = Number.isFinite(days) ? Math.max(0, Math.min(3650, Math.floor(days))) : 0;
    set((s) => persist({ ...extractStored(s), autoArchiveDays: clean }));
  },

  setAutoDeleteArchivedDays: (days) => {
    const clean = Number.isFinite(days) ? Math.max(0, Math.min(3650, Math.floor(days))) : 0;
    set((s) => persist({ ...extractStored(s), autoDeleteArchivedDays: clean }));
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

  setLeftSidebarOpen: (leftSidebarOpen) => {
    set((s) => persist({ ...extractStored(s), leftSidebarOpen }));
  },

  setLeftSidebarWidth: (width) => {
    const leftSidebarWidth = clampSidebarWidth(
      width,
      DEFAULT_LEFT_SIDEBAR_WIDTH,
      MIN_LEFT_SIDEBAR_WIDTH,
      MAX_LEFT_SIDEBAR_WIDTH,
    );
    set((s) => persist({ ...extractStored(s), leftSidebarWidth }));
  },

  setRightInspectorOpen: (rightInspectorOpen) => {
    set((s) => persist({ ...extractStored(s), rightInspectorOpen }));
  },

  setRightInspectorWidth: (width) => {
    const rightInspectorWidth = clampSidebarWidth(
      width,
      DEFAULT_RIGHT_INSPECTOR_WIDTH,
      MIN_RIGHT_INSPECTOR_WIDTH,
      MAX_RIGHT_INSPECTOR_WIDTH,
    );
    set((s) => persist({ ...extractStored(s), rightInspectorWidth }));
  },

  setTabMultipleRows: (tabMultipleRows) => {
    set((s) => persist({ ...extractStored(s), tabMultipleRows }));
  },

  setTabWidthMode: (tabWidthMode) => {
    set((s) => persist({ ...extractStored(s), tabWidthMode }));
  },

  reorderSections: (fromId, toId, place) => {
    if (fromId === toId) return;
    set((s) => {
      const next = s.sectionOrder.filter((id) => id !== fromId);
      const targetIdx = next.indexOf(toId);
      if (targetIdx < 0) return s;
      const insertAt = place === "before" ? targetIdx : targetIdx + 1;
      next.splice(insertAt, 0, fromId);
      return persist({ ...extractStored(s), sectionOrder: next });
    });
  },

  setSectionHidden: (id, hidden) => {
    set((s) => {
      const has = s.hiddenSections.includes(id);
      if (hidden === has) return s;
      const hiddenSections = hidden ? [...s.hiddenSections, id] : s.hiddenSections.filter((x) => x !== id);
      return persist({ ...extractStored(s), hiddenSections });
    });
  },

  toggleSectionHidden: (id) => {
    set((s) => {
      const has = s.hiddenSections.includes(id);
      const hiddenSections = has ? s.hiddenSections.filter((x) => x !== id) : [...s.hiddenSections, id];
      return persist({ ...extractStored(s), hiddenSections });
    });
  },

  toggleNavActionHidden: (id) => {
    set((s) => {
      const has = s.hiddenNavActions.includes(id);
      const hiddenNavActions = has ? s.hiddenNavActions.filter((x) => x !== id) : [...s.hiddenNavActions, id];
      return persist({ ...extractStored(s), hiddenNavActions });
    });
  },

  togglePinSession: (sessionKey) => {
    if (!sessionKey) return;
    set((s) => {
      const exists = s.pinnedSessionKeys.includes(sessionKey);
      // 新置顶的会话排在最前，取消置顶则移除
      const pinnedSessionKeys = exists
        ? s.pinnedSessionKeys.filter((k) => k !== sessionKey)
        : [sessionKey, ...s.pinnedSessionKeys];
      return persist({ ...extractStored(s), pinnedSessionKeys });
    });
  },
}));
