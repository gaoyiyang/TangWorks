/**
 * TangWorker's own wire protocol: newline-delimited JSON over stdio, unrelated to ACP.
 *
 * The host (TangWorks' `ide-agent` native driver) sends `request` messages and answers
 * `permission` messages; the worker answers with `response` messages and pushes `event`
 * messages. Every message carries a `type` so a reader never has to guess.
 */

export const PROTOCOL_VERSION = 1;

/** Host → worker methods. */
export const HOST_METHODS = [
  "init",
  "models.list",
  "session.create",
  "session.load",
  "session.fork",
  "session.prompt",
  "session.steer",
  "session.cancel",
  "session.rollback",
  "session.set_config",
  "mcp.configure",
  "permission.reply",
] as const;

export type HostMethod = (typeof HOST_METHODS)[number];

/** Worker → host events. */
export const WORKER_EVENTS = [
  "event.message_delta",
  "event.thought_delta",
  "event.tool_start",
  "event.tool_output",
  "event.tool_end",
  "event.plan",
  "event.usage",
  "event.compaction",
  "event.config_options",
  "event.commands",
  "event.session_info",
  "event.retry",
  "event.turn_done",
  "event.error",
  "request.permission",
] as const;

export type WorkerEventMethod = (typeof WORKER_EVENTS)[number];

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface HostRequest {
  type: "request";
  id: string;
  method: HostMethod | string;
  params?: JsonObject;
}

export interface WorkerResponse {
  type: "response";
  id: string;
  result?: JsonValue;
  error?: { message: string; code?: string };
}

export interface WorkerEvent {
  type: "event";
  method: WorkerEventMethod | string;
  params?: JsonObject;
}

export type WireMessage = HostRequest | WorkerResponse | WorkerEvent;

/** A prompt block, as ACP content blocks; only what TangWorker understands is kept. */
export interface PromptBlock {
  type: string;
  text?: string;
  uri?: string;
  data?: string;
  mimeType?: string;
  resource?: { uri?: string; text?: string; mimeType?: string };
}

export interface ToolLocation {
  path: string;
  line?: number;
}

export interface ToolDiff {
  path: string;
  oldText: string;
  newText: string;
}

export interface InitParams {
  home?: string;
  cwd?: string;
  clientInfo?: { name?: string; version?: string };
}

export interface InitResult {
  protocolVersion: number;
  agentInfo: { name: string; title: string; version: string };
  capabilities: {
    loadSession: boolean;
    fork: boolean;
    rollback: boolean;
    steer: boolean;
    mcpStdio: boolean;
    mcpHttp?: boolean;
    mcpSse?: boolean;
    skills?: boolean;
    thoughtLevels: boolean;
  };
  home: string;
  /** Default permission mode configured for new sessions (`default` | `acceptEdits` | `bypassPermissions`). */
  defaultPermissionMode?: string;
  /** Models known without a network call, so the host can show a picker right away. */
  models: ModelInfo[];
}

export interface ModelInfo {
  /** `<provider>/<model id>` — the value the host stores as the session's model. */
  value: string;
  provider: string;
  /** Optional human-friendly provider display name for grouped tree pickers. */
  providerName?: string;
  id: string;
  name: string;
  /** Compact capability summary shown beside the model (e.g. `128K · Image · Think`). */
  description?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  imageInput?: boolean;
  videoInput?: boolean;
  /** The thinking levels this model supports, in ascending order. */
  thinkingLevels?: string[];
  /** Default thinking level selected when this model is active. */
  defaultThinkingLevel?: string;
}

export interface ModelsListResult {
  models: ModelInfo[];
  providers: { id: string; name: string; configured: boolean }[];
}

export interface SkillEntry {
  name: string;
  description?: string;
  /** 指向 `SKILL.md` 的绝对路径 */
  path: string;
  /** `"auto"`（注入系统提示词目录并支持 `/name`）或 `"slashOnly"`（仅 `/name` 显式调用） */
  mode?: "auto" | "slashOnly";
  hint?: string;
  userInvocable?: boolean;
}

export interface SessionParams {
  sessionId?: string;
  cwd: string;
  mcpServers?: McpServerConfig[];
  mcpServersOff?: string[];
  skills?: SkillEntry[];
  model?: string;
  thinkingLevel?: string;
  /** Permission mode for tool calls (`default` | `acceptEdits` | `bypassPermissions`). */
  permissionMode?: string;
}

export interface SessionResult {
  sessionId: string;
  configOptions: JsonValue;
  /** Present for `session.load`: the replayed conversation. */
  history?: HistoryEntry[];
}

export interface HistoryEntry {
  role: "user" | "assistant" | "thought" | "tool";
  text?: string;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
}

export interface McpServerConfig {
  name: string;
  command?: string;
  args?: string[];
  env?: { name: string; value: string }[];
  cwd?: string;
  type?: string;
  url?: string;
  headers?: { name: string; value: string }[];
}

export interface PermissionAsk {
  sessionId: string;
  requestId: string;
  toolCall: {
    toolCallId: string;
    title: string;
    kind: string;
    rawInput?: JsonValue;
  };
  options: { optionId: string; name: string; kind: string }[];
}

export interface PermissionReply {
  sessionId: string;
  requestId: string;
  /** `allow` | `allow_always` | `deny` | `cancel`. */
  outcome: string;
}

export function encode(message: WireMessage): string {
  return JSON.stringify(message);
}

/** Parses one line; `null` for blank lines and for anything that is not a TangWorker message. */
export function decode(line: string): WireMessage | null {
  const text = line.trim();
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const message = parsed as Record<string, unknown>;
  if (message.type === "request" && typeof message.id === "string" && typeof message.method === "string") {
    return { type: "request", id: message.id, method: message.method, params: asObject(message.params) };
  }
  if (message.type === "response" && typeof message.id === "string") {
    const error = message.error;
    return {
      type: "response",
      id: message.id,
      result: message.result as JsonValue | undefined,
      error:
        error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
          ? {
              message: (error as { message: string }).message,
              code:
                typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined,
            }
          : undefined,
    };
  }
  if (message.type === "event" && typeof message.method === "string") {
    return { type: "event", method: message.method, params: asObject(message.params) };
  }
  return null;
}

function asObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

export function isHostRequest(message: WireMessage): message is HostRequest {
  return message.type === "request";
}

export function isWorkerResponse(message: WireMessage): message is WorkerResponse {
  return message.type === "response";
}

/** 提取 ACP prompt blocks 中的全部图像块（供支持视觉输入的模型读取）。 */
export function promptImages(blocks: PromptBlock[] | undefined): { type: "image"; data: string; mimeType: string }[] {
  if (!blocks) return [];
  const images: { type: "image"; data: string; mimeType: string }[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object" || block.type !== "image") continue;
    const rawData = typeof block.data === "string" ? block.data.trim() : "";
    if (!rawData) continue;
    const dataUrlMatch = /^data:([^;]+);base64,([\s\S]+)$/i.exec(rawData);
    const mimeType =
      (typeof block.mimeType === "string" && block.mimeType.trim()) || dataUrlMatch?.[1]?.trim() || "image/png";
    const data = dataUrlMatch ? dataUrlMatch[2]! : rawData;
    images.push({ type: "image", data, mimeType });
  }
  return images;
}

/** The plain text of ACP prompt blocks; file and image blocks become their path or data marker. */
export function promptText(blocks: PromptBlock[] | undefined): string {
  if (!blocks) return "";
  const parts: string[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      parts.push(block.text);
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      parts.push(block.uri);
    } else if (block.type === "resource") {
      const uri = block.resource?.uri;
      const text = block.resource?.text;
      if (typeof text === "string" && text.length > 0) parts.push(text);
      else if (typeof uri === "string") parts.push(uri);
    }
  }
  return parts.join("\n\n");
}
