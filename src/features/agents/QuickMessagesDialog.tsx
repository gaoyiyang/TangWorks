/**
 * Quick Messages（全局提示词片段库）管理弹窗。
 *
 *  - 片段存放在后端 `<config_dir>/tangworks-sessions.db` 的 `quick_messages` 表里，跨项目共享；
 *  - 在 Composer 的 `+` 菜单里随时打开，点击「Insert」把片段追加到当前输入框；
 *  - 支持新增、就地编辑、上下移动排序与删除，保存时统一写回后端（sortOrder 按列表顺序重排）。
 */
import { useEffect, useState } from "react";
import type { QuickMessage } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { Button, Dialog, IconButton, Spinner } from "@/ui";
import styles from "./QuickMessagesDialog.module.css";

export interface QuickMessagesDialogProps {
  open: boolean;
  onClose: () => void;
  /** 把片段插入 Composer 光标处（当前输入框末尾追加换行 + 内容）。 */
  onInsert: (content: string) => void;
}

function newSnippet(order: number): QuickMessage {
  return {
    id: typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `qm-${Date.now()}-${order}`,
    title: "",
    content: "",
    sortOrder: order,
  };
}

export function QuickMessagesDialog({ open, onClose, onInsert }: QuickMessagesDialogProps) {
  const tx = useTx();
  const [items, setItems] = useState<QuickMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 每次打开都重新拉取，保证多窗口改动后拿到最新列表
  useEffect(() => {
    if (!open) return;
    let alive = true;
    // 微任务里再置 loading，避免在 effect 内同步 setState（react(set-state-in-effect)）
    queueMicrotask(() => {
      if (alive) setLoading(true);
    });
    if (!isTauri()) {
      queueMicrotask(() => {
        if (!alive) return;
        setLoading(false);
        setItems([]);
      });
      return () => {
        alive = false;
      };
    }
    call(commands.agentQuickMessagesList())
      .then((list) => {
        if (!alive) return;
        setItems(list);
        setError(null);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open]);

  const update = (id: string, patch: Partial<QuickMessage>) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  };

  const move = (index: number, delta: number) => {
    setItems((prev) => {
      const next = [...prev];
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      const [moved] = next.splice(index, 1);
      if (!moved) return prev;
      next.splice(target, 0, moved);
      return next;
    });
  };

  const save = async () => {
    // 空标题用正文首行兜底，空正文的片段直接丢弃，避免写进一堆废条目
    const normalized = items
      .filter((it) => it.content.trim().length > 0)
      .map((it, index) => ({
        ...it,
        title: it.title.trim() || it.content.trim().split("\n")[0]!.slice(0, 40),
        content: it.content,
        sortOrder: index,
      }));
    if (!isTauri()) {
      setItems(normalized);
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await call(commands.agentQuickMessagesSave(normalized));
      setItems(saved);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      title={tx("Quick Messages")}
      width={620}
      onClose={onClose}
      buttons={[
        { label: tx("Cancel"), role: "cancel", onClick: onClose, disabled: saving },
        { label: tx("Save"), role: "default", onClick: () => void save(), disabled: saving || loading },
      ]}
    >
      <div className={styles.dialogBody}>
        <p className={styles.hint}>
          {tx("Reusable prompt snippets shared by every project. Insert one from the composer's + menu.")}
        </p>
        {loading ? (
          <div className={styles.loading}>
            <Spinner size={16} />
          </div>
        ) : (
          <div className={styles.list}>
            {items.length === 0 && <div className={styles.empty}>{tx("No quick messages yet.")}</div>}
            {items.map((item, index) => (
              <div key={item.id} className={styles.row}>
                <div className={styles.rowMain}>
                  <input
                    type="text"
                    className={styles.titleInput}
                    value={item.title}
                    placeholder={tx("Title (optional)")}
                    aria-label={tx("Quick message title")}
                    onChange={(e) => update(item.id, { title: e.target.value })}
                  />
                  <textarea
                    className={styles.contentInput}
                    value={item.content}
                    placeholder={tx("Prompt text to insert…")}
                    aria-label={tx("Quick message content")}
                    rows={3}
                    onChange={(e) => update(item.id, { content: e.target.value })}
                  />
                </div>
                <div className={styles.rowActions}>
                  <Button
                    variant="secondary"
                    disabled={!item.content.trim()}
                    onClick={() => {
                      onInsert(item.content);
                      onClose();
                    }}
                  >
                    {tx("Insert")}
                  </Button>
                  <IconButton
                    icon="chevron-up"
                    title={tx("Move up")}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                  />
                  <IconButton
                    icon="chevron-down"
                    title={tx("Move down")}
                    disabled={index === items.length - 1}
                    onClick={() => move(index, 1)}
                  />
                  <IconButton
                    icon="trash"
                    title={tx("Delete")}
                    onClick={() => setItems((prev) => prev.filter((it) => it.id !== item.id))}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
        {error && <div className={styles.error}>{error}</div>}
        <div className={styles.footerRow}>
          <Button
            variant="secondary"
            disabled={loading}
            onClick={() => setItems((prev) => [...prev, newSnippet(prev.length)])}
          >
            {tx("Add snippet")}
          </Button>
          <span className={styles.count}>{tx`${items.length} snippets`}</span>
        </div>
      </div>
    </Dialog>
  );
}
