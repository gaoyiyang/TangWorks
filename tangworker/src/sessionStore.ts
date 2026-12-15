/**
 * Session persistence: one JSON-lines file per session under `<TANGWORKER_HOME>/sessions`.
 *
 * A file holds the transcript in order, one `{"message": …}` record per line, so a session
 * survives a restart and can be forked or rolled back by rewriting its file.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";

export interface SessionRecord {
  message: Message;
  ts: number;
}

function safeName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]/g, "-");
  return cleaned.length > 0 ? cleaned : "session";
}

export class SessionStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(this.dir, { recursive: true });
  }

  path(sessionId: string): string {
    return join(this.dir, `${safeName(sessionId)}.jsonl`);
  }

  exists(sessionId: string): boolean {
    return existsSync(this.path(sessionId));
  }

  list(): string[] {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => name.slice(0, -".jsonl".length))
      .sort();
  }

  /** The session's messages; an unknown session is an empty one. */
  load(sessionId: string): Message[] {
    return this.read(sessionId).map((record) => record.message);
  }

  read(sessionId: string): SessionRecord[] {
    let text: string;
    try {
      text = readFileSync(this.path(sessionId), "utf8");
    } catch {
      return [];
    }
    const records: SessionRecord[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { message?: Message; ts?: number };
        if (parsed && typeof parsed === "object" && parsed.message && typeof parsed.message === "object") {
          records.push({ message: parsed.message, ts: typeof parsed.ts === "number" ? parsed.ts : 0 });
        }
      } catch {
        // A torn last line (the process died mid-write) is dropped, not fatal.
      }
    }
    return records;
  }

  append(sessionId: string, message: Message): void {
    const records = this.read(sessionId);
    records.push({ message, ts: Date.now() });
    this.write(sessionId, records);
  }

  write(sessionId: string, records: SessionRecord[]): void {
    const path = this.path(sessionId);
    mkdirSync(this.dir, { recursive: true });
    const text = records.map((record) => JSON.stringify(record)).join("\n");
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, text.length > 0 ? `${text}\n` : "", "utf8");
    renameSync(temporary, path);
  }

  /** Copies `from` to a new session id and returns it; the copy starts with the same transcript. */
  fork(from: string, to: string): string {
    this.write(to, this.read(from));
    return to;
  }

  /**
   * Drops the last `turns` user turns and everything after them; returns the kept messages.
   * Rolling back more turns than the session has keeps the first user turn only.
   */
  rollback(sessionId: string, turns: number): Message[] {
    const records = this.read(sessionId);
    if (turns <= 0 || records.length === 0) return records.map((record) => record.message);
    const userIndexes: number[] = [];
    records.forEach((record, index) => {
      if (record.message.role === "user") userIndexes.push(index);
    });
    if (userIndexes.length === 0) {
      this.write(sessionId, []);
      return [];
    }
    const drop = Math.min(turns, userIndexes.length);
    const cut = userIndexes[userIndexes.length - drop];
    const kept = records.slice(0, cut);
    this.write(sessionId, kept);
    return kept.map((record) => record.message);
  }

  delete(sessionId: string): void {
    try {
      writeFileSync(this.path(sessionId), "", "utf8");
    } catch {
      // Deleting a session that was never written is not an error.
    }
  }
}
