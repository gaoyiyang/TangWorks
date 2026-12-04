/** Settings › Agents › Agent Setup (1:1 Codeg Agent SDK Management when backed by Tauri). */
import { AgentList } from "./AgentList";
import { CodegAgentSdkSettings } from "./CodegAgentSdkSettings";
import { tauriCommands, tauriRegistry, type CommandsBackend, type RegistryBackend } from "./registry";
import styles from "./AgentRegistry.module.css";

export function AgentRegistryPage({
  onChanged,
  backend = tauriRegistry,
  commandBackend = tauriCommands,
}: {
  /** An agent was installed, updated or removed (the agent list changed). */
  onChanged?: () => void;
  backend?: RegistryBackend;
  commandBackend?: CommandsBackend;
}) {
  // 真实运行环境下使用 1:1 复刻 Codeg 的「Agent SDK 管理」设置页（0ms 秒开 + 实时安装日志流）；单测注入 mock backend 时保留原组件
  if (commandBackend === tauriCommands && backend === tauriRegistry) {
    return (
      <div className={styles.body}>
        <CodegAgentSdkSettings onChanged={onChanged} />
      </div>
    );
  }
  return (
    <div className={styles.body}>
      <AgentList backend={commandBackend} registry={backend} onChanged={onChanged} />
    </div>
  );
}
