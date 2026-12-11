/**
 * 汇总单个会话中的所有子代理（Subagents / Delegations / agy `invoke_subagent`）
 * 与后台任务（`task.background` / 后台命令工具），供输入区上方的互动胶囊弹窗展示与点开查看。
 */

import type { AgentEntry, AgentTask } from "@/bindings";
import { isBusy, subagentTitle } from "../model";

export type SessionWorkKind = "delegation" | "subagent" | "tool_subagent" | "host_bg" | "tool_bg";

export type SessionWorkStatus = "running" | "needsInput" | "completed" | "failed";

export interface SessionWorkItem {
  key: string;
  kind: SessionWorkKind;
  id: string;
  title: string;
  subtitle?: string;
  status: SessionWorkStatus;
  /** 本地日志或 transcript 文件绝对路径（存在时点击直接在侧滑抽屉打开查看） */
  logPath?: string;
  /** 可折叠/预览的文本输出 */
  output?: string;
}

export interface SessionWorkSummary {
  subagents: SessionWorkItem[];
  backgroundTasks: SessionWorkItem[];
  runningCount: number;
  waitingCount: number;
  total: number;
}

/** 将 `file:///C:/...` 或 `file:///...` 规范化为本地绝对路径 */
function fileUriToPath(uri: string): string {
  const cleaned = uri.trim().replace(/[),.;]+$/, "");
  if (!cleaned.startsWith("file://")) return cleaned;
  let path = cleaned.slice("file://".length);
  // Windows: file:///C:/Users/... -> C:/Users/...
  if (/^\/[A-Za-z]:\//.test(path)) {
    path = path.slice(1);
  }
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** 从工具输出文本中提取 Antigravity `invoke_subagent` 的 conversationId / logAbsoluteUri */
function parseInvokeSubagentMeta(output: string): { id?: string; logPath?: string } {
  let id: string | undefined;
  let logPath: string | undefined;
  const idMatch = output.match(/"conversationId"\s*:\s*"([^"]+)"/);
  if (idMatch?.[1]) id = idMatch[1];
  const logMatch = output.match(/"logAbsoluteUri"\s*:\s*"(file:\/\/[^"]+)"/);
  if (logMatch?.[1]) logPath = fileUriToPath(logMatch[1]);
  return { id, logPath };
}

/** 从后台命令工具输出中提取 taskId 与 logPath */
function parseBackgroundToolMeta(output: string): { taskId?: string; logPath?: string } {
  let taskId: string | undefined;
  let logPath: string | undefined;
  const idMatch = output.match(/task id:\s*([^\s\r\n]+)/i);
  if (idMatch?.[1]) taskId = idMatch[1];
  const logMatch = output.match(/Task logs are available at:\s*(file:\/\/[^\s\r\n]+)/i);
  if (logMatch?.[1]) logPath = fileUriToPath(logMatch[1]);
  return { taskId, logPath };
}

function mapToolStatus(status: string): SessionWorkStatus {
  if (status === "running" || status === "pending") return "running";
  if (status === "failed" || status === "error") return "failed";
  return "completed";
}

function mapTaskStatus(status: AgentTask["status"]): SessionWorkStatus {
  if (status === "needsInput") return "needsInput";
  if (isBusy(status)) return "running";
  if (status === "failed") return "failed";
  return "completed";
}

/**
 * 收集当前会话的全部子代理与后台任务，按「进行中优先、最近优先」排序。
 */
export function collectSessionWork(
  task: AgentTask,
  entries: readonly AgentEntry[] | null,
  allTasks: Iterable<AgentTask>,
): SessionWorkSummary {
  const subagents: SessionWorkItem[] = [];
  const backgroundTasks: SessionWorkItem[] = [];

  // 1. 委派子会话（delegation）
  for (const child of allTasks) {
    if (child.parentTaskId === task.id && child.relation === "delegation") {
      subagents.push({
        key: `del:${child.id}`,
        kind: "delegation",
        id: child.id,
        title: child.title || child.id,
        subtitle: child.provider,
        status: mapTaskStatus(child.status),
      });
    }
  }

  // 2. 宿主上报的后台任务（Claude/Codex 等原生驱动）
  for (const bg of task.background ?? []) {
    if (bg.kind === "local_agent") continue;
    backgroundTasks.push({
      key: `host-bg:${bg.id}`,
      kind: "host_bg",
      id: bg.id,
      title: bg.description || bg.id,
      subtitle: bg.kind ?? undefined,
      status: "running",
    });
  }

  // 3. 对话流中的原生 Subagent 条目与 Antigravity 工具型子代理 / 后台命令 / 定时器
  // 定位当前回合起点（最后一条 user 消息之后），用于判断异步启动型工具是否仍属于当前运行中的回合
  const entryList = entries ?? [];
  let lastUserIdx = -1;
  for (let i = entryList.length - 1; i >= 0; i--) {
    if (entryList[i]?.type === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const taskBusy = isBusy(task.status);

  for (let idx = 0; idx < entryList.length; idx++) {
    const entry = entryList[idx]!;
    const inCurrentTurn = taskBusy && idx > lastUserIdx;
    if (entry.type === "subagent") {
      const status: SessionWorkStatus =
        entry.status === "needsInput"
          ? "needsInput"
          : entry.status === "running"
            ? "running"
            : entry.status === "failed"
              ? "failed"
              : "completed";
      subagents.push({
        key: `sub:${entry.id}`,
        kind: "subagent",
        id: entry.id,
        title: subagentTitle(entry),
        subtitle: entry.kind ?? undefined,
        status,
      });
    } else if (entry.type === "tool") {
      const titleLower = entry.title.toLowerCase();
      const output = entry.output ?? "";
      const rawStatus = mapToolStatus(entry.status);
      if (titleLower.includes("invoke_subagent")) {
        const meta = parseInvokeSubagentMeta(output);
        // Antigravity 的 invoke_subagent 是异步启动工具，启动后工具条目会很快变为 completed，
        // 在当前回合仍处于运行态期间保持显示为 running，回合结束后自动消失。
        const status: SessionWorkStatus = rawStatus === "completed" && inCurrentTurn ? "running" : rawStatus;
        subagents.push({
          key: `tool-sub:${entry.id}`,
          kind: "tool_subagent",
          id: meta.id ?? entry.id,
          title: entry.title.replace(/^run\s+/i, ""),
          subtitle: meta.id ? meta.id.slice(0, 8) : undefined,
          status,
          logPath: meta.logPath,
          output: output || undefined,
        });
      } else if (
        output.includes("Tool is running as a background task") ||
        titleLower === "run schedule" ||
        titleLower.startsWith("schedule ")
      ) {
        const meta = parseBackgroundToolMeta(output);
        const status: SessionWorkStatus = rawStatus === "completed" && inCurrentTurn ? "running" : rawStatus;
        backgroundTasks.push({
          key: `tool-bg:${entry.id}`,
          kind: "tool_bg",
          id: meta.taskId ?? entry.id,
          title: entry.title,
          subtitle: meta.taskId ? meta.taskId.split("/").pop() : undefined,
          status,
          logPath: meta.logPath,
          output: output || undefined,
        });
      }
    }
  }

  // 进行中 / 待确认排在最前面；仅保留正在运行中或等待确认的活跃项，已完成的不再常驻挂在输入区上方
  const isActive = (s: SessionWorkStatus) => s === "needsInput" || s === "running";
  const activeSubagents = subagents.filter((i) => isActive(i.status));
  const activeBackgroundTasks = backgroundTasks.filter((i) => isActive(i.status));

  const rank = (s: SessionWorkStatus) => (s === "needsInput" ? 0 : 1);
  activeSubagents.sort((a, b) => rank(a.status) - rank(b.status));
  activeBackgroundTasks.sort((a, b) => rank(a.status) - rank(b.status));

  const all = [...activeSubagents, ...activeBackgroundTasks];
  const runningCount = all.length;
  const waitingCount = all.filter((i) => i.status === "needsInput").length;

  return {
    subagents: activeSubagents,
    backgroundTasks: activeBackgroundTasks,
    runningCount,
    waitingCount,
    total: all.length,
  };
}
