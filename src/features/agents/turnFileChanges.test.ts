import { describe, expect, it } from "vitest";
import type { AgentEntry } from "@/bindings";
import { normalizeOpenFilePath } from "@/editor/core/controller";
import { collectTurnFileChanges, normalizeAgentFilePath, replyFileChanges } from "./model";

function userEntry(text: string, steered = false): AgentEntry {
  return {
    type: "user",
    text,
    attachments: [],
    images: [],
    sentMs: 1000,
    doneMs: 2000,
    steered,
    recovery: null,
    retryAttempt: null,
  };
}

function agentEntry(text: string): AgentEntry {
  return { type: "agent", text };
}

function toolEntry(overrides: Partial<Extract<AgentEntry, { type: "tool" }>>): Extract<AgentEntry, { type: "tool" }> {
  return {
    type: "tool",
    id: "t1",
    title: "Edit file",
    kind: "edit",
    status: "completed",
    command: null,
    output: null,
    locations: [],
    diffs: [],
    images: [],
    startedMs: 1000,
    endedMs: 1500,
    ...overrides,
  };
}

describe("Windows leading-slash path normalization", () => {
  it("strips leading slash before Windows drive letters and file:/// prefix", () => {
    expect(normalizeOpenFilePath("/D:/work/project/TangWorks/.github/workflows/build-macos-dmg.yml")).toBe(
      "D:/work/project/TangWorks/.github/workflows/build-macos-dmg.yml",
    );
    expect(normalizeOpenFilePath("file:///D:/work/project/TangWorks/README.md")).toBe(
      "D:/work/project/TangWorks/README.md",
    );
    expect(normalizeOpenFilePath("D:\\work\\project\\TangWorks\\a.ts")).toBe("D:/work/project/TangWorks/a.ts");
    expect(normalizeOpenFilePath("/Users/me/project/a.ts")).toBe("/Users/me/project/a.ts");
    expect(normalizeOpenFilePath("//server/share/a.ts")).toBe("//server/share/a.ts");
  });

  it("resolves relative paths against cwd and strips leading /D:/", () => {
    expect(normalizeAgentFilePath(".github/workflows/build-macos-dmg.yml", "D:\\work\\project\\TangWorks")).toBe(
      "D:/work/project/TangWorks/.github/workflows/build-macos-dmg.yml",
    );
    expect(normalizeAgentFilePath("/D:/work/project/TangWorks/src/main.tsx", "D:/work/project/TangWorks")).toBe(
      "D:/work/project/TangWorks/src/main.tsx",
    );
  });
});

describe("per-turn modified files aggregation (Codeg ReplyArtifacts)", () => {
  it("groups modified files per user turn, ignores read-only tools, and maps to each turn's final reply", () => {
    const entries: AgentEntry[] = [
      userEntry("Turn 1: inspect and edit workflow"),
      toolEntry({
        id: "r1",
        kind: "read",
        title: "Read Cargo.toml",
        locations: ["/D:/work/project/TangWorks/Cargo.toml"],
      }),
      toolEntry({
        id: "e1",
        kind: "edit",
        title: "Edit build-macos-dmg.yml",
        locations: ["/D:/work/project/TangWorks/.github/workflows/build-macos-dmg.yml"],
        diffs: [{ path: "/D:/work/project/TangWorks/.github/workflows/build-macos-dmg.yml", added: 6, removed: 2 }],
      }),
      toolEntry({
        id: "e2",
        kind: "edit",
        title: "Edit build-macos-dmg.yml again",
        diffs: [{ path: ".github/workflows/build-macos-dmg.yml", added: 4, removed: 1 }],
      }),
      agentEntry("Working on it…"),
      agentEntry("Done with turn 1."),
      userEntry("Turn 2: create file without diff payload"),
      toolEntry({
        id: "w1",
        kind: "edit",
        title: "Write src/newFile.ts",
        locations: ["src/newFile.ts"],
        diffs: [],
      }),
      agentEntry("Created src/newFile.ts."),
    ];

    const byTurn = collectTurnFileChanges(entries, "D:/work/project/TangWorks");
    expect(byTurn).toHaveLength(2);
    expect(byTurn[0]).toEqual([
      {
        path: "D:/work/project/TangWorks/.github/workflows/build-macos-dmg.yml",
        added: 10,
        removed: 3,
        kind: "modified",
      },
    ]);
    expect(byTurn[1]).toEqual([
      {
        path: "D:/work/project/TangWorks/src/newFile.ts",
        added: 0,
        removed: 0,
        kind: "added",
      },
    ]);

    const byReply = replyFileChanges(entries, "D:/work/project/TangWorks");
    // Turn 1 final reply is index 5 (not intermediate index 4); Turn 2 final reply is index 8
    expect(byReply.has(4)).toBe(false);
    expect(byReply.get(5)).toEqual(byTurn[0]);
    expect(byReply.get(8)).toEqual(byTurn[1]);
  });
});
