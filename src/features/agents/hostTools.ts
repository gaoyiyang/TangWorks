/**
 * 「由 Agent 自行处理文件与命令」开关的文本 <-> 环境变量转换。
 *
 * 开关状态保存在 Agent 自身的环境变量里（与 Codeg 的 `CODEG_ACP_HOST_TOOLS` 对齐），
 * 因此不需要额外设置表；保存环境变量时一并落盘。默认开启：TangWorks 历史行为就是不向
 * Agent 声明 `fs/*` / `terminal/*`，开着开关不会改变已有会话。
 */

export const HOST_TOOLS_ENV = "TANGWORKS_ACP_HOST_TOOLS";
export const LEGACY_HOST_TOOLS_ENV = "CODEG_ACP_HOST_TOOLS";

function lines(envText: string): string[] {
  return envText.split(/\r?\n/);
}

function isHostToolsKey(line: string): boolean {
  const eq = line.indexOf("=");
  if (eq <= 0) return false;
  const key = line.slice(0, eq).trim().toUpperCase();
  return key === HOST_TOOLS_ENV || key === LEGACY_HOST_TOOLS_ENV;
}

/**
 * 开关是否开启（由 Agent 自行处理文件与命令）。
 * 与 Codeg 及后端 `HostToolsPolicy::from_env` 完全对齐：
 * - 默认关闭（由 IDE 托管 fs/terminal，且启用多 Agent 委托）；
 * - 大小写不敏感，同名键后行覆盖前行，`TANGWORKS_ACP_HOST_TOOLS` 优先于 `CODEG_ACP_HOST_TOOLS`。
 */
export function hostToolsAgentMode(envText: string): boolean {
  let primary: string | undefined;
  let legacy: string | undefined;
  for (const line of lines(envText)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toUpperCase();
    const value = trimmed
      .slice(eq + 1)
      .trim()
      .toLowerCase();
    if (key === HOST_TOOLS_ENV) primary = value;
    else if (key === LEGACY_HOST_TOOLS_ENV) legacy = value;
  }
  const effective = primary ?? legacy;
  return effective === "agent";
}

/** 写入开关值，保留其余环境变量行。 */
export function setHostToolsAgentMode(envText: string, enabled: boolean): string {
  const kept = lines(envText).filter((line) => line.trim() && !isHostToolsKey(line));
  kept.push(`${HOST_TOOLS_ENV}=${enabled ? "agent" : "default"}`);
  return kept.join("\n");
}
