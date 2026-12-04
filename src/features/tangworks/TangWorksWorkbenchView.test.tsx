import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerEditorKind, type EditorInput } from "@/workbench/contributions";
import { useTabs } from "@/editor/core/controller";
import type { Tab } from "@/editor/core/model/tabs";
import { WorkbenchTabStrip } from "@/editor/core/view/EditorArea";
import { DEFAULT_LEFT_SIDEBAR_WIDTH, DEFAULT_RIGHT_INSPECTOR_WIDTH, useWorkbenchGroups } from "./workbenchGroups";
import { TangWorksWorkbenchView } from "./TangWorksWorkbenchView";

const mockMoveTab = vi.fn();
const mockTogglePin = vi.fn();
const mockOpenInput = vi.fn(async () => {});
const mockCloseInput = vi.fn(async () => true);

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => false,
    onIdeEvent: () => () => {},
  };
});

vi.mock("@/editor/core/controller", async (original) => {
  const actual = await original<typeof import("@/editor/core/controller")>();
  return {
    ...actual,
    editorController: () => ({
      moveTab: mockMoveTab,
      togglePin: mockTogglePin,
      publishContext: vi.fn(),
      tabMenu: () => [],
      openInput: mockOpenInput,
      closeInput: mockCloseInput,
      openTabs: () => [],
      activeInput: () => null,
    }),
  };
});

vi.mock("@/workbench/contributions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/workbench/contributions")>();
  return {
    ...actual,
    maybeEditorService: () => ({
      openFile: vi.fn(async () => {}),
      openInput: mockOpenInput,
      closeInput: mockCloseInput,
      activePath: () => null,
      activeCursor: () => null,
      saveAll: async () => {},
      openTabs: () => {
        const s = useTabs.getState();
        const pane = s.panes[s.activePane];
        return (pane?.tabs ?? []).map((t) => ({
          input: t.input,
          title: (t.input.data as { title?: string } | undefined)?.title ?? t.input.key,
          icon: "toolwindow-agents",
          lastActive: 1,
        }));
      },
      activeInput: () => {
        const s = useTabs.getState();
        const pane = s.panes[s.activePane];
        return pane?.tabs.find((t) => t.id === pane.active)?.input ?? null;
      },
      onOpenTabsChange: (fn: () => void) => useTabs.subscribe(fn),
      onActiveInputChange: () => () => {},
      onInputAdmitted: () => () => {},
      promoteInput: vi.fn(),
      isInputDirty: () => false,
    }),
  };
});

function makeTab(id: string, input: EditorInput, preview = false): Tab {
  return { id, input, preview, pinned: false };
}

const originalTabs = useTabs.getState();

describe("TangWorksWorkbenchView layout, Editor-style tabs, and CLI removal", () => {
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    mockMoveTab.mockClear();
    mockTogglePin.mockClear();
    mockOpenInput.mockClear();
    mockCloseInput.mockClear();
    useWorkbenchGroups.setState({
      leftSidebarOpen: true,
      leftSidebarWidth: DEFAULT_LEFT_SIDEBAR_WIDTH,
      rightInspectorOpen: true,
      rightInspectorWidth: DEFAULT_RIGHT_INSPECTOR_WIDTH,
    });
    disposers.push(
      registerEditorKind({
        kind: "agent-home",
        component: () => <div>Home Canvas</div>,
        title: () => "New Agent Task",
      }),
      registerEditorKind({
        kind: "agent-session",
        component: ({ input }) => <div>Session {input.key}</div>,
        title: (input) => (input.data as { title?: string } | undefined)?.title ?? "Agent Task",
      }),
      registerEditorKind({
        kind: "agent-changes",
        component: () => <div>Changes Canvas</div>,
        title: () => "Task Diff",
      }),
    );
    act(() => {
      useTabs.setState({
        layout: { kind: "pane", paneId: "p1" },
        panes: {
          p1: {
            id: "p1",
            tabs: [
              makeTab("t1", {
                kind: "agent-session",
                key: "agent:task-1",
                data: { task: "task-1", title: "Task One" },
              }),
              makeTab("t2", {
                kind: "agent-session",
                key: "agent:task-2",
                data: { task: "task-2", title: "Task Two" },
              }),
            ],
            active: "t1",
            mru: ["t1", "t2"],
          },
        },
        activePane: "p1",
        closed: [],
      });
    });
  });

  afterEach(() => {
    while (disposers.length) disposers.pop()?.();
    act(() => {
      useTabs.setState(originalTabs, true);
    });
  });

  it("removes CLI toggle, renders Editor-style tab bar separately from right actions, and supports collapse/resize", () => {
    render(<TangWorksWorkbenchView />);

    // 1. CLI 切换胶囊已移除，不再出现 Chat / CLI 切换控件
    expect(screen.queryByRole("tablist", { name: "Conversation Mode" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "CLI" })).toBeNull();

    // 2. 标签栏使用 Editor 风格 Tabs，右侧任务操作区在独立 toolbar 中与标签条分离
    const tablist = screen.getByRole("tablist", { name: "Agent Conversations" });
    expect(within(tablist).getByRole("tab", { name: "Task One" })).toBeTruthy();
    expect(within(tablist).getByRole("tab", { name: "Task Two" })).toBeTruthy();

    const actionZone = screen.getByRole("toolbar", { name: "Workspace actions" });
    const diffBtn = within(actionZone).getByRole("button", { name: "Task Diff" });
    expect(tablist.contains(diffBtn)).toBe(false);

    // 3. 左侧工作区边栏可从面板头收起，并通过左侧导轨一键重新展开
    const leftAside = screen.getByLabelText("Multi-Project Workspace Tree");
    expect(leftAside.hasAttribute("hidden")).toBe(false);

    const hideButtons = screen.getAllByRole("button", { name: "Hide" });
    fireEvent.click(hideButtons[0]!);
    expect(useWorkbenchGroups.getState().leftSidebarOpen).toBe(false);
    expect(leftAside.hasAttribute("hidden")).toBe(true);

    const workspaceRailBtn = screen.getByRole("button", { name: "Workspace" });
    fireEvent.click(workspaceRailBtn);
    expect(useWorkbenchGroups.getState().leftSidebarOpen).toBe(true);
    expect(leftAside.hasAttribute("hidden")).toBe(false);

    // 4. 左右两侧拖拽分割条均支持调整宽度与双击重置
    const leftResizer = screen.getByRole("separator", { name: "Resize left sidebar" });
    fireEvent.keyDown(leftResizer, { key: "ArrowRight" });
    expect(useWorkbenchGroups.getState().leftSidebarWidth).toBe(DEFAULT_LEFT_SIDEBAR_WIDTH + 12);
    fireEvent.doubleClick(leftResizer);
    expect(useWorkbenchGroups.getState().leftSidebarWidth).toBe(DEFAULT_LEFT_SIDEBAR_WIDTH);

    const rightResizer = screen.getByRole("separator", { name: "Resize right inspector" });
    fireEvent.keyDown(rightResizer, { key: "ArrowLeft" });
    expect(useWorkbenchGroups.getState().rightInspectorWidth).toBe(DEFAULT_RIGHT_INSPECTOR_WIDTH + 12);
    fireEvent.doubleClick(rightResizer);
    expect(useWorkbenchGroups.getState().rightInspectorWidth).toBe(DEFAULT_RIGHT_INSPECTOR_WIDTH);

    // 5. 指针拖拽调宽（右扩至 350px，再拖至最小宽度一半以下自动收起）
    leftResizer.setPointerCapture = vi.fn();
    fireEvent.pointerDown(leftResizer, { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(leftResizer, { buttons: 1, clientX: 330 });
    fireEvent.pointerUp(leftResizer, { clientX: 330 });
    expect(useWorkbenchGroups.getState().leftSidebarWidth).toBe(DEFAULT_LEFT_SIDEBAR_WIDTH + 30);

    fireEvent.pointerDown(leftResizer, { button: 0, clientX: 330, pointerId: 1 });
    fireEvent.pointerMove(leftResizer, { buttons: 1, clientX: 100 });
    fireEvent.pointerUp(leftResizer, { clientX: 100 });
    expect(useWorkbenchGroups.getState().leftSidebarOpen).toBe(false);
  });

  it("keeps Editor tab order stable, ignores CLI tabs, and promotes preview tabs on double-click", () => {
    act(() => {
      useTabs.setState({
        layout: { kind: "pane", paneId: "p1" },
        panes: {
          p1: {
            id: "p1",
            tabs: [
              makeTab("t1", { kind: "agent-session", key: "agent:first", data: { task: "first", title: "First" } }),
              makeTab("tcli", { kind: "cli", key: "cli:legacy" }),
              makeTab("tfile-old", { kind: "file", key: "file:/old-editor.ts", path: "/old-editor.ts" }),
              makeTab("tfile-wb", { kind: "file", key: "file:/wb.ts", path: "/wb.ts" }, true),
            ],
            active: "tfile-wb",
            mru: ["tfile-wb", "t1"],
          },
        },
        activePane: "p1",
        closed: [],
      });
    });

    const onPromotePreview = vi.fn();
    const onSelectInput = vi.fn();
    const onNewTask = vi.fn();

    render(
      <WorkbenchTabStrip
        workbenchKinds={new Set(["agent-home", "agent-session", "agent-changes", "agent-automations"])}
        workbenchFileKeys={new Set(["file:/wb.ts"])}
        activeInput={{ kind: "file", key: "file:/wb.ts", path: "/wb.ts" }}
        previewKey="file:/wb.ts"
        onSelectInput={onSelectInput}
        onPromotePreview={onPromotePreview}
        onCloseKey={vi.fn()}
        onCloseKeys={vi.fn()}
        onNewTask={onNewTask}
      />,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((el) => el.textContent)).toEqual(["First", "wb.ts"]);
    expect(screen.queryByRole("tab", { name: /old-editor/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /legacy/ })).toBeNull();

    fireEvent.doubleClick(screen.getByRole("tab", { name: "wb.ts" }));
    expect(onPromotePreview).toHaveBeenCalledWith("file:/wb.ts");

    fireEvent.click(screen.getByRole("button", { name: "New Task" }));
    expect(onNewTask).toHaveBeenCalledTimes(1);
  });
});
