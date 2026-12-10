import { describe, expect, it } from "vitest";
import type { AgentEntry, AgentTask } from "@/bindings";
import { collectSessionWork } from "./sessionWorkModel";

const baseTask = {
  id: "parent-1",
  title: "Main",
  provider: "antigravity",
  status: "running",
  background: [],
} as unknown as AgentTask;

describe("collectSessionWork", () => {
  it("extracts agy invoke_subagent and background command tools with log paths", () => {
    const entries = [
      {
        type: "tool",
        id: "tc-1",
        title: "Run invoke_subagent",
        status: "completed",
        output: JSON.stringify({
          conversationId: "d3cbfc0c-4c45-4a99-afff-f1aaa293631b",
          logAbsoluteUri: "file:///C:/Users/test/transcript.jsonl",
        }),
      },
      {
        type: "tool",
        id: "tc-2",
        title: "cargo test -p ide-tools",
        status: "running",
        output:
          "Tool is running as a background task with task id: conv/task-5474\nTask logs are available at: file:///C:/Users/test/task-5474.log",
      },
    ] as unknown as AgentEntry[];

    const summary = collectSessionWork(baseTask, entries, [baseTask]);
    expect(summary.subagents).toHaveLength(1);
    expect(summary.subagents[0]?.id).toBe("d3cbfc0c-4c45-4a99-afff-f1aaa293631b");
    expect(summary.subagents[0]?.logPath).toBe("C:/Users/test/transcript.jsonl");
    expect(summary.backgroundTasks).toHaveLength(1);
    expect(summary.backgroundTasks[0]?.status).toBe("running");
    expect(summary.backgroundTasks[0]?.logPath).toBe("C:/Users/test/task-5474.log");
    expect(summary.runningCount).toBe(1);
    expect(summary.total).toBe(2);
  });
});
