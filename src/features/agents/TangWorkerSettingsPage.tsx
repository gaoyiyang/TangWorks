/**
 * Settings › Agents › TangWorker 独立宽屏配置页：
 *  - 顶部三标签页：供应商与模型（40+ 厂商预设与精细模型能力）/ MCP 服务（stdio/HTTP/SSE + 一键导入）/ 技能（SKILL.md + 本地/远端导入）
 *  - 直接读写 `TANGWORKER_HOME/settings.json`，保存后自动刷新模型树与可用供应商
 */
import { useCallback, useEffect, useState } from "react";
import { commands } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call } from "@/platform/ipc";
import { Badge, Button, Icon, Spinner, Tabs } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { refreshProviderCatalog, refreshProviders } from "./store";
import { TangWorkerConfigPanel } from "./TangWorkerConfigPanel";
import { TangWorkerMcpTab, TangWorkerSkillsTab } from "./TangWorkerExtensionsTabs";
import styles from "./TangWorkerConfigPanel.module.css";

type TangWorkerTab = "providers" | "mcp" | "skills";

export function TangWorkerSettingsPage() {
  const tx = useTx();
  const [activeTab, setActiveTab] = useState<TangWorkerTab>("providers");
  const [configPath, setConfigPath] = useState("");
  const [rawDraft, setRawDraft] = useState("{}");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mcpBadge, setMcpBadge] = useState<string | null>(null);
  const [skillsBadge, setSkillsBadge] = useState<string | null>(null);

  const handleMcpCount = useCallback((active: number, total: number) => {
    setMcpBadge(`${active}/${total}`);
  }, []);

  const handleSkillsCount = useCallback((active: number, total: number) => {
    setSkillsBadge(`${active}/${total}`);
  }, []);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await call(commands.agentConfigGet("tangworker"));
      setConfigPath(res.path ?? "");
      setRawDraft(res.rawContent?.trim() ? res.rawContent : "{}\n");
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  // 首次挂载时异步拉取配置（仅在异步回调中更新状态，避免 effect 内同步 setState）
  useEffect(() => {
    let alive = true;
    void call(commands.agentConfigGet("tangworker"))
      .then((res) => {
        if (!alive) return;
        setConfigPath(res.path ?? "");
        setRawDraft(res.rawContent?.trim() ? res.rawContent : "{}\n");
        setLoadError(null);
      })
      .catch((err) => {
        if (!alive) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const handleSave = useCallback(
    async (overrideRaw?: string) => {
      const content = overrideRaw ?? rawDraft;
      setSaving(true);
      try {
        await call(commands.agentConfigSetRaw("tangworker", content));
        const refreshed = await call(commands.agentConfigGet("tangworker"));
        setConfigPath((prev) => refreshed.path || prev);
        setRawDraft(refreshed.rawContent ?? content);
        await refreshProviders();
        await refreshProviderCatalog("tangworker");
      } catch (err) {
        notifications().notify({
          level: "error",
          title: tx("Failed to save TangWorker config"),
          body: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setSaving(false);
      }
    },
    [rawDraft, tx],
  );

  return (
    <div className={styles.pageWrap}>
      {/* 独立页宽屏顶部品牌与简介栏 */}
      <header className={styles.pageHeader}>
        <div className={styles.pageHeaderMain}>
          <Icon name="agent-tangworker" size={28} />
          <div className={styles.pageHeaderText}>
            <div className={styles.pageTitleRow}>
              <h2 className={styles.pageTitle}>TangWorker</h2>
              <Badge>{tx("Built-in Engine")}</Badge>
            </div>
            <p className={styles.pageSubtitle}>
              {tx(
                "Manage model providers, API protocols, MCP connections (stdio / HTTP / SSE), and SKILL.md skills with one-click import. Built-in tangtools IDE integration is enabled automatically.",
              )}
            </p>
          </div>
        </div>

        {activeTab === "providers" && (
          <div className={styles.topActions}>
            <Button size="small" onClick={() => void loadConfig()} disabled={loading}>
              <Icon name="refresh" size={13} />
              {tx("Reload")}
            </Button>
            <Button size="small" onClick={() => setRawOpen((v) => !v)}>
              <Icon name="file-code" size={13} />
              {rawOpen ? tx("Hide raw JSON") : tx("Raw JSON")}
            </Button>
          </div>
        )}
      </header>

      {/* 分栏标签：供应商与模型 | MCP 服务 | 技能 */}
      <div className={styles.pageTabs}>
        <Tabs
          variant="compact"
          aria-label={tx("TangWorker configuration sections")}
          activeId={activeTab}
          onSelect={(id) => setActiveTab(id as TangWorkerTab)}
          items={[
            {
              id: "providers",
              label: tx("Providers & Models"),
              text: tx("Providers & Models"),
            },
            {
              id: "mcp",
              label: tx("MCP Servers"),
              text: tx("MCP Servers"),
              ...(mcpBadge ? { trailing: <Badge>{mcpBadge}</Badge> } : {}),
            },
            {
              id: "skills",
              label: tx("Skills"),
              text: tx("Skills"),
              ...(skillsBadge ? { trailing: <Badge>{skillsBadge}</Badge> } : {}),
            },
          ]}
        />
      </div>

      {activeTab === "providers" && (
        <>
          {loadError && <p className={styles.errorText}>{loadError}</p>}

          {loading ? (
            <div className={styles.emptyState}>
              <Spinner size={16} />
              <span>{tx("Loading TangWorker configuration…")}</span>
            </div>
          ) : (
            <>
              <TangWorkerConfigPanel
                rawConfigDraft={rawDraft}
                onChangeRawConfig={setRawDraft}
                onSaveRawConfig={handleSave}
                saving={saving}
              />

              {rawOpen && (
                <section className={styles.card}>
                  <div className={styles.cardHeader}>
                    <div className={styles.cardTitleGroup}>
                      <h4 className={styles.cardTitle}>{tx("Raw settings.json")}</h4>
                      {configPath && <span className={styles.hintText}>{configPath}</span>}
                    </div>
                    <Button size="small" variant="primary" onClick={() => void handleSave()} disabled={saving}>
                      {saving ? <Spinner size={12} /> : null}
                      {tx("Save JSON")}
                    </Button>
                  </div>
                  <textarea
                    className={styles.rawEditor}
                    value={rawDraft}
                    spellCheck={false}
                    onChange={(e) => setRawDraft(e.target.value)}
                  />
                </section>
              )}
            </>
          )}
        </>
      )}

      {activeTab === "mcp" && <TangWorkerMcpTab onCountChange={handleMcpCount} />}
      {activeTab === "skills" && <TangWorkerSkillsTab onCountChange={handleSkillsCount} />}
    </div>
  );
}
