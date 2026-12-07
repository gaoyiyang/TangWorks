/**
 * 锐唐阁 (TangWorks) 内置「桌面宠物」插件状态持久化：
 *  - 完全对齐 Codeg：默认不渲染占位矢量猫，需在「宠物市场 (codex-pets.net)」安装或导入真实精灵图宠物后显示
 *  - 监听跨窗口 `storage` 事件，确保独立设置窗口（settings-main）中的开关/换宠/缩放立即同步到主窗口
 */
import { create } from "zustand";

const STORAGE_KEY = "tangworks.plugin.desktopPet.v1";
const LEGACY_BUILTIN_ID = "builtin-tangcat";

interface PersistedPetConfig {
  enabled: boolean;
  activePetId: string;
  scale: number;
  /** Web 模式下距离屏幕右边缘的像素值（>= 4） */
  right: number;
  /** Web 模式下距离屏幕底边缘的像素值（>= 24，避开状态栏） */
  bottom: number;
  /** 桌面端全局悬浮窗的物理屏幕坐标（null 时默认定位到主屏右下角） */
  screenX: number | null;
  screenY: number | null;
  showBubble: boolean;
}

const DEFAULT_CONFIG: PersistedPetConfig = {
  enabled: false,
  activePetId: "",
  scale: 0.72,
  right: 28,
  bottom: 42,
  screenX: null,
  screenY: null,
  showBubble: true,
};

function normalizeActivePetId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === LEGACY_BUILTIN_ID) return "";
  return trimmed;
}

function loadConfig(): PersistedPetConfig {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<PersistedPetConfig>;
    const activePetId = normalizeActivePetId(parsed.activePetId);
    // 若旧配置仍停留在已废弃的占位 SVG 宠物，自动清理并等待用户从市场挑选真实宠物
    const enabled =
      parsed.activePetId === LEGACY_BUILTIN_ID
        ? false
        : typeof parsed.enabled === "boolean"
          ? parsed.enabled
          : DEFAULT_CONFIG.enabled;
    return {
      enabled,
      activePetId,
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
      screenX:
        typeof parsed.screenX === "number" && Number.isFinite(parsed.screenX) ? Math.round(parsed.screenX) : null,
      screenY:
        typeof parsed.screenY === "number" && Number.isFinite(parsed.screenY) ? Math.round(parsed.screenY) : null,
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
  setScreenPosition: (x: number, y: number) => void;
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
    screenX: s.screenX,
    screenY: s.screenY,
    showBubble: s.showBubble,
  };
}

export const useDesktopPet = create<DesktopPetStore>((set) => ({
  ...loadConfig(),
  setEnabled: (enabled) => set((s) => saveConfig({ ...pickPersisted(s), enabled })),
  toggleEnabled: () => set((s) => saveConfig({ ...pickPersisted(s), enabled: !s.enabled })),
  setActivePetId: (activePetId) =>
    set((s) => saveConfig({ ...pickPersisted(s), activePetId: normalizeActivePetId(activePetId) })),
  setScale: (scale) =>
    set((s) =>
      saveConfig({
        ...pickPersisted(s),
        scale: Math.min(1.4, Math.max(0.5, Math.round(scale * 100) / 100)),
      }),
    ),
  setPosition: (right, bottom) =>
    set((s) =>
      saveConfig({
        ...pickPersisted(s),
        right: Math.max(4, Math.round(right)),
        bottom: Math.max(24, Math.round(bottom)),
      }),
    ),
  setScreenPosition: (x, y) =>
    set((s) =>
      saveConfig({
        ...pickPersisted(s),
        screenX: Math.round(x),
        screenY: Math.round(y),
      }),
    ),
  resetPosition: () =>
    set((s) =>
      saveConfig({
        ...pickPersisted(s),
        right: DEFAULT_CONFIG.right,
        bottom: DEFAULT_CONFIG.bottom,
        screenX: null,
        screenY: null,
      }),
    ),
  setShowBubble: (showBubble) => set((s) => saveConfig({ ...pickPersisted(s), showBubble })),
}));

// 跨窗口同步：设置窗口（settings-main）修改开关、宠物或缩放后，主窗口立即生效
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY) {
      useDesktopPet.setState(loadConfig());
    }
  });
}
