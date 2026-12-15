/** Pure helpers: task grouping, entry updates, labels. */
import type { AgentEntry, AgentStatus, AgentSubagentStatus, AgentTask, InterruptionReason } from "@/bindings";
import { isIconName } from "@/ui/icons";

export const SESSION_KIND = "agent-session";
export const HOME_KIND = "agent-home";
export const HOME_KEY = "agent:new";
export const AUTOMATIONS_KIND = "agent-automations";
export const AUTOMATIONS_KEY = "agent:automations";
export const TOOL_WINDOW = "agents";
/** MIME of a dragged agent task (a tree row or the docked conversation bar): the payload is the task id. */
export const TASK_DRAG = "application/x-openidea-agent-task";
/** MIME of a dragged custom agent task group header: the payload is the group id. */
export const GROUP_DRAG = "application/x-openidea-agent-group";
/** Settings › Agents › Agent Setup. */
export const REGISTRY_PAGE = "agents.list";
/** Settings › Agents › TangWorker: dedicated provider & model capability management page. */
export const TANGWORKER_PAGE = "agents.tangworker";
/** The Settings folder holding the agent pages. */
export const AGENTS_GROUP = "Agents";
/** Settings › Agents › Agent Plugins: composite agent bundles (skills, MCP, rules, hooks). */
export const AGENT_PLUGINS_PAGE = "agents.plugins";
/** Settings › Agents › MCP Connections. */
export const MCP_PAGE = "agents.mcpServers";
/** Settings › Agents › Skills: every CLI's SKILL.md folders and their modes. */
export const SKILLS_PAGE = "agents.skills";
/** Settings › Agents › Memory: instructions, path-scoped rules, and auto-memories across agents. */
export const MEMORY_PAGE = "agents.memory";
/** Settings › Agents › Automations: background scheduler, OS login service, misfire & worktree GC. */
export const AUTOMATIONS_PAGE = "agents.automations";
/** Settings › Agents › Command Rules. */
export const POLICY_PAGE = "agents.policy";

export const sessionKey = (task: string) => `agent:${task}`;
/** A task's Changes editor tab: its changed files and their diffs. */
export const CHANGES_KIND = "agent-changes";
export const changesKey = (task: string) => `agent-changes:${task}`;

/** Key of a conversation in the entries store: the task's own, or its subagent `subagent`'s. */
export const entriesKey = (task: string, subagent: string | null) => (subagent ? `${task}/${subagent}` : task);

export type SubagentEntry = Extract<AgentEntry, { type: "subagent" }>;

/** The card of subagent `id` in its parent's `entries`. */
export const findSubagent = (entries: AgentEntry[] | undefined, id: string) =>
  entries?.find((e): e is SubagentEntry => e.type === "subagent" && e.id === id);

export const subagentWorking = (s: AgentSubagentStatus) => s === "running" || s === "needsInput";

/** "Explore", else what it was started for. */
export const subagentTitle = (e: SubagentEntry) => e.title ?? e.description ?? "Subagent";

export function subagentStatusLabel(s: AgentSubagentStatus): string {
  switch (s) {
    case "running":
      return "Running";
    case "needsInput":
      return "Needs input";
    case "done":
      return "Done";
    case "cancelled":
      return "Stopped";
    case "failed":
      return "Failed";
  }
}

/** Suggests an agent-file id for a display name (`"My Agent!"` → `"my-agent"`). */
export function slugifyId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The agent a Hermes profile runs as: `hermes` for `default`, else `hermes-<slug>` (`hermes -p <name> acp`). */
export const hermesAgentId = (profile: string) => (profile === "default" ? "hermes" : `hermes-${slugifyId(profile)}`);

/** Providers whose logo is another provider's: legacy and ACP-adapter ids of the same agent. */
const ICON_ALIASES: Record<string, string> = {
  "claude-acp": "claude",
  "codex-acp": "codex",
  "kimi-code": "kimi",
  "opencode-v2": "opencode",
  antigravity: "antigravity-acp",
  codebuddy: "codebuddy-code",
  grok: "grok-build",
  pi: "pi-acp",
};

/** The agent's logo; custom agents get the generic agents icon, Hermes profiles Hermes'. */
export function providerIcon(provider: string): string {
  const id = ICON_ALIASES[provider] ?? (provider.startsWith("hermes-") ? "hermes" : provider);
  return isIconName(`agent-${id}`) ? `agent-${id}` : "toolwindow-agents";
}

/** 非 ACP 原生驱动智能体（内置 TangWorker 与原生 CLI 协议），连接状态栏应展示引擎状态而非 ACP。 */
const NATIVE_ENGINE_PROVIDERS: ReadonlySet<string> = new Set(["tangworker", "claude", "codex", "copilot"]);
export const isNativeEngineProvider = (provider: string) => NATIVE_ENGINE_PROVIDERS.has(provider);

export const isBusy = (s: AgentStatus) => s === "running" || s === "starting" || s === "needsInput";

export const isInterrupted = (t: Pick<AgentTask, "status" | "interrupted"> | null | undefined) =>
  t?.status === "ready" && !!t.interrupted;

export const isWaitingForNetwork = (t: Pick<AgentTask, "status" | "retry"> | null | undefined) =>
  !!t && isBusy(t.status) && t.retry?.deadlineMs != null;

export interface TaskGroup {
  status: "needsInput" | "failed" | "limited" | "running" | "interrupted" | "ready" | "automated" | "archived";
  label: string;
  tasks: AgentTask[];
}

/** Groups in attention order: what waits for the user comes first; non-urgent automated runs sit in their own group. */
const GROUPS: Array<[TaskGroup["status"], string, AgentStatus[]]> = [
  ["needsInput", "Needs Input", ["needsInput"]],
  ["failed", "Failed", ["failed"]],
  ["limited", "Usage Limit", ["limited"]],
  ["running", "Running", ["running", "starting"]],
  ["interrupted", "Interrupted", []],
  ["ready", "Ready to Review", ["ready"]],
  ["automated", "Automations", []],
  ["archived", "Archived", ["archived"]],
];

const STATUS_RANK: Record<AgentStatus, number> = {
  needsInput: 0,
  failed: 1,
  limited: 2,
  running: 3,
  starting: 3,
  ready: 5,
  archived: 6,
};

/** The group a status is shown in (`starting` runs). */
const groupStatus = (status: AgentStatus): TaskGroup["status"] =>
  GROUPS.find(([, , members]) => members.includes(status))?.[0] ?? "ready";

/** Whether an automated task needs immediate attention and should escalate out of `Automations`. */
export const isUrgentTask = (task: Pick<AgentTask, "status">): boolean =>
  task.status === "needsInput" || task.status === "failed" || task.status === "limited";

/** The group a task is shown in (`ready` with `interrupted` goes to `interrupted`; non-urgent, non-archived automated tasks go to `automated`). */
export const taskGroupStatus = (
  task: Pick<AgentTask, "status" | "interrupted" | "automation">,
): TaskGroup["status"] => {
  if (task.status === "archived") return "archived";
  if (task.automation && !isUrgentTask(task)) return "automated";
  return isInterrupted(task) ? "interrupted" : groupStatus(task.status);
};

export const taskAttentionRank = (task: Pick<AgentTask, "status" | "interrupted">): number =>
  isInterrupted(task) ? 4 : (STATUS_RANK[task.status] ?? 6);

/** Display title in the task list: strips auto-generated `(#N)` suffix on automated tasks since `#runNumber` is shown separately. */
export function taskDisplayTitle(task: Pick<AgentTask, "title" | "automation">): string {
  const auto = task.automation;
  if (!auto) return task.title;
  const prefix = `${auto.automationName} (#`;
  if (task.title.startsWith(prefix) && task.title.endsWith(")")) {
    const num = task.title.slice(prefix.length, -1);
    if (num.length > 0 && /^\d+$/.test(num)) return auto.automationName;
  }
  return task.title;
}

/** Active sections sort by creation time (newest first) so turns don't reshuffle rows. */
export const compareTaskCreated = (a: AgentTask, b: AgentTask): number =>
  (b.createdMs ?? b.updatedMs ?? 0) - (a.createdMs ?? a.updatedMs ?? 0) || (b.updatedMs ?? 0) - (a.updatedMs ?? 0);

/** Archived tasks sort by last update (newest first) so a just-archived task appears at the top. */
export const compareTaskUpdated = (a: AgentTask, b: AgentTask): number =>
  (b.updatedMs ?? b.createdMs ?? 0) - (a.updatedMs ?? a.createdMs ?? 0);

export function groupTasks(tasks: Iterable<AgentTask>): TaskGroup[] {
  const list = [...tasks];
  return GROUPS.map(([status, label]) => ({
    status,
    label,
    tasks: list
      .filter((t) => taskGroupStatus(t) === status)
      .sort(
        status === "archived"
          ? compareTaskUpdated
          : status === "automated"
            ? (a, b) => taskAttentionRank(a) - taskAttentionRank(b) || compareTaskUpdated(a, b)
            : compareTaskCreated,
      ),
  })).filter((g) => g.tasks.length > 0);
}

/** Whether `task` runs outside the project root (its own worktree, or an imported subfolder). */
export const hasTaskTerminal = (task: AgentTask, projectRoot?: string | null) =>
  task.isolation === "worktree" || (!!projectRoot && task.cwd !== projectRoot);

/** `entries` with `entry` at `index` (appended when `index` is the length; gaps wait for a reload). */
export function upsertEntry(entries: AgentEntry[], index: number, entry: AgentEntry): AgentEntry[] | null {
  if (index > entries.length) return null;
  const next = entries.slice();
  next[index] = entry;
  return next;
}

/** `shown` with `text`, which follows its first `from` units, added; `null` when `shown` is too short to take it. */
function grown(shown: string, from: number, text: string): string | null {
  if (shown.length < from) return null;
  return shown.length >= from + text.length ? shown : shown + text.slice(shown.length - from);
}

/**
 * `entries` with `text` appended to the message at `index` (or to the output of the tool call
 * there), which read its first `from` UTF-16 units when the backend last sent it; `null` when
 * the copy here can't take it (a gap, or another kind of entry), so the conversation is
 * loaded again. A copy loaded while the text streamed may already hold some of it.
 */
export function appendEntry(entries: AgentEntry[], index: number, from: number, text: string): AgentEntry[] | null {
  const entry = entries[index];
  let next: AgentEntry;
  if (entry?.type === "tool") {
    const output = grown(entry.output ?? "", from, text);
    if (output === null) return null;
    if (output === entry.output) return entries;
    next = { ...entry, output };
  } else if (entry?.type === "agent" || entry?.type === "thought") {
    const added = grown(entry.text, from, text);
    if (added === null) return null;
    if (added === entry.text) return entries;
    next = { ...entry, text: added };
  } else {
    return null;
  }
  const copy = entries.slice();
  copy[index] = next;
  return copy;
}

/** "agent/fix-lexer" → "fix-lexer". */
export const branchLabel = (branch: string | null) => (branch ?? "").replace(/^agent\//, "");

export function statusLabel(s: AgentStatus): string {
  switch (s) {
    case "starting":
      return "Starting";
    case "running":
      return "Running";
    case "needsInput":
      return "Needs input";
    case "ready":
      return "Ready";
    case "failed":
      return "Failed";
    case "limited":
      return "Usage limit";
    case "archived":
      return "Archived";
  }
}

export function taskStatusLabel(task: Pick<AgentTask, "status" | "interrupted" | "retry">): string {
  if (isWaitingForNetwork(task)) return "Waiting for network";
  if (isInterrupted(task)) return "Interrupted";
  return statusLabel(task.status);
}

export function interruptionBannerText(reason: InterruptionReason, wasWaitingForInput = false): string {
  if (wasWaitingForInput) return "Interrupted while waiting for your approval.";
  switch (reason) {
    case "windowClose":
      return "Interrupted when the project window closed.";
    case "quit":
      return "Interrupted when OpenIDEA quit.";
    case "restart":
      return "Interrupted when OpenIDEA restarted.";
    case "backendUpgrade":
      return "Interrupted when the OpenIDEA backend upgraded.";
    case "backendStop":
      return "Interrupted when the OpenIDEA backend stopped.";
    case "unexpectedExit":
      return "Interrupted when OpenIDEA exited unexpectedly.";
    case "cursorCapacity":
      return "Cursor is still at capacity. Automatic retries have stopped.";
    case "networkTimeout":
      return "Paused after the network retry window expired.";
  }
}

export function recoveryDividerLabel(reason: InterruptionReason): string {
  switch (reason) {
    case "windowClose":
      return "Resumed after window close";
    case "quit":
      return "Resumed after OpenIDEA quit";
    case "restart":
      return "Resumed after OpenIDEA restart";
    case "backendUpgrade":
      return "Resumed after backend upgrade";
    case "backendStop":
      return "Resumed after backend stop";
    case "unexpectedExit":
      return "Resumed after unexpected exit";
    case "cursorCapacity":
      return "Retry after Cursor capacity limit";
    case "networkTimeout":
      return "Resumed after network drop";
  }
}

/** Index of each turn-starting message in `entries`: its turn's number (messages steered into a running turn don't start one). */
export function turnNumbers(entries: AgentEntry[]): Map<number, number> {
  const out = new Map<number, number>();
  entries.forEach((e, i) => {
    if (e.type === "user" && !e.steered) out.set(i, out.size);
  });
  return out;
}

export interface ReplyTurn {
  turn: number;
  prompt: Extract<AgentEntry, { type: "user" }>;
  steered: boolean;
}

export interface ReplyTimes {
  sentMs: number | null;
  doneMs: number | null;
}

/** 单轮对话中实际修改/新增/删除的文件及其行数统计（对齐 Codeg `FileChangeStat`）。 */
export interface TurnFileChange {
  path: string;
  added: number;
  removed: number;
  kind: "added" | "modified" | "deleted";
}

/**
 * 规范化智能体工具上报的文件路径：
 * - 去掉本地 `file:///` / `file://localhost/` 协议头并解码百分号编码；
 * - 去掉 Windows 盘符前多余的前导斜杠（`/D:/work/...` -> `D:/work/...`），避免 Windows `os error 123`；
 * - 统一 Windows 盘符路径中的反斜杠为 `/`；
 * - 相对路径基于当前会话 `cwd` 解析为绝对路径。
 */
export function normalizeAgentFilePath(raw: string, cwd?: string): string {
  let s = raw.trim();
  if (!s) return s;
  if (/^file:\/\//i.test(s)) {
    const local = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(s);
    if (local?.[1]) {
      try {
        s = decodeURIComponent(local[1]);
      } catch {
        s = local[1];
      }
    }
  }
  // 去掉 Windows 盘符前的前导斜杠（如 `/D:/work/...` 或 `/C:\work\...`）
  s = s.replace(/^\/+(?=[A-Za-z]:[\\/])/, "");
  if (/^[A-Za-z]:[\\/]/.test(s)) {
    return s.replace(/\\/g, "/");
  }
  // Windows 项目下 Agent 工具日志常返回带前导斜杠的仓库相对路径（如 `/src/foo.ts`），拼接到 cwd 下而非当作无效根路径
  const cwdTrimmed = cwd?.trim().replace(/^\/+(?=[A-Za-z]:[\\/])/, "") ?? "";
  const isWindowsCwd = /^[A-Za-z]:[\\/]/.test(cwdTrimmed);
  if (s.startsWith("\\\\")) {
    return s;
  }
  if (s.startsWith("/")) {
    if (isWindowsCwd && !s.startsWith("//")) {
      const base = cwdTrimmed.replace(/\\/g, "/").replace(/\/+$/, "");
      return `${base}/${s.replace(/^\/+/, "")}`;
    }
    return s;
  }
  if (cwdTrimmed) {
    const base = cwdTrimmed.replace(/\\/g, "/").replace(/\/+$/, "");
    if (base) return `${base}/${s.replace(/\\/g, "/").replace(/^\.\//, "")}`;
  }
  return s.replace(/\\/g, "/");
}

function recordTurnFile(
  map: Map<string, TurnFileChange>,
  rawPath: string,
  cwd: string | undefined,
  added: number,
  removed: number,
  hintKind: "added" | "modified" | "deleted",
) {
  const path = normalizeAgentFilePath(rawPath, cwd);
  if (!path) return;
  const key = /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path;
  const prev = map.get(key);
  if (!prev) {
    map.set(key, { path, added, removed, kind: hintKind });
    return;
  }
  prev.added += added;
  prev.removed += removed;
  if (hintKind === "deleted") {
    prev.kind = "deleted";
  } else if (prev.kind === "added" && hintKind === "modified" && prev.removed > 0) {
    prev.kind = "modified";
  }
}

/**
 * 按每轮用户提问聚合该轮所有工具调用修改/新增/删除的文件（仅包含写操作与 diff，不含只读 `read`）。
 * 返回与 `turnNumbers(entries)` 对应的每轮文件列表（索引即 `turn` 编号）。
 */
export function collectTurnFileChanges(entries: AgentEntry[], cwd?: string): TurnFileChange[][] {
  const turns: Map<string, TurnFileChange>[] = [];
  let current: Map<string, TurnFileChange> | null = null;
  for (const entry of entries) {
    if (entry.type === "user") {
      if (!entry.steered) {
        current = new Map();
        turns.push(current);
      }
      continue;
    }
    if (entry.type !== "tool" || !current) continue;
    const isDelete = entry.kind === "delete";
    const isWriteLike = entry.kind === "edit" || entry.kind === "delete" || entry.kind === "move";
    const seenInTool = new Set<string>();
    for (const d of entry.diffs ?? []) {
      if (!d.path) continue;
      const norm = normalizeAgentFilePath(d.path, cwd);
      seenInTool.add(/^[A-Za-z]:\//.test(norm) ? norm.toLowerCase() : norm);
      const kind: TurnFileChange["kind"] = isDelete
        ? "deleted"
        : d.removed === 0 && d.added > 0 && /write|create|new/i.test(entry.title)
          ? "added"
          : "modified";
      recordTurnFile(current, d.path, cwd, d.added ?? 0, d.removed ?? 0, kind);
    }
    // 某些智能体（如部分 ACP 工具调用）仅上报 `kind: "edit" | "delete" | "move"` + `locations` 而未附带 `diffs`
    if (isWriteLike) {
      for (const loc of entry.locations ?? []) {
        if (!loc) continue;
        const norm = normalizeAgentFilePath(loc, cwd);
        const key = /^[A-Za-z]:\//.test(norm) ? norm.toLowerCase() : norm;
        if (seenInTool.has(key)) continue;
        const kind: TurnFileChange["kind"] = isDelete
          ? "deleted"
          : /write|create|new/i.test(entry.title)
            ? "added"
            : "modified";
        recordTurnFile(current, loc, cwd, 0, 0, kind);
      }
    }
  }
  return turns.map((m) => [...m.values()]);
}

/** 将每轮修改的文件映射到该轮最后一条 Agent 回复的 entry 索引（与 `replyTurns` 索引一致）。 */
export function replyFileChanges(entries: AgentEntry[], cwd?: string): Map<number, TurnFileChange[]> {
  const byTurn = collectTurnFileChanges(entries, cwd);
  const replies = replyTurns(entries);
  const out = new Map<number, TurnFileChange[]>();
  for (const [entryIndex, reply] of replies) {
    const files = byTurn[reply.turn];
    if (files && files.length > 0) out.set(entryIndex, files);
  }
  return out;
}

/** When the turn behind each agent reply was asked and finished, by entry index. */
export function replyTimes(entries: AgentEntry[]): Map<number, ReplyTimes> {
  const out = new Map<number, ReplyTimes>();
  let current: Extract<AgentEntry, { type: "user" }> | null = null;
  entries.forEach((entry, i) => {
    if (entry.type === "user" && !entry.steered) current = entry;
    else if (entry.type === "agent" && current)
      out.set(i, {
        sentMs: current.sentMs ?? null,
        doneMs: current.doneMs ?? null,
      });
  });
  return out;
}

/** Only the last reply of a turn offers actions that change the conversation. */
export function replyTurns(entries: AgentEntry[]): Map<number, ReplyTurn> {
  const out = new Map<number, ReplyTurn>();
  let current: ReplyTurn | null = null;
  let previous: number | null = null;
  let turn = 0;
  entries.forEach((entry, i) => {
    if (entry.type === "user") {
      if (!entry.steered) {
        current = { turn: turn++, prompt: entry, steered: false };
        previous = null;
      } else if (current) current.steered = true;
    } else if (entry.type === "agent" && entry.text.trim() && current) {
      if (previous !== null) out.delete(previous);
      out.set(i, current);
      previous = i;
    }
  });
  return out;
}

type ReplyTask = Pick<AgentTask, "status"> & {
  capabilities?: Pick<NonNullable<AgentTask["capabilities"]>, "fork" | "rollback">;
};

export function replyOperations(task: ReplyTask, reply: ReplyTurn | undefined, turnCount: number) {
  const idle = task.status !== "archived" && !isBusy(task.status) && !!reply;
  const latest = reply?.turn === turnCount - 1;
  const { fork = false, rollback = false } = task.capabilities ?? {};
  return {
    regenerate:
      idle &&
      latest &&
      rollback &&
      !reply.steered &&
      !!reply.prompt.text.trim() &&
      reply.prompt.attachments.length === (reply.prompt.images?.length ?? 0),
    fork: idle && fork && (rollback || latest),
  };
}

/** "3m", "2h", "5d" since `ms`. */
export function age(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}
