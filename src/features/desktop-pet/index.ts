/**
 * 锐唐阁 (TangWorks) 内置「桌面宠物」插件入口：
 *  - 注册全局桌宠浮层（工作台与编辑器模式均可用）
 *  - 注册状态栏快捷开关
 *  - 注册设置页（工具 › 桌面宠物）与全局命令
 */
import { executeAction, registerActions } from "@/platform/actions";
import { registerOverlay, registerSettingsPage, registerStatusItem } from "@/workbench/contributions";
import { DesktopPetOverlay } from "./DesktopPetOverlay";
import { DesktopPetSettingsPage } from "./DesktopPetSettingsPage";
import { DesktopPetStatusItem } from "./DesktopPetStatusItem";
import { useDesktopPet } from "./store";

export const DESKTOP_PET_SETTINGS_PAGE = "tools.desktopPet";

export function activate(): () => void {
  const disposers = [
    registerOverlay({
      id: "tangworks.desktop-pet",
      component: DesktopPetOverlay,
    }),
    registerStatusItem({
      id: "tangworks.desktop-pet.status",
      align: "right",
      priority: 15,
      title: "Desktop Pet",
      component: DesktopPetStatusItem,
    }),
    registerSettingsPage({
      id: DESKTOP_PET_SETTINGS_PAGE,
      title: "Desktop Pet",
      group: "Tools",
      order: 95,
      keywords: ["pet", "mascot", "codeg", "companion", "桌宠", "宠物", "猫"],
      component: DesktopPetSettingsPage,
    }),
    registerActions([
      {
        id: "desktopPet.toggle",
        title: "Toggle Desktop Pet",
        category: "TangWorks",
        icon: "toolwindow-agents",
        run: () => useDesktopPet.getState().toggleEnabled(),
      },
      {
        id: "desktopPet.settings",
        title: "Desktop Pet Settings & Marketplace…",
        category: "TangWorks",
        icon: "settings",
        run: () => void executeAction("file.settings", DESKTOP_PET_SETTINGS_PAGE),
      },
    ]),
  ];

  return () => {
    for (const dispose of disposers) dispose();
  };
}
