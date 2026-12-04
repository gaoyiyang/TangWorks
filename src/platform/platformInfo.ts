import { create } from "zustand";
import { commands, isTauri, type WindowButtonLayout } from "@/platform/ipc";
import { isWebMode } from "@/platform/webBridge";

interface PlatformInfo {
  /** `macos` | `windows` | `linux` | `web`. */
  os: string;
  version: string | null;
  /** 是否为 Debug 构建启动（用于展示 -DEBUG 后缀，便于与正式版区分） */
  debug: boolean;
  windowsBuildNumber: number | null;
  /** Native traffic lights overlay the title bar (Tauri, macOS, Overlay style). */
  overlayTitleBar: boolean;
  /** Frameless window: the title bar draws the main menu and caption buttons (Tauri, Windows and Linux). */
  framelessTitleBar: boolean;
  /** Linux on a Wayland display: GTK draws the frameless windows' shadow and resize edges. */
  wayland: boolean;
  /** Caption buttons per side of the frameless title bar, left to right (the desktop's layout on Linux). */
  windowButtons: WindowButtonLayout;
}

const DEFAULT_WINDOW_BUTTONS: WindowButtonLayout = { left: [], right: ["minimize", "maximize", "close"] };

/** OS from the user agent (before the backend answers, or in a browser). "darwin" must not read as Windows. */
export function guessOs(): "macos" | "windows" | "linux" | "web" {
  if (typeof navigator === "undefined") return "web";
  const ua = navigator.userAgent;
  if (/Mac|darwin/i.test(ua)) return "macos";
  if (/Windows|Win32|Win64/i.test(ua)) return "windows";
  if (/Linux/i.test(ua)) return "linux";
  return "web";
}

export const usePlatform = create<PlatformInfo>(() => {
  const os = guessOs();
  const desktop = isTauri() && !isWebMode();
  return {
    os,
    version: null,
    debug: false,
    windowsBuildNumber: null,
    overlayTitleBar: desktop && os === "macos",
    framelessTitleBar: desktop && (os === "windows" || os === "linux"),
    wayland: false,
    windowButtons: isWebMode() ? { left: [], right: [] } : DEFAULT_WINDOW_BUTTONS,
  };
});

export async function loadPlatformInfo() {
  if (!isTauri()) return;
  try {
    // 并行查询平台信息与构建配置，避免测试环境下未 mock appBuildInfo 时抛错
    const [info, build] = await Promise.all([
      commands.appInfo(),
      Promise.resolve(commands.appBuildInfo?.()).catch(() => null),
    ]);
    const web = isWebMode();
    usePlatform.setState({
      os: info.platform,
      version: info.version,
      debug: build?.profile === "debug",
      windowsBuildNumber: info.windowsBuildNumber,
      overlayTitleBar: !web && info.platform === "macos",
      framelessTitleBar: !web && (info.platform === "windows" || info.platform === "linux"),
      wayland: !web && info.wayland,
      windowButtons: web ? { left: [], right: [] } : (info.windowButtons ?? DEFAULT_WINDOW_BUTTONS),
    });
  } catch {
    /* keep the user-agent guess */
  }
}
