/**
 * 智能体启用/禁用状态与自定义排序持久化（跨窗口同步）：
 *  - disabledIds：用户禁用的智能体 ID 集合
 *  - order：用户自定义排列的智能体 ID 顺序（支持上移/下移/拖拽排序）
 */
import { create } from "zustand";
import { codegAgentRank } from "./codegCatalog";

const STORAGE_KEY = "tangworks.agents.preferences.v1";

interface StoredAgentPrefs {
  disabledIds: string[];
  hiddenIds: string[];
  order: string[];
}

function loadPrefs(): StoredAgentPrefs {
  if (typeof window === "undefined") return { disabledIds: [], hiddenIds: [], order: [] };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { disabledIds: [], hiddenIds: [], order: [] };
    const parsed = JSON.parse(raw) as Partial<StoredAgentPrefs>;
    return {
      disabledIds: Array.isArray(parsed.disabledIds)
        ? parsed.disabledIds.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [],
      hiddenIds: Array.isArray(parsed.hiddenIds)
        ? parsed.hiddenIds.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [],
      order: Array.isArray(parsed.order)
        ? parsed.order.filter((x): x is string => typeof x === "string" && x.length > 0)
        : [],
    };
  } catch {
    return { disabledIds: [], hiddenIds: [], order: [] };
  }
}

function savePrefs(next: StoredAgentPrefs): StoredAgentPrefs {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 忽略受限存储异常
    }
  }
  return next;
}

interface AgentPreferencesStore extends StoredAgentPrefs {
  setAgentEnabled: (id: string, enabled: boolean) => void;
  toggleAgentEnabled: (id: string) => void;
  hideAgent: (id: string) => void;
  restoreHiddenAgents: () => void;
  /** 按完整当前可见 ID 顺序，将 `id` 向上或向下移动一位 */
  moveAgent: (currentIds: readonly string[], id: string, delta: -1 | 1) => void;
  /** 将 `fromId` 拖拽移动到 `toId` 的位置 */
  reorderAgent: (currentIds: readonly string[], fromId: string, toId: string) => void;
}

const initial = loadPrefs();

export const useAgentPreferences = create<AgentPreferencesStore>((set) => ({
  ...initial,

  setAgentEnabled: (id, enabled) => {
    set((s) => {
      const disabledIds = enabled
        ? s.disabledIds.filter((x) => x !== id)
        : s.disabledIds.includes(id)
          ? s.disabledIds
          : [...s.disabledIds, id];
      return savePrefs({ disabledIds, hiddenIds: s.hiddenIds, order: s.order });
    });
  },

  toggleAgentEnabled: (id) => {
    set((s) => {
      const disabledIds = s.disabledIds.includes(id) ? s.disabledIds.filter((x) => x !== id) : [...s.disabledIds, id];
      return savePrefs({ disabledIds, hiddenIds: s.hiddenIds, order: s.order });
    });
  },

  hideAgent: (id) => {
    set((s) => {
      const hiddenIds = s.hiddenIds.includes(id) ? s.hiddenIds : [...s.hiddenIds, id];
      return savePrefs({ disabledIds: s.disabledIds, hiddenIds, order: s.order });
    });
  },

  restoreHiddenAgents: () => {
    set((s) => savePrefs({ disabledIds: s.disabledIds, hiddenIds: [], order: s.order }));
  },

  moveAgent: (currentIds, id, delta) => {
    const idx = currentIds.indexOf(id);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= currentIds.length) return;
    const nextOrder = [...currentIds];
    const [moved] = nextOrder.splice(idx, 1);
    if (moved) nextOrder.splice(nextIdx, 0, moved);
    set((s) => savePrefs({ disabledIds: s.disabledIds, hiddenIds: s.hiddenIds, order: nextOrder }));
  },

  reorderAgent: (currentIds, fromId, toId) => {
    if (fromId === toId) return;
    const fromIdx = currentIds.indexOf(fromId);
    const toIdx = currentIds.indexOf(toId);
    if (fromIdx < 0 || toIdx < 0) return;
    const nextOrder = [...currentIds];
    const [moved] = nextOrder.splice(fromIdx, 1);
    if (moved) nextOrder.splice(toIdx, 0, moved);
    set((s) => savePrefs({ disabledIds: s.disabledIds, hiddenIds: s.hiddenIds, order: nextOrder }));
  },
}));

// 跨窗口同步：在设置窗口切换启用/禁用或排序后，主窗口欢迎页胶囊条即时响应
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY) {
      useAgentPreferences.setState(loadPrefs());
    }
  });
}

/** 按用户自定义顺序 > 已安装优先 > Codeg 默认优先级排序智能体列表 */
export function sortProvidersByPreferences<T extends { id: string; name: string; installed: boolean }>(
  list: readonly T[],
  order: readonly string[],
): T[] {
  const rankMap = new Map(order.map((id, i) => [id, i]));
  return [...list].sort((a, b) => {
    const ra = rankMap.get(a.id);
    const rb = rankMap.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    const ca = codegAgentRank(a.id);
    const cb = codegAgentRank(b.id);
    if (ca !== cb) return ca - cb;
    return a.name.localeCompare(b.name);
  });
}
