/**
 * 全局唯一桌面宠物透明悬浮窗入口（`tangworks-pet`）：
 * 不加载 Workbench / CodeMirror，仅渲染透明桌宠本体以保持极低内存占用；
 * 启动时立即移除 index.html 自带的开屏 #splash 并通知 boot.js 就绪，避免出现蓝色加载遮罩或超时报错。
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { setLocale } from "./platform/i18n";
import { isTauri } from "./platform/ipc";
import { loadSettings, useProject } from "./platform/project";
import { DesktopPetWindow } from "./features/desktop-pet/DesktopPetWindow";

export async function bootPetWindow(): Promise<void> {
  // 立即移除主窗口启动页遮罩并通知 boot.js 取消 60s 启动超时计时器
  document.getElementById("splash")?.remove();
  window.dispatchEvent(new Event("openidea:boot-ready"));

  // 立即用浏览器语言渲染，不阻塞首帧挂载；后台异步同步主应用精确语言配置
  void setLocale(navigator.language);
  if (isTauri()) {
    void loadSettings()
      .then(() => setLocale(useProject.getState().settings?.appearance?.locale))
      .catch(() => {});
  }

  // 使用 !important 覆盖 global.css 中对 html/body 的不透明主题背景，保证透明悬浮窗完全透明
  document.documentElement.style.setProperty("background", "transparent", "important");
  document.body.style.setProperty("background", "transparent", "important");
  document.body.style.setProperty("margin", "0", "important");
  document.body.style.setProperty("overflow", "hidden", "important");

  const rootEl = document.getElementById("root");
  if (!rootEl) return;
  rootEl.style.setProperty("background", "transparent", "important");
  createRoot(rootEl).render(
    <StrictMode>
      <DesktopPetWindow />
    </StrictMode>,
  );
}
