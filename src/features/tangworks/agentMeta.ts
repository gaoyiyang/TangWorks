/**
 * 工作台内共享的智能体元信息小工具：
 *  - `agentBrandIcon`：把各 CLI / ACP 智能体 id 映射到内置品牌图标（找不到时退回通用 Agents 图标）
 *  - `shortAge`：把毫秒时间戳格式化成 Codeg 风格的「时长缩写」（now / 3m / 5h / 2d …）
 *
 * 之所以单独抽出来，是因为侧栏会话树与 `⌘K` 全局会话检索弹窗需要完全一致的品牌图标与时间格式，
 * 避免两处各写一份后出现图标对不上的问题。
 */
import { isIconName } from "@/ui/icons";

/** 把 Provider id 别名收敛到图标名（`agent-*`）上，未命中时返回通用智能体图标。 */
export function agentBrandIcon(providerId: string): string {
  const alias: Record<string, string> = {
    "claude-acp": "claude",
    "codex-acp": "codex",
    "kimi-code": "kimi",
    "opencode-v2": "opencode",
    antigravity: "antigravity-acp",
    codebuddy: "codebuddy-code",
    grok: "grok-build",
    pi: "pi-acp",
  };
  const key = alias[providerId] ?? (providerId.startsWith("hermes-") ? "hermes" : providerId);
  return isIconName(`agent-${key}`) ? `agent-${key}` : "toolwindow-agents";
}

/** 会话相对时长：秒级显示 now、分钟 m、小时 h、天 d、月 mo（与侧栏一致）。 */
export function shortAge(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)}d`;
  return `${Math.floor(diffSec / (86400 * 30))}mo`;
}
