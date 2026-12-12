/**
 * TangWorker's built-in tools: reading, searching, editing files and running commands.
 *
 * Every effect that leaves the workspace — writing a file, running a command — asks the
 * host first (`request.permission`), so TangWorks' own approval UI and `security.rs`
 * allow/deny lists decide, exactly as they do for the other agents.
 */

import { spawn } from "node:child_process";
import type { Dirent } from "node:fs";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

export type PermissionOutcome = "allow" | "deny";

export interface PermissionAsk {
  toolCallId: string;
  title: string;
  kind: "edit" | "execute" | "read" | "other";
  rawInput: Record<string, unknown>;
}

export interface ToolContext {
  cwd: string;
  requestPermission(ask: PermissionAsk): Promise<PermissionOutcome>;
}

export interface FileToolDetails {
  path?: string;
  locations?: { path: string; line?: number }[];
  diff?: { path: string; oldText: string; newText: string };
  command?: string;
  /** `todo_write` steps; the runtime turns them into a plan update. */
  plan?: { content: string; status: string }[];
  [key: string]: unknown;
}

const MAX_READ_BYTES = 400_000;
const MAX_OUTPUT_CHARS = 30_000;
const MAX_GREP_MATCHES = 200;
const MAX_GLOB_RESULTS = 500;
const IGNORED_DIRS = new Set([".git", "node_modules", "target", "dist", ".venv", "__pycache__"]);

function clamp(text: string, max = MAX_OUTPUT_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (${text.length - max} more characters)`;
}

function textResult(text: string, details: FileToolDetails, isError = false): AgentToolResult<FileToolDetails> {
  return { content: [{ type: "text", text: clamp(text) }], details, isError };
}

/** A line-based unified diff with three lines of context, as `git diff` prints it. */
export function unifiedDiff(path: string, oldText: string, newText: string): string {
  if (oldText === newText) return "";
  const oldLines = oldText.length === 0 ? [] : oldText.split("\n");
  const newLines = newText.length === 0 ? [] : newText.split("\n");
  const operations: { kind: " " | "-" | "+"; line: string }[] = [];
  // Longest common subsequence over lines; tool results are small enough for the table.
  const table: number[][] = Array.from({ length: oldLines.length + 1 }, () =>
    new Array<number>(newLines.length + 1).fill(0),
  );
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = newLines.length - 1; j >= 0; j--) {
      table[i][j] = oldLines[i] === newLines[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < oldLines.length && j < newLines.length) {
    if (oldLines[i] === newLines[j]) {
      operations.push({ kind: " ", line: oldLines[i] });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      operations.push({ kind: "-", line: oldLines[i] });
      i++;
    } else {
      operations.push({ kind: "+", line: newLines[j] });
      j++;
    }
  }
  while (i < oldLines.length) operations.push({ kind: "-", line: oldLines[i++] });
  while (j < newLines.length) operations.push({ kind: "+", line: newLines[j++] });

  const context = 3;
  const changed = operations.map((operation, index) => (operation.kind === " " ? -1 : index)).filter((i) => i >= 0);
  if (changed.length === 0) return "";
  const keep = new Set<number>();
  for (const index of changed) {
    for (let k = Math.max(0, index - context); k <= Math.min(operations.length - 1, index + context); k++) keep.add(k);
  }
  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  let previous = -2;
  for (const index of [...keep].sort((a, b) => a - b)) {
    if (previous !== -2 && index !== previous + 1) out.push("@@");
    out.push(`${operations[index].kind}${operations[index].line}`);
    previous = index;
  }
  return `${out.join("\n")}\n`;
}

function resolveIn(cwd: string, path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

function displayPath(cwd: string, path: string): string {
  const rel = relative(cwd, path);
  return rel.length > 0 && !rel.startsWith("..") ? rel : path;
}

function walk(root: string, visit: (path: string) => boolean | void, depth = 0): void {
  if (depth > 24) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true }) as unknown as Dirent[];
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walk(path, visit, depth + 1);
    } else if (entry.isFile()) {
      if (visit(path) === false) return;
    }
  }
}

/** `*`, `**`, `?` and `{a,b}` as a regular expression, matched against `/`-separated paths. */
export function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") i++;
        out += "(?:.*/)?";
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (char === "{") {
      const end = pattern.indexOf("}", i);
      if (end > i) {
        const alternatives = pattern.slice(i + 1, end).split(",");
        out += `(?:${alternatives.map((alternative) => alternative.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
        i = end;
      } else {
        out += "\\{";
      }
    } else if ("\\^$.|+()[]".includes(char)) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  return new RegExp(`^${out}$`);
}

export function createBuiltinTools(context: ToolContext): AgentTool<Record<string, unknown>, FileToolDetails>[] {
  const readFile: AgentTool<Record<string, unknown>, FileToolDetails> = {
    name: "read_file",
    label: "Read file",
    description: "Read a file's contents. Use it before editing a file you have not read yet.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, absolute or relative to the working directory." },
        offset: { type: "number", description: "First line to read (1-based)." },
        limit: { type: "number", description: "How many lines to read." },
      },
      required: ["path"],
    },
    execute: async (_toolCallId, rawParams) => {
      const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
      const path = resolveIn(context.cwd, String(params.path ?? ""));
      if (!existsSync(path)) return textResult(`No such file: ${path}`, { path }, true);
      const stat = statSync(path);
      if (stat.isDirectory()) return textResult(`${path} is a directory`, { path }, true);
      const raw = readFileSync(path, "utf8").slice(0, MAX_READ_BYTES);
      const lines = raw.split("\n");
      const start = Math.max(1, Number(params.offset ?? 1) || 1);
      const limit = Number(params.limit ?? lines.length) || lines.length;
      const shown = lines.slice(start - 1, start - 1 + limit);
      const numbered = shown.map((line, index) => `${start + index}\t${line}`).join("\n");
      return textResult(numbered, { path, locations: [{ path }] });
    },
  };

  const writeFile: AgentTool<Record<string, unknown>, FileToolDetails> = {
    name: "write_file",
    label: "Write file",
    description: "Create a file or replace its whole content.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, absolute or relative to the working directory." },
        content: { type: "string", description: "The complete new content of the file." },
      },
      required: ["path", "content"],
    },
    execute: async (toolCallId, rawParams) => {
      const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
      const path = resolveIn(context.cwd, String(params.path ?? ""));
      const content = String(params.content ?? "");
      const oldText = existsSync(path) ? readFileSync(path, "utf8") : "";
      const shown = displayPath(context.cwd, path);
      const outcome = await context.requestPermission({
        toolCallId,
        title: `Write ${shown}`,
        kind: "edit",
        rawInput: { path, content },
      });
      if (outcome !== "allow") return textResult(`The user denied writing ${shown}.`, { path }, true);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, "utf8");
      return textResult(`Wrote ${shown} (${content.length} characters).`, {
        path,
        locations: [{ path }],
        diff: { path, oldText, newText: content },
        patch: unifiedDiff(shown, oldText, content),
      });
    },
  };

  const editFile: AgentTool<Record<string, unknown>, FileToolDetails> = {
    name: "edit_file",
    label: "Edit file",
    description: "Replace an exact string in a file. `oldText` must occur exactly once.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, absolute or relative to the working directory." },
        oldText: { type: "string", description: "The exact text to replace, including its indentation." },
        newText: { type: "string", description: "The replacement text." },
      },
      required: ["path", "oldText", "newText"],
    },
    execute: async (toolCallId, rawParams) => {
      const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
      const path = resolveIn(context.cwd, String(params.path ?? ""));
      const oldText = String(params.oldText ?? "");
      const newText = String(params.newText ?? "");
      const shown = displayPath(context.cwd, path);
      if (!existsSync(path)) return textResult(`No such file: ${path}`, { path }, true);
      const before = readFileSync(path, "utf8");
      const occurrences = before.split(oldText).length - 1;
      if (occurrences !== 1) {
        return textResult(
          occurrences === 0
            ? `\`oldText\` was not found in ${shown}.`
            : `\`oldText\` occurs ${occurrences} times in ${shown}; make it unique.`,
          { path },
          true,
        );
      }
      const outcome = await context.requestPermission({
        toolCallId,
        title: `Edit ${shown}`,
        kind: "edit",
        rawInput: { path, oldText, newText },
      });
      if (outcome !== "allow") return textResult(`The user denied editing ${shown}.`, { path }, true);
      const after = before.replace(oldText, newText);
      writeFileSync(path, after, "utf8");
      return textResult(`Edited ${shown}.`, {
        path,
        locations: [{ path }],
        diff: { path, oldText: before, newText: after },
        patch: unifiedDiff(shown, before, after),
      });
    },
  };

  const glob: AgentTool<Record<string, unknown>, FileToolDetails> = {
    name: "glob",
    label: "Find files",
    description: "List files matching a glob pattern such as `src/**/*.ts`.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern relative to the working directory." },
        path: { type: "string", description: "Directory to search in; defaults to the working directory." },
      },
      required: ["pattern"],
    },
    execute: async (_toolCallId, rawParams) => {
      const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
      const root = resolveIn(context.cwd, String(params.path ?? "."));
      const pattern = String(params.pattern ?? "");
      const matcher = globToRegExp(pattern.replace(/^\.\//, ""));
      const found: string[] = [];
      walk(root, (path) => {
        const rel = relative(root, path).split("\\").join("/");
        if (matcher.test(rel) || matcher.test(rel.split("/").pop() ?? rel)) {
          found.push(rel);
          if (found.length >= MAX_GLOB_RESULTS) return false;
        }
      });
      const text = found.length > 0 ? found.sort().join("\n") : `No files match ${pattern}.`;
      return textResult(text, { path: root });
    },
  };

  const grep: AgentTool<Record<string, unknown>, FileToolDetails> = {
    name: "grep",
    label: "Search file contents",
    description: "Search file contents with a regular expression; prints `path:line: text`.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression to search for." },
        path: { type: "string", description: "Directory or file to search in; defaults to the working directory." },
        glob: { type: "string", description: "Only search files matching this glob." },
      },
      required: ["pattern"],
    },
    execute: async (_toolCallId, rawParams) => {
      const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
      const root = resolveIn(context.cwd, String(params.path ?? "."));
      let matcher: RegExp;
      try {
        matcher = new RegExp(String(params.pattern ?? ""), "m");
      } catch (error) {
        return textResult(`Invalid regular expression: ${(error as Error).message}`, { path: root }, true);
      }
      const fileMatcher = params.glob ? globToRegExp(String(params.glob)) : undefined;
      const matches: string[] = [];
      const locations: { path: string; line: number }[] = [];
      const search = (path: string): void => {
        const rel = relative(root, path).split("\\").join("/");
        if (fileMatcher && !fileMatcher.test(rel)) return;
        let text: string;
        try {
          if (statSync(path).size > MAX_READ_BYTES) return;
          text = readFileSync(path, "utf8");
        } catch {
          return;
        }
        const lines = text.split("\n");
        for (let index = 0; index < lines.length && matches.length < MAX_GREP_MATCHES; index++) {
          if (matcher.test(lines[index])) {
            matches.push(`${rel}:${index + 1}: ${lines[index].trim()}`);
            locations.push({ path, line: index + 1 });
          }
        }
      };
      if (existsSync(root) && statSync(root).isFile()) search(root);
      else walk(root, (path) => search(path));
      const text = matches.length > 0 ? matches.join("\n") : `No match for ${params.pattern}.`;
      return textResult(text, { path: root, locations });
    },
  };

  const bash: AgentTool<Record<string, unknown>, FileToolDetails> = {
    name: "bash",
    label: "Run command",
    description: "Run a shell command in the working directory and return its output.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to run." },
        cwd: { type: "string", description: "Directory to run it in; defaults to the working directory." },
        timeoutMs: { type: "number", description: "Give up after this many milliseconds." },
      },
      required: ["command"],
    },
    execute: async (toolCallId, rawParams, signal) => {
      const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
      const command = String(params.command ?? "");
      const cwd = resolveIn(context.cwd, String(params.cwd ?? "."));
      const outcome = await context.requestPermission({
        toolCallId,
        title: `Run ${command}`,
        kind: "execute",
        rawInput: { command, cwd },
      });
      if (outcome !== "allow") return textResult(`The user denied running: ${command}`, { command }, true);
      const timeoutMs = Number(params.timeoutMs ?? 120_000) || 120_000;
      const output = await new Promise<{ text: string; code: number | null }>((resolvePromise) => {
        const child = spawn(command, { shell: true, cwd, windowsHide: true });
        let text = "";
        const collect = (chunk: Buffer): void => {
          text += chunk.toString("utf8");
        };
        child.stdout?.on("data", collect);
        child.stderr?.on("data", collect);
        const timer = setTimeout(() => child.kill(), timeoutMs);
        const onAbort = (): void => {
          child.kill();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("close", (code) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolvePromise({ text, code });
        });
        child.on("error", (error) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolvePromise({ text: `${text}${error.message}`, code: null });
        });
      });
      const details: FileToolDetails = { command, cwd };
      const suffix = output.code === null ? "" : `\n(exit code ${output.code})`;
      return textResult(`${output.text}${suffix}`, details, output.code !== 0);
    },
  };

  const todoWrite: AgentTool<Record<string, unknown>, FileToolDetails> = {
    name: "todo_write",
    label: "Update plan",
    description: "Record the steps of the current task and their status (`pending`, `in_progress`, `completed`).",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "The plan's steps, in order.",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "What the step does." },
              status: { type: "string", description: "pending, in_progress or completed." },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["items"],
    },
    execute: async (_toolCallId, rawParams) => {
      const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
      const items = Array.isArray(params.items) ? params.items : [];
      const plan: { content: string; status: string }[] = items.map(
        (item: { content?: unknown; status?: unknown }) => ({
          content: String(item?.content ?? ""),
          status: String(item?.status ?? "pending"),
        }),
      );
      const text = plan.map((step) => `- [${step.status}] ${step.content}`).join("\n");
      return textResult(text.length > 0 ? text : "The plan is empty.", { plan });
    },
  };

  return [readFile, writeFile, editFile, glob, grep, bash, todoWrite];
}
