/**
 * 联合空间（Linked Workspace）创建与编辑弹窗：
 * - 树形展示已有项目及其下属 Git Worktrees（可折叠展开 + 实时搜索过滤）
 * - 支持自定义名称、可选上级目录、以及通过系统选择器额外挂接任意目录
 * - 移除成员或删除联合空间仅解除软链/联接，绝不触碰源项目文件
 */
import { useMemo, useState } from "react";
import type { WorkbenchProject } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { isTauri } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { Button, Checkbox, Dialog, Icon, IconButton, T } from "@/ui";
import { normWorkbenchPath, type WorkbenchCustomGroup } from "./workbenchGroups";
import { WorkbenchNodeIcon } from "./WorkbenchNodeIcon";
import styles from "./LinkedWorkspaceModal.module.css";

export interface LinkedWorkspaceEditTarget {
  id: string;
  name: string;
  path: string;
  memberPaths: string[];
  customPrompt: string;
}

interface LinkedWorkspaceModalProps {
  open: boolean;
  target: LinkedWorkspaceEditTarget | null;
  /** 新建时预选的成员目录/工作树路径（例如从目录或工作树右键新建联合空间） */
  initialMemberPaths?: readonly string[];
  /** 预选或当前所属分组 ID（例如从分组右键新建，或编辑已有联合空间） */
  initialGroupId?: string | null;
  /** 可选自定义分组列表 */
  groups?: readonly WorkbenchCustomGroup[];
  availableProjects: readonly WorkbenchProject[];
  onClose: () => void;
  onSubmit: (payload: {
    id?: string;
    name: string;
    baseDir: string | null;
    memberPaths: string[];
    customPrompt: string | null;
    groupId: string | null;
  }) => Promise<void>;
  onReinject?: (id: string) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
}

interface TreeWorktreeNode {
  path: string;
  display: string;
  branch: string | null;
  main: boolean;
}

interface TreeProjectGroup {
  key: string;
  name: string;
  rootPath: string;
  isGit: boolean;
  worktrees: TreeWorktreeNode[];
}

export function LinkedWorkspaceModal(props: LinkedWorkspaceModalProps) {
  if (!props.open) return null;
  const formKey = props.target
    ? `edit:${props.target.id}:${props.target.memberPaths.join("|")}:${props.target.customPrompt}:${props.initialGroupId ?? ""}`
    : `create:${(props.initialMemberPaths ?? []).join("|")}:${props.initialGroupId ?? ""}`;
  return <LinkedWorkspaceModalInner key={formKey} {...props} />;
}

function LinkedWorkspaceModalInner({
  open,
  target,
  initialMemberPaths,
  initialGroupId,
  groups,
  availableProjects,
  onClose,
  onSubmit,
  onReinject,
  onDelete,
}: LinkedWorkspaceModalProps) {
  const tx = useTx();
  const isEdit = target !== null;
  const [name, setName] = useState(() => target?.name ?? "");
  const [baseDir, setBaseDir] = useState<string | null>(null);
  const [groupId, setGroupId] = useState<string>(() => initialGroupId ?? "");
  const [selectedPaths, setSelectedPaths] = useState<string[]>(() =>
    target ? target.memberPaths : [...(initialMemberPaths ?? [])],
  );
  const [customPrompt, setCustomPrompt] = useState(() => target?.customPrompt ?? "");
  const [extraDirs, setExtraDirs] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedKeySet = useMemo(() => new Set(selectedPaths.map(normWorkbenchPath)), [selectedPaths]);

  // 构建「项目 → 工作树」树形结构（过滤掉联合空间自身避免循环软链），并把外部手动添加的目录归入独立列表
  const { projectGroups, standaloneExtras } = useMemo(() => {
    const groups: TreeProjectGroup[] = [];
    const knownPaths = new Set<string>();

    for (const proj of availableProjects) {
      if (proj.isLinkedWorkspace) continue;
      const wts: TreeWorktreeNode[] = [];
      const seenWt = new Set<string>();
      const sourceWts =
        proj.worktrees.length > 0
          ? proj.worktrees
          : [{ path: proj.path, name: proj.name, branch: proj.branch, head: null, main: true, externalSessions: [] }];
      for (const wt of sourceWts) {
        const k = normWorkbenchPath(wt.path);
        if (!k || seenWt.has(k)) continue;
        seenWt.add(k);
        knownPaths.add(k);
        wts.push({
          path: wt.path,
          display: wt.main ? `${wt.branch || wt.name} [ root ]` : wt.branch || wt.name,
          branch: wt.branch,
          main: wt.main,
        });
      }
      groups.push({
        key: normWorkbenchPath(proj.path),
        name: proj.name,
        rootPath: proj.path,
        isGit: proj.isGit,
        worktrees: wts,
      });
    }

    const extras: Array<{ path: string; name: string }> = [];
    for (const p of [...(target?.memberPaths ?? initialMemberPaths ?? []), ...extraDirs]) {
      const k = normWorkbenchPath(p);
      if (!k || knownPaths.has(k)) continue;
      knownPaths.add(k);
      extras.push({ path: p, name: basename(p) || p });
    }

    return { projectGroups: groups, standaloneExtras: extras };
  }, [availableProjects, extraDirs, initialMemberPaths, target]);

  // 按搜索关键字过滤项目树与外部目录（命中任一子工作树时保留其父项目并自动展开）
  const normalizedQuery = query.trim().toLowerCase();
  const filteredGroups = useMemo(() => {
    if (!normalizedQuery) return projectGroups;
    const out: TreeProjectGroup[] = [];
    for (const g of projectGroups) {
      const projHit =
        g.name.toLowerCase().includes(normalizedQuery) || g.rootPath.toLowerCase().includes(normalizedQuery);
      if (projHit) {
        out.push(g);
        continue;
      }
      const matchedWts = g.worktrees.filter(
        (wt) =>
          wt.display.toLowerCase().includes(normalizedQuery) ||
          (wt.branch ?? "").toLowerCase().includes(normalizedQuery) ||
          wt.path.toLowerCase().includes(normalizedQuery),
      );
      if (matchedWts.length > 0) {
        out.push({ ...g, worktrees: matchedWts });
      }
    }
    return out;
  }, [normalizedQuery, projectGroups]);

  const filteredExtras = useMemo(() => {
    if (!normalizedQuery) return standaloneExtras;
    return standaloneExtras.filter(
      (e) => e.name.toLowerCase().includes(normalizedQuery) || e.path.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, standaloneExtras]);

  // 将当前已选中的项目与工作树平展映射为可读标签列表，方便在长树顶部一眼查看与移除
  const selectedItems = useMemo(() => {
    const byKey = new Map<string, { path: string; label: string; isWorktree: boolean }>();
    for (const group of projectGroups) {
      if (group.worktrees.length > 1) {
        for (const wt of group.worktrees) {
          byKey.set(normWorkbenchPath(wt.path), {
            path: wt.path,
            label: `${group.name} / ${wt.display}`,
            isWorktree: true,
          });
        }
      } else {
        const single = group.worktrees[0];
        const path = single?.path ?? group.rootPath;
        byKey.set(normWorkbenchPath(path), {
          path,
          label: group.name,
          isWorktree: false,
        });
      }
    }
    for (const extra of standaloneExtras) {
      byKey.set(normWorkbenchPath(extra.path), {
        path: extra.path,
        label: extra.name,
        isWorktree: false,
      });
    }
    return selectedPaths.map((path) => {
      const hit = byKey.get(normWorkbenchPath(path));
      if (hit) return hit;
      const fallback =
        path
          .replace(/[\\/]+$/, "")
          .split(/[\\/]/)
          .pop() || path;
      return { path, label: fallback, isWorktree: false };
    });
  }, [projectGroups, selectedPaths, standaloneExtras]);

  const togglePath = (path: string) => {
    const key = normWorkbenchPath(path);
    setSelectedPaths((prev) => {
      if (prev.some((p) => normWorkbenchPath(p) === key)) {
        return prev.filter((p) => normWorkbenchPath(p) !== key);
      }
      return [...prev, path];
    });
  };

  const toggleProjectExpand = (key: string, defaultOpen: boolean) => {
    setExpandedProjects((prev) => ({
      ...prev,
      [key]: !(prev[key] ?? defaultOpen),
    }));
  };

  const handlePickBaseDir = async () => {
    if (!isTauri()) return;
    const { open: openDialog } = await import("@/platform/dialog");
    const picked = await openDialog({ directory: true, multiple: false, title: tx("Choose Parent Folder") });
    const dir = Array.isArray(picked) ? picked[0] : picked;
    if (dir) setBaseDir(dir);
  };

  const handlePickExtraFolder = async () => {
    if (!isTauri()) return;
    const { open: openDialog } = await import("@/platform/dialog");
    const picked = await openDialog({ directory: true, multiple: true, title: tx("Link Folder or Worktree") });
    const list = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (list.length === 0) return;
    setExtraDirs((prev) => [...prev, ...list]);
    setSelectedPaths((prev) => {
      const next = [...prev];
      const existing = new Set(prev.map(normWorkbenchPath));
      for (const dir of list) {
        const k = normWorkbenchPath(dir);
        if (!existing.has(k)) {
          existing.add(k);
          next.push(dir);
        }
      }
      return next;
    });
  };

  const handleSave = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError(tx("Please enter a workspace name."));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSubmit({
        id: target?.id,
        name: trimmed,
        baseDir: isEdit ? null : baseDir,
        memberPaths: selectedPaths,
        customPrompt: customPrompt.trim() ? customPrompt.trim() : "",
        groupId: groupId || null,
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleReinject = async () => {
    if (!target || !onReinject) return;
    setBusy(true);
    setError(null);
    try {
      await onReinject(target.id);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!target || !onDelete) return;
    setBusy(true);
    setError(null);
    try {
      await onDelete(target.id);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={busy ? () => {} : onClose}
      title={isEdit ? tx("Manage Linked Workspace") : tx("New Linked Workspace")}
      width={580}
      footerStart={
        isEdit ? (
          <div className={styles.footerActions}>
            {onDelete && (
              <Button variant="secondary" disabled={busy} onClick={() => void handleDelete()}>
                <T>Delete Workspace</T>
              </Button>
            )}
            {onReinject && (
              <Button variant="secondary" disabled={busy} onClick={() => void handleReinject()}>
                <T>Reinject Guides</T>
              </Button>
            )}
          </div>
        ) : (
          <span className={styles.footerHint}>
            <T>Links are symlinks; removing never deletes source files.</T>
          </span>
        )
      }
      buttons={[
        {
          label: isEdit ? tx("Save") : tx("Create"),
          role: "default",
          disabled: busy || !name.trim(),
          onClick: () => void handleSave(),
        },
        {
          label: tx("Cancel"),
          role: "cancel",
          disabled: busy,
        },
      ]}
    >
      <div className={styles.body}>
        <label className={styles.field}>
          <span className={styles.label}>
            <T>Workspace Name</T>
          </span>
          <input
            type="text"
            className={styles.input}
            value={name}
            placeholder={tx("e.g. Full-Stack Hub")}
            autoFocus
            disabled={busy}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && name.trim() && !busy) {
                e.preventDefault();
                void handleSave();
              }
            }}
          />
        </label>

        {groups && groups.length > 0 && (
          <label className={styles.field}>
            <span className={styles.label}>
              <T>Group</T>
            </span>
            <select
              className={styles.input}
              value={groupId}
              disabled={busy}
              onChange={(e) => setGroupId(e.target.value)}
            >
              <option value="">{tx("Ungrouped")}</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
        )}

        {!isEdit && (
          <div className={styles.field}>
            <span className={styles.label}>
              <T>Location</T>
            </span>
            <div className={styles.pathRow}>
              <span className={styles.pathPreview} title={baseDir ?? undefined}>
                {baseDir || tx("Default (TangWorks workspaces directory)")}
              </span>
              {baseDir && (
                <IconButton icon="close" title={tx("Reset")} disabled={busy} onClick={() => setBaseDir(null)} />
              )}
              <Button variant="secondary" disabled={busy || !isTauri()} onClick={() => void handlePickBaseDir()}>
                <T>Browse…</T>
              </Button>
            </div>
          </div>
        )}

        {isEdit && target && (
          <div className={styles.field}>
            <span className={styles.label}>
              <T>Workspace Directory</T>
            </span>
            <div className={styles.pathPreview} title={target.path}>
              {target.path}
            </div>
          </div>
        )}

        <div className={styles.field}>
          <div className={styles.listHeader}>
            <span className={styles.label}>
              <T>Linked Projects & Worktrees</T> ({selectedPaths.length})
            </span>
            <Button
              variant="secondary"
              icon="plus"
              disabled={busy || !isTauri()}
              onClick={() => void handlePickExtraFolder()}
            >
              <T>Add Folder…</T>
            </Button>
          </div>

          {/* 平展列出当前已选中的项目与工作树，方便在长列表上方快速查看与取消 */}
          {selectedItems.length > 0 && (
            <div className={styles.selectedStrip} aria-label={tx("Linked Projects & Worktrees")}>
              {selectedItems.map((item) => (
                <span key={normWorkbenchPath(item.path)} className={styles.selectedChip} title={item.path}>
                  <Icon name={item.isWorktree ? "branch" : "folder"} size={12} className={styles.selectedChipIcon} />
                  <span className={styles.selectedChipLabel}>{item.label}</span>
                  <button
                    type="button"
                    className={styles.selectedChipRemove}
                    disabled={busy}
                    aria-label={tx("Remove")}
                    title={tx("Remove")}
                    onClick={() => togglePath(item.path)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* 实时搜索过滤框 */}
          <div className={styles.searchWrap}>
            <Icon name="search" size={13} className={styles.searchIcon} />
            <input
              type="search"
              className={styles.searchInput}
              value={query}
              disabled={busy}
              placeholder={tx("Search projects or worktrees…")}
              aria-label={tx("Search projects or worktrees…")}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          {/* 树形选择列表：项目 -> 工作树 */}
          <div className={styles.memberTree}>
            {filteredGroups.length === 0 && filteredExtras.length === 0 ? (
              <div className={styles.empty}>
                {normalizedQuery ? (
                  <T>No matching projects or worktrees.</T>
                ) : (
                  <T>No projects yet — click "Add Folder…" to link directories.</T>
                )}
              </div>
            ) : (
              <>
                {filteredGroups.map((group) => {
                  const hasMultiple = group.worktrees.length > 1;
                  const selectedInGroup = group.worktrees.filter((wt) =>
                    selectedKeySet.has(normWorkbenchPath(wt.path)),
                  ).length;
                  // 搜索中或已有下属选中项时默认展开，否则多工作树项目默认收起保持清爽
                  const defaultOpen = !!normalizedQuery || selectedInGroup > 0;
                  const isOpen = expandedProjects[group.key] ?? defaultOpen;

                  if (!hasMultiple) {
                    const only = group.worktrees[0]!;
                    const checked = selectedKeySet.has(normWorkbenchPath(only.path));
                    return (
                      <label key={group.key} className={styles.treeSingleRow}>
                        <Checkbox checked={checked} disabled={busy} onChange={() => togglePath(only.path)} />
                        <WorkbenchNodeIcon kind="folder" open={checked} size={14} />
                        <span className={styles.memberMeta}>
                          <span className={styles.memberName}>{group.name}</span>
                          <span className={styles.memberPath} title={only.path}>
                            {only.path}
                          </span>
                        </span>
                      </label>
                    );
                  }

                  return (
                    <div key={group.key} className={styles.treeGroup}>
                      <button
                        type="button"
                        className={styles.treeGroupHeader}
                        onClick={() => toggleProjectExpand(group.key, defaultOpen)}
                      >
                        <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} />
                        <WorkbenchNodeIcon kind="folder" open={isOpen} size={14} />
                        <span className={styles.groupName}>{group.name}</span>
                        <span className={styles.groupCount}>
                          {selectedInGroup > 0
                            ? `${selectedInGroup}/${group.worktrees.length}`
                            : group.worktrees.length}
                        </span>
                      </button>
                      {isOpen && (
                        <div className={styles.treeChildren}>
                          {group.worktrees.map((wt) => {
                            const checked = selectedKeySet.has(normWorkbenchPath(wt.path));
                            return (
                              <label key={wt.path} className={styles.memberRow}>
                                <Checkbox checked={checked} disabled={busy} onChange={() => togglePath(wt.path)} />
                                <WorkbenchNodeIcon kind="worktree" open={checked} size={13} />
                                <span className={styles.memberMeta}>
                                  <span className={styles.memberName}>{wt.display}</span>
                                  <span className={styles.memberPath} title={wt.path}>
                                    {wt.path}
                                  </span>
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}

                {filteredExtras.length > 0 && (
                  <div className={styles.extraGroup}>
                    <div className={styles.extraHeading}>
                      <T>Other Linked Folders</T> ({filteredExtras.length})
                    </div>
                    {filteredExtras.map((extra) => {
                      const checked = selectedKeySet.has(normWorkbenchPath(extra.path));
                      return (
                        <label key={extra.path} className={styles.treeSingleRow}>
                          <Checkbox checked={checked} disabled={busy} onChange={() => togglePath(extra.path)} />
                          <WorkbenchNodeIcon kind="folder" open={checked} size={14} />
                          <span className={styles.memberMeta}>
                            <span className={styles.memberName}>{extra.name}</span>
                            <span className={styles.memberPath} title={extra.path}>
                              {extra.path}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        <label className={styles.field}>
          <span className={styles.label}>
            <T>Default AI Prompt (injected into AGENTS.md & CLAUDE.md)</T>
          </span>
          <textarea
            className={styles.textarea}
            rows={3}
            value={customPrompt}
            disabled={busy}
            placeholder={tx("Optional instructions for AI when working across these linked projects…")}
            onChange={(e) => setCustomPrompt(e.target.value)}
          />
        </label>

        {error && <div className={styles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}
