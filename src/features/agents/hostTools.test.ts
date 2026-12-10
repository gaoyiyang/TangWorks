import { describe, expect, it } from "vitest";
import { HOST_TOOLS_ENV, hostToolsAgentMode, LEGACY_HOST_TOOLS_ENV, setHostToolsAgentMode } from "./hostTools";

describe("host tools switch", () => {
  it("defaults to IDE hosting (Codeg parity)", () => {
    expect(hostToolsAgentMode("ANTHROPIC_MODEL=x")).toBe(false);
  });

  it("reads both the new and legacy keys with case-insensitive precedence", () => {
    expect(hostToolsAgentMode(`${HOST_TOOLS_ENV}=agent`)).toBe(true);
    expect(hostToolsAgentMode(`${LEGACY_HOST_TOOLS_ENV}=agent`)).toBe(true);
    expect(hostToolsAgentMode(`${HOST_TOOLS_ENV}=default`)).toBe(false);
    expect(hostToolsAgentMode(`${LEGACY_HOST_TOOLS_ENV}=ide`)).toBe(false);
    expect(hostToolsAgentMode(`${LEGACY_HOST_TOOLS_ENV}=agent\n${HOST_TOOLS_ENV}=default`)).toBe(false);
    expect(hostToolsAgentMode(`${HOST_TOOLS_ENV}=default\n${HOST_TOOLS_ENV.toLowerCase()}=AGENT`)).toBe(true);
  });

  it("replaces the switch without dropping other variables", () => {
    const next = setHostToolsAgentMode(`A=1\n${HOST_TOOLS_ENV}=agent\nB=2`, false);
    expect(next).toBe(`A=1\nB=2\n${HOST_TOOLS_ENV}=default`);
    expect(hostToolsAgentMode(next)).toBe(false);
    expect(hostToolsAgentMode(setHostToolsAgentMode(next, true))).toBe(true);
  });
});
