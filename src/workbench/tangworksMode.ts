/**
 * 锐唐阁 (TangWorks) 多窗口模式状态与跨窗口切换协调。
 *
 * 窗口规则：
 * - 工作台模式 → 编辑器模式：始终新弹出一个独立编辑器窗口，不覆盖工作台窗口。
 * - 编辑器模式 → 工作台模式：始终打开或聚焦全局唯一的同一个工作台窗口。
 */
import { create } from "zustand";
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";
import { call, commands, isTauri } from "@/platform/ipc";
import { openProject } from "@/platform/project";

export type TangWorksMode = "editor" | "workbench";

const STORAGE_KEY = "tangworks.window.mode";
const WORKBENCH_LABEL_KEY = "tangworks.workbench.windowLabel";
const EDITOR_WINDOWS_KEY = "tangworks.editor.windows";
const PENDING_MODE_KEY = "tangworks.pendingWindowMode";
const STARTUP_MODE_KEY = "tangworks.startup.mode";
const CLOSE_BEHAVIOR_KEY = "tangworks.close.behavior";
const WORKBENCH_SINGLETON_LABEL = "tangworks-workbench";

export type CloseWindowBehavior = "ask" | "minimize" | "exit";

/** 读取关闭最后一个窗口时的托盘行为偏好（默认每次询问） */
export function getCloseWindowBehavior(): CloseWindowBehavior {
  try {
    const saved = window.localStorage.getItem(CLOSE_BEHAVIOR_KEY);
    if (saved === "minimize" || saved === "exit" || saved === "ask") return saved;
  } catch {
    // 忽略受限存储错误
  }
  return "ask";
}

/** 保存关闭最后一个窗口时的托盘行为偏好 */
export function setCloseWindowBehavior(behavior: CloseWindowBehavior): void {
  try {
    if (behavior === "ask") window.localStorage.removeItem(CLOSE_BEHAVIOR_KEY);
    else window.localStorage.setItem(CLOSE_BEHAVIOR_KEY, behavior);
  } catch {
    // 忽略
  }
}

function normProjectKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function readEditorWindowMap(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(EDITOR_WINDOWS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeEditorWindowMap(map: Record<string, string>): void {
  try {
    window.localStorage.setItem(EDITOR_WINDOWS_KEY, JSON.stringify(map));
  } catch {
    // 忽略
  }
}

/** 记录当前编辑器窗口打开的项目根目录（供工作台切换时优先复用已打开的该项目编辑器窗口） */
export function recordEditorWindowProject(projectRoot: string | null | undefined): void {
  const label = currentWindowLabel();
  if (!label) return;
  const map = readEditorWindowMap();
  const isEditor = useTangWorksMode.getState().mode === "editor" && label !== WORKBENCH_SINGLETON_LABEL;
  if (isEditor && projectRoot?.trim()) {
    map[label] = normProjectKey(projectRoot.trim());
  } else {
    delete map[label];
  }
  writeEditorWindowMap(map);
}

/** 读取用户记住的直接启动模式（未记忆返回 null，启动时展示模式选择页） */
export function getRememberedStartupMode(): TangWorksMode | null {
  try {
    const saved = window.localStorage.getItem(STARTUP_MODE_KEY);
    if (saved === "workbench" || saved === "editor") return saved;
  } catch {
    // 忽略受限存储错误
  }
  return null;
}

/** 保存或清除用户记住的启动模式 */
export function setRememberedStartupMode(mode: TangWorksMode | null): void {
  try {
    if (mode) window.localStorage.setItem(STARTUP_MODE_KEY, mode);
    else window.localStorage.removeItem(STARTUP_MODE_KEY);
  } catch {
    // 忽略
  }
  useTangWorksMode.setState({ rememberedStartupMode: mode });
}

/** 判断路径是否指向内置的「自由聊天」目录（大小写与斜杠兼容 Windows） */
export function isStandaloneChatPath(path: string | null | undefined, chatRoot: string | null | undefined): boolean {
  if (!path || !chatRoot) return false;
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(path) === norm(chatRoot);
}

/** 在当前窗口直接进入工作台模式（若有最近项目则静默载入首个项目；若 0 项目则载入内置自由聊天目录作为后台上下文） */
export async function enterWorkbenchInCurrentWindow(): Promise<void> {
  // 若当前窗口已被显式指定为编辑器模式，绝不劫持回工作台
  if (explicitWindowMode === "editor") return;
  useTangWorksMode.getState().setMode("workbench");
  if (!isTauri()) return;
  try {
    const recent = await commands.recentProjects();
    const first = recent.find((r) => !r.missing);
    if (first?.path) {
      await openProject(first.path);
      return;
    }
    // 0 项目时静默挂载内置「自由聊天」目录，确保不绑定任何代码项目也能直接发起多 Agent 对话
    const snap = await call(commands.workbenchSnapshot());
    if (snap.chatRoot) {
      useTangWorksMode.getState().setStandaloneChatRoot(snap.chatRoot);
      await openProject(snap.chatRoot);
    }
  } catch {
    // 打开失败时仍留在工作台，用户可点击「添加文件夹 / 项目…」
  }
}

function currentWindowLabel(): string | null {
  if (!isTauri()) return null;
  try {
    return getCurrentWindow().label;
  } catch {
    return null;
  }
}

function consumePendingMode(): TangWorksMode | null {
  try {
    const raw = window.localStorage.getItem(PENDING_MODE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { mode?: unknown; at?: unknown };
    window.localStorage.removeItem(PENDING_MODE_KEY);
    if (
      (parsed.mode === "workbench" || parsed.mode === "editor") &&
      typeof parsed.at === "number" &&
      Date.now() - parsed.at < 30_000
    ) {
      return parsed.mode;
    }
  } catch {
    // 忽略受限存储错误
  }
  return null;
}

/** 记录本窗口是否被显式指定为某种模式（URL 参数 / 单例工作台标签 / 跨窗口交接 / 本会话已有模式） */
let explicitWindowMode: TangWorksMode | null = null;

export function getExplicitWindowMode(): TangWorksMode | null {
  return explicitWindowMode;
}

function readInitialMode(): TangWorksMode {
  try {
    // 1. 优先读取 URL 查询参数（由原生后端新建窗口时注入）
    const params = new URLSearchParams(window.location.search);
    const paramMode = params.get("tangworksMode");
    if (paramMode === "workbench" || paramMode === "editor") {
      explicitWindowMode = paramMode;
      window.sessionStorage.setItem(STORAGE_KEY, paramMode);
      return paramMode;
    }

    // 2. 固定的单例工作台窗口标签始终为 workbench 模式
    if (currentWindowLabel() === WORKBENCH_SINGLETON_LABEL) {
      explicitWindowMode = "workbench";
      window.sessionStorage.setItem(STORAGE_KEY, "workbench");
      return "workbench";
    }

    // 3. 跨窗口模式交接（例如工作台点击「编辑器」新弹出的独立编辑器窗口）
    const pending = consumePendingMode();
    if (pending) {
      explicitWindowMode = pending;
      window.sessionStorage.setItem(STORAGE_KEY, pending);
      return pending;
    }

    const saved = window.sessionStorage.getItem(STORAGE_KEY);
    if (saved === "workbench" || saved === "editor") {
      explicitWindowMode = saved;
      return saved;
    }
  } catch {
    // 忽略受限存储环境错误
  }
  return "editor";
}

function recordWorkbenchWindowLabel(mode: TangWorksMode) {
  const label = currentWindowLabel();
  if (!label) return;
  try {
    if (mode === "workbench") {
      window.localStorage.setItem(WORKBENCH_LABEL_KEY, label);
    } else if (window.localStorage.getItem(WORKBENCH_LABEL_KEY) === label) {
      window.localStorage.removeItem(WORKBENCH_LABEL_KEY);
    }
  } catch {
    // 忽略
  }
}

/** 声明当前窗口为全局唯一工作台窗口（防止 HMR 或其他窗口切换覆盖记录） */
export function claimWorkbenchWindow(): void {
  recordWorkbenchWindowLabel("workbench");
}

export interface WorkbenchWorktreeOption {
  path: string;
  name: string;
  branch: string | null;
  main: boolean;
}

export interface WorkbenchProjectOption {
  path: string;
  name: string;
  branch: string | null;
  /** 所属自定义分组 ID（未归组为 null） */
  groupId?: string | null;
  /** 所属自定义分组名称（未归组为 null） */
  groupName?: string | null;
  /** 项目颜色标记（blue/green/amber/purple/rose/cyan） */
  color?: string | null;
  /** 分组颜色标记 */
  groupColor?: string | null;
  /** 该项目下的工作树列表（主工作树 + 关联工作树） */
  worktrees?: WorkbenchWorktreeOption[];
}

interface TangWorksModeState {
  mode: TangWorksMode;
  rememberedStartupMode: TangWorksMode | null;
  targetProjectRoot: string | null;
  /** 最近一次活跃的真实代码项目根目录（排除内置自由聊天目录），供「自由聊天」切回编辑器时兜底 */
  lastRealProjectRoot: string | null;
  targetBranch: string | null;
  /** 内置无项目「自由聊天」目录，由工作台快照下发 */
  standaloneChatRoot: string | null;
  /** 工作台当前纳管的项目列表，供新任务页下拉直接切换项目或自由聊天 */
  workbenchProjects: WorkbenchProjectOption[];
  /** 分支或工作树变更版本号：HomeEditor 切换分支后递增，通知工作台侧边栏与顶栏即时刷新 */
  workbenchRevision: number;
  setMode: (mode: TangWorksMode) => void;
  toggleMode: () => void;
  setTargetWorkspace: (root: string | null, branch?: string | null) => void;
  setStandaloneChatRoot: (root: string | null) => void;
  setWorkbenchProjects: (projects: WorkbenchProjectOption[]) => void;
  bumpWorkbenchRevision: () => void;
}

const initialMode = readInitialMode();
recordWorkbenchWindowLabel(initialMode);

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    const label = currentWindowLabel();
    if (!label) return;
    try {
      if (window.localStorage.getItem(WORKBENCH_LABEL_KEY) === label) {
        window.localStorage.removeItem(WORKBENCH_LABEL_KEY);
      }
      const editors = readEditorWindowMap();
      if (label in editors) {
        delete editors[label];
        writeEditorWindowMap(editors);
      }
    } catch {
      // 忽略
    }
  });
}

export const useTangWorksMode = create<TangWorksModeState>((set) => ({
  mode: initialMode,
  rememberedStartupMode: getRememberedStartupMode(),
  targetProjectRoot: null,
  lastRealProjectRoot: null,
  targetBranch: null,
  standaloneChatRoot: null,
  workbenchProjects: [],
  workbenchRevision: 0,
  setMode: (mode) => {
    explicitWindowMode = mode;
    try {
      window.sessionStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // 忽略
    }
    recordWorkbenchWindowLabel(mode);
    set({ mode });
  },
  toggleMode: () => {
    const current = useTangWorksMode.getState().mode;
    if (current === "workbench") {
      void openEditorWindow(resolveEditorTargetProject());
    } else {
      void openWorkbenchWindow();
    }
  },
  setTargetWorkspace: (root, branch = null) =>
    set((s) => ({
      targetProjectRoot: root,
      targetBranch: branch,
      // 若本次切换指向真实代码项目（而非内置 tangworks-chats 自由聊天目录），同步记住最近一次真实项目
      lastRealProjectRoot:
        root?.trim() && !isStandaloneChatPath(root, s.standaloneChatRoot) ? root : s.lastRealProjectRoot,
    })),
  setStandaloneChatRoot: (root) =>
    set((s) => ({
      standaloneChatRoot: root,
      lastRealProjectRoot: isStandaloneChatPath(s.lastRealProjectRoot, root) ? null : s.lastRealProjectRoot,
    })),
  setWorkbenchProjects: (workbenchProjects) => set({ workbenchProjects }),
  bumpWorkbenchRevision: () => set((s) => ({ workbenchRevision: s.workbenchRevision + 1 })),
}));

/**
 * 解析从工作台切换到「编辑器」窗口时应打开或聚焦的真实项目根目录：
 * 1. 优先使用当前活跃工作区 targetProjectRoot（排除内置自由聊天目录 tangworks-chats）；
 * 2. 若当前正处于自由聊天，回落到工作台最近一次激活的真实项目 lastRealProjectRoot；
 * 3. 再回落到调用方传入的 fallbackProjectRoot（例如 useProject 当前主项目，同样排除自由聊天目录）；
 * 4. 最后回落到工作台纳管列表中的首个非自由聊天项目；若全无真实项目则返回 null（进入欢迎页/空窗口）。
 */
export function resolveEditorTargetProject(fallbackProjectRoot?: string | null): string | null {
  const { targetProjectRoot, lastRealProjectRoot, workbenchProjects, standaloneChatRoot } = useTangWorksMode.getState();
  const isRealProject = (p: string | null | undefined): p is string =>
    !!p?.trim() && !isStandaloneChatPath(p, standaloneChatRoot);

  if (isRealProject(targetProjectRoot)) return targetProjectRoot;
  if (isRealProject(lastRealProjectRoot)) return lastRealProjectRoot;
  if (isRealProject(fallbackProjectRoot)) return fallbackProjectRoot;
  const firstManaged = workbenchProjects.find((p) => isRealProject(p.path))?.path;
  return firstManaged ?? null;
}

/**
 * 工作台模式 → 编辑器模式：
 * - 若该项目已经在某个独立编辑器窗口打开，直接弹出并聚焦那个编辑器窗口（带文件时将文件交给该窗口打开）；
 * - 否则新弹出一个独立编辑器窗口，绝不覆盖工作台窗口。
 */
export async function openEditorWindow(projectPath?: string | null, files: string[] = []): Promise<void> {
  if (!isTauri()) {
    useTangWorksMode.getState().setMode("editor");
    return;
  }
  const target = projectPath?.trim() || null;
  const me = currentWindowLabel();

  // 1. 优先查找已打开该项目的独立编辑器窗口（排除当前窗口与工作台窗口）
  if (target) {
    try {
      const targetKey = normProjectKey(target);
      const wbLabel = window.localStorage.getItem(WORKBENCH_LABEL_KEY);
      const editors = readEditorWindowMap();
      const all = await getAllWindows();
      const liveLabels = new Set(all.map((w) => w.label));
      // 清理已关闭的残留记录
      let dirty = false;
      for (const lbl of Object.keys(editors)) {
        if (!liveLabels.has(lbl)) {
          delete editors[lbl];
          dirty = true;
        }
      }
      if (dirty) writeEditorWindowMap(editors);

      const existing = all.find(
        (w) =>
          w.label !== me &&
          w.label !== WORKBENCH_SINGLETON_LABEL &&
          w.label !== wbLabel &&
          editors[w.label] === targetKey,
      );
      if (existing) {
        if (files.length === 0) {
          await existing.unminimize().catch(() => undefined);
          await existing.show().catch(() => undefined);
          await existing.setFocus();
          return;
        }
        // 需要打开具体文件时，交由后端把文件发送到已打开的编辑器窗口并聚焦
        try {
          await call(commands.windowOpenTangworksEditor(target, files));
          return;
        } catch {
          await existing.unminimize().catch(() => undefined);
          await existing.show().catch(() => undefined);
          await existing.setFocus();
          return;
        }
      }
    } catch {
      // 忽略枚举异常，回退到后端处理
    }
  }

  try {
    await call(commands.windowOpenTangworksEditor(target, files));
    return;
  } catch {
    // 兼容旧版未重启二进制：仅在回退到通用开窗命令时写入一次性模式交接标记，避免污染正常窗口的 localStorage
    try {
      window.localStorage.setItem(PENDING_MODE_KEY, JSON.stringify({ mode: "editor", at: Date.now() }));
    } catch {
      // 忽略
    }
  }
  try {
    const fileArg = files[0] ?? "";
    if (fileArg) {
      await call(commands.windowOpenFileInNewWindow(target, fileArg));
      return;
    }
    if (target) {
      const res = await call(commands.windowOpenProject(target, true, []));
      if (res.kind === "focused" && res.label === me) {
        await call(commands.windowOpenFileInNewWindow(target, target));
      }
      return;
    }
    await call(commands.windowNew());
  } catch (err) {
    console.warn("openEditorWindow failed", err);
  }
}

/**
 * 编辑器模式 → 工作台模式：始终只打开或聚焦全局唯一的同一个工作台窗口。
 *
 * 优先查找已存在的任意工作台窗口（无论是首次直接启动进入工作台的 `main` 窗口，
 * 还是由编辑器弹出的 `tangworks-workbench` 窗口），找到即直接聚焦，绝不重复新建第二个工作台窗口。
 */
export async function openWorkbenchWindow(seedProject?: string | null): Promise<void> {
  if (useTangWorksMode.getState().mode === "workbench") return;
  if (!isTauri()) {
    useTangWorksMode.getState().setMode("workbench");
    return;
  }
  const me = currentWindowLabel();
  try {
    const recorded = window.localStorage.getItem(WORKBENCH_LABEL_KEY);
    const all = await getAllWindows();
    const existing = all.find(
      (w) => (w.label === WORKBENCH_SINGLETON_LABEL || (recorded && w.label === recorded)) && w.label !== me,
    );
    if (existing) {
      await existing.unminimize().catch(() => undefined);
      await existing.show().catch(() => undefined);
      await existing.setFocus();
      return;
    }
  } catch {
    // 忽略窗口枚举失败，继续走后端单例创建
  }
  const seed = seedProject?.trim() || null;
  try {
    await call(commands.windowOpenTangworksWorkbench(seed));
    return;
  } catch {
    // 兼容旧版未重启二进制：新建一个独立窗口并引导其进入工作台模式（保留当前编辑器窗口不动）
  }
  try {
    window.localStorage.setItem(PENDING_MODE_KEY, JSON.stringify({ mode: "workbench", at: Date.now() }));
    if (seed) {
      await call(commands.windowOpenFileInNewWindow(seed, seed));
    } else {
      await call(commands.windowNew());
    }
  } catch (err) {
    console.warn("openWorkbenchWindow failed", err);
  }
}
