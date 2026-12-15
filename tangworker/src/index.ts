/**
 * TangWorker's stdio entry point: one JSON object per line on stdin, one per line on stdout.
 *
 * Nothing else is ever written to stdout — diagnostics go to stderr — so the host can read
 * the stream as a protocol.
 */

import { createInterface } from "node:readline";
import { resolveHome } from "./config.js";
import { decode, encode } from "./protocol.js";
import type { HostRequest, JsonObject, WireMessage } from "./protocol.js";
import { TangWorkerRuntime, TANGWORKER_VERSION } from "./runtime.js";
import type { SessionParams } from "./protocol.js";

function write(message: WireMessage): void {
  process.stdout.write(`${encode(message)}\n`);
}

function emit(method: string, params: JsonObject): void {
  write({ type: "event", method, params });
}

function fail(id: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  write({ type: "response", id, error: { message } });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--version")) {
    process.stdout.write(`${TANGWORKER_VERSION}\n`);
    return;
  }

  let runtime: TangWorkerRuntime | undefined;
  const ensure = (home?: string): TangWorkerRuntime => {
    if (!runtime) {
      runtime = new TangWorkerRuntime({ home: home ?? resolveHome(), cwd: process.cwd(), emit });
    }
    return runtime;
  };

  const handle = async (request: HostRequest): Promise<unknown> => {
    const params = (request.params ?? {}) as Record<string, unknown>;
    switch (request.method) {
      case "init":
        return ensure(typeof params.home === "string" ? params.home : undefined).init();
      case "models.list":
        return ensure().listModels();
      case "session.create":
        return ensure().createSession(params as unknown as SessionParams);
      case "session.load":
        return ensure().loadSession(params as unknown as SessionParams);
      case "session.fork":
        return ensure().forkSession(params as unknown as SessionParams);
      case "session.prompt":
        return ensure().prompt(params as { sessionId?: string; prompt?: never[] });
      case "session.steer":
        return ensure().steer(params as { sessionId?: string; prompt?: never[] });
      case "session.cancel":
        return ensure().cancel(params as { sessionId?: string });
      case "session.rollback":
        return ensure().rollback(params as { sessionId?: string; turns?: number });
      case "session.set_config":
        return ensure().setConfig(params as { sessionId?: string; configId?: string; value?: string });
      case "mcp.configure":
        await ensure().configureMcp(params as { sessionId?: string });
        return {};
      case "permission.reply":
        runtime?.replyPermission(params as { sessionId?: string; requestId?: string; outcome?: string });
        return {};
      default:
        throw new Error(`unsupported method ${request.method}`);
    }
  };

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Serialize lifecycle/config requests, but run long-lived `session.prompt` concurrently and
  // execute control methods (`permission.reply`, `session.cancel`, `session.steer`) immediately
  // so they never deadlock behind an awaiting prompt turn.
  const IMMEDIATE_METHODS = new Set(["permission.reply", "session.cancel", "session.steer"]);
  let queue: Promise<void> = Promise.resolve();
  const inFlight = new Set<Promise<void>>();
  const dispatch = (message: HostRequest): Promise<void> => {
    const task = (async () => {
      try {
        const result = await handle(message);
        write({ type: "response", id: message.id, result: result as never });
      } catch (error) {
        fail(message.id, error);
      }
    })();
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
    return task;
  };
  lines.on("line", (line) => {
    const message = decode(line);
    if (!message || message.type !== "request") return;
    if (IMMEDIATE_METHODS.has(message.method)) {
      void dispatch(message);
      return;
    }
    if (message.method === "session.prompt") {
      // Wait for prior lifecycle ops (e.g. session.create/load) before starting the turn,
      // without blocking subsequent requests behind the turn's lifetime.
      const prev = queue;
      const task = prev.then(() => dispatch(message));
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
      return;
    }
    queue = queue.then(() => dispatch(message));
  });
  await new Promise<void>((resolve) => lines.on("close", () => resolve()));
  await queue;
  await Promise.allSettled([...inFlight]);
  await runtime?.close();
}

main().catch((error: unknown) => {
  process.stderr.write(`tangworker: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});
