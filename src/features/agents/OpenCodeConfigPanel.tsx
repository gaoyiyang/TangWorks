/**
 * OpenCode 专属可视化配置面板（1:1 对齐 Codeg OpenCode 设置页）：
 * 包含 Provider 管理（连接预设 / 自定义 Provider / 启用停用 / 模型列表）、
 * 权限可视化编辑器（自动接受所有权限 / 全局默认 / 13 项工具独立权限）、
 * 行为配置与插件管理；所有改动实时同步至 `opencode.json`。
 */

import clsx from "clsx";
import { useMemo, useState } from "react";
import { useTx } from "../../platform/i18n";
import { Badge, Button, Icon, Spinner, T } from "../../ui";
import styles from "./CodegAgentSdkSettings.module.css";
import {
  OPENCODE_PRESET_PROVIDERS,
  OPENCODE_TOOL_PERMISSION_KEYS,
  addOpenCodePlugin,
  parseOpenCodeDoc,
  patchOpenCodeBehavior,
  readOpenCodeBehavior,
  readOpenCodePermissions,
  readOpenCodePlugins,
  readOpenCodeProviders,
  removeOpenCodePlugin,
  removeOpenCodeProvider,
  setOpenCodeAutoAccept,
  setOpenCodePermissionRule,
  toggleOpenCodeProviderEnabled,
  upsertOpenCodeProvider,
  type OpenCodePermissionAction,
  type OpenCodeProviderEntry,
} from "./opencodeConfig";

interface OpenCodeConfigPanelProps {
  rawConfigDraft: string;
  onChangeRawConfig: (next: string) => void;
  onSaveRawConfig: () => Promise<void> | void;
  onReloadConfig: () => void;
  saving: boolean;
}

const PERMISSION_DOCS_URL = "https://opencode.ai/v2/docs/permissions";

export function OpenCodeConfigPanel({
  rawConfigDraft,
  onChangeRawConfig,
  onSaveRawConfig,
  onReloadConfig,
  saving,
}: OpenCodeConfigPanelProps) {
  const tx = useTx();
  const doc = useMemo(() => parseOpenCodeDoc(rawConfigDraft), [rawConfigDraft]);
  const providers = useMemo(() => readOpenCodeProviders(rawConfigDraft), [rawConfigDraft]);
  const connectedPresetProviders = useMemo(() => providers.filter((p) => p.isPreset), [providers]);
  const customProviders = useMemo(() => providers.filter((p) => !p.isPreset), [providers]);
  const permissions = useMemo(() => readOpenCodePermissions(rawConfigDraft), [rawConfigDraft]);
  const behavior = useMemo(() => readOpenCodeBehavior(rawConfigDraft), [rawConfigDraft]);
  const plugins = useMemo(() => readOpenCodePlugins(rawConfigDraft), [rawConfigDraft]);

  // 连接预设 Provider 表单状态
  const [connectOpen, setConnectOpen] = useState(false);
  const [presetId, setPresetId] = useState(OPENCODE_PRESET_PROVIDERS[0]!.id);
  const [presetApiKey, setPresetApiKey] = useState("");
  const [presetBaseUrl, setPresetBaseUrl] = useState("");

  // 添加/编辑自定义 Provider 表单状态
  const [customOpen, setCustomOpen] = useState(false);
  const [customId, setCustomId] = useState("");
  const [customName, setCustomName] = useState("");
  const [customNpm, setCustomNpm] = useState("@ai-sdk/openai-compatible");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customApiKey, setCustomApiKey] = useState("");
  const [customModelsText, setCustomModelsText] = useState("");
  const [expandedCustomId, setExpandedCustomId] = useState<string | null>(null);

  // 工具权限展开 / 行为展开 / 插件输入
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [behaviorExpanded, setBehaviorExpanded] = useState(false);
  const [pluginDraft, setPluginDraft] = useState("");

  const openEditProvider = (entry: OpenCodeProviderEntry) => {
    if (entry.isPreset) {
      setPresetId(entry.id);
      setPresetApiKey(entry.apiKey);
      setPresetBaseUrl(entry.baseURL);
      setConnectOpen(true);
      setCustomOpen(false);
    } else {
      setCustomId(entry.id);
      setCustomName(entry.name);
      setCustomNpm(entry.npm || "@ai-sdk/openai-compatible");
      setCustomBaseUrl(entry.baseURL);
      setCustomApiKey(entry.apiKey);
      setCustomModelsText(entry.models.map((m) => m.id).join("\n"));
      setCustomOpen(true);
      setConnectOpen(false);
    }
  };

  const handleConnectPreset = () => {
    const preset = OPENCODE_PRESET_PROVIDERS.find((p) => p.id === presetId);
    if (!preset) return;
    const existing = providers.find((p) => p.id === preset.id);
    const next = upsertOpenCodeProvider(rawConfigDraft, {
      id: preset.id,
      name: preset.name,
      npm: preset.npm,
      baseURL: presetBaseUrl.trim() || preset.defaultBaseURL || "",
      apiKey: presetApiKey.trim(),
      enabled: existing ? existing.enabled : true,
      models:
        existing && existing.models.length > 0 ? existing.models : preset.sampleModels.map((id) => ({ id, name: id })),
      isPreset: true,
    });
    onChangeRawConfig(next);
    setConnectOpen(false);
    setPresetApiKey("");
    setPresetBaseUrl("");
  };

  const handleSaveCustomProvider = () => {
    const cleanId = customId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, "-");
    if (!cleanId) return;
    const models = customModelsText
      .split(/\r?\n|,/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((id) => ({ id, name: id }));
    const existing = providers.find((p) => p.id === cleanId);
    const next = upsertOpenCodeProvider(rawConfigDraft, {
      id: cleanId,
      name: customName.trim() || cleanId,
      npm: customNpm.trim() || "@ai-sdk/openai-compatible",
      baseURL: customBaseUrl.trim(),
      apiKey: customApiKey.trim(),
      enabled: existing ? existing.enabled : true,
      models,
      isPreset: false,
    });
    onChangeRawConfig(next);
    setCustomOpen(false);
    setCustomId("");
    setCustomName("");
    setCustomBaseUrl("");
    setCustomApiKey("");
    setCustomModelsText("");
  };

  const handleAddPlugin = () => {
    if (!pluginDraft.trim()) return;
    onChangeRawConfig(addOpenCodePlugin(rawConfigDraft, pluginDraft));
    setPluginDraft("");
  };

  const disabled = !doc.valid;

  return (
    <>
      {!doc.valid && (
        <div className={styles.errorBanner}>
          <T>
            Current opencode.json is not valid JSON. Fix it in the raw config editor below before using visual controls.
          </T>
        </div>
      )}

      {/* 1. Provider 管理卡片 */}
      <div className={styles.panelSectionCard}>
        <div className={styles.opencodeHeaderRow}>
          <div className={styles.panelSectionTitle}>
            <T>Provider Management</T>
          </div>
          <span className={styles.panelCardHint}>
            {providers.length} {tx("total")}
          </span>
        </div>

        <div className={styles.opencodeActionRow}>
          <Button
            size="small"
            variant="primary"
            disabled={disabled}
            onClick={() => {
              setConnectOpen((v) => !v);
              setCustomOpen(false);
            }}
          >
            <Icon name="plug" size={12} />
            <T>Connect Provider</T>
          </Button>
          <Button size="small" onClick={onReloadConfig}>
            <Icon name="refresh" size={12} />
            <T>Refresh catalog</T>
          </Button>
        </div>

        {/* 连接预设 Provider 内联表单 */}
        {connectOpen && (
          <div className={styles.customInstallBox}>
            <div className={styles.panelGrid}>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>
                  <T>Provider</T>
                </span>
                <select
                  className={styles.input}
                  value={presetId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setPresetId(nextId);
                    const found = OPENCODE_PRESET_PROVIDERS.find((p) => p.id === nextId);
                    setPresetBaseUrl(found?.defaultBaseURL ?? "");
                  }}
                >
                  {OPENCODE_PRESET_PROVIDERS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.id})
                    </option>
                  ))}
                </select>
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>API Key</span>
                <input
                  type="password"
                  className={styles.input}
                  value={presetApiKey}
                  placeholder="sk-..."
                  onChange={(e) => setPresetApiKey(e.target.value)}
                />
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>Base URL</span>
                <input
                  type="text"
                  className={styles.input}
                  value={presetBaseUrl}
                  placeholder="https://..."
                  onChange={(e) => setPresetBaseUrl(e.target.value)}
                />
              </label>
            </div>
            <div className={styles.saveBar}>
              <Button size="small" onClick={() => setConnectOpen(false)}>
                <T>Cancel</T>
              </Button>
              <Button size="small" variant="primary" onClick={handleConnectPreset}>
                <T>Connect</T>
              </Button>
            </div>
          </div>
        )}

        {/* 已连接的内置 Provider */}
        <div className={styles.opencodeSubheading}>
          <T>Connected Providers</T>
        </div>
        {connectedPresetProviders.length === 0 ? (
          <div className={styles.panelCardHint}>
            <T>No connected preset providers in opencode.json yet.</T>
          </div>
        ) : (
          <div className={styles.opencodeList}>
            {connectedPresetProviders.map((entry) => (
              <div key={entry.id} className={styles.opencodeProviderRow}>
                <div className={styles.opencodeProviderMeta}>
                  <span className={styles.panelCardTitle}>{entry.name}</span>
                  <span className={styles.panelCardHint}>{entry.id}</span>
                  {entry.apiKey && <Badge tone="neutral">API Key</Badge>}
                </div>
                <div className={styles.opencodeProviderControls}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={entry.enabled}
                    aria-label={entry.name}
                    className={clsx(styles.switchTrack, entry.enabled && styles.switchOn)}
                    disabled={disabled}
                    onClick={() =>
                      onChangeRawConfig(toggleOpenCodeProviderEnabled(rawConfigDraft, entry.id, !entry.enabled))
                    }
                  >
                    <span className={styles.switchThumb} />
                  </button>
                  <Button size="small" disabled={disabled} onClick={() => openEditProvider(entry)}>
                    <T>Edit</T>
                  </Button>
                  <Button
                    size="small"
                    disabled={disabled}
                    onClick={() => onChangeRawConfig(removeOpenCodeProvider(rawConfigDraft, entry.id))}
                  >
                    <T>Disconnect</T>
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 自定义 Provider 区块 */}
        <div className={styles.opencodeHeaderRow}>
          <span className={styles.opencodeSubheading}>
            <T>Custom Providers</T>
          </span>
          <Button
            size="small"
            disabled={disabled}
            onClick={() => {
              setCustomOpen((v) => !v);
              setConnectOpen(false);
            }}
          >
            <Icon name="add" size={12} />
            <T>Add Custom Provider</T>
          </Button>
        </div>
        <div className={styles.panelCardHint}>
          <T>Custom endpoints are stored under `provider` in opencode.json.</T>
        </div>

        {customOpen && (
          <div className={styles.customInstallBox}>
            <div className={styles.panelGrid}>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>Provider ID</span>
                <input
                  type="text"
                  className={styles.input}
                  value={customId}
                  placeholder="my-gateway"
                  onChange={(e) => setCustomId(e.target.value)}
                />
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>
                  <T>Display name</T>
                </span>
                <input
                  type="text"
                  className={styles.input}
                  value={customName}
                  placeholder="My Gateway"
                  onChange={(e) => setCustomName(e.target.value)}
                />
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>NPM Package</span>
                <input
                  type="text"
                  className={styles.input}
                  value={customNpm}
                  placeholder="@ai-sdk/openai-compatible"
                  onChange={(e) => setCustomNpm(e.target.value)}
                />
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>Base URL</span>
                <input
                  type="text"
                  className={styles.input}
                  value={customBaseUrl}
                  placeholder="https://api.example.com/v1"
                  onChange={(e) => setCustomBaseUrl(e.target.value)}
                />
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>API Key</span>
                <input
                  type="password"
                  className={styles.input}
                  value={customApiKey}
                  placeholder="sk-..."
                  onChange={(e) => setCustomApiKey(e.target.value)}
                />
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>
                  <T>Model IDs (one per line)</T>
                </span>
                <textarea
                  className={styles.envTextarea}
                  rows={3}
                  value={customModelsText}
                  placeholder={"qwen3-coder\ndeepseek-v3"}
                  onChange={(e) => setCustomModelsText(e.target.value)}
                />
              </label>
            </div>
            <div className={styles.saveBar}>
              <Button size="small" onClick={() => setCustomOpen(false)}>
                <T>Cancel</T>
              </Button>
              <Button size="small" variant="primary" disabled={!customId.trim()} onClick={handleSaveCustomProvider}>
                <T>Save Provider</T>
              </Button>
            </div>
          </div>
        )}

        {customProviders.length > 0 && (
          <div className={styles.opencodeList}>
            {customProviders.map((entry) => {
              const expanded = expandedCustomId === entry.id;
              return (
                <div key={entry.id} className={styles.opencodeCustomCard}>
                  <div className={styles.opencodeProviderRow}>
                    <button
                      type="button"
                      className={styles.rawConfigToggle}
                      onClick={() => setExpandedCustomId(expanded ? null : entry.id)}
                    >
                      <Icon name={expanded ? "chevron-down" : "chevron-right"} size={12} />
                      <span className={styles.panelCardTitle}>{entry.name}</span>
                      <span className={styles.panelCardHint}>models: {entry.models.length}</span>
                    </button>
                    <div className={styles.opencodeProviderControls}>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={entry.enabled}
                        aria-label={entry.name}
                        className={clsx(styles.switchTrack, entry.enabled && styles.switchOn)}
                        disabled={disabled}
                        onClick={() =>
                          onChangeRawConfig(toggleOpenCodeProviderEnabled(rawConfigDraft, entry.id, !entry.enabled))
                        }
                      >
                        <span className={styles.switchThumb} />
                      </button>
                      <Button size="small" disabled={disabled} onClick={() => openEditProvider(entry)}>
                        <T>Edit</T>
                      </Button>
                      <Button
                        size="small"
                        disabled={disabled}
                        onClick={() => onChangeRawConfig(removeOpenCodeProvider(rawConfigDraft, entry.id))}
                      >
                        <T>Delete</T>
                      </Button>
                    </div>
                  </div>
                  {expanded && (
                    <div className={styles.opencodeCustomDetail}>
                      {entry.baseURL && (
                        <div className={styles.panelCardHint}>
                          Base URL: <code>{entry.baseURL}</code>
                        </div>
                      )}
                      {entry.npm && (
                        <div className={styles.panelCardHint}>
                          Adapter: <code>{entry.npm}</code>
                        </div>
                      )}
                      {entry.models.length > 0 && (
                        <div className={styles.panelCardHint}>Models: {entry.models.map((m) => m.id).join(", ")}</div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 2. 权限可视化编辑器卡片 */}
      <div className={styles.panelSectionCard}>
        <div className={styles.opencodeHeaderRow}>
          <div className={styles.panelSectionTitle}>
            <T>Permissions</T>
          </div>
          <a href={PERMISSION_DOCS_URL} target="_blank" rel="noreferrer" className={styles.opencodeDocsLink}>
            <T>Permissions docs</T>
          </a>
        </div>
        <div className={styles.panelCardHint}>
          <T>Control which tool calls run automatically, ask for approval, or are denied.</T>
        </div>

        {/* 自动接受所有权限主开关 */}
        <div className={styles.panelCard}>
          <div className={styles.panelCardText}>
            <div className={styles.panelCardTitle}>
              <T>Auto-accept all permissions</T>
            </div>
            <div className={styles.panelCardHint}>
              <T>Automatically approve all tools including shell commands and edits outside the project.</T>
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={permissions.autoAccept}
            aria-label={tx("Auto-accept all permissions")}
            className={clsx(styles.switchTrack, permissions.autoAccept && styles.switchOn)}
            disabled={disabled}
            onClick={() => onChangeRawConfig(setOpenCodeAutoAccept(rawConfigDraft, !permissions.autoAccept))}
          >
            <span className={styles.switchThumb} />
          </button>
        </div>

        {/* 全局默认规则 * */}
        <div className={styles.opencodeProviderRow}>
          <div className={styles.panelCardText}>
            <div className={styles.panelCardTitle}>
              <T>Global default</T>
            </div>
            <div className={styles.panelCardHint}>
              <T>Fallback action for `*` when a tool has no explicit override below.</T>
            </div>
          </div>
          <select
            className={styles.opencodeMiniSelect}
            value={permissions.globalDefault}
            disabled={disabled}
            onChange={(e) =>
              onChangeRawConfig(
                setOpenCodePermissionRule(rawConfigDraft, "*", e.target.value as OpenCodePermissionAction | ""),
              )
            }
          >
            <option value="">{tx("Not configured")}</option>
            <option value="allow">{tx("Allow")}</option>
            <option value="ask">{tx("Ask")}</option>
            <option value="deny">{tx("Deny")}</option>
          </select>
        </div>

        {/* 13 项按工具独立覆盖权限（可折叠） */}
        <button type="button" className={styles.rawConfigToggle} onClick={() => setToolsExpanded((v) => !v)}>
          <Icon name={toolsExpanded ? "chevron-down" : "chevron-right"} size={12} />
          <T>Per-tool permission overrides</T>
        </button>
        {toolsExpanded && (
          <div className={styles.opencodeToolGrid}>
            {OPENCODE_TOOL_PERMISSION_KEYS.map((toolKey) => (
              <div key={toolKey} className={styles.opencodeProviderRow}>
                <code className={styles.fieldLabel}>{toolKey}</code>
                <select
                  className={styles.opencodeMiniSelect}
                  value={permissions.tools[toolKey] ?? ""}
                  disabled={disabled}
                  onChange={(e) =>
                    onChangeRawConfig(
                      setOpenCodePermissionRule(
                        rawConfigDraft,
                        toolKey,
                        e.target.value as OpenCodePermissionAction | "",
                      ),
                    )
                  }
                >
                  <option value="">{tx("Inherit global")}</option>
                  <option value="allow">{tx("Allow")}</option>
                  <option value="ask">{tx("Ask")}</option>
                  <option value="deny">{tx("Deny")}</option>
                </select>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. 行为与插件卡片 */}
      <div className={styles.panelSectionCard}>
        <button type="button" className={styles.rawConfigToggle} onClick={() => setBehaviorExpanded((v) => !v)}>
          <Icon name={behaviorExpanded ? "chevron-down" : "chevron-right"} size={12} />
          <span className={styles.panelSectionTitle}>
            <T>Behavior & Plugins</T>
          </span>
        </button>

        {behaviorExpanded && (
          <>
            <div className={styles.panelGrid}>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>
                  <T>Default agent</T>
                </span>
                <input
                  type="text"
                  className={styles.input}
                  value={behavior.defaultAgent}
                  placeholder="build / plan"
                  disabled={disabled}
                  onChange={(e) =>
                    onChangeRawConfig(patchOpenCodeBehavior(rawConfigDraft, { defaultAgent: e.target.value }))
                  }
                />
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>
                  <T>Auto update</T>
                </span>
                <select
                  className={styles.input}
                  value={behavior.autoupdate}
                  disabled={disabled}
                  onChange={(e) =>
                    onChangeRawConfig(
                      patchOpenCodeBehavior(rawConfigDraft, {
                        autoupdate: e.target.value as "" | "auto" | "notify" | "off",
                      }),
                    )
                  }
                >
                  <option value="">{tx("Not configured")}</option>
                  <option value="auto">{tx("Auto")}</option>
                  <option value="notify">{tx("Notify only")}</option>
                  <option value="off">{tx("Off")}</option>
                </select>
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>Compaction reserved tokens</span>
                <input
                  type="text"
                  className={styles.input}
                  value={behavior.compactionReserved}
                  placeholder="e.g. 20000"
                  disabled={disabled}
                  onChange={(e) =>
                    onChangeRawConfig(patchOpenCodeBehavior(rawConfigDraft, { compactionReserved: e.target.value }))
                  }
                />
              </label>
              <label className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>Tool output max lines</span>
                <input
                  type="text"
                  className={styles.input}
                  value={behavior.maxLines}
                  placeholder="e.g. 2000"
                  disabled={disabled}
                  onChange={(e) =>
                    onChangeRawConfig(patchOpenCodeBehavior(rawConfigDraft, { maxLines: e.target.value }))
                  }
                />
              </label>
            </div>

            <div className={styles.panelCard}>
              <div className={styles.panelCardText}>
                <div className={styles.panelCardTitle}>Snapshots</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={behavior.snapshots}
                aria-label="Snapshots"
                className={clsx(styles.switchTrack, behavior.snapshots && styles.switchOn)}
                disabled={disabled}
                onClick={() =>
                  onChangeRawConfig(patchOpenCodeBehavior(rawConfigDraft, { snapshots: !behavior.snapshots }))
                }
              >
                <span className={styles.switchThumb} />
              </button>
            </div>

            <div className={styles.panelCard}>
              <div className={styles.panelCardText}>
                <div className={styles.panelCardTitle}>Compaction (auto)</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={behavior.compactionAuto}
                aria-label="Compaction auto"
                className={clsx(styles.switchTrack, behavior.compactionAuto && styles.switchOn)}
                disabled={disabled}
                onClick={() =>
                  onChangeRawConfig(patchOpenCodeBehavior(rawConfigDraft, { compactionAuto: !behavior.compactionAuto }))
                }
              >
                <span className={styles.switchThumb} />
              </button>
            </div>

            <div className={styles.panelCard}>
              <div className={styles.panelCardText}>
                <div className={styles.panelCardTitle}>Experimental Todo</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={behavior.experimentalTodo}
                aria-label="Experimental Todo"
                className={clsx(styles.switchTrack, behavior.experimentalTodo && styles.switchOn)}
                disabled={disabled}
                onClick={() =>
                  onChangeRawConfig(
                    patchOpenCodeBehavior(rawConfigDraft, { experimentalTodo: !behavior.experimentalTodo }),
                  )
                }
              >
                <span className={styles.switchThumb} />
              </button>
            </div>

            {/* 插件管理 */}
            <div className={styles.opencodeSubheading}>
              <T>Plugins</T>
            </div>
            <div className={styles.opencodeActionRow}>
              <input
                type="text"
                className={styles.input}
                value={pluginDraft}
                placeholder="opencode-plugin-name or ./path/to/plugin.js"
                disabled={disabled}
                onChange={(e) => setPluginDraft(e.target.value)}
              />
              <Button size="small" disabled={disabled || !pluginDraft.trim()} onClick={handleAddPlugin}>
                <T>Add</T>
              </Button>
            </div>
            {plugins.length > 0 && (
              <div className={styles.opencodeList}>
                {plugins.map((spec) => (
                  <div key={spec} className={styles.opencodeProviderRow}>
                    <code>{spec}</code>
                    <Button
                      size="small"
                      disabled={disabled}
                      onClick={() => onChangeRawConfig(removeOpenCodePlugin(rawConfigDraft, spec))}
                    >
                      <T>Remove</T>
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {/* 底部保存 OpenCode 配置按钮 */}
      <div className={styles.saveBar}>
        <Button size="small" variant="primary" disabled={saving || disabled} onClick={() => void onSaveRawConfig()}>
          {saving && <Spinner size={12} />}
          <T>Save OpenCode Config</T>
        </Button>
      </div>
    </>
  );
}
