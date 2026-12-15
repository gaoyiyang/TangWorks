import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveTransportKind, serverHeaders } from "../src/mcpBridge.js";
import { decode, encode, promptImages, promptText } from "../src/protocol.js";
import { MAX_TRANSIENT_RETRIES, TangWorkerRuntime, cleanGeneratedTitle, isRetryableError } from "../src/runtime.js";

describe("protocol", () => {
  it("round-trips a host request", () => {
    const message = { type: "request" as const, id: "1", method: "init", params: { home: "/tmp/tw" } };
    const decoded = decode(encode(message));
    expect(decoded).toEqual(message);
  });

  it("reads worker responses, events and permission replies", () => {
    expect(decode('{"type":"response","id":"7","result":{"ok":true}}')).toEqual({
      type: "response",
      id: "7",
      result: { ok: true },
      error: undefined,
    });
    expect(decode('{"type":"event","method":"event.tool_end","params":{"sessionId":"s"}}')).toEqual({
      type: "event",
      method: "event.tool_end",
      params: { sessionId: "s" },
    });
  });

  it("rejects anything that is not a TangWorker message", () => {
    expect(decode("")).toBeNull();
    expect(decode("   ")).toBeNull();
    expect(decode("not json")).toBeNull();
    expect(decode("[]")).toBeNull();
    expect(decode('{"type":"request"}')).toBeNull();
    expect(decode('{"type":"noise","id":"1"}')).toBeNull();
  });

  it("keeps an error message and drops a malformed one", () => {
    expect(decode('{"type":"response","id":"1","error":{"message":"boom"}}')).toEqual({
      type: "response",
      id: "1",
      result: undefined,
      error: { message: "boom", code: undefined },
    });
    expect(decode('{"type":"response","id":"1","error":{"nope":1}}')?.type).toBe("response");
  });

  it("joins the prompt blocks TangWorker understands", () => {
    expect(
      promptText([
        { type: "text", text: "first" },
        { type: "text", text: "" },
        { type: "resource_link", uri: "file:///a.ts" },
        { type: "resource", resource: { uri: "file:///b.ts", text: "inline" } },
        { type: "image", data: "…", mimeType: "image/png" },
      ]),
    ).toBe("first\n\nfile:///a.ts\n\ninline");
    expect(promptText(undefined)).toBe("");
    expect(
      promptImages([
        { type: "text", text: "look" },
        { type: "image", data: "QUJD", mimeType: "image/jpeg" },
        { type: "image", data: "data:image/webp;base64,WFla" },
      ]),
    ).toEqual([
      { type: "image", data: "QUJD", mimeType: "image/jpeg" },
      { type: "image", data: "WFla", mimeType: "image/webp" },
    ]);
  });
});

describe("permission modes", () => {
  it("exposes mode configOption and bypasses/accepts permissions according to mode", async () => {
    const home = mkdtempSync(join(tmpdir(), "tw-perm-test-"));
    const asked: string[] = [];
    try {
      const runtime = new TangWorkerRuntime({
        home,
        cwd: home,
        emit: (method, params) => {
          if (method === "request.permission") {
            asked.push(String(params.requestId ?? ""));
            runtime.replyPermission({
              sessionId: String(params.sessionId ?? ""),
              requestId: String(params.requestId ?? ""),
              outcome: "deny",
            });
          }
        },
      });
      const created = await runtime.createSession({ cwd: home });
      const options = created.configOptions as unknown as { id: string; category: string; currentValue: string }[];
      const modeOpt = options.find((o) => o.id === "mode");
      expect(modeOpt?.category).toBe("mode");
      expect(modeOpt?.currentValue).toBe("default");

      const internalAsk = (kind: "edit" | "execute") =>
        (
          runtime as unknown as {
            askPermission: (session: unknown, ask: unknown) => Promise<string>;
            sessionsById: Map<string, unknown>;
          }
        ).askPermission(
          (runtime as unknown as { sessionsById: Map<string, unknown> }).sessionsById.get(created.sessionId),
          { toolCallId: "tc-1", title: "Run", kind, rawInput: {} },
        );

      // default 模式：编辑与命令均需询问宿主
      expect(await internalAsk("execute")).toBe("deny");
      expect(asked.length).toBe(1);

      // acceptEdits 模式：自动放行编辑，但命令仍询问宿主
      await runtime.setConfig({ sessionId: created.sessionId, configId: "mode", value: "acceptEdits" });
      expect(await internalAsk("edit")).toBe("allow");
      expect(asked.length).toBe(1);
      expect(await internalAsk("execute")).toBe("deny");
      expect(asked.length).toBe(2);

      // bypassPermissions 模式：编辑与命令均直接放行，不触发宿主询问
      const updated = await runtime.setConfig({
        sessionId: created.sessionId,
        configId: "mode",
        value: "bypassPermissions",
      });
      const updatedOpts = updated.configOptions as unknown as { id: string; currentValue: string }[];
      expect(updatedOpts.find((o) => o.id === "mode")?.currentValue).toBe("bypassPermissions");
      expect(await internalAsk("edit")).toBe("allow");
      expect(await internalAsk("execute")).toBe("allow");
      expect(asked.length).toBe(2);

      await runtime.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("restricts thinking_level options and default to per-model configured tiers", async () => {
    const home = mkdtempSync(join(tmpdir(), "tw-think-test-"));
    try {
      writeFileSync(
        join(home, "settings.json"),
        JSON.stringify({
          defaultModel: "mygw/r1-pro",
          providers: {
            mygw: {
              name: "My Gateway",
              api: "openai-completions",
              baseUrl: "https://example.invalid/v1",
              enabled: true,
              models: [
                {
                  id: "r1-pro",
                  reasoning: true,
                  thinkingLevels: ["high", "max"],
                  thinkingLevel: "max",
                },
              ],
            },
          },
        }),
        "utf8",
      );
      const runtime = new TangWorkerRuntime({ home, cwd: home, emit: () => {} });
      const init = runtime.init();
      expect(init.models[0]?.thinkingLevels).toEqual(["high", "max"]);
      expect(init.models[0]?.defaultThinkingLevel).toBe("max");

      const created = await runtime.createSession({ cwd: home });
      const options = created.configOptions as unknown as {
        id: string;
        currentValue: string;
        options: { value: string }[];
      }[];
      const thinking = options.find((o) => o.id === "thinking_level");
      expect(thinking?.options.map((o) => o.value)).toEqual(["high", "max"]);
      expect(thinking?.currentValue).toBe("max");

      await runtime.setConfig({ sessionId: created.sessionId, configId: "thinking_level", value: "high" });
      await expect(
        runtime.setConfig({ sessionId: created.sessionId, configId: "thinking_level", value: "low" }),
      ).rejects.toThrow(/not enabled/);

      await runtime.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("mcp transports and skills", () => {
  it("resolves stdio, http, and sse MCP transports and normalizes headers", () => {
    expect(resolveTransportKind({ name: "fs", command: "npx", args: ["-y", "server"] })).toBe("stdio");
    expect(resolveTransportKind({ name: "remote", type: "http", url: "https://mcp.example.com/mcp" })).toBe("http");
    expect(resolveTransportKind({ name: "legacy", type: "sse", url: "https://mcp.example.com/sse" })).toBe("sse");
    expect(resolveTransportKind({ name: "inferred", url: "https://mcp.example.com" })).toBe("http");
    expect(resolveTransportKind({ name: "empty" })).toBeUndefined();
    expect(
      serverHeaders({
        name: "remote",
        type: "http",
        url: "https://mcp.example.com",
        headers: [
          { name: " Authorization ", value: "Bearer tok" },
          { name: "", value: "ignored" },
        ],
      }),
    ).toEqual({ Authorization: "Bearer tok" });
  });

  it("injects auto skills into system prompt, emits slash commands, and expands /skill prompts", async () => {
    const home = mkdtempSync(join(tmpdir(), "tw-skills-test-"));
    const events: { method: string; params: Record<string, unknown> }[] = [];
    try {
      const autoSkillPath = join(home, "auto-skill-SKILL.md");
      const slashSkillPath = join(home, "slash-skill-SKILL.md");
      writeFileSync(
        autoSkillPath,
        "---\nname: code-review\ndescription: Review diffs\n---\nAlways check edge cases.\n",
      );
      writeFileSync(slashSkillPath, "---\nname: deploy\ndescription: Run deploy\n---\nDeploy step 1.\n");

      const runtime = new TangWorkerRuntime({
        home,
        cwd: home,
        emit: (method, params) => events.push({ method, params }),
      });
      const created = await runtime.createSession({
        cwd: home,
        skills: [
          { name: "code-review", description: "Review diffs", path: autoSkillPath, mode: "auto", userInvocable: true },
          { name: "deploy", description: "Run deploy", path: slashSkillPath, mode: "slashOnly", userInvocable: true },
        ],
      });

      // 自动技能注入系统提示词，slashOnly 技能不占系统提示词上下文
      const session = (
        runtime as unknown as {
          sessionsById: Map<string, { agent: { state: { systemPrompt: string } } }>;
          expandSlashSkill: (s: unknown, text: string) => string;
        }
      ).sessionsById.get(created.sessionId)!;
      expect(session.agent.state.systemPrompt).toContain("## Available Skills");
      expect(session.agent.state.systemPrompt).toContain("code-review");
      expect(session.agent.state.systemPrompt).toContain(autoSkillPath);
      expect(session.agent.state.systemPrompt).not.toContain(slashSkillPath);

      // 会话创建后发出 event.commands 供前端 `/` 补全
      const cmdEvent = events.find((e) => e.method === "event.commands");
      const cmds = (cmdEvent?.params.commands as { name: string }[] | undefined) ?? [];
      expect(cmds.map((c) => c.name)).toEqual(["code-review", "deploy"]);

      // `/deploy prod` 展开为完整 SKILL.md 上下文
      const expanded = (
        runtime as unknown as { expandSlashSkill: (s: unknown, text: string) => string }
      ).expandSlashSkill(session, "/deploy prod");
      expect(expanded).toContain('<skill name="deploy"');
      expect(expanded).toContain("Deploy step 1.");
      expect(expanded).toContain("User request for /deploy:\nprod");

      await runtime.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("cleans generated titles and supports set_session_title tool emission", async () => {
    expect(cleanGeneratedTitle("<think>hmm</think>\n标题：「排查登录接口 500 报错」。")).toBe("排查登录接口 500 报错");
    expect(cleanGeneratedTitle('# Title: "Fix Webpack Build!"')).toBe("Fix Webpack Build");

    const home = mkdtempSync(join(tmpdir(), "tw-title-test-"));
    const events: { method: string; params: Record<string, unknown> }[] = [];
    try {
      const runtime = new TangWorkerRuntime({
        home,
        cwd: home,
        emit: (method, params) => events.push({ method, params }),
      });
      const created = await runtime.createSession({ cwd: home });
      const session = (
        runtime as unknown as {
          sessionsById: Map<
            string,
            {
              agent: { state: { tools: { name: string; execute: (id: string, args: unknown) => Promise<unknown> }[] } };
            }
          >;
        }
      ).sessionsById.get(created.sessionId)!;

      const renameTool = session.agent.state.tools.find((t) => t.name === "set_session_title");
      expect(renameTool).toBeDefined();
      await renameTool!.execute("tc-rename", { title: "查询北京今日天气。" });

      const infoEvent = events.find((e) => e.method === "event.session_info");
      expect(infoEvent?.params).toEqual({
        sessionId: created.sessionId,
        title: "查询北京今日天气",
        userNamed: true,
      });

      await runtime.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("classifies transient disconnect errors and retries up to 5 times with visible retry events", async () => {
    expect(isRetryableError("Request timed out.: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)")).toBe(true);
    expect(isRetryableError("HTTP 502 Bad Gateway")).toBe(true);
    expect(isRetryableError("429 Too Many Requests")).toBe(true);
    expect(isRetryableError("401 Unauthorized: invalid_api_key")).toBe(false);
    expect(isRetryableError("context_length_exceeded")).toBe(false);
    expect(MAX_TRANSIENT_RETRIES).toBe(5);

    const home = mkdtempSync(join(tmpdir(), "tw-retry-test-"));
    const events: { method: string; params: Record<string, unknown> }[] = [];
    try {
      const runtime = new TangWorkerRuntime({
        home,
        cwd: home,
        emit: (method, params) => events.push({ method, params }),
      });
      const created = await runtime.createSession({ cwd: home });
      const internal = runtime as unknown as {
        sessionsById: Map<
          string,
          {
            lastError: string | null;
            agent: {
              state: { messages: unknown[] };
              prompt: () => Promise<void>;
              continue: () => Promise<void>;
              waitForIdle: () => Promise<void>;
              abort: () => void;
            };
          }
        >;
        waitForRetry: () => Promise<boolean>;
      };
      // 测试中跳过真实等待时长，立即完成退避
      internal.waitForRetry = async () => true;
      const session = internal.sessionsById.get(created.sessionId)!;
      let calls = 0;
      const failOnce = async () => {
        calls += 1;
        session.lastError = "Request timed out.: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)";
        session.agent.state.messages.push({ role: "assistant", content: [], stopReason: "error" });
      };
      session.agent.prompt = failOnce;
      session.agent.continue = failOnce;
      session.agent.waitForIdle = async () => {};

      const res = await runtime.prompt({
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "继续测试" }],
      });

      // 首次请求 + 最多 5 次重试 = 共 6 次调用
      expect(calls).toBe(6);
      expect(res.stopReason).toBe("error");
      expect(res.error).toContain("Disconnected after 5 retries");

      const retryStarts = events.filter((e) => e.method === "event.retry" && typeof e.params.attempt === "number");
      expect(retryStarts.map((e) => e.params.attempt)).toEqual([1, 2, 3, 4, 5]);
      expect(retryStarts.every((e) => e.params.maxRetries === 5)).toBe(true);
      // 最终清空重试横幅并发出显式错误事件
      const lastRetry = events.filter((e) => e.method === "event.retry").at(-1);
      expect(lastRetry?.params.attempt).toBeUndefined();
      expect(events.some((e) => e.method === "event.error" && String(e.params.message).includes("5 retries"))).toBe(
        true,
      );

      await runtime.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
