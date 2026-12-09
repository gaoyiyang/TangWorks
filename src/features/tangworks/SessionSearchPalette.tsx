/**
 * `⌘K` 全局会话检索弹窗（对齐 Codeg 的 spotlight 体验）。
 *
 * 数据来源有两条：
 *  1. 后端实时内存中的 `AgentTask`（标题 / id / provider / 标签）；
 *  2. `<config_dir>/tangworks-sessions.db` 里的 SQLite **FTS5 全文索引**（覆盖已导入过的外部 CLI 会话正文）。
 *
 * 两条结果由 `agent_search_sessions` 合并去重后按下发时间倒序返回，本组件只负责交互与呈现：
 *  - 输入即搜（160ms 防抖），空查询不请求；
 *  - 上下键选择、`↵` 打开、`Esc` 关闭；
 *  - 可切换「包含已删除」，用于无损打捞软删除会话。
 */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import clsx from "clsx";
import type { SessionSearchHit } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { Icon, IconButton, Spinner } from "@/ui";
import { agentBrandIcon, shortAge } from "./agentMeta";
import styles from "./SessionSearchPalette.module.css";

export interface SessionSearchPaletteProps {
  open: boolean;
  onClose: () => void;
  /** 打开命中的会话：实时任务直接聚焦，外部历史会话按 `cwd` 自动导入后再聚焦。 */
  onOpen: (hit: SessionSearchHit) => void;
}

export function SessionSearchPalette({ open, onClose, onOpen }: SessionSearchPaletteProps) {
  const tx = useTx();
  const [query, setQuery] = useState("");
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [hits, setHits] = useState<SessionSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // 请求序号：慢返回的旧查询不能覆盖新查询的结果
  const requestSeq = useRef(0);

  // 打开时聚焦输入框；关闭时清掉上次的错误提示
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  // 输入防抖检索（空查询直接呈现空状态，不在 effect 里同步清状态）
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      // 清空输入或关闭过滤时，作废仍在路上的请求
      requestSeq.current += 1;
      return;
    }
    const seq = ++requestSeq.current;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      if (!isTauri()) {
        setLoading(false);
        setHits([]);
        return;
      }
      call(commands.agentSearchSessions(trimmed, includeDeleted, 50))
        .then((found) => {
          if (seq !== requestSeq.current) return;
          setHits(found);
          setActive((prev) => (found.length === 0 ? 0 : Math.min(prev, found.length - 1)));
          setError(null);
        })
        .catch((err: unknown) => {
          if (seq !== requestSeq.current) return;
          setHits([]);
          setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (seq === requestSeq.current) setLoading(false);
        });
    }, 160);
    return () => window.clearTimeout(timer);
  }, [open, query, includeDeleted]);

  if (!open) return null;

  const pick = (hit: SessionSearchHit) => {
    onOpen(hit);
    onClose();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((prev) => (hits.length === 0 ? 0 : (prev + 1) % hits.length));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((prev) => (hits.length === 0 ? 0 : (prev - 1 + hits.length) % hits.length));
      return;
    }
    if (e.key === "Enter") {
      const hit = hits[active];
      if (hit) {
        e.preventDefault();
        pick(hit);
      }
    }
  };

  const trimmed = query.trim();
  return (
    <div
      className={styles.backdrop}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.panel} role="dialog" aria-modal="true" aria-label={tx("Search sessions")}>
        <div className={styles.searchRow}>
          <Icon name="search" size={15} />
          <input
            ref={inputRef}
            type="search"
            className={styles.input}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              // The debounce is about to fetch new hits; never let Enter open an old row.
              requestSeq.current += 1;
              setHits([]);
              setActive(0);
              setLoading(e.target.value.trim().length > 0);
            }}
            onKeyDown={onKeyDown}
            placeholder={tx("Search all sessions: title, tags or content…")}
            aria-label={tx("Search all sessions: title, tags or content…")}
            aria-activedescendant={hits[active] ? `session-hit-${active}` : undefined}
          />
          {loading && <Spinner size={14} />}
          <button
            type="button"
            className={clsx(styles.deletedToggle, includeDeleted && styles.deletedToggleActive)}
            aria-pressed={includeDeleted}
            title={tx("Include soft-deleted sessions")}
            onClick={() => {
              setIncludeDeleted((v) => !v);
              // 过滤条件变了：作废旧请求，清空旧结果并回到第一条，避免键盘选中错位
              requestSeq.current += 1;
              setHits([]);
              setActive(0);
              setLoading(query.trim().length > 0);
            }}
          >
            <Icon name="trash" size={13} />
            <span>{tx("Deleted")}</span>
          </button>
          <IconButton icon="close" title={tx("Close")} onClick={onClose} />
        </div>

        <div className={styles.results} role="listbox" aria-label={tx("Session results")}>
          {error ? (
            <div className={styles.empty}>
              <Icon name="warning" size={16} />
              <span>{error}</span>
            </div>
          ) : !trimmed ? (
            <div className={styles.empty}>
              <Icon name="search" size={16} />
              <span>{tx("Type to search every session on this machine.")}</span>
            </div>
          ) : hits.length === 0 && !loading ? (
            <div className={styles.empty}>
              <Icon name="search" size={16} />
              <span>{tx("No sessions found")}</span>
            </div>
          ) : (
            hits.map((hit, i) => {
              const deleted = hit.deletedMs != null;
              const folder = hit.cwd ? hit.cwd.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() : "";
              return (
                <button
                  key={`${hit.provider}:${hit.sessionId}`}
                  id={`session-hit-${i}`}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  className={clsx(styles.hit, i === active && styles.hitActive, deleted && styles.hitDeleted)}
                  onPointerEnter={() => setActive(i)}
                  onClick={() => pick(hit)}
                >
                  <Icon name={agentBrandIcon(hit.provider)} size={14} />
                  <span className={styles.hitBody}>
                    <span className={styles.hitTitleRow}>
                      <span className={styles.hitTitle}>{hit.title || hit.sessionId}</span>
                      {deleted && <span className={styles.deletedPill}>{tx("Deleted")}</span>}
                      {!hit.isLive && <span className={styles.externalPill}>{tx("History")}</span>}
                    </span>
                    {hit.snippet && <span className={styles.hitSnippet}>{hit.snippet}</span>}
                    <span className={styles.hitMeta}>
                      {hit.provider}
                      {folder ? ` · ${folder}` : ""}
                      {hit.isLive ? "" : ` · ${tx("external history")}`}
                    </span>
                  </span>
                  <span className={styles.hitAge}>{shortAge(hit.updatedMs)}</span>
                </button>
              );
            })
          )}
        </div>

        <div className={styles.footer}>
          <span>{tx("↑↓ to select · ↵ to open · Esc to close")}</span>
          <span>{trimmed ? tx`${hits.length} results` : ""}</span>
        </div>
      </div>
    </div>
  );
}
