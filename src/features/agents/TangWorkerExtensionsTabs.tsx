/**
 * TangWorker 独立设置页内的「MCP 服务」与「技能」标签页组件：
 *  - MCP 标签页：集中查看 TangWorker 生效的内置 tangtools + User/Workspace MCP 服务（支持 stdio / HTTP / SSE），
 *    提供外部 CLI（Claude / Codex / Cursor / Gemini / Copilot / OMP / Pi / OpenCode）一键扫描导入与 JSON 粘贴导入。
 *  - 技能标签页：查看并切换所有已发现技能的触发模式（Auto / Slash only / Off），
 *    支持本地技能目录 / SKILL.md 一键导入与 GitHub 远端技能安装。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AgentSkillMode,
  AgentSkillState,
  McpExternalSource,
  McpImportSelection,
  McpScope,
  McpServer,
} from "@/bindings";
import { executeAction } from "@/platform/actions";
import { open as openFileDialog } from "@/platform/dialog";
import { formatMessage, useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Badge, Button, Checkbox, Icon, Spinner, Toggle } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { InstallSkillDialog } from "./InstallSkillDialog";
import { defaultMcpBackend, matchesAgentProvider, useMcpCatalog } from "./mcpModel";
import { MCP_PAGE, SKILLS_PAGE } from "./model";
import { defaultSkillsBackend, SKILL_SOURCE_GROUPS, useSkillsCatalog } from "./skillsModel";
import styles from "./TangWorkerConfigPanel.module.css";

const SAMPLE_MCP_JSON = `{
  "mcpServers": {
    "my-server": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}`;

function formatMcpEndpoint(server: Pick<McpServer, "transport" | "command" | "args" | "url">): string {
  if (server.transport === "stdio") {
    return [server.command, ...server.args].filter(Boolean).join(" ");
  }
  return server.url ?? "";
}

/** TangWorker MCP 服务管理与一键导入面板。 */
export function TangWorkerMcpTab({ onCountChange }: { onCountChange?: (active: number, total: number) => void }) {
  const tx = useTx();
  const hasProject = useProject((s) => !!s.project?.root);
  const [servers, setServers] = useState<McpServer[]>([]);
  const [sources, setSources] = useState<McpExternalSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 导入面板状态：从外部 CLI 选择导入 / 粘贴 JSON 导入
  const [importScope, setImportScope] = useState<McpScope>("user");
  const [overwrite, setOverwrite] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Record<string, boolean>>({});
  const [importingCli, setImportingCli] = useState(false);

  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonDraft, setJsonDraft] = useState(SAMPLE_MCP_JSON);
  const [savingJson, setSavingJson] = useState(false);

  const applyList = useCallback(
    (nextServers: McpServer[], nextSources?: McpExternalSource[]) => {
      setServers(nextServers);
      if (nextSources) setSources(nextSources);
      useMcpCatalog.setState((prev) => ({
        servers: nextServers,
        sources: nextSources ?? prev.sources,
        loaded: true,
      }));
      const applicable = nextServers.filter((s) => matchesAgentProvider(s.agents, "tangworker"));
      const active = applicable.filter((s) => s.enabled && !s.unapproved).length;
      onCountChange?.(active + 1, applicable.length + 1);
    },
    [onCountChange],
  );

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, discovered] = await Promise.all([
        defaultMcpBackend.list(),
        defaultMcpBackend.discoverSources ? defaultMcpBackend.discoverSources() : Promise.resolve([]),
      ]);
      applyList(list, discovered);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyList]);

  useEffect(() => {
    let alive = true;
    void Promise.all([
      defaultMcpBackend.list(),
      defaultMcpBackend.discoverSources ? defaultMcpBackend.discoverSources() : Promise.resolve([]),
    ])
      .then(([list, discovered]) => {
        if (!alive) return;
        applyList(list, discovered);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [applyList]);

  const applicableServers = useMemo(
    () => servers.filter((s) => matchesAgentProvider(s.agents, "tangworker")),
    [servers],
  );

  const existingNames = useMemo(() => new Set(servers.map((s) => s.name)), [servers]);

  const handleToggleServer = async (srv: McpServer, nextEnabled: boolean) => {
    setBusyId(srv.id);
    setError(null);
    try {
      const next = await defaultMcpBackend.setEnabled(srv.id, nextEnabled);
      applyList(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const selectionKey = (sourceId: string, name: string) => `${sourceId}::${name}`;

  const toggleDiscoverItem = (sourceId: string, name: string, checked: boolean) => {
    setSelectedKeys((prev) => ({ ...prev, [selectionKey(sourceId, name)]: checked }));
  };

  const selectAllFromSource = (src: McpExternalSource) => {
    setSelectedKeys((prev) => {
      const next = { ...prev };
      for (const srv of src.servers) {
        next[selectionKey(src.id, srv.name)] = true;
      }
      return next;
    });
  };

  const selectedImports: McpImportSelection[] = useMemo(() => {
    const out: McpImportSelection[] = [];
    for (const src of sources) {
      for (const srv of src.servers) {
        if (selectedKeys[selectionKey(src.id, srv.name)]) {
          out.push({ sourceId: src.id, name: srv.name });
        }
      }
    }
    return out;
  }, [selectedKeys, sources]);

  const handleImportSelected = async () => {
    if (!defaultMcpBackend.importSelected || selectedImports.length === 0) return;
    setImportingCli(true);
    setError(null);
    try {
      const next = await defaultMcpBackend.importSelected(importScope, selectedImports, overwrite);
      applyList(next);
      setSelectedKeys({});
      notifications().notify({
        level: "info",
        title: tx("MCP servers imported"),
        body: formatMessage(tx("Imported {count} MCP server(s) into {scope} scope."), {
          count: selectedImports.length,
          scope: importScope === "workspace" ? tx("Workspace") : tx("User"),
        }),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingCli(false);
    }
  };

  const handleSaveJson = async () => {
    if (!defaultMcpBackend.saveJson || !jsonDraft.trim()) return;
    setSavingJson(true);
    setError(null);
    try {
      const next = await defaultMcpBackend.saveJson(importScope, jsonDraft, null, []);
      applyList(next);
      setJsonOpen(false);
      notifications().notify({
        level: "info",
        title: tx("MCP JSON imported"),
        body: tx("Saved MCP servers and attached them to TangWorker."),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingJson(false);
    }
  };

  if (loading) {
    return (
      <div className={styles.emptyState}>
        <Spinner size={16} />
        <span>{tx("Loading MCP servers…")}</span>
      </div>
    );
  }

  return (
    <div className={styles.root}>
      {error && <p className={styles.errorText}>{error}</p>}

      {/* 顶部工具栏：支持 stdio / Streamable HTTP / SSE，支持快捷跳转全局 MCP 页 */}
      <div className={styles.topBar}>
        <div className={styles.defaultSummary}>
          <span className={styles.summaryLabel}>{tx("Supported transports")}</span>
          <Badge>STDIO</Badge>
          <Badge>Streamable HTTP</Badge>
          <Badge>SSE</Badge>
        </div>
        <div className={styles.topActions}>
          <Button size="small" onClick={() => setJsonOpen((v) => !v)}>
            <Icon name="file-code" size={13} />
            {jsonOpen ? tx("Close JSON import") : tx("Import JSON")}
          </Button>
          <Button size="small" onClick={() => void reload()}>
            <Icon name="refresh" size={13} />
            {tx("Rescan")}
          </Button>
          <Button size="small" onClick={() => void executeAction("file.settings", MCP_PAGE)}>
            <Icon name="external-link" size={13} />
            {tx("All MCP settings")}
          </Button>
        </div>
      </div>

      {/* 粘贴 JSON 快速导入区 */}
      {jsonOpen && (
        <section className={styles.card}>
          <div className={styles.cardHeader}>
            <div className={styles.cardTitleGroup}>
              <h4 className={styles.cardTitle}>{tx("Paste MCP JSON config")}</h4>
              <span className={styles.hintText}>
                {tx("Supports mcpServers / servers / mcp formats (Claude, Cursor, OMP, OpenCode)")}
              </span>
            </div>
            <div className={styles.topActions}>
              <select
                className={styles.compactSelect}
                aria-label={tx("Target scope")}
                value={importScope}
                onChange={(e) => setImportScope(e.target.value as McpScope)}
              >
                <option value="user">{tx("User")}</option>
                {hasProject && <option value="workspace">{tx("Workspace")}</option>}
              </select>
              <Button size="small" variant="primary" onClick={() => void handleSaveJson()} disabled={savingJson}>
                {savingJson ? <Spinner size={12} /> : null}
                {tx("Import JSON")}
              </Button>
            </div>
          </div>
          <textarea
            className={styles.rawEditor}
            value={jsonDraft}
            spellCheck={false}
            onChange={(e) => setJsonDraft(e.target.value)}
          />
        </section>
      )}

      {/* 当前 TangWorker 可用的 MCP 服务清单 */}
      <section className={styles.card}>
        <div className={styles.cardHeader}>
          <div className={styles.cardTitleGroup}>
            <h4 className={styles.cardTitle}>{tx("Active MCP Servers for TangWorker")}</h4>
            <Badge>{applicableServers.length + 1}</Badge>
          </div>
          <span className={styles.hintText}>
            {tx("Built-in tangtools plus enabled User / Workspace MCP servers are connected automatically.")}
          </span>
        </div>

        <div className={styles.extList}>
          {/* 内置 tangtools 始终置顶展示 */}
          <div className={styles.extRow}>
            <div className={styles.extRowMain}>
              <div className={styles.extRowTitle}>
                <span className={styles.modelIdText}>tangtools</span>
                <Badge>{tx("Built-in")}</Badge>
                <Badge>STDIO</Badge>
              </div>
              <span className={styles.hintText}>
                {tx("IDE workspace roots, LSP diagnostics, project build, run configurations and automations.")}
              </span>
            </div>
            <Badge>{tx("First-class")}</Badge>
          </div>

          {applicableServers.length === 0 ? (
            <div className={styles.hintText}>
              {tx("No external MCP servers configured yet. Import from an existing CLI below or paste JSON.")}
            </div>
          ) : (
            applicableServers.map((srv) => (
              <div key={srv.id} className={styles.extRow}>
                <div className={styles.extRowMain}>
                  <div className={styles.extRowTitle}>
                    <span className={styles.modelIdText}>{srv.name}</span>
                    <Badge>{srv.transport.toUpperCase()}</Badge>
                    <Badge>{srv.scope === "workspace" ? tx("Workspace") : tx("User")}</Badge>
                    {srv.unapproved && <Badge>{tx("Unapproved")}</Badge>}
                  </div>
                  <span className={styles.extRowMeta}>{formatMcpEndpoint(srv)}</span>
                </div>
                <Toggle
                  checked={srv.enabled && !srv.unapproved}
                  disabled={busyId === srv.id}
                  aria-label={srv.name}
                  onChange={(next) => void handleToggleServer(srv, next)}
                />
              </div>
            ))
          )}
        </div>
      </section>

      {/* 从外部 CLI / IDE 一键发现并导入 MCP 配置 */}
      <section className={styles.card}>
        <div className={styles.cardHeader}>
          <div className={styles.cardTitleGroup}>
            <h4 className={styles.cardTitle}>{tx("Import MCP from External CLIs")}</h4>
            <Badge>{sources.reduce((acc, s) => acc + s.servers.length, 0)}</Badge>
          </div>
          <div className={styles.topActions}>
            <select
              className={styles.compactSelect}
              aria-label={tx("Target scope")}
              value={importScope}
              onChange={(e) => setImportScope(e.target.value as McpScope)}
            >
              <option value="user">{tx("User")}</option>
              {hasProject && <option value="workspace">{tx("Workspace")}</option>}
            </select>
            <Checkbox
              checked={overwrite}
              onChange={(checked) => setOverwrite(checked)}
              label={tx("Overwrite existing")}
            />
            <Button
              size="small"
              variant="primary"
              disabled={selectedImports.length === 0 || importingCli}
              onClick={() => void handleImportSelected()}
            >
              {importingCli ? <Spinner size={12} /> : <Icon name="plus" size={13} />}
              {formatMessage(tx("Import selected ({count})"), { count: selectedImports.length })}
            </Button>
          </div>
        </div>

        {sources.length === 0 ? (
          <p className={styles.hintText}>
            {tx(
              "No external MCP config files found (checked Claude Code, Codex, Cursor, Gemini CLI, Copilot CLI, OMP, Pi, OpenCode, and workspace .mcp.json).",
            )}
          </p>
        ) : (
          <div className={styles.extGroupList}>
            {sources.map((src) => (
              <div key={src.id} className={styles.discoverBox}>
                <div className={styles.discoverHead}>
                  <div className={styles.extRowMain}>
                    <span className={styles.cardTitle}>{src.label}</span>
                    <span className={styles.extRowMeta}>{src.path}</span>
                  </div>
                  <Button size="small" onClick={() => selectAllFromSource(src)}>
                    {tx("Select all")}
                  </Button>
                </div>
                <div className={styles.discoverList}>
                  {src.servers.map((srv) => {
                    const key = selectionKey(src.id, srv.name);
                    const checked = Boolean(selectedKeys[key]);
                    const already = existingNames.has(srv.name);
                    return (
                      <div key={key} className={styles.discoverRow}>
                        <div className={styles.discoverRowLeft}>
                          <Checkbox
                            checked={checked}
                            onChange={(next) => toggleDiscoverItem(src.id, srv.name, next)}
                            aria-label={srv.name}
                          />
                          <span className={styles.discoverId}>{srv.name}</span>
                          <span className={styles.capTag}>{srv.transport.toUpperCase()}</span>
                          {already && <span className={styles.capTag}>{tx("Configured")}</span>}
                        </div>
                        <span className={styles.extRowMeta}>
                          {srv.transport === "stdio"
                            ? [srv.command, ...srv.args].filter(Boolean).join(" ")
                            : (srv.url ?? "")}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

const SKILL_MODE_OPTIONS: ReadonlyArray<{ value: AgentSkillMode; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "slashOnly", label: "Slash only" },
  { value: "off", label: "Off" },
];

/** TangWorker 技能（SKILL.md）管理与本地/远端一键导入面板。 */
export function TangWorkerSkillsTab({ onCountChange }: { onCountChange?: (active: number, total: number) => void }) {
  const tx = useTx();
  const hasProject = useProject((s) => !!s.project?.root);
  const hasTrustedProject = useProject((s) => !!s.project?.root && !!s.project?.trusted);
  const [skills, setSkills] = useState<AgentSkillState[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [importingLocal, setImportingLocal] = useState(false);
  const [importScope, setImportScope] = useState<McpScope>("user");
  const [overwrite, setOverwrite] = useState(false);
  const [query, setQuery] = useState("");
  const [installOpen, setInstallOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const syncSkills = useCallback(
    (next: AgentSkillState[]) => {
      setSkills(next);
      useSkillsCatalog.setState({ skills: next, loaded: true });
      const active = next.filter((s) => s.mode !== "off").length;
      onCountChange?.(active, next.length);
    },
    [onCountChange],
  );

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await defaultSkillsBackend.list();
      syncSkills(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [syncSkills]);

  useEffect(() => {
    let alive = true;
    void defaultSkillsBackend
      .list()
      .then((list) => {
        if (!alive) return;
        syncSkills(list);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [syncSkills]);

  const handleModeChange = async (state: AgentSkillState, mode: AgentSkillMode) => {
    setBusyName(state.skill.name);
    setError(null);
    try {
      const scope: McpScope =
        hasTrustedProject && (state.origin === "workspace" || state.skill.source.endsWith("Workspace"))
          ? "workspace"
          : "user";
      const next = await defaultSkillsBackend.setMode(state.skill.name, scope, mode);
      syncSkills(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyName(null);
    }
  };

  /** 调用原生文件/目录选择器导入本地技能目录或 SKILL.md 文件。 */
  const handleImportLocal = async (directory: boolean) => {
    if (!defaultSkillsBackend.importLocal) return;
    setError(null);
    try {
      const picked = await openFileDialog({
        directory,
        multiple: false,
        title: directory ? tx("Select skill folder to import") : tx("Select SKILL.md or Markdown file to import"),
        ...(directory ? {} : { filters: [{ name: "Markdown", extensions: ["md"] }] }),
      });
      const chosen = typeof picked === "string" ? picked : Array.isArray(picked) ? picked[0] : null;
      if (!chosen) return;
      setImportingLocal(true);
      const next = await defaultSkillsBackend.importLocal(chosen, importScope, overwrite);
      syncSkills(next);
      notifications().notify({
        level: "info",
        title: tx("Skills imported"),
        body: formatMessage(tx("Imported local skill(s) into {scope} skills folder."), {
          scope: importScope === "workspace" ? tx("Workspace") : tx("User"),
        }),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingLocal(false);
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) =>
        s.skill.name.toLowerCase().includes(q) ||
        s.skill.description.toLowerCase().includes(q) ||
        s.skill.path.toLowerCase().includes(q),
    );
  }, [query, skills]);

  if (loading) {
    return (
      <div className={styles.emptyState}>
        <Spinner size={16} />
        <span>{tx("Loading skills…")}</span>
      </div>
    );
  }

  return (
    <div className={styles.root}>
      {error && <p className={styles.errorText}>{error}</p>}

      {/* 顶部导入与操作栏：本地目录导入 / SKILL.md 导入 / GitHub 远端安装 */}
      <section className={styles.card}>
        <div className={styles.cardHeader}>
          <div className={styles.cardTitleGroup}>
            <h4 className={styles.cardTitle}>{tx("Import Skills")}</h4>
            <span className={styles.hintText}>
              {tx(
                "Auto skills are indexed in TangWorker's prompt and loaded on demand; all active skills support /skill-name slash commands.",
              )}
            </span>
          </div>
          <div className={styles.topActions}>
            <select
              className={styles.compactSelect}
              aria-label={tx("Target scope")}
              value={importScope}
              onChange={(e) => setImportScope(e.target.value as McpScope)}
            >
              <option value="user">{tx("User (~/.agents/skills)")}</option>
              {hasProject && hasTrustedProject && <option value="workspace">{tx("Workspace (.agents/skills)")}</option>}
            </select>
            <Checkbox checked={overwrite} onChange={setOverwrite} label={tx("Overwrite existing")} />
          </div>
        </div>

        <div className={styles.topActions}>
          <Button size="small" variant="primary" disabled={importingLocal} onClick={() => void handleImportLocal(true)}>
            {importingLocal ? <Spinner size={12} /> : <Icon name="folder-open" size={13} />}
            {tx("Import skill folder…")}
          </Button>
          <Button size="small" disabled={importingLocal} onClick={() => void handleImportLocal(false)}>
            <Icon name="file-text" size={13} />
            {tx("Import SKILL.md file…")}
          </Button>
          <Button size="small" onClick={() => setInstallOpen(true)}>
            <Icon name="plus" size={13} />
            {tx("Install from GitHub…")}
          </Button>
          <Button size="small" onClick={() => void reload()}>
            <Icon name="refresh" size={13} />
            {tx("Rescan")}
          </Button>
          <Button size="small" onClick={() => void executeAction("file.settings", SKILLS_PAGE)}>
            <Icon name="external-link" size={13} />
            {tx("All Skills settings")}
          </Button>
        </div>
      </section>

      {/* 已发现技能列表与内联 Auto / Slash only / Off 切换 */}
      <section className={styles.card}>
        <div className={styles.cardHeader}>
          <div className={styles.cardTitleGroup}>
            <h4 className={styles.cardTitle}>{tx("Discovered Skills")}</h4>
            <Badge>{filtered.length}</Badge>
          </div>
          <input
            className={`${styles.input} ${styles.searchInput}`}
            value={query}
            placeholder={tx("Filter skills by name or path…")}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {filtered.length === 0 ? (
          <p className={styles.hintText}>
            {tx(
              "No skills found yet. Import a local SKILL.md folder or install from GitHub to enable slash commands and auto-skills.",
            )}
          </p>
        ) : (
          <div className={styles.extList}>
            {filtered.map((state) => {
              const group = SKILL_SOURCE_GROUPS[state.skill.source];
              const locked = state.origin === "trust";
              return (
                <div key={`${state.skill.source}:${state.skill.name}:${state.skill.path}`} className={styles.extRow}>
                  <div className={styles.extRowMain}>
                    <div className={styles.extRowTitle}>
                      <span className={styles.modelIdText}>/{state.skill.name}</span>
                      <Badge>{group?.label ?? state.skill.source}</Badge>
                      {locked && <Badge>{tx("Untrusted")}</Badge>}
                    </div>
                    {state.skill.description && <span className={styles.hintText}>{state.skill.description}</span>}
                    <span className={styles.extRowMeta}>{state.skill.path}</span>
                  </div>
                  <select
                    className={styles.compactSelect}
                    aria-label={state.skill.name}
                    value={state.mode}
                    disabled={locked || busyName === state.skill.name}
                    onChange={(e) => void handleModeChange(state, e.target.value as AgentSkillMode)}
                  >
                    {SKILL_MODE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {tx(opt.label)}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {installOpen && (
        <InstallSkillDialog
          backend={defaultSkillsBackend}
          hasTrustedProject={hasTrustedProject}
          onInstalled={(next) => {
            syncSkills(next);
            setInstallOpen(false);
          }}
          onClose={() => setInstallOpen(false)}
        />
      )}
    </div>
  );
}
