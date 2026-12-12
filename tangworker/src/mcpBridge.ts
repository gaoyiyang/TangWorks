/**
 * MCP servers of a session, connected directly from TangWorker.
 *
 * Servers are spawned by TangWorker itself, so every environment entry the host sends —
 * including the per-session `OPENIDEA_MCP_NONCE` that authenticates `tangtools` and
 * `tangworks-collab` — reaches the server unchanged. Tools keep the `mcp__<server>__<tool>`
 * name the rest of TangWorks recognises.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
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

interface Connected {
  config: McpServerConfig;
  client: Client;
  tools: { name: string; description?: string; inputSchema?: Record<string, unknown> }[];
}

export class McpBridge {
  private readonly connected = new Map<string, Connected>();
  private off = new Set<string>();

  /** The servers currently connected, by name. */
  names(): string[] {
    return [...this.connected.keys()].sort();
  }

  /** Replaces the session's servers; a server switched off for the session is not started. */
  async configure(servers: McpServerConfig[] | undefined, off: string[] | undefined): Promise<void> {
    this.off = new Set((off ?? []).filter((name) => typeof name === "string"));
    const wanted = new Map<string, McpServerConfig>();
    for (const server of servers ?? []) {
      if (!server || typeof server.name !== "string" || server.name.length === 0) continue;
      if (this.off.has(server.name)) continue;
      if (!server.command) continue; // HTTP/SSE servers are not launched by TangWorker.
      wanted.set(server.name, server);
    }
    await Promise.all([...this.connected.keys()].filter((name) => !wanted.has(name)).map((name) => this.close(name)));
    await Promise.all(
      [...wanted.entries()].filter(([name]) => !this.connected.has(name)).map(([, config]) => this.connect(config)),
    );
  }

  private async connect(config: McpServerConfig): Promise<void> {
    const transport = new StdioClientTransport({
      command: config.command ?? "",
      args: config.args ?? [],
      env: serverEnvironment(config),
      cwd: config.cwd,
      stderr: "pipe",
    });
    const client = new Client({ name: "tangworker", version: "0.1.0" }, { capabilities: {} });
    await client.connect(transport);
    const listed = await client.listTools();
    this.connected.set(config.name, {
      config,
      client,
      tools: (listed.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as unknown as Record<string, unknown> | undefined,
      })),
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
