/**
 * 锐唐阁 (TangWorks) 内置「桌面宠物」插件入口：
 *  - 注册全局桌宠浮层（工作台与编辑器模式均可用）
 *  - 注册状态栏快捷开关
 *  - 复用 `activateSettingsPages` 注册「设置 › 插件 › 已安装」与「设置 › 工具 › 桌面宠物」
 */
import { executeAction, registerActions } from "@/platform/actions";
import { registerOverlay, registerStatusItem } from "@/workbench/contributions";
import { DesktopPetOverlay } from "./DesktopPetOverlay";
import { DesktopPetStatusItem } from "./DesktopPetStatusItem";
import { activateSettingsPages, DESKTOP_PET_SETTINGS_PAGE } from "./settingsPages";
import { useDesktopPet } from "./store";

export { DESKTOP_PET_SETTINGS_PAGE };

export function activate(): () => void {
  const disposers = [
    activateSettingsPages(),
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
