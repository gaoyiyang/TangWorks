import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GlobalScanResult, ImportSelectedResult, ImportSessionSelection } from "@/bindings";
import { CodegImportSessionsPanel } from "./CodegImportSessionsPanel";

const mockScanAll = vi.fn();
const mockImportSelected = vi.fn();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      workbenchScanAllSessions: () => mockScanAll(),
      workbenchImportSelectedSessions: (selections: ImportSessionSelection[]) => mockImportSelected(selections),
    },
  };
});

function ok<T>(data: T) {
  return Promise.resolve({ status: "ok" as const, data });
}

const SAMPLE_SCAN: GlobalScanResult = {
  folders: [
    {
      path: "D:/work/proj-a",
      name: "proj-a",
      alreadyInWorkbench: false,
      sessions: [
        {
          provider: "claude",
          sessionId: "sess-1",
          title: "First Checked Session",
          cwd: "D:/work/proj-a",
          updatedMs: 3000,
          imported: false,
        },
        {
          provider: "codex",
          sessionId: "sess-2",
          title: "Second Unchecked Session",
          cwd: "D:/work/proj-a",
          updatedMs: 2000,
          imported: false,
        },
        {
          provider: "claude",
          sessionId: "sess-already",
          title: "Already Imported Session",
          cwd: "D:/work/proj-a",
          updatedMs: 1000,
          imported: true,
        },
      ],
    },
    {
      path: "D:/work/proj-b",
      name: "proj-b",
      alreadyInWorkbench: true,
      sessions: [
        {
          provider: "gemini",
          sessionId: "sess-3",
          title: "Third Unchecked Session",
          cwd: "D:/work/proj-b",
          updatedMs: 1500,
          imported: false,
        },
      ],
    },
  ],
  totalSessions: 4,
  importableCount: 3,
  noFolderCount: 0,
  agentCounts: { claude: 2, codex: 1, gemini: 1 },
};

describe("CodegImportSessionsPanel selective import", () => {
  beforeEach(() => {
    mockScanAll.mockReset();
    mockImportSelected.mockReset();
    mockScanAll.mockImplementation(() => ok(SAMPLE_SCAN));
    mockImportSelected.mockImplementation((selections: ImportSessionSelection[]) =>
      ok<ImportSelectedResult>({
        imported: selections.length,
        skipped: 0,
        createdFolders: 1,
        failed: 0,
        errors: [],
      }),
    );
  });

  it("submits strictly the single checked session instead of importing all scanned sessions", async () => {
    const onImported = vi.fn(async () => {});
    render(<CodegImportSessionsPanel onImported={onImported} onClose={vi.fn()} />);

    const firstCheckbox = await screen.findByRole("checkbox", { name: "First Checked Session" });
    const secondCheckbox = screen.getByRole("checkbox", { name: "Second Unchecked Session" });
    const thirdCheckbox = screen.getByRole("checkbox", { name: "Third Unchecked Session" });
    const alreadyCheckbox = screen.getByRole("checkbox", { name: "Already Imported Session" });

    expect((alreadyCheckbox as HTMLInputElement).disabled).toBe(true);
    expect((firstCheckbox as HTMLInputElement).checked).toBe(false);
    expect((secondCheckbox as HTMLInputElement).checked).toBe(false);
    expect((thirdCheckbox as HTMLInputElement).checked).toBe(false);

    // 仅勾选 1 条会话
    fireEvent.click(firstCheckbox);

    const importBtn = screen.getByRole("button", { name: /Import Selected \(1\)/i });
    fireEvent.click(importBtn);

    await waitFor(() => {
      expect(mockImportSelected).toHaveBeenCalledTimes(1);
    });
    expect(mockImportSelected).toHaveBeenCalledWith([
      {
        provider: "claude",
        sessionId: "sess-1",
        folderPath: "D:/work/proj-a",
      },
    ]);
    await waitFor(() => {
      expect(onImported).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText("Import Complete")).toBeTruthy();
  });

  it("folder checkbox selects only non-imported sessions within that specific folder", async () => {
    render(<CodegImportSessionsPanel onImported={vi.fn()} onClose={vi.fn()} />);

    const folderCheckbox = await screen.findByRole("checkbox", { name: "proj-a" });
    fireEvent.click(folderCheckbox);

    // proj-a 中只有 2 条可导入会话（已导入条目应被跳过），另一目录 proj-b 的 sess-3 也不应被选中
    fireEvent.click(screen.getByRole("button", { name: /Import Selected \(2\)/i }));

    await waitFor(() => {
      expect(mockImportSelected).toHaveBeenCalledTimes(1);
    });
    expect(mockImportSelected).toHaveBeenCalledWith([
      { provider: "claude", sessionId: "sess-1", folderPath: "D:/work/proj-a" },
      { provider: "codex", sessionId: "sess-2", folderPath: "D:/work/proj-a" },
    ]);
  });
});
