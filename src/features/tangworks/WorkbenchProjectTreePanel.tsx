/**
 * 锐唐阁 (TangWorks) 工作台模式专用「多项目文件树」面板。
 *
 * 复用 OpenIDEA 原生虚拟化树 `<Tree>` 与 IDEA 主题文件/文件夹图标体系，
 * 但彻底脱离单窗口 `useProject()` 限制，直接通过 `commands.fsReadDir(path)`
 * 按需懒加载任意纳管项目或 Git Worktree 的目录树：
 *  - 默认自动跟随当前会话所在的工作区目录，也可通过顶部下拉切换任意纳管项目/工作树
 *  - 单击文件立即在工作台中央画布以预览标签打开，双击/回车固定为常驻标签
 *  - 支持 Locate 定位当前预览文件、键盘速搜（直接打字过滤跳转）、刷新、全部折叠、拖拽至对话输入框及右键菜单
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { FileEntry, FileStatus, WorkbenchProject } from "@/bindings";
import { executeAction } from "@/platform/actions";
import {
  canOpenWithSystemApp,
  canRevealInFileManager,
  fileManagerName,
  openWithSystemApp,
  revealInFileManager,
} from "@/platform/fileManager";
import { useTx, txPart } from "@/platform/i18n";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { basename, relativePath } from "@/platform/project";
import {
  FILES_DRAG,
  Icon,
  IconButton,
  Menu,
  Spinner,
  T,
  Tree,
  copyText,
  fileIconName,
  showContextMenu,
  themedFolderIconName,
  useFileIconRevision,
  type MenuItem,
  type TreeHandle,
} from "@/ui";
import { normWorkbenchPath } from "./workbenchGroups";
import styles from "./TangWorksWorkbench.module.css";

/** 工作台项目树节点数据结构 */
interface WorkbenchTreeNode {
  key: string;
  path: string;
  name: string;
  dir: boolean;
  root: boolean;
  ignored: boolean;
  excluded: boolean;
}

export interface WorkbenchProjectTreePanelProps {
  /** 当前工作台会话/CLI 正在激活的工作区路径 */
  activeWorkspacePath: string;
  /** 工作台所有纳管项目及其工作树 */
  projects: WorkbenchProject[];
  /** 是否自动跟随当前工作区；为 false 时优先展示 manualRoot */
  followActive: boolean;
  /** 手动指定查看的目录路径（例如从左侧项目列表或顶部下拉切换） */
  manualRoot: string | null;
  /** 更新跟随/手动目录选择状态 */
  onChangeRootSelection: (followActive: boolean, manualRoot: string | null) => void;
  /** 当前中央画布正在预览/打开的文件路径（用于 Locate 定位高亮） */
  activeFilePath: string | null;
  /** 当前工作区下的 Git 未提交变更（用于文件名称着色的 VCS 提示） */
  changes: readonly FileStatus[];
  /** 单击文件：在工作台中央画布打开/切换预览标签 */
  onPreviewFile: (path: string) => void;
  /** 双击或回车文件：在工作台中央画布固定为常驻标签 */
  onOpenFile: (path: string) => void;
  /** 在独立编辑器窗口中打开目录或文件 */
  onOpenInEditorWindow: (rootPath: string, files?: string[]) => void;
  /** 在指定目录下新建对话 */
  onNewConversation: (dirPath: string) => void;
}

const naturalOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** 判断目录条目是否为文件夹（兼容指向文件夹的符号链接） */
function isDirEntry(entry: FileEntry): boolean {
  return entry.kind === "dir" || (entry.kind === "symlink" && entry.size === 0);
}

/** 规范化比较路径（兼容 Windows 反斜杠与大小写） */
function normKey(p: string | null | undefined): string {
  return p ? normWorkbenchPath(p) : "";
}

/** 判断 target 是否等于 root 或位于 root 目录内部 */
function isSameOrInsidePath(target: string, root: string): boolean {
  const t = normKey(target);
  const r = normKey(root);
  if (!t || !r) return false;
  return t === r || t.startsWith(`${r}/`);
}

/** 根据 Git 变更状态返回 OpenIDEA 原生 VCS 语义色令牌 */
function vcsStatusColor(status: FileStatus | undefined): string | undefined {
  if (!status) return undefined;
  const kind = status.unstaged ?? status.staged;
  switch (kind) {
    case "conflicted":
      return "var(--vcs-conflict)";
    case "untracked":
      return "var(--vcs-untracked)";
    case "added":
      return "var(--vcs-added)";
    case "deleted":
      return "var(--vcs-deleted)";
    case "ignored":
      return "var(--vcs-ignored)";
    case "modified":
    case "renamed":
      return "var(--vcs-modified)";
    default:
      return undefined;
  }
}

/** 反查目录所属的项目名称与当前分支 */
function resolveRootMeta(
  projects: readonly WorkbenchProject[],
  effectiveRoot: string,
  effectiveRootKey: string,
): { name: string; branch: string | null } {
  for (const p of projects) {
    if (normKey(p.path) === effectiveRootKey) {
      return { name: p.name, branch: p.branch };
    }
    const wt = p.worktrees.find((w) => normKey(w.path) === effectiveRootKey);
    if (wt) {
      return { name: `${p.name} · ${wt.branch || wt.name}`, branch: wt.branch };
    }
  }
  return {
    name: effectiveRoot ? basename(effectiveRoot) || effectiveRoot : "",
    branch: null,
  };
}

export function WorkbenchProjectTreePanel({
  activeWorkspacePath,
  projects,
  followActive,
  manualRoot,
  onChangeRootSelection,
  activeFilePath,
  changes,
  onPreviewFile,
  onOpenFile,
  onOpenInEditorWindow,
  onNewConversation,
}: WorkbenchProjectTreePanelProps) {
  const tx = useTx();
  // 订阅 IDEA 图标主题修订号，保证切换图标主题后项目树同步刷新图标
  useFileIconRevision();

  const [showIgnored, setShowIgnored] = useState(true);
  const [listings, setListings] = useState<Map<string, FileEntry[]>>(() => new Map());
  const [expandedByRoot, setExpandedByRoot] = useState<Map<string, ReadonlySet<string>>>(() => new Map());
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [loadingRoots, setLoadingRoots] = useState<Set<string>>(() => new Set());
  const [loadError, setLoadError] = useState<{ rootKey: string; message: string } | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  const projectMenuBtnRef = useRef<HTMLButtonElement>(null);
  const moreMenuBtnRef = useRef<HTMLButtonElement>(null);
  const treeRef = useRef<TreeHandle>(null);
  const revealingRef = useRef(false);
  const inflightRef = useRef<Map<string, Promise<FileEntry[]>>>(new Map());

  // 解析当前应展示的项目根目录及规范化键
  const fallbackRoot = projects[0]?.path ?? "";
  const effectiveRoot =
    followActive && activeWorkspacePath ? activeWorkspacePath : manualRoot || activeWorkspacePath || fallbackRoot;
  const effectiveRootKey = useMemo(() => normKey(effectiveRoot), [effectiveRoot]);
  const loadingRoot = loadingRoots.has(effectiveRootKey);
  const activeLoadError = loadError?.rootKey === effectiveRootKey ? loadError.message : null;

  // 反查当前根目录对应的主项目和工作树信息，用于标题栏展示与分支提示
  const rootMeta = useMemo(
    () => resolveRootMeta(projects, effectiveRoot, effectiveRootKey),
    [projects, effectiveRoot, effectiveRootKey],
  );
  const rootDisplayName = rootMeta.name || tx("Project");

  // Git 变更路径索引，用于文件着色
  const changeByPath = useMemo(() => {
    const map = new Map<string, FileStatus>();
    for (const c of changes) {
      map.set(normKey(c.path), c);
    }
    return map;
  }, [changes]);

  // 读取单个目录列表（带并发去重，避免快速点击或重复刷新发出冗余 IPC）
  const readDirectory = useCallback(async (dirPath: string): Promise<FileEntry[]> => {
    if (!dirPath || !isTauri()) return [];
    const k = normKey(dirPath);
    const existing = inflightRef.current.get(k);
    if (existing) return existing;
    const req = call(commands.fsReadDir(dirPath)).finally(() => {
      inflightRef.current.delete(k);
    });
    inflightRef.current.set(k, req);
    return req;
  }, []);

  // 加载并写入单个目录缓存
  const loadDirIntoCache = useCallback(
    async (dirPath: string, rootKeyForError?: string): Promise<FileEntry[]> => {
      if (!dirPath) return [];
      const dirKey = normKey(dirPath);
      if (rootKeyForError) {
        setLoadingRoots((prev) => {
          const next = new Set(prev);
          next.add(rootKeyForError);
          return next;
        });
      }
      try {
        const entries = await readDirectory(dirPath);
        setListings((prev) => {
          const next = new Map(prev);
          next.set(dirKey, entries);
          return next;
        });
        if (rootKeyForError) {
          setLoadError((prev) => (prev?.rootKey === rootKeyForError ? null : prev));
        }
        return entries;
      } catch (err) {
        if (rootKeyForError) {
          setLoadError({ rootKey: rootKeyForError, message: err instanceof Error ? err.message : String(err) });
        }
        return [];
      } finally {
        if (rootKeyForError) {
          setLoadingRoots((prev) => {
            if (!prev.has(rootKeyForError)) return prev;
            const next = new Set(prev);
            next.delete(rootKeyForError);
            return next;
          });
        }
      }
    },
    [readDirectory],
  );

  // 当前根目录展开状态（首次访问默认展开根目录本身）
  const expanded = useMemo(() => {
    if (!effectiveRoot) return new Set<string>();
    return expandedByRoot.get(effectiveRootKey) ?? new Set<string>([effectiveRoot]);
  }, [effectiveRoot, effectiveRootKey, expandedByRoot]);

  const setExpandedForCurrentRoot = useCallback(
    (next: ReadonlySet<string>) => {
      if (!effectiveRoot) return;
      setExpandedByRoot((prev) => {
        const map = new Map(prev);
        map.set(effectiveRootKey, next);
        return map;
      });
    },
    [effectiveRoot, effectiveRootKey],
  );

  // 切换根目录时自动拉取根目录内容，并确保已展开的子目录有缓存数据
  useEffect(() => {
    if (!effectiveRoot) return;
    let alive = true;
    const missing = [...expanded].filter(
      (dir) => isSameOrInsidePath(dir, effectiveRoot) && !listings.has(normKey(dir)),
    );
    if (!listings.has(effectiveRootKey) && !missing.some((d) => normKey(d) === effectiveRootKey)) {
      missing.unshift(effectiveRoot);
    }
    if (missing.length === 0) return;

    void Promise.all(
      missing.map((dir) => {
        if (!alive) return Promise.resolve([]);
        const rootFlag = normKey(dir) === effectiveRootKey ? effectiveRootKey : undefined;
        return loadDirIntoCache(dir, rootFlag);
      }),
    );

    return () => {
      alive = false;
    };
  }, [effectiveRoot, effectiveRootKey, expanded, listings, loadDirIntoCache]);

  // 订阅后端文件系统变更事件，静默增量刷新受影响的已展开目录
  useEffect(() => {
    if (!effectiveRoot || !isTauri()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const dirtyDirs = new Set<string>();

    const flush = () => {
      const dirs = [...dirtyDirs];
      dirtyDirs.clear();
      for (const dir of dirs) {
        void loadDirIntoCache(dir);
      }
    };

    const off = onIdeEvent("fsChanged", (ev) => {
      const touched = [...ev.created, ...ev.modified, ...ev.removed];
      let hit = false;
      for (const p of touched) {
        if (!isSameOrInsidePath(p, effectiveRoot)) continue;
        // 定位文件所在父目录，如果该目录已在缓存中则排入刷新队列
        const sep = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
        const parent = sep > 0 ? p.slice(0, sep) : effectiveRoot;
        const parentKey = normKey(parent);
        if (listings.has(parentKey)) {
          dirtyDirs.add(parent);
          hit = true;
        }
      }
      if (hit) {
        clearTimeout(timer);
        timer = setTimeout(flush, 250);
      }
    });

    return () => {
      clearTimeout(timer);
      off();
    };
  }, [effectiveRoot, listings, loadDirIntoCache]);

  // 刷新当前树中已加载的所有展开目录
  const refreshTree = useCallback(async () => {
    if (!effectiveRoot) return;
    const targets = [effectiveRoot, ...[...expanded].filter((d) => normKey(d) !== effectiveRootKey)];
    await Promise.all(targets.map((dir, idx) => loadDirIntoCache(dir, idx === 0 ? effectiveRootKey : undefined)));
  }, [effectiveRoot, effectiveRootKey, expanded, loadDirIntoCache]);

  // 定位并高亮当前中央画布正在预览的文件（自动逐级展开祖先目录并加载未读取的目录）
  const canLocateActive = !!(activeFilePath && effectiveRoot && isSameOrInsidePath(activeFilePath, effectiveRoot));
  const locateActiveFile = useCallback(async () => {
    if (!activeFilePath || !effectiveRoot || !isSameOrInsidePath(activeFilePath, effectiveRoot)) return;
    const rel = relativePath(effectiveRoot, activeFilePath);
    if (!rel) {
      revealingRef.current = true;
      treeRef.current?.reveal(effectiveRoot);
      revealingRef.current = false;
      return;
    }

    const sep = effectiveRoot.includes("\\") ? "\\" : "/";
    const cleanRoot = effectiveRoot.replace(/[\\/]+$/, "");
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    const ancestors: string[] = [effectiveRoot];
    let acc = cleanRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      acc = `${acc}${sep}${parts[i]}`;
      ancestors.push(acc);
    }

    // 并行拉取尚未缓存的祖先目录，确保 Tree 中存在目标文件节点
    const loadedLists = await Promise.all(
      ancestors.map((dir, i) => {
        const existing = listings.get(normKey(dir));
        return existing ? Promise.resolve(existing) : loadDirIntoCache(dir, i === 0 ? effectiveRootKey : undefined);
      }),
    );
    const parentEntries = loadedLists[loadedLists.length - 1] ?? [];
    const hit = parentEntries.find((e) => normKey(e.path) === normKey(activeFilePath));
    const matchedTarget = hit ? hit.path : activeFilePath;

    const nextExpanded = new Set(expanded);
    for (const dir of ancestors) nextExpanded.add(dir);
    setExpandedForCurrentRoot(nextExpanded);

    // 等下一帧 Tree 重建平面行后再滚动高亮，且避免触发二次预览请求
    requestAnimationFrame(() => {
      revealingRef.current = true;
      treeRef.current?.reveal(matchedTarget);
      revealingRef.current = false;
    });
  }, [
    activeFilePath,
    effectiveRoot,
    effectiveRootKey,
    expanded,
    listings,
    loadDirIntoCache,
    setExpandedForCurrentRoot,
  ]);

  const roots = useMemo<WorkbenchTreeNode[]>(() => {
    if (!effectiveRoot) return [];
    return [
      {
        key: effectiveRoot,
        path: effectiveRoot,
        name: basename(effectiveRoot) || effectiveRoot,
        dir: true,
        root: true,
        ignored: false,
        excluded: false,
      },
    ];
  }, [effectiveRoot]);

  const getKey = useCallback((node: WorkbenchTreeNode) => node.key, []);
  const getLabel = useCallback((node: WorkbenchTreeNode) => node.name, []);
  const isExpandable = useCallback((node: WorkbenchTreeNode) => node.dir, []);

  const getChildren = useCallback(
    (node: WorkbenchTreeNode): WorkbenchTreeNode[] | undefined => {
      if (!node.dir) return undefined;
      const raw = listings.get(normKey(node.path));
      if (!raw) return undefined;
      const filtered = showIgnored ? raw : raw.filter((e) => !e.ignored && !e.excluded);
      const sorted = [...filtered].sort((a, b) => {
        const ad = isDirEntry(a);
        const bd = isDirEntry(b);
        if (ad !== bd) return ad ? -1 : 1;
        return naturalOrder.compare(a.name, b.name);
      });
      return sorted.map((entry) => ({
        key: entry.path,
        path: entry.path,
        name: entry.name,
        dir: isDirEntry(entry),
        root: false,
        ignored: entry.ignored,
        excluded: entry.excluded,
      }));
    },
    [listings, showIgnored],
  );

  const loadChildren = useCallback(
    async (node: WorkbenchTreeNode) => {
      if (!node.dir) return;
      await loadDirIntoCache(node.path);
    },
    [loadDirIntoCache],
  );

  const getIcon = useCallback((node: WorkbenchTreeNode, isOpen: boolean) => {
    if (node.dir) {
      return themedFolderIconName(node.name, isOpen, false, node.path) ?? "folder";
    }
    return fileIconName(node.name, node.path);
  }, []);

  const getColor = useCallback(
    (node: WorkbenchTreeNode) => {
      if (node.root) return undefined;
      const vcs = vcsStatusColor(changeByPath.get(normKey(node.path)));
      if (vcs) return vcs;
      if (node.excluded || node.ignored) return "var(--vcs-ignored, var(--fg-muted))";
      return undefined;
    },
    [changeByPath],
  );

  const getDetail = useCallback(
    (node: WorkbenchTreeNode) => {
      if (!node.root) return undefined;
      return rootMeta.branch ? `${rootMeta.branch} · ${node.path}` : node.path;
    },
    [rootMeta.branch],
  );

  const onContextMenu = useCallback(
    (node: WorkbenchTreeNode | null, _sel: Set<string>, e: ReactMouseEvent) => {
      const target = node ?? roots[0];
      if (!target) return;
      const rel = target.root ? target.name : relativePath(effectiveRoot, target.path) || target.name;
      const items: MenuItem[] = [];
      if (!target.dir) {
        items.push(
          {
            id: "wpt-preview",
            label: tx("Preview File"),
            verbatim: true,
            icon: "eye",
            run: () => onPreviewFile(target.path),
          },
          {
            id: "wpt-keep",
            label: tx("Keep Tab Open"),
            verbatim: true,
            icon: "pin",
            run: () => onOpenFile(target.path),
          },
          {
            id: "wpt-open-editor",
            label: tx("Open in Editor Window"),
            verbatim: true,
            icon: "external-link",
            run: () => onOpenInEditorWindow(effectiveRoot, [target.path]),
          },
        );
      } else {
        items.push(
          {
            id: "wpt-new-chat",
            label: tx("New Conversation Here"),
            verbatim: true,
            icon: "plus",
            run: () => onNewConversation(target.path),
          },
          {
            id: "wpt-open-editor",
            label: tx("Open in Editor Window"),
            verbatim: true,
            icon: "external-link",
            run: () => onOpenInEditorWindow(target.path),
          },
        );
      }

      items.push(
        { kind: "separator" },
        {
          id: "wpt-send-agent",
          label: tx("Send to Agent"),
          verbatim: true,
          icon: "toolwindow-agents",
          run: () => void executeAction("agents.sendToAgent", [target.dir ? `${target.path}/` : target.path]),
        },
        {
          id: "wpt-copy-path",
          label: tx("Copy Path"),
          verbatim: true,
          icon: "copy",
          run: () => void copyText(target.path),
        },
        {
          id: "wpt-copy-rel",
          label: tx("Copy Relative Path"),
          verbatim: true,
          run: () => void copyText(rel),
        },
      );

      if (canRevealInFileManager()) {
        const fileManager = txPart(fileManagerName());
        items.push({
          id: "wpt-reveal",
          label: tx`Reveal in ${fileManager}`,
          verbatim: true,
          icon: "folder-open",
          run: () => void revealInFileManager(target.path),
        });
      }
      if (!target.dir && canOpenWithSystemApp()) {
        items.push({
          id: "wpt-open-system",
          label: tx("Open in System Application"),
          verbatim: true,
          run: () => void openWithSystemApp(target.path),
        });
      }
      items.push(
        { kind: "separator" },
        {
          id: "wpt-refresh",
          label: tx("Refresh"),
          verbatim: true,
          icon: "refresh",
          run: () =>
            void (target.dir
              ? loadDirIntoCache(target.path, target.root ? effectiveRootKey : undefined)
              : refreshTree()),
        },
      );

      showContextMenu(e, items);
    },
    [
      effectiveRoot,
      effectiveRootKey,
      loadDirIntoCache,
      onNewConversation,
      onOpenFile,
      onOpenInEditorWindow,
      onPreviewFile,
      refreshTree,
      roots,
      tx,
    ],
  );

  // 构建顶部「切换项目/工作树」下拉菜单项
  const switcherItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [
      {
        id: "wpt-follow-active",
        label: tx("Follow Active Workspace"),
        verbatim: true,
        checked: followActive,
        run: () => onChangeRootSelection(!followActive, manualRoot),
      },
    ];
    if (projects.length > 0) items.push({ kind: "separator" });
    for (const p of projects) {
      if (p.worktrees.length <= 1) {
        const active = normKey(p.path) === effectiveRootKey;
        items.push({
          id: `wpt-proj-${p.path}`,
          label: p.branch ? `${p.name} [${p.branch}]` : p.name,
          verbatim: true,
          icon: themedFolderIconName(p.name, false, false, p.path) ?? "folder",
          checked: active,
          run: () => onChangeRootSelection(normKey(p.path) === normKey(activeWorkspacePath), p.path),
        });
      } else {
        for (const wt of p.worktrees) {
          const active = normKey(wt.path) === effectiveRootKey;
          const label = `${p.name} · ${wt.branch || wt.name}${wt.main ? " [root]" : ""}`;
          items.push({
            id: `wpt-wt-${wt.path}`,
            label,
            verbatim: true,
            icon: wt.main ? "folder" : "branch",
            checked: active,
            run: () => onChangeRootSelection(normKey(wt.path) === normKey(activeWorkspacePath), wt.path),
          });
        }
      }
    }
    return items;
  }, [activeWorkspacePath, effectiveRootKey, followActive, manualRoot, onChangeRootSelection, projects, tx]);

  // 更多选项菜单（隐藏/忽略文件开关、独立窗口打开）
  const moreItems = useMemo<MenuItem[]>(
    () => [
      {
        id: "wpt-opt-follow",
        label: tx("Follow Active Workspace"),
        verbatim: true,
        checked: followActive,
        run: () => onChangeRootSelection(!followActive, manualRoot),
      },
      {
        id: "wpt-opt-ignored",
        label: tx("Show Ignored / Hidden Files"),
        verbatim: true,
        checked: showIgnored,
        run: () => setShowIgnored((v) => !v),
      },
      ...(effectiveRoot
        ? [
            { kind: "separator" as const },
            {
              id: "wpt-opt-editor",
              label: tx("Open in Editor Window"),
              verbatim: true,
              icon: "external-link",
              run: () => onOpenInEditorWindow(effectiveRoot),
            },
          ]
        : []),
    ],
    [effectiveRoot, followActive, manualRoot, onChangeRootSelection, onOpenInEditorWindow, showIgnored, tx],
  );

  return (
    <div className={styles.projectTreePanel} data-workbench-project-tree="">
      {/* 顶部项目切换栏 + 定位 / 刷新 / 全部折叠 / 选项 */}
      <div className={styles.projectTreeToolbar}>
        <button
          ref={projectMenuBtnRef}
          type="button"
          className={styles.projectTreeRootBtn}
          title={effectiveRoot || tx("Select Project")}
          aria-haspopup="menu"
          aria-expanded={projectMenuOpen}
          onClick={() => setProjectMenuOpen((v) => !v)}
        >
          <Icon
            name={themedFolderIconName(rootDisplayName, true, false, effectiveRoot) ?? "toolwindow-project"}
            size={13}
          />
          <span className={styles.projectTreeRootName}>{rootDisplayName}</span>
          <Icon name="chevron-down" size={11} />
        </button>
        <div className={styles.headerActions}>
          <IconButton
            icon="locate"
            size="small"
            title={tx("Select Opened File")}
            disabled={!canLocateActive}
            onClick={() => void locateActiveFile()}
          />
          <IconButton
            icon="refresh"
            size="small"
            title={tx("Refresh")}
            disabled={!effectiveRoot || loadingRoot}
            onClick={() => void refreshTree()}
          />
          <IconButton
            icon="collapse-all"
            size="small"
            title={tx("Collapse All")}
            disabled={!effectiveRoot}
            onClick={() => {
              if (effectiveRoot) setExpandedForCurrentRoot(new Set([effectiveRoot]));
            }}
          />
          <IconButton
            ref={moreMenuBtnRef}
            icon="more"
            size="small"
            title={tx("View Options")}
            aria-haspopup="menu"
            aria-expanded={moreMenuOpen}
            onClick={() => setMoreMenuOpen((v) => !v)}
          />
        </div>
      </div>

      <Menu
        open={projectMenuOpen}
        onClose={() => setProjectMenuOpen(false)}
        anchor={projectMenuBtnRef}
        items={switcherItems}
        aria-label={tx("Switch Project Tree Root")}
      />
      <Menu
        open={moreMenuOpen}
        onClose={() => setMoreMenuOpen(false)}
        anchor={moreMenuBtnRef}
        placement="bottom-end"
        items={moreItems}
        aria-label={tx("Project Tree View Options")}
      />

      {/* 树内容区 */}
      <div className={styles.projectTreeBody}>
        {!effectiveRoot ? (
          <div className={styles.emptyHint}>
            <T>Add a folder or select a workspace to browse its files.</T>
          </div>
        ) : !isTauri() ? (
          <div className={styles.emptyHint}>
            <T>Browser preview has no local backend. Use the TangWorks desktop app or start openidea-server --web.</T>
          </div>
        ) : activeLoadError ? (
          <div className={styles.projectTreeError}>
            <div className={styles.errorBanner}>
              <span className={styles.errorBannerText}>{activeLoadError}</span>
            </div>
            <button type="button" className={styles.showMoreBtn} onClick={() => void refreshTree()}>
              <T>Retry</T>
            </button>
          </div>
        ) : loadingRoot && !listings.has(effectiveRootKey) ? (
          <div className={styles.projectTreeLoading}>
            <Spinner size={16} />
          </div>
        ) : (
          <Tree<WorkbenchTreeNode>
            key={effectiveRootKey}
            handleRef={treeRef}
            roots={roots}
            getKey={getKey}
            getLabel={getLabel}
            getChildren={getChildren}
            isExpandable={isExpandable}
            loadChildren={loadChildren}
            getIcon={getIcon}
            getColor={getColor}
            getDetail={getDetail}
            getTooltip={(n) => n.path}
            getDirectory={(n) => (n.dir ? n.path : effectiveRoot)}
            getDragData={(nodes) => ({
              type: FILES_DRAG,
              payload: nodes.map((n) => (n.dir ? `${n.path}/` : n.path)).join("\n"),
            })}
            expanded={expanded}
            onExpandedChange={(next) => setExpandedForCurrentRoot(next)}
            selected={selected}
            onSelectionChange={(next, lead, reason) => {
              setSelected(next);
              if (reason === "contextMenu" || revealingRef.current || next.size !== 1 || !lead || lead.dir) return;
              // 单击文件时在工作台中央画布打开轻量预览标签（不丢失树内焦点也可顺滑连续看多个文件）
              onPreviewFile(lead.path);
            }}
            onActivate={(node) => {
              if (!node.dir) onOpenFile(node.path);
            }}
            onContextMenu={onContextMenu}
            speedSearch
            speedSearchAbove
            horizontalScroll
            overlayHorizontalScrollbar
            aria-label={tx("Project Tree")}
          />
        )}
      </div>
    </div>
  );
}
