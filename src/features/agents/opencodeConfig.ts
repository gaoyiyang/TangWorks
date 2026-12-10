/**
 * OpenCode (`opencode.json`) 纯函数配置读写工具：
 * 覆盖 Provider 管理（已连接 / 自定义 / 停用列表）、权限规则、行为配置与插件列表，
 * 并在所有修改中保留用户原有未触碰的 JSON 字段。
 */

export type OpenCodePermissionAction = "allow" | "ask" | "deny";

export interface OpenCodeProviderModel {
  id: string;
  name: string;
}

export interface OpenCodeProviderEntry {
  id: string;
  name: string;
  npm: string;
  baseURL: string;
  apiKey: string;
  enabled: boolean;
  models: OpenCodeProviderModel[];
  isPreset: boolean;
}

export interface OpenCodePresetProvider {
  id: string;
  name: string;
  npm: string;
  defaultBaseURL?: string;
  envKey: string;
  sampleModels: string[];
}

/** 常用 OpenCode 内置/主流 Provider 预设目录 */
export const OPENCODE_PRESET_PROVIDERS: readonly OpenCodePresetProvider[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    npm: "@ai-sdk/anthropic",
    envKey: "ANTHROPIC_API_KEY",
    sampleModels: ["claude-sonnet-4-5", "claude-opus-4-1"],
  },
  {
    id: "openai",
    name: "OpenAI",
    npm: "@ai-sdk/openai",
    envKey: "OPENAI_API_KEY",
    sampleModels: ["gpt-5", "o3", "gpt-4.1"],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    npm: "@ai-sdk/openai-compatible",
    defaultBaseURL: "https://openrouter.ai/api/v1",
    envKey: "OPENROUTER_API_KEY",
    sampleModels: ["anthropic/claude-sonnet-4.5", "openai/gpt-5"],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    npm: "@ai-sdk/openai-compatible",
    defaultBaseURL: "https://api.deepseek.com/v1",
    envKey: "DEEPSEEK_API_KEY",
    sampleModels: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "google",
    name: "Google Gemini",
    npm: "@ai-sdk/google",
    envKey: "GOOGLE_GENERATIVE_AI_API_KEY",
    sampleModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "ollama",
    name: "Ollama (Local)",
    npm: "@ai-sdk/openai-compatible",
    defaultBaseURL: "http://127.0.0.1:11434/v1",
    envKey: "OLLAMA_API_KEY",
    sampleModels: ["qwen3-coder:30b", "deepseek-r1:14b"],
  },
  {
    id: "xai",
    name: "xAI (Grok)",
    npm: "@ai-sdk/xai",
    envKey: "XAI_API_KEY",
    sampleModels: ["grok-4", "grok-3-mini"],
  },
  {
    id: "moonshot",
    name: "Moonshot (Kimi)",
    npm: "@ai-sdk/openai-compatible",
    defaultBaseURL: "https://api.moonshot.cn/v1",
    envKey: "MOONSHOT_API_KEY",
    sampleModels: ["kimi-k2-thinking", "moonshot-v1-128k"],
  },
];

const PRESET_IDS = new Set(OPENCODE_PRESET_PROVIDERS.map((p) => p.id));

export const OPENCODE_TOOL_PERMISSION_KEYS = [
  "bash",
  "edit",
  "read",
  "write",
  "glob",
  "grep",
  "list",
  "webfetch",
  "websearch",
  "task",
  "todowrite",
  "mcp",
  "external_directory",
] as const;

export type OpenCodeToolPermissionKey = (typeof OPENCODE_TOOL_PERMISSION_KEYS)[number];

export interface OpenCodeParsedDoc {
  valid: boolean;
  root: Record<string, unknown>;
}

/** 解析 opencode.json（空串视为 `{}`；非法 JSON 返回 `valid: false`） */
export function parseOpenCodeDoc(text: string): OpenCodeParsedDoc {
  const trimmed = text.trim();
  if (!trimmed) return { valid: true, root: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { valid: true, root: parsed as Record<string, unknown> };
    }
    return { valid: false, root: {} };
  } catch {
    return { valid: false, root: {} };
  }
}

function serializeOpenCodeDoc(root: Record<string, unknown>): string {
  return `${JSON.stringify(root, null, 2)}\n`;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

/** 读取 `provider` 与 `disabled_providers` 列表 */
export function readOpenCodeProviders(text: string): OpenCodeProviderEntry[] {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return [];
  const disabled = new Set(
    Array.isArray(root.disabled_providers)
      ? root.disabled_providers.filter((v): v is string => typeof v === "string")
      : [],
  );
  const providersObj = asRecord(root.provider) ?? asRecord(root.providers) ?? {};
  const list: OpenCodeProviderEntry[] = [];
  for (const [id, raw] of Object.entries(providersObj)) {
    const obj = asRecord(raw);
    if (!obj) continue;
    const options = asRecord(obj.options) ?? {};
    const modelsObj = asRecord(obj.models) ?? {};
    const models: OpenCodeProviderModel[] = Object.entries(modelsObj).map(([mid, mval]) => {
      const mobj = asRecord(mval);
      return {
        id: mid,
        name: typeof mobj?.name === "string" && mobj.name.trim() ? mobj.name : mid,
      };
    });
    list.push({
      id,
      name: typeof obj.name === "string" && obj.name.trim() ? obj.name : id,
      npm: typeof obj.npm === "string" ? obj.npm : "",
      baseURL: typeof options.baseURL === "string" ? options.baseURL : "",
      apiKey: typeof options.apiKey === "string" ? options.apiKey : "",
      enabled: !disabled.has(id),
      models,
      isPreset: PRESET_IDS.has(id),
    });
  }
  return list;
}

/** 新增或更新指定 Provider */
export function upsertOpenCodeProvider(text: string, entry: OpenCodeProviderEntry): string {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return text;
  const nextRoot: Record<string, unknown> = { ...root };
  const providers = { ...(asRecord(nextRoot.provider) ?? {}) };
  const prev = asRecord(providers[entry.id]) ?? {};
  const prevOptions = asRecord(prev.options) ?? {};
  const nextOptions: Record<string, unknown> = { ...prevOptions };
  if (entry.baseURL.trim()) nextOptions.baseURL = entry.baseURL.trim();
  else delete nextOptions.baseURL;
  if (entry.apiKey.trim()) nextOptions.apiKey = entry.apiKey.trim();
  else delete nextOptions.apiKey;

  const modelsRecord: Record<string, unknown> = {};
  for (const m of entry.models) {
    const mid = m.id.trim();
    if (!mid) continue;
    modelsRecord[mid] = { name: m.name.trim() || mid };
  }

  const nextProvider: Record<string, unknown> = {
    ...prev,
    name: entry.name.trim() || entry.id,
  };
  if (entry.npm.trim()) nextProvider.npm = entry.npm.trim();
  if (Object.keys(nextOptions).length > 0) nextProvider.options = nextOptions;
  else delete nextProvider.options;
  if (Object.keys(modelsRecord).length > 0) nextProvider.models = modelsRecord;
  else delete nextProvider.models;

  providers[entry.id] = nextProvider;
  nextRoot.provider = providers;

  // 同步 disabled_providers
  const disabled = new Set(
    Array.isArray(nextRoot.disabled_providers)
      ? nextRoot.disabled_providers.filter((v): v is string => typeof v === "string")
      : [],
  );
  if (entry.enabled) disabled.delete(entry.id);
  else disabled.add(entry.id);
  if (disabled.size > 0) nextRoot.disabled_providers = [...disabled];
  else delete nextRoot.disabled_providers;

  return serializeOpenCodeDoc(nextRoot);
}

/** 切换某个 Provider 的启用状态 */
export function toggleOpenCodeProviderEnabled(text: string, providerId: string, enabled: boolean): string {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return text;
  const nextRoot: Record<string, unknown> = { ...root };
  const disabled = new Set(
    Array.isArray(nextRoot.disabled_providers)
      ? nextRoot.disabled_providers.filter((v): v is string => typeof v === "string")
      : [],
  );
  if (enabled) disabled.delete(providerId);
  else disabled.add(providerId);
  if (disabled.size > 0) nextRoot.disabled_providers = [...disabled];
  else delete nextRoot.disabled_providers;
  return serializeOpenCodeDoc(nextRoot);
}

/** 删除指定 Provider */
export function removeOpenCodeProvider(text: string, providerId: string): string {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return text;
  const nextRoot: Record<string, unknown> = { ...root };
  const providers = { ...(asRecord(nextRoot.provider) ?? {}) };
  delete providers[providerId];
  if (Object.keys(providers).length > 0) nextRoot.provider = providers;
  else delete nextRoot.provider;

  if (Array.isArray(nextRoot.disabled_providers)) {
    const filtered = nextRoot.disabled_providers.filter((v) => v !== providerId);
    if (filtered.length > 0) nextRoot.disabled_providers = filtered;
    else delete nextRoot.disabled_providers;
  }
  return serializeOpenCodeDoc(nextRoot);
}

export interface OpenCodePermissionView {
  autoAccept: boolean;
  globalDefault: OpenCodePermissionAction | "";
  tools: Record<string, OpenCodePermissionAction | "">;
}

function asAction(val: unknown): OpenCodePermissionAction | "" {
  return val === "allow" || val === "ask" || val === "deny" ? val : "";
}

/** 读取权限配置（兼容 `permission` 对象形式与 `permissions` 规则列表形式） */
export function readOpenCodePermissions(text: string): OpenCodePermissionView {
  const empty: OpenCodePermissionView = { autoAccept: false, globalDefault: "", tools: {} };
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return empty;
  const tools: Record<string, OpenCodePermissionAction | ""> = {};
  let globalDefault: OpenCodePermissionAction | "" = "";

  const permObj = asRecord(root.permission);
  if (permObj) {
    globalDefault = asAction(permObj["*"]);
    for (const key of OPENCODE_TOOL_PERMISSION_KEYS) {
      const action = asAction(permObj[key]);
      if (action) tools[key] = action;
    }
  } else if (Array.isArray(root.permissions)) {
    for (const item of root.permissions) {
      const rule = asRecord(item);
      if (!rule) continue;
      const action = typeof rule.action === "string" ? rule.action : "";
      const effect = asAction(rule.effect);
      if (!effect) continue;
      if (action === "*" && (rule.resource === "*" || rule.resource == null)) {
        globalDefault = effect;
      } else if (action) {
        tools[action] = effect;
      }
    }
  }

  const autoAccept = globalDefault === "allow" && Object.values(tools).every((v) => v === "" || v === "allow");
  return { autoAccept, globalDefault, tools };
}

/** 一键切换「自动接受所有权限」 */
export function setOpenCodeAutoAccept(text: string, enabled: boolean): string {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return text;
  const nextRoot: Record<string, unknown> = { ...root };
  delete nextRoot.permissions;
  if (enabled) {
    nextRoot.permission = { "*": "allow" };
  } else {
    delete nextRoot.permission;
  }
  return serializeOpenCodeDoc(nextRoot);
}

/** 设置全局默认权限或单个工具权限 */
export function setOpenCodePermissionRule(
  text: string,
  key: "*" | string,
  action: OpenCodePermissionAction | "",
): string {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return text;
  const nextRoot: Record<string, unknown> = { ...root };
  const perm = { ...(asRecord(nextRoot.permission) ?? {}) };
  if (action) perm[key] = action;
  else delete perm[key];
  delete nextRoot.permissions;
  if (Object.keys(perm).length > 0) nextRoot.permission = perm;
  else delete nextRoot.permission;
  return serializeOpenCodeDoc(nextRoot);
}

export interface OpenCodeBehaviorView {
  defaultAgent: string;
  autoupdate: "" | "auto" | "notify" | "off";
  snapshots: boolean;
  compactionAuto: boolean;
  compactionPrune: boolean;
  experimentalTodo: boolean;
  compactionReserved: string;
  maxLines: string;
  maxBytes: string;
}

export function readOpenCodeBehavior(text: string): OpenCodeBehaviorView {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) {
    return {
      defaultAgent: "",
      autoupdate: "",
      snapshots: true,
      compactionAuto: true,
      compactionPrune: true,
      experimentalTodo: false,
      compactionReserved: "",
      maxLines: "",
      maxBytes: "",
    };
  }
  const compaction = asRecord(root.compaction) ?? {};
  const experimental = asRecord(root.experimental) ?? {};
  const toolOutput = asRecord(root.tool_output) ?? {};
  const autoupdate =
    root.autoupdate === true
      ? "auto"
      : root.autoupdate === "notify"
        ? "notify"
        : root.autoupdate === false
          ? "off"
          : "";
  return {
    defaultAgent: typeof root.default_agent === "string" ? root.default_agent : "",
    autoupdate,
    snapshots: root.snapshots !== false,
    compactionAuto: compaction.auto !== false,
    compactionPrune: compaction.prune !== false,
    experimentalTodo: experimental.todo === true,
    compactionReserved: typeof compaction.reserved === "number" ? String(compaction.reserved) : "",
    maxLines: typeof toolOutput.max_lines === "number" ? String(toolOutput.max_lines) : "",
    maxBytes: typeof toolOutput.max_bytes === "number" ? String(toolOutput.max_bytes) : "",
  };
}

export function patchOpenCodeBehavior(text: string, patch: Partial<OpenCodeBehaviorView>): string {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return text;
  const nextRoot: Record<string, unknown> = { ...root };
  if (patch.defaultAgent !== undefined) {
    if (patch.defaultAgent.trim()) nextRoot.default_agent = patch.defaultAgent.trim();
    else delete nextRoot.default_agent;
  }
  if (patch.autoupdate !== undefined) {
    if (patch.autoupdate === "auto") nextRoot.autoupdate = true;
    else if (patch.autoupdate === "notify") nextRoot.autoupdate = "notify";
    else if (patch.autoupdate === "off") nextRoot.autoupdate = false;
    else delete nextRoot.autoupdate;
  }
  if (patch.snapshots !== undefined) {
    nextRoot.snapshots = patch.snapshots;
  }
  if (
    patch.compactionAuto !== undefined ||
    patch.compactionPrune !== undefined ||
    patch.compactionReserved !== undefined
  ) {
    const compaction = { ...(asRecord(nextRoot.compaction) ?? {}) };
    if (patch.compactionAuto !== undefined) compaction.auto = patch.compactionAuto;
    if (patch.compactionPrune !== undefined) compaction.prune = patch.compactionPrune;
    if (patch.compactionReserved !== undefined) {
      const n = Number(patch.compactionReserved.trim());
      if (patch.compactionReserved.trim() && Number.isFinite(n) && n > 0) compaction.reserved = Math.floor(n);
      else delete compaction.reserved;
    }
    if (Object.keys(compaction).length > 0) nextRoot.compaction = compaction;
    else delete nextRoot.compaction;
  }
  if (patch.experimentalTodo !== undefined) {
    const exp = { ...(asRecord(nextRoot.experimental) ?? {}) };
    exp.todo = patch.experimentalTodo;
    nextRoot.experimental = exp;
  }
  if (patch.maxLines !== undefined || patch.maxBytes !== undefined) {
    const out = { ...(asRecord(nextRoot.tool_output) ?? {}) };
    if (patch.maxLines !== undefined) {
      const n = Number(patch.maxLines.trim());
      if (patch.maxLines.trim() && Number.isFinite(n) && n > 0) out.max_lines = Math.floor(n);
      else delete out.max_lines;
    }
    if (patch.maxBytes !== undefined) {
      const n = Number(patch.maxBytes.trim());
      if (patch.maxBytes.trim() && Number.isFinite(n) && n > 0) out.max_bytes = Math.floor(n);
      else delete out.max_bytes;
    }
    if (Object.keys(out).length > 0) nextRoot.tool_output = out;
    else delete nextRoot.tool_output;
  }
  return serializeOpenCodeDoc(nextRoot);
}

/** 读取 `plugin` 插件列表 */
export function readOpenCodePlugins(text: string): string[] {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid || !Array.isArray(root.plugin)) return [];
  return root.plugin.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

/** 新增插件 */
export function addOpenCodePlugin(text: string, pluginSpec: string): string {
  const spec = pluginSpec.trim();
  if (!spec) return text;
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return text;
  const nextRoot: Record<string, unknown> = { ...root };
  const list = readOpenCodePlugins(text);
  if (!list.includes(spec)) list.push(spec);
  nextRoot.plugin = list;
  return serializeOpenCodeDoc(nextRoot);
}

/** 删除插件 */
export function removeOpenCodePlugin(text: string, pluginSpec: string): string {
  const { valid, root } = parseOpenCodeDoc(text);
  if (!valid) return text;
  const nextRoot: Record<string, unknown> = { ...root };
  const list = readOpenCodePlugins(text).filter((item) => item !== pluginSpec);
  if (list.length > 0) nextRoot.plugin = list;
  else delete nextRoot.plugin;
  return serializeOpenCodeDoc(nextRoot);
}
