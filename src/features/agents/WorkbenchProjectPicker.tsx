/**
 * 工作台新任务页的项目 / 工作树树形搜索选择器：
 *  - 顶部实时搜索框（支持按分组名、项目名、路径、分支名、工作树名或「自由聊天」过滤）
 *  - 中部按「自由聊天 → 自定义分组 → 项目 → 工作树 (worktrees)」分层折叠树展示
 *  - 复用原生 `<Popup>` 浮层，支持自动翻转防溢出、点击外部关闭、Escape 关闭与 Enter 快速选中首项
 */
import { useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { Icon, Popup, T } from "@/ui";
import { isStandaloneChatPath, type WorkbenchProjectOption } from "@/workbench/tangworksMode";
import styles from "./WorkbenchProjectPicker.module.css";

interface WorkbenchProjectPickerProps {
  /** 当前选中的项目或工作树路径（也可能是自由聊天内置目录） */
  value: string;
  /** 工作台同步的项目列表（含自定义分组与工作树信息） */
  projects: WorkbenchProjectOption[];
  /** 内置无项目「自由聊天」目录 */
  chatRoot: string | null;
  /** 选中某个项目 / 工作树 / 自由聊天时回调 */
  onChange: (path: string, branch: string | null) => void;
  className?: string;
}

function normPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

interface TreeGroupSection {
  id: string;
  name: string | null;
  color: string | null;
  projects: WorkbenchProjectOption[];
}

export function WorkbenchProjectPicker({
  value,
  projects,
  chatRoot,
  onChange,
  className,
}: WorkbenchProjectPickerProps) {
  const tx = useTx();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});

  const valueKey = normPath(value);
  const isFreeChatSelected = isStandaloneChatPath(value, chatRoot);

  // 确保当前选中的路径即使不在 projects 里也有兜底展示
  const allProjects = useMemo(() => {
    const seen = new Set<string>();
    const list: WorkbenchProjectOption[] = [];
    for (const p of projects) {
      const k = normPath(p.path);
      if (seen.has(k)) continue;
      seen.add(k);
      list.push(p);
    }
    if (value && !isFreeChatSelected) {
      const matchedInList = list.some(
        (p) => normPath(p.path) === valueKey || p.worktrees?.some((w) => normPath(w.path) === valueKey),
      );
      if (!matchedInList) {
        list.push({
          path: value,
          name: basename(value),
          branch: null,
          groupId: null,
          groupName: null,
        });
      }
    }
    return list;
  }, [projects, value, valueKey, isFreeChatSelected]);

  // 计算触发按钮上显示的图标与文案
  const activeMeta = (() => {
    if (isFreeChatSelected) {
      return { icon: "toolwindow-agents" as const, label: tx("Free Chat"), branch: null as string | null };
    }
    for (const p of allProjects) {
      if (normPath(p.path) === valueKey) {
        return { icon: "folder" as const, label: p.name, branch: p.branch };
      }
      const wt = p.worktrees?.find((w) => normPath(w.path) === valueKey);
      if (wt) {
        return {
          icon: wt.main ? ("folder" as const) : ("branch" as const),
          label: wt.main ? p.name : `${p.name} / ${wt.branch || wt.name}`,
          branch: wt.branch,
        };
      }
    }
    return { icon: "folder" as const, label: value ? basename(value) : tx("Project"), branch: null as string | null };
  })();

  // 搜索过滤：支持匹配分组名 / 项目名 / 路径 / 分支名 / 工作树名 / 自由聊天
  const q = query.trim().toLowerCase();

  const freeChatVisible = useMemo(() => {
    if (!chatRoot) return false;
    if (!q) return true;
    const label = tx("Free Chat").toLowerCase();
    const detail = tx("No project").toLowerCase();
    return label.includes(q) || detail.includes(q) || "free chat".includes(q) || "自由聊天".includes(q);
  }, [chatRoot, q, tx]);

  const sections = useMemo<TreeGroupSection[]>(() => {
    const groupMap = new Map<string, TreeGroupSection>();
    const ungrouped: WorkbenchProjectOption[] = [];

    for (const p of allProjects) {
      const groupNameLower = (p.groupName ?? "").toLowerCase();
      const projHit =
        !q ||
        p.name.toLowerCase().includes(q) ||
        p.path.toLowerCase().includes(q) ||
        (p.branch ?? "").toLowerCase().includes(q) ||
        groupNameLower.includes(q);

      const matchedWorktrees = p.worktrees?.filter(
        (w) =>
          !q ||
          projHit ||
          w.name.toLowerCase().includes(q) ||
          w.path.toLowerCase().includes(q) ||
          (w.branch ?? "").toLowerCase().includes(q),
      );

      if (!projHit && (!matchedWorktrees || matchedWorktrees.length === 0)) continue;

      const filteredProj: WorkbenchProjectOption =
        p.worktrees && p.worktrees.length > 0 ? { ...p, worktrees: projHit ? p.worktrees : matchedWorktrees } : p;

      if (p.groupId && p.groupName) {
        const existing = groupMap.get(p.groupId);
        if (existing) {
          existing.projects.push(filteredProj);
        } else {
          groupMap.set(p.groupId, {
            id: p.groupId,
            name: p.groupName,
            color: p.groupColor ?? null,
            projects: [filteredProj],
          });
        }
      } else {
        ungrouped.push(filteredProj);
      }
    }

    const result: TreeGroupSection[] = Array.from(groupMap.values());
    if (ungrouped.length > 0) {
      result.push({
        id: "__ungrouped__",
        name: result.length > 0 ? tx("Ungrouped") : null,
        color: null,
        projects: ungrouped,
      });
    }
    return result;
  }, [allProjects, q, tx]);

  // 搜索框内按 Enter 时快速选中第一个匹配项
  const firstMatch = ((): { path: string; branch: string | null } | null => {
    if (freeChatVisible && chatRoot && q) return { path: chatRoot, branch: null };
    for (const sec of sections) {
      for (const p of sec.projects) {
        if (p.worktrees && p.worktrees.length > 0) {
          const wt = p.worktrees[0]!;
          return { path: wt.path, branch: wt.branch };
        }
        return { path: p.path, branch: p.branch };
      }
    }
    if (freeChatVisible && chatRoot) return { path: chatRoot, branch: null };
    return null;
  })();

  const handleSelect = (path: string, branch: string | null) => {
    onChange(path, branch);
    setOpen(false);
    setQuery("");
  };

  const toggleGroup = (id: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleProject = (path: string) => {
    const key = normPath(path);
    setCollapsedProjects((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const hasAnyItem = freeChatVisible || sections.length > 0;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={clsx(styles.trigger, open && styles.triggerOpen, className)}
        aria-label={tx("Project")}
        aria-haspopup="tree"
        aria-expanded={open}
        title={isFreeChatSelected ? tx("Free Chat") : value || activeMeta.label}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name={activeMeta.icon} size={13} />
        <span className={styles.triggerLabel}>{activeMeta.label}</span>
        <Icon name="chevron-down" size={11} className={styles.triggerChevron} />
      </button>

      <Popup
        open={open}
        onClose={() => {
          setOpen(false);
          setQuery("");
        }}
        anchor={triggerRef}
        placement="bottom-start"
        offset={4}
        autoFocus
        restoreFocus
        className={styles.popup}
        aria-label={tx("Project")}
      >
        {/* 顶部实时搜索栏 */}
        <div className={styles.searchBar}>
          <Icon name="search" size={13} className={styles.searchIcon} />
          <input
            type="text"
            data-autofocus=""
            className={styles.searchInput}
            value={query}
            placeholder={tx("Search projects, groups, or worktrees…")}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && firstMatch) {
                e.preventDefault();
                handleSelect(firstMatch.path, firstMatch.branch);
              }
            }}
          />
          {query && (
            <button type="button" className={styles.clearBtn} aria-label={tx("Clear")} onClick={() => setQuery("")}>
              <Icon name="close" size={11} />
            </button>
          )}
        </div>

        {/* 树形列表主体 */}
        <div className={styles.treeList} role="tree">
          {freeChatVisible && chatRoot && (
            <button
              type="button"
              role="treeitem"
              aria-selected={isFreeChatSelected}
              className={clsx(styles.itemRow, isFreeChatSelected && styles.itemRowSelected)}
              onClick={() => handleSelect(chatRoot, null)}
            >
              <span className={styles.checkSlot}>{isFreeChatSelected && <Icon name="checkmark" size={12} />}</span>
              <Icon name="toolwindow-agents" size={13} className={styles.itemIcon} />
              <span className={styles.itemLabel}>
                <T>Free Chat</T>
              </span>
              <span className={styles.itemDetail}>
                <T>No project</T>
              </span>
            </button>
          )}

          {freeChatVisible && sections.length > 0 && <div className={styles.divider} />}

          {sections.map((section) => {
            const groupClosed = !q && !!collapsedGroups[section.id];
            const showGroupHeader = section.name !== null;
            return (
              <div key={section.id} className={styles.groupBlock}>
                {showGroupHeader && (
                  <button type="button" className={styles.groupHeader} onClick={() => toggleGroup(section.id)}>
                    <Icon name={groupClosed ? "chevron-right" : "chevron-down"} size={11} />
                    {section.color && (
                      <span
                        className={clsx(styles.colorDot, styles[`colorDot_${section.color}` as keyof typeof styles])}
                      />
                    )}
                    <Icon name="layers" size={12} className={styles.groupIcon} />
                    <span className={styles.groupName}>{section.name}</span>
                    <span className={styles.groupCount}>{section.projects.length}</span>
                  </button>
                )}

                {!groupClosed &&
                  section.projects.map((proj) => {
                    const projKey = normPath(proj.path);
                    const hasWorktreeTree = (proj.worktrees?.length ?? 0) > 1;
                    const projSelected = normPath(proj.path) === valueKey;
                    const projClosed = !q && !!collapsedProjects[projKey];
                    const indentClass = showGroupHeader ? styles.indent1 : undefined;

                    return (
                      <div key={proj.path} className={styles.projectBlock}>
                        <div
                          className={clsx(
                            styles.itemRow,
                            indentClass,
                            projSelected && !hasWorktreeTree && styles.itemRowSelected,
                            projSelected && hasWorktreeTree && styles.itemRowSelected,
                          )}
                        >
                          {hasWorktreeTree ? (
                            <button
                              type="button"
                              className={styles.twistBtn}
                              aria-label={projClosed ? tx("Expand") : tx("Collapse")}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleProject(proj.path);
                              }}
                            >
                              <Icon name={projClosed ? "chevron-right" : "chevron-down"} size={11} />
                            </button>
                          ) : (
                            <span className={styles.checkSlot}>
                              {projSelected && <Icon name="checkmark" size={12} />}
                            </span>
                          )}

                          <button
                            type="button"
                            role="treeitem"
                            aria-selected={projSelected}
                            className={styles.itemMainBtn}
                            title={proj.path}
                            onClick={() => handleSelect(proj.path, proj.branch)}
                          >
                            <Icon name="folder" size={13} className={styles.itemIcon} />
                            {proj.color && (
                              <span
                                className={clsx(
                                  styles.colorDot,
                                  styles[`colorDot_${proj.color}` as keyof typeof styles],
                                )}
                              />
                            )}
                            <span className={styles.itemLabel}>{proj.name}</span>
                            {hasWorktreeTree && projSelected && (
                              <Icon name="checkmark" size={12} className={styles.inlineCheck} />
                            )}
                            <span className={styles.itemDetail}>{proj.path}</span>
                          </button>
                        </div>

                        {hasWorktreeTree && !projClosed && (
                          <div className={styles.worktreeList}>
                            {proj.worktrees!.map((wt) => {
                              const wtSelected = normPath(wt.path) === valueKey;
                              const wtLabel = wt.branch
                                ? `${wt.branch} [ ${wt.main ? "root" : wt.name} ]`
                                : wt.main
                                  ? `${wt.name} [ root ]`
                                  : wt.name;
                              return (
                                <button
                                  key={wt.path}
                                  type="button"
                                  role="treeitem"
                                  aria-selected={wtSelected}
                                  title={wt.path}
                                  className={clsx(
                                    styles.itemRow,
                                    showGroupHeader ? styles.indent2 : styles.indent1,
                                    wtSelected && styles.itemRowSelected,
                                  )}
                                  onClick={() => handleSelect(wt.path, wt.branch)}
                                >
                                  <span className={styles.checkSlot}>
                                    {wtSelected && <Icon name="checkmark" size={12} />}
                                  </span>
                                  <Icon name="branch" size={12} className={styles.itemIcon} />
                                  <span className={styles.itemLabel}>{wtLabel}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            );
          })}

          {!hasAnyItem && (
            <div className={styles.emptyState}>
              <T>No matching projects or worktrees</T>
            </div>
          )}
        </div>
      </Popup>
    </>
  );
}
