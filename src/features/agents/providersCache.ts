/**
 * 跨窗口共享的智能体探测结果缓存（内存 + localStorage）：
 *  - 主工作台窗口、独立编辑器窗口、独立设置窗口共享同一份最近探测结果
 *  - 打开「设置 › 智能体配置」或工作台「智能体」页时 0ms 立即渲染完整列表，后台静默刷新最新状态
 */
import type { AgentProvider, AgentProvider_Serialize } from "@/bindings";

const STORAGE_KEY = "tangworks.agents.providersCache.v1";

let memCache: AgentProvider_Serialize[] | null = null;

export function readCachedProviders(): AgentProvider_Serialize[] | null {
  if (memCache && memCache.length > 0) return memCache;
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0) {
      memCache = parsed as AgentProvider_Serialize[];
      return memCache;
    }
  } catch {
    // 忽略受限或损坏的本地缓存
  }
  return null;
}

export function writeCachedProviders(list: readonly AgentProvider[]): void {
  if (!Array.isArray(list) || list.length === 0) return;
  memCache = list as AgentProvider_Serialize[];
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // 忽略配额或受限存储错误
  }
}
