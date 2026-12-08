import { describe, expect, it } from "vitest";
import { localBranchName, normWorkspacePath, worktreeHoldingBranch } from "./worktreeTargets";

const worktree = (path: string, branch: string | null, main = false) => ({ path, branch, main });

const projects = [
  {
    path: "D:/work/repo",
    worktrees: [worktree("D:/work/repo", "main", true), worktree("D:/work/repo-feature", "siyuan_test")],
  },
  {
    path: "D:/work/other",
    worktrees: [worktree("D:/work/other", "siyuan_test", true)],
  },
];

describe("worktree branch targets", () => {
  it("names the local branch behind a remote branch", () => {
    expect(localBranchName("origin/siyuan_test", true)).toBe("siyuan_test");
    expect(localBranchName("feature/with/slashes", false)).toBe("feature/with/slashes");
    expect(localBranchName("main", true)).toBe("main");
  });

  it("finds the linked worktree holding a branch from the main checkout", () => {
    expect(worktreeHoldingBranch(projects, "D:/work/repo", "siyuan_test")?.path).toBe("D:/work/repo-feature");
  });

  it("finds the main checkout holding a branch from a linked worktree", () => {
    expect(worktreeHoldingBranch(projects, "D:/work/repo-feature", "main")?.path).toBe("D:/work/repo");
  });

  it("does not borrow a same-named branch from another project", () => {
    const withoutFeature = [{ path: "D:/work/repo", worktrees: [worktree("D:/work/repo", "main", true)] }];
    expect(worktreeHoldingBranch(withoutFeature, "D:/work/repo", "siyuan_test")).toBeNull();
    expect(worktreeHoldingBranch([projects[0]!], "D:/work/repo", "siyuan_test")?.path).toBe("D:/work/repo-feature");
  });

  it("returns null when no worktree holds the branch", () => {
    expect(worktreeHoldingBranch(projects, "D:/work/repo", "not-checked-out")).toBeNull();
    expect(worktreeHoldingBranch([], "D:/work/repo", "main")).toBeNull();
  });

  it("compares Windows paths case-insensitively and ignores trailing separators", () => {
    expect(normWorkspacePath("D:\\Work\\Repo\\")).toBe("d:/work/repo");
    expect(worktreeHoldingBranch(projects, "d:\\work\\REPO\\", "main")?.path).toBe("D:/work/repo");
  });
});
