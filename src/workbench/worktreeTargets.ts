/**
 * Branch switching meets Git worktrees.
 *
 * Git refuses to check out one branch in two worktrees at once (`fatal: '<branch>' is already
 * checked out at '<path>'`). Both branch pickers therefore have to treat a branch that an
 * existing worktree already holds as "switch to that worktree", not as `git switch` in the
 * current one.
 */

/** The bits of a workbench project / worktree the branch pickers need. */
export interface WorktreeBranchTarget {
  path: string;
  branch: string | null;
}

export interface WorktreeBranchOwner<T extends WorktreeBranchTarget = WorktreeBranchTarget> {
  path: string;
  worktrees?: readonly T[];
}

/** Windows-safe comparison key for a workspace path. */
export function normWorkspacePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** `origin/feature` names the local branch `feature`; a local name is kept as written. */
export function localBranchName(name: string, remote: boolean): string {
  return remote && name.includes("/") ? name.slice(name.indexOf("/") + 1) : name;
}

/**
 * The worktree of the project containing `root` that already has `branch` checked out, or
 * `null`. A project's `worktrees` includes its main worktree, so a branch held by the main
 * checkout is found from a linked worktree and the other way round.
 */
export function worktreeHoldingBranch<T extends WorktreeBranchTarget>(
  projects: readonly WorktreeBranchOwner<T>[],
  root: string,
  branch: string,
): T | null {
  const key = normWorkspacePath(root);
  const owner = projects.find(
    (p) => normWorkspacePath(p.path) === key || p.worktrees?.some((w) => normWorkspacePath(w.path) === key),
  );
  return owner?.worktrees?.find((w) => w.branch === branch) ?? null;
}
