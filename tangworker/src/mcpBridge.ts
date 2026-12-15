/**
 * MCP servers of a session, connected directly from TangWorker.
 *
 * Servers are spawned by TangWorker itself, so every environment entry the host sends —
 * including the per-session `OPENIDEA_MCP_NONCE` that authenticates `tangtools` and
 * `tangworks-collab` — reaches the server unchanged. Tools keep the `mcp__<server>__<tool>`
 * name the rest of TangWorks recognises.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { McpServerConfig } from "./protocol.js";

export const NONCE_ENV = "OPENIDEA_MCP_NONCE";

export function qualifiedToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`;
}

export function parseQualifiedToolName(name: string): { server: string; tool: string } | undefined {
  if (!name.startsWith("mcp__")) return undefined;
  const rest = name.slice("mcp__".length);
  const index = rest.indexOf("__");
  if (index <= 0 || index === rest.length - 2) return undefined;
  return { server: rest.slice(0, index), tool: rest.slice(index + 2) };
}

export interface McpToolDetails {
  server: string;
  tool: string;
  mcpServer: string;
  toolName: string;
}

/** The environment a server is spawned with: the SDK's safe defaults plus the host's entries. */
export function serverEnvironment(config: McpServerConfig): Record<string, string> {
  const env: Record<string, string> = { ...getDefaultEnvironment() };
  for (const entry of config.env ?? []) {
    if (entry && typeof entry.name === "string" && entry.name.length > 0) {
      env[entry.name] = typeof entry.value === "string" ? entry.value : "";
    }
  }
  return env;
}

/** 将 ACP 风格的 `headers: [{ name, value }]` 规范化为标准 HTTP 请求头字典。 */
export function serverHeaders(config: McpServerConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const entry of config.headers ?? []) {
    if (entry && typeof entry.name === "string" && entry.name.trim().length > 0) {
      headers[entry.name.trim()] = typeof entry.value === "string" ? entry.value : "";
    }
  }
  return headers;
}

/** 判断 MCP 服务配置是否具备合法的传输参数（stdio 需 command，http/sse 需 url）。 */
export function resolveTransportKind(config: McpServerConfig): "stdio" | "http" | "sse" | undefined {
  const kind = config.type?.trim().toLowerCase();
  if (kind === "http" || kind === "streamable-http" || kind === "streamablehttp") {
    return config.url?.trim() ? "http" : undefined;
  }
  if (kind === "sse") {
    return config.url?.trim() ? "sse" : undefined;
  }
  if (config.command?.trim()) return "stdio";
  if (config.url?.trim()) return "http";
  return undefined;
}

interface Connected {
  config: McpServerConfig;
  fingerprint: string;
  client: Client;
  tools: { name: string; description?: string; inputSchema?: Record<string, unknown> }[];
}

function configFingerprint(config: McpServerConfig): string {
  return JSON.stringify({
    type: resolveTransportKind(config),
    command: config.command ?? "",
    args: config.args ?? [],
    cwd: config.cwd ?? "",
    env: config.env ?? [],
    url: config.url ?? "",
    headers: config.headers ?? [],
  });
}

export class McpBridge {
  private readonly connected = new Map<string, Connected>();
  private off = new Set<string>();
  private readonly onWarning?: (message: string) => void;

  constructor(options?: { onWarning?: (message: string) => void }) {
    this.onWarning = options?.onWarning;
  }

  /** The servers currently connected, by name. */
  names(): string[] {
    return [...this.connected.keys()].sort();
  }

  /** Replaces the session's servers (supports stdio, Streamable HTTP, and SSE); failed servers warn without blocking the session. */
  async configure(servers: McpServerConfig[] | undefined, off: string[] | undefined): Promise<void> {
    this.off = new Set((off ?? []).filter((name) => typeof name === "string"));
    const wanted = new Map<string, McpServerConfig>();
    for (const server of servers ?? []) {
      if (!server || typeof server.name !== "string" || server.name.length === 0) continue;
      if (this.off.has(server.name)) continue;
      if (!resolveTransportKind(server)) continue;
      wanted.set(server.name, server);
    }
    // 关闭被移除或配置已发生变更的旧连接
    const toClose: string[] = [];
    for (const [name, entry] of this.connected) {
      const next = wanted.get(name);
      if (!next || configFingerprint(next) !== entry.fingerprint) {
        toClose.push(name);
      }
    }
    await Promise.all(toClose.map((name) => this.close(name)));

    // 并行建立新连接，单个外部 MCP 服务失败时隔离告警，不影响其他 MCP 与内置 tangtools
    await Promise.all(
      [...wanted.entries()]
        .filter(([name]) => !this.connected.has(name))
        .map(async ([, config]) => {
          try {
            await this.connect(config);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.onWarning?.(`MCP server "${config.name}" failed to connect: ${msg}`);
          }
        }),
    );
  }

  private async connectWithTransport(
    config: McpServerConfig,
    transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport,
  ): Promise<void> {
    const client = new Client({ name: "tangworker", version: "0.1.0" }, { capabilities: {} });
    await client.connect(transport);
    const listed = await client.listTools();
    this.connected.set(config.name, {
      config,
      fingerprint: configFingerprint(config),
      client,
      tools: (listed.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as unknown as Record<string, unknown> | undefined,
      })),
    });
  }

  private async connect(config: McpServerConfig): Promise<void> {
    const kind = resolveTransportKind(config);
    if (!kind) return;

    if (kind === "stdio") {
      const transport = new StdioClientTransport({
        command: config.command ?? "",
        args: config.args ?? [],
        env: serverEnvironment(config),
        cwd: config.cwd,
        stderr: "pipe",
      });
      await this.connectWithTransport(config, transport);
      return;
    }

    const url = new URL(config.url!.trim());
    const headers = serverHeaders(config);
    const hasHeaders = Object.keys(headers).length > 0;
    const requestInit: RequestInit | undefined = hasHeaders ? { headers } : undefined;

    if (kind === "http") {
      try {
        const transport = new StreamableHTTPClientTransport(url, requestInit ? { requestInit } : undefined);
        await this.connectWithTransport(config, transport);
        return;
      } catch (httpErr) {
        // 部分标为 http 的远程 MCP 仍仅实现旧版 SSE 端点，连接失败时自动尝试 SSE 回退
        try {
          const sse = this.createSseTransport(url, headers);
          await this.connectWithTransport(config, sse);
          return;
        } catch {
          throw httpErr;
        }
      }
    }

    const sse = this.createSseTransport(url, headers);
    await this.connectWithTransport(config, sse);
  }

  private createSseTransport(url: URL, headers: Record<string, string>): SSEClientTransport {
    const hasHeaders = Object.keys(headers).length > 0;
    if (!hasHeaders) {
      return new SSEClientTransport(url);
    }
    return new SSEClientTransport(url, {
      requestInit: { headers },
      eventSourceInit: {
        fetch: (input, init) => {
          const merged = new Headers(init?.headers);
          for (const [k, v] of Object.entries(headers)) {
            if (!merged.has(k)) merged.set(k, v);
          }
          return fetch(input, { ...init, headers: merged });
        },
      },
    });
  }

  private async close(name: string): Promise<void> {
    const entry = this.connected.get(name);
    if (!entry) return;
    this.connected.delete(name);
    try {
      await entry.client.close();
    } catch {
      // A server that already exited needs no closing.
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.connected.keys()].map((name) => this.close(name)));
  }

  /** The connected servers' tools, as agent tools the model can call. */
  tools(): AgentTool<Record<string, unknown>, McpToolDetails>[] {
    const out: AgentTool<Record<string, unknown>, McpToolDetails>[] = [];
    for (const [server, entry] of this.connected) {
      for (const tool of entry.tools) {
        const parameters = (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>;
        out.push({
          name: qualifiedToolName(server, tool.name),
          label: `${server}: ${tool.name}`,
          description: tool.description ?? `The ${tool.name} tool of the ${server} MCP server.`,
          parameters,
          execute: async (_toolCallId, rawParams, signal): Promise<AgentToolResult<McpToolDetails>> => {
            const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
            const result = await entry.client.callTool({ name: tool.name, arguments: params }, undefined, {
              signal,
            });
            const content = (result.content ?? []) as {
              type: string;
              text?: string;
              data?: string;
              mimeType?: string;
            }[];
            const blocks: (TextContent | ImageContent)[] = [];
            for (const item of content) {
              if (item.type === "text" && typeof item.text === "string") {
                blocks.push({ type: "text", text: item.text });
              } else if (item.type === "image" && typeof item.data === "string") {
                blocks.push({ type: "image", data: item.data, mimeType: item.mimeType ?? "image/png" });
              }
            }
            if (blocks.length === 0) blocks.push({ type: "text", text: JSON.stringify(result) });
            return {
              content: blocks,
              details: { server, tool: tool.name, mcpServer: server, toolName: qualifiedToolName(server, tool.name) },
              isError: result.isError === true,
            };
          },
        });
      }
    }
    return out;
  }
}
