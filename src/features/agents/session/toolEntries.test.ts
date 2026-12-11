import { describe, expect, it } from "vitest";
import type { AgentEntry } from "@/bindings";
import { parseMcpDisplay, pathInTitle } from "./toolEntries";

type ToolEntryItem = Extract<AgentEntry, { type: "tool" }>;

const makeTool = (overrides: Partial<ToolEntryItem>): ToolEntryItem => ({
  type: "tool",
  id: "t1",
  title: "",
  kind: "execute",
  status: "completed",
  locations: [],
  output: null,
  diffs: [],
  ...overrides,
});

const span = (title: string, path: string) => {
  const at = pathInTitle(title, path);
  return at && title.slice(at.from, at.to);
};

describe("pathInTitle", () => {
  it("finds the word of the title that names the file", () => {
    expect(span("Read src/index.ts", "/repo/src/index.ts")).toBe("src/index.ts");
    expect(span("Read pom.xml", "/repo/pom.xml")).toBe("pom.xml");
    expect(span("Read src\\index.ts", "C:/repo/src/index.ts")).toBe("src\\index.ts");
    // A line suffix stays part of the link text.
    expect(span("Read src/a.ts (1 - 40)", "/repo/src/a.ts")).toBe("src/a.ts");
    expect(span("Read src/a.ts:12", "/repo/src/a.ts")).toBe("src/a.ts:12");
  });
  it("is null when the title doesn't name the file", () => {
    expect(pathInTitle("Search for foo", "/repo/src/a.ts")).toBeNull();
    expect(pathInTitle("Read", "/")).toBeNull();
  });
});

describe("parseMcpDisplay", () => {
  it("extracts server and clean tool name from structured mcpServer and naming patterns", () => {
    expect(parseMcpDisplay(makeTool({ title: "get_artboard_spec", kind: "mcp", mcpServer: "codesign-mcp" }))).toEqual({
      isMcp: true,
      server: "codesign-mcp",
      toolTitle: "get_artboard_spec",
    });

    expect(parseMcpDisplay(makeTool({ title: "mcp__dbx__dbx_execute_query", kind: "other" }))).toEqual({
      isMcp: true,
      server: "dbx",
      toolTitle: "dbx_execute_query",
    });

    expect(parseMcpDisplay(makeTool({ title: "mcp_OpenIDEA_get_workspace_roots", kind: "execute" }))).toEqual({
      isMcp: true,
      server: "OpenIDEA",
      toolTitle: "get_workspace_roots",
    });

    expect(parseMcpDisplay(makeTool({ title: "MCP Tool get_artboard_spec", kind: "execute" }))).toEqual({
      isMcp: true,
      server: null,
      toolTitle: "get_artboard_spec",
    });

    expect(parseMcpDisplay(makeTool({ title: "cargo test", kind: "execute" }))).toEqual({
      isMcp: false,
      server: null,
      toolTitle: "cargo test",
    });
  });
});
