/**
 * 锐唐阁 (TangWorks) 内置「桌面宠物」插件状态持久化：
 *  - enabled：是否启用桌宠浮层（默认关闭或由用户在状态栏 / 设置页一键开关，这里默认开启让主人装完立刻看到！）
 *  - activePetId：当前宠物 ID（"builtin-tangcat" 为内置零依赖像素蓝猫，其余对应本机/市场精灵图宠物）
 *  - scale：缩放比例（0.55 ~ 1.4）
 *  - x / y：相对视口右下角的偏移位置（拖拽后自动持久化并随窗口缩放钳位在可视范围内）
 *  - showBubble：是否展示 Agent 状态气泡
 */
import { create } from "zustand";

export const BUILTIN_PET_ID = "builtin-tangcat";

const STORAGE_KEY = "tangworks.plugin.desktopPet.v1";

interface PersistedPetConfig {
  enabled: boolean;
  activePetId: string;
  scale: number;
  /** 距离屏幕右边缘的像素值（>= 8），窗口缩放时始终贴合右下侧不会跑丢 */
  right: number;
  /** 距离屏幕底边缘的像素值（>= 28，避开状态栏） */
  bottom: number;
  showBubble: boolean;
}

const DEFAULT_CONFIG: PersistedPetConfig = {
  enabled: true,
  activePetId: BUILTIN_PET_ID,
  scale: 0.72,
  right: 28,
  bottom: 42,
  showBubble: true,
};

function loadConfig(): PersistedPetConfig {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<PersistedPetConfig>;
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_CONFIG.enabled,
      activePetId:
        typeof parsed.activePetId === "string" && parsed.activePetId.trim()
          ? parsed.activePetId.trim()
          : DEFAULT_CONFIG.activePetId,
      scale:
        typeof parsed.scale === "number" && Number.isFinite(parsed.scale)
          ? Math.min(1.4, Math.max(0.5, parsed.scale))
          : DEFAULT_CONFIG.scale,
      right:
        typeof parsed.right === "number" && Number.isFinite(parsed.right)
          ? Math.max(4, parsed.right)
          : DEFAULT_CONFIG.right,
      bottom:
        typeof parsed.bottom === "number" && Number.isFinite(parsed.bottom)
          ? Math.max(24, parsed.bottom)
          : DEFAULT_CONFIG.bottom,
      showBubble: typeof parsed.showBubble === "boolean" ? parsed.showBubble : DEFAULT_CONFIG.showBubble,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function saveConfig(next: PersistedPetConfig): PersistedPetConfig {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略受限存储异常
  }
  return next;
}

export interface DesktopPetStore extends PersistedPetConfig {
  setEnabled: (enabled: boolean) => void;
  toggleEnabled: () => void;
  setActivePetId: (id: string) => void;
  setScale: (scale: number) => void;
  setPosition: (right: number, bottom: number) => void;
  resetPosition: () => void;
  setShowBubble: (show: boolean) => void;
}

function pickPersisted(s: DesktopPetStore): PersistedPetConfig {
  return {
    enabled: s.enabled,
    activePetId: s.activePetId,
    scale: s.scale,
    right: s.right,
    bottom: s.bottom,
    showBubble: s.showBubble,
  };
}

export const useDesktopPet = create<DesktopPetStore>((set) => ({
  ...loadConfig(),
  setEnabled: (enabled) => set((s) => saveConfig({ ...pickPersisted(s), enabled })),
  toggleEnabled: () => set((s) => saveConfig({ ...pickPersisted(s), enabled: !s.enabled })),
  setActivePetId: (activePetId) =>
    set((s) => saveConfig({ ...pickPersisted(s), activePetId: activePetId.trim() || BUILTIN_PET_ID })),
  setScale: (scale) => set((s) => saveConfig({ ...pickPersisted(s), scale: Math.min(1.4, Math.max(0.5, scale)) })),
  setPosition: (right, bottom) =>
    set((s) => saveConfig({ ...pickPersisted(s), right: Math.max(4, right), bottom: Math.max(24, bottom) })),
  resetPosition: () =>
    set((s) => saveConfig({ ...pickPersisted(s), right: DEFAULT_CONFIG.right, bottom: DEFAULT_CONFIG.bottom })),
  setShowBubble: (showBubble) => set((s) => saveConfig({ ...pickPersisted(s), showBubble })),
}));
