import { describe, expect, it } from "vitest";
import { decode, encode, promptText } from "../src/protocol.js";

describe("protocol", () => {
  it("round-trips a host request", () => {
    const message = { type: "request" as const, id: "1", method: "init", params: { home: "/tmp/tw" } };
    const decoded = decode(encode(message));
    expect(decoded).toEqual(message);
  });

  it("reads worker responses, events and permission replies", () => {
    expect(decode('{"type":"response","id":"7","result":{"ok":true}}')).toEqual({
      type: "response",
      id: "7",
      result: { ok: true },
      error: undefined,
    });
    expect(decode('{"type":"event","method":"event.tool_end","params":{"sessionId":"s"}}')).toEqual({
      type: "event",
      method: "event.tool_end",
      params: { sessionId: "s" },
    });
  });

  it("rejects anything that is not a TangWorker message", () => {
    expect(decode("")).toBeNull();
    expect(decode("   ")).toBeNull();
    expect(decode("not json")).toBeNull();
    expect(decode("[]")).toBeNull();
    expect(decode('{"type":"request"}')).toBeNull();
    expect(decode('{"type":"noise","id":"1"}')).toBeNull();
  });

  it("keeps an error message and drops a malformed one", () => {
    expect(decode('{"type":"response","id":"1","error":{"message":"boom"}}')).toEqual({
      type: "response",
      id: "1",
      result: undefined,
      error: { message: "boom", code: undefined },
    });
    expect(decode('{"type":"response","id":"1","error":{"nope":1}}')?.type).toBe("response");
  });

  it("joins the prompt blocks TangWorker understands", () => {
    expect(
      promptText([
        { type: "text", text: "first" },
        { type: "text", text: "" },
        { type: "resource_link", uri: "file:///a.ts" },
        { type: "resource", resource: { uri: "file:///b.ts", text: "inline" } },
        { type: "image", data: "…", mimeType: "image/png" },
      ]),
    ).toBe("first\n\nfile:///a.ts\n\ninline");
    expect(promptText(undefined)).toBe("");
  });
});
