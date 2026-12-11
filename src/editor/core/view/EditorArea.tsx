import { ContributedToolbar } from "@/workbench/ContributedToolbar";
import { useFilePresentations } from "@/ui/filePresentation";
/**
 * The editor area: split layout of panes, each with IDEA-style tabs (preview
 * tab in italics, pinned tabs, modified dot, file icons coloured by file
 * decorations, middle-click close, Alt+click close others, double-click to
 * keep a preview / maximize the editor, context menu) and the active editor.
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { GroupImperativeHandle } from "react-resizable-panels";
import { useShallow } from "zustand/react/shallow";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useEditorPrefs } from "@/platform/editorSettings";
import { basename, dirname } from "@/platform/project";
import { gitRevisionOf } from "@/platform/virtualDocs";
import {
  EDITOR_TAB_MIME,
  acceptsEditorDrop,
  dropOnEditor,
  editorDropAllowsSplit,
  getFileDecoration,
  prepareMenuGroups,
  textEditorWrapperFor,
  EditorShownProvider,
  EditorTabIdProvider,
  useContributions,
  useEditorGroupPanels,
  useFileDecorations,
  useEditorDocumentRevision,
  useEditorTabTints,
  useEditorTabTitles,
  useTextEditorWrappers,
  type EditorInput,
  type EditorKindContribution,
  useEditorShown,
  type TextEditorWrapperContribution,
} from "@/workbench/contributions";
import { useDistractionFree } from "@/workbench/distractionFree";
import { useFileColors } from "@/workbench/fileColors";
import { EmptyEditor } from "@/workbench/EditorArea";
import {
  EmptyState,
  IconButton,
  Menu,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  copyText,
  showContextMenu,
  registerDropTarget,
  useSelectionVisibility,
  FILES_DRAG,
  type MenuItem,
  type TabItem,
  type TabsDnd,
} from "@/ui";
import {
  editorController,
  isTextInput,
  tabIcon,
  tabTitle,
  tabTint,
  tabTrailing,
  useTabs,
  type VirtualInputData,
} from "../controller";
import { useDocMeta } from "../model/document";
import { MIN_SPLIT_SIZE, registerSplit } from "../splitSizes";
import { inputDirty } from "../model/customDocuments";
import { nodeId, type LayoutNode, type SplitEdge, type Tab } from "../model/tabs";
import { dropZoneAt } from "@/ui/pointerDrag";
import { disambiguateTitles } from "../model/tabTitles";
import { TextEditorHost } from "./TextEditorHost";
import { FindBar } from "./FindBar";
import { EditorBanners, VirtualBanner } from "./Banner";
import { CodeBreadcrumbs } from "./StatusItems";
import { SideTabsResizer, useSideTabsStyle } from "./SideTabsResizer";
import styles from "./EditorArea.module.css";
import { tx } from "@/platform/i18n";

/** The documents of a project-files drag: folders (trailing `/`) are not opened as editors. */
function droppedFiles(payload: string): string[] {
  return payload.split("\n").filter((p) => !!p && !p.endsWith("/"));
}

export function EditorAreaView() {
  const layout = useTabs((s) => s.layout);
  const empty = useTabs((s) => Object.values(s.panes).every((p) => p.tabs.length === 0));
  if (empty && layout.kind === "pane") return <EmptyEditorArea />;
  return (
    <div className={styles.area}>
      <LayoutView node={layout} />
    </div>
  );
}

/** The empty editor still accepts drops: reopening tabs, opening files, feature drags (agent tasks). */
function EmptyEditorArea() {
  const ref = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return registerDropTarget(el, {
      accepts: (type, data) => type === EDITOR_TAB_MIME || type === FILES_DRAG || acceptsEditorDrop(type, data),
      over: (data) => setOver(data.type !== FILES_DRAG || droppedFiles(data.payload).length > 0),
      leave: () => setOver(false),
      drop: (data) => {
        setOver(false);
        const paneId = Object.keys(useTabs.getState().panes)[0];
        if (!paneId) return;
        if (data.type === FILES_DRAG) {
          void editorController().openFilesIn(droppedFiles(data.payload), paneId, "center");
          return;
        }
        if (data.type !== EDITOR_TAB_MIME) {
          dropOnEditor(data, { paneId, zone: "center", index: 0 });
          return;
        }
        const p = parseTabPayload(data.payload);
        if (p) editorController().moveTab(p.paneId, p.tabId, paneId, 0);
      },
    });
  }, []);
  return (
    <div ref={ref} className={styles.area}>
      <EmptyEditor />
      {over && <div className={styles.dropZone} aria-hidden="true" />}
    </div>
  );
}

function LayoutView({ node }: { node: LayoutNode }): ReactNode {
  return node.kind === "pane" ? <PaneView paneId={node.paneId} /> : <SplitView node={node} />;
}

function SplitView({ node }: { node: Extract<LayoutNode, { kind: "split" }> }) {
  const group = useRef<GroupImperativeHandle | null>(null);
  const element = useRef<HTMLDivElement | null>(null);
  const { id, dir } = node;
  // A layout effect, so Maximize Editor run right after a split finds it.
  useLayoutEffect(
    () =>
      registerSplit(id, {
        getLayout: () => group.current?.getLayout() ?? {},
        setLayout: (layout) => group.current?.setLayout(layout),
        // The offset size, as react-resizable-panels measures panels against `minSize` (also under zoom).
        size: (childId) => {
          const panel = [...(element.current?.children ?? [])].find((c) => c.id === childId);
          return panel instanceof HTMLElement ? (dir === "row" ? panel.offsetWidth : panel.offsetHeight) : 0;
        },
      }),
    [id, dir],
  );
  return (
    <SplitGroup
      orientation={dir === "row" ? "horizontal" : "vertical"}
      className={styles.group}
      id={id}
      groupRef={group}
      elementRef={element}
    >
      {node.children.map((child, i) => (
        <Fragment key={nodeId(child)}>
          {i > 0 && <SplitHandle />}
          <SplitPanel id={nodeId(child)} minSize={MIN_SPLIT_SIZE}>
            <LayoutView node={child} />
          </SplitPanel>
        </Fragment>
      ))}
    </SplitGroup>
  );
}

type DropZone = SplitEdge | "center";

function parseTabPayload(raw: string): { paneId: string; tabId: string } | null {
  try {
    const v = JSON.parse(raw) as { paneId?: unknown; tabId?: unknown };
    return typeof v.paneId === "string" && typeof v.tabId === "string" ? { paneId: v.paneId, tabId: v.tabId } : null;
  } catch {
    return null;
  }
}

/** Directory hints for open files sharing a name, across all panes. */
function useTitleHints(): Map<string, string> {
  const paths = useTabs(
    useShallow((s) => {
      const out: string[] = [];
      for (const p of Object.values(s.panes))
        for (const t of p.tabs) if (t.input.kind === "file" && t.input.path) out.push(t.input.path);
      return out.sort();
    }),
  );
  const labels = useFileDecorations(useShallow(() => paths.map((p) => getFileDecoration(p)?.tabTitle ?? basename(p))));
  return useMemo(() => {
    const byPath = new Map(paths.map((p, i) => [p, labels[i]!]));
    return disambiguateTitles(paths, (p) => byPath.get(p) ?? basename(p));
  }, [paths, labels]);
}

const EMPTY_TABS: Tab[] = [];
const virtualData = (input: EditorInput) => input.data as VirtualInputData | undefined;

/** 共享编辑器标签数据组装（图标、VCS 着色、重名目录前缀、修改圆点、斜体预览态等），供 PaneView 与工作台标签条复用 */
function usePaneTabItems(tabs: Tab[], opts?: { previewKey?: string | null; idByInputKey?: boolean }): TabItem[] {
  const previewKey = opts?.previewKey ?? null;
  const idByInputKey = !!opts?.idByInputKey;
  const kinds = useContributions((s) => s.editorKinds);
  const titleRevision = useEditorTabTitles((s) => s.revision);
  const tintRevision = useEditorTabTints((s) => s.revision);
  const paths = tabs.map((t) => t.input.path ?? "");
  const textDirty = useDocMeta(useShallow((s) => paths.map((p) => !!s[p]?.dirty)));
  useEditorDocumentRevision();
  const dirty = tabs.map((tab, i) => inputDirty(tab.input, kinds) ?? textDirty[i] ?? false);
  const colors = useFileDecorations(useShallow(() => paths.map((p) => (p ? (getFileDecoration(p)?.color ?? "") : ""))));
  const tints = useFileDecorations(useShallow(() => paths.map((p) => (p ? (getFileDecoration(p)?.tint ?? "") : ""))));
  const tabLabels = useFileDecorations(useShallow(() => paths.map((p) => getFileDecoration(p)?.tabTitle)));
  const tabIcons = useFileDecorations(useShallow(() => paths.map((p) => getFileDecoration(p)?.tabIcon)));
  const errors = useFileDecorations(useShallow(() => paths.map((p) => !!p && !!getFileDecoration(p)?.error)));
  const fileColors = useFileColors("editorTabs");

  const hints = useTitleHints();
  const tabPrefs = useEditorPrefs().tabs;
  const { showExtension, markModified, showCloseButton, showFileIcon, showDirectoryForNonUnique, showFullPathOnHover } =
    tabPrefs;

  const files = useFilePresentations(
    tabs.flatMap((t) => (t.input.kind === "file" && t.input.path ? [t.input.path] : [])),
  );
  return useMemo(() => {
    // A kind's title may change without the tab state (a renamed agent task).
    void titleRevision;
    // A kind's tab tint comes from its own store (a data source's colour), which the tab
    // state knows nothing about: `tintRevision` says it moved.
    void tintRevision;
    const names = tabs.map((t) => tabTitle(t.input, kinds));
    return tabs.map((t, i) => {
      const full = names[i]!;
      const dot = full.lastIndexOf(".");
      const kindTint = tabTint(t.input, kinds);
      const tint =
        tints[i] ||
        kindTint ||
        (fileColors && t.input.kind === "file" && t.input.path ? fileColors(t.input.path) : undefined);
      const name = tabLabels[i] ?? (t.input.kind === "file" && !showExtension && dot > 0 ? full.slice(0, dot) : full);
      const dupe = !showDirectoryForNonUnique
        ? null
        : t.input.kind === "file" && t.input.path
          ? (hints.get(t.input.path) ?? null)
          : names.filter((n) => n === name).length > 1 && t.input.path
            ? (gitRevisionOf(t.input.path)?.revision.slice(0, 8) ?? basename(dirname(t.input.path)))
            : null;
      const kindMark = tabTrailing(t.input, kinds);
      const file = t.input.kind === "file" && t.input.path ? files.get(t.input.path) : undefined;
      const title = markModified && dirty[i] ? `*${name}` : name;
      const prefix = t.input.kind === "file" && dupe ? (dupe.endsWith("/") ? dupe : `${dupe}/`) : null;
      return {
        id: idByInputKey ? t.input.key : t.id,
        label: prefix ? (
          <span className={styles.tabPath}>
            <span className={styles.tabDirectory}>
              <span>{prefix}</span>
            </span>
            <span className={clsx(styles.tabFilename, file?.deprecated && styles.deprecated)}>{title}</span>
          </span>
        ) : (
          <>
            {file?.deprecated ? <span className={styles.deprecated}>{title}</span> : title}
            {dupe && <span className={styles.dupe}>{dupe}</span>}
          </>
        ),
        text: prefix ? `${prefix}${name}` : dupe ? `${name} — ${dupe}` : name,
        verbatim: true,
        icon: showFileIcon
          ? t.input.kind === "file" && t.input.path
            ? (tabIcons[i] ?? file?.icon)
            : tabIcon(t.input, kinds)
          : undefined,
        italic: t.preview || (!!previewKey && t.input.key === previewKey),
        pinned: t.pinned,
        error: t.input.kind === "file" && errors[i],
        modified: dirty[i],
        // IDEA: hiding the close button is visual only. Keep close gestures
        // (middle click, Shift+click, Delete) alive when its position is None.
        showCloseButton,
        color: colors[i] || undefined,
        tint,
        // A decoration-tinted tab keeps the full `--tint-strength`; only the softer file
        // colour drops to `--file-tint-strength`, so a table matches its console.
        tintStrength: tints[i] || kindTint ? undefined : "var(--file-tint-strength)",
        tooltip: virtualTooltip(t.input) ?? (showFullPathOnHover ? (t.input.path ?? name) : undefined),
        trailing: kindMark,
      };
    });
  }, [
    files,
    tabs,
    kinds,
    titleRevision,
    tintRevision,
    dirty,
    colors,
    errors,
    tints,
    tabLabels,
    tabIcons,
    fileColors,
    hints,
    showExtension,
    markModified,
    showCloseButton,
    showFileIcon,
    showDirectoryForNonUnique,
    showFullPathOnHover,
    previewKey,
    idByInputKey,
  ]);
}

function PaneView({ paneId }: { paneId: string }) {
  const ctrl = editorController();
  const pane = useTabs((s) => s.panes[paneId]);
  const isActivePane = useTabs((s) => s.activePane === paneId);
  const multiPane = useTabs((s) => s.layout.kind === "split");
  const kinds = useContributions((s) => s.editorKinds);
  const wrappers = useTextEditorWrappers((s) => s.wrappers);
  const tabs = useMemo(() => pane?.tabs ?? EMPTY_TABS, [pane]);
  const items = usePaneTabItems(tabs);
  const [dropZone, setDropZone] = useState<DropZone | null>(null);
  const tabPrefs = useEditorPrefs().tabs;
  const distractionFree = useDistractionFree((s) => s.active);

  const pinnedCount = tabs.filter((t) => t.pinned).length;
  // Settings › Editor Tabs › Tab placement Left / Right: a vertical, scrolling column.
  const vertical = tabPrefs.placement === "left" || tabPrefs.placement === "right";
  const sideTabsStyle = useSideTabsStyle();
  const pinnedRow = tabPrefs.pinnedSeparateRow && pinnedCount > 0 && pinnedCount < tabs.length;
  const dnd = useMemo(() => {
    // A tab released outside the window detaches into a forced new window.
    const dropOutside = (raw: string) => {
      const p = parseTabPayload(raw);
      if (p) void ctrl.detachTab(p.paneId, p.tabId);
    };
    const strip = (offset: number, pin?: boolean): TabsDnd => ({
      type: EDITOR_TAB_MIME,
      payload: (tabId) => JSON.stringify({ paneId, tabId }),
      accepts: (data) => acceptsEditorDrop(data.type, data),
      onDrop: (raw, index) => {
        const p = parseTabPayload(raw);
        if (p) ctrl.moveTab(p.paneId, p.tabId, paneId, index + offset, pin);
      },
      onExternalDrop: (data, index) => {
        dropOnEditor(data, { paneId, zone: "center", index: index + offset, pinned: pin });
      },
      onDropOutside: dropOutside,
    });
    return { all: strip(0), pinned: strip(0, true), rest: strip(pinnedCount, false) };
  }, [ctrl, paneId, pinnedCount]);

  // Dropping a tab or project files on the editor: an edge splits, the middle opens / moves here.
  const contentRef = useRef<HTMLDivElement>(null);
  const hasPane = !!pane;
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const zoneAt = (x: number, y: number) => dropZoneAt(x, y, el.getBoundingClientRect());
    return registerDropTarget(el, {
      accepts: (type, data) => type === EDITOR_TAB_MIME || type === FILES_DRAG || acceptsEditorDrop(type, data),
      over: (data, x, y) => {
        if (data.type === FILES_DRAG) setDropZone(droppedFiles(data.payload).length ? zoneAt(x, y) : null);
        else
          setDropZone(
            data.type === EDITOR_TAB_MIME || editorDropAllowsSplit(data.type, data) ? zoneAt(x, y) : "center",
          );
      },
      leave: () => setDropZone(null),
      drop: (data, x, y) => {
        const zone = zoneAt(x, y);
        setDropZone(null);
        if (data.type === FILES_DRAG) {
          void ctrl.openFilesIn(droppedFiles(data.payload), paneId, zone);
          return;
        }
        if (data.type !== EDITOR_TAB_MIME) {
          const target = useTabs.getState().panes[paneId];
          dropOnEditor(data, { paneId, zone, ...(zone === "center" ? { index: target?.tabs.length ?? 0 } : {}) });
          return;
        }
        const p = parseTabPayload(data.payload);
        if (!p) return;
        const target = useTabs.getState().panes[paneId];
        if (zone === "center") ctrl.moveTab(p.paneId, p.tabId, paneId, target?.tabs.length ?? 0);
        else ctrl.moveTabToSplit(p.paneId, p.tabId, paneId, zone);
      },
    });
  }, [ctrl, paneId, hasPane]);

  if (!pane) return null;
  const active = pane.tabs.find((t) => t.id === pane.active) ?? null;
  const kept = keptTabs(pane.tabs, pane.mru, kinds, wrappers);

  const onFocus = () => {
    setContext("editorFocus", true);
    if (!isActivePane) ctrl.focusPane(paneId);
    ctrl.publishContext();
  };
  const onBlur = (e: FocusEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("editorFocus", false);
    // 失焦时重新发布编辑器上下文，防止右键菜单关闭瞬间焦点切到智能体输入框后残留 editorTextFocus（OpenIDEA #9532）。
    ctrl.publishContext();
  };

  const hidden = tabPrefs.placement === "none" || distractionFree;
  const strip = (stripItems: TabItem[], stripDnd: TabsDnd, trailing: ReactNode) => (
    <Tabs
      className={clsx(styles.tabs, !pinnedRow && hidden && styles.tabsHidden)}
      variant="editor"
      orientation={vertical ? "vertical" : "horizontal"}
      aria-label="Editor tabs"
      items={stripItems}
      activeId={pane.active}
      panelIdPrefix={`editor-${paneId}`}
      dnd={stripDnd}
      layout={tabPrefs.multipleRows ? "wrap" : tabPrefs.oneRowOverflow === "squeeze" ? "squeeze" : "scroll"}
      hiddenTabsOnly
      showScrollButtons
      closePosition={tabPrefs.closeButtonPosition === "left" ? "left" : "right"}
      onSelect={(id) => ctrl.activate(paneId, id)}
      onClose={(id) => void ctrl.closeTab(paneId, id)}
      onCloseOthers={(id) => void ctrl.closeOthers(paneId, id)}
      onTogglePin={(id) => ctrl.togglePin(paneId, id)}
      closeOnShiftClick
      // IDEA: a double click on the strip's empty part maximizes the editor, as on a tab.
      onBlankDoubleClick={() => void executeAction("toolwindow.hideAll")}
      onDoubleClick={(id) => {
        // IDEA: a preview tab becomes a regular one; any other tab maximizes the editor.
        if (pane.tabs.find((t) => t.id === id)?.preview) ctrl.keepTab(paneId, id);
        else void executeAction("toolwindow.hideAll");
      }}
      onContextMenu={(id, e) => {
        const tab = pane.tabs.find((t) => t.id === id);
        if (!tab) return;
        e.preventDefault();
        // Contributed groups (Run '…') may read a background tab's file first (bounded wait).
        const at = { x: e.clientX, y: e.clientY };
        const path = tab.input.kind === "file" ? tab.input.path : undefined;
        if (!path) return showContextMenu(at, ctrl.tabMenu(paneId, tab));
        void prepareMenuGroups("editorTab", { paths: [path] }).then(() =>
          showContextMenu(at, ctrl.tabMenu(paneId, tab)),
        );
      }}
      trailing={trailing}
    />
  );
  const actions = active && !hidden ? <EditorTabActions paneId={paneId} tab={active} /> : undefined;

  return (
    <section
      className={clsx(
        styles.pane,
        multiPane && !isActivePane && styles.inactivePane,
        tabPrefs.placement === "bottom" && styles.tabsBottom,
        vertical && styles.tabsVertical,
        tabPrefs.placement === "right" && styles.tabsRight,
      )}
      style={vertical ? sideTabsStyle : undefined}
      data-pane-id={paneId}
      data-focus-scope=""
      aria-label={tx("Editor")}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {pinnedRow ? (
        // Settings › Editor Tabs › Show pinned tabs in a separate row.
        <div className={clsx(styles.tabRows, hidden && styles.tabsHidden)}>
          {strip(items.slice(0, pinnedCount), dnd.pinned, vertical ? actions : undefined)}
          {strip(items.slice(pinnedCount), dnd.rest, vertical ? undefined : actions)}
        </div>
      ) : (
        strip(items, dnd.all, actions)
      )}
      {vertical && !hidden && <SideTabsResizer side={tabPrefs.placement === "left" ? "left" : "right"} />}
      <div className={styles.body}>
        <div
          className={styles.content}
          role="tabpanel"
          id={active ? `editor-${paneId}-panel-${active.id}` : undefined}
          aria-labelledby={active ? `editor-${paneId}-tab-${active.id}` : undefined}
          ref={contentRef}
        >
          {kept.map((tab) => (
            <EditorSurface key={tab.id} tab={tab} shown={tab === active} kept>
              {isTextInput(tab.input) ? (
                <PaneContent paneId={paneId} tab={tab} tabsVisible={!hidden} />
              ) : (
                <KindEditor tab={tab} />
              )}
            </EditorSurface>
          ))}
          {!active ? (
            <EmptyEditor />
          ) : (
            !kept.includes(active) && <PaneContent paneId={paneId} tab={active} tabsVisible={!hidden} />
          )}
          {dropZone && <div className={clsx(styles.dropZone, styles[`drop-${dropZone}`])} aria-hidden="true" />}
        </div>
        <GroupPanels paneId={paneId} tabId={active && isTextInput(active.input) ? active.id : null} />
      </div>
    </section>
  );
}

/**
 * The group's contributed panels (plugin minimaps) at its right edge. Mounted once per group,
 * kept while it switches tabs; hidden while the group shows something other than a text editor.
 */
function GroupPanels({ paneId, tabId }: { paneId: string; tabId: string | null }) {
  const panels = useEditorGroupPanels((s) => s.panels);
  if (!panels.size) return null;
  return (
    <div className={styles.groupPanels} hidden={!tabId}>
      {[...panels.values()].map((p) => (
        <div key={p.id} className={styles.groupPanel} style={{ width: p.width }}>
          <p.component paneId={paneId} tabId={tabId} />
        </div>
      ))}
    </div>
  );
}

/** Tab tooltip of a library class: where it comes from, then its URI. */
function virtualTooltip(input: EditorInput): string | null {
  if (input.kind !== "virtual") return null;
  const d = virtualData(input);
  return [d?.description, input.path].filter(Boolean).join("\n");
}

const sourceShown = () => false;

/** Code breadcrumbs of a text editor, unless its wrapper hides the source (Markdown Preview Only). */
function PaneBreadcrumbs({
  wrapper,
  path,
  tabId,
  position,
}: {
  wrapper: TextEditorWrapperContribution | undefined;
  path: string;
  tabId: string;
  position: "top" | "bottom";
}) {
  // Keyed by the wrapper id, so the hook stays the same for the component's life.
  const useSourceHidden = wrapper?.useSourceHidden ?? sourceShown;
  if (useSourceHidden(tabId)) return null;
  return <CodeBreadcrumbs path={path} tabId={tabId} position={position} />;
}

function PaneContent({ paneId, tab, tabsVisible }: { paneId: string; tab: Tab; tabsVisible: boolean }) {
  const shown = useEditorShown();
  const crumbs = !useDistractionFree((s) => s.active) && shown;
  const wrappers = useTextEditorWrappers((s) => s.wrappers);
  if (isTextInput(tab.input)) {
    const virtual = tab.input.kind === "virtual" ? virtualData(tab.input) : undefined;
    const wrapper = wrapperForInput(wrappers, tab.input);
    const host = shown && <TextEditorHost key={tab.id} tabId={tab.id} />;
    return (
      <>
        {shown &&
          (virtual ? (
            <VirtualBanner path={tab.input.path!} decompiled={virtual.decompiled} description={virtual.description} />
          ) : (
            <EditorBanners path={tab.input.path} />
          ))}
        {shown && <FindBar paneId={paneId} />}
        {crumbs && (
          <PaneBreadcrumbs
            key={`top:${wrapper?.id}`}
            wrapper={wrapper}
            path={tab.input.path!}
            tabId={tab.id}
            position="top"
          />
        )}
        {wrapper ? (
          <wrapper.component
            key={tab.id}
            path={tab.input.path}
            tabId={tab.id}
            actionsInTabs={tabsVisible && !!wrapper.tabActions}
          >
            {host}
          </wrapper.component>
        ) : (
          host
        )}
        {crumbs && (
          <PaneBreadcrumbs
            key={`bottom:${wrapper?.id}`}
            wrapper={wrapper}
            path={tab.input.path!}
            tabId={tab.id}
            position="bottom"
          />
        )}
      </>
    );
  }
  return (
    <EditorSurface key={tab.id} tab={tab} shown>
      <KindEditor tab={tab} />
    </EditorSurface>
  );
}

/** Tabs of a pane kept mounted while hidden: the most recently used ones of `keepAlive` kinds. */
const KEPT_TABS = 5;

function keptTabs(
  tabs: Tab[],
  mru: string[],
  kinds: Map<string, EditorKindContribution>,
  wrappers: ReadonlyMap<string, TextEditorWrapperContribution>,
): Tab[] {
  const recent = mru
    .map((id) => tabs.find((t) => t.id === id))
    .filter(
      (t): t is Tab => !!t && (!!kinds.get(t.input.kind)?.keepAlive || !!wrapperForInput(wrappers, t.input)?.keepAlive),
    )
    .slice(0, KEPT_TABS);
  // In tab order, so switching tabs doesn't move their DOM (which would lose scroll offsets).
  return tabs.filter((t) => recent.includes(t));
}

/**
 * `shown`: the pane's visible tab, which focusing the editor area reaches. A hidden `kept` tab
 * keeps its layout (content-visibility), so showing it again needn't lay it out from scratch;
 * its content can't be focused or hit while skipped.
 */
function EditorSurface({
  tab,
  shown,
  kept = false,
  children,
}: {
  tab: Tab;
  shown: boolean;
  kept?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useSelectionVisibility(ref, kept);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!kept || shown || !el) return;
    const sel = el.ownerDocument.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.getRangeAt(0).intersectsNode(el)) {
      el.setAttribute("data-selection", "");
      sel.removeAllRanges();
    }
  }, [kept, shown]);
  return (
    <div
      ref={ref}
      className={clsx(
        styles.kind,
        kept && styles.kept,
        kept && isTextInput(tab.input) && styles.keptText,
        !shown && styles.keptHidden,
      )}
      data-editor-focus={shown && !isTextInput(tab.input) ? "" : undefined}
      tabIndex={-1}
      aria-hidden={shown ? undefined : true}
    >
      <EditorTabIdProvider value={tab.id}>
        <EditorShownProvider value={shown}>{children}</EditorShownProvider>
      </EditorTabIdProvider>
    </div>
  );
}

function KindEditor({ tab }: { tab: Tab }) {
  const kinds = useContributions((s) => s.editorKinds);
  const kind = kinds.get(tab.input.kind);
  if (!kind) return <EmptyState icon="file" title={tx`No editor for “${tab.input.kind}”`} />;
  const Component = kind.component;
  return <Component input={tab.input} />;
}

/** Actions at the right end of the tab row (IDEA: split, tab actions ⋮). */
function EditorTabActions({ paneId, tab }: { paneId: string; tab: Tab }) {
  const ctrl = editorController();
  const wrappers = useTextEditorWrappers((s) => s.wrappers);
  const LayoutActions = wrapperForInput(wrappers, tab.input)?.tabActions;
  const [open, setOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  return (
    <div className={styles.tabActions}>
      <ContributedToolbar slot="editor.title" />
      {LayoutActions && <LayoutActions path={tab.input.path!} tabId={tab.id} />}
      <IconButton
        icon="split"
        title="Split Right"
        size="small"
        onClick={() => {
          ctrl.activate(paneId, tab.id, false);
          ctrl.split(paneId, "row");
        }}
      />
      <IconButton
        ref={moreRef}
        icon="more"
        title="Tab Actions"
        size="small"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      />
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={moreRef}
        placement="bottom-end"
        aria-label="Tab actions"
        // Built when shown: every tab render (each open and switch) would otherwise assemble the whole menu.
        items={open ? ctrl.tabMenu(paneId, tab) : []}
      />
    </div>
  );
}

function wrapperForInput(wrappers: ReadonlyMap<string, TextEditorWrapperContribution>, input: EditorInput) {
  if (input.path && (input.kind === "file" || input.kind === "virtual")) {
    return textEditorWrapperFor(wrappers, input.path, input.kind === "virtual");
  }
}

/**
 * 供工作台模式中央画布直接内嵌渲染任意已打开的文件/预览/对比标签页，
 * 复用完整的 PaneContent（CodeMirror、查找条、Markdown/SVG 预览、ImageViewer、HexViewer 等）。
 */
export function WorkbenchEditorTabView({ inputKey }: { inputKey: string }) {
  const ctrl = editorController();
  // 使用 useShallow 保持 { paneId, tab } 快照引用稳定，避免 Zustand v5 / React 19 触发无限重渲染导致被 ErrorBoundary 吞成空白
  const match = useTabs(
    useShallow((s) => {
      for (const [paneId, pane] of Object.entries(s.panes)) {
        const tab = pane.tabs.find((t) => t.input.key === inputKey);
        if (tab) return { paneId, tab };
      }
      return null;
    }),
  );

  if (!match) {
    return <EmptyState icon="file" title={tx("Loading preview…")} />;
  }

  const { paneId, tab } = match;
  const onFocus = () => {
    setContext("editorFocus", true);
    ctrl.focusPane(paneId);
    ctrl.publishContext();
  };
  const onBlur = (e: FocusEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("editorFocus", false);
    // 失焦时重新发布编辑器上下文，防止右键菜单关闭瞬间焦点切到智能体输入框后残留 editorTextFocus（OpenIDEA #9532）。
    ctrl.publishContext();
  };

  return (
    <div
      className={styles.pane}
      data-pane-id={paneId}
      data-focus-scope=""
      tabIndex={-1}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <div className={styles.body}>
        <div className={styles.content}>
          <EditorTabIdProvider value={tab.id}>
            <EditorShownProvider value={true}>
              <PaneContent paneId={paneId} tab={tab} tabsVisible />
            </EditorShownProvider>
          </EditorTabIdProvider>
        </div>
      </div>
    </div>
  );
}

/** 渲染当前文件标签所属包装器提供的布局切换按钮（例如 Markdown 的「仅编辑 / 分栏预览 / 仅预览」） */
export function WorkbenchTabLayoutActions({ inputKey }: { inputKey: string }) {
  const wrappers = useTextEditorWrappers((s) => s.wrappers);
  const match = useTabs((s) => {
    for (const pane of Object.values(s.panes)) {
      const tab = pane.tabs.find((t) => t.input.key === inputKey);
      if (tab) return tab;
    }
    return null;
  });
  if (!match?.input.path) return null;
  const LayoutActions = wrapperForInput(wrappers, match.input)?.tabActions;
  if (!LayoutActions) return null;
  return <LayoutActions path={match.input.path} tabId={match.id} />;
}

/**
 * 工作台模式顶部的 Editor 风格标签条（直接复用 `<Tabs variant="editor" />` 与
 * `usePaneTabItems`）：支持横向滚动、溢出下拉列表（Show Hidden Tabs）、拖拽重排、
 * 中键关闭、Shift+单击关闭、双击固定斜体预览、图钉置顶以及工作台作用域右键菜单。
 */
export function WorkbenchTabStrip({
  workbenchKinds,
  workbenchFileKeys,
  activeInput,
  transientTab,
  previewKey,
  onSelectInput,
  onPromotePreview,
  onCloseKey,
  onCloseKeys,
  onDetachedKey,
  onNewTask,
  onOpenInEditorWindow,
  buildTaskMenu,
  multipleRows,
  onToggleMultipleRows,
  tabWidthMode = "maxWidth",
  onChangeTabWidthMode,
}: {
  workbenchKinds: ReadonlySet<string>;
  workbenchFileKeys: ReadonlySet<string>;
  activeInput: EditorInput;
  transientTab?: TabItem | null;
  previewKey: string | null;
  onSelectInput: (input: EditorInput) => void;
  onPromotePreview: (key: string) => void;
  onCloseKey: (key: string) => void;
  onCloseKeys: (keys: string[]) => void;
  onDetachedKey?: (key: string) => void;
  onNewTask: () => void;
  onOpenInEditorWindow?: (path: string) => void;
  buildTaskMenu?: (taskId: string) => MenuItem[];
  multipleRows?: boolean;
  onToggleMultipleRows?: () => void;
  tabWidthMode?: "maxWidth" | "fixed" | "full";
  onChangeTabWidthMode?: (mode: "maxWidth" | "fixed" | "full") => void;
}) {
  const ctrl = editorController();
  const tabPrefs = useEditorPrefs().tabs;
  const useMultipleRows = multipleRows ?? tabPrefs.multipleRows;
  const paneId = useTabs((s) => s.activePane);
  const rawTabs = useTabs((s) => s.panes[s.activePane]?.tabs ?? EMPTY_TABS);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);

  // 保持底层 pane.tabs 的原生标签顺序（绝不使用 openTabs() 的 MRU 倒序，避免点击切页时标签乱跳）
  const visibleTabs = useMemo(
    () =>
      rawTabs.filter((t) =>
        workbenchKinds.has(t.input.kind) ? t.input.kind !== "agent-home" : workbenchFileKeys.has(t.input.key),
      ),
    [rawTabs, workbenchKinds, workbenchFileKeys],
  );

  const builtItems = usePaneTabItems(visibleTabs, { previewKey, idByInputKey: true });
  const items: TabItem[] = useMemo(() => {
    if (transientTab && !visibleTabs.some((t) => t.input.key === transientTab.id)) {
      return [...builtItems, transientTab];
    }
    return builtItems;
  }, [builtItems, transientTab, visibleTabs]);

  const detachTab = useCallback(
    (targetPaneId: string, tabId: string) => {
      const tab = useTabs.getState().panes[targetPaneId]?.tabs.find((t) => t.id === tabId);
      void ctrl.detachTab(targetPaneId, tabId).then((detached) => {
        if (detached && tab) onDetachedKey?.(tab.input.key);
      });
    },
    [ctrl, onDetachedKey],
  );

  const dnd: TabsDnd = useMemo(
    () => ({
      type: EDITOR_TAB_MIME,
      payload: (key) => {
        const tab = visibleTabs.find((t) => t.input.key === key);
        return tab ? JSON.stringify({ paneId, tabId: tab.id }) : "";
      },
      onDrop: (raw, visibleIndex) => {
        const parsed = parseTabPayload(raw);
        if (!parsed || parsed.paneId !== paneId) return;
        const targetTab = visibleTabs[visibleIndex];
        const lastVisible = visibleTabs[visibleTabs.length - 1];
        const realIndex = targetTab
          ? rawTabs.indexOf(targetTab)
          : lastVisible
            ? rawTabs.indexOf(lastVisible) + 1
            : rawTabs.length;
        if (realIndex >= 0) ctrl.moveTab(parsed.paneId, parsed.tabId, paneId, realIndex);
      },
      // 与 OpenIDEA 编辑器模式保持一致：将标签拖出窗口外时拆分为独立新窗口打开
      onDropOutside: (raw) => {
        const parsed = parseTabPayload(raw);
        if (parsed) detachTab(parsed.paneId, parsed.tabId);
      },
    }),
    [ctrl, detachTab, paneId, rawTabs, visibleTabs],
  );

  const buildTabMenu = (tab: Tab): MenuItem[] => {
    const idx = visibleTabs.findIndex((t) => t.id === tab.id);
    const key = tab.input.key;
    const isPreview = tab.preview || previewKey === key;
    const path = tab.input.kind === "virtual" ? undefined : tab.input.path;
    const canDetach =
      !!useContributions.getState().editorKinds.get(tab.input.kind)?.openInWindow ||
      (!!tab.input.path && tab.input.kind === "file");
    const otherKeys = visibleTabs.filter((t) => t.input.key !== key).map((t) => t.input.key);
    const allKeys = visibleTabs.map((t) => t.input.key);
    const leftKeys = idx > 0 ? visibleTabs.slice(0, idx).map((t) => t.input.key) : [];
    const rightKeys =
      idx >= 0 && idx < visibleTabs.length - 1 ? visibleTabs.slice(idx + 1).map((t) => t.input.key) : [];

    const menu: MenuItem[] = [
      { label: "Close", run: () => onCloseKey(key) },
      { label: "Close Other Tabs", disabled: otherKeys.length === 0, run: () => onCloseKeys(otherKeys) },
      { label: "Close All Tabs", disabled: allKeys.length === 0, run: () => onCloseKeys(allKeys) },
      { label: "Close Tabs to the Left", disabled: leftKeys.length === 0, run: () => onCloseKeys(leftKeys) },
      { label: "Close Tabs to the Right", disabled: rightKeys.length === 0, run: () => onCloseKeys(rightKeys) },
      { kind: "separator" },
      {
        label: tab.pinned ? "Unpin Tab" : "Pin Tab",
        icon: "pin",
        run: () => ctrl.togglePin(paneId, tab.id),
      },
      ...(isPreview ? ([{ label: "Keep Tab Open", run: () => onPromotePreview(key) }] as MenuItem[]) : []),
      ...(canDetach ? ([{ label: "Open in New Window", run: () => detachTab(paneId, tab.id) }] as MenuItem[]) : []),
    ];
    // 会话标签右键注入 Codeg 风格全量会话操作（重命名、详情、Task Diff、归档、删除等）
    if (tab.input.kind === "agent-session" && buildTaskMenu) {
      const taskId = (tab.input.data as { task?: string } | undefined)?.task;
      if (taskId) {
        const extra = buildTaskMenu(taskId);
        if (extra.length > 0) {
          menu.push({ kind: "separator" }, ...extra);
        }
      }
    }
    if (path) {
      menu.push({ kind: "separator" });
      menu.push({ label: "Copy Path", icon: "copy", run: () => void copyText(path) });
      if (onOpenInEditorWindow) {
        menu.push({
          label: "Open in Editor Window",
          icon: "external-link",
          run: () => onOpenInEditorWindow(path),
        });
      }
    }
    if (onToggleMultipleRows || onChangeTabWidthMode) {
      menu.push({ kind: "separator" });
      if (onToggleMultipleRows) {
        menu.push({
          label: "Multiple rows",
          icon: "soft-wrap",
          checked: useMultipleRows,
          run: onToggleMultipleRows,
        });
      }
      if (onChangeTabWidthMode) {
        menu.push({
          label: "Tab width",
          icon: "layout",
          submenu: [
            {
              label: "Max width",
              checked: tabWidthMode === "maxWidth",
              run: () => onChangeTabWidthMode("maxWidth"),
            },
            {
              label: "Fixed width",
              checked: tabWidthMode === "fixed",
              run: () => onChangeTabWidthMode("fixed"),
            },
            {
              label: "Full name",
              checked: tabWidthMode === "full",
              run: () => onChangeTabWidthMode("full"),
            },
          ],
        });
      }
    }
    return menu;
  };

  const activeVisibleTab = visibleTabs.find((t) => t.input.key === activeInput.key) ?? null;

  return (
    <Tabs
      className={clsx(
        styles.tabs,
        styles.workbenchTabs,
        tabWidthMode === "maxWidth" && styles.workbenchTabsMaxWidth,
        tabWidthMode === "fixed" && styles.workbenchTabsFixed,
        tabWidthMode === "full" && styles.workbenchTabsFull,
      )}
      variant="editor"
      aria-label="Agent Conversations"
      items={items}
      activeId={activeInput.key}
      dnd={dnd}
      layout={useMultipleRows ? "wrap" : tabPrefs.oneRowOverflow === "squeeze" ? "squeeze" : "scroll"}
      hiddenTabsOnly
      showScrollButtons
      closePosition={tabPrefs.closeButtonPosition === "left" ? "left" : "right"}
      onSelect={(id) => {
        const match = visibleTabs.find((t) => t.input.key === id);
        if (match) onSelectInput(match.input);
      }}
      onClose={(id) => onCloseKey(id)}
      onCloseOthers={(id) => onCloseKeys(visibleTabs.filter((t) => t.input.key !== id).map((t) => t.input.key))}
      onTogglePin={(id) => {
        const match = visibleTabs.find((t) => t.input.key === id);
        if (match) ctrl.togglePin(paneId, match.id);
      }}
      closeOnShiftClick
      onDoubleClick={(id) => {
        const match = visibleTabs.find((t) => t.input.key === id);
        if (match && (match.preview || previewKey === id)) onPromotePreview(id);
      }}
      onContextMenu={(id, e) => {
        const match = visibleTabs.find((t) => t.input.key === id);
        if (!match) return;
        e.preventDefault();
        showContextMenu({ x: e.clientX, y: e.clientY }, buildTabMenu(match));
      }}
      trailing={
        <div className={styles.workbenchTabTrailing}>
          <IconButton
            icon="plus"
            title="New Task"
            size="small"
            iconSize={13}
            className={styles.workbenchTabPlus}
            onClick={onNewTask}
          />
          <div className={styles.workbenchTabRightTools}>
            {onToggleMultipleRows && (
              <IconButton
                icon="soft-wrap"
                title="Multiple rows"
                size="small"
                iconSize={13}
                pressed={useMultipleRows}
                onClick={onToggleMultipleRows}
              />
            )}
            {activeVisibleTab && (
              <>
                <IconButton
                  ref={moreRef}
                  icon="more"
                  title="Tab Actions"
                  size="small"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  onClick={() => setMoreOpen((v) => !v)}
                />
                <Menu
                  open={moreOpen}
                  onClose={() => setMoreOpen(false)}
                  anchor={moreRef}
                  placement="bottom-end"
                  aria-label="Tab actions"
                  items={moreOpen ? buildTabMenu(activeVisibleTab) : []}
                />
              </>
            )}
          </div>
        </div>
      }
    />
  );
}
