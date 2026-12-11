/**
 * Codeg 同款「导入历史会话」面板（1:1 对照 Codeg `import-sessions-window.tsx`）。
 *
 * 特性：
 *  - 全盘扫描本机所有已支持的外部 CLI 历史会话（Claude Code / Codex / Google Antigravity (agy) / Gemini CLI / GitHub Copilot），
 *    不限于当前工作台已添加目录；
 *  - 按目录折叠分组，支持目录级三态勾选、自动标记「新文件夹」与「已导入」状态；
 *  - 工具栏支持搜索、智能体下拉筛选、仅可导入开关、全部折叠/展开、全选/清空、重新扫描；
 *  - 批量导入时自动将尚未加入工作台的目录添加到侧边栏并同步落库 SQLite，完成后展示 4 格统计摘要页。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import type { GlobalScanResult, GlobalScanSession, ImportSelectedResult, ImportSessionSelection } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { Button, Icon, Select, Spinner, T, type SelectOption } from "@/ui";
import { isIconName } from "@/ui/icons";
import { normWorkbenchPath } from "./workbenchGroups";
import styles from "./TangWorksWorkbench.module.css";

type Phase = "scanning" | "ready" | "importing" | "done" | "error";

const AGENT_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Google Antigravity (agy)",
  gemini: "Gemini CLI",
  copilot: "GitHub Copilot",
};

const SCAN_AGENT_LIST = ["claude", "codex", "antigravity", "gemini", "copilot"] as const;

function agentIcon(provider: string): string {
  const alias: Record<string, string> = {
    antigravity: "antigravity-acp",
  };
  const key = alias[provider] ?? provider;
  return isIconName(`agent-${key}`) ? `agent-${key}` : "toolwindow-agents";
}

function sessionKey(s: Pick<GlobalScanSession, "provider" | "sessionId">): string {
  return `${s.provider}:${s.sessionId}`;
}

function shortAge(ms: number): string {
  if (!ms) return "";
  const diff = Math.max(0, Date.now() - ms);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

export function CodegImportSessionsPanel({
  scopeFolderPath,
  onClearScope,
  onImported,
  onClose,
}: {
  /** 可选：限定仅展示指定目录（及其子目录）下的历史会话 */
  scopeFolderPath?: string | null;
  /** 清除目录限定，切回全盘扫描列表 */
  onClearScope?: () => void;
  /** 导入完成后回调工作台刷新侧边栏与本地 SQLite 缓存，并显式展示导入目录 */
  onImported: (folders: string[]) => Promise<void> | void;
  /** 关闭导入面板回到主画布 */
  onClose: () => void;
}) {
  const tx = useTx();
  const [phase, setPhase] = useState<Phase>("scanning");
  const [scan, setScan] = useState<GlobalScanResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [search, setSearch] = useState("");
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const [onlyImportable, setOnlyImportable] = useState(false);
  const [importResult, setImportResult] = useState<ImportSelectedResult | null>(null);

  const performScan = useCallback(async () => {
    setPhase("scanning");
    setScanError(null);
    setSelected(new Set());
    if (!isTauri()) {
      setScanError(
        tx("Browser preview has no local backend. Use the TangWorks desktop app or start openidea-server --web."),
      );
      setPhase("error");
      return;
    }
    try {
      const res = await call(commands.workbenchScanAllSessions());
      setScan(res);
      setPhase("ready");
    } catch (e) {
      setScanError(e instanceof Error ? e.message : String(e));
      setPhase("error");
    }
  }, [tx]);

  useEffect(() => {
    let alive = true;
    if (!isTauri()) {
      // 纯前端预览无后端连接，使用微任务更新状态以满足 react(set-state-in-effect) 规则
      queueMicrotask(() => {
        if (!alive) return;
        setScanError(
          tx("Browser preview has no local backend. Use the TangWorks desktop app or start openidea-server --web."),
        );
        setPhase("error");
      });
      return () => {
        alive = false;
      };
    }
    void call(commands.workbenchScanAllSessions())
      .then((res) => {
        if (!alive) return;
        setScan(res);
        setPhase("ready");
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setScanError(e instanceof Error ? e.message : String(e));
        setPhase("error");
      });
    return () => {
      alive = false;
    };
  }, [tx]);

  const agentOptions: SelectOption<string>[] = useMemo(() => {
    const counts = scan?.agentCounts ?? {};
    const providers = new Set<string>(SCAN_AGENT_LIST);
    for (const k of Object.keys(counts)) providers.add(k);
    return [
      { value: "all", label: tx("All agents") },
      ...Array.from(providers).map((p) => {
        const count = counts[p] ?? 0;
        const baseLabel = AGENT_LABELS[p] ?? p;
        return {
          value: p,
          label: count > 0 ? `${baseLabel} (${count})` : baseLabel,
          verbatim: true,
          icon: agentIcon(p),
        };
      }),
    ];
  }, [scan?.agentCounts, tx]);

  const filteredFolders = useMemo(() => {
    if (!scan) return [];
    const q = search.trim().toLowerCase();
    const scopeKey = scopeFolderPath ? normWorkbenchPath(scopeFolderPath) : "";
    return scan.folders
      .filter((folder) => {
        if (!scopeKey) return true;
        const fk = normWorkbenchPath(folder.path);
        return fk === scopeKey || fk.startsWith(`${scopeKey}/`);
      })
      .map((folder) => {
        let sessions = folder.sessions;
        if (agentFilter !== "all") {
          sessions = sessions.filter((s) => s.provider === agentFilter);
        }
        if (onlyImportable) {
          sessions = sessions.filter((s) => !s.imported);
        }
        if (q) {
          const folderHit = folder.name.toLowerCase().includes(q) || folder.path.toLowerCase().includes(q);
          if (!folderHit) {
            sessions = sessions.filter(
              (s) => s.title.toLowerCase().includes(q) || s.provider.toLowerCase().includes(q),
            );
          }
        }
        return { folder, sessions };
      })
      .filter((entry) => entry.sessions.length > 0);
  }, [agentFilter, onlyImportable, scan, scopeFolderPath, search]);

  const allVisibleImportableKeys = useMemo(() => {
    const keys: string[] = [];
    for (const { sessions } of filteredFolders) {
      for (const s of sessions) {
        if (!s.imported) keys.push(sessionKey(s));
      }
    }
    return keys;
  }, [filteredFolders]);

  const allCollapsed = filteredFolders.length > 0 && filteredFolders.every(({ folder }) => collapsed.has(folder.path));

  const toggleCollapseAll = () => {
    if (allCollapsed) {
      setCollapsed(new Set());
    } else {
      setCollapsed(new Set(filteredFolders.map(({ folder }) => folder.path)));
    }
  };

  const toggleSession = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const toggleFolderSelect = (sessions: GlobalScanSession[]) => {
    const selectable = sessions.filter((s) => !s.imported).map(sessionKey);
    if (selectable.length === 0) return;
    setSelected((prev) => {
      const next = new Set(prev);
      const allSelected = selectable.every((k) => next.has(k));
      if (allSelected) {
        for (const k of selectable) next.delete(k);
      } else {
        for (const k of selectable) next.add(k);
      }
      return next;
    });
  };

  const handleImport = async () => {
    if (!scan || selected.size === 0) return;
    const selections: ImportSessionSelection[] = [];
    for (const folder of scan.folders) {
      for (const s of folder.sessions) {
        if (!s.imported && selected.has(sessionKey(s))) {
          selections.push({
            provider: s.provider,
            sessionId: s.sessionId,
            folderPath: folder.path,
          });
        }
      }
    }
    if (selections.length === 0) return;
    setPhase("importing");
    try {
      const res = await call(commands.workbenchImportSelectedSessions(selections));
      setImportResult(res);
      setPhase("done");
      await onImported([...new Set(selections.map((selection) => selection.folderPath))]);
    } catch (e) {
      setScanError(e instanceof Error ? e.message : String(e));
      setPhase("error");
    }
  };

  const busy = phase === "importing";

  if (phase === "scanning") {
    return (
      <div className={styles.importPanel}>
        <div className={styles.importCenterState}>
          <Spinner size={20} />
          <p className={styles.detailTitle}>
            <T>Scanning local agent sessions…</T>
          </p>
          <div className={styles.importScanGrid}>
            {SCAN_AGENT_LIST.map((agent) => (
              <div key={agent} className={styles.importScanPill}>
                <Icon name={agentIcon(agent)} size={14} />
                <span>{AGENT_LABELS[agent] ?? agent}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className={styles.importPanel}>
        <div className={styles.importCenterState}>
          <Icon name="warning" size={24} />
          <p className={styles.errorBanner}>{scanError}</p>
          <div className={styles.headerActions}>
            <Button size="small" variant="primary" onClick={() => void performScan()}>
              <T>Retry</T>
            </Button>
            <Button size="small" onClick={onClose}>
              <T>Close</T>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (phase === "done" && importResult) {
    return (
      <div className={styles.importPanel}>
        <div className={styles.importCenterState}>
          <Icon name={importResult.failed > 0 ? "warning" : "check"} size={28} />
          <h3 className={styles.agentsPanelTitle}>
            <T>Import Complete</T>
          </h3>
          <div className={styles.importStatsGrid}>
            <div className={styles.statCell}>
              <span className={styles.statVal}>{importResult.imported}</span>
              <span className={styles.statKey}>
                <T>Imported</T>
              </span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statVal}>{importResult.createdFolders}</span>
              <span className={styles.statKey}>
                <T>Folders Added</T>
              </span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statVal}>{importResult.skipped}</span>
              <span className={styles.statKey}>
                <T>Skipped</T>
              </span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statVal}>{importResult.failed}</span>
              <span className={styles.statKey}>
                <T>Failed</T>
              </span>
            </div>
          </div>
          {importResult.errors.length > 0 && (
            <div className={styles.errorBanner}>
              {importResult.errors.map((err) => (
                <div key={err}>{err}</div>
              ))}
            </div>
          )}
          <div className={styles.headerActions}>
            <Button size="small" onClick={() => void performScan()}>
              <T>Continue Import</T>
            </Button>
            <Button size="small" variant="primary" onClick={onClose}>
              <T>Close</T>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.importPanel}>
      <div className={styles.importHeader}>
        <h2 className={styles.agentsPanelTitle}>
          <T>Import History Sessions</T>
        </h2>
        <div className={styles.headerActions}>
          <Button size="small" disabled={busy || filteredFolders.length === 0} onClick={toggleCollapseAll}>
            {allCollapsed ? <T>Expand All</T> : <T>Collapse All</T>}
          </Button>
          <Button
            size="small"
            disabled={busy || allVisibleImportableKeys.length === 0}
            onClick={() => setSelected(new Set(allVisibleImportableKeys))}
          >
            <T>Select All</T>
          </Button>
          <Button size="small" disabled={busy || selected.size === 0} onClick={() => setSelected(new Set())}>
            <T>Clear</T>
          </Button>
          <Button size="small" disabled={busy} onClick={() => void performScan()}>
            <T>Rescan</T>
          </Button>
        </div>
      </div>

      {scopeFolderPath && (
        <div className={styles.importScopeBanner}>
          <Icon name="folder" size={13} />
          <span className={styles.importScopePath} title={scopeFolderPath}>
            <T>Scoped folder:</T> {scopeFolderPath}
          </span>
          {onClearScope && (
            <Button size="small" onClick={onClearScope}>
              <T>Show All Folders</T>
            </Button>
          )}
        </div>
      )}

      <div className={styles.importControls}>
        <input
          type="search"
          className={styles.searchInput}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          disabled={busy}
          placeholder={tx("Search history sessions by title or project…")}
          aria-label={tx("Search history sessions by title or project…")}
        />
        <div style={{ minWidth: 180 }}>
          <Select
            value={agentFilter}
            options={agentOptions}
            disabled={busy}
            aria-label={tx("All agents")}
            onChange={setAgentFilter}
          />
        </div>
        <button
          type="button"
          className={clsx(styles.limitChip, onlyImportable && styles.limitChipActive)}
          disabled={busy}
          onClick={() => setOnlyImportable((v) => !v)}
        >
          <T>Only Importable</T>
        </button>
      </div>
      <p
        className={styles.rowSub}
        title={tx("Folders not in the workbench yet are added automatically when you import.")}
      >
        <T>Folders not in the workbench yet are added automatically when you import.</T>
      </p>

      <div className={styles.importList}>
        {filteredFolders.length === 0 ? (
          <div className={styles.emptyHint}>
            <T>No external history sessions found for current workbench folders.</T>
          </div>
        ) : (
          filteredFolders.map(({ folder, sessions }) => {
            const isClosed = collapsed.has(folder.path);
            const selectable = sessions.filter((s) => !s.imported);
            const selectedInFolder = selectable.filter((s) => selected.has(sessionKey(s))).length;
            const folderChecked = selectable.length > 0 && selectedInFolder === selectable.length;
            return (
              <div key={folder.path} className={styles.importFolderGroup}>
                <div className={styles.importFolderHeader}>
                  <input
                    type="checkbox"
                    checked={folderChecked}
                    disabled={busy || selectable.length === 0}
                    aria-label={folder.name}
                    onChange={() => toggleFolderSelect(sessions)}
                  />
                  <button
                    type="button"
                    className={styles.importFolderToggle}
                    onClick={() =>
                      setCollapsed((prev) => {
                        const next = new Set(prev);
                        if (!next.delete(folder.path)) next.add(folder.path);
                        return next;
                      })
                    }
                  >
                    <Icon name={isClosed ? "chevron-right" : "chevron-down"} size={12} />
                    <Icon name="folder" size={14} />
                    <span className={styles.rowName}>{folder.name}</span>
                    <span className={styles.rowSub}>{folder.path}</span>
                    <span className={styles.miniCount}>
                      {selectedInFolder > 0 ? `${selectedInFolder}/${sessions.length}` : sessions.length}
                    </span>
                  </button>
                </div>
                {!isClosed &&
                  sessions.map((s) => {
                    const key = sessionKey(s);
                    const checked = selected.has(key);
                    return (
                      <div key={key} className={clsx(styles.importRow, s.imported && styles.importRowImported)}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy || s.imported}
                          aria-label={s.title}
                          onChange={() => toggleSession(key)}
                        />
                        <Icon name={agentIcon(s.provider)} size={15} />
                        <div className={styles.importRowMain}>
                          <div className={styles.importRowTop}>
                            <span className={styles.rowName}>{s.title}</span>
                          </div>
                          <div className={styles.importRowMeta}>
                            <span>{AGENT_LABELS[s.provider] ?? s.provider}</span>
                            <span>{shortAge(s.updatedMs ?? 0)}</span>
                          </div>
                        </div>
                        {s.imported && (
                          <span className={styles.badge}>
                            <T>Imported</T>
                          </span>
                        )}
                      </div>
                    );
                  })}
              </div>
            );
          })
        )}
      </div>

      <div className={styles.importFooter}>
        <span className={styles.rowSub}>
          {scan ? `${scan.folders.length} · ${scan.totalSessions} (${scan.importableCount})` : ""}
        </span>
        <div className={styles.headerActions}>
          <Button size="small" disabled={busy} onClick={onClose}>
            <T>Close</T>
          </Button>
          <Button
            size="small"
            variant="primary"
            disabled={busy || selected.size === 0}
            onClick={() => void handleImport()}
          >
            {busy && <Spinner size={12} />}
            <T>Import Selected</T> ({selected.size})
          </Button>
        </div>
      </div>
    </div>
  );
}
