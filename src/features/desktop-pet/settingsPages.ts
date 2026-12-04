/**
 * 锐唐阁 (TangWorks) 内置「桌面宠物」插件的设置窗注册入口：
 *  - 同时在主窗口与独立设置窗口（settings-main）调用，保证「设置 › 插件 › 已安装」与「设置 › 工具 › 桌面宠物」均可见。
 */
import { registerBuiltinPlugin, registerSettingsPage } from "@/workbench/contributions";
import { DesktopPetSettingsPage } from "./DesktopPetSettingsPage";
import { useDesktopPet } from "./store";

export const DESKTOP_PET_SETTINGS_PAGE = "tools.desktopPet";

export function activateSettingsPages(): () => void {
  const disposers = [
    registerBuiltinPlugin({
      id: "tangworks.desktop-pet",
      name: "Desktop Pet",
      version: "0.1.0",
      description:
        "Built-in Codeg-compatible desktop companion. Reacts to coding agent activity and supports ~/.tangworks/pets, ~/.codeg/pets and codex-pets.net marketplace.",
      authors: ["TangWorks"],
      icon: "toolwindow-agents",
      useEnabled: () => useDesktopPet((s) => s.enabled),
      setEnabled: (enabled) => useDesktopPet.getState().setEnabled(enabled),
      component: DesktopPetSettingsPage,
    }),
    registerSettingsPage({
      id: DESKTOP_PET_SETTINGS_PAGE,
      title: "Desktop Pet",
      group: "Tools",
      order: 95,
      keywords: ["pet", "mascot", "codeg", "companion", "marketplace", "桌宠", "宠物", "宠物市场"],
      component: DesktopPetSettingsPage,
    }),
  ];

  return () => {
    for (const dispose of disposers) dispose();
  };
}
