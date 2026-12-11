/**
 * 联合空间（Linked Workspace）成员仓库分支管理浮层：
 * - 展示联合空间内每个成员项目当前的 Git 分支，支持逐项目切换/新建分支（非 Git 成员可一键初始化 Git 仓库）
 * - 支持开启「共同切换 / 创建同名分支」联动模式：
 *   - 切换任一项目分支或使用顶部批量栏时，自动对全部 Git 成员项目同步执行切换或新建同名分支，并清晰反馈各仓库执行结果。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Branch, WorkbenchLinkedMember, WorkbenchSnapshot } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Button, Checkbox, Icon, IconButton, Spinner, T } from "@/ui";
import { WorkbenchNodeIcon } from "./WorkbenchNodeIcon";
import styles from "./LinkedBranchesPopover.module.css";

interface MemberBranchState {
  alias: string;
  sourcePath: string;
  isGit: boolean;
  current: string | null;
  branches: Branch[];
  loading: boolean;
  busy: boolean;
  error: string | null;
  notice: string | null;
}

interface LinkedBranchesPopoverProps {
  workspaceName: string;
  members: readonly WorkbenchLinkedMember[];
  onClose: () => void;
  onSnapshotUpdated: (snap: WorkbenchSnapshot) => void;
}

export function LinkedBranchesPopover({
  workspaceName,
  members,
  onClose,
  onSnapshotUpdated,
}: LinkedBranchesPopoverProps) {
  const tx = useTx();
  const [syncMode, setSyncMode] = useState(false);
  const [batchBranchName, setBatchBranchName] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [states, setStates] = useState<MemberBranchState[]>(() =>
    members.map((m) => ({
      alias: m.alias,
      sourcePath: m.sourcePath,
      isGit: false,
      current: null,
      branches: [],
      loading: true,
      busy: false,
      error: null,
      notice: null,
    })),
  );

  const loadAllBranches = useCallback(async () => {
    const results = await Promise.all(
      members.map(async (m): Promise<MemberBranchState> => {
        try {
          const res = await call(commands.workbenchGitBranches(m.sourcePath));
          return {
            alias: m.alias,
            sourcePath: m.sourcePath,
            isGit: res.isGit,
            current: res.current,
            branches: res.branches,
            loading: false,
            busy: false,
            error: null,
            notice: null,
          };
        } catch (e) {
          return {
            alias: m.alias,
            sourcePath: m.sourcePath,
            isGit: false,
            current: null,
            branches: [],
            loading: false,
            busy: false,
            error: e instanceof Error ? e.message : String(e),
            notice: null,
          };
        }
      }),
    );
    setStates(results);
  }, [members]);

  useEffect(() => {
    let alive = true;
    void Promise.all(
      members.map(async (m): Promise<MemberBranchState> => {
        try {
          const res = await call(commands.workbenchGitBranches(m.sourcePath));
          return {
            alias: m.alias,
            sourcePath: m.sourcePath,
            isGit: res.isGit,
            current: res.current,
            branches: res.branches,
            loading: false,
            busy: false,
            error: null,
            notice: null,
          };
        } catch (e) {
          return {
            alias: m.alias,
            sourcePath: m.sourcePath,
            isGit: false,
            current: null,
            branches: [],
            loading: false,
            busy: false,
            error: e instanceof Error ? e.message : String(e),
            notice: null,
          };
        }
      }),
    ).then((results) => {
      if (alive) setStates(results);
    });
    return () => {
      alive = false;
    };
  }, [members]);

  // 汇总所有 Git 成员的公共/全量分支名，供批量同步切换下拉框选择
  const allBranchNames = useMemo(() => {
    const set = new Set<string>();
    for (const s of states) {
      if (!s.isGit) continue;
      for (const b of s.branches) {
        if (!b.remote) set.add(b.name);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [states]);

  const gitMembers = useMemo(() => states.filter((s) => s.isGit), [states]);

  /** 对单个成员仓库执行切换/新建分支 */
  const checkoutOne = async (
    target: MemberBranchState,
    branchName: string,
    createNew: boolean,
  ): Promise<WorkbenchSnapshot | null> => {
    setStates((prev) =>
      prev.map((s) => (s.sourcePath === target.sourcePath ? { ...s, busy: true, error: null, notice: null } : s)),
    );
    try {
      const snap = await call(
        commands.workbenchGitCheckout(
          target.sourcePath,
          branchName,
          createNew,
          createNew ? target.current || "HEAD" : null,
        ),
      );
      const fresh = await call(commands.workbenchGitBranches(target.sourcePath)).catch(() => null);
      setStates((prev) =>
        prev.map((s) =>
          s.sourcePath === target.sourcePath
            ? {
                ...s,
                busy: false,
                isGit: fresh ? fresh.isGit : true,
                current: fresh ? fresh.current : branchName,
                branches: fresh ? fresh.branches : s.branches,
                error: null,
                notice: createNew ? tx("Created & switched") : tx("Switched"),
              }
            : s,
        ),
      );
      return snap;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setStates((prev) =>
        prev.map((s) => (s.sourcePath === target.sourcePath ? { ...s, busy: false, error: msg, notice: null } : s)),
      );
      return null;
    }
  };

  /** 对全部 Git 成员同步切换或创建同名分支 */
  const runBatchCheckout = async (branchName: string, createNew: boolean) => {
    const trimmed = branchName.trim();
    if (!trimmed || gitMembers.length === 0) return;
    setBatchBusy(true);
    let lastSnap: WorkbenchSnapshot | null = null;
    try {
      const snaps = await Promise.all(gitMembers.map((member) => checkoutOne(member, trimmed, createNew)));
      for (const snap of snaps) {
        if (snap) lastSnap = snap;
      }
      if (lastSnap) onSnapshotUpdated(lastSnap);
      if (createNew) setBatchBranchName("");
    } finally {
      setBatchBusy(false);
    }
  };

  /** 单个成员下拉切换：若开启联动模式，则同步切换全部 Git 成员到同名分支 */
  const handleMemberSelectChange = async (member: MemberBranchState, nextBranch: string) => {
    if (!nextBranch || nextBranch === member.current) return;
    if (syncMode) {
      await runBatchCheckout(nextBranch, false);
      return;
    }
    const snap = await checkoutOne(member, nextBranch, false);
    if (snap) onSnapshotUpdated(snap);
  };

  /** 为尚未初始化 Git 的成员目录一键执行 `git init` */
  const handleInitMemberGit = async (member: MemberBranchState) => {
    setStates((prev) => prev.map((s) => (s.sourcePath === member.sourcePath ? { ...s, busy: true, error: null } : s)));
    try {
      const snap = await call(commands.workbenchGitInit(member.sourcePath));
      onSnapshotUpdated(snap);
      await loadAllBranches();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setStates((prev) =>
        prev.map((s) => (s.sourcePath === member.sourcePath ? { ...s, busy: false, error: msg } : s)),
      );
    }
  };

  return (
    <div className={styles.popover}>
      <div className={styles.header}>
        <div className={styles.titleWrap}>
          <WorkbenchNodeIcon kind="linked" open={true} size={14} />
          <span className={styles.title}>
            {workspaceName} · <T>Member Branches</T>
          </span>
        </div>
        <div className={styles.headerActions}>
          <IconButton icon="refresh" title={tx("Refresh")} onClick={() => void loadAllBranches()} />
          <IconButton icon="close" title={tx("Close")} onClick={onClose} />
        </div>
      </div>

      {/* 联动模式开关：共同切换 / 创建同名分支 */}
      <div className={styles.syncBar}>
        <label className={styles.syncToggle}>
          <Checkbox checked={syncMode} onChange={setSyncMode} />
          <span>
            <T>Sync switch / create same-name branch across all repos</T>
          </span>
        </label>
      </div>

      {syncMode && gitMembers.length > 0 && (
        <div className={styles.batchBox}>
          <div className={styles.batchRow}>
            <select
              className={styles.select}
              value=""
              disabled={batchBusy}
              aria-label={tx("Switch all repos to branch")}
              onChange={(e) => {
                if (e.target.value) void runBatchCheckout(e.target.value, false);
              }}
            >
              <option value="">{tx("Switch all Git repos to branch…")}</option>
              {allBranchNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.batchRow}>
            <input
              type="text"
              className={styles.input}
              value={batchBranchName}
              disabled={batchBusy}
              placeholder={tx("New same-name branch for all repos…")}
              onChange={(e) => setBatchBranchName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && batchBranchName.trim() && !batchBusy) {
                  e.preventDefault();
                  void runBatchCheckout(batchBranchName, true);
                }
              }}
            />
            <Button
              size="small"
              variant="primary"
              disabled={batchBusy || !batchBranchName.trim()}
              onClick={() => void runBatchCheckout(batchBranchName, true)}
            >
              {batchBusy && <Spinner size={11} />}
              <T>Create in All</T>
            </Button>
          </div>
        </div>
      )}

      {/* 各成员项目分支列表 */}
      <div className={styles.memberList}>
        {states.length === 0 ? (
          <div className={styles.empty}>
            <T>No linked projects in this workspace yet.</T>
          </div>
        ) : (
          states.map((m) => (
            <div key={m.sourcePath} className={styles.memberCard}>
              <div className={styles.memberTop}>
                <div className={styles.memberIdentity}>
                  <WorkbenchNodeIcon kind="folder" open={m.isGit} size={13} />
                  <span className={styles.memberAlias} title={m.sourcePath}>
                    {m.alias}
                  </span>
                </div>
                {m.loading ? (
                  <Spinner size={12} />
                ) : m.isGit ? (
                  <div className={styles.memberControls}>
                    {m.busy && <Spinner size={11} />}
                    <select
                      className={styles.select}
                      value={m.current ?? ""}
                      disabled={m.busy || batchBusy}
                      aria-label={m.alias}
                      onChange={(e) => void handleMemberSelectChange(m, e.target.value)}
                    >
                      {!m.current && <option value="">{tx("Select branch…")}</option>}
                      {m.branches.map((b) => (
                        <option key={`${b.remote ? "r" : "l"}:${b.name}`} value={b.name}>
                          {b.remote ? `${b.name} (${tx("Remote")})` : b.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <Button
                    size="small"
                    variant="secondary"
                    disabled={m.busy}
                    onClick={() => void handleInitMemberGit(m)}
                  >
                    {m.busy ? <Spinner size={11} /> : <Icon name="branch" size={11} />}
                    <T>Init Git Repository</T>
                  </Button>
                )}
              </div>
              {m.notice && <div className={styles.notice}>{m.notice}</div>}
              {m.error && <div className={styles.error}>{m.error}</div>}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
