/**
 * 联合空间（Linked Workspace）创建与编辑弹窗：
 * 允许用户新建一个聚合目录，并将选中的多个项目或 Git Worktree 软链到该目录下，
 * 让 Agent 在同一会话上下文中透明感知跨仓库文件；删除或移除成员仅解除软链，绝不触碰源文件。
 */
import { useMemo, useState } from "react";
import type { WorkbenchProject } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { isTauri } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { Button, Checkbox, Dialog, Icon, IconButton, T } from "@/ui";
import { normWorkbenchPath } from "./workbenchGroups";
import styles from "./LinkedWorkspaceModal.module.css";

export interface LinkedWorkspaceEditTarget {
  id: string;
  name: string;
  path: string;
  memberPaths: string[];
}

interface LinkedWorkspaceModalProps {
  open: boolean;
  target: LinkedWorkspaceEditTarget | null;
  availableProjects: readonly WorkbenchProject[];
  onClose: () => void;
  onSubmit: (payload: { id?: string; name: string; baseDir: string | null; memberPaths: string[] }) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
}

interface CandidateDir {
  path: string;
  label: string;
  sub: string;
  isWorktree: boolean;
}

export function LinkedWorkspaceModal(props: LinkedWorkspaceModalProps) {
  if (!props.open) return null;
  // 每次打开或切换编辑目标时通过 key 重新挂载表单，避免在 effect 中同步 setState
  const formKey = props.target ? `edit:${props.target.id}:${props.target.memberPaths.join("|")}` : "create";
  return <LinkedWorkspaceModalInner key={formKey} {...props} />;
}

function LinkedWorkspaceModalInner({
  open,
  target,
  availableProjects,
  onClose,
  onSubmit,
  onDelete,
}: LinkedWorkspaceModalProps) {
  const tx = useTx();
  const isEdit = target !== null;
  const [name, setName] = useState(() => target?.name ?? "");
  const [baseDir, setBaseDir] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<string[]>(() => target?.memberPaths ?? []);
  const [extraDirs, setExtraDirs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 汇总所有可选项目及其 Worktree（过滤掉联合空间自身，避免嵌套循环软链）
  const candidates = useMemo<CandidateDir[]>(() => {
    const out: CandidateDir[] = [];
    const seen = new Set<string>();
    const push = (item: CandidateDir) => {
      const k = normWorkbenchPath(item.path);
      if (!k || seen.has(k)) return;
      seen.add(k);
      out.push(item);
    };
    for (const proj of availableProjects) {
      if ((proj as WorkbenchProject & { isLinkedWorkspace?: boolean }).isLinkedWorkspace) continue;
      if (proj.worktrees.length > 0) {
        for (const wt of proj.worktrees) {
          push({
            path: wt.path,
            label: wt.main ? proj.name : `${proj.name} · ${wt.branch || wt.name}`,
            sub: wt.path,
            isWorktree: !wt.main,
          });
        }
      } else {
        push({ path: proj.path, label: proj.name, sub: proj.path, isWorktree: false });
      }
    }
    for (const p of [...(target?.memberPaths ?? []), ...extraDirs]) {
      push({ path: p, label: basename(p) || p, sub: p, isWorktree: false });
    }
    return out;
  }, [availableProjects, extraDirs, target]);

  const selectedKeySet = useMemo(() => new Set(selectedPaths.map(normWorkbenchPath)), [selectedPaths]);

  const togglePath = (path: string) => {
    const key = normWorkbenchPath(path);
    setSelectedPaths((prev) => {
      if (prev.some((p) => normWorkbenchPath(p) === key)) {
        return prev.filter((p) => normWorkbenchPath(p) !== key);
      }
      return [...prev, path];
    });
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
      });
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
      width={540}
      footerStart={
        isEdit && onDelete ? (
          <Button variant="secondary" disabled={busy} onClick={() => void handleDelete()}>
            <T>Delete Workspace</T>
          </Button>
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
          <div className={styles.memberList}>
            {candidates.length === 0 ? (
              <div className={styles.empty}>
                <T>No projects yet — click "Add Folder…" to link directories.</T>
              </div>
            ) : (
              candidates.map((item) => {
                const checked = selectedKeySet.has(normWorkbenchPath(item.path));
                return (
                  <label key={item.path} className={styles.memberRow}>
                    <Checkbox checked={checked} disabled={busy} onChange={() => togglePath(item.path)} />
                    <Icon name={item.isWorktree ? "branch" : "folder"} size={13} />
                    <span className={styles.memberMeta}>
                      <span className={styles.memberName}>{item.label}</span>
                      <span className={styles.memberPath} title={item.sub}>
                        {item.sub}
                      </span>
                    </span>
                  </label>
                );
              })
            )}
          </div>
        </div>

        {error && <div className={styles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}
