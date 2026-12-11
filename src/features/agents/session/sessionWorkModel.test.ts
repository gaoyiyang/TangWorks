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
        type: "user",
        id: "u-1",
        text: "Run background tasks",
      },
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
      {
        type: "tool",
        id: "tc-3",
        title: "Run schedule",
        status: "running",
        output: "",
      },
    ] as unknown as AgentEntry[];

    // 会话运行中：本轮发起的异步子代理、后台命令与 Run schedule 均应可见并可点开查看
    const runningSummary = collectSessionWork(baseTask, entries, [baseTask]);
    expect(runningSummary.subagents).toHaveLength(1);
    expect(runningSummary.subagents[0]?.logPath).toBe("C:/Users/test/transcript.jsonl");
    expect(runningSummary.backgroundTasks).toHaveLength(2);
    expect(runningSummary.backgroundTasks[0]?.logPath).toBe("C:/Users/test/task-5474.log");
    expect(runningSummary.runningCount).toBe(3);
    expect(runningSummary.total).toBe(3);

    // 会话结束后（status: ready）：已完成的异步工具自动隐藏，不再常驻挂在输入区上方
    const readyTask = { ...baseTask, status: "ready" } as unknown as AgentTask;
    const completedEntries = entries.map((e) =>
      e.type === "tool" ? { ...e, status: "completed" } : e,
    ) as AgentEntry[];
    const readySummary = collectSessionWork(readyTask, completedEntries, [readyTask]);
    expect(readySummary.subagents).toHaveLength(0);
    expect(readySummary.backgroundTasks).toHaveLength(0);
    expect(readySummary.total).toBe(0);
  });
});
