import { describe, expect, it } from "vitest";
import {
  addOpenCodePlugin,
  patchOpenCodeBehavior,
  readOpenCodeBehavior,
  readOpenCodePermissions,
  readOpenCodePlugins,
  readOpenCodeProviders,
  removeOpenCodePlugin,
  removeOpenCodeProvider,
  setOpenCodeAutoAccept,
  setOpenCodePermissionRule,
  toggleOpenCodeProviderEnabled,
  upsertOpenCodeProvider,
} from "./opencodeConfig";

describe("opencodeConfig", () => {
  it("manages connected and custom providers while preserving unknown keys", () => {
    const initial = JSON.stringify({ model: "anthropic/claude-sonnet-4-5" });
    let doc = upsertOpenCodeProvider(initial, {
      id: "anthropic",
      name: "Anthropic",
      npm: "@ai-sdk/anthropic",
      baseURL: "",
      apiKey: "sk-ant-1",
      enabled: true,
      models: [{ id: "claude-sonnet-4-5", name: "claude-sonnet-4-5" }],
      isPreset: true,
    });
    doc = upsertOpenCodeProvider(doc, {
      id: "my-ollama",
      name: "My Ollama",
      npm: "@ai-sdk/openai-compatible",
      baseURL: "http://127.0.0.1:11434/v1",
      apiKey: "",
      enabled: true,
      models: [{ id: "qwen3-coder", name: "qwen3-coder" }],
      isPreset: false,
    });

    const providers = readOpenCodeProviders(doc);
    expect(providers).toHaveLength(2);
    expect(providers.find((p) => p.id === "anthropic")?.isPreset).toBe(true);
    expect(providers.find((p) => p.id === "my-ollama")?.models).toHaveLength(1);

    doc = toggleOpenCodeProviderEnabled(doc, "my-ollama", false);
    expect(readOpenCodeProviders(doc).find((p) => p.id === "my-ollama")?.enabled).toBe(false);

    doc = removeOpenCodeProvider(doc, "anthropic");
    expect(readOpenCodeProviders(doc).map((p) => p.id)).toEqual(["my-ollama"]);
    expect(JSON.parse(doc).model).toBe("anthropic/claude-sonnet-4-5");
  });

  it("toggles auto-accept and per-tool permissions cleanly", () => {
    let doc = setOpenCodeAutoAccept("{}", true);
    expect(readOpenCodePermissions(doc).autoAccept).toBe(true);
    expect(readOpenCodePermissions(doc).globalDefault).toBe("allow");

    doc = setOpenCodePermissionRule(doc, "bash", "ask");
    expect(readOpenCodePermissions(doc).autoAccept).toBe(false);
    expect(readOpenCodePermissions(doc).tools.bash).toBe("ask");

    doc = setOpenCodeAutoAccept(doc, false);
    expect(readOpenCodePermissions(doc).globalDefault).toBe("");
  });

  it("updates behavior fields and plugins list", () => {
    let doc = patchOpenCodeBehavior("{}", {
      defaultAgent: "build",
      autoupdate: "notify",
      snapshots: false,
      experimentalTodo: true,
      maxLines: "1500",
    });
    const behavior = readOpenCodeBehavior(doc);
    expect(behavior.defaultAgent).toBe("build");
    expect(behavior.autoupdate).toBe("notify");
    expect(behavior.snapshots).toBe(false);
    expect(behavior.experimentalTodo).toBe(true);
    expect(behavior.maxLines).toBe("1500");

    doc = addOpenCodePlugin(doc, "opencode-plugin-demo");
    expect(readOpenCodePlugins(doc)).toEqual(["opencode-plugin-demo"]);
    doc = removeOpenCodePlugin(doc, "opencode-plugin-demo");
    expect(readOpenCodePlugins(doc)).toEqual([]);
  });
});
