/**
 * `⌘K` 全局会话检索弹窗的行为测试：
 *  - 输入防抖后调用 `agent_search_sessions`，回车打开第一条；
 *  - 空查询不请求后端；
 *  - 「包含已删除」开关把参数透传给后端。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSearchHit } from "@/bindings";
import { SessionSearchPalette } from "./SessionSearchPalette";

const mockSearch = vi.fn();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      agentSearchSessions: (query: string, includeDeleted: boolean | null, limit: number | null) =>
        mockSearch(query, includeDeleted, limit),
    },
  };
});

function ok<T>(data: T) {
  return Promise.resolve({ status: "ok" as const, data });
}

const HIT = {
  provider: "claude",
  sessionId: "sess-1",
  title: "Needle session",
  snippet: "a needle in the transcript",
  cwd: "D:/work/proj-a",
  updatedMs: 1_796_000_000_000,
  isLive: true,
  deletedMs: null,
} as SessionSearchHit;

describe("SessionSearchPalette", () => {
  beforeEach(() => {
    mockSearch.mockReset();
    mockSearch.mockReturnValue(ok([HIT]));
  });

  it("searches after typing and opens the selected hit with Enter", async () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    render(<SessionSearchPalette open onClose={onClose} onOpen={onOpen} />);

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
    expect(await screen.findByText("Needle session")).toBeInTheDocument();
    expect(mockSearch).toHaveBeenCalledWith("needle", false, 50);

    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "sess-1" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("does not query the backend for an empty search", async () => {
    render(<SessionSearchPalette open onClose={vi.fn()} onOpen={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("Type to search every session on this machine.")).toBeInTheDocument());
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it("passes the include-deleted switch through and replaces stale hits", async () => {
    render(<SessionSearchPalette open onClose={vi.fn()} onOpen={vi.fn()} />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "needle" } });
    await screen.findByText("Needle session");

    mockSearch.mockReturnValue(ok([]));
    fireEvent.click(screen.getByRole("button", { name: "Deleted" }));
    await waitFor(() => expect(mockSearch).toHaveBeenLastCalledWith("needle", true, 50));
    expect(await screen.findByText("No sessions found")).toBeInTheDocument();
  });
});
