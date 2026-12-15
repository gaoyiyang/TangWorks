/**
 * TangWorker 内置引擎可视化供应商与模型能力配置面板：
 *  - 左侧：清晰简洁的「已配置供应商列表」，可按供应商启停、切换、删除或一键新增（内置预设 / 自定义厂商）
 *  - 右侧：当前选中供应商的连接设置（接口方式、Base URL、API Key）与「模型能力列表」
 *  - 上游模型探查（`/models`）自动解析上下文长度、图像/视频输入与思考能力，支持搜索勾选并按模型细调
 */

import { useMemo, useState } from "react";
import { commands } from "../../bindings";
import { useTx } from "../../platform/i18n";
import { call, nextRequestId } from "../../platform/ipc";
import { Badge, Button, Icon, Spinner } from "../../ui";
import styles from "./TangWorkerConfigPanel.module.css";
import {
  TANGWORKER_API_OPTIONS,
  TANGWORKER_CONTEXT_PRESETS,
  TANGWORKER_PRESET_PROVIDERS,
  TANGWORKER_PROVIDER_CATEGORIES,
  TANGWORKER_THINKING_OPTIONS,
  buildModelDiscoveryHttpRequest,
  formatContextWindow,
  inferModelCapabilities,
  parseDiscoveredModels,
  patchTangWorkerDefaults,
  readTangWorkerDefaults,
  readTangWorkerProviders,
  removeTangWorkerProvider,
  upsertTangWorkerProvider,
  type TangWorkerModelConfig,
  type TangWorkerProviderApi,
  type TangWorkerProviderEntry,
  type TangWorkerThinkingLevel,
} from "./tangworkerConfig";

interface TangWorkerConfigPanelProps {
  rawConfigDraft: string;
  onChangeRawConfig: (next: string) => void;
  onSaveRawConfig: (overrideRaw?: string) => Promise<void> | void;
  saving: boolean;
}

export function TangWorkerConfigPanel({
  rawConfigDraft,
  onChangeRawConfig,
  onSaveRawConfig,
  saving,
}: TangWorkerConfigPanelProps) {
  const tx = useTx();
  const providers = useMemo(() => readTangWorkerProviders(rawConfigDraft), [rawConfigDraft]);
  const defaults = useMemo(() => readTangWorkerDefaults(rawConfigDraft), [rawConfigDraft]);

  // 当前在右侧编辑的供应商 ID；若为 "__new_custom__" 表示正在新建自定义厂商
  const [selectedId, setSelectedId] = useState<string>(() => providers[0]?.id ?? "");
  const [creatingCustom, setCreatingCustom] = useState(false);

  // 右侧表单草稿（连接字段 + 模型列表）
  const [draftId, setDraftId] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftApi, setDraftApi] = useState<TangWorkerProviderApi>("openai-completions");
  const [draftBaseUrl, setDraftBaseUrl] = useState("");
  const [draftApiKey, setDraftApiKey] = useState("");
  const [draftEnabled, setDraftEnabled] = useState(true);
  const [showKey, setShowKey] = useState(false);
  const [manualModelInput, setManualModelInput] = useState("");
  const [connectionDirty, setConnectionDirty] = useState(false);

  // 上游 `/models` 探查状态
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<TangWorkerModelConfig[]>([]);
  const [discoverFilter, setDiscoverFilter] = useState("");
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  const selectedProvider = useMemo(
    () => (creatingCustom ? null : (providers.find((p) => p.id === selectedId) ?? providers[0] ?? null)),
    [creatingCustom, providers, selectedId],
  );

  // 根据选中供应商及远端配置快照签名在渲染期同步草稿，避免 effect 内同步 setState
  const providerSyncKey = creatingCustom
    ? "__creating__"
    : selectedProvider
      ? `${selectedProvider.id}|${selectedProvider.name}|${selectedProvider.api}|${selectedProvider.baseUrl}|${selectedProvider.apiKey}|${selectedProvider.enabled}`
      : "__empty__";
  const [lastSyncedKey, setLastSyncedKey] = useState<string>("");

  if (providerSyncKey !== lastSyncedKey) {
    setLastSyncedKey(providerSyncKey);
    if (!creatingCustom) {
      if (!selectedProvider) {
        if (selectedId !== "") setSelectedId("");
      } else {
        if (selectedProvider.id !== selectedId) setSelectedId(selectedProvider.id);
        setDraftId(selectedProvider.id);
        setDraftName(selectedProvider.name);
        setDraftApi(selectedProvider.api);
        setDraftBaseUrl(selectedProvider.baseUrl);
        setDraftApiKey(selectedProvider.apiKey);
        setDraftEnabled(selectedProvider.enabled);
        setConnectionDirty(false);
        setDiscovered([]);
        setDiscoverFilter("");
        setDiscoverError(null);
      }
    }
  }

  const applyAndSave = (nextRaw: string) => {
    onChangeRawConfig(nextRaw);
    void onSaveRawConfig(nextRaw);
  };

  /** 一键添加内置厂商预设并立即切换到该厂商 */
  const handleAddPresetProvider = (presetId: string) => {
    if (!presetId) return;
    const preset = TANGWORKER_PRESET_PROVIDERS.find((p) => p.id === presetId);
    if (!preset) return;
    const existing = providers.find((p) => p.id === preset.id);
    setCreatingCustom(false);
    if (existing) {
      setSelectedId(existing.id);
      return;
    }
    const nextRaw = upsertTangWorkerProvider(rawConfigDraft, {
      id: preset.id,
      name: preset.name,
      api: preset.api,
      baseUrl: preset.baseUrl,
      enabled: true,
      models: preset.suggestedModels.map((id) => inferModelCapabilities(id)),
    });
    applyAndSave(nextRaw);
    setSelectedId(preset.id);
  };

  /** 进入自定义厂商创建表单 */
  const handleStartCustomProvider = () => {
    setCreatingCustom(true);
    setDraftId("");
    setDraftName("");
    setDraftApi("openai-completions");
    setDraftBaseUrl("");
    setDraftApiKey("");
    setDraftEnabled(true);
    setConnectionDirty(true);
    setDiscovered([]);
    setDiscoverError(null);
  };

  /** 保存当前供应商连接信息（新建或更新） */
  const handleSaveConnection = () => {
    const cleanId = draftId.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
    if (!cleanId) return;
    const nextModels = creatingCustom ? [] : (selectedProvider?.models ?? []);
    const nextRaw = upsertTangWorkerProvider(rawConfigDraft, {
      id: cleanId,
      name: draftName.trim() || cleanId,
      api: draftApi,
      baseUrl: draftBaseUrl.trim(),
      apiKey: draftApiKey.trim(),
      enabled: draftEnabled,
      models: nextModels,
    });
    applyAndSave(nextRaw);
    setCreatingCustom(false);
    setSelectedId(cleanId);
    setConnectionDirty(false);
  };

  /** 直接更新当前供应商的模型列表并立即保存 */
  const saveProviderModels = (provider: TangWorkerProviderEntry, nextModels: TangWorkerModelConfig[]) => {
    const nextRaw = upsertTangWorkerProvider(rawConfigDraft, {
      id: provider.id,
      name: draftName.trim() || provider.name,
      api: draftApi,
      baseUrl: draftBaseUrl.trim() || provider.baseUrl,
      apiKey: draftApiKey.trim() || provider.apiKey,
      enabled: draftEnabled,
      models: nextModels,
    });
    applyAndSave(nextRaw);
  };

  const handleToggleProviderEnabled = (provider: TangWorkerProviderEntry, enabled: boolean) => {
    const nextRaw = upsertTangWorkerProvider(rawConfigDraft, {
      id: provider.id,
      name: provider.name,
      api: provider.api,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      enabled,
      models: provider.models,
    });
    applyAndSave(nextRaw);
    if (selectedProvider?.id === provider.id) setDraftEnabled(enabled);
  };

  const handleRemoveProvider = (providerId: string) => {
    const nextRaw = removeTangWorkerProvider(rawConfigDraft, providerId);
    applyAndSave(nextRaw);
    if (selectedId === providerId) {
      const remaining = providers.filter((p) => p.id !== providerId);
      setSelectedId(remaining[0]?.id ?? "");
    }
  };

  const handleAddManualModels = () => {
    if (!selectedProvider) return;
    const ids = manualModelInput
      .split(/[\n,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) return;
    const existingIds = new Set(selectedProvider.models.map((m) => m.id));
    const added = ids.filter((id) => !existingIds.has(id)).map((id) => inferModelCapabilities(id));
    if (added.length > 0) {
      saveProviderModels(selectedProvider, [...selectedProvider.models, ...added]);
    }
    setManualModelInput("");
  };

  const handlePatchModel = (modelId: string, patch: Partial<TangWorkerModelConfig>) => {
    if (!selectedProvider) return;
    const nextModels = selectedProvider.models.map((m) => (m.id === modelId ? { ...m, ...patch } : m));
    saveProviderModels(selectedProvider, nextModels);
  };

  const handleDeleteModel = (modelId: string) => {
    if (!selectedProvider) return;
    const nextModels = selectedProvider.models.filter((m) => m.id !== modelId);
    saveProviderModels(selectedProvider, nextModels);
  };

  const handleSetDefaultModel = (providerId: string, model: TangWorkerModelConfig) => {
    const nextRaw = patchTangWorkerDefaults(rawConfigDraft, {
      defaultProvider: providerId,
      defaultModel: `${providerId}/${model.id}`,
      defaultThinkingLevel: model.reasoning ? model.thinkingLevel : "off",
    });
    applyAndSave(nextRaw);
  };

  /** 调用后端 HTTP 探查上游 `/models` 并自动提取上下文、图像/视频、思考能力 */
  const handleDiscoverModels = async () => {
    const effectiveBaseUrl = draftBaseUrl.trim();
    if (!effectiveBaseUrl) {
      setDiscoverError(tx("Please enter a Base URL first"));
      return;
    }
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const httpText = buildModelDiscoveryHttpRequest(effectiveBaseUrl, draftApi, draftApiKey);
      const exchange = await call(commands.httpExecute(nextRequestId(), null, httpText, 0, null));
      const resp = exchange.response;
      if (!resp) {
        setDiscoverError(tx("No response received from provider endpoint"));
        return;
      }
      if (resp.status >= 400) {
        setDiscoverError(`HTTP ${resp.status} ${resp.statusText}`);
        return;
      }
      const found = parseDiscoveredModels(resp.body ?? "", draftApi);
      if (found.length === 0) {
        setDiscoverError(tx("Endpoint responded successfully, but no models were parsed"));
        return;
      }
      setDiscovered(found);
    } catch (err) {
      setDiscoverError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiscovering(false);
    }
  };

  const handleToggleDiscoveredModel = (item: TangWorkerModelConfig) => {
    if (!selectedProvider) return;
    const exists = selectedProvider.models.some((m) => m.id === item.id);
    const nextModels = exists
      ? selectedProvider.models.filter((m) => m.id !== item.id)
      : [...selectedProvider.models, item];
    saveProviderModels(selectedProvider, nextModels);
  };

  const filteredDiscovered = useMemo(() => {
    const q = discoverFilter.trim().toLowerCase();
    return q ? discovered.filter((m) => m.id.toLowerCase().includes(q)) : discovered;
  }, [discovered, discoverFilter]);

  const unaddedPresets = useMemo(() => {
    const added = new Set(providers.map((p) => p.id));
    return TANGWORKER_PRESET_PROVIDERS.filter((p) => !added.has(p.id));
  }, [providers]);

  const apiShortLabel = (api: TangWorkerProviderApi) =>
    TANGWORKER_API_OPTIONS.find((o) => o.value === api)?.shortLabel ?? api;

  return (
    <div className={styles.root}>
      {/* 顶部栏：当前默认模型摘要 + 一键添加内置/自定义供应商 */}
      <div className={styles.topBar}>
        <div className={styles.defaultSummary}>
          <span className={styles.summaryLabel}>{tx("Default model")}</span>
          <span className={styles.summaryValue}>{defaults.defaultModel || tx("Not set")}</span>
          {defaults.defaultThinkingLevel && <Badge>{tx`Thinking: ${defaults.defaultThinkingLevel}`}</Badge>}
        </div>

        <div className={styles.topActions}>
          <select
            className={styles.presetAddSelect}
            aria-label={tx("Add built-in provider")}
            value=""
            onChange={(e) => handleAddPresetProvider(e.target.value)}
          >
            <option value="">{tx("+ Add built-in provider…")}</option>
            {TANGWORKER_PROVIDER_CATEGORIES.map((cat) => {
              const items = unaddedPresets.filter((p) => p.group === cat.id);
              if (items.length === 0) return null;
              return (
                <optgroup key={cat.id} label={tx(cat.label)}>
                  {items.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </optgroup>
              );
            })}
          </select>
          <Button size="small" onClick={handleStartCustomProvider}>
            <Icon name="add" size={13} />
            {tx("Custom provider")}
          </Button>
        </div>
      </div>

      {/* 空态引导 */}
      {providers.length === 0 && !creatingCustom ? (
        <div className={styles.emptyState}>
          <span>
            {tx("No providers configured yet. Add a built-in or custom provider to manage models by provider.")}
          </span>
          <div className={styles.topActions}>
            <Button size="small" variant="primary" onClick={() => handleAddPresetProvider("deepseek")}>
              {tx("Add DeepSeek")}
            </Button>
            <Button size="small" onClick={() => handleAddPresetProvider("openai")}>
              {tx("Add OpenAI")}
            </Button>
            <Button size="small" onClick={handleStartCustomProvider}>
              {tx("Add custom provider")}
            </Button>
          </div>
        </div>
      ) : (
        <div className={providers.length === 0 && creatingCustom ? styles.splitSingle : styles.split}>
          {/* 左栏：已配置的供应商清单（树结构根节点；尚无供应商且处于首次新建态时隐藏空侧栏） */}
          {!(providers.length === 0 && creatingCustom) && (
            <aside className={styles.sidebar} aria-label={tx("Configured providers")}>
              <div className={styles.sidebarTitle}>
                <span>{tx("Providers")}</span>
                <span>{providers.length}</span>
              </div>
              {providers.map((p) => {
                const active = !creatingCustom && selectedProvider?.id === p.id;
                const enabledCount = p.models.filter((m) => m.enabled).length;
                return (
                  <div
                    key={p.id}
                    className={`${styles.providerItem} ${active ? styles.providerItemActive : ""} ${!p.enabled ? styles.providerItemDisabled : ""}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setCreatingCustom(false);
                      setSelectedId(p.id);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setCreatingCustom(false);
                        setSelectedId(p.id);
                      }
                    }}
                  >
                    <div className={styles.providerItemMain}>
                      <span className={styles.providerItemName}>{p.name}</span>
                      <span className={styles.providerItemMeta}>
                        {p.enabled ? `${apiShortLabel(p.api)} · ${enabledCount}/${p.models.length}` : tx("Disabled")}
                      </span>
                    </div>
                    <label
                      className={styles.providerToggle}
                      title={p.enabled ? tx("Disable provider") : tx("Enable provider")}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        checked={p.enabled}
                        onChange={(e) => handleToggleProviderEnabled(p, e.target.checked)}
                      />
                    </label>
                  </div>
                );
              })}
            </aside>
          )}

          {/* 右栏：供应商连接参数 + 模型能力精细化管理 */}
          <div className={styles.detail}>
            {/* 1. 供应商连接配置 */}
            <section className={styles.card}>
              <div className={styles.cardHeader}>
                <div className={styles.cardTitleGroup}>
                  <h4 className={styles.cardTitle}>
                    {creatingCustom ? tx("New custom provider") : (selectedProvider?.name ?? "")}
                  </h4>
                  {!creatingCustom && selectedProvider && <Badge>{selectedProvider.id}</Badge>}
                </div>
                <div className={styles.topActions}>
                  {creatingCustom ? (
                    <Button size="small" onClick={() => setCreatingCustom(false)}>
                      {tx("Cancel")}
                    </Button>
                  ) : (
                    selectedProvider && (
                      <Button size="small" onClick={() => handleRemoveProvider(selectedProvider.id)} disabled={saving}>
                        <Icon name="delete" size={13} />
                        {tx("Remove")}
                      </Button>
                    )
                  )}
                  <Button
                    size="small"
                    variant="primary"
                    onClick={handleSaveConnection}
                    disabled={saving || !draftId.trim() || (!connectionDirty && !creatingCustom)}
                  >
                    {saving ? <Spinner size={12} /> : null}
                    {creatingCustom ? tx("Create provider") : tx("Save connection")}
                  </Button>
                </div>
              </div>

              <div className={styles.formGrid}>
                {creatingCustom && (
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>{tx("Provider ID")}</span>
                    <input
                      className={styles.input}
                      value={draftId}
                      placeholder="e.g. my-gateway"
                      onChange={(e) => {
                        setDraftId(e.target.value);
                        setConnectionDirty(true);
                      }}
                    />
                  </label>
                )}

                <label className={styles.field}>
                  <span className={styles.fieldLabel}>{tx("Display name")}</span>
                  <input
                    className={styles.input}
                    value={draftName}
                    placeholder={tx("Provider display name")}
                    onChange={(e) => {
                      setDraftName(e.target.value);
                      setConnectionDirty(true);
                    }}
                  />
                </label>

                <label className={`${styles.field} ${creatingCustom ? styles.fieldFull : ""}`}>
                  <span className={styles.fieldLabel}>{tx("API protocol")}</span>
                  <select
                    className={styles.select}
                    value={draftApi}
                    onChange={(e) => {
                      setDraftApi(e.target.value as TangWorkerProviderApi);
                      setConnectionDirty(true);
                    }}
                  >
                    {TANGWORKER_API_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className={`${styles.field} ${styles.fieldFull}`}>
                  <span className={styles.fieldLabel}>{tx("Base URL")}</span>
                  <input
                    className={styles.input}
                    value={draftBaseUrl}
                    placeholder="https://api.example.com/v1"
                    onChange={(e) => {
                      setDraftBaseUrl(e.target.value);
                      setConnectionDirty(true);
                    }}
                  />
                </label>

                <label className={`${styles.field} ${styles.fieldFull}`}>
                  <span className={styles.fieldLabel}>{tx("API Key")}</span>
                  <div className={styles.keyRow}>
                    <input
                      className={styles.input}
                      type={showKey ? "text" : "password"}
                      value={draftApiKey}
                      placeholder={tx("Leave blank to keep stored key in auth.json")}
                      onChange={(e) => {
                        setDraftApiKey(e.target.value);
                        setConnectionDirty(true);
                      }}
                    />
                    <Button size="small" onClick={() => setShowKey((v) => !v)}>
                      {showKey ? tx("Hide") : tx("Show")}
                    </Button>
                  </div>
                </label>
              </div>
            </section>

            {/* 2. 当前供应商模型能力列表 */}
            {!creatingCustom && selectedProvider && (
              <section className={styles.card}>
                <div className={styles.cardHeader}>
                  <div className={styles.cardTitleGroup}>
                    <h4 className={styles.cardTitle}>{tx("Models & capabilities")}</h4>
                    <Badge>{selectedProvider.models.length}</Badge>
                  </div>
                  <Button
                    size="small"
                    onClick={() => void handleDiscoverModels()}
                    disabled={discovering || !draftBaseUrl.trim()}
                  >
                    {discovering ? <Spinner size={12} /> : <Icon name="refresh" size={13} />}
                    {tx("Discover upstream models")}
                  </Button>
                </div>

                {/* 手动添加模型输入 */}
                <div className={styles.inlineAddRow}>
                  <input
                    className={`${styles.input} ${styles.inlineAddInput}`}
                    value={manualModelInput}
                    placeholder={tx("Add model IDs manually (comma-separated)")}
                    onChange={(e) => setManualModelInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddManualModels();
                      }
                    }}
                  />
                  <Button size="small" onClick={handleAddManualModels} disabled={!manualModelInput.trim()}>
                    <Icon name="add" size={13} />
                    {tx("Add model")}
                  </Button>
                </div>

                {discoverError && <p className={styles.errorText}>{discoverError}</p>}

                {/* 上游探查结果精简选择区（自动显示探查到的图像/视频/上下文/思考能力） */}
                {discovered.length > 0 && (
                  <div className={styles.discoverBox}>
                    <div className={styles.discoverHead}>
                      <span className={styles.hintText}>
                        {tx`Discovered ${discovered.length} models from upstream — check to add with parsed capabilities:`}
                      </span>
                      <div className={styles.topActions}>
                        <input
                          className={styles.ctxInput}
                          style={{ width: 150 }}
                          value={discoverFilter}
                          placeholder={tx("Filter models…")}
                          onChange={(e) => setDiscoverFilter(e.target.value)}
                        />
                        <Button size="small" onClick={() => setDiscovered([])}>
                          {tx("Close")}
                        </Button>
                      </div>
                    </div>
                    <div className={styles.discoverList}>
                      {filteredDiscovered.slice(0, 120).map((item) => {
                        const checked = selectedProvider.models.some((m) => m.id === item.id);
                        return (
                          <label key={item.id} className={styles.discoverRow}>
                            <span className={styles.discoverRowLeft}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => handleToggleDiscoveredModel(item)}
                              />
                              <span className={styles.discoverId} title={item.id}>
                                {item.id}
                              </span>
                            </span>
                            <span className={styles.discoverCaps}>
                              <span className={styles.capTag}>{formatContextWindow(item.contextWindow)}</span>
                              {item.imageInput && <span className={styles.capTag}>{tx("Image")}</span>}
                              {item.videoInput && <span className={styles.capTag}>{tx("Video")}</span>}
                              {item.reasoning && <span className={styles.capTag}>{tx("Think")}</span>}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 已配置模型清单（每个模型独立配置 图像 / 视频 / 上下文长度 / 思考强度） */}
                {selectedProvider.models.length === 0 ? (
                  <p className={styles.hintText}>
                    {tx("No models added for this provider yet. Discover from upstream or add a model ID above.")}
                  </p>
                ) : (
                  <div className={styles.modelList}>
                    {selectedProvider.models.map((m) => {
                      const fullId = `${selectedProvider.id}/${m.id}`;
                      const isDefault = defaults.defaultModel === fullId;
                      const isPresetCtx = TANGWORKER_CONTEXT_PRESETS.some((p) => p.value === m.contextWindow);
                      const activeLevels: TangWorkerThinkingLevel[] =
                        m.thinkingLevels.length > 0 ? m.thinkingLevels : ["low", "medium", "high"];
                      const toggleThinkingTier = (tier: TangWorkerThinkingLevel) => {
                        const has = activeLevels.includes(tier);
                        // 至少保留一个可用挡位，避免开启思考后选择器为空
                        if (has && activeLevels.length <= 1) return;
                        const nextSet = new Set(activeLevels);
                        if (has) nextSet.delete(tier);
                        else nextSet.add(tier);
                        const nextLevels = TANGWORKER_THINKING_OPTIONS.map((o) => o.value).filter((v) =>
                          nextSet.has(v),
                        );
                        const nextDefault = nextLevels.includes(m.thinkingLevel)
                          ? m.thinkingLevel
                          : (nextLevels[0] ?? "medium");
                        handlePatchModel(m.id, {
                          thinkingLevels: nextLevels,
                          thinkingLevel: nextDefault,
                        });
                      };
                      return (
                        <div key={m.id} className={`${styles.modelRow} ${!m.enabled ? styles.modelRowDisabled : ""}`}>
                          <div className={styles.modelRowMain}>
                            <div className={styles.modelIdentity}>
                              <input
                                type="checkbox"
                                checked={m.enabled}
                                aria-label={tx`Enable ${m.id}`}
                                onChange={(e) => handlePatchModel(m.id, { enabled: e.target.checked })}
                              />
                              <span className={styles.modelIdText} title={m.id}>
                                {m.id}
                              </span>
                            </div>

                            <div className={styles.modelCaps}>
                              {/* 图像输入能力开关 */}
                              <button
                                type="button"
                                className={`${styles.capToggle} ${m.imageInput ? styles.capToggleOn : ""}`}
                                aria-pressed={m.imageInput}
                                title={tx("Image input support")}
                                onClick={() => handlePatchModel(m.id, { imageInput: !m.imageInput })}
                              >
                                {tx("Image")}
                              </button>

                              {/* 视频输入能力开关 */}
                              <button
                                type="button"
                                className={`${styles.capToggle} ${m.videoInput ? styles.capToggleOn : ""}`}
                                aria-pressed={m.videoInput}
                                title={tx("Video input support")}
                                onClick={() => handlePatchModel(m.id, { videoInput: !m.videoInput })}
                              >
                                {tx("Video")}
                              </button>

                              {/* 思考支持开关 */}
                              <button
                                type="button"
                                className={`${styles.capToggle} ${m.reasoning ? styles.capToggleOn : ""}`}
                                aria-pressed={m.reasoning}
                                title={tx("Reasoning / thinking support")}
                                onClick={() => {
                                  const nextOn = !m.reasoning;
                                  const nextLevels = nextOn
                                    ? m.thinkingLevels.length > 0
                                      ? m.thinkingLevels
                                      : (["low", "medium", "high"] as TangWorkerThinkingLevel[])
                                    : [];
                                  const nextDefault = nextOn
                                    ? nextLevels.includes(m.thinkingLevel)
                                      ? m.thinkingLevel
                                      : (nextLevels[0] ?? "medium")
                                    : "off";
                                  handlePatchModel(m.id, {
                                    reasoning: nextOn,
                                    thinkingLevels: nextLevels,
                                    thinkingLevel: nextDefault,
                                  });
                                }}
                              >
                                {tx("Think")}
                              </button>

                              {/* 上下文窗口长度 */}
                              <select
                                className={styles.compactSelect}
                                aria-label={tx`Context window for ${m.id}`}
                                value={isPresetCtx ? String(m.contextWindow) : "custom"}
                                onChange={(e) => {
                                  if (e.target.value === "custom") return;
                                  handlePatchModel(m.id, { contextWindow: Number(e.target.value) });
                                }}
                              >
                                {TANGWORKER_CONTEXT_PRESETS.map((p) => (
                                  <option key={p.value} value={String(p.value)}>
                                    {p.label}
                                  </option>
                                ))}
                                {!isPresetCtx && <option value="custom">{formatContextWindow(m.contextWindow)}</option>}
                              </select>

                              {/* 设为默认模型 */}
                              <button
                                type="button"
                                className={`${styles.defaultBtn} ${isDefault ? styles.defaultBtnActive : ""}`}
                                disabled={!selectedProvider.enabled || !m.enabled}
                                onClick={() => handleSetDefaultModel(selectedProvider.id, m)}
                              >
                                {isDefault ? tx("Default") : tx("Set default")}
                              </button>

                              {/* 删除模型 */}
                              <button
                                type="button"
                                className={styles.iconBtn}
                                aria-label={tx`Remove ${m.id}`}
                                title={tx("Remove model")}
                                onClick={() => handleDeleteModel(m.id)}
                              >
                                <Icon name="close" size={12} />
                              </button>
                            </div>
                          </div>

                          {/* 思考挡位多选与默认挡位配置（勾选哪些挡位，会话选择器中就只提供这些挡位） */}
                          {m.reasoning && (
                            <div className={styles.modelThinkingRow}>
                              <span className={styles.thinkingRowLabel}>{tx("Thinking tiers")}</span>
                              <div
                                className={styles.thinkingTierGroup}
                                role="group"
                                aria-label={tx`Thinking tiers for ${m.id}`}
                              >
                                {TANGWORKER_THINKING_OPTIONS.map((opt) => {
                                  const selected = activeLevels.includes(opt.value);
                                  return (
                                    <button
                                      key={opt.value}
                                      type="button"
                                      className={`${styles.tierPill} ${selected ? styles.tierPillOn : ""}`}
                                      aria-pressed={selected}
                                      onClick={() => toggleThinkingTier(opt.value)}
                                    >
                                      {opt.label}
                                    </button>
                                  );
                                })}
                              </div>
                              <label className={styles.thinkingDefaultWrap}>
                                <span className={styles.thinkingRowLabel}>{tx("Default")}</span>
                                <select
                                  className={styles.compactSelect}
                                  aria-label={tx`Thinking level for ${m.id}`}
                                  value={activeLevels.includes(m.thinkingLevel) ? m.thinkingLevel : activeLevels[0]}
                                  onChange={(e) =>
                                    handlePatchModel(m.id, {
                                      thinkingLevel: e.target.value as TangWorkerThinkingLevel,
                                    })
                                  }
                                >
                                  {activeLevels.map((lvl) => (
                                    <option key={lvl} value={lvl}>
                                      {lvl}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
