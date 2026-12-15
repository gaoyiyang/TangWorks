import type { AgentEntry } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { Icon, IconButton, Spinner, T } from "@/ui";
import { AnsiStream, spanStyle } from "@/ui/ansi";
import clsx from "clsx";
import { memo, useLayoutEffect, useState } from "react";
import { AgentReply } from "../AgentReply";
import styles from "../Session.module.css";
import { useAgentSettings } from "../agentSettings";
import { formatDuration } from "../conversation";
import { Markdown, openPathLink } from "../Markdown";
import { normalizeAgentFilePath, subagentTitle, subagentWorking, type SubagentEntry } from "../model";
import { useRevealedText } from "../reveal";
import { toolDuration, toolRun } from "../timeline";
import { cancelTask } from "../store";
import { openChangeDiff } from "./ChangesTab";
import { Fold } from "./Folds";
import { liveTool } from "./conversationRows";
import { commandTitle, type RowTask, shortTitle, useNow } from "./shared";
import { collabToolKind, CollabToolRow } from "./CollabRows";
import { JsonTree, tryParseStructuredJson } from "./JsonTree";

const TOOL_ICONS: Record<string, string> = {
  read: "file",
  edit: "edit",
  delete: "minus",
  move: "edit",
  search: "search",
  execute: "terminal",
  fetch: "web",
  think: "todo",
  mcp: "plugin",
};

/**
 * 解析 MCP 工具调用的服务器名与干净的工具名：
 * 优先使用后端提取的 `entry.mcpServer`，同时兼容历史落盘数据中的
 * `MCP Tool <tool>`、`MCP · <server> / <tool>`、`mcp__<server>__<tool>`、`mcp_<server>_<tool>`。
 */
export function parseMcpDisplay(entry: Extract<AgentEntry, { type: "tool" }>): {
  isMcp: boolean;
  server: string | null;
  toolTitle: string;
} {
  const rawTitle = (entry.title || entry.kind).trim();
  const explicitServer = entry.mcpServer?.trim() || null;

  const stripPrefix = (s: string) => s.replace(/^MCP Tool\s+/i, "").trim();

  // `MCP · <server> / <tool>`
  const formatted = /^MCP\s*·\s*([^/\s]+)\s*\/\s*(.+)$/i.exec(rawTitle);
  if (formatted) {
    return {
      isMcp: true,
      server: explicitServer ?? formatted[1]!,
      toolTitle: formatted[2]!.trim(),
    };
  }

  const candidate = stripPrefix(rawTitle);
  // `mcp__<server>__<tool>`
  const doubleUnder = /^mcp__([^_][^]*?)__(.+)$/i.exec(candidate);
  if (doubleUnder) {
    return {
      isMcp: true,
      server: explicitServer ?? doubleUnder[1]!,
      toolTitle: doubleUnder[2]!.trim(),
    };
  }

  // `mcp_<server>_<tool>`（Antigravity eager MCP 工具命名）
  const singleUnder = /^mcp_([^_]+)_(.+)$/i.exec(candidate);
  if (singleUnder) {
    return {
      isMcp: true,
      server: explicitServer ?? singleUnder[1]!,
      toolTitle: singleUnder[2]!.trim(),
    };
  }

  if (entry.kind === "mcp" || explicitServer || /^MCP Tool\s+/i.test(rawTitle)) {
    return {
      isMcp: true,
      server: explicitServer,
      toolTitle: candidate || rawTitle,
    };
  }

  return { isMcp: false, server: null, toolTitle: rawTitle };
}

/** 若工具输出仅为一个 `file:///…` 路径（如 Antigravity 超大输出落盘文件），解析为可点击打开的本地路径。 */
function parseSingleFileUriOutput(output: string | null | undefined): string | null {
  if (!output) return null;
  const trimmed = output.trim();
  if (!/^file:\/\/\//i.test(trimmed) || trimmed.includes("\n")) return null;
  try {
    const u = new URL(trimmed);
    let path = decodeURIComponent(u.pathname);
    // Windows `file:///C:/...` -> `C:/...`
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    return path || null;
  } catch {
    return null;
  }
}

/** The first line of reasoning, without its Markdown emphasis: what a folded thought was about. */
function thoughtPreview(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line
    .replace(/^\s*(#+\s*|[-*]\s+)?/, "")
    .replace(/[*_`]+/g, "")
    .trim();
}

/** The agent's reasoning: open while it streams, folded after, as Settings › Agents › Chat says. */
export function ThoughtEntry({
  task,
  text,
  took,
  working,
  onDiagramDrawn,
}: {
  task: RowTask;
  text: string;
  /** How long the finished thought took, when its times are known. */
  took: number | null;
  working: boolean;
  onDiagramDrawn: () => void;
}) {
  const { thinking, smoothText } = useAgentSettings();
  // 手动点开的思考块保持展开；手动收起后同样尊重用户选择，不再被流式状态自动重开
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? (thinking === "expanded" || (thinking === "auto" && working));
  // Streaming reasoning in view is revealed at the reply's pace; folded, nothing is painted.
  const shown = useRevealedText(text, working && smoothText && open);
  useLayoutEffect(() => {
    if (working && open) onDiagramDrawn();
  }, [shown, working, open, onDiagramDrawn]);
  return (
    <div className={clsx(styles.process, styles.thoughtEntry)}>
      <Fold
        className={clsx(styles.thought, thinking === "auto" && working && styles.thoughtLive)}
        open={open}
        summary={
          <summary
            onClick={(e) => {
              // Fold 的点击处理在冒泡阶段切换 details.open；这里读切换前的状态取反
              const details = e.currentTarget.parentElement;
              setUserOpen(details instanceof HTMLDetailsElement ? !details.open : true);
            }}
          >
            <Icon name="chevron-right" size={12} className={styles.thoughtChevron} />
            {working ? (
              <span className={styles.shimmer}>
                <T>Thinking</T>
              </span>
            ) : (
              <span className={styles.thoughtPreview}>{thoughtPreview(text) || <T>Reasoning</T>}</span>
            )}
            {!working && took != null && took >= 1000 && (
              <span className={styles.thoughtTook}>{formatDuration(took)}</span>
            )}
          </summary>
        }
      >
        <div className={styles.thoughtBody}>
          <Markdown text={shown} cwd={task.cwd} onDiagramDrawn={onDiagramDrawn} />
        </div>
      </Fold>
    </div>
  );
}

/**
 * Where the title names `path`: the whitespace-delimited word that ends with its file name
 * ("Read src/pom.xml:12" → `src/pom.xml:12`), or null when the title doesn't name it.
 */
export function pathInTitle(title: string, path: string): { from: number; to: number } | null {
  const name = basename(path);
  if (!name) return null;
  const at = title.lastIndexOf(name);
  if (at < 0) return null;
  const before = title.slice(0, at);
  const from = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\t")) + 1;
  const rest = title.slice(at + name.length);
  const end = rest.search(/\s/);
  return { from, to: at + name.length + (end < 0 ? rest.length : end) };
}

function ToolOutput({ text }: { text: string }) {
  if (!text.includes("\x1b")) return text;
  return new AnsiStream().parse(text).map((span, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- ANSI spans follow their order in the output.
    <span key={index} style={spanStyle(span)}>
      {span.text}
    </span>
  ));
}

export const ToolEntry = memo(function ToolEntry({
  task,
  entry,
}: {
  task: RowTask;
  entry: Extract<AgentEntry, { type: "tool" }>;
}) {
  const { expandToolOutput } = useAgentSettings();
  const tx = useTx();
  if (collabToolKind(entry.title)) {
    return (
      <div className={clsx(styles.process, styles.toolEntry)}>
        <CollabToolRow entry={entry} />
      </div>
    );
  }
  const live = liveTool(entry);
  const took = toolDuration(entry);
  const mcp = parseMcpDisplay(entry);
  const effectiveKind = mcp.isMcp ? "mcp" : entry.kind;
  const run = effectiveKind === "execute" ? toolRun(entry) : null;
  // Commands lose the `cd <dir> &&` agents start them with; another folder shows as a tag.
  // The structured command, when the agent sent one, names what ran better than a generic title ("Run command").
  const commandText = effectiveKind === "execute" ? entry.command?.trim() || run?.command || null : null;
  // 对齐 Codeg：`rg` / `grep` 返回 exit 1 且无错误输出代表“无匹配项”，中性提示而非红色失败
  const isSearchNoMatch =
    effectiveKind === "execute" &&
    run?.exitCode === 1 &&
    !!commandText &&
    /(?:^|\s|\/)(?:rg|grep|ag|ack|findstr)\b/i.test(commandText) &&
    !(run.output && /error:|fatal:|permission denied/i.test(run.output));
  const jsonInput = !commandText ? tryParseStructuredJson(entry.input) : undefined;
  const jsonOutput = !commandText ? tryParseStructuredJson(entry.output) : undefined;
  const fileOutputPath = !commandText ? parseSingleFileUriOutput(entry.output) : null;
  const fullTitle =
    commandText ??
    (mcp.isMcp ? (mcp.server ? `MCP · ${mcp.server} / ${mcp.toolTitle}` : mcp.toolTitle) : entry.title || entry.kind);
  const { title, dir } =
    effectiveKind === "execute"
      ? commandTitle(task, fullTitle)
      : { title: shortTitle(task, mcp.isMcp ? mcp.toolTitle : entry.title || entry.kind), dir: null };
  const locations = effectiveKind === "execute" ? [] : entry.locations.slice(0, 3);
  // A title that already names a file ("Read src/pom.xml") links that name instead of repeating it.
  const named = locations.map((path) => ({ path, span: pathInTitle(title, path) }));
  const inTitle = named.find((n) => n.span);
  const links = named.filter((n) => !n.span).map((n) => n.path);
  const openLocation = (path: string) =>
    openPathLink({
      path: normalizeAgentFilePath(path, task.cwd),
    });
  const head = (
    <>
      <Icon name={TOOL_ICONS[effectiveKind] ?? "run"} size={14} className={styles.toolKindIcon} />
      {mcp.isMcp && (
        <span className={styles.mcpBadge} title={mcp.server ? `MCP: ${mcp.server}` : "MCP"}>
          {mcp.server ? `MCP · ${mcp.server}` : "MCP"}
        </span>
      )}
      {dir && (
        <span className={styles.toolDir} title={dir}>
          {basename(dir)}
        </span>
      )}
      <span className={clsx(styles.toolTitle, inTitle?.span && styles.toolTitleWithPath)} title={fullTitle}>
        {inTitle?.span ? (
          <>
            {inTitle.span.from > 0 && (
              <span className={styles.toolTitleAffix}>{title.slice(0, inTitle.span.from)}</span>
            )}
            <button
              type="button"
              className={styles.toolTitlePath}
              title={inTitle.path}
              onClick={(e) => {
                e.preventDefault();
                openLocation(inTitle.path);
              }}
            >
              {title.slice(inTitle.span.from, inTitle.span.to)}
            </button>
            {inTitle.span.to < title.length && (
              <span className={styles.toolTitleAffix}>{title.slice(inTitle.span.to)}</span>
            )}
          </>
        ) : (
          title
        )}
      </span>
      {links.map((path) => (
        <button
          key={path}
          type="button"
          className={styles.toolPath}
          title={path}
          onClick={(e) => {
            e.preventDefault();
            openLocation(path);
          }}
        >
          {basename(path)}
        </button>
      ))}
      {entry.diffs.map((d) => (
        <button
          key={d.path}
          type="button"
          className={styles.toolDiff}
          title={d.path}
          onClick={(e) => {
            e.preventDefault();
            void openChangeDiff(task, normalizeAgentFilePath(d.path, task.cwd));
          }}
        >
          <span className={styles.added}>+{d.added}</span> <span className={styles.removed}>−{d.removed}</span>
        </button>
      ))}
      {run?.exitCode != null && run.exitCode !== 0 && !isSearchNoMatch && (
        <span className={styles.exitCode} title={tx("Exit code")}>
          {run.exitCode}
        </span>
      )}
      {isSearchNoMatch && (
        <span className={styles.muted} title={tx("Search exited with 1 (no matches)")}>
          {tx("No matches")}
        </span>
      )}
      <span className={styles.toolEnd}>
        {took != null && <span className={styles.muted}>{formatDuration(took)}</span>}
        {live ? (
          <Spinner size={10} className={styles.toolSpinner} label={tx("Running")} />
        ) : entry.status === "failed" && !isSearchNoMatch ? (
          <Icon name="error" size={12} />
        ) : (
          (entry.status === "completed" || isSearchNoMatch) && (
            <Icon name="check" size={12} className={styles.toolDone} />
          )
        )}
      </span>
    </>
  );
  const className = clsx(styles.process, styles.toolEntry);
  const hasBody = Boolean(entry.output || entry.input);
  if (!hasBody)
    return (
      <div className={className}>
        <div className={styles.tool}>
          <span className={styles.toolChevronSpacer} aria-hidden="true" />
          {head}
        </div>
      </div>
    );
  return (
    <div className={className}>
      <Fold
        className={styles.toolDetails}
        open={live || expandToolOutput}
        // A `!` command the user ran from the composer: its output is what they asked for.
        defaultOpen={entry.id.startsWith("shell-")}
        summary={
          <summary className={styles.tool}>
            <Icon name="chevron-right" size={12} className={styles.toolChevron} />
            {head}
          </summary>
        }
      >
        {commandText ? (
          <div className={styles.terminalBlock}>
            <pre className={styles.terminalCommand}>
              <span className={styles.prompt}>$</span> {commandText}
            </pre>
            {run?.output && (
              <pre className={styles.terminalOutput}>
                <ToolOutput text={run.output} />
              </pre>
            )}
          </div>
        ) : (
          <>
            {entry.input && (
              <>
                <div className={styles.toolSectionLabel}>
                  <T>Input</T>
                </div>
                {jsonInput !== undefined ? (
                  <JsonTree data={jsonInput} raw={entry.input} />
                ) : (
                  <pre className={styles.output}>
                    <ToolOutput text={entry.input} />
                  </pre>
                )}
              </>
            )}
            {entry.output && (
              <>
                {entry.input && (
                  <div className={styles.toolSectionLabel}>
                    <T>Output</T>
                  </div>
                )}
                {fileOutputPath ? (
                  <button
                    type="button"
                    className={styles.fileOutputLink}
                    title={tx("Open output file")}
                    onClick={() => openPathLink({ path: fileOutputPath })}
                  >
                    <Icon name="file" size={13} />
                    <span>{fileOutputPath}</span>
                  </button>
                ) : jsonOutput !== undefined ? (
                  <JsonTree data={jsonOutput} raw={entry.output} />
                ) : (
                  <pre className={styles.output}>
                    <ToolOutput text={entry.output} />
                  </pre>
                )}
              </>
            )}
          </>
        )}
      </Fold>
    </div>
  );
});

function SubagentStatusIcon({ status }: { status: SubagentEntry["status"] }) {
  switch (status) {
    case "running":
      return <Spinner size={11} />;
    case "needsInput":
      return <Icon name="warning" size={13} label="Needs input" />;
    case "done":
      return <Icon name="check" size={13} className={styles.done} label="Done" />;
    case "cancelled":
      return <Icon name="minus" size={13} className={styles.muted} label="Stopped" />;
    case "failed":
      return <Icon name="close" size={13} className={styles.removed} label="Failed" />;
  }
}

/** A subagent in its parent's conversation: what it does, its latest step, what it was asked and answered. */
export function SubagentCard({
  task,
  entry,
  onOpen,
  onDiagramDrawn,
}: {
  task: RowTask;
  entry: SubagentEntry;
  onOpen: () => void;
  onDiagramDrawn: () => void;
}) {
  const tx = useTx();
  const working = subagentWorking(entry.status);
  const now = useNow(working ? 1000 : 60_000);
  const time = entry.startedMs == null ? null : (entry.endedMs ?? now) - entry.startedMs;
  const title = subagentTitle(entry);
  return (
    <div className={styles.subagent}>
      <div className={styles.subagentHead}>
        <button
          type="button"
          className={styles.subagentOpen}
          onClick={onOpen}
          title={tx("Open the subagent's conversation")}
        >
          {/* 展开箭头放在最左侧，与 SubagentBar 左侧返回按钮以及思考/工具折叠行保持同一触发侧 */}
          <Icon name="chevron-right" size={12} className={styles.muted} />
          <SubagentStatusIcon status={entry.status} />
          <Icon name="toolwindow-agents" size={14} className={styles.muted} />
          <span className={styles.subagentTitle}>{title}</span>
          {entry.description && entry.description !== title && (
            <span className={styles.subagentDescription}>{entry.description}</span>
          )}
          <span className={styles.subagentMeta}>
            {[
              entry.tools > 0 && `${entry.tools} ${tx(entry.tools === 1 ? "tool call" : "tool calls")}`,
              time != null && formatDuration(Math.max(0, time)),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </button>
        {working && entry.cancellable && (
          <IconButton
            icon="stop"
            title="Stop Subagent"
            size="small"
            onClick={() => void cancelTask(task.id, entry.id)}
          />
        )}
      </div>
      {working && entry.activity && (
        <div className={styles.subagentActivity} title={entry.activity}>
          {shortTitle(task, entry.activity)}
        </div>
      )}
      {entry.error && (
        <div className={styles.error} role="alert">
          <Icon name="error" size={14} />
          <span>{entry.error}</span>
        </div>
      )}
      {entry.prompt && (
        <Fold
          className={styles.subagentSection}
          summary={
            <summary>
              <T>Task</T>
            </summary>
          }
        >
          <div className={styles.thoughtText}>{entry.prompt}</div>
        </Fold>
      )}
      {entry.reply && (
        <Fold
          className={styles.subagentSection}
          summary={
            <summary>
              <T>Result</T>
            </summary>
          }
        >
          <div className={styles.subagentReply}>
            <AgentReply text={entry.reply} cwd={task.cwd} task={task} onDiagramDrawn={onDiagramDrawn} />
          </div>
        </Fold>
      )}
    </div>
  );
}

/** The subagents of the conversation still at work, to look in on. */
export function WorkingSubagents({ entries, onOpen }: { entries: AgentEntry[] | null; onOpen: (id: string) => void }) {
  const tx = useTx();
  const working = (entries ?? []).filter((e): e is SubagentEntry => e.type === "subagent" && subagentWorking(e.status));
  if (!working.length) return null;
  return (
    <div className={styles.subagentStrip} aria-label={tx("Subagents at work")}>
      {working.map((e) => (
        <button
          key={e.id}
          type="button"
          className={styles.subagentChip}
          onClick={() => onOpen(e.id)}
          title={e.activity ?? undefined}
        >
          <SubagentStatusIcon status={e.status} />
          <span className={styles.subagentChipTitle}>{subagentTitle(e)}</span>
        </button>
      ))}
    </div>
  );
}
