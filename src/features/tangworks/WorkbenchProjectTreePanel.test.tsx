import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry, WorkbenchProject } from "@/bindings";
import { WorkbenchProjectTreePanel } from "./WorkbenchProjectTreePanel";

const fsReadDir = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    onIdeEvent: () => () => {},
    call: <T,>(p: Promise<T>) => p,
    commands: {
      ...actual.commands,
      fsReadDir,
    },
  };
});

const PROJECTS: WorkbenchProject[] = [
  {
    path: "/repo/app",
    name: "app",
    group: "repo",
    isGit: true,
    branch: "main",
    worktrees: [
      {
        path: "/repo/app",
        name: "app",
        branch: "main",
        head: "abc",
        main: true,
        externalSessions: [],
      },
    ],
    isLinkedWorkspace: false,
    linkedWorkspaceId: null,
    linkedMembers: [],
    linkedPrompt: null,
  },
];

const LISTINGS: Record<string, FileEntry[]> = {
  "/repo/app": [
    {
      name: "src",
      path: "/repo/app/src",
      kind: "dir",
      ignored: false,
      hidden: false,
      excluded: false,
      size: 0,
      mtimeMs: 0,
    },
    {
      name: "README.md",
      path: "/repo/app/README.md",
      kind: "file",
      ignored: false,
      hidden: false,
      excluded: false,
      size: 120,
      mtimeMs: 0,
    },
  ],
  "/repo/app/src": [
    {
      name: "main.ts",
      path: "/repo/app/src/main.ts",
      kind: "file",
      ignored: false,
      hidden: false,
      excluded: false,
      size: 80,
      mtimeMs: 0,
    },
  ],
};

describe("WorkbenchProjectTreePanel", () => {
  beforeEach(() => {
    fsReadDir.mockReset();
    fsReadDir.mockImplementation(async (dir: string) => LISTINGS[dir] ?? []);
  });

  it("loads directory tree, previews on single click, and keeps tab on double click", async () => {
    const onPreviewFile = vi.fn();
    const onOpenFile = vi.fn();

    render(
      <WorkbenchProjectTreePanel
        activeWorkspacePath="/repo/app"
        projects={PROJECTS}
        followActive={true}
        manualRoot={null}
        onChangeRootSelection={vi.fn()}
        activeFilePath={null}
        changes={[]}
        onPreviewFile={onPreviewFile}
        onOpenFile={onOpenFile}
        onOpenInEditorWindow={vi.fn()}
        onNewConversation={vi.fn()}
      />,
    );

    const readme = await screen.findByText("README.md");
    fireEvent.mouseDown(readme, { button: 0 });
    fireEvent.click(readme);
    expect(onPreviewFile).toHaveBeenCalledWith("/repo/app/README.md");

    fireEvent.doubleClick(readme);
    expect(onOpenFile).toHaveBeenCalledWith("/repo/app/README.md");
  });

  it("locates and reveals the currently previewed nested file", async () => {
    const onPreviewFile = vi.fn();

    render(
      <WorkbenchProjectTreePanel
        activeWorkspacePath="/repo/app"
        projects={PROJECTS}
        followActive={true}
        manualRoot={null}
        onChangeRootSelection={vi.fn()}
        activeFilePath="/repo/app/src/main.ts"
        changes={[]}
        onPreviewFile={onPreviewFile}
        onOpenFile={vi.fn()}
        onOpenInEditorWindow={vi.fn()}
        onNewConversation={vi.fn()}
      />,
    );

    await screen.findByText("README.md");
    const locateBtn = screen.getByRole("button", { name: "Select Opened File" });
    await act(async () => {
      fireEvent.click(locateBtn);
    });

    await waitFor(() => expect(screen.getByText("main.ts")).toBeInTheDocument());
    // 定位高亮不应重复触发单击预览回调
    expect(onPreviewFile).not.toHaveBeenCalled();
  });
});
