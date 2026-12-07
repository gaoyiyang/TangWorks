import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ErrorBoundary } from "@/workbench/ErrorBoundary";
import { useTabs } from "../controller";
import type { Tab } from "../model/tabs";
import { WorkbenchEditorTabView, WorkbenchTabStrip } from "./EditorArea";

const { detachTabMock } = vi.hoisted(() => ({
  detachTabMock: vi.fn(async () => true),
}));

vi.mock("../controller", async (original) => ({
  ...(await original<object>()),
  editorController: () => ({
    focusPane: vi.fn(),
    publishContext: vi.fn(),
    tabMenu: () => [],
    detachTab: detachTabMock,
    moveTab: vi.fn(),
    togglePin: vi.fn(),
  }),
}));
vi.mock("./TextEditorHost", () => ({
  TextEditorHost: ({ tabId }: { tabId: string }) => <div data-testid="text-editor-host">{tabId}</div>,
}));
vi.mock("./FindBar", () => ({ FindBar: () => null }));
vi.mock("./Banner", () => ({ EditorBanners: () => null, VirtualBanner: () => null }));
vi.mock("./StatusItems", () => ({ CodeBreadcrumbs: () => null }));

const file = (name: string): Tab => ({
  id: `tab:${name}`,
  input: { kind: "file", key: `file:/p/${name}`, path: `/p/${name}` },
  preview: false,
  pinned: false,
});

const original = useTabs.getState();

afterEach(() => {
  cleanup();
  detachTabMock.mockClear();
  useTabs.setState(original, true);
});

describe("WorkbenchEditorTabView", () => {
  it("renders a matched file tab without tripping an infinite snapshot loop", () => {
    const tab = file("CLAUDE.md");
    act(() =>
      useTabs.setState({
        layout: { kind: "pane", paneId: "p1" },
        panes: { p1: { id: "p1", tabs: [tab], active: tab.id, mru: [tab.id] } },
        activePane: "p1",
        closed: [],
      }),
    );

    render(
      <ErrorBoundary name="tangworks file preview" fallback={<div data-testid="crashed">crashed</div>}>
        <WorkbenchEditorTabView inputKey={tab.input.key} />
      </ErrorBoundary>,
    );

    expect(screen.queryByTestId("crashed")).toBeNull();
    expect(screen.getByTestId("text-editor-host").textContent).toBe("tab:CLAUDE.md");
  });

  it("detaches a tab into a new window when dragged outside the viewport in WorkbenchTabStrip", async () => {
    const tab = file("CLAUDE.md");
    const onDetachedKey = vi.fn();
    const prevElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => null;
    try {
      act(() =>
        useTabs.setState({
          layout: { kind: "pane", paneId: "p1" },
          panes: { p1: { id: "p1", tabs: [tab], active: tab.id, mru: [tab.id] } },
          activePane: "p1",
          closed: [],
        }),
      );

      render(
        <WorkbenchTabStrip
          workbenchKinds={new Set(["agent-session"])}
          workbenchFileKeys={new Set([tab.input.key])}
          activeInput={tab.input}
          previewKey={null}
          onSelectInput={vi.fn()}
          onPromotePreview={vi.fn()}
          onCloseKey={vi.fn()}
          onCloseKeys={vi.fn()}
          onDetachedKey={onDetachedKey}
          onNewTask={vi.fn()}
        />,
      );

      const tabEl = screen.getByRole("tab");
      fireEvent.pointerDown(tabEl, { button: 0, buttons: 1, pointerId: 1, clientX: 50, clientY: 20 });
      fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: -120, clientY: -80 });
      fireEvent.pointerUp(window, { button: 0, buttons: 0, pointerId: 1, clientX: -120, clientY: -80 });

      await vi.waitFor(() => expect(detachTabMock).toHaveBeenCalledWith("p1", tab.id));
      await vi.waitFor(() => expect(onDetachedKey).toHaveBeenCalledWith(tab.input.key));
    } finally {
      document.elementFromPoint = prevElementFromPoint;
    }
  });
});
