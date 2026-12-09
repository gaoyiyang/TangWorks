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
  const key = line.slice(0, eq).trim();
  return key === HOST_TOOLS_ENV || key === LEGACY_HOST_TOOLS_ENV;
}

/** 开关是否开启（Agent 自己处理文件与命令）。缺省值按开启处理。 */
export function hostToolsAgentMode(envText: string): boolean {
  for (const line of lines(envText)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key !== HOST_TOOLS_ENV && key !== LEGACY_HOST_TOOLS_ENV) continue;
    const value = line.slice(eq + 1).trim();
    return value !== "default" && value !== "ide";
  }
  return true;
}

/** 写入开关值，保留其余环境变量行。 */
export function setHostToolsAgentMode(envText: string, enabled: boolean): string {
  const kept = lines(envText).filter((line) => line.trim() && !isHostToolsKey(line));
  kept.push(`${HOST_TOOLS_ENV}=${enabled ? "agent" : "default"}`);
  return kept.join("\n");
}
