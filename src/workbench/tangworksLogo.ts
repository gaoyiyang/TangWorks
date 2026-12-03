/**
 * 锐唐阁 (TangWorks) 蓝色 TR 品牌 Logo（内联 Data URI，彻底避免 WebView2 缓存旧版 SVG）。
 */
import tangworksMarkRaw from "../../src-tauri/icons/source/tangworks-mark.svg?raw";

export const tangworksLogoUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(tangworksMarkRaw)}`;
