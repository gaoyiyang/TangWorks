import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockCall, mockWindowOpenTangworksEditor, mockWindowOpenProject, mockIsTauri, mockGetAllWindows } = vi.hoisted(
  () => ({
    mockCall: vi.fn(async () => ({ kind: "opened", label: "project-1" })),
    mockWindowOpenTangworksEditor: vi.fn((path: string | null, files: string[]) => ({ path, files })),
    mockWindowOpenProject: vi.fn((path: string, newWindow: boolean, files: string[]) => ({
      path,
      newWindow,
      files,
    })),
    mockIsTauri: vi.fn(() => false),
    mockGetAllWindows: vi.fn(async () => [{ label: "main" }]),
  }),
);

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: mockIsTauri,
    call: mockCall,
    commands: {
      ...actual.commands,
      windowOpenTangworksEditor: mockWindowOpenTangworksEditor,
      windowOpenProject: mockWindowOpenProject,
    },
  };
});

vi.mock("@tauri-apps/api/window", () => ({
  getAllWindows: mockGetAllWindows,
  getCurrentWindow: () => ({ label: "main" }),
}));

import { useProject } from "@/platform/project";
import { ModeSwitcherTitleItem } from "@/features/tangworks/ModeSwitcher";
import {
  openEditorWindow,
  resolveEditorTargetProject,
  useTangWorksMode,
  type WorkbenchProjectOption,
} from "./tangworksMode";

const CHAT_ROOT = "D:/TangWorks/data/config/com.ruitangtong.tangworks/tangworks-chats";

function makeProjectOption(path: string, name: string): WorkbenchProjectOption {
  return { path, name, branch: "main", worktrees: [] };
}

describe("tangworksMode target project resolution and Editor switching", () => {
  const originalProject = useProject.getState().project;

  beforeEach(() => {
    mockCall.mockClear();
    mockWindowOpenTangworksEditor.mockClear();
    mockWindowOpenProject.mockClear();
    mockIsTauri.mockReturnValue(false);
    window.localStorage.clear();
    useTangWorksMode.setState({
      mode: "workbench",
      targetProjectRoot: null,
      lastRealProjectRoot: null,
      targetBranch: null,
      standaloneChatRoot: CHAT_ROOT,
      workbenchProjects: [],
    });
    useProject.setState({ project: null });
  });

  afterEach(() => {
    useProject.setState({ project: originalProject });
    window.localStorage.clear();
  });

  it("prioritizes active real targetProjectRoot -> lastRealProjectRoot -> fallback -> managed project and ignores standaloneChatRoot", () => {
    useTangWorksMode.setState({
      workbenchProjects: [makeProjectOption("D:/work/project/ManagedOne", "ManagedOne")],
    });

    // 1. 无 target 时使用非自由聊天 fallback；若 fallback 为自由聊天则回落到工作台首个真实项目
    expect(resolveEditorTargetProject("D:/work/project/Startup")).toBe("D:/work/project/Startup");
    expect(resolveEditorTargetProject(CHAT_ROOT)).toBe("D:/work/project/ManagedOne");

    // 2. 激活真实项目后记录 lastRealProjectRoot；随后切到自由聊天时优先回落到 lastRealProjectRoot
    useTangWorksMode.getState().setTargetWorkspace("D:/work/project/TangWorks", "v0.0.3");
    expect(resolveEditorTargetProject("D:/work/project/gongzheng")).toBe("D:/work/project/TangWorks");

    useTangWorksMode.getState().setTargetWorkspace(CHAT_ROOT, null);
    expect(resolveEditorTargetProject("D:/work/project/gongzheng")).toBe("D:/work/project/TangWorks");

    // 3. 若先设置成 chatRoot，后收到 standaloneChatRoot，能自动清理脏的 lastRealProjectRoot
    useTangWorksMode.setState({
      standaloneChatRoot: null,
      targetProjectRoot: null,
      lastRealProjectRoot: null,
      workbenchProjects: [],
    });
    useTangWorksMode.getState().setTargetWorkspace(CHAT_ROOT, null);
    useTangWorksMode.getState().setStandaloneChatRoot(CHAT_ROOT);
    expect(useTangWorksMode.getState().lastRealProjectRoot).toBeNull();
    expect(resolveEditorTargetProject(CHAT_ROOT)).toBeNull();
  });

  it("clicks ModeSwitcher Editor button to open the resolved session project instead of startup fallback", async () => {
    mockIsTauri.mockReturnValue(true);
    useProject.setState({
      project: { root: "D:/work/project/gongzheng", name: "gongzheng" } as ReturnType<
        typeof useProject.getState
      >["project"],
    });
    useTangWorksMode.getState().setTargetWorkspace("D:/work/project/TangWorks", "v0.0.3");

    render(<ModeSwitcherTitleItem />);
    fireEvent.click(screen.getByRole("tab", { name: "Editor" }));

    // 确认走原生后端精准开窗且不残留 pendingWindowMode 污染后续窗口
    await vi.waitFor(() => {
      expect(mockWindowOpenTangworksEditor).toHaveBeenCalledWith("D:/work/project/TangWorks", []);
      expect(mockCall).toHaveBeenCalledTimes(1);
    });
    expect(window.localStorage.getItem("tangworks.pendingWindowMode")).toBeNull();
  });

  it("writes fallback pendingWindowMode only when windowOpenTangworksEditor command fails", async () => {
    mockIsTauri.mockReturnValue(true);
    mockCall.mockRejectedValueOnce(new Error("legacy binary")).mockResolvedValueOnce({
      kind: "opened",
      label: "project-2",
    });

    await openEditorWindow("D:/work/project/TangWorks");

    expect(window.localStorage.getItem("tangworks.pendingWindowMode")).not.toBeNull();
    expect(mockWindowOpenProject).toHaveBeenCalledWith("D:/work/project/TangWorks", true, []);
    expect(mockCall).toHaveBeenCalledTimes(2);
  });
});
