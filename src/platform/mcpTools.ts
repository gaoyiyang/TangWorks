/**
 * Built-in IDE MCP tool categories and default streamlined selection.
 * Mirrors `DEFAULT_MCP_DISABLED_TOOLS` in `crates/ide-core/src/settings.rs`:
 * by default only build, problem-check, run, and workspace-root tools are exposed,
 * while file read/edit/search/debug/vcs/http/devcontainer/automation tools are off
 * until explicitly enabled by the user.
 */

export interface McpToolSummaryLike {
  name: string;
  description?: string | null;
}

export interface McpToolCategorySpec {
  id: string;
  label: string;
  tools: readonly string[];
}

export const MCP_TOOL_CATEGORIES: readonly McpToolCategorySpec[] = [
  {
    id: "buildAndCheck",
    label: "Build & Code Check",
    tools: ["build_project", "check_files", "get_file_problems", "get_project_problems"],
  },
  {
    id: "run",
    label: "Run & Commands",
    tools: [
      "get_run_configurations",
      "execute_run_configuration",
      "run_command",
      "wait_for_run",
      "read_run_output",
      "get_run_status",
      "send_run_input",
      "stop_run",
      "list_runs",
    ],
  },
  {
    id: "workspace",
    label: "Workspace",
    tools: ["get_workspace_roots", "get_agent_session"],
  },
  {
    id: "files",
    label: "File Reading & Tree",
    tools: ["read_file", "list_directory_tree"],
  },
  {
    id: "editing",
    label: "File Editing & Refactoring",
    tools: [
      "create_new_file",
      "apply_patch",
      "reformat_file",
      "optimize_imports",
      "rename_refactoring",
      "open_file_in_editor",
    ],
  },
  {
    id: "editors",
    label: "Open Editors",
    tools: ["get_all_open_file_paths", "get_current_file"],
  },
  {
    id: "search",
    label: "Search",
    tools: ["search_text", "search_regex", "search_symbol", "search_file"],
  },
  {
    id: "symbols",
    label: "Code Intelligence",
    tools: ["get_symbol_info", "find_references", "get_call_hierarchy"],
  },
  {
    id: "debug",
    label: "Debugger",
    tools: [
      "xdebug_get_debugger_status",
      "xdebug_start_debugger_session",
      "xdebug_control_session",
      "xdebug_list_breakpoints",
      "xdebug_set_breakpoint",
      "xdebug_remove_breakpoint",
      "xdebug_run_to_line",
      "xdebug_get_threads",
      "xdebug_get_stack",
      "xdebug_get_frame_values",
      "xdebug_get_value_by_path",
      "xdebug_evaluate_expression",
      "xdebug_set_variable",
    ],
  },
  {
    id: "vcs",
    label: "Git / VCS",
    tools: ["get_repositories", "git_status", "git_diff"],
  },
  {
    id: "http",
    label: "HTTP Client",
    tools: ["http_list_requests", "http_run_request"],
  },
  {
    id: "devcontainer",
    label: "Dev Container",
    tools: ["devcontainer_status", "devcontainer_logs", "devcontainer_up", "devcontainer_exec", "devcontainer_stop"],
  },
  {
    id: "automations",
    label: "Automations",
    tools: [
      "list_automations",
      "preview_automation_schedule",
      "save_automation",
      "control_automation",
      "schedule_next_run",
    ],
  },
];

/** Default enabled categories: Build & Code Check, Run & Commands, and Workspace roots. */
const DEFAULT_ENABLED_CATEGORY_IDS = new Set(["buildAndCheck", "run", "workspace"]);

/** Built-in IDE MCP tools disabled by default. Must stay in sync with Rust `DEFAULT_MCP_DISABLED_TOOLS`. */
export const DEFAULT_MCP_DISABLED_TOOLS: readonly string[] = MCP_TOOL_CATEGORIES.filter(
  (c) => !DEFAULT_ENABLED_CATEGORY_IDS.has(c.id),
).flatMap((c) => [...c.tools]);

const CATEGORY_BY_TOOL = new Map<string, string>(
  MCP_TOOL_CATEGORIES.flatMap((c) => c.tools.map((name) => [name, c.id] as const)),
);

export interface GroupedMcpTools<T extends McpToolSummaryLike = McpToolSummaryLike> {
  id: string;
  label: string;
  tools: T[];
  enabledCount: number;
}

/** Groups MCP tools into ordered categories and filters by search query (name or description). */
export function groupMcpTools<T extends McpToolSummaryLike>(
  tools: readonly T[],
  disabledSet: ReadonlySet<string>,
  query: string,
): GroupedMcpTools<T>[] {
  const q = query.trim().toLowerCase();
  const matched = q
    ? tools.filter((t) => t.name.toLowerCase().includes(q) || (t.description ?? "").toLowerCase().includes(q))
    : tools;

  const buckets = new Map<string, T[]>();
  for (const tool of matched) {
    const catId = CATEGORY_BY_TOOL.get(tool.name) ?? "plugins";
    const list = buckets.get(catId);
    if (list) list.push(tool);
    else buckets.set(catId, [tool]);
  }

  const result: GroupedMcpTools<T>[] = [];
  for (const cat of MCP_TOOL_CATEGORIES) {
    const list = buckets.get(cat.id);
    if (!list || list.length === 0) continue;
    result.push({
      id: cat.id,
      label: cat.label,
      tools: list,
      enabledCount: list.filter((t) => !disabledSet.has(t.name)).length,
    });
  }
  const pluginTools = buckets.get("plugins");
  if (pluginTools && pluginTools.length > 0) {
    result.push({
      id: "plugins",
      label: "Plugin Tools",
      tools: pluginTools,
      enabledCount: pluginTools.filter((t) => !disabledSet.has(t.name)).length,
    });
  }
  return result;
}

/** Toggles a single tool's disabled state and returns a new sorted deduplicated list. */
export function toggleMcpToolDisabled(current: readonly string[], name: string): string[] {
  const set = new Set(current);
  if (set.has(name)) set.delete(name);
  else set.add(name);
  return [...set].sort();
}

/** Toggles an entire category: if any tool in it is disabled, enables all; otherwise disables all. */
export function toggleMcpCategoryDisabled(current: readonly string[], toolNames: readonly string[]): string[] {
  const set = new Set(current);
  const anyDisabled = toolNames.some((n) => set.has(n));
  if (anyDisabled) {
    for (const n of toolNames) set.delete(n);
  } else {
    for (const n of toolNames) set.add(n);
  }
  return [...set].sort();
}
