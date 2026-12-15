/**
 * 锐唐阁 (TangWorks) Codeg 风格多项目、多 Worktree 协同工作台。
 *
 * 完整融合 Codeg 工作流与 OpenIDEA 原生内核：
 *  - 左侧多项目导航与会话工作区（支持可折叠收起/展开、拖拽调宽、自定义分组与拖拽归组/排序、按需引入工作树、`文件夹 / 聊天 / 最近` 三大折叠分区）
 *  - 中央跨项目 Editor 风格多标签画布（Chat 流式对话与工作台内联文件预览，标签条与右侧功能操作区清晰分隔）
 *  - Codeg 风格智能体中心（替代原 IDEA ACP 注册表），支持环境变量与自定义 Agent 管理
 *  - 右侧可调宽、可收起检查器 + 垂直图标导轨（项目树 / 详情与变更 / 一键启停内置 IDE MCP / 原生终端）
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import clsx from "clsx";
import { choosePath } from "@/platform/choosePath";
import { useEditorPrefs } from "@/platform/editorSettings";
import type {
  AgentTask,
  Branch,
  Commit_Serialize,
  ExternalSession,
  FileStatus,
  McpProbeResult,
  McpServerStatus,
  McpServer_Serialize,
  SessionSearchHit,
  WorkbenchProject,
  WorkbenchSnapshot,
  WorkbenchWorktree,
} from "@/bindings";
import { executeAction } from "@/platform/actions";
import {
  DEFAULT_MCP_DISABLED_TOOLS,
  groupMcpTools,
  toggleMcpCategoryDisabled,
  toggleMcpToolDisabled,
} from "@/platform/mcpTools";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { basename, dirname, openProject, relativePath, useProject } from "@/platform/project";
import { WorkbenchEditorTabView, WorkbenchTabLayoutActions, WorkbenchTabStrip } from "@/editor/core/view/EditorArea";
import {
  Button,
  Dialog,
  Icon,
  IconButton,
  Input,
  Spinner,
  T,
  copyText,
  lockDragCursor,
  showContextMenu,
  type MenuItem,
  type TabItem,
} from "@/ui";
import { fileIconName, useFileIconRevision } from "@/ui/icons";
import {
  EditorShownProvider,
  ToolWindowShownProvider,
  maybeEditorService,
  useContributions,
  type EditorInput,
  type OpenEditorTab,
} from "@/workbench/contributions";
import { ErrorBoundary } from "@/workbench/ErrorBoundary";
import { promptInput } from "@/workbench/inputDialogs";
import {
  claimWorkbenchWindow,
  isStandaloneChatPath,
  openEditorWindow,
  setRememberedStartupMode,
  useTangWorksMode,
} from "@/workbench/tangworksMode";
import { localBranchName, normWorkspacePath, worktreeHoldingBranch } from "@/workbench/worktreeTargets";
import {
  composerDraft,
  detachSubsession,
  HOME,
  moveTaskProject,
  restoreTask,
  setActiveWorkbenchComposer,
  setTaskTags,
  softDeleteTask,
  setTasksUnread,
  updateComposer,
  useAgents,
} from "@/features/agents/store";
import { registerKnownSessions } from "@/features/agents/sessionRefs";
import { agentBrandIcon, shortAge } from "./agentMeta";
import { SessionSearchPalette } from "./SessionSearchPalette";
import { CodegAgentsPanel } from "./CodegAgentsPanel";
import { CodegImportSessionsPanel } from "./CodegImportSessionsPanel";
import { SessionDetailsPanel } from "./SessionDetailsPanel";
import { WorkbenchProjectTreePanel } from "./WorkbenchProjectTreePanel";
import { LinkedWorkspaceModal, type LinkedWorkspaceEditTarget } from "./LinkedWorkspaceModal";
import { LinkedBranchesPopover } from "./LinkedBranchesPopover";
import { WorkbenchNodeIcon } from "./WorkbenchNodeIcon";
import {
  ALL_NAV_ACTION_IDS,
  DEFAULT_LEFT_SIDEBAR_WIDTH,
  DEFAULT_RIGHT_INSPECTOR_WIDTH,
  DEFAULT_SECTION_ORDER,
  MAX_LEFT_SIDEBAR_WIDTH,
  MAX_RIGHT_INSPECTOR_WIDTH,
  MIN_LEFT_SIDEBAR_WIDTH,
  MIN_RIGHT_INSPECTOR_WIDTH,
  WORKBENCH_COLOR_TAGS,
  normWorkbenchPath,
  useWorkbenchGroups,
  type WorkbenchColorTag,
  type WorkbenchNavActionId,
  type WorkbenchSectionId,
} from "./workbenchGroups";
import styles from "./TangWorksWorkbench.module.css";

const AGENT_HOME_KIND = "agent-home";
const AGENT_HOME_KEY = "agent:new";
const AGENT_SESSION_KIND = "agent-session";
const AGENT_CHANGES_KIND = "agent-changes";
const AGENT_AUTOMATIONS_KIND = "agent-automations";
const AGENT_AUTOMATIONS_KEY = "agent:automations";
const CODEG_AGENTS_KEY = "tangworks:agents";
const IMPORT_SESSIONS_KEY = "tangworks:import";

const WORKBENCH_CANVAS_KINDS: ReadonlySet<string> = new Set([
  AGENT_HOME_KIND,
  AGENT_SESSION_KIND,
  AGENT_CHANGES_KIND,
  AGENT_AUTOMATIONS_KIND,
  "diff",
  "combined-diff",
]);

const IMPORT_SESSIONS_INPUT: EditorInput = {
  kind: "tangworks-import",
  key: IMPORT_SESSIONS_KEY,
  data: {},
};

const HOME_INPUT: EditorInput = {
  kind: AGENT_HOME_KIND,
  key: AGENT_HOME_KEY,
  data: {},
};

const AUTOMATIONS_INPUT: EditorInput = {
  kind: AGENT_AUTOMATIONS_KIND,
  key: AGENT_AUTOMATIONS_KEY,
  data: {},
};

const AGENTS_HUB_INPUT: EditorInput = {
  kind: "tangworks-agents",
  key: CODEG_AGENTS_KEY,
  data: {},
};

// 模块级工作台快照缓存：切换模式/重开工作台视图时 0ms 立即渲染，后台按需静默刷新
let cachedWorkbenchSnapshot: WorkbenchSnapshot | null = null;
let lastWorkbenchRefreshAt = 0;

function writeWorkbenchCache(snap: WorkbenchSnapshot): number {
  cachedWorkbenchSnapshot = snap;
  lastWorkbenchRefreshAt = Date.now();
  return lastWorkbenchRefreshAt;
}
const FOCUS_REFRESH_COOLDOWN_MS = 60_000;
const LIMIT_PRESETS = [5, 10, 20, 50, 0] as const;
const AUTO_ARCHIVE_DAY_PRESETS = [0, 7, 14, 30] as const;
const AUTO_DELETE_DAY_PRESETS = [0, 7, 30, 90] as const;
const DAY_MS = 86_400_000;

function fallbackWorktreeSlug(): string {
  return `wt-${Date.now().toString(36)}`;
}

type SidebarActivityKind = "warn" | "running" | "danger" | "unread";

interface SidebarActivitySummary {
  warn: number;
  running: number;
  failed: number;
  unread: number;
  primary: SidebarActivityKind | null;
}

/** 汇总一组会话的活跃与未读状态（按紧急度：等待输入 > 运行中 > 未读失败 > 未读完成），供方案 D 光轨与折叠胶囊共用 */
function summarizeTasksActivity(tasks: readonly AgentTask[]): SidebarActivitySummary {
  let warn = 0;
  let running = 0;
  let failed = 0;
  let unread = 0;
  for (const t of tasks) {
    if (t.deletedMs != null || t.status === "archived") continue;
    if (t.status === "needsInput") warn += 1;
    else if (t.status === "running" || t.status === "starting") running += 1;
    else if (t.status === "failed" && t.unread) failed += 1;
    else if (t.unread) unread += 1;
  }
  const primary: SidebarActivityKind | null = warn
    ? "warn"
    : running
      ? "running"
      : failed
        ? "danger"
        : unread
          ? "unread"
          : null;
  return { warn, running, failed, unread, primary };
}

type TimeBucketKey = "inProgress" | "today" | "yesterday" | "last7Days" | "last30Days" | "older";

/** 参考 Codeg 将最近会话按时间段归类（进行中 / 今天 / 昨天 / 最近 7 天 / 最近 30 天 / 更早） */
function classifyTimeBucket(updatedMs: number, busy: boolean, nowMs: number): TimeBucketKey {
  if (busy) return "inProgress";
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 86_400_000;
  if (updatedMs >= startOfToday) return "today";
  if (updatedMs >= startOfToday - dayMs) return "yesterday";
  if (updatedMs >= startOfToday - 7 * dayMs) return "last7Days";
  if (updatedMs >= startOfToday - 30 * dayMs) return "last30Days";
  return "older";
}

function formatRelativeTime(ms: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  return `${Math.floor(diffHour / 24)}d`;
}

function isWorkbenchCanvasKind(kind: string | undefined): boolean {
  return !!kind && WORKBENCH_CANVAS_KINDS.has(kind);
}

function normPath(p: string | null | undefined): string {
  return p ? normWorkbenchPath(p) : "";
}

/** 会话彩色标签圆点：语义色 -> CSS Module 类（避免运行时拼接类名）。 */
const SESSION_TAG_DOT: Record<WorkbenchColorTag, string | undefined> = {
  blue: styles.sessionTagBlue,
  green: styles.sessionTagGreen,
  amber: styles.sessionTagAmber,
  purple: styles.sessionTagPurple,
  rose: styles.sessionTagRose,
  cyan: styles.sessionTagCyan,
};

/**
 * 左侧项目树真正关心的任务字段签名。
 *
 * Agent 每推一段输出就可能带一次 usage / stats 更新，任务对象会整体换新；若工作台直接订阅
 * `s.tasks`，这棵大树会在所有会话流式输出时反复重渲染。用「树相关字段」的稳定签名做选择器，
 * usage 类更新就不会再推动侧栏重绘，输入与切换会话也就不会跟着卡。
 */
const TREE_TASK_SIGNATURE = new WeakMap<AgentTask, string>();

function treeTaskSignature(t: AgentTask): string {
  const cached = TREE_TASK_SIGNATURE.get(t);
  if (cached) return cached;
  const signature = JSON.stringify([
    t.id,
    t.title,
    t.status,
    t.provider,
    t.updatedMs,
    t.createdMs,
    t.cwd,
    t.projectRoot,
    t.parentTaskId,
    t.relation,
    t.tags,
    t.deletedMs,
    t.branch,
    t.base,
    t.error,
    t.unread,
  ]);
  TREE_TASK_SIGNATURE.set(t, signature);
  return signature;
}

function slugBranch(branch: string): string {
  return branch
    .trim()
    .replace(/[\\/:\s]+/g, "-")
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]/g, "");
}

function buildStdioConfig(status: McpServerStatus | null): string | null {
  if (!status || status.stdioCommand.length === 0) return null;
  const [command, ...args] = status.stdioCommand;
  return JSON.stringify({ mcpServers: { tangtools: { type: "stdio", command, args } } }, null, 2);
}

function buildHttpConfig(status: McpServerStatus | null): string | null {
  if (!status?.url || !status?.token) return null;
  return JSON.stringify(
    {
      mcpServers: {
        tangtools: {
          type: "http",
          url: status.url,
          headers: { Authorization: `Bearer ${status.token}` },
        },
      },
    },
    null,
    2,
  );
}

// 右侧辅助面板（对齐 Codeg：会话详情 / 文件树 / Git 变更 / 提交历史，外加 TangWorks 内置 IDE MCP）
type InspectorTab = "details" | "project" | "changes" | "git_log" | "mcp";

const BOTTOM_TERMINAL_OPEN_KEY = "tangworks.workbench.bottomTerminalOpen";
const BOTTOM_TERMINAL_HEIGHT_KEY = "tangworks.workbench.bottomTerminalHeight";
const DEFAULT_BOTTOM_TERMINAL_HEIGHT = 240;
const MIN_BOTTOM_TERMINAL_HEIGHT = 140;
const MAX_BOTTOM_TERMINAL_HEIGHT = 640;
type DragPayload =
  | { kind: "project"; path: string }
  | { kind: "group"; id: string }
  | { kind: "section"; id: WorkbenchSectionId };

function isPathInsideOrEqual(target: string | null | undefined, root: string | null | undefined): boolean {
  const t = normPath(target);
  const r = normPath(root);
  if (!t || !r) return false;
  return t === r || t.startsWith(`${r}/`);
}

const CENTER_MIN_WIDTH = 280;
const RESIZE_KEY_STEP = 12;

/**
 * 左右侧栏与中央浮岛之间的拖拽宽度调节手柄（与 OpenIDEA 原生工具窗交互一致）：
 * 拖拽过程中仅写入外层网格 CSS 变量，松手后再持久化宽度；拖至最小宽度一半以内自动收起。
 */
function WorkbenchResizeHandle({
  side,
  open,
  width,
  minWidth,
  maxWidth,
  defaultWidth,
  gridRef,
  centerRef,
  onCommitWidth,
  onCollapse,
}: {
  side: "left" | "right";
  open: boolean;
  width: number;
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
  gridRef: RefObject<HTMLDivElement | null>;
  centerRef: RefObject<HTMLElement | null>;
  onCommitWidth: (width: number) => void;
  onCollapse: () => void;
}) {
  const tx = useTx();
  const cssVar = side === "left" ? "--wb-left" : "--wb-right";
  const gapVar = side === "left" ? "--wb-gap-left" : "--wb-gap-right";
  const sign = side === "left" ? 1 : -1;

  const resolveBounds = () => {
    const grid = gridRef.current;
    const center = centerRef.current;
    const spare = center ? Math.max(0, center.offsetWidth - CENTER_MIN_WIDTH) : maxWidth - width;
    const dynamicMax = Math.min(maxWidth, Math.max(minWidth, width + spare));
    return { grid, max: dynamicMax };
  };

  const clamp = (raw: number, max: number) => Math.round(Math.min(max, Math.max(minWidth, raw)));

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const { grid, max } = resolveBounds();
    if (e.button !== 0 || !grid || !open) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    el.setAttribute("data-dragging", "true");
    const originX = e.clientX;
    const startWidth = width;
    const releaseCursor = lockDragCursor("col-resize");
    let next = startWidth;

    const onMove = (ev: PointerEvent) => {
      if (!(ev.buttons & 1)) {
        onEnd();
        return;
      }
      const raw = startWidth + sign * (ev.clientX - originX);
      if (raw < minWidth / 2) {
        next = 0;
        grid.style.setProperty(cssVar, "0px");
        grid.style.setProperty(gapVar, "0px");
      } else {
        next = clamp(raw, max);
        grid.style.setProperty(cssVar, `${next}px`);
        grid.style.setProperty(gapVar, "var(--island-gap)");
      }
    };

    const onEnd = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onEnd);
      el.removeEventListener("pointercancel", onEnd);
      el.removeAttribute("data-dragging");
      releaseCursor();
      if (next === 0) {
        onCollapse();
      } else {
        grid.style.setProperty(cssVar, `${next}px`);
        grid.style.setProperty(gapVar, "var(--island-gap)");
        if (next !== startWidth) onCommitWidth(next);
      }
    };

    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onEnd);
    el.addEventListener("pointercancel", onEnd);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!dir) return;
    e.preventDefault();
    const { max } = resolveBounds();
    onCommitWidth(clamp(width + sign * dir * RESIZE_KEY_STEP, max));
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={side === "left" ? tx("Resize left sidebar") : tx("Resize right inspector")}
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      tabIndex={open ? 0 : -1}
      hidden={!open}
      className={styles.resizeGap}
      data-wb-resizer={side}
      onPointerDown={onPointerDown}
      onDoubleClick={() => open && onCommitWidth(defaultWidth)}
      onKeyDown={onKeyDown}
    />
  );
}

export function TangWorksWorkbenchView() {
  const tx = useTx();
  // 订阅 IDEA 图标主题变更版本号，切换图标主题时立即重绘文件夹与文件图标
  useFileIconRevision();
  const project = useProject((s) => s.project);
  // 实时订阅原生 useAgents 任务表，新发起的对话（如 agy / claude / codex）毫秒级立刻出现在左侧项目树与聊天/最近栏
  const liveStoreLoaded = useAgents((s) => s.loaded);
  // 只跟踪树相关字段的签名；usage / 统计等高频更新不触发整棵工作台重绘。
  const liveStoreTaskSignature = useAgents((s) => {
    let signature = "";
    for (const t of s.tasks.values()) signature += `${treeTaskSignature(t)}\n`;
    return signature;
  });
  const liveStoreTasks = useMemo(() => useAgents.getState().tasks, [liveStoreTaskSignature]);
  const targetProjectRoot = useTangWorksMode((s) => s.targetProjectRoot);
  const targetBranch = useTangWorksMode((s) => s.targetBranch);
  const standaloneChatRoot = useTangWorksMode((s) => s.standaloneChatRoot);
  const rememberedStartupMode = useTangWorksMode((s) => s.rememberedStartupMode);
  const workbenchRevision = useTangWorksMode((s) => s.workbenchRevision);
  const setTargetWorkspace = useTangWorksMode((s) => s.setTargetWorkspace);
  const bumpWorkbenchRevision = useTangWorksMode((s) => s.bumpWorkbenchRevision);

  const editorKinds = useContributions((s) => s.editorKinds);
  const toolWindows = useContributions((s) => s.toolWindows);

  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("details");
  // 工作台右侧「项目树」独立根路径状态（默认自动跟随当前激活工作区，也支持手动锁定到任意纳管项目/工作树）
  const [treeFollowActive, setTreeFollowActive] = useState(true);
  const [treeManualRoot, setTreeManualRoot] = useState<string | null>(null);

  // 多项目工作台全量快照（优先使用模块缓存实现 0ms 瞬开）
  const [snapshot, setSnapshot] = useState<WorkbenchSnapshot | null>(() => cachedWorkbenchSnapshot);
  const [nowAnchorMs, setNowAnchorMs] = useState<number>(() => Date.now());
  const [staleBackend, setStaleBackend] = useState(false);
  const [loadingTree, setLoadingTree] = useState(false);
  const [treeQuery, setTreeQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedWorktrees, setExpandedWorktrees] = useState<Record<string, boolean>>({});
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});
  const [limitMenuOpen, setLimitMenuOpen] = useState(false);
  const [addingFolder, setAddingFolder] = useState(false);
  const [folderNotice, setFolderNotice] = useState<string | null>(null);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [justAddedPath, setJustAddedPath] = useState<string | null>(null);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  // `⌘K` 全局会话检索弹窗（实时任务 + SQLite FTS5 历史正文）
  const [searchOpen, setSearchOpen] = useState(false);
  // 「定位到当前所选」：先展开目录树，再滚动到活动会话并短暂高亮
  const [locateRowId, setLocateRowId] = useState<string | null>(null);
  const [locateFlashId, setLocateFlashId] = useState<string | null>(null);
  // 重命名会话弹窗状态（对齐 Codeg 会话右键重命名交互）
  const [renameTarget, setRenameTarget] = useState<AgentTask | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renamingTask, setRenamingTask] = useState(false);
  // 在旧版 exe 降级模式下缓存当前窗口已导入的会话任务，防止刷新快照时丢失
  const localTasksRef = useRef<Map<string, AgentTask>>(new Map());
  const refreshPromiseRef = useRef<Promise<WorkbenchSnapshot | null> | null>(null);

  // 左侧四大折叠分区（置顶 / 文件夹 / 聊天 / 最近，已归档会话按开关原位展示）+ 自定义分组 + 显示与归档生命周期配置
  const [sectionsOpen, setSectionsOpen] = useState({ pinned: true, folders: true, chats: true, recent: true });
  const customGroups = useWorkbenchGroups((s) => s.groups);
  const groupAssignments = useWorkbenchGroups((s) => s.assignments);
  const projectOrder = useWorkbenchGroups((s) => s.projectOrder);
  const pinnedWorktrees = useWorkbenchGroups((s) => s.pinnedWorktrees);
  const dismissedWorktrees = useWorkbenchGroups((s) => s.dismissedWorktrees);
  const hiddenProjects = useWorkbenchGroups((s) => s.hiddenProjects);
  const recentSessionLimit = useWorkbenchGroups((s) => s.recentSessionLimit);
  const recentGroupedByTime = useWorkbenchGroups((s) => s.recentGroupedByTime);
  const archivedExternalIds = useWorkbenchGroups((s) => s.archivedExternalIds);
  const deletedExternalIds = useWorkbenchGroups((s) => s.deletedExternalIds);
  const archivedAt = useWorkbenchGroups((s) => s.archivedAt);
  const showArchivedSessions = useWorkbenchGroups((s) => s.showArchivedSessions);
  const showDeletedSessions = useWorkbenchGroups((s) => s.showDeletedSessions);
  const autoArchiveDays = useWorkbenchGroups((s) => s.autoArchiveDays);
  const autoDeleteArchivedDays = useWorkbenchGroups((s) => s.autoDeleteArchivedDays);
  const projectColors = useWorkbenchGroups((s) => s.projectColors);
  const groupColors = useWorkbenchGroups((s) => s.groupColors);
  const createGroup = useWorkbenchGroups((s) => s.createGroup);
  const renameGroup = useWorkbenchGroups((s) => s.renameGroup);
  const deleteGroup = useWorkbenchGroups((s) => s.deleteGroup);
  const reorderGroups = useWorkbenchGroups((s) => s.reorderGroups);
  const reorderProjects = useWorkbenchGroups((s) => s.reorderProjects);
  const assignProject = useWorkbenchGroups((s) => s.assignProject);
  const pinWorktree = useWorkbenchGroups((s) => s.pinWorktree);
  const removeWorktree = useWorkbenchGroups((s) => s.removeWorktree);
  const hideProject = useWorkbenchGroups((s) => s.hideProject);
  const unhideProject = useWorkbenchGroups((s) => s.unhideProject);
  const setRecentSessionLimit = useWorkbenchGroups((s) => s.setRecentSessionLimit);
  const setRecentGroupedByTime = useWorkbenchGroups((s) => s.setRecentGroupedByTime);
  const archiveExternal = useWorkbenchGroups((s) => s.archiveExternal);
  const unarchiveExternal = useWorkbenchGroups((s) => s.unarchiveExternal);
  const deleteArchivedExternal = useWorkbenchGroups((s) => s.deleteArchivedExternal);
  const restoreDeletedExternal = useWorkbenchGroups((s) => s.restoreDeletedExternal);
  const markLiveArchived = useWorkbenchGroups((s) => s.markLiveArchived);
  const setShowArchivedSessions = useWorkbenchGroups((s) => s.setShowArchivedSessions);
  const setShowDeletedSessions = useWorkbenchGroups((s) => s.setShowDeletedSessions);
  const setAutoArchiveDays = useWorkbenchGroups((s) => s.setAutoArchiveDays);
  const setAutoDeleteArchivedDays = useWorkbenchGroups((s) => s.setAutoDeleteArchivedDays);
  const setProjectColor = useWorkbenchGroups((s) => s.setProjectColor);
  const setGroupColor = useWorkbenchGroups((s) => s.setGroupColor);
  const leftSidebarOpen = useWorkbenchGroups((s) => s.leftSidebarOpen);
  const leftSidebarWidth = useWorkbenchGroups((s) => s.leftSidebarWidth);
  const rightInspectorOpen = useWorkbenchGroups((s) => s.rightInspectorOpen);
  const rightInspectorWidth = useWorkbenchGroups((s) => s.rightInspectorWidth);
  const setLeftSidebarOpen = useWorkbenchGroups((s) => s.setLeftSidebarOpen);
  const setLeftSidebarWidth = useWorkbenchGroups((s) => s.setLeftSidebarWidth);
  const setRightInspectorOpen = useWorkbenchGroups((s) => s.setRightInspectorOpen);
  const setRightInspectorWidth = useWorkbenchGroups((s) => s.setRightInspectorWidth);
  const tabMultipleRows = useWorkbenchGroups((s) => s.tabMultipleRows);
  const tabWidthMode = useWorkbenchGroups((s) => s.tabWidthMode);
  // The tab strip inherits the editor setting until the workbench overrides it, so the
  // toggle must flip the value actually in effect, not `null` read as false.
  const editorTabMultipleRows = useEditorPrefs().tabs.multipleRows;
  const setTabMultipleRows = useWorkbenchGroups((s) => s.setTabMultipleRows);
  const setTabWidthMode = useWorkbenchGroups((s) => s.setTabWidthMode);
  const sectionOrder = useWorkbenchGroups((s) => s.sectionOrder);
  const hiddenSections = useWorkbenchGroups((s) => s.hiddenSections);
  const hiddenNavActions = useWorkbenchGroups((s) => s.hiddenNavActions);
  const pinnedSessionKeys = useWorkbenchGroups((s) => s.pinnedSessionKeys);
  const reorderSections = useWorkbenchGroups((s) => s.reorderSections);
  const toggleSectionHidden = useWorkbenchGroups((s) => s.toggleSectionHidden);
  const toggleNavActionHidden = useWorkbenchGroups((s) => s.toggleNavActionHidden);
  const togglePinSession = useWorkbenchGroups((s) => s.togglePinSession);
  const hiddenSectionSet = useMemo(() => new Set<WorkbenchSectionId>(hiddenSections), [hiddenSections]);
  const hiddenNavActionSet = useMemo(() => new Set<WorkbenchNavActionId>(hiddenNavActions), [hiddenNavActions]);
  const [moreNavOpen, setMoreNavOpen] = useState(false);
  const [importScopeFolder, setImportScopeFolder] = useState<string | null>(null);
  const moreNavRef = useRef<HTMLDivElement>(null);
  const limitPopoverAnchorRef = useRef<HTMLDivElement>(null);

  // 点击浮窗外部或按 Escape 时自动关闭「配置浮窗」与「更多操作抽屉」
  useEffect(() => {
    if (!limitMenuOpen && !moreNavOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (limitMenuOpen && limitPopoverAnchorRef.current && target && !limitPopoverAnchorRef.current.contains(target)) {
        setLimitMenuOpen(false);
      }
      if (moreNavOpen && moreNavRef.current && target && !moreNavRef.current.contains(target)) {
        setMoreNavOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLimitMenuOpen(false);
        setMoreNavOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [limitMenuOpen, moreNavOpen]);
  const pinnedRankMap = useMemo(() => {
    const map = new Map<string, number>();
    pinnedSessionKeys.forEach((k, idx) => map.set(k, idx));
    return map;
  }, [pinnedSessionKeys]);
  const gridRef = useRef<HTMLDivElement>(null);
  const centerRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    // 左侧展开时去掉左侧导轨，以「工作区」浮岛整块为主体；收起后平滑过渡为与右侧导轨完全一致的图标栏
    grid.style.setProperty(
      "--wb-left-rail",
      leftSidebarOpen
        ? "var(--island-gap)"
        : "calc(var(--stripe-icon-button) + var(--stripe-outer-padding, 4px) + var(--island-gap))",
    );
    grid.style.setProperty("--wb-left", leftSidebarOpen ? `${leftSidebarWidth}px` : "0px");
    grid.style.setProperty("--wb-gap-left", leftSidebarOpen ? "var(--island-gap)" : "0px");
    grid.style.setProperty("--wb-right", rightInspectorOpen ? `${rightInspectorWidth}px` : "0px");
    grid.style.setProperty("--wb-gap-right", rightInspectorOpen ? "var(--island-gap)" : "0px");
  }, [leftSidebarOpen, leftSidebarWidth, rightInspectorOpen, rightInspectorWidth]);

  // 记录双击 Tab 栏收起两侧前的左右边栏展开状态，再次双击时精准恢复原布局
  const savedSidebarsRef = useRef<{ left: boolean; right: boolean } | null>(null);
  const handleTabBarDoubleClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      // 忽略关闭按钮、右侧操作图标按钮、输入框等交互控件上的快速双击
      if (target?.closest("[data-tab-close], button[aria-haspopup], input")) return;
      if (leftSidebarOpen || rightInspectorOpen) {
        savedSidebarsRef.current = { left: leftSidebarOpen, right: rightInspectorOpen };
        if (leftSidebarOpen) setLeftSidebarOpen(false);
        if (rightInspectorOpen) setRightInspectorOpen(false);
      } else {
        const prev = savedSidebarsRef.current ?? { left: true, right: true };
        setLeftSidebarOpen(prev.left);
        setRightInspectorOpen(prev.right);
      }
    },
    [leftSidebarOpen, rightInspectorOpen, setLeftSidebarOpen, setRightInspectorOpen],
  );

  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);
  // 拖拽项目文件夹排序时的目标行与插入位置（上方/下方）
  const [projectDropTarget, setProjectDropTarget] = useState<{
    path: string;
    place: "before" | "after";
    groupId: string | null;
  } | null>(null);
  // 拖拽左侧大类分区（文件夹 / 聊天 / 最近）排序时的目标分区与插入位置
  const [sectionDropTarget, setSectionDropTarget] = useState<{
    id: WorkbenchSectionId;
    place: "before" | "after";
  } | null>(null);
  const [dragGhost, setDragGhost] = useState<{
    label: string;
    kind: "project" | "group" | "section";
    x: number;
    y: number;
  } | null>(null);
  // 联合空间（虚拟聚合项目）创建/编辑弹窗状态
  const [linkedModalOpen, setLinkedModalOpen] = useState(false);
  const [linkedModalTarget, setLinkedModalTarget] = useState<LinkedWorkspaceEditTarget | null>(null);
  const [linkedModalPreset, setLinkedModalPreset] = useState<{
    memberPaths?: string[];
    groupId?: string | null;
  } | null>(null);
  const suppressNextClickRef = useRef(false);

  // 会话内「切换分支 / 引入已有工作树 / 新建分支或工作树」浮层状态（对齐 Codeg BranchDropdown）
  const [wtMenuOpen, setWtMenuOpen] = useState(false);
  const [wtMenuQuery, setWtMenuQuery] = useState("");
  const [wtCreateMode, setWtCreateMode] = useState<"branch" | "worktree">("branch");
  const [newWtBranch, setNewWtBranch] = useState("");
  const [newWtBase, setNewWtBase] = useState("");
  const [projectBranches, setProjectBranches] = useState<Branch[]>([]);
  const [creatingWt, setCreatingWt] = useState(false);
  const [initializingGit, setInitializingGit] = useState(false);
  const [switchingBranchName, setSwitchingBranchName] = useState<string | null>(null);
  const [wtError, setWtError] = useState<string | null>(null);
  const newWtInputRef = useRef<HTMLInputElement>(null);

  // 中央跨项目多标签画布（包含 Chat 会话与工作台内打开的文件/预览标签）
  const workbenchFileKeysRef = useRef<Set<string>>(new Set());
  const [workbenchFileKeys, setWorkbenchFileKeys] = useState<ReadonlySet<string>>(() => new Set());
  const previewKeyRef = useRef<string | null>(null);
  const [previewKeyState, setPreviewKeyState] = useState<string | null>(null);
  const [agentTabs, setAgentTabs] = useState<OpenEditorTab[]>(() => {
    const all = maybeEditorService()?.openTabs?.() ?? [];
    return all.filter((t) => isWorkbenchCanvasKind(t.input.kind) && t.input.key !== AGENT_HOME_KEY);
  });
  const [activeCanvas, setActiveCanvas] = useState<EditorInput>(() => {
    const active = maybeEditorService()?.activeInput?.();
    return active && isWorkbenchCanvasKind(active.kind) ? active : HOME_INPUT;
  });
  const lastSeenActiveKeyRef = useRef<string | null>(maybeEditorService()?.activeInput?.()?.key ?? null);

  // 右侧检查器：Git 变更、Git 提交历史、IDE MCP 服务与工具
  const [changes, setChanges] = useState<FileStatus[]>([]);
  const [gitCommits, setGitCommits] = useState<Commit_Serialize[]>([]);
  const [loadingGitLog, setLoadingGitLog] = useState(false);
  const [mcpStatus, setMcpStatus] = useState<McpServerStatus | null>(null);
  const [mcpTools, setMcpTools] = useState<McpProbeResult | null>(null);
  const [mcpDisabledTools, setMcpDisabledTools] = useState<string[]>(() => [...DEFAULT_MCP_DISABLED_TOOLS]);
  const [mcpServers, setMcpServers] = useState<McpServer_Serialize[]>([]);
  const [mcpFilter, setMcpFilter] = useState("");
  const [mcpBusy, setMcpBusy] = useState(false);
  const [copiedHint, setCopiedHint] = useState<string | null>(null);

  // 底部终端抽屉（右上角按钮开关，支持拖拽调高、多标签与水平/垂直拆分，也可移入工作区标签页）
  const [bottomTerminalOpen, setBottomTerminalOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(BOTTOM_TERMINAL_OPEN_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [bottomTerminalHeight, setBottomTerminalHeight] = useState<number>(() => {
    try {
      const raw = Number(window.localStorage.getItem(BOTTOM_TERMINAL_HEIGHT_KEY));
      return Number.isFinite(raw) && raw >= MIN_BOTTOM_TERMINAL_HEIGHT && raw <= MAX_BOTTOM_TERMINAL_HEIGHT
        ? raw
        : DEFAULT_BOTTOM_TERMINAL_HEIGHT;
    } catch {
      return DEFAULT_BOTTOM_TERMINAL_HEIGHT;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(BOTTOM_TERMINAL_OPEN_KEY, bottomTerminalOpen ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [bottomTerminalOpen]);

  useEffect(() => {
    try {
      window.localStorage.setItem(BOTTOM_TERMINAL_HEIGHT_KEY, String(Math.round(bottomTerminalHeight)));
    } catch {
      // ignore storage errors
    }
  }, [bottomTerminalHeight]);

  /** 拉取跨项目工作台完整快照（支持静默后台刷新、并发去重与模块缓存，避免反复转圈卡顿） */
  const refreshWorkbench = useCallback(async (opts?: { silent?: boolean }): Promise<WorkbenchSnapshot | null> => {
    // A refresh already reading the backend may predate the caller's change (an import).
    // Wait for it, then read once more so the returned projects include that change.
    const waitForRefresh = async (): Promise<void> => {
      const pending = refreshPromiseRef.current;
      if (!pending) return;
      await pending.catch(() => null);
      await waitForRefresh();
    };
    await waitForRefresh();
    // 纯浏览器静态预览模式（无 Tauri 桌面端且未接入 openidea-server --web）跳过后端调用，避免误报旧版二进制提示
    if (!isTauri()) {
      setStaleBackend(false);
      setLoadingTree(false);
      return null;
    }
    const silent = opts?.silent ?? cachedWorkbenchSnapshot !== null;
    if (!silent) setLoadingTree(true);
    const run = (async (): Promise<WorkbenchSnapshot | null> => {
      try {
        const snap = await call(commands.workbenchSnapshot());
        cachedWorkbenchSnapshot = snap;
        lastWorkbenchRefreshAt = Date.now();
        setNowAnchorMs(lastWorkbenchRefreshAt);
        setStaleBackend(false);
        setSnapshot(snap);
        if (snap.chatRoot) {
          useTangWorksMode.getState().setStandaloneChatRoot(snap.chatRoot);
          // 若当前窗口尚未打开任何代码项目，静默挂载内置「自由聊天」目录作为后台上下文，确保 0 项目也能直接聊天
          if (!useProject.getState().project) {
            void openProject(snap.chatRoot).catch(() => {});
          }
        }
        return snap;
      } catch {
        setStaleBackend(true);
        const [recent, wts, ext] = await Promise.all([
          commands.recentProjects().catch(() => []),
          call(commands.vcsWorktrees(null)).catch(() => []),
          call(commands.agentExternalSessions()).catch(() => []),
        ]);
        const curr = useProject.getState().project;
        const projects: WorkbenchProject[] = [];
        const seen = new Set<string>();
        const pushProject = (pPath: string, pName: string, pBranch: string | null, pWts: WorkbenchWorktree[]) => {
          const key = normPath(pPath);
          if (!key || seen.has(key)) return;
          seen.add(key);
          const parts = pPath.replace(/\\/g, "/").split("/").filter(Boolean);
          const group = parts.length >= 2 ? parts[parts.length - 2]! : "Workspace";
          projects.push({
            path: pPath,
            name: pName || basename(pPath),
            group,
            isGit: pWts.length > 0,
            branch: pBranch,
            worktrees: pWts,
            isLinkedWorkspace: false,
            linkedWorkspaceId: null,
            linkedMembers: [],
            linkedPrompt: null,
          });
        };
        if (curr?.root) {
          const currWts: WorkbenchWorktree[] =
            wts.length > 0
              ? wts.map((wt) => ({
                  path: wt.path,
                  name: basename(wt.path),
                  branch: wt.branch,
                  head: wt.head,
                  main: wt.main,
                  externalSessions: wt.main ? ext : [],
                }))
              : [{ path: curr.root, name: curr.name, branch: null, head: null, main: true, externalSessions: ext }];
          pushProject(curr.root, curr.name, currWts.find((w) => w.main)?.branch ?? null, currWts);
        }
        for (const rp of recent) {
          pushProject(rp.path, rp.name || basename(rp.path), rp.branch, [
            {
              path: rp.path,
              name: rp.name || basename(rp.path),
              branch: rp.branch,
              head: null,
              main: true,
              externalSessions: [],
            },
          ]);
        }
        const cachedTasks = Array.from(localTasksRef.current.values());
        const fallbackSnap = { projects, tasks: cachedTasks, totalExternalSessions: ext.length, chatRoot: "" };
        cachedWorkbenchSnapshot = fallbackSnap;
        lastWorkbenchRefreshAt = Date.now();
        setNowAnchorMs(lastWorkbenchRefreshAt);
        setSnapshot(fallbackSnap);
        return fallbackSnap;
      } finally {
        if (!silent) setLoadingTree(false);
      }
    })();
    refreshPromiseRef.current = run;
    try {
      return await run;
    } finally {
      if (refreshPromiseRef.current === run) refreshPromiseRef.current = null;
    }
  }, []);

  /** 渐进式拉取右侧检查器（MCP 服务、完整工具目录与禁用配置）；Git 变更按当前工作区路径单独刷新 */
  const refreshInspector = useCallback(async () => {
    const allToolsCmd = (commands as Partial<{ mcpServerAllTools: typeof commands.mcpServerTools }>).mcpServerAllTools;
    const fetchAllTools =
      typeof allToolsCmd === "function" ? () => call(allToolsCmd()) : () => call(commands.mcpServerTools());
    await Promise.allSettled([
      call(commands.mcpServerStatus())
        .then((st) => setMcpStatus(st))
        .catch(() => setMcpStatus(null)),
      fetchAllTools()
        .then((tl) => setMcpTools(tl))
        .catch(() => setMcpTools(null)),
      commands
        .settingsGet()
        .then((cfg) => {
          const disabled = (cfg.mcpServer as { disabledTools?: string[] } | undefined)?.disabledTools;
          if (Array.isArray(disabled)) setMcpDisabledTools(disabled);
        })
        .catch(() => {}),
      call(commands.agentMcpList())
        .then((list) => setMcpServers(list))
        .catch(() => setMcpServers([])),
    ]);
  }, []);

  /** 按当前工作区路径拉取未提交变更（跨项目与多 Worktree 独立感知，兼容旧版二进制降级） */
  const fetchWorkspaceChanges = useCallback(async (workspacePath: string): Promise<FileStatus[]> => {
    if (!isTauri()) return [];
    if (workspacePath && !isStandaloneChatPath(workspacePath, useTangWorksMode.getState().standaloneChatRoot)) {
      try {
        return await call(commands.workbenchGitStatus(workspacePath));
      } catch {
        // 旧版二进制无 workbench_git_status 时回退到主项目 vcsStatus
      }
    }
    try {
      return await call(commands.vcsStatus());
    } catch {
      return [];
    }
  }, []);

  const addWorkbenchFileKey = useCallback((key: string) => {
    if (workbenchFileKeysRef.current.has(key)) return;
    const next = new Set(workbenchFileKeysRef.current);
    next.add(key);
    workbenchFileKeysRef.current = next;
    setWorkbenchFileKeys(next);
  }, []);

  const removeWorkbenchFileKeys = useCallback((keys: string[]) => {
    let changed = false;
    const next = new Set(workbenchFileKeysRef.current);
    for (const k of keys) {
      if (next.delete(k)) changed = true;
    }
    if (changed) {
      workbenchFileKeysRef.current = next;
      setWorkbenchFileKeys(next);
    }
  }, []);

  const syncTabsFromEditor = useCallback(() => {
    const svc = maybeEditorService();
    if (!svc) return;
    const all = svc.openTabs?.() ?? [];
    // 仅展示工作台自身的 Agent 会话标签以及本工作台会话中主动打开的文件/预览标签（过滤编辑器模式历史残留标签与 CLI）
    const filtered = all.filter((t) =>
      isWorkbenchCanvasKind(t.input.kind)
        ? t.input.key !== AGENT_HOME_KEY
        : workbenchFileKeysRef.current.has(t.input.key),
    );
    setAgentTabs(filtered);

    const active = svc.activeInput?.() ?? null;
    if (active && (isWorkbenchCanvasKind(active.kind) || workbenchFileKeysRef.current.has(active.key))) {
      setActiveCanvas(active);
      lastSeenActiveKeyRef.current = active.key;
    } else if (!filtered.some((t) => t.input.key === lastSeenActiveKeyRef.current)) {
      setActiveCanvas((prev) =>
        prev.key === AGENT_HOME_KEY ||
        prev.key === AGENT_AUTOMATIONS_KEY ||
        prev.key === CODEG_AGENTS_KEY ||
        prev.key === IMPORT_SESSIONS_KEY
          ? prev
          : filtered.some((t) => t.input.key === prev.key)
            ? prev
            : HOME_INPUT,
      );
    }
  }, []);

  useEffect(() => {
    const svc = maybeEditorService();
    if (!svc) return;
    lastSeenActiveKeyRef.current = svc.activeInput?.()?.key ?? null;

    const offTabs = svc.onOpenTabsChange?.(() => {
      // 切标签仅同步本地标签栏状态，绝不触发全量多项目磁盘重扫
      syncTabsFromEditor();
    });
    // 任意功能模块（Chat 文件链接、ReferenceChip、项目树、移入工作区的终端标签等）打开时，直接接管并在中央画布展示
    const offAdmitted = svc.onInputAdmitted?.((input) => {
      if (input.kind === AGENT_HOME_KIND) return;
      if (!isWorkbenchCanvasKind(input.kind)) {
        addWorkbenchFileKey(input.key);
      }
      setActiveCanvas(input);
      lastSeenActiveKeyRef.current = input.key;
      syncTabsFromEditor();
    });
    const offActive = svc.onActiveInputChange?.((next) => {
      if (!next) {
        syncTabsFromEditor();
        return;
      }
      lastSeenActiveKeyRef.current = next.key;
      if (isWorkbenchCanvasKind(next.kind) || workbenchFileKeysRef.current.has(next.key)) {
        setActiveCanvas(next);
        syncTabsFromEditor();
      }
    });
    return () => {
      offTabs?.();
      offAdmitted?.();
      offActive?.();
    };
  }, [addWorkbenchFileKey, syncTabsFromEditor]);

  // 启动恢复时若编辑器残留了已删除或跨项目失效的旧会话标签，等 useAgents 加载完成后自动清理并回退到新建会话页，
  // 避免开屏直接停在「这个 Agent 任务已不存在」空页面。
  useEffect(() => {
    if (!liveStoreLoaded) return;
    const svc = maybeEditorService();
    const staleKeys: string[] = [];
    for (const tab of agentTabs) {
      if (tab.input.kind !== AGENT_SESSION_KIND && tab.input.kind !== AGENT_CHANGES_KIND) continue;
      const tid = (tab.input.data as { task?: string } | undefined)?.task;
      if (tid && !liveStoreTasks.has(tid)) staleKeys.push(tab.input.key);
    }
    if (staleKeys.length > 0 && svc?.closeInput) {
      for (const key of staleKeys) void svc.closeInput(key);
    }
    const curTaskId =
      activeCanvas.kind === AGENT_SESSION_KIND || activeCanvas.kind === AGENT_CHANGES_KIND
        ? ((activeCanvas.data as { task?: string } | undefined)?.task ?? null)
        : null;
    if (!curTaskId || liveStoreTasks.has(curTaskId)) return;
    let alive = true;
    void Promise.resolve().then(() => {
      if (!alive) return;
      setActiveCanvas(HOME_INPUT);
      lastSeenActiveKeyRef.current = AGENT_HOME_KEY;
    });
    return () => {
      alive = false;
    };
  }, [activeCanvas.data, activeCanvas.kind, agentTabs, liveStoreLoaded, liveStoreTasks]);

  useEffect(() => {
    claimWorkbenchWindow();
  }, []);

  useEffect(() => {
    let alive = true;
    // 首次挂载刷新（若已有缓存则静默后台刷新）
    void Promise.resolve().then(() => {
      if (!alive) return;
      void refreshWorkbench({ silent: cachedWorkbenchSnapshot !== null });
      void refreshInspector();
    });
    const offSettings = onIdeEvent("settingsChanged", (e) => {
      if (!e.key || e.key.startsWith("mcpServer") || e.key.startsWith("agents")) void refreshInspector();
    });
    // 窗口重新聚焦做 60 秒节流 + 静默刷新，避免每次切回窗口都重新加载左侧文件夹
    const onFocus = () => {
      if (!alive) return;
      if (Date.now() - lastWorkbenchRefreshAt >= FOCUS_REFRESH_COOLDOWN_MS) {
        void refreshWorkbench({ silent: true });
      }
    };
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      offSettings();
      window.removeEventListener("focus", onFocus);
    };
  }, [project?.root, refreshInspector, refreshWorkbench]);

  useEffect(() => {
    if (!copiedHint) return;
    const timer = window.setTimeout(() => setCopiedHint(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedHint]);

  useEffect(() => {
    if (!folderNotice) return;
    const timer = window.setTimeout(() => setFolderNotice(null), 2800);
    return () => window.clearTimeout(timer);
  }, [folderNotice]);

  useEffect(() => {
    if (!justAddedPath) return;
    const timer = window.setTimeout(() => setJustAddedPath(null), 2400);
    return () => window.clearTimeout(timer);
  }, [justAddedPath]);

  /** 过滤掉被移除的项目以及已经作为某个主项目下属 linked worktree 存在的重复顶层目录 */
  const visibleProjects = useMemo(() => {
    const raw = snapshot?.projects ?? [];
    const hiddenSet = new Set(hiddenProjects);
    const linkedWorktreePaths = new Set<string>();
    for (const p of raw) {
      if (hiddenSet.has(normPath(p.path))) continue;
      for (const wt of p.worktrees) {
        if (!wt.main) linkedWorktreePaths.add(normPath(wt.path));
      }
    }
    return raw.filter((p) => {
      const k = normPath(p.path);
      return !hiddenSet.has(k) && !linkedWorktreePaths.has(k);
    });
  }, [hiddenProjects, snapshot]);

  // 同步当前工作台纳管的项目列表（含自定义分组、颜色标记与工作树层级）到共享状态，供「新任务」页树形搜索选择器使用
  useEffect(() => {
    const groupById = new Map(customGroups.map((g, idx) => [g.id, { name: g.name, order: idx }]));
    const mapped = visibleProjects.map((p) => {
      const pKey = normPath(p.path);
      const assignedId = groupAssignments[pKey] ?? null;
      const grp = assignedId ? groupById.get(assignedId) : undefined;
      return {
        path: p.path,
        name: p.name,
        branch: p.branch,
        groupId: grp ? assignedId : null,
        groupName: grp?.name ?? null,
        color: projectColors[pKey] ?? null,
        groupColor: assignedId ? (groupColors[assignedId] ?? null) : null,
        worktrees: p.worktrees.map((w) => ({
          path: w.path,
          name: w.name,
          branch: w.branch,
          main: w.main,
        })),
        _order: grp ? grp.order : Number.MAX_SAFE_INTEGER,
      };
    });
    mapped.sort((a, b) => a._order - b._order);
    useTangWorksMode.getState().setWorkbenchProjects(mapped.map(({ _order: _, ...rest }) => rest));
  }, [visibleProjects, customGroups, groupAssignments, projectColors, groupColors]);

  const archivedExtSet = useMemo(() => new Set(archivedExternalIds), [archivedExternalIds]);
  const deletedExtSet = useMemo(() => new Set(deletedExternalIds), [deletedExternalIds]);

  /** 合并工作台快照任务与实时 useAgents 任务（实时任务优先覆盖，新建/标题更新/状态变化零延迟同步） */
  const allTasks = useMemo(() => {
    const byId = new Map<string, AgentTask>();
    for (const t of snapshot?.tasks ?? []) byId.set(t.id, t);
    for (const t of liveStoreTasks.values()) byId.set(t.id, t);
    return Array.from(byId.values());
  }, [snapshot?.tasks, liveStoreTasks]);

  /**
   * 构建 Codeg 风格左侧文件夹树：
   * - 未归入自定义分组的文件夹直接平铺显示在「文件夹」根下，不再自动按父目录套假分组
   * - 仅用户手动创建的自定义分组展示为可折叠分组容器，支持拖拽归组与拖回根部取消分组
   * - 按需引入工作树：默认仅显示 `main [ root ]` + 已显式引入（pinned）+ 已有未归档会话的工作树
   */
  const { customGroupBuckets, ungroupedProjects } = useMemo(() => {
    const q = treeQuery.trim().toLowerCase();
    const tasks = allTasks;

    const tasksByPath = new Map<string, AgentTask[]>();
    for (const task of tasks) {
      if (!showArchivedSessions && task.status === "archived") continue;
      // 软删除会话默认不出现在活动树里，只有显式打开「显示已删除」后才展示以便恢复
      if (task.deletedMs != null && !showDeletedSessions) continue;
      const key = normPath(task.cwd || task.projectRoot);
      const list = tasksByPath.get(key) ?? [];
      list.push(task);
      tasksByPath.set(key, list);
    }

    type ProjectEntry = {
      project: WorkbenchProject;
      totalWorktrees: number;
      worktrees: Array<{ wt: WorkbenchWorktree; liveTasks: AgentTask[]; extSessions: ExternalSession[] }>;
    };
    type CustomGroupBucket = {
      id: string;
      name: string;
      entries: ProjectEntry[];
    };

    const customById = new Map(customGroups.map((g) => [g.id, g]));
    const buckets = new Map<string, CustomGroupBucket>();
    const ungrouped: ProjectEntry[] = [];

    for (const cg of customGroups) {
      buckets.set(cg.id, { id: cg.id, name: cg.name, entries: [] });
    }

    const dismissedWorktreeSet = new Set(dismissedWorktrees);

    for (const proj of visibleProjects) {
      const pKey = normPath(proj.path);
      const pinnedSet = new Set(pinnedWorktrees[pKey] ?? []);
      const assignedId = groupAssignments[pKey];
      const customGroup = assignedId ? customById.get(assignedId) : undefined;

      const matchedWorktrees: ProjectEntry["worktrees"] = [];
      const projectHit =
        !q || proj.name.toLowerCase().includes(q) || (customGroup?.name.toLowerCase().includes(q) ?? false);

      for (const wt of proj.worktrees) {
        const wtKey = normPath(wt.path);
        const liveTasks = tasks
          .filter(
            (t) =>
              (showArchivedSessions || t.status !== "archived") &&
              (showDeletedSessions || t.deletedMs == null) &&
              (normPath(t.cwd) === wtKey ||
                (wt.main && normPath(t.projectRoot) === wtKey && !tasksByPath.has(normPath(t.cwd)))),
          )
          .sort((a, b) => (b.updatedMs ?? b.createdMs ?? 0) - (a.updatedMs ?? a.createdMs ?? 0));

        const visibleExt = wt.externalSessions.filter((s) => {
          const extKey = `${s.provider}:${s.sessionId}`;
          if (deletedExtSet.has(extKey) && !showDeletedSessions) return false;
          return showArchivedSessions || !archivedExtSet.has(extKey);
        });

        // Codeg 按需工作树策略：未搜索时，非主工作树若被用户显式移除（dismissedWorktrees）则保持隐藏，
        // 即使下面还有历史会话也能正常移除；重新固定（pinWorktree）后才会再次展示。
        const hasSessions = liveTasks.length > 0 || visibleExt.length > 0;
        const isIntroduced = wt.main || pinnedSet.has(wtKey) || (hasSessions && !dismissedWorktreeSet.has(wtKey));
        if (!q && !isIntroduced) continue;

        const wtHit =
          projectHit ||
          (wt.branch ?? "").toLowerCase().includes(q) ||
          wt.name.toLowerCase().includes(q) ||
          wt.path.toLowerCase().includes(q);
        const filteredLive = wtHit
          ? liveTasks
          : liveTasks.filter((t) => t.title.toLowerCase().includes(q) || t.provider.toLowerCase().includes(q));
        const filteredExt = wtHit
          ? visibleExt
          : visibleExt.filter((s) => s.title.toLowerCase().includes(q) || s.provider.toLowerCase().includes(q));

        if (wtHit || filteredLive.length > 0 || filteredExt.length > 0) {
          matchedWorktrees.push({ wt, liveTasks: filteredLive, extSessions: filteredExt });
        }
      }

      if (matchedWorktrees.length > 0) {
        const entry: ProjectEntry = {
          project: proj,
          totalWorktrees: proj.worktrees.length,
          worktrees: matchedWorktrees,
        };
        if (customGroup) {
          buckets.get(customGroup.id)?.entries.push(entry);
        } else {
          ungrouped.push(entry);
        }
      }
    }

    // 按用户拖拽保存的 projectOrder 对各分组内及未分组的项目稳定排序
    const orderRank = new Map<string, number>();
    projectOrder.forEach((p, idx) => orderRank.set(normPath(p), idx));
    const sortEntries = (list: ProjectEntry[]) =>
      list
        .map((entry, idx) => ({ entry, idx, rank: orderRank.get(normPath(entry.project.path)) }))
        .sort((a, b) => {
          if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
          if (a.rank !== undefined) return -1;
          if (b.rank !== undefined) return 1;
          return a.idx - b.idx;
        })
        .map((x) => x.entry);

    const sortedBuckets = [...buckets.values()]
      .filter((b) => b.entries.length > 0 || !q)
      .map((b) => ({ ...b, entries: sortEntries(b.entries) }));

    return {
      customGroupBuckets: sortedBuckets,
      ungroupedProjects: sortEntries(ungrouped),
    };
  }, [
    allTasks,
    archivedExtSet,
    customGroups,
    deletedExtSet,
    dismissedWorktrees,
    groupAssignments,
    pinnedWorktrees,
    projectOrder,
    showArchivedSessions,
    showDeletedSessions,
    treeQuery,
    visibleProjects,
  ]);

  /** 「聊天」分区：仅展示未关联任何工作台项目/工作树的自由聊天会话（已归属项目树的会话不再重复出现在这里） */
  const liveChats = useMemo(() => {
    const q = treeQuery.trim().toLowerCase();
    const projectKeys = new Set<string>();
    for (const proj of visibleProjects) {
      projectKeys.add(normPath(proj.path));
      for (const wt of proj.worktrees) {
        projectKeys.add(normPath(wt.path));
      }
    }
    const list = allTasks
      .filter((t) => showArchivedSessions || t.status !== "archived")
      .filter((t) => showDeletedSessions || t.deletedMs == null)
      .filter((t) => {
        const cwdKey = normPath(t.cwd);
        const rootKey = normPath(t.projectRoot);
        return !projectKeys.has(cwdKey) && (!rootKey || !projectKeys.has(rootKey));
      })
      .filter((t) => !q || t.title.toLowerCase().includes(q) || t.provider.toLowerCase().includes(q))
      .sort((a, b) => {
        const ra = pinnedRankMap.get(`live:${a.id}`);
        const rb = pinnedRankMap.get(`live:${b.id}`);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined) return -1;
        if (rb !== undefined) return 1;
        return (b.updatedMs ?? 0) - (a.updatedMs ?? 0);
      });
    return !q && recentSessionLimit > 0 ? list.slice(0, recentSessionLimit) : list;
  }, [
    allTasks,
    pinnedRankMap,
    recentSessionLimit,
    showArchivedSessions,
    showDeletedSessions,
    treeQuery,
    visibleProjects,
  ]);

  /** 跨全部项目与 Worktree 汇总置顶会话与最近 N 条会话（置顶单独成顶级分区，不受最近条数上限截断） */
  const timelineData = useMemo(() => {
    const q = treeQuery.trim().toLowerCase();
    type RecentItem =
      | {
          kind: "live";
          key: string;
          title: string;
          provider: string;
          projectLabel: string;
          updatedMs: number;
          busy: boolean;
          archived: boolean;
          task: AgentTask;
        }
      | {
          kind: "external";
          key: string;
          extKey: string;
          title: string;
          provider: string;
          projectLabel: string;
          updatedMs: number;
          busy: boolean;
          archived: boolean;
          ext: ExternalSession;
          worktreeRoot: string;
        };
    const items: RecentItem[] = [];
    // 非搜索状态下，「最近」分区不将已有父会话的委派/提问子代理作为平级孤立项重复展示
    const allLiveIds = new Set(allTasks.map((t) => t.id));
    for (const task of allTasks) {
      const archived = task.status === "archived";
      if (!showArchivedSessions && archived) continue;
      if (task.deletedMs != null && !showDeletedSessions) continue;
      if (!q && task.parentTaskId && allLiveIds.has(task.parentTaskId)) continue;
      items.push({
        kind: "live",
        key: `live:${task.id}`,
        title: task.title,
        provider: task.provider,
        projectLabel: basename(task.cwd || task.projectRoot || ""),
        updatedMs: task.updatedMs ?? task.createdMs ?? 0,
        busy: task.status === "running" || task.status === "starting" || task.status === "needsInput",
        archived,
        task,
      });
    }
    for (const proj of visibleProjects) {
      for (const wt of proj.worktrees) {
        for (const ext of wt.externalSessions) {
          const extKey = `${ext.provider}:${ext.sessionId}`;
          if (deletedExtSet.has(extKey) && !showDeletedSessions) continue;
          const archived = archivedExtSet.has(extKey);
          if (!showArchivedSessions && archived) continue;
          items.push({
            kind: "external",
            key: `ext:${extKey}`,
            extKey,
            title: ext.title,
            provider: ext.provider,
            projectLabel: wt.branch ? `${proj.name}/${wt.branch}` : proj.name,
            updatedMs: ext.updatedMs ?? 0,
            busy: false,
            archived,
            ext,
            worktreeRoot: wt.path,
          });
        }
      }
    }
    const filtered = items.filter(
      (it) => !q || it.title.toLowerCase().includes(q) || it.projectLabel.toLowerCase().includes(q),
    );
    const pinned = filtered
      .filter((it) => pinnedRankMap.has(it.key))
      .sort((a, b) => (pinnedRankMap.get(a.key) ?? 0) - (pinnedRankMap.get(b.key) ?? 0));
    const recentSorted = [...filtered].sort((a, b) => b.updatedMs - a.updatedMs);
    const recent = !q && recentSessionLimit > 0 ? recentSorted.slice(0, recentSessionLimit) : recentSorted;
    return { pinned, recent };
  }, [
    allTasks,
    archivedExtSet,
    deletedExtSet,
    pinnedRankMap,
    recentSessionLimit,
    showArchivedSessions,
    showDeletedSessions,
    treeQuery,
    visibleProjects,
  ]);

  const pinnedTimeline = timelineData.pinned;
  const recentTimeline = timelineData.recent;

  /** 按 Codeg 时间段分组的「最近」时间线（置顶已提升为独立顶级分区，不再混在最近里面） */
  const recentTimeGroups = useMemo(() => {
    const order: TimeBucketKey[] = ["inProgress", "today", "yesterday", "last7Days", "last30Days", "older"];
    const map = new Map<TimeBucketKey, typeof recentTimeline>();
    for (const item of recentTimeline) {
      const b: TimeBucketKey = classifyTimeBucket(item.updatedMs, item.busy, nowAnchorMs);
      const arr = map.get(b) ?? [];
      arr.push(item);
      map.set(b, arr);
    }
    return order.filter((k) => (map.get(k)?.length ?? 0) > 0).map((k) => ({ key: k, items: map.get(k)! }));
  }, [nowAnchorMs, recentTimeline]);

  /** 当前活跃会话上下文（所属项目、所属工作树、分支） */
  const activeTaskId =
    activeCanvas.kind === AGENT_SESSION_KIND || activeCanvas.kind === AGENT_CHANGES_KIND
      ? ((activeCanvas.data as { task?: string } | undefined)?.task ?? null)
      : null;

  const activeTask = useMemo(() => {
    if (!activeTaskId) return null;
    return allTasks.find((t) => t.id === activeTaskId) ?? null;
  }, [activeTaskId, allTasks]);

  // 当前正在查看的会话若仍带未读标记（例如刚完成回复或从跨项目快照切入），立即同步 store 与后端标为已读
  useEffect(() => {
    if (!activeTaskId || !activeTask?.unread) return;
    setTasksUnread([activeTaskId], false);
    if (isTauri()) {
      void commands
        .agentMarkRead?.(activeTaskId)
        ?.then(() => {
          setSnapshot((prev) => {
            if (!prev || !prev.tasks.some((t) => t.id === activeTaskId && t.unread)) return prev;
            const next: WorkbenchSnapshot = {
              ...prev,
              tasks: prev.tasks.map((t) => (t.id === activeTaskId ? { ...t, unread: false } : t)),
            };
            writeWorkbenchCache(next);
            return next;
          });
        })
        .catch(() => {});
    }
  }, [activeTaskId, activeTask?.unread]);

  // 在工作台切换到任意会话查看时，立即将其标记为已读/已审查，同步从桌宠「智能体动态」清除
  useEffect(() => {
    if (!activeTaskId) return;
    setTasksUnread([activeTaskId], false);
  }, [activeTaskId]);

  /**
   * 「定位到当前所选」：把活动会话所在的分组 / 项目 / 工作树全部展开、清空过滤，
   * 再由下面的 effect 滚动到对应行并短暂高亮，解决长列表里找不到当前会话的问题。
   */
  const locateActiveSession = () => {
    if (!activeTask) return;
    const taskRoot = normPath(activeTask.cwd || activeTask.projectRoot);
    const projectRootKey = normPath(activeTask.projectRoot);
    let owner: WorkbenchProject | null = null;
    let wtPath: string | null = null;
    for (const p of visibleProjects) {
      const wt =
        p.worktrees.find((w) => normPath(w.path) === taskRoot) ??
        p.worktrees.find((w) => normPath(w.path) === projectRootKey) ??
        (normPath(p.path) === projectRootKey ? (p.worktrees.find((w) => w.main) ?? p.worktrees[0]) : undefined);
      if (wt) {
        owner = p;
        wtPath = wt.path;
        break;
      }
    }
    // 被过滤掉的归档 / 软删除会话先临时显示出来，否则滚动目标根本不在 DOM 里
    if (activeTask.status === "archived" && !showArchivedSessions) setShowArchivedSessions(true);
    if (activeTask.deletedMs != null && !showDeletedSessions) setShowDeletedSessions(true);
    setTreeQuery("");
    setSectionsOpen((s) => ({ ...s, folders: true, chats: true, recent: true }));
    const gid = owner ? groupAssignments[normPath(owner.path)] : undefined;
    setCollapsed((prev) => {
      const next = { ...prev };
      if (gid) next[`g:${gid}`] = false;
      if (owner) next[`p:${owner.path}`] = false;
      if (wtPath) next[`w:${wtPath}`] = false;
      return next;
    });
    // 工作树展开后不受「最近 N 条」截断影响，目标行一定会渲染
    if (wtPath) setExpandedWorktrees((prev) => ({ ...prev, [`w:${wtPath}`]: true }));
    if (activeTask.parentTaskId) {
      setExpandedParents((prev) => ({ ...prev, [activeTask.parentTaskId!]: true }));
    }
    setLocateRowId(activeTask.id);
  };

  useEffect(() => {
    if (!locateRowId) return;
    const rows = gridRef.current?.querySelectorAll<HTMLElement>("[data-session-row]") ?? [];
    const row = Array.from(rows).find((el) => el.getAttribute("data-session-row") === locateRowId);
    if (!row) {
      setLocateRowId(null);
      return;
    }
    row.scrollIntoView({ block: "center", behavior: "smooth" });
    setLocateFlashId(locateRowId);
    setLocateRowId(null);
  }, [locateRowId]);

  // 高亮 1.8 秒后淡出，避免长期污染会话行状态
  useEffect(() => {
    if (!locateFlashId) return;
    const timer = window.setTimeout(() => setLocateFlashId(null), 1800);
    return () => window.clearTimeout(timer);
  }, [locateFlashId]);

  // 订阅当前活跃会话的实时条目，传给右侧 Codeg 1:1 复刻的「会话详情」面板（计划任务 + 消息导航）
  const activeTaskEntries = useAgents((s) => (activeTaskId ? s.entries.get(activeTaskId) : undefined));

  const isFilePreviewCanvas =
    !isWorkbenchCanvasKind(activeCanvas.kind) &&
    activeCanvas.key !== CODEG_AGENTS_KEY &&
    activeCanvas.key !== IMPORT_SESSIONS_KEY;

  // 当正在中央画布预览文件时，根据文件路径最长前缀反查它所属的项目或 Worktree 根目录
  const activeFileWorkspacePath = useMemo(() => {
    const filePath = isFilePreviewCanvas ? activeCanvas.path : undefined;
    if (!filePath) return null;
    let best: string | null = null;
    for (const p of visibleProjects) {
      for (const wt of p.worktrees) {
        if (isPathInsideOrEqual(filePath, wt.path) && (!best || wt.path.length > best.length)) {
          best = wt.path;
        }
      }
      if (isPathInsideOrEqual(filePath, p.path) && (!best || p.path.length > best.length)) {
        best = p.path;
      }
    }
    return best;
  }, [activeCanvas.path, isFilePreviewCanvas, visibleProjects]);

  const activeWorkspacePath =
    activeTask?.cwd || activeTask?.projectRoot || activeFileWorkspacePath || targetProjectRoot || project?.root || "";

  // 同步当前工作台可见画布到 agents store，确保右侧项目树「发送给 Agent」能精准投递到新建会话页或当前活跃会话
  useEffect(() => {
    const key = activeCanvas.kind === AGENT_HOME_KIND ? HOME : (activeTaskId ?? HOME);
    setActiveWorkbenchComposer(key);
    return () => setActiveWorkbenchComposer(null);
  }, [activeCanvas.kind, activeTaskId]);

  useEffect(() => {
    let alive = true;
    let changesTimer: number | null = null;
    let snapTimer: number | null = null;
    const syncChanges = () => {
      void fetchWorkspaceChanges(activeWorkspacePath).then((list) => {
        if (alive) setChanges(list);
      });
    };
    const scheduleChanges = () => {
      if (changesTimer !== null) window.clearTimeout(changesTimer);
      changesTimer = window.setTimeout(() => {
        changesTimer = null;
        if (alive) syncChanges();
      }, 450);
    };
    const scheduleWorkbenchRefresh = () => {
      if (snapTimer !== null) window.clearTimeout(snapTimer);
      snapTimer = window.setTimeout(() => {
        snapTimer = null;
        if (alive) void refreshWorkbench({ silent: true });
      }, 1200);
    };
    syncChanges();
    // 对高频 vcsChanged 事件做防抖合并，避免 Agent 连续写文件/执行 Git 命令时并发刷爆快照导致界面卡顿或未响应
    const offVcs = onIdeEvent("vcsChanged", () => {
      scheduleChanges();
      scheduleWorkbenchRefresh();
    });
    window.addEventListener("focus", scheduleChanges);
    return () => {
      alive = false;
      if (changesTimer !== null) window.clearTimeout(changesTimer);
      if (snapTimer !== null) window.clearTimeout(snapTimer);
      offVcs();
      window.removeEventListener("focus", scheduleChanges);
    };
  }, [activeWorkspacePath, fetchWorkspaceChanges, refreshWorkbench]);

  /** 当前会话/新建画布是否处于无项目「自由聊天」模式 */
  const isStandaloneChat =
    isStandaloneChatPath(activeWorkspacePath, standaloneChatRoot) || (!activeWorkspacePath && !!standaloneChatRoot);

  /** 根据 activeWorkspacePath 反查它所属的主项目（用于面包屑的「切换分支 / 引入或新建工作树」弹层） */
  const activeOwnerProject = useMemo(() => {
    const k = normPath(activeWorkspacePath);
    if (!k) return visibleProjects[0] ?? null;
    for (const p of visibleProjects) {
      if (normPath(p.path) === k || p.worktrees.some((w) => normPath(w.path) === k)) {
        return p;
      }
    }
    return visibleProjects[0] ?? null;
  }, [activeWorkspacePath, visibleProjects]);

  const activeWorktreeObj = useMemo(() => {
    const k = normPath(activeWorkspacePath);
    return (
      activeOwnerProject?.worktrees.find((w) => normPath(w.path) === k) ?? activeOwnerProject?.worktrees[0] ?? null
    );
  }, [activeOwnerProject, activeWorkspacePath]);

  // 优先读取当前工作树实时 Git 分支，避免切换分支后仍停留在会话创建时的历史快照 `activeTask.branch`
  const activeWorkspaceBranch =
    activeWorktreeObj?.branch ||
    activeOwnerProject?.branch ||
    activeTask?.branch ||
    activeTask?.base ||
    targetBranch ||
    "";
  const activeProjectName =
    activeOwnerProject?.name ?? (activeWorkspacePath ? basename(activeWorkspacePath) : "TangWorks");

  // 根据文件路径最长前缀反查其在工作台项目树中归属的工作树或主项目（用于从子目录/Diff/文件标签准确反推编辑器项目根）
  const resolveRegisteredWorkspace = useCallback(
    (candidatePath: string | null | undefined): { root: string; branch: string | null } | null => {
      if (!candidatePath?.trim()) return null;
      let best: { root: string; branch: string | null } | null = null;
      for (const p of visibleProjects) {
        for (const wt of p.worktrees) {
          if (isPathInsideOrEqual(candidatePath, wt.path) && (!best || wt.path.length > best.root.length)) {
            best = { root: wt.path, branch: wt.branch ?? p.branch ?? null };
          }
        }
        if (isPathInsideOrEqual(candidatePath, p.path) && (!best || p.path.length > best.root.length)) {
          best = { root: p.path, branch: p.branch ?? null };
        }
      }
      return best;
    },
    [visibleProjects],
  );

  // 实时把当前激活画布（启动恢复标签、切换标签、关闭回退标签、异步快照补齐或文件预览标签）所属项目同步到全局 targetProjectRoot；
  // 处于「新任务」页（AGENT_HOME_KIND）或总览/导入页时保留用户在 HomeEditor 中的手动选择，不强行覆盖
  const resolvedCanvasWorkspace = useMemo(() => {
    if (
      activeCanvas.kind === AGENT_HOME_KIND ||
      activeCanvas.kind === AGENT_AUTOMATIONS_KIND ||
      activeCanvas.key === CODEG_AGENTS_KEY ||
      activeCanvas.key === IMPORT_SESSIONS_KEY
    ) {
      return null;
    }
    if (activeTask) {
      const rawPath = activeTask.cwd || activeTask.projectRoot || null;
      if (!rawPath) return null;
      if (isStandaloneChatPath(rawPath, standaloneChatRoot)) {
        return { root: rawPath, branch: null };
      }
      const registered =
        resolveRegisteredWorkspace(activeTask.cwd) ?? resolveRegisteredWorkspace(activeTask.projectRoot);
      return {
        root: registered?.root ?? rawPath,
        branch: registered?.branch || activeTask.branch || activeTask.base || null,
      };
    }
    if (activeFileWorkspacePath) {
      const registered = resolveRegisteredWorkspace(activeFileWorkspacePath);
      return {
        root: activeFileWorkspacePath,
        branch: registered?.branch ?? null,
      };
    }
    return null;
  }, [
    activeCanvas.key,
    activeCanvas.kind,
    activeFileWorkspacePath,
    activeTask,
    resolveRegisteredWorkspace,
    standaloneChatRoot,
  ]);

  useEffect(() => {
    if (!resolvedCanvasWorkspace) return;
    if (
      normPath(targetProjectRoot) === normPath(resolvedCanvasWorkspace.root) &&
      (targetBranch ?? null) === (resolvedCanvasWorkspace.branch ?? null)
    ) {
      return;
    }
    setTargetWorkspace(resolvedCanvasWorkspace.root, resolvedCanvasWorkspace.branch);
  }, [resolvedCanvasWorkspace, setTargetWorkspace, targetBranch, targetProjectRoot]);

  const totalSessionsCount = useMemo(() => {
    const live = allTasks.filter((t) => t.status !== "archived").length;
    return live + (snapshot?.totalExternalSessions ?? 0);
  }, [allTasks, snapshot?.totalExternalSessions]);

  const mcpDisabledSet = useMemo(() => new Set(mcpDisabledTools), [mcpDisabledTools]);

  const groupedMcpTools = useMemo(
    () => groupMcpTools(mcpTools?.tools ?? [], mcpDisabledSet, mcpFilter),
    [mcpTools, mcpDisabledSet, mcpFilter],
  );

  const enabledMcpToolsCount = useMemo(
    () => (mcpTools?.tools ?? []).filter((t) => !mcpDisabledSet.has(t.name)).length,
    [mcpTools, mcpDisabledSet],
  );

  // 监听 HomeEditor 底部栏切换分支等跨组件变更，静默刷新工作台快照保持三处同步
  useEffect(() => {
    if (workbenchRevision > 0) {
      queueMicrotask(() => {
        void refreshWorkbench({ silent: true });
      });
    }
  }, [workbenchRevision, refreshWorkbench]);

  // 打开分支/工作树切换弹层时使用跨项目命令拉取当前工作区的全部分支（本地 + 远程）
  useEffect(() => {
    if (!wtMenuOpen || !activeOwnerProject) return;
    let alive = true;
    const targetPath = activeWorkspacePath || activeOwnerProject.path;
    const loadBranches = async () => {
      try {
        const info = await call(commands.workbenchGitBranches(targetPath));
        if (!alive) return;
        setProjectBranches(info.branches);
        setNewWtBase((prev) => prev || info.current || activeWorkspaceBranch || info.branches[0]?.name || "main");
        return;
      } catch {
        // 旧版二进制降级回退到主窗口 VCS 查询
      }
      const repoArg = normPath(activeOwnerProject.path) === normPath(project?.root) ? null : activeOwnerProject.path;
      try {
        const list = await call(commands.vcsBranches(repoArg));
        if (!alive) return;
        setProjectBranches(list);
        setNewWtBase((prev) => prev || activeWorkspaceBranch || list[0]?.name || "main");
      } catch {
        if (alive) setProjectBranches([]);
      }
    };
    void loadBranches();
    return () => {
      alive = false;
    };
  }, [activeOwnerProject, activeWorkspacePath, activeWorkspaceBranch, project?.root, wtMenuOpen]);

  const toggleCollapse = (key: string) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  /** 在指定项目或 Worktree 发起 Chat 新会话 */
  const startNewSessionAt = (rootPath: string | null, branch: string | null = null, ownerProjectPath?: string) => {
    if (ownerProjectPath && rootPath && normPath(ownerProjectPath) !== normPath(rootPath)) {
      pinWorktree(ownerProjectPath, rootPath);
    }
    setTargetWorkspace(rootPath, branch);
    setActiveCanvas(HOME_INPUT);
    lastSeenActiveKeyRef.current = AGENT_HOME_KEY;
  };

  /** 在会话面包屑里切换到已有工作树（自动引入到左侧） */
  const switchToExistingWorktree = (ownerProj: WorkbenchProject, wt: WorkbenchWorktree) => {
    pinWorktree(ownerProj.path, wt.path);
    setTargetWorkspace(wt.path, wt.branch);
    setWtMenuOpen(false);
    setWtMenuQuery("");
    setActiveCanvas(HOME_INPUT);
    lastSeenActiveKeyRef.current = AGENT_HOME_KEY;
  };

  /** 在当前工作区直接切换到已有本地/远程分支（参照 Codeg BranchDropdown） */
  const handleCheckoutExistingBranch = async (branch: Branch) => {
    if (!activeOwnerProject) return;
    const targetPath = activeWorkspacePath || activeOwnerProject.path;
    const localName = localBranchName(branch.name, branch.remote);
    // 分支已被某个工作树占用时 Git 不允许再次 checkout；直接切到那个工作树，
    // 与新任务页底部的分支选择器保持同一行为。
    const existing = worktreeHoldingBranch([activeOwnerProject], targetPath, localName);
    if (existing) {
      if (normWorkspacePath(existing.path) !== normWorkspacePath(targetPath)) {
        switchToExistingWorktree(activeOwnerProject, existing);
      } else {
        setWtMenuOpen(false);
        setWtMenuQuery("");
      }
      return;
    }
    setSwitchingBranchName(branch.name);
    setWtError(null);
    try {
      const next = await call(commands.workbenchGitCheckout(targetPath, branch.name, false, null));
      writeWorkbenchCache(next);
      setSnapshot(next);
      setTargetWorkspace(targetPath, localName);
      bumpWorkbenchRevision();
      setWtMenuOpen(false);
      setWtMenuQuery("");
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setSwitchingBranchName(null);
    }
  };

  /** 直接通过 Git Worktree 打开已有分支（不新建分支；若已有工作树检出该分支则直接切换并引入侧栏） */
  const handleOpenBranchInWorktree = async (branch: { name: string; remote: boolean }) => {
    if (!activeOwnerProject) return;
    const targetPath = activeWorkspacePath || activeOwnerProject.path;
    const localName = localBranchName(branch.name, branch.remote);
    const existing = worktreeHoldingBranch([activeOwnerProject], targetPath, localName);
    if (existing) {
      switchToExistingWorktree(activeOwnerProject, existing);
      return;
    }
    setSwitchingBranchName(branch.name);
    setWtError(null);
    try {
      const parent = dirname(activeOwnerProject.path);
      const slug = slugBranch(localName) || fallbackWorktreeSlug();
      const sep = activeOwnerProject.path.includes("\\") ? "\\" : "/";
      const targetDir = `${parent}${sep}${activeOwnerProject.name}-${slug}`;
      const hasLocalBranch = projectBranches.some((b) => !b.remote && b.name === localName);
      // 本地已有该分支时直接 `git worktree add <dir> <localName>`（不建新分支）；仅远程分支且本地尚无同名分支时创建同名跟踪分支
      const commitish = hasLocalBranch ? localName : branch.name;
      const newBranch = branch.remote && !hasLocalBranch ? localName : null;
      const next = await call(
        commands.workbenchGitCreateWorktree(activeOwnerProject.path, targetDir, commitish, newBranch),
      );
      writeWorkbenchCache(next);
      setSnapshot(next);
      pinWorktree(activeOwnerProject.path, targetDir);
      setTargetWorkspace(targetDir, localName);
      bumpWorkbenchRevision();
      setWtMenuOpen(false);
      setWtMenuQuery("");
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setSwitchingBranchName(null);
    }
  };

  /** 从某个分支快速预填「基于此分支新建分支 / 新建工作树」 */
  const prefillCreateFromBranch = (branchName: string, mode: "branch" | "worktree") => {
    setWtCreateMode(mode);
    setNewWtBase(branchName);
    setWtError(null);
    queueMicrotask(() => newWtInputRef.current?.focus());
  };

  /** 在会话面包屑里「基于指定分支新建并切换分支」或「新建/直接打开 Git Worktree 并引入左侧」 */
  const handleCreateBranchOrWorktree = async () => {
    if (!activeOwnerProject) return;
    const branch = newWtBranch.trim();
    if (wtCreateMode === "branch" && !branch) return;
    setCreatingWt(true);
    setWtError(null);
    const base = newWtBase.trim() || activeWorkspaceBranch || "HEAD";
    try {
      if (wtCreateMode === "branch") {
        const targetPath = activeWorkspacePath || activeOwnerProject.path;
        const next = await call(commands.workbenchGitCheckout(targetPath, branch, true, base));
        writeWorkbenchCache(next);
        setSnapshot(next);
        setTargetWorkspace(targetPath, branch);
        bumpWorkbenchRevision();
        setNewWtBranch("");
        setWtMenuOpen(false);
      } else if (!branch) {
        // 留空新分支名时，直接通过工作树打开所选基准分支（不额外创建新分支）
        const matchedBranch = projectBranches.find((b) => b.name === base);
        await handleOpenBranchInWorktree(matchedBranch ?? { name: base, remote: false });
      } else {
        const parent = dirname(activeOwnerProject.path);
        const slug = slugBranch(branch) || fallbackWorktreeSlug();
        const sep = activeOwnerProject.path.includes("\\") ? "\\" : "/";
        const targetDir = `${parent}${sep}${activeOwnerProject.name}-${slug}`;
        const next = await call(commands.workbenchGitCreateWorktree(activeOwnerProject.path, targetDir, base, branch));
        writeWorkbenchCache(next);
        setSnapshot(next);
        pinWorktree(activeOwnerProject.path, targetDir);
        setTargetWorkspace(targetDir, branch);
        bumpWorkbenchRevision();
        setNewWtBranch("");
        setWtMenuOpen(false);
      }
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreatingWt(false);
    }
  };

  const openLiveTask = async (task: AgentTask) => {
    setSessionError(null);
    // 侧栏为性能只保留树相关快照：打开前取 store 里的最新任务，避免把旧 usage / 配置带回编辑器。
    const current = useAgents.getState().tasks.get(task.id) ?? task;
    localTasksRef.current.set(current.id, current);
    // 先把任务同步注入 OpenIDEA 原生 useAgents store，确保 SessionEditor 立即渲染完整对话历史而非空状态
    await executeAction("agents.adoptTask", { task: current });
    if (current.unread) {
      setTasksUnread([current.id], false);
      if (isTauri()) void commands.agentMarkRead?.(current.id)?.catch(() => {});
      setSnapshot((prev) => {
        if (!prev || !prev.tasks.some((t) => t.id === current.id && t.unread)) return prev;
        const next: WorkbenchSnapshot = {
          ...prev,
          tasks: prev.tasks.map((t) => (t.id === current.id ? { ...t, unread: false } : t)),
        };
        writeWorkbenchCache(next);
        return next;
      });
    }
    if (current.cwd || current.projectRoot) {
      setTargetWorkspace(current.cwd || current.projectRoot || null, current.branch || current.base || null);
    }
    const input: EditorInput = {
      kind: AGENT_SESSION_KIND,
      key: `agent:${current.id}`,
      data: { task: current.id, title: current.title },
    };
    setActiveCanvas(input);
    lastSeenActiveKeyRef.current = input.key;
    void maybeEditorService()?.openInput(input, { focus: true });
  };

  // 响应桌面宠物、自动化及消息内会话 ID 点击发出的跨组件切换事件，直接打开目标原会话
  const openLiveTaskRef = useRef(openLiveTask);
  const allTasksRef = useRef(allTasks);
  useEffect(() => {
    openLiveTaskRef.current = openLiveTask;
    allTasksRef.current = allTasks;
    // 将工作台全量会话同步到轻量索引，确保跨项目粘贴会话 ID 时也能识别并一键打开原会话
    registerKnownSessions(allTasks);
  });
  useEffect(() => {
    const matchTaskByIdOrPrefix = (list: readonly AgentTask[], rawId: string): AgentTask | undefined => {
      const lower = rawId.toLowerCase();
      const exact = list.find((t) => t.id === rawId || t.id.toLowerCase() === lower);
      if (exact) return exact;
      if (lower.length >= 8) {
        const matches = list.filter((t) => t.id.toLowerCase().startsWith(lower));
        if (matches.length === 1) return matches[0];
      }
      return undefined;
    };
    const onFocusTask = (ev: Event) => {
      const taskId = (ev as CustomEvent<{ taskId?: string }>).detail?.taskId?.trim();
      if (!taskId) return;
      // 标记由工作台接管打开，避免外部兜底逻辑重复触发
      ev.preventDefault();
      const findTask = () =>
        matchTaskByIdOrPrefix(allTasksRef.current, taskId) ??
        useAgents.getState().tasks.get(taskId) ??
        localTasksRef.current.get(taskId);
      const target = findTask();
      if (target) {
        void openLiveTaskRef.current(target);
        return;
      }
      // 自动化刚触发或跨项目的新会话可能还没到达前端订阅事件，先主动拉一次工作台快照再打开详情
      void call(commands.workbenchSnapshot())
        .then((snap) => {
          registerKnownSessions(snap.tasks);
          const found = matchTaskByIdOrPrefix(snap.tasks, taskId);
          if (found) void openLiveTaskRef.current(found);
        })
        .catch(() => {});
    };
    window.addEventListener("tangworks:focus-task", onFocusTask);
    return () => window.removeEventListener("tangworks:focus-task", onFocusTask);
  }, []);

  /**
   * Makes an imported task's folder visible: a top-level project is unhidden, and a linked
   * worktree is introduced again (importing a session is an explicit request to see it, even
   * after the user removed that worktree from the sidebar).
   */
  const revealWorkspace = useCallback(
    (root: string | null | undefined, projects: WorkbenchProject[] = snapshot?.projects ?? []) => {
      if (!root) return;
      const key = normPath(root);
      for (const project of projects) {
        if (normPath(project.path) === key) {
          unhideProject(project.path);
          return;
        }
        const worktree = project.worktrees.find((wt) => normPath(wt.path) === key);
        if (worktree) {
          unhideProject(project.path);
          pinWorktree(project.path, worktree.path);
          return;
        }
      }
    },
    [snapshot?.projects, unhideProject, pinWorktree],
  );

  const handleImportExternal = async (ext: ExternalSession, worktreeRoot: string) => {
    const key = `${ext.provider}:${ext.sessionId}`;
    setImportingId(key);
    setSessionError(null);
    try {
      // 1. 优先复用已导入的实时任务，避免重复导入
      const existing = (snapshot?.tasks ?? []).find(
        (t) =>
          t.provider === ext.provider &&
          (t.id === ext.sessionId ||
            (t.title === ext.title && normPath(t.cwd || t.projectRoot) === normPath(worktreeRoot))),
      );
      if (existing) {
        revealWorkspace(existing.cwd || existing.projectRoot);
        await openLiveTask(existing);
        return;
      }

      // 2. 优先走多项目工作台导入命令；若当前运行的仍是旧版二进制，自动回退到原生 agentImportSession
      let task: AgentTask;
      try {
        task = await call(commands.workbenchImportSession(ext.provider, ext.sessionId, worktreeRoot));
      } catch {
        task = await call(commands.agentImportSession(ext.provider, ext.sessionId));
        // Older binaries lack `workbench_import_session`; still bring the chat's folder into
        // the sidebar so the imported task is not orphaned outside every project.
        await call(commands.workbenchAddFolder(worktreeRoot)).catch(() => undefined);
      }

      localTasksRef.current.set(task.id, task);
      // Refresh first: revealing a folder that the snapshot does not know yet is a no-op.
      const fresh = await refreshWorkbench({ silent: true });
      revealWorkspace(task.cwd || task.projectRoot, fresh?.projects);
      await executeAction("agents.adoptTask", { task, provider: ext.provider, sessionId: ext.sessionId });
      await openLiveTask(task);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSessionError(msg);
      console.warn("import external session failed", err);
    } finally {
      setImportingId(null);
    }
  };

  /**
   * `⌘K` 搜索结果打开逻辑：
   *  - 命中实时任务：软删除的会话先恢复再聚焦，避免打开一个「已消失」的标签；
   *  - 命中外部历史会话：交给常规导入流程（先尝试工作台导入，失败退回原生导入）。
   */
  const openSearchHit = async (hit: SessionSearchHit) => {
    const live = allTasks.find((t) => t.id === hit.sessionId) ?? useAgents.getState().tasks.get(hit.sessionId) ?? null;
    if (live) {
      if (hit.deletedMs != null) {
        try {
          const restored = await call(commands.agentRestoreTask(live.id));
          useAgents.setState((s) => ({ tasks: new Map(s.tasks).set(restored.id, restored) }));
          await openLiveTask(restored);
        } catch (err) {
          console.warn("restore session before open failed", err);
          await openLiveTask(live);
        }
        return;
      }
      await openLiveTask(live);
      return;
    }
    if (hit.isLive) {
      // The task belongs to another open/headless project and is not in this window's store.
      // Treating its UUID as an external session id would import nothing.
      try {
        const restored = await call(commands.agentRestoreTask(hit.sessionId));
        useAgents.setState((s) => ({ tasks: new Map(s.tasks).set(restored.id, restored) }));
        await openLiveTask(restored);
      } catch (err) {
        console.warn("restore live search hit failed", err);
      }
      return;
    }
    const root = hit.cwd ?? targetProjectRoot ?? project?.root ?? snapshot?.chatRoot ?? "";
    if (!root) return;
    await handleImportExternal(
      {
        provider: hit.provider,
        sessionId: hit.sessionId,
        title: hit.title,
        cwd: hit.cwd ?? null,
        updatedMs: hit.updatedMs,
        inUse: false,
      },
      root,
    );
  };

  const closeAgentTab = useCallback(
    async (key: string) => {
      if (key === AGENT_HOME_KEY || key === CODEG_AGENTS_KEY || key === IMPORT_SESSIONS_KEY) {
        setActiveCanvas((prev) => {
          if (prev.key !== key) return prev;
          const fallback = agentTabs[0]?.input ?? HOME_INPUT;
          lastSeenActiveKeyRef.current = fallback.key;
          if (fallback.key !== AGENT_HOME_KEY) {
            void maybeEditorService()?.openInput(fallback, { focus: true });
          }
          return fallback;
        });
        return;
      }
      const closed = await maybeEditorService()?.closeInput?.(key);
      if (closed === false) return;
      removeWorkbenchFileKeys([key]);
      if (previewKeyRef.current === key) {
        previewKeyRef.current = null;
        setPreviewKeyState(null);
      }
      setActiveCanvas((prev) => {
        if (prev.key !== key) return prev;
        const remaining = agentTabs.filter((t) => t.input.key !== key);
        const fallback = remaining[0]?.input ?? HOME_INPUT;
        lastSeenActiveKeyRef.current = fallback.key;
        return fallback;
      });
      syncTabsFromEditor();
    },
    [agentTabs, removeWorkbenchFileKeys, syncTabsFromEditor],
  );

  const closeAgentTabs = useCallback(
    async (keys: string[]) => {
      const svc = maybeEditorService();
      const closedKeys: string[] = [];
      if (svc?.closeInput) {
        const results = await Promise.all(keys.map(async (k) => ((await svc.closeInput!(k)) === false ? null : k)));
        for (const k of results) {
          if (k) closedKeys.push(k);
        }
      } else {
        closedKeys.push(...keys);
      }
      if (closedKeys.length === 0) return;
      const closedSet = new Set(closedKeys);
      removeWorkbenchFileKeys(closedKeys);
      if (previewKeyRef.current && closedSet.has(previewKeyRef.current)) {
        previewKeyRef.current = null;
        setPreviewKeyState(null);
      }
      setActiveCanvas((prev) => {
        if (!closedSet.has(prev.key)) return prev;
        const remaining = agentTabs.filter((t) => !closedSet.has(t.input.key));
        const fallback = remaining[0]?.input ?? HOME_INPUT;
        lastSeenActiveKeyRef.current = fallback.key;
        return fallback;
      });
      syncTabsFromEditor();
    },
    [agentTabs, removeWorkbenchFileKeys, syncTabsFromEditor],
  );

  /** 归档实时会话（调用后端 agentArchive 并记录归档时间戳，参考 Codeg 归档体验） */
  const handleArchiveLiveTask = useCallback(
    async (task: AgentTask) => {
      try {
        await call(commands.agentArchive(task.id));
        markLiveArchived(task.id, true);
        closeAgentTab(`agent:${task.id}`);
        localTasksRef.current.set(task.id, { ...task, status: "archived" });
        setSnapshot((prev) => {
          if (!prev) return prev;
          const next = {
            ...prev,
            tasks: prev.tasks.map((t) => (t.id === task.id ? { ...t, status: "archived" as const } : t)),
          };
          writeWorkbenchCache(next);
          return next;
        });
      } catch (err) {
        setSessionError(err instanceof Error ? err.message : String(err));
      }
    },
    [closeAgentTab, markLiveArchived],
  );

  /** 取消归档实时会话并恢复到左侧活跃列表 */
  const handleUnarchiveLiveTask = useCallback(
    async (task: AgentTask) => {
      try {
        await call(commands.agentUnarchive(task.id));
        markLiveArchived(task.id, false);
        const restored: AgentTask = { ...task, status: "ready" };
        localTasksRef.current.set(restored.id, restored);
        setSnapshot((prev) => {
          if (!prev) return prev;
          const next: WorkbenchSnapshot = {
            ...prev,
            tasks: prev.tasks.map((t) => (t.id === restored.id ? restored : t)),
          };
          writeWorkbenchCache(next);
          return next;
        });
      } catch (err) {
        setSessionError(err instanceof Error ? err.message : String(err));
      }
    },
    [markLiveArchived],
  );

  /** 删除已归档实时会话（强制校验必须先归档才能删除） */
  const handleDeleteArchivedLiveTask = useCallback(
    async (task: AgentTask) => {
      if (task.status !== "archived") return;
      try {
        await call(commands.agentDelete(task.id, false));
        markLiveArchived(task.id, false);
        closeAgentTab(`agent:${task.id}`);
        localTasksRef.current.delete(task.id);
        setSnapshot((prev) => {
          if (!prev) return prev;
          const next: WorkbenchSnapshot = {
            ...prev,
            tasks: prev.tasks.filter((t) => t.id !== task.id),
          };
          writeWorkbenchCache(next);
          return next;
        });
      } catch (err) {
        setSessionError(err instanceof Error ? err.message : String(err));
      }
    },
    [closeAgentTab, markLiveArchived],
  );

  const handleArchiveExternal = useCallback(
    (ext: ExternalSession) => {
      archiveExternal(`${ext.provider}:${ext.sessionId}`);
    },
    [archiveExternal],
  );

  const handleUnarchiveExternal = useCallback(
    (extKey: string) => {
      unarchiveExternal(extKey);
    },
    [unarchiveExternal],
  );

  /** 删除已归档的外部历史会话（强制校验必须先归档才能删除） */
  const handleDeleteArchivedExternal = useCallback(
    (extKey: string) => {
      if (!archivedExtSet.has(extKey)) return;
      deleteArchivedExternal(extKey);
    },
    [archivedExtSet, deleteArchivedExternal],
  );

  const openRenameTask = useCallback((task: AgentTask) => {
    setRenameTarget(task);
    setRenameValue(task.title);
  }, []);

  const commitRenameTask = useCallback(async () => {
    if (!renameTarget || renamingTask) return;
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === renameTarget.title) {
      setRenameTarget(null);
      return;
    }
    setRenamingTask(true);
    try {
      await call(commands.agentRename(renameTarget.id, trimmed));
      const updatedTask: AgentTask = { ...renameTarget, title: trimmed };
      localTasksRef.current.set(renameTarget.id, updatedTask);
      setSnapshot((prev) => {
        if (!prev) return prev;
        const next = {
          ...prev,
          tasks: prev.tasks.map((t) => (t.id === renameTarget.id ? { ...t, title: trimmed } : t)),
        };
        writeWorkbenchCache(next);
        return next;
      });
      useAgents.setState((s) => {
        const cur = s.tasks.get(renameTarget.id);
        if (!cur) return s;
        const nextTasks = new Map(s.tasks);
        nextTasks.set(renameTarget.id, { ...cur, title: trimmed });
        return { tasks: nextTasks };
      });
      setRenameTarget(null);
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRenamingTask(false);
    }
  }, [renameTarget, renameValue, renamingTask]);

  /** 对齐 Codeg 的全量会话右键菜单：新建会话 / 重命名 / 会话详情 / 任务 Diff / 新窗口打开 / 复制 ID / 归档 / 删除 */
  /** 6 种语义颜色标签的本地化名称（项目颜色与会话标签共用）。 */
  const colorTagLabel = (c: WorkbenchColorTag): string => {
    switch (c) {
      case "blue":
        return tx("Blue");
      case "green":
        return tx("Green");
      case "amber":
        return tx("Amber");
      case "purple":
        return tx("Purple");
      case "rose":
        return tx("Rose");
      case "cyan":
        return tx("Cyan");
    }
  };

  // —— 会话标签 / 软删除 / 跨项目迁移：统一在本地 store 与工作台快照之间同步 ——
  const handleSetTaskTags = async (task: AgentTask, tags: string[]) => {
    try {
      const updated = await setTaskTags(task.id, tags);
      localTasksRef.current.set(updated.id, updated);
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : String(err));
      console.warn("set session tags failed", err);
    }
  };

  const handleSoftDeleteTask = async (task: AgentTask) => {
    try {
      const updated = await softDeleteTask(task.id);
      localTasksRef.current.set(updated.id, updated);
      // 删除后如果它正是当前画布，保留标签页但提示可在「显示已删除」中找回
      if (!showDeletedSessions)
        setFolderNotice(tx("Conversation moved to Deleted. Enable “Deleted” in display settings to restore it."));
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : String(err));
      console.warn("soft delete session failed", err);
    }
  };

  const handleRestoreDeletedTask = async (task: AgentTask): Promise<AgentTask | null> => {
    try {
      const updated = await restoreTask(task.id);
      localTasksRef.current.set(updated.id, updated);
      return updated;
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : String(err));
      console.warn("restore session failed", err);
      return null;
    }
  };

  const handleMoveTaskToProject = async (task: AgentTask, root: string) => {
    if (!root || normPath(root) === normPath(task.projectRoot || task.cwd)) return;
    try {
      const updated = await moveTaskProject(task.id, root);
      localTasksRef.current.set(updated.id, updated);
      setFolderNotice(tx`Moved conversation to ${basename(root)}`);
      void refreshWorkbench({ silent: true });
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : String(err));
      console.warn("move session to project failed", err);
    }
  };

  /** 点击会话行：软删除的会话先恢复再打开，避免打开后仍处于「已删除」状态。 */
  const openLiveTaskRow = async (task: AgentTask) => {
    const target = task.deletedMs != null ? ((await handleRestoreDeletedTask(task)) ?? task) : task;
    await openLiveTask(target);
  };

  const buildLiveTaskContextMenu = (task: AgentTask, opts?: { fromTab?: boolean }): MenuItem[] => {
    const isArchived = task.status === "archived";
    const pinKey = `live:${task.id}`;
    const isPinned = pinnedRankMap.has(pinKey);
    const items: MenuItem[] = [];
    if (!opts?.fromTab) {
      items.push(
        {
          label: "New Conversation",
          icon: "plus",
          run: () => startNewSessionAt(task.cwd || task.projectRoot || null, null),
        },
        {
          label: isPinned ? "Unpin Conversation" : "Pin Conversation",
          icon: "pin",
          run: () => togglePinSession(pinKey),
        },
        { kind: "separator" },
      );
    }
    items.push(
      {
        label: "Rename Conversation…",
        icon: "edit",
        run: () => openRenameTask(task),
      },
      {
        label: "Session Details",
        icon: "toolwindow-documentation",
        run: () => {
          void openLiveTask(task);
          setInspectorTab("details");
          setRightInspectorOpen(true);
        },
      },
      {
        label: "Task Diff",
        icon: "diff",
        run: () => {
          const diffInput: EditorInput = {
            kind: AGENT_CHANGES_KIND,
            key: `agent-changes:${task.id}`,
            data: { task: task.id },
          };
          setActiveCanvas(diffInput);
          lastSeenActiveKeyRef.current = diffInput.key;
          const svc = maybeEditorService();
          if (svc?.openInput) void svc.openInput(diffInput);
        },
      },
    );
    if (!opts?.fromTab) {
      items.push({
        label: "Open in New Window",
        icon: "external-link",
        run: () => void executeAction("agents.moveToNewWindow", task.id),
      });
    }
    if (task.parentTaskId && (task.relation === "delegation" || task.relation === "ask")) {
      items.push({
        label: "Detach to Standalone Session",
        icon: "undo",
        run: () => void detachSubsession(task.id),
      });
    }
    items.push(
      {
        label: "Reference Session",
        icon: "link",
        run: () => {
          // 将该会话 UUID 直接插入当前活跃会话（或新建草稿页）的输入框，自动渲染为可点击的会话引用胶囊
          const targetKey =
            activeTaskId ?? (activeCanvas.kind === AGENT_HOME_KIND ? HOME : useAgents.getState().lastComposer);
          const prevText = composerDraft(targetKey).text;
          const sep = prevText.length > 0 && !/\s$/.test(prevText) ? " " : "";
          updateComposer(targetKey, { text: `${prevText}${sep}${task.id} ` });
        },
      },
      {
        label: "Copy Session ID",
        icon: "copy",
        run: () => void copyText(task.id),
      },
      {
        label: tx("Tags"),
        icon: "tag",
        submenu: [
          ...WORKBENCH_COLOR_TAGS.map<MenuItem>((c) => {
            const active = (task.tags ?? []).includes(c);
            return {
              id: `session-tag-${c}`,
              label: colorTagLabel(c),
              verbatim: true,
              checked: active,
              run: () =>
                void handleSetTaskTags(
                  task,
                  active ? (task.tags ?? []).filter((t) => t !== c) : [...(task.tags ?? []), c],
                ),
            };
          }),
          ...((task.tags ?? []).length > 0
            ? ([
                { kind: "separator" },
                {
                  id: "session-tag-clear",
                  label: tx("Clear Tags"),
                  verbatim: true,
                  run: () => void handleSetTaskTags(task, []),
                },
              ] satisfies MenuItem[])
            : []),
        ],
      },
      {
        label: tx("Move to Project"),
        icon: "diff-remove",
        // 只能迁移到当前工作台里已纳管的其他项目根目录
        disabled: visibleProjects.every((p) => normPath(p.path) === normPath(task.projectRoot || task.cwd)),
        submenu: visibleProjects
          .filter((p) => normPath(p.path) !== normPath(task.projectRoot || task.cwd))
          .map<MenuItem>((p) => ({
            id: `session-move-${p.path}`,
            label: p.name,
            verbatim: true,
            icon: "folder",
            run: () => void handleMoveTaskToProject(task, p.path),
          })),
      },
      { kind: "separator" },
      isArchived
        ? {
            label: "Unarchive Conversation",
            icon: "undo",
            run: () => void handleUnarchiveLiveTask(task),
          }
        : {
            label: "Archive Conversation",
            icon: "archive",
            run: () => void handleArchiveLiveTask(task),
          },
      {
        label: task.deletedMs != null ? tx("Restore Conversation") : tx("Delete Conversation (Recoverable)"),
        icon: task.deletedMs != null ? "undo" : "trash",
        run: () => void (task.deletedMs != null ? handleRestoreDeletedTask(task) : handleSoftDeleteTask(task)),
      },
      ...(isArchived
        ? ([
            {
              label: "Delete Permanently",
              icon: "trash",
              danger: true,
              run: () => void handleDeleteArchivedLiveTask(task),
            },
          ] satisfies MenuItem[])
        : []),
    );
    return items;
  };

  const showLiveTaskContextMenu = (e: ReactMouseEvent, task: AgentTask) => {
    e.preventDefault();
    e.stopPropagation();
    showContextMenu({ x: e.clientX, y: e.clientY }, buildLiveTaskContextMenu(task));
  };

  // 自动生命周期规则：
  // 1) 自动归档 N 天未活跃会话（跳过运行中/等待输入中的活跃会话）
  // 2) 自动删除已归档 N 天会话（仅作用于已归档会话）
  const autoLifecycleBusyRef = useRef(false);
  useEffect(() => {
    if (autoLifecycleBusyRef.current) return;
    if (autoArchiveDays <= 0 && autoDeleteArchivedDays <= 0) return;
    const now = Date.now();
    const archiveCutoff = autoArchiveDays > 0 ? autoArchiveDays * DAY_MS : 0;
    const deleteCutoff = autoDeleteArchivedDays > 0 ? autoDeleteArchivedDays * DAY_MS : 0;

    const liveToArchive: AgentTask[] = [];
    const extToArchive: ExternalSession[] = [];
    const liveToDelete: AgentTask[] = [];
    const extToDelete: string[] = [];

    for (const task of allTasks) {
      // 已软删除的会话由用户手动恢复，不参与自动归档/自动删除
      if (task.deletedMs != null) continue;
      const busy = task.status === "running" || task.status === "starting" || task.status === "needsInput";
      const updatedMs = task.updatedMs ?? task.createdMs ?? 0;
      if (task.status === "archived") {
        if (deleteCutoff > 0) {
          const archTime = archivedAt[`live:${task.id}`] ?? updatedMs;
          if (archTime > 0 && now - archTime >= deleteCutoff) {
            liveToDelete.push(task);
          }
        }
      } else if (!busy && archiveCutoff > 0 && updatedMs > 0 && now - updatedMs >= archiveCutoff) {
        liveToArchive.push(task);
      }
    }

    for (const proj of visibleProjects) {
      for (const wt of proj.worktrees) {
        for (const ext of wt.externalSessions) {
          const extKey = `${ext.provider}:${ext.sessionId}`;
          if (deletedExtSet.has(extKey)) continue;
          const isArch = archivedExtSet.has(extKey);
          const updatedMs = ext.updatedMs ?? 0;
          if (isArch) {
            if (deleteCutoff > 0) {
              const archTime = archivedAt[`ext:${extKey}`] ?? updatedMs;
              if (archTime > 0 && now - archTime >= deleteCutoff) {
                extToDelete.push(extKey);
              }
            }
          } else if (archiveCutoff > 0 && updatedMs > 0 && now - updatedMs >= archiveCutoff) {
            extToArchive.push(ext);
          }
        }
      }
    }

    if (
      liveToArchive.length === 0 &&
      extToArchive.length === 0 &&
      liveToDelete.length === 0 &&
      extToDelete.length === 0
    ) {
      return;
    }

    autoLifecycleBusyRef.current = true;
    void (async () => {
      try {
        for (const ext of extToArchive) archiveExternal(`${ext.provider}:${ext.sessionId}`);
        for (const extKey of extToDelete) deleteArchivedExternal(extKey);
        if (isTauri()) {
          await Promise.all([
            ...liveToArchive.map((task) => handleArchiveLiveTask(task)),
            ...liveToDelete.map((task) => handleDeleteArchivedLiveTask(task)),
          ]);
        }
      } finally {
        autoLifecycleBusyRef.current = false;
      }
    })();
  }, [
    allTasks,
    archivedAt,
    archivedExtSet,
    archiveExternal,
    autoArchiveDays,
    autoDeleteArchivedDays,
    deleteArchivedExternal,
    deletedExtSet,
    handleArchiveLiveTask,
    handleDeleteArchivedLiveTask,
    visibleProjects,
  ]);

  const timeBucketTitle = (bucket: TimeBucketKey): string => {
    switch (bucket) {
      case "inProgress":
        return tx("In progress");
      case "today":
        return tx("Today");
      case "yesterday":
        return tx("Yesterday");
      case "last7Days":
        return tx("Previous 7 days");
      case "last30Days":
        return tx("Previous 30 days");
      case "older":
        return tx("Older");
    }
  };

  const handleAddFolder = async (targetGroupId?: string) => {
    setFolderError(null);
    // 纯浏览器前端预览（未连接桌面端或 openidea-server --web）无后端文件接口，直接给出明确指引
    if (!isTauri()) {
      setFolderError(
        tx("Browser preview has no local backend. Use the TangWorks desktop app or start openidea-server --web."),
      );
      return;
    }
    try {
      // 使用平台统一目录选择器：桌面端调用系统原生文件对话框，openidea-server --web 网页模式弹出内建服务器目录选择器
      const picked = await choosePath({
        directory: true,
        title: tx("Add Project or Workspace Folder"),
      });
      if (!picked) return;
      const pickedKey = normPath(picked);
      const pickedName = basename(picked) || picked;
      unhideProject(picked);
      setSectionsOpen((s) => ({ ...s, folders: true }));
      setAddingFolder(true);
      setLoadingTree(true);

      const prevKeys = new Set((snapshot?.projects ?? []).map((p) => normPath(p.path)));
      const next = await call(commands.workbenchAddFolder(picked));
      for (const p of next.projects) {
        const pk = normPath(p.path);
        if (pk === pickedKey) unhideProject(p.path);
        // 若从某个自定义分组右键「添加文件夹 / 项目…」，将本次新增的项目自动归入该分组
        if (targetGroupId && (pk === pickedKey || !prevKeys.has(pk))) {
          assignProject(p.path, targetGroupId);
        }
        // 若用户直接选中的是某个已有主项目的 linked worktree，自动引入到该项目的左侧树下，绝不静默过滤掉
        const matchedWt = p.worktrees.find((w) => !w.main && normPath(w.path) === pickedKey);
        if (matchedWt) {
          unhideProject(p.path);
          pinWorktree(p.path, matchedWt.path);
          setCollapsed((prev) => ({ ...prev, [`p:${p.path}`]: false }));
        }
      }
      if (targetGroupId) {
        setCollapsed((prev) => ({ ...prev, [`g:${targetGroupId}`]: false }));
      }

      setNowAnchorMs(writeWorkbenchCache(next));
      setSnapshot(next);
      setCollapsed((prev) => ({ ...prev, [`p:${picked}`]: false }));
      setJustAddedPath(pickedKey);
      setFolderNotice(`${tx("Added folder")}: ${pickedName}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFolderError(msg);
      console.warn("workbenchAddFolder failed", err);
    } finally {
      setAddingFolder(false);
      setLoadingTree(false);
    }
  };

  const handleRemoveProject = async (path: string) => {
    hideProject(path);
    try {
      const next = await call(commands.workbenchRemoveProject(path));
      writeWorkbenchCache(next);
      setSnapshot(next);
    } catch {
      // 即使处于旧版降级模式，hideProject 也已立即从左侧隐藏
    }
  };

  /** 为非 Git 目录初始化新的 Git 仓库（git init），刷新工作台后立刻启用分支与工作树能力 */
  const handleInitGitRepo = async (dirPath: string) => {
    if (!dirPath || initializingGit) return;
    setInitializingGit(true);
    setFolderError(null);
    try {
      const next = await call(commands.workbenchGitInit(dirPath));
      writeWorkbenchCache(next);
      setSnapshot(next);
      bumpWorkbenchRevision();
      setFolderNotice(`${tx("Initialized Git repository")}: ${basename(dirPath) || dirPath}`);
    } catch (e) {
      setFolderError(e instanceof Error ? e.message : String(e));
    } finally {
      setInitializingGit(false);
    }
  };

  /** 打开「新建联合空间」弹窗（支持从分组、目录或工作树右键预选成员与所属分组） */
  const openCreateLinkedWorkspace = (preset?: { memberPaths?: string[]; groupId?: string | null }) => {
    setLinkedModalTarget(null);
    setLinkedModalPreset(preset ?? null);
    setLinkedModalOpen(true);
  };

  /** 打开「管理联合空间」弹窗 */
  const openEditLinkedWorkspace = (proj: WorkbenchProject) => {
    if (!proj.isLinkedWorkspace || !proj.linkedWorkspaceId) return;
    setLinkedModalTarget({
      id: proj.linkedWorkspaceId,
      name: proj.name,
      path: proj.path,
      memberPaths: proj.linkedMembers.map((m) => m.sourcePath),
      customPrompt: proj.linkedPrompt ?? "",
    });
    setLinkedModalPreset({ groupId: groupAssignments[normPath(proj.path)] ?? null });
    setLinkedModalOpen(true);
  };

  /** 提交新建或更新联合空间（后端创建聚合目录、软链成员并自动生成 AGENTS.md / CLAUDE.md） */
  const handleSaveLinkedWorkspace = async (payload: {
    id?: string;
    name: string;
    baseDir: string | null;
    memberPaths: string[];
    customPrompt: string | null;
    groupId: string | null;
  }) => {
    const next = payload.id
      ? await call(
          commands.workbenchUpdateLinkedWorkspace(payload.id, payload.name, payload.memberPaths, payload.customPrompt),
        )
      : await call(
          commands.workbenchCreateLinkedWorkspace(
            payload.name,
            payload.baseDir,
            payload.memberPaths,
            payload.customPrompt,
          ),
        );
    writeWorkbenchCache(next);
    setSnapshot(next);
    setSectionsOpen((s) => ({ ...s, folders: true }));
    const matched = next.projects.find(
      (p) => p.isLinkedWorkspace && (payload.id ? p.linkedWorkspaceId === payload.id : p.name === payload.name),
    );
    if (matched) {
      unhideProject(matched.path);
      assignProject(matched.path, payload.groupId ?? null);
      if (payload.groupId) {
        setCollapsed((prev) => ({ ...prev, [`g:${payload.groupId}`]: false, [`p:${matched.path}`]: false }));
      } else {
        setCollapsed((prev) => ({ ...prev, [`p:${matched.path}`]: false }));
      }
      setJustAddedPath(normPath(matched.path));
    }
    setFolderNotice(`${payload.id ? tx("Updated linked workspace") : tx("Created linked workspace")}: ${payload.name}`);
  };

  /** 删除联合空间（后端仅安全解除软链，绝不触碰源项目文件） */
  const handleDeleteLinkedWorkspace = async (id: string) => {
    const next = await call(commands.workbenchDeleteLinkedWorkspace(id));
    writeWorkbenchCache(next);
    setSnapshot(next);
  };

  /** 为已创建的联合空间重新注入 AGENTS.md / CLAUDE.md 与 .tangworks/workspace.json */
  const handleReinjectLinkedWorkspace = async (id: string, name?: string) => {
    const next = await call(commands.workbenchReinjectLinkedWorkspace(id));
    writeWorkbenchCache(next);
    setSnapshot(next);
    setFolderNotice(
      name ? `${tx("Reinjected AGENTS.md & CLAUDE.md")}: ${name}` : tx("Reinjected AGENTS.md & CLAUDE.md"),
    );
  };

  const openInNewEditorWindow = async (path: string, files: string[] = []) => {
    if (!path && files.length === 0) return;
    await openEditorWindow(path || null, files);
  };

  /** 构建 6 种语义颜色标记子菜单项 */
  const buildColorSubmenu = (
    currentColor: WorkbenchColorTag | null,
    onPick: (color: WorkbenchColorTag | null) => void,
  ): MenuItem[] => {
    const colorLabel = (c: WorkbenchColorTag): string => colorTagLabel(c);
    const items: MenuItem[] = WORKBENCH_COLOR_TAGS.map((c) => ({
      id: `color-${c}`,
      label: colorLabel(c),
      verbatim: true,
      checked: currentColor === c,
      run: () => onPick(c),
    }));
    if (currentColor) {
      items.push({ kind: "separator" });
      items.push({
        id: "color-clear",
        label: tx("Clear Color"),
        verbatim: true,
        run: () => onPick(null),
      });
    }
    return items;
  };

  /** 左侧项目节点右键菜单：新建会话 / 独立窗口 / 复制路径 / 移入分组 / 颜色标记 / 移除 */
  const openProjectContextMenu = (e: ReactMouseEvent, proj: WorkbenchProject) => {
    e.preventDefault();
    e.stopPropagation();
    const pKey = normPath(proj.path);
    const currentGroupId = groupAssignments[pKey] ?? null;
    const currentColor = projectColors[pKey] ?? null;

    const groupSubmenu: MenuItem[] = customGroups.map((g) => ({
      id: `move-grp-${g.id}`,
      label: g.name,
      verbatim: true,
      icon: "layers",
      checked: currentGroupId === g.id,
      run: () => {
        assignProject(proj.path, g.id);
        setCollapsed((prev) => ({ ...prev, [`g:${g.id}`]: false }));
      },
    }));
    if (currentGroupId) {
      if (groupSubmenu.length > 0) groupSubmenu.push({ kind: "separator" });
      groupSubmenu.push({
        id: "move-ungrouped",
        label: tx("Remove from Group"),
        verbatim: true,
        run: () => assignProject(proj.path, null),
      });
    }
    if (groupSubmenu.length > 0) groupSubmenu.push({ kind: "separator" });
    groupSubmenu.push({
      id: "move-new-group",
      label: tx("New Group and Move…"),
      verbatim: true,
      icon: "plus",
      run: () => {
        void promptInput({
          title: tx("Create Folder Group"),
          placeholder: tx("New group name…"),
          okLabel: tx("Create"),
        }).then((name) => {
          if (!name) return;
          const created = createGroup(name);
          if (created) {
            assignProject(proj.path, created.id);
            setCollapsed((prev) => ({ ...prev, [`g:${created.id}`]: false }));
          }
        });
      },
    });

    showContextMenu(e, [
      {
        id: "proj-new-chat",
        label: tx("New Conversation Here"),
        verbatim: true,
        icon: "plus",
        run: () => startNewSessionAt(proj.path, proj.branch, proj.path),
      },
      ...(proj.isLinkedWorkspace
        ? ([
            {
              id: "proj-manage-linked",
              label: tx("Manage Linked Workspace…"),
              verbatim: true,
              icon: "edit",
              run: () => openEditLinkedWorkspace(proj),
            },
            ...(proj.linkedWorkspaceId
              ? ([
                  {
                    id: "proj-reinject-linked",
                    label: tx("Reinject AGENTS.md & CLAUDE.md"),
                    verbatim: true,
                    icon: "refresh",
                    run: () => void handleReinjectLinkedWorkspace(proj.linkedWorkspaceId!, proj.name),
                  },
                ] satisfies MenuItem[])
              : []),
          ] satisfies MenuItem[])
        : ([
            {
              id: "proj-new-linked-workspace",
              label: tx("New Linked Workspace…"),
              verbatim: true,
              icon: "layers",
              run: () =>
                openCreateLinkedWorkspace({
                  memberPaths: [proj.path],
                  groupId: groupAssignments[pKey] ?? null,
                }),
            },
          ] satisfies MenuItem[])),
      {
        id: "proj-open-tree",
        label: tx("View Project Tree"),
        verbatim: true,
        icon: "toolwindow-project",
        run: () => openProjectTreeAt(proj.path),
      },
      {
        id: "proj-open-editor",
        label: tx("Open in Editor Window"),
        verbatim: true,
        icon: "external-link",
        run: () => void openInNewEditorWindow(proj.path),
      },
      {
        id: "proj-import-sessions",
        label: tx("Import Sessions from Here…"),
        verbatim: true,
        icon: "download",
        run: () => openImportSessionsView(proj.path),
      },
      {
        id: "proj-copy-path",
        label: tx("Copy Path"),
        verbatim: true,
        icon: "copy",
        run: () => void copyText(proj.path),
      },
      { kind: "separator" },
      {
        id: "proj-move-group",
        label: tx("Move to Group"),
        verbatim: true,
        icon: "layers",
        submenu: groupSubmenu,
      },
      {
        id: "proj-color",
        label: tx("Set Color Tag"),
        verbatim: true,
        icon: "toolwindow-bookmarks",
        submenu: buildColorSubmenu(currentColor, (c) => setProjectColor(proj.path, c)),
      },
      { kind: "separator" },
      {
        id: "proj-remove",
        label: tx("Remove from Workbench"),
        verbatim: true,
        icon: "close",
        danger: true,
        run: () => void handleRemoveProject(proj.path),
      },
    ]);
  };

  /** 左侧工作树节点右键菜单 */
  const openWorktreeContextMenu = (e: ReactMouseEvent, proj: WorkbenchProject, wt: WorkbenchWorktree) => {
    e.preventDefault();
    e.stopPropagation();
    const items: MenuItem[] = [
      {
        id: "wt-new-chat",
        label: tx("New Conversation in Worktree"),
        verbatim: true,
        icon: "plus",
        run: () => startNewSessionAt(wt.path, wt.branch, proj.path),
      },
      {
        id: "wt-open-tree",
        label: tx("View Project Tree"),
        verbatim: true,
        icon: "toolwindow-project",
        run: () => openProjectTreeAt(wt.path),
      },
      {
        id: "wt-open-editor",
        label: tx("Open in Editor Window"),
        verbatim: true,
        icon: "external-link",
        run: () => void openInNewEditorWindow(wt.path),
      },
      {
        id: "wt-new-linked-workspace",
        label: tx("New Linked Workspace…"),
        verbatim: true,
        icon: "layers",
        run: () =>
          openCreateLinkedWorkspace({
            memberPaths: [wt.path],
            groupId: groupAssignments[normPath(proj.path)] ?? null,
          }),
      },
      {
        id: "wt-import-sessions",
        label: tx("Import Sessions from Here…"),
        verbatim: true,
        icon: "download",
        run: () => openImportSessionsView(wt.path),
      },
      {
        id: "wt-copy-path",
        label: tx("Copy Path"),
        verbatim: true,
        icon: "copy",
        run: () => void copyText(wt.path),
      },
    ];
    if (!wt.main) {
      items.push({ kind: "separator" });
      items.push({
        id: "wt-remove",
        label: tx("Remove Worktree from Sidebar"),
        verbatim: true,
        icon: "close",
        danger: true,
        run: () => removeWorktree(proj.path, wt.path),
      });
    }
    showContextMenu(e, items);
  };

  /** 左侧自定义分组节点右键菜单：重命名 / 颜色标记 / 删除分组 */
  const openGroupContextMenu = (e: ReactMouseEvent, groupId: string, groupName: string) => {
    e.preventDefault();
    e.stopPropagation();
    const currentColor = groupColors[groupId] ?? null;
    showContextMenu(e, [
      {
        id: "grp-add-project",
        label: tx("Add Folder / Project to Group…"),
        verbatim: true,
        icon: "plus",
        run: () => void handleAddFolder(groupId),
      },
      {
        id: "grp-new-linked-workspace",
        label: tx("New Linked Workspace…"),
        verbatim: true,
        icon: "layers",
        run: () => openCreateLinkedWorkspace({ groupId }),
      },
      { kind: "separator" },
      {
        id: "grp-rename",
        label: tx("Rename Group"),
        verbatim: true,
        run: () => {
          void promptInput({
            title: tx("Rename Group"),
            initial: groupName,
            placeholder: tx("New group name…"),
          }).then((next) => {
            if (next) renameGroup(groupId, next);
          });
        },
      },
      {
        id: "grp-color",
        label: tx("Set Color Tag"),
        verbatim: true,
        icon: "toolwindow-bookmarks",
        submenu: buildColorSubmenu(currentColor, (c) => setGroupColor(groupId, c)),
      },
      { kind: "separator" },
      {
        id: "grp-delete",
        label: tx("Delete Group"),
        verbatim: true,
        icon: "close",
        danger: true,
        run: () => deleteGroup(groupId),
      },
    ]);
  };

  const openAutomationsCanvas = () => {
    setActiveCanvas(AUTOMATIONS_INPUT);
    lastSeenActiveKeyRef.current = AGENT_AUTOMATIONS_KEY;
    void maybeEditorService()?.openInput(AUTOMATIONS_INPUT, { focus: true });
  };

  const openCodegAgentsHub = () => {
    setActiveCanvas(AGENTS_HUB_INPUT);
    lastSeenActiveKeyRef.current = CODEG_AGENTS_KEY;
  };

  /** 打开 Codeg 同款「导入历史会话」面板；传入 folderPath 时仅扫描展示该目录下的会话 */
  const openImportSessionsView = (folderPath?: string | null) => {
    setImportScopeFolder(typeof folderPath === "string" && folderPath.trim() ? folderPath.trim() : null);
    setActiveCanvas(IMPORT_SESSIONS_INPUT);
    lastSeenActiveKeyRef.current = IMPORT_SESSIONS_KEY;
  };

  const selectAgentTab = (input: EditorInput) => {
    setActiveCanvas(input);
    lastSeenActiveKeyRef.current = input.key;
    if (input.kind === AGENT_SESSION_KIND || input.kind === AGENT_CHANGES_KIND) {
      const taskId = (input.data as { task?: string } | undefined)?.task;
      if (taskId) {
        setTasksUnread([taskId], false);
        if (isTauri()) void commands.agentMarkRead?.(taskId)?.catch(() => {});
        setSnapshot((prev) => {
          if (!prev || !prev.tasks.some((t) => t.id === taskId && t.unread)) return prev;
          const next: WorkbenchSnapshot = {
            ...prev,
            tasks: prev.tasks.map((t) => (t.id === taskId ? { ...t, unread: false } : t)),
          };
          writeWorkbenchCache(next);
          return next;
        });
      }
    }
    void maybeEditorService()?.openInput(input, { focus: true });
  };

  const openActiveTaskChanges = () => {
    if (!activeTaskId) return;
    selectAgentTab({
      kind: AGENT_CHANGES_KIND,
      key: `agent-changes:${activeTaskId}`,
      data: { task: activeTaskId },
    });
  };

  const toggleIdeMcpServer = async () => {
    const nextEnabled = !(mcpStatus?.running ?? false);
    setMcpBusy(true);
    try {
      await call(commands.settingsSet("global", "mcpServer.enabled", String(nextEnabled)));
      await new Promise((r) => window.setTimeout(r, 250));
      await refreshInspector();
    } catch (err) {
      console.warn("toggleIdeMcpServer failed", err);
    } finally {
      setMcpBusy(false);
    }
  };

  /** 更新全局 `mcpServer.disabledTools`，立即在 IDE MCP 的 `tools/list` 与 `tools/call` 中生效 */
  const saveMcpDisabledTools = async (next: string[]) => {
    setMcpDisabledTools(next);
    try {
      await call(commands.settingsSet("global", "mcpServer.disabledTools", JSON.stringify(next)));
    } catch (err) {
      console.warn("saveMcpDisabledTools failed", err);
      await refreshInspector();
    }
  };

  const toggleAgentMcp = async (srv: McpServer_Serialize) => {
    try {
      const updated = await call(commands.agentMcpSetEnabled(srv.id, !srv.enabled));
      setMcpServers(updated);
    } catch (err) {
      console.warn("toggleAgentMcp failed", err);
    }
  };

  const handleCopyMcp = async (kind: "stdio" | "http") => {
    const text = kind === "stdio" ? buildStdioConfig(mcpStatus) : buildHttpConfig(mcpStatus);
    if (!text) return;
    await copyText(text);
    setCopiedHint(kind === "stdio" ? tx("Copied Stdio MCP config") : tx("Copied HTTP MCP config"));
  };

  /** 在工作台中央画布中以轻量预览标签打开文件（默认复用单一预览位，避免浏览多个文件时标签栏爆炸） */
  const normalizeWorkbenchFilePath = (raw: string): string => {
    let s = raw.trim();
    if (/^file:\/\//i.test(s)) {
      const local = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(s);
      if (local?.[1]) {
        try {
          s = decodeURIComponent(local[1]);
        } catch {
          s = local[1];
        }
      }
    }
    s = s.replace(/^\/+(?=[A-Za-z]:[\\/])/, "");
    return /^[A-Za-z]:[\\/]/.test(s) ? s.replace(/\\/g, "/") : s;
  };

  const previewFileInWorkbench = useCallback(
    async (rawPath: string) => {
      const path = normalizeWorkbenchFilePath(rawPath);
      const svc = maybeEditorService();
      if (!svc) return;
      const existingPermanent = (svc.openTabs?.() ?? []).find(
        (t) =>
          t.input.path === path &&
          workbenchFileKeysRef.current.has(t.input.key) &&
          t.input.key !== previewKeyRef.current,
      );
      if (existingPermanent) {
        await svc.openFile(path, { preview: false, focus: false });
        return;
      }
      const prevPreview = previewKeyRef.current;
      await svc.openFile(path, { preview: true, focus: false });
      const active = svc.activeInput?.();
      const newKey = active?.path === path ? active.key : `file:${path}`;
      addWorkbenchFileKey(newKey);
      previewKeyRef.current = newKey;
      setPreviewKeyState(newKey);
      if (prevPreview && prevPreview !== newKey && !svc.isInputDirty?.(prevPreview)) {
        removeWorkbenchFileKeys([prevPreview]);
        void svc.closeInput?.(prevPreview);
      }
      syncTabsFromEditor();
    },
    [addWorkbenchFileKey, removeWorkbenchFileKeys, syncTabsFromEditor],
  );

  /** 在工作台中央画布以常驻标签打开并聚焦文件（双击/回车固定，不再被下一次单击预览覆盖） */
  const openFileInWorkbench = useCallback(
    async (rawPath: string) => {
      const path = normalizeWorkbenchFilePath(rawPath);
      const svc = maybeEditorService();
      if (!svc) return;
      await svc.openFile(path, { preview: false, focus: true });
      const active = svc.activeInput?.();
      const key = active?.path === path ? active.key : `file:${path}`;
      addWorkbenchFileKey(key);
      if (previewKeyRef.current === key) {
        previewKeyRef.current = null;
        setPreviewKeyState(null);
      }
      svc.promoteInput?.(key);
      syncTabsFromEditor();
    },
    [addWorkbenchFileKey, syncTabsFromEditor],
  );

  /** 将斜体预览标签升级为常驻标签（双击标签页或点击「固定标签」） */
  const promotePreviewTab = useCallback((key: string) => {
    if (previewKeyRef.current === key) {
      previewKeyRef.current = null;
      setPreviewKeyState(null);
    }
    maybeEditorService()?.promoteInput?.(key);
  }, []);

  /** 在右侧浮岛定位并展示指定目录的项目树 */
  const openProjectTreeAt = useCallback(
    (dirPath: string) => {
      const target = dirPath.trim();
      if (target) {
        setTreeManualRoot(target);
        setTreeFollowActive(normPath(target) === normPath(activeWorkspacePath));
      }
      setInspectorTab("project");
      setRightInspectorOpen(true);
    },
    [activeWorkspacePath, setRightInspectorOpen],
  );

  const openChangedFileInEditor = async (path: string) => {
    await openEditorWindow(activeWorkspacePath || project?.root || null, [path]);
  };

  const selectRailTab = (tab: InspectorTab) => {
    if (rightInspectorOpen && inspectorTab === tab) {
      setRightInspectorOpen(false);
    } else {
      setInspectorTab(tab);
      setRightInspectorOpen(true);
    }
  };

  /** 拉取当前项目的最近 Git 提交历史（右侧「提交历史」页签，对齐 Codeg Git Log） */
  const refreshGitLog = useCallback(async () => {
    if (!isTauri()) {
      setGitCommits([]);
      return;
    }
    setLoadingGitLog(true);
    try {
      const list = await call(
        commands.vcsLog(null, {
          branch: null,
          path: null,
          author: null,
          text: null,
          skip: 0,
          limit: 30,
        }),
      );
      setGitCommits(list);
    } catch {
      setGitCommits([]);
    } finally {
      setLoadingGitLog(false);
    }
  }, []);

  useEffect(() => {
    if (!rightInspectorOpen || inspectorTab !== "git_log") return;
    let alive = true;
    void Promise.resolve().then(() => {
      if (!alive) return;
      void refreshGitLog();
    });
    let gitLogTimer: number | null = null;
    const offVcs = onIdeEvent("vcsChanged", () => {
      if (gitLogTimer !== null) window.clearTimeout(gitLogTimer);
      gitLogTimer = window.setTimeout(() => {
        gitLogTimer = null;
        if (alive) void refreshGitLog();
      }, 600);
    });
    return () => {
      alive = false;
      if (gitLogTimer !== null) window.clearTimeout(gitLogTimer);
      offVcs();
    };
  }, [inspectorTab, refreshGitLog, rightInspectorOpen]);

  /** 拖拽调整底部终端抽屉高度（垂直分隔条，双击恢复默认高度） */
  const startBottomTerminalResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = bottomTerminalHeight;
    const maxHeight = Math.min(
      MAX_BOTTOM_TERMINAL_HEIGHT,
      Math.max(MIN_BOTTOM_TERMINAL_HEIGHT, Math.floor((centerRef.current?.clientHeight ?? 700) * 0.65)),
    );
    const onMove = (ev: PointerEvent) => {
      const delta = startY - ev.clientY;
      const next = Math.max(MIN_BOTTOM_TERMINAL_HEIGHT, Math.min(maxHeight, startHeight + delta));
      setBottomTerminalHeight(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  /**
   * 基于 Pointer Events 的自定义拖拽（替代 HTML5 draggable）：
   * Tauri v2 在 Windows WebView2 中默认启用原生文件拖放，会劫持 HTML5 onDrop 事件，
   * 改用 Pointer Events 命中检测 `data-drop-group` 可在所有平台稳定丝滑地把项目拖入/拖出分组或排序。
   */
  const startPointerDrag = (e: ReactPointerEvent, payload: DragPayload, label: string) => {
    if (e.button !== 0) return;
    // 忽略点击右侧操作图标按钮（+ / ↗ / × / 隐藏）时的按下事件
    if ((e.target as HTMLElement | null)?.closest(`.${styles.rowHoverActions}, .${styles.headerActions}`)) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;
    let activeDropKey: string | null = null;
    let activeProjectDrop: { path: string; place: "before" | "after"; groupId: string | null } | null = null;
    let activeSectionDrop: { id: WorkbenchSectionId; place: "before" | "after" } | null = null;

    const resolveSectionDrop = (
      clientX: number,
      clientY: number,
    ): { id: WorkbenchSectionId; place: "before" | "after" } | null => {
      if (payload.kind !== "section") return null;
      const el = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("[data-drop-section]");
      const targetId = el?.dataset.dropSection as WorkbenchSectionId | undefined;
      if (!targetId || targetId === payload.id) return null;
      const rect = el!.getBoundingClientRect();
      const place: "before" | "after" = clientY < rect.top + rect.height / 2 ? "before" : "after";
      return { id: targetId, place };
    };

    const resolveProjectDrop = (
      clientX: number,
      clientY: number,
    ): { path: string; place: "before" | "after"; groupId: string | null } | null => {
      if (payload.kind !== "project") return null;
      const el = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("[data-drop-project]");
      const targetPath = el?.dataset.dropProject ?? null;
      if (!targetPath || normPath(targetPath) === normPath(payload.path)) return null;
      const rect = el!.getBoundingClientRect();
      const place: "before" | "after" = clientY < rect.top + rect.height / 2 ? "before" : "after";
      const groupId = el?.dataset.projectGroup || null;
      return { path: targetPath, place, groupId };
    };

    const resolveDropKey = (clientX: number, clientY: number): string | null => {
      const el = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("[data-drop-group]");
      const key = el?.dataset.dropGroup ?? null;
      if (!key) return null;
      if (payload.kind === "group") {
        if (!key.startsWith("g:") || key === `g:${payload.id}`) return null;
      }
      return key;
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      setDragGhost(null);
      setDropTargetKey(null);
      setProjectDropTarget(null);
      setSectionDropTarget(null);
      if (dragging) {
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 0);
      }
    };

    const onMove = (ev: PointerEvent) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        dragging = true;
        suppressNextClickRef.current = true;
      }
      ev.preventDefault();
      setDragGhost({ label, kind: payload.kind, x: ev.clientX, y: ev.clientY });
      if (payload.kind === "section") {
        const nextSec = resolveSectionDrop(ev.clientX, ev.clientY);
        if (activeSectionDrop?.id !== nextSec?.id || activeSectionDrop?.place !== nextSec?.place) {
          activeSectionDrop = nextSec;
          setSectionDropTarget(nextSec);
        }
        return;
      }
      const nextProj = resolveProjectDrop(ev.clientX, ev.clientY);
      if (nextProj) {
        if (
          activeProjectDrop?.path !== nextProj.path ||
          activeProjectDrop?.place !== nextProj.place ||
          activeProjectDrop?.groupId !== nextProj.groupId
        ) {
          activeProjectDrop = nextProj;
          setProjectDropTarget(nextProj);
        }
        if (activeDropKey !== null) {
          activeDropKey = null;
          setDropTargetKey(null);
        }
        return;
      }
      if (activeProjectDrop !== null) {
        activeProjectDrop = null;
        setProjectDropTarget(null);
      }
      const nextKey = resolveDropKey(ev.clientX, ev.clientY);
      if (nextKey !== activeDropKey) {
        activeDropKey = nextKey;
        setDropTargetKey(nextKey);
      }
    };

    const onUp = (ev: PointerEvent) => {
      if (dragging) {
        if (payload.kind === "section") {
          const finalSec = resolveSectionDrop(ev.clientX, ev.clientY) ?? activeSectionDrop;
          if (finalSec) {
            reorderSections(payload.id, finalSec.id, finalSec.place);
          }
          cleanup();
          return;
        }
        const finalProj = resolveProjectDrop(ev.clientX, ev.clientY) ?? activeProjectDrop;
        if (payload.kind === "project" && finalProj) {
          // 拖到其他分组内的项目行上时，同步归入该分组并落到目标位置
          const srcGroup = groupAssignments[normPath(payload.path)] ?? null;
          if (srcGroup !== finalProj.groupId) {
            assignProject(payload.path, finalProj.groupId);
          }
          reorderProjects(
            payload.path,
            finalProj.path,
            finalProj.place,
            visibleProjects.map((p) => p.path),
          );
          cleanup();
          return;
        }
        const finalKey = resolveDropKey(ev.clientX, ev.clientY) ?? activeDropKey;
        if (finalKey) {
          if (payload.kind === "project") {
            if (finalKey === "ungrouped") {
              assignProject(payload.path, null);
            } else if (finalKey.startsWith("g:")) {
              const groupId = finalKey.slice(2);
              assignProject(payload.path, groupId);
              // 自动展开目标分组，让用户立刻看到项目落入分组内
              setCollapsed((prev) => ({ ...prev, [finalKey]: false }));
            }
          } else if (payload.kind === "group" && finalKey.startsWith("g:")) {
            reorderGroups(payload.id, finalKey.slice(2));
          }
        }
      }
      cleanup();
    };

    const onCancel = () => cleanup();

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const terminalToolWindowDef = toolWindows.get("terminal");
  const TerminalToolWindow = terminalToolWindowDef?.component;
  const TerminalHeaderContent = terminalToolWindowDef?.headerContent;
  const ActiveCanvasKind = editorKinds.get(activeCanvas.kind);
  const ActiveCanvasComponent = ActiveCanvasKind?.component;

  // 工作树切换弹层过滤列表
  const popoverWorktrees = useMemo(() => {
    const list = activeOwnerProject?.worktrees ?? [];
    const q = wtMenuQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (w) =>
        (w.branch ?? "").toLowerCase().includes(q) ||
        w.name.toLowerCase().includes(q) ||
        w.path.toLowerCase().includes(q),
    );
  }, [activeOwnerProject, wtMenuQuery]);

  const transientTab: TabItem | null = useMemo(() => {
    if (activeCanvas.key === AGENT_HOME_KEY) {
      return {
        id: AGENT_HOME_KEY,
        label: tx("New Task"),
        icon: "plus",
        verbatim: true,
        closable: agentTabs.length > 0,
      };
    }
    if (activeCanvas.key === CODEG_AGENTS_KEY) {
      return {
        id: CODEG_AGENTS_KEY,
        label: tx("Agents"),
        icon: "toolwindow-agents",
        verbatim: true,
        closable: true,
      };
    }
    if (activeCanvas.key === IMPORT_SESSIONS_KEY) {
      return {
        id: IMPORT_SESSIONS_KEY,
        label: tx("Import History Sessions"),
        icon: "download",
        verbatim: true,
        closable: true,
      };
    }
    return null;
  }, [activeCanvas.key, agentTabs.length, tx]);

  /**
   * 工作台内的 `⌘K`（Windows 为 `Ctrl+K`）只在「没有聚焦文本输入」时接管，
   * 避免抢走编辑器查找下一条、终端输入等原有快捷键。
   */
  const onWorkbenchKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
    if (e.key.toLowerCase() !== "k") return;
    const target = e.target as HTMLElement | null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    e.preventDefault();
    e.stopPropagation();
    setSearchOpen(true);
  };

  return (
    <div ref={gridRef} className={styles.workbench} onKeyDownCapture={onWorkbenchKeyDown}>
      {/* 左侧折叠导轨：仅在工作区收起后显现，与最右侧工具导轨风格完全对称 */}
      <nav
        className={styles.leftRail}
        data-hidden={leftSidebarOpen || undefined}
        aria-hidden={leftSidebarOpen}
        aria-label={tx("Workspace navigation")}
      >
        <button
          type="button"
          className={clsx(styles.railBtn, leftSidebarOpen && styles.railBtnActive)}
          title={tx("Workspace")}
          aria-label={tx("Workspace")}
          aria-pressed={leftSidebarOpen}
          tabIndex={leftSidebarOpen ? -1 : 0}
          onClick={() => setLeftSidebarOpen(!leftSidebarOpen)}
        >
          <Icon name="toolwindow-agents" size={18} />
        </button>
        <div className={styles.railDivider} aria-hidden="true" />
        <button
          type="button"
          className={clsx(styles.railBtn, activeCanvas.key === AGENT_HOME_KEY && styles.railBtnActive)}
          title={tx("New Conversation")}
          aria-label={tx("New Conversation")}
          tabIndex={leftSidebarOpen ? -1 : 0}
          onClick={() => startNewSessionAt(standaloneChatRoot ?? targetProjectRoot ?? project?.root ?? null, null)}
        >
          <Icon name="plus" size={17} />
        </button>
        <button
          type="button"
          className={clsx(styles.railBtn, activeCanvas.key === AGENT_AUTOMATIONS_KEY && styles.railBtnActive)}
          title={tx("Automations")}
          aria-label={tx("Automations")}
          tabIndex={leftSidebarOpen ? -1 : 0}
          onClick={openAutomationsCanvas}
        >
          <Icon name="history" size={17} />
        </button>
        <button
          type="button"
          className={clsx(styles.railBtn, activeCanvas.key === CODEG_AGENTS_KEY && styles.railBtnActive)}
          title={tx("Agents")}
          aria-label={tx("Agents")}
          tabIndex={leftSidebarOpen ? -1 : 0}
          onClick={openCodegAgentsHub}
        >
          <Icon name="settings" size={17} />
        </button>
      </nav>

      {/* 左浮岛：默认以工作区整块为主体，支持平滑收起/展开动画与右侧边框拖拽调宽 */}
      <aside
        className={clsx(styles.island, styles.leftSidebar)}
        data-collapsed={!leftSidebarOpen || undefined}
        aria-hidden={!leftSidebarOpen}
        aria-label={tx("Multi-Project Workspace Tree")}
      >
        <div className={styles.islandHeader}>
          <span className={styles.inspectorTitle}>
            <T>Workspace</T>
          </span>
          <IconButton icon="minus" title={tx("Hide")} onClick={() => setLeftSidebarOpen(false)} />
        </div>

        {(() => {
          // 顶部导航项元数据（动作通过 runNavAction 按 id 分派，避免渲染期把捕获 ref 的闭包传给数组过滤）
          const navItems: Array<{
            id: WorkbenchNavActionId;
            label: string;
            active?: boolean;
            busy?: boolean;
            renderIcon: () => React.ReactNode;
          }> = [
            {
              id: "newChat",
              label: tx("New Conversation"),
              active: activeCanvas.key === AGENT_HOME_KEY,
              renderIcon: () => <Icon name="plus" size={14} />,
            },
            {
              id: "automations",
              label: tx("Automations"),
              active: activeCanvas.key === AGENT_AUTOMATIONS_KEY,
              renderIcon: () => <Icon name="history" size={14} />,
            },
            {
              id: "agents",
              label: tx("Agents"),
              active: activeCanvas.key === CODEG_AGENTS_KEY,
              renderIcon: () => <Icon name="toolwindow-agents" size={14} />,
            },
            {
              id: "addFolder",
              label: addingFolder ? tx("Adding folder…") : tx("Add Folder / Project…"),
              busy: addingFolder,
              renderIcon: () => (addingFolder ? <Spinner size={14} /> : <Icon name="folder" size={14} />),
            },
            {
              id: "newLinkedWorkspace",
              label: tx("New Linked Workspace…"),
              renderIcon: () => <WorkbenchNodeIcon kind="linked" open={false} size={14} />,
            },
            {
              id: "importSessions",
              label: tx("Import History Sessions"),
              active: activeCanvas.key === IMPORT_SESSIONS_KEY,
              renderIcon: () => <Icon name="download" size={14} />,
            },
          ];
          const runNavAction = (id: WorkbenchNavActionId) => {
            switch (id) {
              case "newChat":
                startNewSessionAt(standaloneChatRoot ?? targetProjectRoot ?? project?.root ?? null, null);
                break;
              case "automations":
                openAutomationsCanvas();
                break;
              case "agents":
                openCodegAgentsHub();
                break;
              case "addFolder":
                void handleAddFolder();
                break;
              case "newLinkedWorkspace":
                openCreateLinkedWorkspace();
                break;
              case "importSessions":
                openImportSessionsView(null);
                break;
            }
          };
          const visibleNav = navItems.filter((it) => !hiddenNavActionSet.has(it.id));
          const overflowNav = navItems.filter((it) => hiddenNavActionSet.has(it.id));
          return (
            <div className={styles.navActions}>
              {visibleNav.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={clsx(
                    styles.navActionBtn,
                    item.active && styles.navActionActive,
                    item.busy && styles.navActionBusy,
                  )}
                  disabled={item.busy}
                  onClick={() => runNavAction(item.id)}
                >
                  {item.renderIcon()}
                  <span>{item.label}</span>
                </button>
              ))}
              {overflowNav.length > 0 && (
                <div ref={moreNavRef} className={styles.moreNavWrap}>
                  <button
                    type="button"
                    className={clsx(styles.navActionBtn, moreNavOpen && styles.navActionActive)}
                    aria-expanded={moreNavOpen}
                    onClick={() => setMoreNavOpen((v) => !v)}
                  >
                    <Icon name={moreNavOpen ? "chevron-down" : "chevron-right"} size={13} />
                    <T>More Actions</T> ({overflowNav.length})
                  </button>
                  {moreNavOpen && (
                    <div className={styles.moreNavDrawer}>
                      {overflowNav.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={clsx(
                            styles.navActionBtn,
                            item.active && styles.navActionActive,
                            item.busy && styles.navActionBusy,
                          )}
                          disabled={item.busy}
                          onClick={() => {
                            setMoreNavOpen(false);
                            runNavAction(item.id);
                          }}
                        >
                          {item.renderIcon()}
                          <span>{item.label}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })()}

        <div ref={limitPopoverAnchorRef} className={styles.limitPopoverAnchor}>
          <div className={styles.treeToolbar}>
            <input
              type="search"
              className={styles.searchInput}
              value={treeQuery}
              onChange={(e) => setTreeQuery(e.target.value)}
              placeholder={tx("Filter projects, worktrees or sessions…")}
              aria-label={tx("Filter projects, worktrees or sessions…")}
            />
            <IconButton
              icon="locate"
              title={tx("Locate current session")}
              disabled={!activeTaskId}
              onClick={locateActiveSession}
            />
            <IconButton icon="search" title={tx("Search all sessions (⌘K)")} onClick={() => setSearchOpen(true)} />
            <IconButton
              icon="sliders"
              title={tx("Session Display Limit")}
              onClick={() => setLimitMenuOpen((v) => !v)}
            />
            <IconButton
              icon="refresh"
              title={tx("Refresh")}
              disabled={loadingTree}
              onClick={() => void refreshWorkbench({ silent: false })}
            />
          </div>

          {/* Codeg 风格配置浮窗（悬停浮在树上方，不挤压下方文件夹树高度） */}
          {limitMenuOpen && (
            <div className={styles.limitPopover}>
              <div className={styles.limitCustomRow}>
                <span>
                  <T>Top actions</T>
                </span>
              </div>
              <div className={styles.limitPresets}>
                {ALL_NAV_ACTION_IDS.map((actId) => {
                  const visible = !hiddenNavActionSet.has(actId);
                  const label =
                    actId === "newChat"
                      ? tx("New Conversation")
                      : actId === "automations"
                        ? tx("Automations")
                        : actId === "agents"
                          ? tx("Agents")
                          : actId === "addFolder"
                            ? tx("Add Folder / Project…")
                            : actId === "newLinkedWorkspace"
                              ? tx("New Linked Workspace…")
                              : tx("Import History Sessions");
                  return (
                    <button
                      key={`nav-${actId}`}
                      type="button"
                      className={clsx(styles.limitChip, visible && styles.limitChipActive)}
                      onClick={() => toggleNavActionHidden(actId)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <div className={styles.limitCustomRow}>
                <span>
                  <T>Recent sessions limit</T>
                </span>
                <input
                  type="number"
                  min={0}
                  max={500}
                  className={styles.limitNumInput}
                  value={recentSessionLimit}
                  aria-label={tx("Recent sessions limit")}
                  onChange={(e) => {
                    const val = Number.parseInt(e.target.value, 10);
                    if (!Number.isNaN(val)) setRecentSessionLimit(val);
                  }}
                />
              </div>
              <div className={styles.limitPresets}>
                {LIMIT_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={clsx(styles.limitChip, recentSessionLimit === n && styles.limitChipActive)}
                    onClick={() => setRecentSessionLimit(n)}
                  >
                    {n === 0 ? <T>All</T> : n}
                  </button>
                ))}
              </div>
              <div className={styles.limitCustomRow}>
                <span>
                  <T>Group recent by time</T>
                </span>
                <button
                  type="button"
                  className={clsx(styles.limitChip, recentGroupedByTime && styles.limitChipActive)}
                  onClick={() => setRecentGroupedByTime(!recentGroupedByTime)}
                >
                  {recentGroupedByTime ? <T>Enabled</T> : <T>Disabled</T>}
                </button>
              </div>
              <div className={styles.limitCustomRow}>
                <span>
                  <T>Visible sections</T>
                </span>
              </div>
              <div className={styles.limitPresets}>
                {DEFAULT_SECTION_ORDER.map((secId) => {
                  const visible = !hiddenSectionSet.has(secId);
                  return (
                    <button
                      key={`sec-${secId}`}
                      type="button"
                      className={clsx(styles.limitChip, visible && styles.limitChipActive)}
                      onClick={() => toggleSectionHidden(secId)}
                    >
                      {secId === "pinned" ? (
                        <T>Pinned</T>
                      ) : secId === "folders" ? (
                        <T>Folders</T>
                      ) : secId === "chats" ? (
                        <T>Chats</T>
                      ) : (
                        <T>Recent</T>
                      )}
                    </button>
                  );
                })}
              </div>
              <div className={styles.limitCustomRow}>
                <span>
                  <T>Tab width</T>
                </span>
              </div>
              <div className={styles.limitPresets}>
                {(["maxWidth", "fixed", "full"] as const).map((mode) => (
                  <button
                    key={`tab-width-${mode}`}
                    type="button"
                    className={clsx(styles.limitChip, tabWidthMode === mode && styles.limitChipActive)}
                    onClick={() => setTabWidthMode(mode)}
                  >
                    {mode === "maxWidth" ? <T>Max width</T> : mode === "fixed" ? <T>Fixed width</T> : <T>Full name</T>}
                  </button>
                ))}
              </div>
              <div className={styles.limitCustomRow}>
                <span>
                  <T>Show archived sessions</T>
                </span>
                <button
                  type="button"
                  className={clsx(styles.limitChip, showArchivedSessions && styles.limitChipActive)}
                  onClick={() => setShowArchivedSessions(!showArchivedSessions)}
                >
                  {showArchivedSessions ? <T>Enabled</T> : <T>Disabled</T>}
                </button>
              </div>
              <div className={styles.limitCustomRow}>
                <span>
                  <T>Show deleted sessions</T>
                </span>
                <button
                  type="button"
                  className={clsx(styles.limitChip, showDeletedSessions && styles.limitChipActive)}
                  onClick={() => setShowDeletedSessions(!showDeletedSessions)}
                >
                  {showDeletedSessions ? <T>Enabled</T> : <T>Disabled</T>}
                </button>
              </div>
              <div className={styles.limitCustomRow}>
                <span>
                  <T>Auto-archive inactive (days)</T>
                </span>
                <input
                  type="number"
                  min={0}
                  max={3650}
                  className={styles.limitNumInput}
                  value={autoArchiveDays}
                  aria-label={tx("Auto-archive inactive (days)")}
                  onChange={(e) => {
                    const val = Number.parseInt(e.target.value, 10);
                    if (!Number.isNaN(val)) setAutoArchiveDays(val);
                  }}
                />
              </div>
              <div className={styles.limitPresets}>
                {AUTO_ARCHIVE_DAY_PRESETS.map((d) => (
                  <button
                    key={`aa-${d}`}
                    type="button"
                    className={clsx(styles.limitChip, autoArchiveDays === d && styles.limitChipActive)}
                    onClick={() => setAutoArchiveDays(d)}
                  >
                    {d === 0 ? <T>Off</T> : `${d}d`}
                  </button>
                ))}
              </div>
              <div className={styles.limitCustomRow}>
                <span>
                  <T>Auto-delete archived (days)</T>
                </span>
                <input
                  type="number"
                  min={0}
                  max={3650}
                  className={styles.limitNumInput}
                  value={autoDeleteArchivedDays}
                  aria-label={tx("Auto-delete archived (days)")}
                  onChange={(e) => {
                    const val = Number.parseInt(e.target.value, 10);
                    if (!Number.isNaN(val)) setAutoDeleteArchivedDays(val);
                  }}
                />
              </div>
              <div className={styles.limitPresets}>
                {AUTO_DELETE_DAY_PRESETS.map((d) => (
                  <button
                    key={`ad-${d}`}
                    type="button"
                    className={clsx(styles.limitChip, autoDeleteArchivedDays === d && styles.limitChipActive)}
                    onClick={() => setAutoDeleteArchivedDays(d)}
                  >
                    {d === 0 ? <T>Off</T> : `${d}d`}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className={styles.treeScroll}>
          {!isTauri() && (
            <div className={styles.highlightCard}>
              <span className={styles.rowSub}>
                <T>
                  Browser preview mode: no local backend connected. Open TangWorks desktop app or run openidea-server
                  --web to add folders and import sessions.
                </T>
              </span>
            </div>
          )}

          {isTauri() && staleBackend && (
            <div className={styles.highlightCard}>
              <span className={styles.rowSub}>
                <T>
                  Restart with the newly built TangWorks binary to enable adding folders and cross-project agent
                  sessions.
                </T>
              </span>
            </div>
          )}

          {folderNotice && (
            <div className={styles.folderNoticeBar}>
              <Icon name="green-checkmark" size={13} />
              <span className={styles.sessionTitle}>{folderNotice}</span>
            </div>
          )}

          {folderError && (
            <div className={styles.errorBanner} style={{ margin: "0 var(--space-1-5) var(--space-1)" }}>
              <span className={styles.errorBannerText}>{folderError}</span>
              <IconButton icon="close" title={tx("Close")} onClick={() => setFolderError(null)} />
            </div>
          )}

          {/* 左侧三大折叠分区：支持拖拽排序（文件夹 / 聊天 / 最近）与隐藏/恢复 */}
          {sectionOrder
            .filter((secId) => !hiddenSectionSet.has(secId))
            .map((secId) => {
              const secDropPlace = sectionDropTarget?.id === secId ? sectionDropTarget.place : null;
              if (secId === "pinned") {
                return (
                  <div key="section-pinned">
                    {/* 顶级分区：置顶（与文件夹 / 聊天 / 最近同级，支持拖拽排序与折叠隐藏） */}
                    <div
                      data-drop-section="pinned"
                      className={clsx(
                        styles.sectionBar,
                        secDropPlace === "before" && styles.dropInsertBefore,
                        secDropPlace === "after" && styles.dropInsertAfter,
                      )}
                      onPointerDown={(e) => startPointerDrag(e, { kind: "section", id: "pinned" }, tx("Pinned"))}
                    >
                      <button
                        type="button"
                        className={styles.sectionToggleBtn}
                        onClick={() => {
                          if (suppressNextClickRef.current) return;
                          setSectionsOpen((s) => ({ ...s, pinned: !s.pinned }));
                        }}
                      >
                        <Icon name="pin" size={12} />
                        <span>
                          <T>Pinned</T>
                        </span>
                        {pinnedTimeline.length > 0 && <span className={styles.miniCount}>{pinnedTimeline.length}</span>}
                        <Icon name={sectionsOpen.pinned ? "chevron-down" : "chevron-right"} size={12} />
                      </button>
                      <div className={styles.headerActions}>
                        <IconButton
                          icon="eye"
                          title={tx("Hide Section")}
                          onClick={() => toggleSectionHidden("pinned")}
                        />
                      </div>
                    </div>

                    {sectionsOpen.pinned && (
                      <div className={styles.flatSectionList}>
                        {pinnedTimeline.length === 0 ? (
                          <div className={styles.emptyGroupHint}>
                            <T>No pinned conversations</T>
                          </div>
                        ) : (
                          pinnedTimeline.map((item) => {
                            const isImporting = item.kind === "external" && importingId === item.extKey;
                            const isActive = item.kind === "live" && activeTaskId === item.task.id;
                            const liveTask = item.kind === "live" ? item.task : null;
                            return (
                              <div
                                key={`pinned:${item.key}`}
                                className={clsx(
                                  styles.sessionRowWrap,
                                  isActive && styles.sessionRowWrapActive,
                                  item.archived && styles.archivedMeta,
                                  liveTask && locateFlashId === liveTask.id && styles.sessionRowLocated,
                                )}
                                data-session-row={liveTask ? liveTask.id : undefined}
                              >
                                <button
                                  type="button"
                                  className={clsx(styles.sessionRow, isActive && styles.sessionRowActive)}
                                  title={`${item.title}${item.projectLabel ? ` (${item.projectLabel})` : ""}`}
                                  onClick={() =>
                                    item.kind === "live"
                                      ? void openLiveTask(item.task)
                                      : void handleImportExternal(item.ext, item.worktreeRoot)
                                  }
                                  onContextMenu={(e) => {
                                    if (item.kind === "live") showLiveTaskContextMenu(e, item.task);
                                  }}
                                >
                                  {isImporting ? (
                                    <Spinner size={12} />
                                  ) : (
                                    <Icon name={agentBrandIcon(item.provider)} size={13} />
                                  )}
                                  <span className={styles.sessionTitle}>{item.title}</span>
                                  {item.archived && <span className={styles.pill}>{tx("Archived")}</span>}
                                  {liveTask?.status === "needsInput" ? (
                                    <span className={styles.sessionActivity} title={tx("Waiting for your input")}>
                                      <span className={clsx(styles.sessionDot, styles.sessionDot_warn)} />
                                    </span>
                                  ) : item.busy ? (
                                    <span className={styles.sessionActivity} title={tx("Running")}>
                                      <Spinner size={10} />
                                    </span>
                                  ) : liveTask?.status === "failed" && liveTask.unread ? (
                                    <span className={styles.sessionActivity} title={tx("Failed")}>
                                      <span className={clsx(styles.sessionDot, styles.sessionDot_danger)} />
                                    </span>
                                  ) : liveTask?.unread ? (
                                    <span className={styles.sessionActivity} title={tx("Unread")}>
                                      <span className={clsx(styles.sessionDot, styles.sessionDot_unread)} />
                                    </span>
                                  ) : null}
                                  {item.projectLabel && (
                                    <span className={styles.recentProjectTag}>{item.projectLabel}</span>
                                  )}
                                  <span className={styles.sessionAge}>{shortAge(item.updatedMs)}</span>
                                </button>
                                <div className={styles.rowHoverActions}>
                                  <IconButton
                                    icon="pin"
                                    className={styles.pinActionActive}
                                    title={tx("Unpin Conversation")}
                                    onClick={() => togglePinSession(item.key)}
                                  />
                                  {item.archived ? (
                                    <>
                                      <IconButton
                                        icon="undo"
                                        title={tx("Unarchive Conversation")}
                                        onClick={() =>
                                          item.kind === "live"
                                            ? void handleUnarchiveLiveTask(item.task)
                                            : handleUnarchiveExternal(item.extKey)
                                        }
                                      />
                                      <IconButton
                                        icon="close"
                                        title={tx("Delete Archived Conversation")}
                                        onClick={() =>
                                          item.kind === "live"
                                            ? void handleDeleteArchivedLiveTask(item.task)
                                            : handleDeleteArchivedExternal(item.extKey)
                                        }
                                      />
                                    </>
                                  ) : (
                                    <IconButton
                                      icon="archive"
                                      title={tx("Archive Conversation")}
                                      onClick={() =>
                                        item.kind === "live"
                                          ? void handleArchiveLiveTask(item.task)
                                          : handleArchiveExternal(item.ext)
                                      }
                                    />
                                  )}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                );
              }
              if (secId === "folders") {
                return (
                  <div key="section-folders">
                    {/* 分区 1：文件夹（平铺显示所选文件夹与联合空间；支持自定义分组、拖拽归组/排序、隐藏分区） */}
                    <div
                      data-drop-group="ungrouped"
                      data-drop-section="folders"
                      className={clsx(
                        styles.sectionBar,
                        dropTargetKey === "ungrouped" && styles.dropTarget,
                        secDropPlace === "before" && styles.dropInsertBefore,
                        secDropPlace === "after" && styles.dropInsertAfter,
                      )}
                      onPointerDown={(e) => startPointerDrag(e, { kind: "section", id: "folders" }, tx("Folders"))}
                    >
                      <button
                        type="button"
                        className={styles.sectionToggleBtn}
                        onClick={() => {
                          if (suppressNextClickRef.current) return;
                          setSectionsOpen((s) => ({ ...s, folders: !s.folders }));
                        }}
                      >
                        <span>
                          <T>Folders</T>
                        </span>
                        <Icon name={sectionsOpen.folders ? "chevron-down" : "chevron-right"} size={12} />
                      </button>
                      <div className={styles.headerActions}>
                        {loadingTree && <Spinner size={12} />}
                        <IconButton
                          icon="plus"
                          title={tx("Create Folder Group")}
                          onClick={() => {
                            setSectionsOpen((s) => ({ ...s, folders: true }));
                            setCreatingGroup((v) => !v);
                          }}
                        />
                        <IconButton
                          icon="eye"
                          title={tx("Hide Section")}
                          onClick={() => toggleSectionHidden("folders")}
                        />
                      </div>
                    </div>

                    {sectionsOpen.folders &&
                      (() => {
                        const renderProjectNode = (
                          {
                            project: proj,
                            worktrees,
                          }: {
                            project: WorkbenchProject;
                            totalWorktrees: number;
                            worktrees: Array<{
                              wt: WorkbenchWorktree;
                              liveTasks: AgentTask[];
                              extSessions: ExternalSession[];
                            }>;
                          },
                          indented: boolean,
                        ) => {
                          const projKey = `p:${proj.path}`;
                          const projClosed = !!collapsed[projKey];
                          const isJustAdded = justAddedPath === normPath(proj.path);
                          const projColor = projectColors[normPath(proj.path)] ?? null;
                          const assignedGroupId = groupAssignments[normPath(proj.path)] ?? "";
                          const projDropPlace =
                            projectDropTarget && normPath(projectDropTarget.path) === normPath(proj.path)
                              ? projectDropTarget.place
                              : null;
                          // 方案 D：汇总该项目下所有工作树的活跃/未读状态（展开亮左侧光轨、折叠显左侧呼吸条+右侧胶囊）
                          const projActivity = summarizeTasksActivity(worktrees.flatMap((w) => w.liveTasks));
                          return (
                            <div key={projKey} className={indented ? styles.projectBlock : styles.topLevelProjectBlock}>
                              {!projClosed && projActivity.primary && (
                                <span
                                  className={clsx(
                                    styles.activityRail,
                                    indented && styles.activityRailIndented,
                                    styles[`activityRail_${projActivity.primary}` as keyof typeof styles],
                                  )}
                                  aria-hidden="true"
                                />
                              )}
                              <div
                                data-drop-project={proj.path}
                                data-project-group={assignedGroupId}
                                className={clsx(
                                  styles.treeRow,
                                  projClosed &&
                                    projActivity.primary && [
                                      styles.railCollapsed,
                                      styles[`railCollapsed_${projActivity.primary}` as keyof typeof styles],
                                    ],
                                  isJustAdded && styles.justAddedRow,
                                  projDropPlace === "before" && styles.dropInsertBefore,
                                  projDropPlace === "after" && styles.dropInsertAfter,
                                  projColor && styles[`colorRow_${projColor}` as keyof typeof styles],
                                )}
                                onPointerDown={(e) =>
                                  startPointerDrag(e, { kind: "project", path: proj.path }, proj.name)
                                }
                                onContextMenu={(e) => openProjectContextMenu(e, proj)}
                              >
                                <button
                                  type="button"
                                  className={styles.treeRowMain}
                                  title={proj.path}
                                  onClick={() => {
                                    if (suppressNextClickRef.current) return;
                                    toggleCollapse(projKey);
                                  }}
                                >
                                  <Icon name={projClosed ? "chevron-right" : "chevron-down"} size={12} />
                                  {proj.isLinkedWorkspace ? (
                                    <WorkbenchNodeIcon kind="linked" open={!projClosed} size={14} />
                                  ) : (
                                    <WorkbenchNodeIcon kind="folder" open={!projClosed} size={14} />
                                  )}
                                  {projColor && (
                                    <span
                                      className={clsx(
                                        styles.colorDot,
                                        styles[`colorDot_${projColor}` as keyof typeof styles],
                                      )}
                                    />
                                  )}
                                  <span className={styles.projectName}>{proj.name}</span>
                                  {proj.isLinkedWorkspace && (
                                    <span
                                      className={styles.linkedBadge}
                                      title={
                                        proj.linkedMembers.length > 0
                                          ? proj.linkedMembers.map((m) => `${m.alias} → ${m.sourcePath}`).join("\n")
                                          : tx("Linked Workspace")
                                      }
                                    >
                                      {proj.linkedMembers.length}
                                    </span>
                                  )}
                                  {projClosed && projActivity.primary && (
                                    <span
                                      className={clsx(
                                        styles.activityPill,
                                        styles[`activityPill_${projActivity.primary}` as keyof typeof styles],
                                      )}
                                      title={
                                        projActivity.primary === "warn"
                                          ? tx("Waiting for your input")
                                          : projActivity.primary === "running"
                                            ? tx("Running")
                                            : projActivity.primary === "danger"
                                              ? tx("Failed")
                                              : tx("Unread")
                                      }
                                    >
                                      {projActivity.primary === "running" ? (
                                        <Spinner size={9} />
                                      ) : (
                                        <span
                                          className={clsx(
                                            styles.sessionDot,
                                            styles[`sessionDot_${projActivity.primary}` as keyof typeof styles],
                                          )}
                                          aria-hidden="true"
                                        />
                                      )}
                                      <span>
                                        {projActivity.primary === "warn"
                                          ? projActivity.warn
                                          : projActivity.primary === "running"
                                            ? projActivity.running
                                            : projActivity.primary === "danger"
                                              ? projActivity.failed
                                              : projActivity.unread}
                                      </span>
                                    </span>
                                  )}
                                  {!proj.isLinkedWorkspace && worktrees.length > 1 && (
                                    <span className={styles.miniCount}>{worktrees.length}</span>
                                  )}
                                </button>
                                <div className={styles.rowHoverActions}>
                                  {proj.isLinkedWorkspace && (
                                    <IconButton
                                      icon="edit"
                                      title={tx("Manage Linked Workspace")}
                                      onClick={() => openEditLinkedWorkspace(proj)}
                                    />
                                  )}
                                  <IconButton
                                    icon="toolwindow-project"
                                    title={tx("View Project Tree")}
                                    onClick={() => openProjectTreeAt(proj.path)}
                                  />
                                  <IconButton
                                    icon="plus"
                                    title={tx("New Conversation Here")}
                                    onClick={() => startNewSessionAt(proj.path, proj.branch, proj.path)}
                                  />
                                  <IconButton
                                    icon="external-link"
                                    title={tx("Open in Editor Window")}
                                    onClick={() => void openInNewEditorWindow(proj.path)}
                                  />
                                  <IconButton
                                    icon="close"
                                    title={tx("Remove from Workbench")}
                                    onClick={() => void handleRemoveProject(proj.path)}
                                  />
                                </div>
                              </div>

                              {!projClosed &&
                                worktrees.map(({ wt, liveTasks, extSessions }) => {
                                  const wtKey = `w:${wt.path}`;
                                  // 联合空间与非 Git 普通目录均不展示工作树子层，直接平铺展示其下属会话
                                  const hideWorktreeRow = proj.isLinkedWorkspace || !proj.isGit;
                                  const wtClosed = hideWorktreeRow ? false : !!collapsed[wtKey];
                                  const isSelectedTarget =
                                    activeCanvas.key === AGENT_HOME_KEY &&
                                    normPath(targetProjectRoot) === normPath(wt.path);
                                  const isWtJustAdded = justAddedPath === normPath(wt.path);
                                  const wtDisplay = wt.branch
                                    ? `${wt.branch} [ ${wt.main ? "root" : wt.name} ]`
                                    : wt.main
                                      ? `${wt.name} [ root ]`
                                      : wt.name;
                                  const sessCount = liveTasks.length + extSessions.length;
                                  const wtActivity = summarizeTasksActivity(liveTasks);

                                  return (
                                    <div key={wtKey} className={styles.worktreeBlock}>
                                      {!hideWorktreeRow && !wtClosed && wtActivity.primary && (
                                        <span
                                          className={clsx(
                                            styles.activityRail,
                                            styles.activityRailWorktree,
                                            styles[`activityRail_${wtActivity.primary}` as keyof typeof styles],
                                          )}
                                          aria-hidden="true"
                                        />
                                      )}
                                      {!hideWorktreeRow && (
                                        <div
                                          className={clsx(
                                            styles.treeRow,
                                            wtClosed &&
                                              wtActivity.primary && [
                                                styles.railCollapsed,
                                                styles[`railCollapsed_${wtActivity.primary}` as keyof typeof styles],
                                              ],
                                            isSelectedTarget && styles.treeRowSelected,
                                            isWtJustAdded && styles.justAddedRow,
                                          )}
                                          onContextMenu={(e) => openWorktreeContextMenu(e, proj, wt)}
                                        >
                                          <button
                                            type="button"
                                            className={styles.treeRowMain}
                                            title={wt.path}
                                            onClick={() => toggleCollapse(wtKey)}
                                          >
                                            <Icon name={wtClosed ? "chevron-right" : "chevron-down"} size={11} />
                                            <WorkbenchNodeIcon
                                              kind={proj.isGit ? "worktree" : "folder"}
                                              open={!wtClosed}
                                              size={13}
                                            />
                                            <span className={styles.wtLabel}>{wtDisplay}</span>
                                            {wtClosed && wtActivity.primary && (
                                              <span
                                                className={clsx(
                                                  styles.activityPill,
                                                  styles[`activityPill_${wtActivity.primary}` as keyof typeof styles],
                                                )}
                                                title={
                                                  wtActivity.primary === "warn"
                                                    ? tx("Waiting for your input")
                                                    : wtActivity.primary === "running"
                                                      ? tx("Running")
                                                      : wtActivity.primary === "danger"
                                                        ? tx("Failed")
                                                        : tx("Unread")
                                                }
                                              >
                                                {wtActivity.primary === "running" ? (
                                                  <Spinner size={9} />
                                                ) : (
                                                  <span
                                                    className={clsx(
                                                      styles.sessionDot,
                                                      styles[`sessionDot_${wtActivity.primary}` as keyof typeof styles],
                                                    )}
                                                    aria-hidden="true"
                                                  />
                                                )}
                                                <span>
                                                  {wtActivity.primary === "warn"
                                                    ? wtActivity.warn
                                                    : wtActivity.primary === "running"
                                                      ? wtActivity.running
                                                      : wtActivity.primary === "danger"
                                                        ? wtActivity.failed
                                                        : wtActivity.unread}
                                                </span>
                                              </span>
                                            )}
                                            {sessCount > 0 && <span className={styles.miniCount}>{sessCount}</span>}
                                          </button>
                                          <div className={styles.rowHoverActions}>
                                            <IconButton
                                              icon="toolwindow-project"
                                              title={tx("View Project Tree")}
                                              onClick={() => openProjectTreeAt(wt.path)}
                                            />
                                            <IconButton
                                              icon="plus"
                                              title={tx("New Conversation in Worktree")}
                                              onClick={() => startNewSessionAt(wt.path, wt.branch, proj.path)}
                                            />
                                            <IconButton
                                              icon="external-link"
                                              title={tx("Open in Editor Window")}
                                              onClick={() => void openInNewEditorWindow(wt.path)}
                                            />
                                            {!wt.main && (
                                              <IconButton
                                                icon="close"
                                                title={tx("Remove Worktree from Sidebar")}
                                                onClick={() => removeWorktree(proj.path, wt.path)}
                                              />
                                            )}
                                          </div>
                                        </div>
                                      )}

                                      {!wtClosed &&
                                        (() => {
                                          const liveById = new Map(liveTasks.map((t) => [t.id, t]));
                                          const childrenByParent = new Map<string, AgentTask[]>();
                                          const topLiveTasks: AgentTask[] = [];
                                          for (const t of liveTasks) {
                                            if (
                                              t.parentTaskId &&
                                              (t.relation === "delegation" || t.relation === "ask") &&
                                              liveById.has(t.parentTaskId)
                                            ) {
                                              const list = childrenByParent.get(t.parentTaskId) ?? [];
                                              list.push(t);
                                              childrenByParent.set(t.parentTaskId, list);
                                            } else {
                                              topLiveTasks.push(t);
                                            }
                                          }
                                          const merged: Array<
                                            | { kind: "live"; key: string; updatedMs: number; task: AgentTask }
                                            | { kind: "ext"; key: string; updatedMs: number; ext: ExternalSession }
                                          > = [
                                            ...topLiveTasks.map((task) => ({
                                              kind: "live" as const,
                                              key: `live:${task.id}`,
                                              updatedMs: task.updatedMs ?? task.createdMs ?? 0,
                                              task,
                                            })),
                                            ...extSessions.map((ext) => ({
                                              kind: "ext" as const,
                                              key: `ext:${ext.provider}:${ext.sessionId}`,
                                              updatedMs: ext.updatedMs ?? 0,
                                              ext,
                                            })),
                                          ].sort((a, b) => {
                                            const ra = pinnedRankMap.get(a.key);
                                            const rb = pinnedRankMap.get(b.key);
                                            if (ra !== undefined && rb !== undefined) return ra - rb;
                                            if (ra !== undefined) return -1;
                                            if (rb !== undefined) return 1;
                                            return b.updatedMs - a.updatedMs;
                                          });

                                          const isExpanded = !!expandedWorktrees[wtKey] || !!treeQuery.trim();
                                          const cap =
                                            !isExpanded && recentSessionLimit > 0 ? recentSessionLimit : merged.length;
                                          const visibleEntries = merged.slice(0, cap);
                                          const hiddenCount = merged.length - visibleEntries.length;

                                          const renderLiveTaskRow = (task: AgentTask, nestedChild = false) => {
                                            const isActive = activeTaskId === task.id;
                                            const isArchived = task.status === "archived";
                                            const isDeleted = task.deletedMs != null;
                                            const pinKey = `live:${task.id}`;
                                            const isPinned = pinnedRankMap.has(pinKey);
                                            const busy =
                                              task.status === "running" ||
                                              task.status === "starting" ||
                                              task.status === "needsInput";
                                            const children = nestedChild ? [] : (childrenByParent.get(task.id) ?? []);
                                            const hasChildren = children.length > 0;
                                            const childrenOpen =
                                              !!expandedParents[task.id] ||
                                              !!treeQuery.trim() ||
                                              children.some((c) => c.id === activeTaskId);
                                            return (
                                              <div key={task.id}>
                                                <div
                                                  className={clsx(
                                                    styles.sessionRowWrap,
                                                    isActive && styles.sessionRowWrapActive,
                                                    isArchived && styles.archivedMeta,
                                                    isDeleted && styles.deletedMeta,
                                                    locateFlashId === task.id && styles.sessionRowLocated,
                                                  )}
                                                  data-session-row={task.id}
                                                  onContextMenu={(e) => showLiveTaskContextMenu(e, task)}
                                                >
                                                  {/* 子会话展开/收起按钮置于行最左侧，与树节点折叠箭头保持同一侧触发 */}
                                                  {hasChildren && (
                                                    <button
                                                      type="button"
                                                      className={styles.childToggle}
                                                      title={tx("Sub-sessions")}
                                                      aria-expanded={childrenOpen}
                                                      onClick={() =>
                                                        setExpandedParents((prev) => ({
                                                          ...prev,
                                                          [task.id]: !childrenOpen,
                                                        }))
                                                      }
                                                    >
                                                      <Icon
                                                        name={childrenOpen ? "chevron-down" : "chevron-right"}
                                                        size={11}
                                                      />
                                                      <span>{children.length}</span>
                                                    </button>
                                                  )}
                                                  <button
                                                    type="button"
                                                    className={clsx(
                                                      styles.sessionRow,
                                                      isActive && styles.sessionRowActive,
                                                    )}
                                                    title={task.title}
                                                    onClick={() => void openLiveTaskRow(task)}
                                                  >
                                                    <Icon
                                                      name={
                                                        nestedChild
                                                          ? task.relation === "ask"
                                                            ? "help"
                                                            : "branch"
                                                          : agentBrandIcon(task.provider)
                                                      }
                                                      size={13}
                                                    />
                                                    <span className={styles.sessionTitle}>{task.title}</span>
                                                    {isPinned && (
                                                      <Icon name="pin" size={11} className={styles.pinnedIcon} />
                                                    )}
                                                    {(task.tags ?? []).map((tag) => {
                                                      const dot = SESSION_TAG_DOT[tag as WorkbenchColorTag];
                                                      return dot ? (
                                                        <span
                                                          key={tag}
                                                          className={clsx(styles.sessionTagDot, dot)}
                                                          title={tag}
                                                        />
                                                      ) : null;
                                                    })}
                                                    {isArchived && (
                                                      <span className={styles.pill}>{tx("Archived")}</span>
                                                    )}
                                                    {isDeleted && (
                                                      <span className={clsx(styles.pill, styles.pillDeleted)}>
                                                        {tx("Deleted")}
                                                      </span>
                                                    )}
                                                    {/* 方案 D：会话行单态状态指示（不再同时出现双圆点） */}
                                                    {task.status === "needsInput" ? (
                                                      <span
                                                        className={styles.sessionActivity}
                                                        title={tx("Waiting for your input")}
                                                      >
                                                        <span
                                                          className={clsx(styles.sessionDot, styles.sessionDot_warn)}
                                                        />
                                                      </span>
                                                    ) : busy ? (
                                                      <span className={styles.sessionActivity} title={tx("Running")}>
                                                        <Spinner size={10} />
                                                      </span>
                                                    ) : task.status === "failed" && task.unread ? (
                                                      <span className={styles.sessionActivity} title={tx("Failed")}>
                                                        <span
                                                          className={clsx(styles.sessionDot, styles.sessionDot_danger)}
                                                        />
                                                      </span>
                                                    ) : task.unread ? (
                                                      <span className={styles.sessionActivity} title={tx("Unread")}>
                                                        <span
                                                          className={clsx(styles.sessionDot, styles.sessionDot_unread)}
                                                        />
                                                      </span>
                                                    ) : null}
                                                    <span className={styles.sessionAge}>
                                                      {shortAge(task.updatedMs)}
                                                    </span>
                                                  </button>
                                                  <div className={styles.rowHoverActions}>
                                                    {!nestedChild && !isDeleted && (
                                                      <IconButton
                                                        icon="pin"
                                                        className={isPinned ? styles.pinActionActive : undefined}
                                                        title={
                                                          isPinned ? tx("Unpin Conversation") : tx("Pin Conversation")
                                                        }
                                                        onClick={() => togglePinSession(pinKey)}
                                                      />
                                                    )}
                                                    {isDeleted ? (
                                                      <IconButton
                                                        icon="undo"
                                                        title={tx("Restore Conversation")}
                                                        onClick={() => void handleRestoreDeletedTask(task)}
                                                      />
                                                    ) : isArchived ? (
                                                      <>
                                                        <IconButton
                                                          icon="undo"
                                                          title={tx("Unarchive Conversation")}
                                                          onClick={() => void handleUnarchiveLiveTask(task)}
                                                        />
                                                        <IconButton
                                                          icon="close"
                                                          title={tx("Delete Archived Conversation")}
                                                          onClick={() => void handleDeleteArchivedLiveTask(task)}
                                                        />
                                                      </>
                                                    ) : (
                                                      <IconButton
                                                        icon="archive"
                                                        title={tx("Archive Conversation")}
                                                        onClick={() => void handleArchiveLiveTask(task)}
                                                      />
                                                    )}
                                                  </div>
                                                </div>
                                                {hasChildren && childrenOpen && (
                                                  <div className={styles.childSessionList}>
                                                    {children.map((child) => renderLiveTaskRow(child, true))}
                                                  </div>
                                                )}
                                              </div>
                                            );
                                          };

                                          return (
                                            <div className={styles.sessionList}>
                                              {visibleEntries.map((entry) => {
                                                if (entry.kind === "live") {
                                                  return renderLiveTaskRow(entry.task);
                                                }
                                                const { ext } = entry;
                                                const extKey = `${ext.provider}:${ext.sessionId}`;
                                                const extPinKey = `ext:${extKey}`;
                                                const isExtPinned = pinnedRankMap.has(extPinKey);
                                                const isArchived = archivedExtSet.has(extKey);
                                                const isDeleted = deletedExtSet.has(extKey);
                                                const busy = importingId === extKey;
                                                return (
                                                  <div
                                                    key={extKey}
                                                    className={clsx(
                                                      styles.sessionRowWrap,
                                                      isArchived && styles.archivedMeta,
                                                      isDeleted && styles.deletedMeta,
                                                    )}
                                                  >
                                                    <button
                                                      type="button"
                                                      className={styles.sessionRow}
                                                      title={`${ext.provider} · ${ext.title}`}
                                                      disabled={busy}
                                                      onClick={() => {
                                                        // 已删除的外部会话：先恢复再导入，避免导入后又从列表消失
                                                        if (isDeleted) restoreDeletedExternal(extKey);
                                                        void handleImportExternal(ext, wt.path);
                                                      }}
                                                    >
                                                      {busy ? (
                                                        <Spinner size={12} />
                                                      ) : (
                                                        <Icon name={agentBrandIcon(ext.provider)} size={13} />
                                                      )}
                                                      <span className={styles.sessionTitle}>{ext.title}</span>
                                                      {isExtPinned && (
                                                        <Icon name="pin" size={11} className={styles.pinnedIcon} />
                                                      )}
                                                      {isArchived && (
                                                        <span className={styles.pill}>{tx("Archived")}</span>
                                                      )}
                                                      {isDeleted && (
                                                        <span className={clsx(styles.pill, styles.pillDeleted)}>
                                                          {tx("Deleted")}
                                                        </span>
                                                      )}
                                                      <span className={styles.sessionAge}>
                                                        {shortAge(ext.updatedMs)}
                                                      </span>
                                                    </button>
                                                    <div className={styles.rowHoverActions}>
                                                      {!isDeleted && (
                                                        <IconButton
                                                          icon="pin"
                                                          className={isExtPinned ? styles.pinActionActive : undefined}
                                                          title={
                                                            isExtPinned
                                                              ? tx("Unpin Conversation")
                                                              : tx("Pin Conversation")
                                                          }
                                                          onClick={() => togglePinSession(extPinKey)}
                                                        />
                                                      )}
                                                      {isDeleted ? (
                                                        <IconButton
                                                          icon="undo"
                                                          title={tx("Restore Conversation")}
                                                          onClick={() => restoreDeletedExternal(extKey)}
                                                        />
                                                      ) : isArchived ? (
                                                        <>
                                                          <IconButton
                                                            icon="undo"
                                                            title={tx("Unarchive Conversation")}
                                                            onClick={() => handleUnarchiveExternal(extKey)}
                                                          />
                                                          <IconButton
                                                            icon="close"
                                                            title={tx("Delete Archived Conversation")}
                                                            onClick={() => handleDeleteArchivedExternal(extKey)}
                                                          />
                                                        </>
                                                      ) : (
                                                        <IconButton
                                                          icon="archive"
                                                          title={tx("Archive Conversation")}
                                                          onClick={() => handleArchiveExternal(ext)}
                                                        />
                                                      )}
                                                    </div>
                                                  </div>
                                                );
                                              })}

                                              {hiddenCount > 0 && (
                                                <button
                                                  type="button"
                                                  className={styles.showMoreBtn}
                                                  onClick={() =>
                                                    setExpandedWorktrees((prev) => ({ ...prev, [wtKey]: true }))
                                                  }
                                                >
                                                  <T>Show more</T> (+{hiddenCount})
                                                </button>
                                              )}

                                              {isExpanded &&
                                                !treeQuery.trim() &&
                                                recentSessionLimit > 0 &&
                                                merged.length > recentSessionLimit && (
                                                  <button
                                                    type="button"
                                                    className={styles.showMoreBtn}
                                                    onClick={() =>
                                                      setExpandedWorktrees((prev) => ({ ...prev, [wtKey]: false }))
                                                    }
                                                  >
                                                    <T>Show less</T>
                                                  </button>
                                                )}

                                              {merged.length === 0 && (
                                                <button
                                                  type="button"
                                                  className={styles.emptyWorktreeAction}
                                                  onClick={() => startNewSessionAt(wt.path, wt.branch, proj.path)}
                                                >
                                                  <T>New Conversation</T>
                                                </button>
                                              )}
                                            </div>
                                          );
                                        })()}
                                    </div>
                                  );
                                })}
                            </div>
                          );
                        };

                        return (
                          <>
                            {creatingGroup && (
                              <form
                                className={styles.inlineForm}
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  if (createGroup(newGroupName)) {
                                    setNewGroupName("");
                                    setCreatingGroup(false);
                                  }
                                }}
                              >
                                <input
                                  type="text"
                                  className={styles.searchInput}
                                  value={newGroupName}
                                  onChange={(e) => setNewGroupName(e.target.value)}
                                  placeholder={tx("New group name…")}
                                  autoFocus
                                />
                                <Button size="small" variant="primary" type="submit" disabled={!newGroupName.trim()}>
                                  <T>Create</T>
                                </Button>
                              </form>
                            )}

                            {customGroupBuckets.length === 0 && ungroupedProjects.length === 0 && !loadingTree ? (
                              <div className={styles.emptyHint}>
                                <T>Click Add Folder / Project to load multiple projects and worktrees together.</T>
                              </div>
                            ) : (
                              <>
                                {/* 用户手动创建的自定义分组 */}
                                {customGroupBuckets.map((bucket) => {
                                  const groupKey = `g:${bucket.id}`;
                                  const groupClosed = !!collapsed[groupKey];
                                  const isDropHere = dropTargetKey === groupKey;
                                  const grpColor = groupColors[bucket.id] ?? null;
                                  // 方案 D：汇总该自定义分组下所有项目的活跃/未读状态（展开亮光轨、折叠显左侧呼吸条+右侧胶囊）
                                  const groupActivity = summarizeTasksActivity(
                                    bucket.entries.flatMap((entry) => entry.worktrees.flatMap((w) => w.liveTasks)),
                                  );
                                  return (
                                    <div
                                      key={groupKey}
                                      data-drop-group={groupKey}
                                      className={clsx(styles.groupBlock, isDropHere && styles.dropTarget)}
                                    >
                                      {!groupClosed && groupActivity.primary && (
                                        <span
                                          className={clsx(
                                            styles.activityRail,
                                            styles[`activityRail_${groupActivity.primary}` as keyof typeof styles],
                                          )}
                                          aria-hidden="true"
                                        />
                                      )}
                                      <div
                                        className={clsx(
                                          styles.treeRow,
                                          groupClosed &&
                                            groupActivity.primary && [
                                              styles.railCollapsed,
                                              styles[`railCollapsed_${groupActivity.primary}` as keyof typeof styles],
                                            ],
                                          grpColor && styles[`colorRow_${grpColor}` as keyof typeof styles],
                                        )}
                                        onPointerDown={(e) =>
                                          startPointerDrag(e, { kind: "group", id: bucket.id }, bucket.name)
                                        }
                                        onContextMenu={(e) => openGroupContextMenu(e, bucket.id, bucket.name)}
                                      >
                                        <button
                                          type="button"
                                          className={styles.groupRowMain}
                                          onClick={() => {
                                            if (suppressNextClickRef.current) return;
                                            toggleCollapse(groupKey);
                                          }}
                                        >
                                          <Icon name={groupClosed ? "chevron-right" : "chevron-down"} size={12} />
                                          {grpColor && (
                                            <span
                                              className={clsx(
                                                styles.colorDot,
                                                styles[`colorDot_${grpColor}` as keyof typeof styles],
                                              )}
                                            />
                                          )}
                                          <WorkbenchNodeIcon kind="group" open={!groupClosed} size={14} />
                                          <span className={styles.treeLabel}>{bucket.name}</span>
                                          {groupClosed && groupActivity.primary && (
                                            <span
                                              className={clsx(
                                                styles.activityPill,
                                                styles[`activityPill_${groupActivity.primary}` as keyof typeof styles],
                                              )}
                                              title={
                                                groupActivity.primary === "warn"
                                                  ? tx("Waiting for your input")
                                                  : groupActivity.primary === "running"
                                                    ? tx("Running")
                                                    : groupActivity.primary === "danger"
                                                      ? tx("Failed")
                                                      : tx("Unread")
                                              }
                                            >
                                              {groupActivity.primary === "running" ? (
                                                <Spinner size={9} />
                                              ) : (
                                                <span
                                                  className={clsx(
                                                    styles.sessionDot,
                                                    styles[
                                                      `sessionDot_${groupActivity.primary}` as keyof typeof styles
                                                    ],
                                                  )}
                                                  aria-hidden="true"
                                                />
                                              )}
                                              <span>
                                                {groupActivity.primary === "warn"
                                                  ? groupActivity.warn
                                                  : groupActivity.primary === "running"
                                                    ? groupActivity.running
                                                    : groupActivity.primary === "danger"
                                                      ? groupActivity.failed
                                                      : groupActivity.unread}
                                              </span>
                                            </span>
                                          )}
                                          <span className={styles.miniCount}>{bucket.entries.length}</span>
                                        </button>
                                        <div className={styles.rowHoverActions}>
                                          <IconButton
                                            icon="close"
                                            title={tx("Delete Group")}
                                            onClick={() => deleteGroup(bucket.id)}
                                          />
                                        </div>
                                      </div>

                                      {!groupClosed && bucket.entries.length === 0 && (
                                        <div className={styles.emptyGroupHint}>
                                          <T>Empty</T>
                                        </div>
                                      )}

                                      {!groupClosed && bucket.entries.map((entry) => renderProjectNode(entry, true))}
                                    </div>
                                  );
                                })}

                                {/* 未分组的文件夹：直接平铺展示（不再自动按父目录强行套分组） */}
                                {ungroupedProjects.map((entry) => renderProjectNode(entry, false))}
                              </>
                            )}
                          </>
                        );
                      })()}
                  </div>
                );
              }

              if (secId === "chats") {
                return (
                  <div key="section-chats">
                    {/* 分区 2：聊天（跨项目活跃多 Agent 实时对话；支持拖拽排序与隐藏） */}
                    <div
                      data-drop-section="chats"
                      className={clsx(
                        styles.sectionBar,
                        secDropPlace === "before" && styles.dropInsertBefore,
                        secDropPlace === "after" && styles.dropInsertAfter,
                      )}
                      onPointerDown={(e) => startPointerDrag(e, { kind: "section", id: "chats" }, tx("Chats"))}
                    >
                      <button
                        type="button"
                        className={styles.sectionToggleBtn}
                        onClick={() => {
                          if (suppressNextClickRef.current) return;
                          setSectionsOpen((s) => ({ ...s, chats: !s.chats }));
                        }}
                      >
                        <span>
                          <T>Chats</T>
                        </span>
                        {liveChats.length > 0 && <span className={styles.miniCount}>{liveChats.length}</span>}
                        <Icon name={sectionsOpen.chats ? "chevron-down" : "chevron-right"} size={12} />
                      </button>
                      <div className={styles.headerActions}>
                        <IconButton
                          icon="plus"
                          title={tx("New Conversation")}
                          onClick={() => startNewSessionAt(standaloneChatRoot ?? null, null)}
                        />
                        <IconButton
                          icon="eye"
                          title={tx("Hide Section")}
                          onClick={() => toggleSectionHidden("chats")}
                        />
                      </div>
                    </div>

                    {sectionsOpen.chats &&
                      (() => {
                        // 聊天分区同样按父子关系聚合委派/提问子会话，避免子代理平铺成孤立项且支持在父行最左侧展开查看
                        const chatIdSet = new Set(liveChats.map((t) => t.id));
                        const chatChildrenByParent = new Map<string, AgentTask[]>();
                        const topChatTasks: AgentTask[] = [];
                        for (const t of liveChats) {
                          if (t.parentTaskId && chatIdSet.has(t.parentTaskId)) {
                            const list = chatChildrenByParent.get(t.parentTaskId) ?? [];
                            list.push(t);
                            chatChildrenByParent.set(t.parentTaskId, list);
                          } else {
                            topChatTasks.push(t);
                          }
                        }
                        const renderChatRow = (task: AgentTask, nestedChild = false) => {
                          const isActive = activeTaskId === task.id;
                          const isArchived = task.status === "archived";
                          const pinKey = `live:${task.id}`;
                          const isPinned = pinnedRankMap.has(pinKey);
                          const busy =
                            task.status === "running" || task.status === "starting" || task.status === "needsInput";
                          const children = nestedChild ? [] : (chatChildrenByParent.get(task.id) ?? []);
                          const hasChildren = children.length > 0;
                          const childrenOpen =
                            !!expandedParents[task.id] ||
                            !!treeQuery.trim() ||
                            children.some((c) => c.id === activeTaskId);
                          return (
                            <div key={`chat:${task.id}`}>
                              <div
                                className={clsx(
                                  styles.sessionRowWrap,
                                  isActive && styles.sessionRowWrapActive,
                                  isArchived && styles.archivedMeta,
                                  locateFlashId === task.id && styles.sessionRowLocated,
                                )}
                                data-session-row={task.id}
                                onContextMenu={(e) => showLiveTaskContextMenu(e, task)}
                              >
                                {/* 子会话展开/收起按钮统一放在行最左侧 */}
                                {hasChildren && (
                                  <button
                                    type="button"
                                    className={styles.childToggle}
                                    title={tx("Sub-sessions")}
                                    aria-expanded={childrenOpen}
                                    onClick={() =>
                                      setExpandedParents((prev) => ({
                                        ...prev,
                                        [task.id]: !childrenOpen,
                                      }))
                                    }
                                  >
                                    <Icon name={childrenOpen ? "chevron-down" : "chevron-right"} size={11} />
                                    <span>{children.length}</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className={clsx(styles.sessionRow, isActive && styles.sessionRowActive)}
                                  title={task.title}
                                  onClick={() => void openLiveTask(task)}
                                >
                                  <Icon
                                    name={
                                      nestedChild
                                        ? task.relation === "ask"
                                          ? "help"
                                          : "branch"
                                        : agentBrandIcon(task.provider)
                                    }
                                    size={13}
                                  />
                                  <span className={styles.sessionTitle}>{task.title}</span>
                                  {isPinned && <Icon name="pin" size={11} className={styles.pinnedIcon} />}
                                  {isArchived && <span className={styles.pill}>{tx("Archived")}</span>}
                                  {/* 方案 D：聊天会话行单态状态指示 */}
                                  {task.status === "needsInput" ? (
                                    <span className={styles.sessionActivity} title={tx("Waiting for your input")}>
                                      <span className={clsx(styles.sessionDot, styles.sessionDot_warn)} />
                                    </span>
                                  ) : busy ? (
                                    <span className={styles.sessionActivity} title={tx("Running")}>
                                      <Spinner size={10} />
                                    </span>
                                  ) : task.status === "failed" && task.unread ? (
                                    <span className={styles.sessionActivity} title={tx("Failed")}>
                                      <span className={clsx(styles.sessionDot, styles.sessionDot_danger)} />
                                    </span>
                                  ) : task.unread ? (
                                    <span className={styles.sessionActivity} title={tx("Unread")}>
                                      <span className={clsx(styles.sessionDot, styles.sessionDot_unread)} />
                                    </span>
                                  ) : null}
                                  <span className={styles.sessionAge}>{shortAge(task.updatedMs)}</span>
                                </button>
                                <div className={styles.rowHoverActions}>
                                  <IconButton
                                    icon="pin"
                                    className={isPinned ? styles.pinActionActive : undefined}
                                    title={isPinned ? tx("Unpin Conversation") : tx("Pin Conversation")}
                                    onClick={() => togglePinSession(pinKey)}
                                  />
                                  {isArchived ? (
                                    <>
                                      <IconButton
                                        icon="undo"
                                        title={tx("Unarchive Conversation")}
                                        onClick={() => void handleUnarchiveLiveTask(task)}
                                      />
                                      <IconButton
                                        icon="close"
                                        title={tx("Delete Archived Conversation")}
                                        onClick={() => void handleDeleteArchivedLiveTask(task)}
                                      />
                                    </>
                                  ) : (
                                    <IconButton
                                      icon="archive"
                                      title={tx("Archive Conversation")}
                                      onClick={() => void handleArchiveLiveTask(task)}
                                    />
                                  )}
                                </div>
                              </div>
                              {hasChildren && childrenOpen && (
                                <div className={styles.childSessionList}>
                                  {children.map((child) => renderChatRow(child, true))}
                                </div>
                              )}
                            </div>
                          );
                        };
                        return (
                          <div className={styles.flatSectionList}>
                            {topChatTasks.length === 0 ? (
                              <button
                                type="button"
                                className={styles.emptyWorktreeAction}
                                onClick={() => startNewSessionAt(standaloneChatRoot ?? null, null)}
                              >
                                <T>No active chats — click to start one</T>
                              </button>
                            ) : (
                              topChatTasks.map((task) => renderChatRow(task, false))
                            )}
                          </div>
                        );
                      })()}
                  </div>
                );
              }

              return (
                <div key="section-recent">
                  {/* 分区 3：最近（跨项目与工作树统一时间线，支持按时间段分组 + 拖拽排序 + 隐藏） */}
                  <div
                    data-drop-section="recent"
                    className={clsx(
                      styles.sectionBar,
                      secDropPlace === "before" && styles.dropInsertBefore,
                      secDropPlace === "after" && styles.dropInsertAfter,
                    )}
                    onPointerDown={(e) => startPointerDrag(e, { kind: "section", id: "recent" }, tx("Recent"))}
                  >
                    <button
                      type="button"
                      className={styles.sectionToggleBtn}
                      onClick={() => {
                        if (suppressNextClickRef.current) return;
                        setSectionsOpen((s) => ({ ...s, recent: !s.recent }));
                      }}
                    >
                      <span>
                        <T>Recent</T>
                      </span>
                      {recentTimeline.length > 0 && <span className={styles.miniCount}>{recentTimeline.length}</span>}
                      <Icon name={sectionsOpen.recent ? "chevron-down" : "chevron-right"} size={12} />
                    </button>
                    <div className={styles.headerActions}>
                      <IconButton
                        icon="clock"
                        title={tx("Group recent by time")}
                        onClick={() => setRecentGroupedByTime(!recentGroupedByTime)}
                      />
                      <IconButton icon="eye" title={tx("Hide Section")} onClick={() => toggleSectionHidden("recent")} />
                    </div>
                  </div>

                  {sectionsOpen.recent && (
                    <div className={styles.flatSectionList}>
                      {recentTimeline.length === 0 ? (
                        <div className={styles.emptyHint}>
                          <T>No recent conversations yet.</T>
                        </div>
                      ) : recentGroupedByTime && !treeQuery.trim() ? (
                        recentTimeGroups.map((group) => (
                          <div key={group.key}>
                            <div className={styles.timeBucketLabel}>{timeBucketTitle(group.key)}</div>
                            {group.items.map((item) => {
                              const isImporting = item.kind === "external" && importingId === item.extKey;
                              const isActive = item.kind === "live" && activeTaskId === item.task.id;
                              return (
                                <div
                                  key={item.key}
                                  className={clsx(
                                    styles.sessionRowWrap,
                                    isActive && styles.sessionRowWrapActive,
                                    item.archived && styles.archivedMeta,
                                  )}
                                >
                                  <button
                                    type="button"
                                    className={clsx(styles.sessionRow, isActive && styles.sessionRowActive)}
                                    title={`${item.projectLabel} · ${item.title}`}
                                    disabled={isImporting}
                                    onClick={() =>
                                      item.kind === "live"
                                        ? void openLiveTask(item.task)
                                        : void handleImportExternal(item.ext, item.worktreeRoot)
                                    }
                                    onContextMenu={(e) => {
                                      if (item.kind === "live") showLiveTaskContextMenu(e, item.task);
                                    }}
                                  >
                                    {isImporting ? (
                                      <Spinner size={12} />
                                    ) : (
                                      <Icon name={agentBrandIcon(item.provider)} size={13} />
                                    )}
                                    <span className={styles.sessionTitle}>{item.title}</span>
                                    {pinnedRankMap.has(item.key) && (
                                      <Icon name="pin" size={11} className={styles.pinnedIcon} />
                                    )}
                                    {item.archived && <span className={styles.pill}>{tx("Archived")}</span>}
                                    <span className={styles.recentProjectTag}>{item.projectLabel}</span>
                                    <span className={styles.sessionAge}>{shortAge(item.updatedMs)}</span>
                                  </button>
                                  <div className={styles.rowHoverActions}>
                                    <IconButton
                                      icon="pin"
                                      className={pinnedRankMap.has(item.key) ? styles.pinActionActive : undefined}
                                      title={
                                        pinnedRankMap.has(item.key) ? tx("Unpin Conversation") : tx("Pin Conversation")
                                      }
                                      onClick={() => togglePinSession(item.key)}
                                    />
                                    {item.archived ? (
                                      <>
                                        <IconButton
                                          icon="undo"
                                          title={tx("Unarchive Conversation")}
                                          onClick={() =>
                                            item.kind === "live"
                                              ? void handleUnarchiveLiveTask(item.task)
                                              : handleUnarchiveExternal(item.extKey)
                                          }
                                        />
                                        <IconButton
                                          icon="close"
                                          title={tx("Delete Archived Conversation")}
                                          onClick={() =>
                                            item.kind === "live"
                                              ? void handleDeleteArchivedLiveTask(item.task)
                                              : handleDeleteArchivedExternal(item.extKey)
                                          }
                                        />
                                      </>
                                    ) : (
                                      <IconButton
                                        icon="archive"
                                        title={tx("Archive Conversation")}
                                        onClick={() =>
                                          item.kind === "live"
                                            ? void handleArchiveLiveTask(item.task)
                                            : handleArchiveExternal(item.ext)
                                        }
                                      />
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ))
                      ) : (
                        recentTimeline.map((item) => {
                          const isImporting = item.kind === "external" && importingId === item.extKey;
                          const isActive = item.kind === "live" && activeTaskId === item.task.id;
                          return (
                            <div
                              key={item.key}
                              className={clsx(
                                styles.sessionRowWrap,
                                isActive && styles.sessionRowWrapActive,
                                item.archived && styles.archivedMeta,
                                item.kind === "live" && locateFlashId === item.task.id && styles.sessionRowLocated,
                              )}
                              data-session-row={item.kind === "live" ? item.task.id : undefined}
                            >
                              <button
                                type="button"
                                className={clsx(styles.sessionRow, isActive && styles.sessionRowActive)}
                                title={`${item.projectLabel} · ${item.title}`}
                                disabled={isImporting}
                                onClick={() =>
                                  item.kind === "live"
                                    ? void openLiveTask(item.task)
                                    : void handleImportExternal(item.ext, item.worktreeRoot)
                                }
                                onContextMenu={(e) => {
                                  if (item.kind === "live") showLiveTaskContextMenu(e, item.task);
                                }}
                              >
                                {isImporting ? (
                                  <Spinner size={12} />
                                ) : (
                                  <Icon name={agentBrandIcon(item.provider)} size={13} />
                                )}
                                <span className={styles.sessionTitle}>{item.title}</span>
                                {pinnedRankMap.has(item.key) && (
                                  <Icon name="pin" size={11} className={styles.pinnedIcon} />
                                )}
                                {item.archived && <span className={styles.pill}>{tx("Archived")}</span>}
                                <span className={styles.recentProjectTag}>{item.projectLabel}</span>
                                <span className={styles.sessionAge}>{shortAge(item.updatedMs)}</span>
                              </button>
                              <div className={styles.rowHoverActions}>
                                <IconButton
                                  icon="pin"
                                  className={pinnedRankMap.has(item.key) ? styles.pinActionActive : undefined}
                                  title={
                                    pinnedRankMap.has(item.key) ? tx("Unpin Conversation") : tx("Pin Conversation")
                                  }
                                  onClick={() => togglePinSession(item.key)}
                                />
                                {item.archived ? (
                                  <>
                                    <IconButton
                                      icon="undo"
                                      title={tx("Unarchive Conversation")}
                                      onClick={() =>
                                        item.kind === "live"
                                          ? void handleUnarchiveLiveTask(item.task)
                                          : handleUnarchiveExternal(item.extKey)
                                      }
                                    />
                                    <IconButton
                                      icon="close"
                                      title={tx("Delete Archived Conversation")}
                                      onClick={() =>
                                        item.kind === "live"
                                          ? void handleDeleteArchivedLiveTask(item.task)
                                          : handleDeleteArchivedExternal(item.extKey)
                                      }
                                    />
                                  </>
                                ) : (
                                  <IconButton
                                    icon="archive"
                                    title={tx("Archive Conversation")}
                                    onClick={() =>
                                      item.kind === "live"
                                        ? void handleArchiveLiveTask(item.task)
                                        : handleArchiveExternal(item.ext)
                                    }
                                  />
                                )}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })}

          {/* 当有大类分区被隐藏时，在侧栏底部提供一键恢复入口 */}
          {hiddenSections.length > 0 && (
            <div className={styles.hiddenSectionsBar}>
              <span>
                <T>Hidden:</T>
              </span>
              {hiddenSections.map((secId) => (
                <button
                  key={`restore-${secId}`}
                  type="button"
                  className={styles.hiddenSectionRestoreBtn}
                  onClick={() => toggleSectionHidden(secId)}
                >
                  <Icon name="eye" size={11} />
                  {secId === "folders" ? <T>Folders</T> : secId === "chats" ? <T>Chats</T> : <T>Recent</T>}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className={styles.leftFooter}>
          <span className={styles.footerStats}>
            {visibleProjects.length} <T>Projects</T> · {totalSessionsCount} <T>Sessions</T>
          </span>
          <div className={styles.headerActions}>
            {rememberedStartupMode && (
              <IconButton icon="undo" title={tx("Reset Startup Mode")} onClick={() => setRememberedStartupMode(null)} />
            )}
            <IconButton icon="settings" title={tx("Agents")} onClick={openCodegAgentsHub} />
          </div>
        </div>
      </aside>

      {/* 左侧边栏与中央画布之间的拖拽调宽手柄 */}
      <WorkbenchResizeHandle
        side="left"
        open={leftSidebarOpen}
        width={leftSidebarWidth}
        minWidth={MIN_LEFT_SIDEBAR_WIDTH}
        maxWidth={MAX_LEFT_SIDEBAR_WIDTH}
        defaultWidth={DEFAULT_LEFT_SIDEBAR_WIDTH}
        gridRef={gridRef}
        centerRef={centerRef}
        onCommitWidth={setLeftSidebarWidth}
        onCollapse={() => setLeftSidebarOpen(false)}
      />

      {/* 中央浮岛：Editor 风格多标签条 + 右侧独立分隔的功能操作区 + 工作区面包屑 + 实时画布 */}
      <section
        ref={centerRef}
        className={clsx(styles.island, styles.centerIsland)}
        aria-label={tx("TangWorks Multi-Agent Workspace")}
      >
        <div className={styles.centerTopBar} onDoubleClick={handleTabBarDoubleClick}>
          <div className={styles.centerTabZone}>
            <WorkbenchTabStrip
              workbenchKinds={WORKBENCH_CANVAS_KINDS}
              workbenchFileKeys={workbenchFileKeys}
              activeInput={activeCanvas}
              transientTab={transientTab}
              previewKey={previewKeyState}
              onSelectInput={selectAgentTab}
              onPromotePreview={promotePreviewTab}
              onCloseKey={(key) => void closeAgentTab(key)}
              onCloseKeys={(keys) => void closeAgentTabs(keys)}
              onDetachedKey={(key) => {
                // 标签已拆分为独立窗口，清理工作台本地预览/文件标签记录并同步标签栏
                if (previewKeyRef.current === key) {
                  previewKeyRef.current = null;
                  setPreviewKeyState(null);
                }
                removeWorkbenchFileKeys([key]);
                syncTabsFromEditor();
              }}
              onNewTask={() =>
                startNewSessionAt(standaloneChatRoot ?? targetProjectRoot ?? project?.root ?? null, null)
              }
              onOpenInEditorWindow={(filePath) =>
                void openInNewEditorWindow(
                  activeFileWorkspacePath || activeWorkspacePath || activeOwnerProject?.path || "",
                  [filePath],
                )
              }
              buildTaskMenu={(taskId) => {
                const task = allTasks.find((t) => t.id === taskId);
                return task ? buildLiveTaskContextMenu(task, { fromTab: true }) : [];
              }}
              multipleRows={tabMultipleRows ?? undefined}
              onToggleMultipleRows={() => setTabMultipleRows(!(tabMultipleRows ?? editorTabMultipleRows))}
              tabWidthMode={tabWidthMode}
              onChangeTabWidthMode={setTabWidthMode}
            />
          </div>
        </div>

        {/* Codeg 风格面包屑 + 会话内分支 / 工作树切换与新建弹层 */}
        <div className={styles.breadcrumbWrap}>
          <div className={styles.breadcrumbBar}>
            <div className={styles.breadcrumbPath}>
              {isFilePreviewCanvas ? (
                <>
                  <Icon
                    name={fileIconName(basename(activeCanvas.path ?? activeCanvas.key), activeCanvas.path)}
                    size={13}
                  />
                  <span className={styles.breadcrumbProject}>{activeProjectName}</span>
                  {activeWorkspaceBranch && (
                    <>
                      <span className={styles.breadcrumbSep}>›</span>
                      <span className={styles.breadcrumbBranch}>{activeWorkspaceBranch}</span>
                    </>
                  )}
                  <span className={styles.breadcrumbSep}>›</span>
                  <span className={styles.breadcrumbFullPath} title={activeCanvas.path ?? activeCanvas.key}>
                    {activeCanvas.path
                      ? activeWorkspacePath
                        ? relativePath(activeWorkspacePath, activeCanvas.path)
                        : activeCanvas.path
                      : activeCanvas.key}
                  </span>
                </>
              ) : isStandaloneChat ? (
                <>
                  <Icon name="toolwindow-agents" size={13} />
                  <span className={styles.breadcrumbProject}>
                    <T>Free Chat</T>
                  </span>
                  {activeOwnerProject && (
                    <>
                      <span className={styles.breadcrumbSep}>›</span>
                      <button
                        type="button"
                        className={clsx(styles.branchTrigger, wtMenuOpen && styles.branchTriggerOpen)}
                        onClick={() => setWtMenuOpen((v) => !v)}
                        title={tx("Switch Branch or Worktree")}
                      >
                        <Icon name="branch" size={12} />
                        <span>{tx("Select Worktree")}</span>
                        <Icon name="chevron-down" size={11} />
                      </button>
                    </>
                  )}
                </>
              ) : (
                <>
                  {activeOwnerProject?.isLinkedWorkspace ? (
                    <WorkbenchNodeIcon kind="linked" open={true} size={13} />
                  ) : (
                    <WorkbenchNodeIcon kind="folder" open={true} size={13} />
                  )}
                  <span className={styles.breadcrumbProject}>{activeProjectName}</span>
                  <span className={styles.breadcrumbSep}>›</span>
                  {activeOwnerProject?.isLinkedWorkspace ? (
                    <button
                      type="button"
                      className={clsx(styles.branchTrigger, wtMenuOpen && styles.branchTriggerOpen)}
                      onClick={() => setWtMenuOpen((v) => !v)}
                      title={tx("Manage Linked Member Branches")}
                    >
                      <WorkbenchNodeIcon kind="worktree" open={wtMenuOpen} size={12} />
                      <span>
                        <T>Member Branches</T> ({activeOwnerProject.linkedMembers.length})
                      </span>
                      <Icon name="chevron-down" size={11} />
                    </button>
                  ) : activeOwnerProject && !activeOwnerProject.isGit ? (
                    <button
                      type="button"
                      className={styles.branchTrigger}
                      disabled={initializingGit}
                      onClick={() => void handleInitGitRepo(activeOwnerProject.path)}
                      title={tx("Init Git Repository")}
                    >
                      {initializingGit ? <Spinner size={11} /> : <Icon name="branch" size={12} />}
                      <span>
                        <T>Init Git Repository</T>
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={clsx(styles.branchTrigger, wtMenuOpen && styles.branchTriggerOpen)}
                      onClick={() => setWtMenuOpen((v) => !v)}
                      title={tx("Switch Branch or Worktree")}
                    >
                      <Icon name="branch" size={12} />
                      <span>{activeWorkspaceBranch || tx("Select Worktree")}</span>
                      <Icon name="chevron-down" size={11} />
                    </button>
                  )}
                  {activeWorkspacePath && <span className={styles.breadcrumbFullPath}>{activeWorkspacePath}</span>}
                </>
              )}
            </div>
            <div className={styles.headerActions}>
              <div className={styles.breadcrumbActionGroup} role="toolbar" aria-label={tx("Workspace actions")}>
                {activeTaskId && (
                  <>
                    <Button size="small" onClick={openActiveTaskChanges}>
                      <T>Task Diff</T>
                    </Button>
                    {activeTask && activeTask.status !== "archived" && (
                      <IconButton
                        icon="archive"
                        title={tx("Archive Conversation")}
                        onClick={() => void handleArchiveLiveTask(activeTask)}
                      />
                    )}
                    <IconButton
                      icon="external-link"
                      title={tx("Open in New Window")}
                      onClick={() => void executeAction("agents.moveToNewWindow", activeTaskId)}
                    />
                  </>
                )}
                {isFilePreviewCanvas && activeCanvas.kind !== "cli" && (
                  <>
                    <WorkbenchTabLayoutActions inputKey={activeCanvas.key} />
                    {previewKeyState === activeCanvas.key && (
                      <Button size="small" onClick={() => promotePreviewTab(activeCanvas.key)}>
                        <T>Keep Tab</T>
                      </Button>
                    )}
                    {activeCanvas.path && (
                      <IconButton
                        icon="toolwindow-agents"
                        title={tx("Send to Agent")}
                        onClick={() => void executeAction("agents.sendToAgent", [activeCanvas.path!])}
                      />
                    )}
                  </>
                )}
                {activeCanvas.kind === "cli" && (
                  <IconButton
                    icon="chevron-down"
                    title={tx("Move to Terminal")}
                    onClick={() => {
                      setBottomTerminalOpen(true);
                      void executeAction("terminal.moveToToolWindow", activeCanvas.key);
                    }}
                  />
                )}
                {/* 底部终端抽屉开关（从顶栏迁移至工作区操作条，腾出顶部完整 Tab 栏空间） */}
                <button
                  type="button"
                  className={clsx(styles.topTerminalToggle, bottomTerminalOpen && styles.topTerminalToggleActive)}
                  title={tx("Toggle Terminal")}
                  aria-label={tx("Toggle Terminal")}
                  aria-pressed={bottomTerminalOpen}
                  onClick={() => setBottomTerminalOpen((v) => !v)}
                >
                  <Icon name="toolwindow-terminal" size={14} />
                </button>
              </div>
              <span className={styles.headerActionsSep} aria-hidden="true" />
              {isFilePreviewCanvas ? (
                <>
                  <Button
                    size="small"
                    icon="toolwindow-project"
                    onClick={() =>
                      openProjectTreeAt(
                        activeFileWorkspacePath || activeWorkspacePath || activeOwnerProject?.path || "",
                      )
                    }
                  >
                    <T>Project Tree</T>
                  </Button>
                  <Button
                    size="small"
                    onClick={() =>
                      void openInNewEditorWindow(
                        activeFileWorkspacePath || activeWorkspacePath || activeOwnerProject?.path || "",
                        activeCanvas.path ? [activeCanvas.path] : [],
                      )
                    }
                  >
                    <T>Open Editor Window</T>
                  </Button>
                </>
              ) : (
                <>
                  {!isStandaloneChat && standaloneChatRoot && (
                    <Button size="small" onClick={() => startNewSessionAt(standaloneChatRoot, null)}>
                      <T>Free Chat</T>
                    </Button>
                  )}
                  {!isStandaloneChat && (
                    <Button size="small" icon="toolwindow-project" onClick={() => selectRailTab("project")}>
                      <T>Project Tree</T>
                    </Button>
                  )}
                  {!isStandaloneChat && activeWorkspacePath && (
                    <Button size="small" onClick={() => void openInNewEditorWindow(activeWorkspacePath)}>
                      <T>Open Editor Window</T>
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>

          {/* 展开的分支管理浮层：联合空间展示各成员分支与联动切换；普通 Git 仓库展示工作树与分支切换 */}
          {wtMenuOpen && activeOwnerProject && activeOwnerProject.isLinkedWorkspace && (
            <LinkedBranchesPopover
              workspaceName={activeOwnerProject.name}
              members={activeOwnerProject.linkedMembers}
              onClose={() => setWtMenuOpen(false)}
              onSnapshotUpdated={(snap) => {
                writeWorkbenchCache(snap);
                setSnapshot(snap);
                bumpWorkbenchRevision();
              }}
            />
          )}

          {wtMenuOpen && activeOwnerProject && !activeOwnerProject.isLinkedWorkspace && activeOwnerProject.isGit && (
            <div className={styles.wtPopover}>
              <div className={styles.wtPopoverCol}>
                <div className={styles.sectionHeader}>
                  <span className={styles.sectionLabel}>
                    <T>Existing Worktrees</T> ({activeOwnerProject.worktrees.length})
                  </span>
                  <IconButton icon="close" title={tx("Close")} onClick={() => setWtMenuOpen(false)} />
                </div>
                <input
                  type="search"
                  className={styles.searchInput}
                  value={wtMenuQuery}
                  onChange={(e) => setWtMenuQuery(e.target.value)}
                  placeholder={tx("Search worktrees or branches…")}
                  autoFocus
                />
                <div className={styles.wtPopoverList}>
                  {popoverWorktrees.map((wt) => {
                    const current = normPath(wt.path) === normPath(activeWorkspacePath);
                    return (
                      <button
                        key={wt.path}
                        type="button"
                        className={clsx(styles.wtOptionRow, current && styles.wtOptionRowActive)}
                        onClick={() => switchToExistingWorktree(activeOwnerProject, wt)}
                      >
                        <Icon name="branch" size={12} />
                        <span className={styles.sessionTitle}>
                          {wt.branch || wt.name}
                          {wt.main ? " [ root ]" : ""}
                        </span>
                        <span className={styles.pill}>{wt.main ? "root" : tx("Pin to sidebar")}</span>
                      </button>
                    );
                  })}

                  {/* 全部分支列表（本地 + 远程）：点击直接切分支，右侧按钮可从该分支新建分支或工作树 */}
                  {projectBranches.length > 0 && (
                    <>
                      <div className={styles.wtSubheading}>
                        <T>Branches</T> ({projectBranches.length})
                      </div>
                      {projectBranches
                        .filter((b) => {
                          const q = wtMenuQuery.trim().toLowerCase();
                          return !q || b.name.toLowerCase().includes(q);
                        })
                        .map((b) => {
                          const isCurrent = !b.remote && b.name === activeWorkspaceBranch;
                          const busy = switchingBranchName === b.name;
                          return (
                            <div
                              key={`${b.remote ? "r" : "l"}:${b.name}`}
                              className={clsx(styles.wtBranchRow, isCurrent && styles.wtOptionRowActive)}
                            >
                              <button
                                type="button"
                                className={styles.wtBranchMainBtn}
                                disabled={busy}
                                title={b.name}
                                onClick={() => void handleCheckoutExistingBranch(b)}
                              >
                                {busy ? <Spinner size={11} /> : <Icon name="branch" size={12} />}
                                <span className={styles.sessionTitle}>{b.name}</span>
                                {b.remote && <span className={styles.pill}>{tx("Remote")}</span>}
                              </button>
                              <div className={styles.wtBranchQuickActions}>
                                <IconButton
                                  icon="folder"
                                  disabled={busy}
                                  title={tx("Open Branch in Worktree")}
                                  onClick={() => void handleOpenBranchInWorktree(b)}
                                />
                                <IconButton
                                  icon="plus"
                                  title={tx("Create Branch from Here")}
                                  onClick={() => prefillCreateFromBranch(b.name, "branch")}
                                />
                                <IconButton
                                  icon="branch"
                                  title={tx("Create Worktree from Here")}
                                  onClick={() => prefillCreateFromBranch(b.name, "worktree")}
                                />
                              </div>
                            </div>
                          );
                        })}
                    </>
                  )}
                </div>
              </div>

              <div className={styles.wtPopoverDivider} />

              <div className={styles.wtPopoverCol}>
                <div className={styles.wtModeTabs}>
                  <button
                    type="button"
                    className={clsx(styles.wtModeTab, wtCreateMode === "branch" && styles.wtModeTabActive)}
                    onClick={() => setWtCreateMode("branch")}
                  >
                    <T>New Branch & Switch</T>
                  </button>
                  <button
                    type="button"
                    className={clsx(styles.wtModeTab, wtCreateMode === "worktree" && styles.wtModeTabActive)}
                    onClick={() => setWtCreateMode("worktree")}
                  >
                    <T>New Worktree</T>
                  </button>
                </div>
                <input
                  ref={newWtInputRef}
                  type="text"
                  className={styles.searchInput}
                  value={newWtBranch}
                  onChange={(e) => setNewWtBranch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (wtCreateMode === "worktree" || newWtBranch.trim()) && !creatingWt) {
                      e.preventDefault();
                      void handleCreateBranchOrWorktree();
                    }
                  }}
                  placeholder={
                    wtCreateMode === "worktree"
                      ? tx("Optional new branch (leave empty to open base)")
                      : tx("New branch name (e.g. feature/my-task)")
                  }
                />
                <select
                  className={styles.assignSelect}
                  value={newWtBase}
                  aria-label={tx("Base Branch")}
                  onChange={(e) => setNewWtBase(e.target.value)}
                >
                  <option value={activeWorkspaceBranch || "HEAD"}>
                    {tx("Base")}: {activeWorkspaceBranch || "HEAD"}
                  </option>
                  {projectBranches.map((b) => (
                    <option key={`${b.remote ? "r" : "l"}:${b.name}`} value={b.name}>
                      {b.remote ? `${b.name} (${tx("Remote")})` : b.name}
                    </option>
                  ))}
                </select>
                {wtError && (
                  <div className={styles.errorBanner}>
                    <span className={styles.errorBannerText}>{wtError}</span>
                  </div>
                )}
                <Button
                  size="small"
                  variant="primary"
                  disabled={creatingWt || (wtCreateMode === "branch" && !newWtBranch.trim())}
                  onClick={() => void handleCreateBranchOrWorktree()}
                >
                  {creatingWt && <Spinner size={12} />}
                  {wtCreateMode === "branch" ? (
                    <T>Create & Switch Branch</T>
                  ) : newWtBranch.trim() ? (
                    <T>Create & Introduce Worktree</T>
                  ) : (
                    <T>Open Branch in Worktree</T>
                  )}
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* 中央画布主体：Codeg 智能体管理 / 历史会话导入 / 文件预览 / 原生流式 Chat */}
        <div className={styles.canvasBody}>
          {sessionError && (
            <div className={styles.errorBanner} style={{ margin: "var(--space-2) var(--space-3) 0" }}>
              <span>{sessionError}</span>
              <IconButton icon="close" title={tx("Close")} onClick={() => setSessionError(null)} />
            </div>
          )}
          {activeCanvas.key === CODEG_AGENTS_KEY ? (
            <CodegAgentsPanel
              onLaunchChat={() => startNewSessionAt(activeWorkspacePath || null, activeWorkspaceBranch || null)}
            />
          ) : activeCanvas.key === IMPORT_SESSIONS_KEY ? (
            <CodegImportSessionsPanel
              scopeFolderPath={importScopeFolder}
              onClearScope={() => setImportScopeFolder(null)}
              onImported={async (folders) => {
                const fresh = await refreshWorkbench({ silent: true });
                for (const folder of folders) revealWorkspace(folder, fresh?.projects);
              }}
              onClose={() => {
                setActiveCanvas(HOME_INPUT);
                lastSeenActiveKeyRef.current = AGENT_HOME_KEY;
              }}
            />
          ) : isFilePreviewCanvas ? (
            <div className={styles.previewHost}>
              <ErrorBoundary
                key={activeCanvas.key}
                name="tangworks file preview"
                fallback={
                  <div className={styles.emptyHint}>
                    <T>Failed to render preview.</T>
                  </div>
                }
              >
                <WorkbenchEditorTabView key={activeCanvas.key} inputKey={activeCanvas.key} />
              </ErrorBoundary>
            </div>
          ) : (
            <EditorShownProvider value={true}>
              <ErrorBoundary
                key={activeCanvas.key}
                name="tangworks agent canvas"
                fallback={
                  <div className={styles.emptyHint}>
                    <T>Failed to render chat view.</T>
                  </div>
                }
              >
                {ActiveCanvasComponent ? (
                  <ActiveCanvasComponent key={activeCanvas.key} input={activeCanvas} />
                ) : (
                  <div className={styles.emptyHint}>
                    <Spinner size={16} />
                  </div>
                )}
              </ErrorBoundary>
            </EditorShownProvider>
          )}
        </div>

        {/* 底部可拖拽调高、支持多标签与水平/垂直拆分的终端抽屉（对齐编辑器模式，也可一键移入上方工作区标签） */}
        {bottomTerminalOpen && (
          <>
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label={tx("Resize Terminal Panel")}
              className={styles.bottomTerminalResizer}
              onPointerDown={startBottomTerminalResize}
              onDoubleClick={() => setBottomTerminalHeight(DEFAULT_BOTTOM_TERMINAL_HEIGHT)}
            />
            <div className={styles.bottomTerminalDock} style={{ height: `${bottomTerminalHeight}px` }}>
              <div className={styles.bottomTerminalHeader}>
                <div className={styles.bottomTerminalTabs}>
                  {TerminalHeaderContent ? (
                    <ErrorBoundary name="tangworks terminal tabs">
                      <TerminalHeaderContent id="terminal" />
                    </ErrorBoundary>
                  ) : (
                    <span className={styles.inspectorTitle}>
                      <T>Terminal</T>
                    </span>
                  )}
                </div>
                <div className={styles.bottomTerminalActions}>
                  <IconButton
                    icon="split-vertical"
                    size="small"
                    title={tx("Split Right")}
                    onClick={() => void executeAction("terminal.splitRight")}
                  />
                  <IconButton
                    icon="split-horizontal"
                    size="small"
                    title={tx("Split Down")}
                    onClick={() => void executeAction("terminal.splitDown")}
                  />
                  <IconButton
                    icon="external-link"
                    size="small"
                    title={tx("Move to Editor")}
                    onClick={() => void executeAction("terminal.moveToEditor")}
                  />
                  <IconButton
                    icon="plus"
                    size="small"
                    title={tx("New Terminal Tab in Editor")}
                    onClick={() => void executeAction("terminal.newInEditor", activeWorkspacePath || undefined)}
                  />
                  <IconButton
                    icon="minus"
                    size="small"
                    title={tx("Hide")}
                    onClick={() => setBottomTerminalOpen(false)}
                  />
                </div>
              </div>
              <div className={styles.bottomTerminalBody}>
                {TerminalToolWindow ? (
                  <ToolWindowShownProvider value={bottomTerminalOpen}>
                    <ErrorBoundary name="tangworks terminal">
                      <TerminalToolWindow id="terminal" />
                    </ErrorBoundary>
                  </ToolWindowShownProvider>
                ) : (
                  <div className={styles.emptyHint}>
                    <Spinner size={14} />
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </section>

      {/* 右侧检查器与中央画布之间的拖拽调宽手柄 */}
      <WorkbenchResizeHandle
        side="right"
        open={rightInspectorOpen}
        width={rightInspectorWidth}
        minWidth={MIN_RIGHT_INSPECTOR_WIDTH}
        maxWidth={MAX_RIGHT_INSPECTOR_WIDTH}
        defaultWidth={DEFAULT_RIGHT_INSPECTOR_WIDTH}
        gridRef={gridRef}
        centerRef={centerRef}
        onCommitWidth={setRightInspectorWidth}
        onCollapse={() => setRightInspectorOpen(false)}
      />

      {/* 右浮岛：对齐 Codeg 辅助面板（会话详情 / 文件树 / Git 变更 / 提交历史）+ 内置 IDE MCP */}
      <aside
        className={clsx(styles.island, styles.rightSidebar)}
        data-collapsed={!rightInspectorOpen || undefined}
        aria-hidden={!rightInspectorOpen}
        aria-label={tx("Workbench Inspector")}
      >
        <div className={styles.islandHeader}>
          <span className={styles.inspectorTitle}>
            {inspectorTab === "project" ? (
              <T>Project Tree</T>
            ) : inspectorTab === "details" ? (
              <T>Session Details</T>
            ) : inspectorTab === "changes" ? (
              <T>Uncommitted Changes</T>
            ) : inspectorTab === "git_log" ? (
              <T>Commits</T>
            ) : (
              <T>Built-in IDE MCP Server</T>
            )}
          </span>
          <IconButton icon="minus" title={tx("Hide")} onClick={() => setRightInspectorOpen(false)} />
        </div>

        {inspectorTab === "project" && (
          <WorkbenchProjectTreePanel
            activeWorkspacePath={isStandaloneChat ? (visibleProjects[0]?.path ?? "") : activeWorkspacePath}
            projects={visibleProjects}
            followActive={treeFollowActive}
            manualRoot={treeManualRoot}
            onChangeRootSelection={(follow, manual) => {
              setTreeFollowActive(follow);
              setTreeManualRoot(manual);
            }}
            activeFilePath={isFilePreviewCanvas ? (activeCanvas.path ?? null) : null}
            changes={changes}
            onPreviewFile={(filePath) => void previewFileInWorkbench(filePath)}
            onOpenFile={(filePath) => void openFileInWorkbench(filePath)}
            onOpenInEditorWindow={(rootPath, files) => void openInNewEditorWindow(rootPath, files ?? [])}
            onNewConversation={(dirPath) => startNewSessionAt(dirPath, null)}
          />
        )}

        {inspectorTab === "details" && (
          <SessionDetailsPanel
            task={activeTask}
            entries={activeTaskEntries}
            agentIcon={activeTask ? agentBrandIcon(activeTask.provider) : "toolwindow-agents"}
            isStandaloneChat={isStandaloneChat}
            projectName={activeProjectName}
            branch={activeWorkspaceBranch || null}
            onReviewDiff={openActiveTaskChanges}
            onPreviewFile={(filePath) => void previewFileInWorkbench(filePath)}
          />
        )}

        {inspectorTab === "changes" && (
          <div className={styles.islandBody}>
            <div className={styles.sectionHeader}>
              <span className={styles.sectionLabel}>
                <T>Uncommitted Changes</T> ({changes.length})
              </span>
              <Button
                size="small"
                onClick={() => {
                  void openEditorWindow(activeWorkspacePath || project?.root || null);
                }}
              >
                <T>Commit</T>
              </Button>
            </div>

            <div className={styles.list}>
              {changes.length === 0 ? (
                <div className={styles.emptyHint}>
                  <T>Working tree is clean.</T>
                </div>
              ) : (
                changes.slice(0, 100).map((f) => {
                  const statusTag = f.staged ?? f.unstaged ?? "modified";
                  return (
                    <div key={f.path} className={styles.changeRowItem}>
                      <button
                        type="button"
                        className={styles.changeRowBtn}
                        title={f.relPath}
                        onClick={() => void previewFileInWorkbench(f.path)}
                      >
                        <div className={styles.rowTop}>
                          <span className={styles.rowNameWithIcon}>
                            <Icon name={fileIconName(basename(f.relPath), f.path)} size={14} />
                            <span className={styles.rowName}>{basename(f.relPath)}</span>
                          </span>
                          <span className={styles.pill}>{statusTag}</span>
                        </div>
                        <span className={styles.rowSub}>{f.relPath}</span>
                      </button>
                      <div className={styles.rowHoverActions}>
                        <IconButton
                          icon="external-link"
                          title={tx("Open in Editor Window")}
                          onClick={() => void openChangedFileInEditor(f.path)}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {inspectorTab === "git_log" && (
          <div className={styles.islandBody}>
            <div className={styles.sectionHeader}>
              <span className={styles.sectionLabel}>
                <T>Commits</T> ({gitCommits.length})
              </span>
              <IconButton
                icon="refresh"
                size="small"
                title={tx("Refresh")}
                disabled={loadingGitLog}
                onClick={() => void refreshGitLog()}
              />
            </div>

            <div className={styles.list}>
              {loadingGitLog && gitCommits.length === 0 ? (
                <div className={styles.emptyHint}>
                  <Spinner size={14} />
                </div>
              ) : gitCommits.length === 0 ? (
                <div className={styles.emptyHint}>
                  <T>No commits yet.</T>
                </div>
              ) : (
                gitCommits.map((c) => (
                  <div key={c.id} className={styles.commitRow}>
                    <div className={styles.rowTop}>
                      <span className={styles.rowName} title={c.summary}>
                        {c.summary}
                      </span>
                      <span className={styles.pill}>{c.shortId}</span>
                    </div>
                    <div className={styles.commitMeta}>
                      <span>{c.author}</span>
                      {c.timeMs != null && <span>{formatRelativeTime(c.timeMs, nowAnchorMs)}</span>}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {inspectorTab === "mcp" && (
          <div className={styles.islandBody}>
            <div className={styles.mcpHero}>
              <div className={styles.rowTop}>
                <span className={clsx(styles.dot, mcpStatus?.running && styles.dotLive)} />
                <span className={styles.rowName}>
                  <T>Built-in IDE MCP Server</T>
                </span>
                <span className={clsx(styles.badge, mcpStatus?.running && styles.badgeLive)}>
                  {mcpStatus?.running
                    ? `${tx("Auto-injected")}${mcpStatus.port ? ` · :${mcpStatus.port}` : ""}`
                    : tx("Standby")}
                </span>
              </div>
              <div className={styles.mcpActions}>
                <Button
                  size="small"
                  variant={mcpStatus?.running ? "secondary" : "primary"}
                  disabled={mcpBusy}
                  onClick={() => void toggleIdeMcpServer()}
                >
                  {mcpBusy && <Spinner size={12} />}
                  {mcpStatus?.running ? <T>Stop IDE MCP</T> : <T>Enable IDE MCP</T>}
                </Button>
                <Button
                  size="small"
                  disabled={!buildStdioConfig(mcpStatus)}
                  onClick={() => void handleCopyMcp("stdio")}
                >
                  <T>Copy Stdio</T>
                </Button>
                <Button size="small" disabled={!buildHttpConfig(mcpStatus)} onClick={() => void handleCopyMcp("http")}>
                  <T>Copy HTTP</T>
                </Button>
                <Button size="small" onClick={() => void executeAction("file.settings", "agents.mcpServer")}>
                  <T>Settings</T>
                </Button>
              </div>
              {copiedHint && <div className={styles.copiedNotice}>{copiedHint}</div>}
            </div>

            <div className={styles.sectionHeader}>
              <span className={styles.sectionLabel}>
                <T>MCP Connections</T> ({mcpServers.length})
              </span>
              <Button size="small" onClick={() => void executeAction("agents.mcpServers")}>
                <T>Configure</T>
              </Button>
            </div>

            {mcpServers.length > 0 && (
              <div className={styles.list}>
                {mcpServers.map((srv) => (
                  <div key={srv.id} className={styles.mcpRow}>
                    <div className={styles.mcpRowInfo}>
                      <span className={clsx(styles.dot, srv.enabled && styles.dotLive)} />
                      <span className={styles.rowName}>{srv.name}</span>
                    </div>
                    <button
                      type="button"
                      className={clsx(styles.toggleChip, srv.enabled && styles.toggleChipOn)}
                      onClick={() => void toggleAgentMcp(srv)}
                    >
                      {srv.enabled ? <T>Enabled</T> : <T>Disabled</T>}
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className={styles.sectionHeader}>
              <span className={styles.sectionLabel}>
                <T>Injected IDE MCP Tools</T> ({enabledMcpToolsCount}/{mcpTools?.tools?.length ?? 0})
              </span>
            </div>

            <div className={styles.mcpToolPresets}>
              <Button size="small" onClick={() => void saveMcpDisabledTools([...DEFAULT_MCP_DISABLED_TOOLS])}>
                <T>Recommended Default</T>
              </Button>
              <Button size="small" onClick={() => void saveMcpDisabledTools([])}>
                <T>Enable All</T>
              </Button>
              <Button
                size="small"
                onClick={() => void saveMcpDisabledTools((mcpTools?.tools ?? []).map((t) => t.name).sort())}
              >
                <T>Disable All</T>
              </Button>
            </div>

            <input
              type="search"
              className={styles.searchInput}
              value={mcpFilter}
              onChange={(e) => setMcpFilter(e.target.value)}
              placeholder={tx("Filter IDE MCP tools…")}
              aria-label={tx("Filter IDE MCP tools…")}
            />

            <div className={styles.toolGroupList}>
              {groupedMcpTools.map((group) => {
                const allEnabled = group.enabledCount === group.tools.length;
                return (
                  <div key={group.id} className={styles.toolGroupCard}>
                    <div className={styles.toolGroupHeader}>
                      <span className={styles.toolGroupTitle}>
                        {tx(group.label)} ({group.enabledCount}/{group.tools.length})
                      </span>
                      <button
                        type="button"
                        className={styles.toolGroupToggle}
                        onClick={() =>
                          void saveMcpDisabledTools(
                            toggleMcpCategoryDisabled(
                              mcpDisabledTools,
                              group.tools.map((t) => t.name),
                            ),
                          )
                        }
                      >
                        {allEnabled ? <T>Disable Group</T> : <T>Enable Group</T>}
                      </button>
                    </div>
                    <div className={styles.toolList}>
                      {group.tools.map((tool) => {
                        const enabled = !mcpDisabledSet.has(tool.name);
                        return (
                          <button
                            key={tool.name}
                            type="button"
                            aria-pressed={enabled}
                            className={clsx(styles.toolTag, enabled ? styles.toolTagOn : styles.toolTagOff)}
                            title={tool.description ?? tool.name}
                            onClick={() =>
                              void saveMcpDisabledTools(toggleMcpToolDisabled(mcpDisabledTools, tool.name))
                            }
                          >
                            {tool.name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </aside>

      {/* 最右侧垂直工具导轨（对齐 Codeg：会话详情 / 文件树 / Git 变更 / 提交历史，外加内置 IDE MCP） */}
      <nav className={styles.rightRail} aria-label={tx("Inspector Tabs")}>
        <button
          type="button"
          className={clsx(styles.railBtn, rightInspectorOpen && inspectorTab === "details" && styles.railBtnActive)}
          title={tx("Session Details")}
          aria-label={tx("Session Details")}
          onClick={() => selectRailTab("details")}
        >
          <Icon name="toolwindow-documentation" size={18} />
        </button>
        <button
          type="button"
          className={clsx(styles.railBtn, rightInspectorOpen && inspectorTab === "project" && styles.railBtnActive)}
          title={tx("Project Tree")}
          aria-label={tx("Project Tree")}
          onClick={() => selectRailTab("project")}
        >
          <Icon name="toolwindow-project" size={18} />
        </button>
        <button
          type="button"
          className={clsx(styles.railBtn, rightInspectorOpen && inspectorTab === "changes" && styles.railBtnActive)}
          title={tx("Uncommitted Changes")}
          aria-label={tx("Uncommitted Changes")}
          onClick={() => selectRailTab("changes")}
        >
          <Icon name="toolwindow-commit" size={18} />
          {changes.length > 0 && <span className={styles.railDot} />}
        </button>
        <button
          type="button"
          className={clsx(styles.railBtn, rightInspectorOpen && inspectorTab === "git_log" && styles.railBtnActive)}
          title={tx("Commits")}
          aria-label={tx("Commits")}
          onClick={() => selectRailTab("git_log")}
        >
          <Icon name="branch" size={18} />
        </button>
        <button
          type="button"
          className={clsx(styles.railBtn, rightInspectorOpen && inspectorTab === "mcp" && styles.railBtnActive)}
          title={tx("Built-in IDE MCP Server")}
          aria-label={tx("Built-in IDE MCP Server")}
          onClick={() => selectRailTab("mcp")}
        >
          <Icon name="toolwindow-services" size={18} />
          {mcpStatus?.running && <span className={styles.railDot} />}
        </button>
      </nav>
      {dragGhost && (
        <div className={styles.dragGhost} style={{ left: dragGhost.x + 12, top: dragGhost.y + 12 }}>
          <Icon name={dragGhost.kind === "project" ? "folder" : "layers"} size={14} />
          <span>{dragGhost.label}</span>
        </div>
      )}
      <Dialog
        open={renameTarget !== null}
        title={tx("Rename Conversation")}
        width={420}
        onClose={() => {
          if (!renamingTask) setRenameTarget(null);
        }}
        buttons={[
          { label: tx("Cancel"), role: "cancel", onClick: () => setRenameTarget(null) },
          {
            label: tx("Rename"),
            role: "default",
            disabled: renamingTask || !renameValue.trim(),
            onClick: () => void commitRenameTask(),
          },
        ]}
      >
        <div className={styles.renameDialogBody}>
          <Input
            autoFocus
            className={styles.renameDialogInput}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            placeholder={tx("Conversation title…")}
            aria-label={tx("Conversation title…")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void commitRenameTask();
              }
            }}
          />
        </div>
      </Dialog>
      <LinkedWorkspaceModal
        open={linkedModalOpen}
        target={linkedModalTarget}
        initialMemberPaths={linkedModalPreset?.memberPaths}
        initialGroupId={linkedModalPreset?.groupId ?? null}
        groups={customGroups}
        availableProjects={visibleProjects}
        onClose={() => setLinkedModalOpen(false)}
        onSubmit={handleSaveLinkedWorkspace}
        onReinject={(id) => handleReinjectLinkedWorkspace(id, linkedModalTarget?.name)}
        onDelete={handleDeleteLinkedWorkspace}
      />
      <SessionSearchPalette
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onOpen={(hit) => void openSearchHit(hit)}
      />
    </div>
  );
}
