/**
 * TangWorker's runtime: the Pi agent loop (`@earendil-works/pi-agent-core`) driving the Pi
 * model gateway (`@earendil-works/pi-ai`), with TangWorks' own tools, MCP servers and
 * session files around it.
 */

import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  clampThinkingLevel,
  createModels,
  createProvider,
  envApiKeyAuth,
  getSupportedThinkingLevels,
} from "@earendil-works/pi-ai";
import type { Api, Message, Model, MutableModels } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cerebrasProvider } from "@earendil-works/pi-ai/providers/cerebras";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { fireworksProvider } from "@earendil-works/pi-ai/providers/fireworks";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { moonshotaiProvider } from "@earendil-works/pi-ai/providers/moonshotai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { togetherProvider } from "@earendil-works/pi-ai/providers/together";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { ConfigStore, THINKING_LEVELS, isThinkingLevel, modelValue, splitModelValue } from "./config.js";
import type { TangWorkerSettings } from "./config.js";
import { McpBridge, parseQualifiedToolName } from "./mcpBridge.js";
import { SessionStore } from "./sessionStore.js";
import { createBuiltinTools } from "./tools.js";
import type { FileToolDetails, PermissionAsk, PermissionOutcome } from "./tools.js";
import { PROTOCOL_VERSION, promptText } from "./protocol.js";
import type {
  HistoryEntry,
  InitResult,
  JsonObject,
  McpServerConfig,
  ModelInfo,
  ModelsListResult,
  PromptBlock,
  SessionParams,
  SessionResult,
} from "./protocol.js";

export const TANGWORKER_VERSION = "0.1.0";
export const CUSTOM_PROVIDER = "custom";

/** The providers TangWorker ships with; every other provider is a custom OpenAI-compatible one. */
const BUILTIN_PROVIDERS: Record<string, () => { id: string }> = {
  openai: () => openaiProvider(),
  anthropic: () => anthropicProvider(),
  google: () => googleProvider(),
  deepseek: () => deepseekProvider(),
  moonshotai: () => moonshotaiProvider(),
  groq: () => groqProvider(),
  xai: () => xaiProvider(),
  openrouter: () => openrouterProvider(),
  mistral: () => mistralProvider(),
  zai: () => zaiProvider(),
  minimax: () => minimaxProvider(),
  together: () => togetherProvider(),
  fireworks: () => fireworksProvider(),
  cerebras: () => cerebrasProvider(),
};

export type Emit = (method: string, params: JsonObject) => void;

export interface RuntimeOptions {
  home: string;
  cwd: string;
  emit: Emit;
  env?: NodeJS.ProcessEnv;
  /** Set by tests; the real runtime builds the Pi agent. */
  now?: () => number;
}

interface Session {
  id: string;
  cwd: string;
  agent: Agent;
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
  permissions: Map<string, (outcome: PermissionOutcome) => void>;
  running: boolean;
  cancelled: boolean;
  toolTitles: Map<string, { title: string; kind: string; mcpServer?: string }>;
}

function customModel(id: string, provider: string, baseUrl: string): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 16_000,
  };
}

export class TangWorkerRuntime {
  private readonly options: RuntimeOptions;
  private readonly config: ConfigStore;
  private readonly sessions: SessionStore;
  private readonly mcp = new McpBridge();
  private readonly sessionsById = new Map<string, Session>();
  private models: MutableModels;
  private settings: TangWorkerSettings;
  private permissionCounter = 0;

  constructor(options: RuntimeOptions) {
    this.options = options;
    this.config = new ConfigStore(options.home);
    this.sessions = new SessionStore(this.config.sessionsDir);
    this.settings = this.config.effectiveSettings(options.env ?? process.env);
    this.config.importInlineKeys();
    this.models = this.buildModels();
  }

  private buildModels(): MutableModels {
    const models = createModels({
      credentials: this.config.credentialStore(),
      authContext: this.config.authContext(this.options.env ?? process.env),
    });
    for (const [id, factory] of Object.entries(BUILTIN_PROVIDERS)) {
      try {
        models.setProvider(factory() as never);
      } catch (error) {
        this.emit("event.error", { message: `Provider ${id} is unavailable: ${(error as Error).message}` });
      }
    }
    for (const [id, provider] of Object.entries(this.settings.providers ?? {})) {
      if (BUILTIN_PROVIDERS[id] || !provider.baseUrl) continue;
      const baseUrl = provider.baseUrl;
      const ids = provider.models && provider.models.length > 0 ? provider.models : ["default"];
      models.setProvider(
        createProvider({
          id,
          name: id,
          baseUrl,
          auth: { apiKey: envApiKeyAuth(`${id} API key`, [`${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`]) },
          models: ids.map((model) => customModel(model, id, baseUrl)),
          api: openAICompletionsApi(),
        }),
      );
    }
    return models;
  }

  private emit(method: string, params: JsonObject): void {
    this.options.emit(method, params);
  }

  /** The session's model: the requested one, else the configured default, else the first known. */
  private resolveModel(value: string | undefined): Model<Api> {
    const wanted = value ?? this.settings.defaultModel;
    const parsed = splitModelValue(wanted);
    if (parsed) {
      const found = this.models.getModel(parsed.provider, parsed.id);
      if (found) return found;
    }
    const provider = this.settings.defaultProvider;
    if (provider) {
      const first = this.models.getModels(provider)[0];
      if (first) return first;
    }
    const any = this.models.getModels()[0];
    if (!any) throw new Error("TangWorker has no model configured. Set one in Settings › Agents › TangWorker.");
    return any;
  }

  private modelInfo(model: Model<Api>): ModelInfo {
    const levels = model.reasoning ? getSupportedThinkingLevels(model) : [];
    return {
      value: modelValue(model.provider, model.id),
      provider: model.provider,
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      thinkingLevels: levels,
    };
  }

  init(): InitResult {
    const models = this.models.getModels().map((model) => this.modelInfo(model));
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "tangworker", title: "TangWorker", version: TANGWORKER_VERSION },
      capabilities: {
        loadSession: true,
        fork: true,
        rollback: true,
        steer: true,
        mcpStdio: true,
        thoughtLevels: true,
      },
      home: this.config.home,
      models,
    };
  }

  listModels(): ModelsListResult {
    const models = this.models.getModels().map((model) => this.modelInfo(model));
    const providers = this.models.getProviders().map((provider) => ({
      id: provider.id,
      name: provider.name,
      configured: this.config.readAuth()[provider.id] !== undefined,
    }));
    return { models, providers };
  }

  /** The ACP-shaped `configOptions` of a session: its model and that model's thinking levels. */
  private configOptions(session: Session): JsonObject[] {
    const models = this.models.getModels().map((model) => ({
      value: modelValue(model.provider, model.id),
      name: model.name,
      description: model.provider,
    }));
    const current = modelValue(session.model.provider, session.model.id);
    if (!models.some((entry) => entry.value === current)) {
      models.push({ value: current, name: session.model.name, description: session.model.provider });
    }
    const levels = session.model.reasoning ? getSupportedThinkingLevels(session.model) : [];
    const options: JsonObject[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: current,
        options: models as unknown as JsonObject[],
      },
    ];
    if (levels.length > 0) {
      options.push({
        id: "thinking_level",
        name: "Thinking level",
        category: "thought_level",
        type: "select",
        currentValue: session.thinkingLevel,
        options: levels.map((level) => ({ value: level, name: level })) as unknown as JsonObject[],
      });
    }
    return options;
  }

  private async buildTools(session: Session): Promise<AgentTool<never, FileToolDetails>[]> {
    const builtin = createBuiltinTools({
      cwd: session.cwd,
      requestPermission: (ask: PermissionAsk) => this.askPermission(session, ask),
    });
    const mcpTools = this.mcp.tools();
    return [...builtin, ...mcpTools] as unknown as AgentTool<never, FileToolDetails>[];
  }

  private async askPermission(session: Session, ask: PermissionAsk): Promise<PermissionOutcome> {
    const requestId = `${session.id}-${++this.permissionCounter}`;
    const decision = new Promise<PermissionOutcome>((resolve) => {
      session.permissions.set(requestId, resolve);
    });
    this.emit("request.permission", {
      sessionId: session.id,
      requestId,
      toolCall: {
        toolCallId: ask.toolCallId,
        title: ask.title,
        kind: ask.kind,
        rawInput: ask.rawInput as unknown as JsonObject,
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
        { optionId: "deny", name: "Reject", kind: "reject_once" },
      ],
    });
    return decision;
  }

  replyPermission(params: { sessionId?: string; requestId?: string; outcome?: string }): void {
    const session = params.sessionId ? this.sessionsById.get(params.sessionId) : undefined;
    const resolve = params.requestId ? session?.permissions.get(params.requestId) : undefined;
    if (!session || !resolve || !params.requestId) return;
    session.permissions.delete(params.requestId);
    const outcome = params.outcome === "allow" || params.outcome === "allow_always" ? "allow" : "deny";
    resolve(outcome);
  }

  private describeTool(
    name: string,
    args: Record<string, unknown> | undefined,
    cwd: string,
  ): {
    title: string;
    kind: string;
    mcpServer?: string;
    rawInput?: JsonObject;
  } {
    const mcp = parseQualifiedToolName(name);
    if (mcp) {
      return {
        title: `${mcp.server}: ${mcp.tool}`,
        kind: "other",
        mcpServer: mcp.server,
        rawInput: { toolName: name, arguments: (args ?? {}) as unknown as JsonObject },
      };
    }
    const path = typeof args?.path === "string" ? args.path : "";
    switch (name) {
      case "read_file":
        return { title: `Read ${path}`, kind: "read", rawInput: { path } };
      case "write_file":
        return { title: `Write ${path}`, kind: "edit", rawInput: { path } };
      case "edit_file":
        return { title: `Edit ${path}`, kind: "edit", rawInput: { path } };
      case "glob":
        return {
          title: `Find files ${String(args?.pattern ?? "")}`.trim(),
          kind: "search",
          rawInput: { pattern: String(args?.pattern ?? "") },
        };
      case "grep":
        return {
          title: `Search ${String(args?.pattern ?? "")}`.trim(),
          kind: "search",
          rawInput: { pattern: String(args?.pattern ?? "") },
        };
      case "bash":
        return {
          title: `Run ${String(args?.command ?? "")}`.trim(),
          kind: "execute",
          rawInput: { command: String(args?.command ?? ""), cwd: String(args?.cwd ?? cwd) },
        };
      default:
        return { title: name, kind: "other", rawInput: (args ?? {}) as unknown as JsonObject };
    }
  }

  private async newAgent(session: Session, messages: Message[]): Promise<Agent> {
    const agent = new Agent({
      initialState: {
        model: session.model,
        thinkingLevel: session.thinkingLevel,
        messages: messages as never,
        systemPrompt:
          "You are TangWorker, the built-in coding agent of the TangWorks IDE. " +
          "Work in the user's project directory, prefer reading before editing, and keep changes focused.",
      },
      streamFn: (model, context, options) => this.models.streamSimple(model, context, options),
      toolExecution: "sequential",
      sessionId: session.id,
    });
    agent.state.tools = (await this.buildTools(session)) as never;
    agent.subscribe((event) => this.onAgentEvent(session, event));
    return agent;
  }

  private onAgentEvent(session: Session, event: AgentEvent): void {
    switch (event.type) {
      case "message_update": {
        const inner = event.assistantMessageEvent;
        if (inner.type === "text_delta" && inner.delta) {
          this.emit("event.message_delta", { sessionId: session.id, text: inner.delta });
        } else if (inner.type === "thinking_delta" && inner.delta) {
          this.emit("event.thought_delta", { sessionId: session.id, text: inner.delta });
        }
        break;
      }
      case "message_end": {
        this.sessions.append(session.id, event.message as Message);
        break;
      }
      case "tool_execution_start": {
        const described = this.describeTool(
          event.toolName,
          event.args as Record<string, unknown> | undefined,
          session.cwd,
        );
        session.toolTitles.set(event.toolCallId, {
          title: described.title,
          kind: described.kind,
          mcpServer: described.mcpServer,
        });
        this.emit("event.tool_start", {
          sessionId: session.id,
          toolCallId: event.toolCallId,
          title: described.title,
          kind: described.kind,
          ...(described.rawInput ? { rawInput: described.rawInput } : {}),
          ...(described.mcpServer ? { mcpServer: described.mcpServer } : {}),
        });
        break;
      }
      case "tool_execution_update": {
        const partial = event.partialResult as { content?: { type: string; text?: string }[] } | undefined;
        const text = (partial?.content ?? [])
          .filter((block) => block.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("");
        if (text) this.emit("event.tool_output", { sessionId: session.id, toolCallId: event.toolCallId, text });
        break;
      }
      case "tool_execution_end": {
        const result = event.result as { content?: { type: string; text?: string }[]; details?: FileToolDetails };
        const details = result?.details ?? {};
        const text = (result?.content ?? [])
          .filter((block) => block.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("");
        const known = session.toolTitles.get(event.toolCallId);
        session.toolTitles.delete(event.toolCallId);
        const mcpServer = typeof details.mcpServer === "string" ? details.mcpServer : known?.mcpServer;
        const ended: JsonObject = {
          sessionId: session.id,
          toolCallId: event.toolCallId,
          status: event.isError ? "failed" : "completed",
        };
        if (text) ended.text = text;
        if (details.diff) ended.diff = details.diff as unknown as JsonObject;
        if (details.locations) ended.locations = details.locations as unknown as JsonObject[];
        if (typeof details.command === "string") ended.command = details.command;
        if (typeof details.path === "string") ended.path = details.path;
        if (mcpServer) ended.mcpServer = mcpServer;
        this.emit("event.tool_end", ended);
        const plan = (details as { plan?: { content: string; status: string }[] }).plan;
        if (plan) this.emit("event.plan", { sessionId: session.id, entries: plan as unknown as JsonObject[] });
        break;
      }
      case "turn_end": {
        const usage = (event.message as { usage?: unknown }).usage;
        if (usage) this.emit("event.usage", { sessionId: session.id, usage: usage as unknown as JsonObject });
        break;
      }
      default:
        break;
    }
  }

  private sessionIdFor(params: SessionParams): string {
    const requested = params.sessionId?.trim();
    if (requested) return requested;
    return `tw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  private thinkingLevelFor(value: string | undefined, model: Model<Api>): ThinkingLevel {
    const wanted = isThinkingLevel(value) ? value : this.settings.defaultThinkingLevel;
    if (!wanted) return model.reasoning ? "medium" : "off";
    return clampThinkingLevel(model, wanted as never) as ThinkingLevel;
  }

  async createSession(params: SessionParams): Promise<SessionResult> {
    const id = this.sessionIdFor(params);
    const model = this.resolveModel(params.model);
    const session: Session = {
      id,
      cwd: params.cwd,
      agent: undefined as unknown as Agent,
      model,
      thinkingLevel: this.thinkingLevelFor(params.thinkingLevel, model),
      permissions: new Map(),
      running: false,
      cancelled: false,
      toolTitles: new Map(),
    };
    await this.mcp.configure(params.mcpServers, params.mcpServersOff);
    session.agent = await this.newAgent(session, []);
    this.sessionsById.set(id, session);
    return { sessionId: id, configOptions: this.configOptions(session) as unknown as JsonObject };
  }

  private historyOf(messages: Message[]): HistoryEntry[] {
    const out: HistoryEntry[] = [];
    for (const message of messages) {
      if (message.role === "user") {
        const content = message.content;
        const text =
          typeof content === "string" ? content : content.map((block) => ("text" in block ? block.text : "")).join("");
        out.push({ role: "user", text });
      } else if (message.role === "assistant") {
        for (const block of message.content) {
          if (block.type === "text") out.push({ role: "assistant", text: block.text });
          else if (block.type === "thinking") out.push({ role: "thought", text: block.thinking });
          else if (block.type === "toolCall")
            out.push({ role: "tool", toolCallId: block.id, title: block.name, status: "in_progress" });
        }
      } else if (message.role === "toolResult") {
        out.push({
          role: "tool",
          toolCallId: message.toolCallId,
          title: message.toolName,
          status: message.isError ? "failed" : "completed",
        });
      }
    }
    return out;
  }

  async loadSession(params: SessionParams): Promise<SessionResult> {
    const id = params.sessionId?.trim();
    if (!id) throw new Error("session.load needs a sessionId");
    const messages = this.sessions.load(id);
    const model = this.resolveModel(params.model);
    const session: Session = {
      id,
      cwd: params.cwd,
      agent: undefined as unknown as Agent,
      model,
      thinkingLevel: this.thinkingLevelFor(params.thinkingLevel, model),
      permissions: new Map(),
      running: false,
      cancelled: false,
      toolTitles: new Map(),
    };
    await this.mcp.configure(params.mcpServers, params.mcpServersOff);
    session.agent = await this.newAgent(session, messages);
    this.sessionsById.set(id, session);
    return {
      sessionId: id,
      configOptions: this.configOptions(session) as unknown as JsonObject,
      history: this.historyOf(messages),
    };
  }

  async forkSession(params: SessionParams): Promise<SessionResult> {
    const source = params.sessionId?.trim();
    if (!source) throw new Error("session.fork needs a sessionId");
    const id = this.sessionIdFor({ ...params, sessionId: undefined });
    this.sessions.fork(source, id);
    return this.loadSession({ ...params, sessionId: id });
  }

  async rollback(params: { sessionId?: string; turns?: number }): Promise<{ messages: number }> {
    const id = params.sessionId?.trim();
    if (!id) throw new Error("session.rollback needs a sessionId");
    const kept = this.sessions.rollback(id, Number(params.turns ?? 1) || 1);
    const session = this.sessionsById.get(id);
    if (session) {
      session.agent.state.messages = kept as never;
      this.emit("event.compaction", { sessionId: id, text: `Rolled back ${params.turns ?? 1} turn(s).` });
    }
    return { messages: kept.length };
  }

  async setConfig(params: {
    sessionId?: string;
    configId?: string;
    value?: string;
  }): Promise<{ configOptions: unknown }> {
    const id = params.sessionId?.trim();
    const session = id ? this.sessionsById.get(id) : undefined;
    if (!session) throw new Error(`unknown session ${id ?? ""}`);
    const value = params.value ?? "";
    if (params.configId === "model") {
      const parsed = splitModelValue(value);
      const model = parsed ? this.models.getModel(parsed.provider, parsed.id) : undefined;
      if (!model) throw new Error(`unknown model ${value}`);
      session.model = model;
      session.agent.state.model = model;
      session.thinkingLevel = this.thinkingLevelFor(undefined, model);
      session.agent.state.thinkingLevel = session.thinkingLevel;
    } else if (params.configId === "thinking_level") {
      if (!isThinkingLevel(value)) throw new Error(`unknown thinking level ${value}`);
      session.thinkingLevel = clampThinkingLevel(session.model, value as never) as ThinkingLevel;
      session.agent.state.thinkingLevel = session.thinkingLevel;
    } else {
      throw new Error(`unknown setting ${params.configId ?? ""}`);
    }
    const options = this.configOptions(session);
    this.emit("event.config_options", { sessionId: session.id, configOptions: options as unknown as JsonObject });
    return { configOptions: options };
  }

  async configureMcp(params: {
    sessionId?: string;
    mcpServers?: McpServerConfig[];
    mcpServersOff?: string[];
  }): Promise<void> {
    await this.mcp.configure(params.mcpServers, params.mcpServersOff);
    const session = params.sessionId ? this.sessionsById.get(params.sessionId) : undefined;
    if (session) session.agent.state.tools = (await this.buildTools(session)) as never;
  }

  private requireSession(id: string | undefined): Session {
    const session = id ? this.sessionsById.get(id) : undefined;
    if (!session) throw new Error(`unknown session ${id ?? ""}`);
    return session;
  }

  async prompt(params: { sessionId?: string; prompt?: PromptBlock[] }): Promise<{ stopReason: string }> {
    const session = this.requireSession(params.sessionId);
    const text = promptText(params.prompt);
    if (text.trim().length === 0) return { stopReason: "end_turn" };
    session.running = true;
    session.cancelled = false;
    try {
      await session.agent.prompt(text);
      await session.agent.waitForIdle();
    } catch (error) {
      this.emit("event.error", { sessionId: session.id, message: (error as Error).message });
      session.running = false;
      this.emit("event.turn_done", { sessionId: session.id, stopReason: "error" });
      return { stopReason: "error" };
    }
    session.running = false;
    const stopReason = session.cancelled ? "cancelled" : "end_turn";
    this.emit("event.turn_done", { sessionId: session.id, stopReason });
    return { stopReason };
  }

  steer(params: { sessionId?: string; prompt?: PromptBlock[] }): void {
    const session = this.requireSession(params.sessionId);
    if (!session.running) throw new Error("no turn running to steer");
    const text = promptText(params.prompt);
    if (text.trim().length === 0) return;
    session.agent.steer({ role: "user", content: text, timestamp: Date.now() });
  }

  cancel(params: { sessionId?: string }): void {
    const session = this.requireSession(params.sessionId);
    session.cancelled = true;
    for (const [, resolve] of session.permissions) resolve("deny");
    session.permissions.clear();
    session.agent.abort();
  }

  async close(): Promise<void> {
    for (const session of this.sessionsById.values()) {
      for (const [, resolve] of session.permissions) resolve("deny");
      session.permissions.clear();
      session.agent.abort();
    }
    this.sessionsById.clear();
    await this.mcp.closeAll();
  }
}

export { THINKING_LEVELS };
