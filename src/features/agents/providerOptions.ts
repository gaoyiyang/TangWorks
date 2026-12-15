/** The New Task page's agent picker. */
import type { AgentProvider } from "@/bindings";
import type { tx as Tx } from "@/platform/i18n";
import type { SelectOption } from "@/ui";

/** Picker entry that opens Settings › Agents › Agent Setup. */
export const ADD_AGENT = "__addAgent__";

/**
 * 隐藏已被新版 ACP 适配器取代的旧版 Legacy 条目（存在 `claude-acp` 时隐藏 `claude`，存在 `codex-acp` 时隐藏 `codex`），
 * 避免新建任务下拉、@ 委派菜单与团队成员选择中出现重复的 Claude / Codex。
 */
export function filterSupersededLegacyProviders<T extends { id: string }>(providers: readonly T[]): T[] {
  const hasClaudeAcp = providers.some((p) => p.id === "claude-acp");
  const hasCodexAcp = providers.some((p) => p.id === "codex-acp");
  return providers.filter((p) => !(hasClaudeAcp && p.id === "claude") && !(hasCodexAcp && p.id === "codex"));
}

/**
 * Installed agents first; the rest under a "Not installed" title, with the command they
 * need; then More agents…. Registry agents show their version, or the update on offer.
 */
export function providerOptions(
  providers: readonly AgentProvider[],
  tx: typeof Tx,
  icon: (id: string) => string,
): SelectOption[] {
  const version = (p: AgentProvider) =>
    p.source.kind !== "registry" ? undefined : p.source.update ? tx`${p.source.update} available` : p.source.version;
  const visible = filterSupersededLegacyProviders(providers);
  const installed = visible.filter((p) => p.installed);
  const missing = visible.filter((p) => !p.installed);
  return [
    ...installed.map((p) => ({
      value: p.id,
      verbatim: true,
      verbatimDetail: true,
      label: p.name,
      icon: icon(p.id),
      detail: version(p),
    })),
    ...(missing.length ? [{ value: "__missing__", label: tx("Not installed"), section: true }] : []),
    ...missing.map((p) => ({
      value: p.id,
      verbatim: true,
      verbatimDetail: true,
      label: p.name,
      icon: icon(p.id),
      detail: p.command,
    })),
    { value: ADD_AGENT, label: tx("More agents…") },
  ];
}
