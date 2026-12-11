/**
 * 锐唐阁工作台侧栏与联合空间树专用节点图标：
 * 明确区分「文件夹 / 自定义分组 / 联合空间 / 工作树」四种语义，且每种均区分「合上」与「展开」两种视觉形态。
 */
import type { CSSProperties } from "react";

export type WorkbenchNodeIconKind = "folder" | "group" | "linked" | "worktree";

export function WorkbenchNodeIcon({
  kind,
  open,
  size = 14,
  className,
}: {
  kind: WorkbenchNodeIconKind;
  open: boolean;
  size?: number;
  className?: string;
}) {
  const style: CSSProperties = {
    flex: "none",
    display: "inline-block",
    verticalAlign: "middle",
    color: open ? "var(--accent)" : "var(--fg-muted)",
  };

  if (kind === "folder") {
    return open ? (
      // 展开的文件夹：翻盖打开 + 柔和高亮填充
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <path
          d="M1.75 4.25A1.25 1.25 0 0 1 3 3h2.9c.36 0 .7.16.93.43l.82.97H12.5A1.25 1.25 0 0 1 13.75 5.65V6.5H3.35a1.25 1.25 0 0 0-1.2.91L1.75 8.8V4.25Z"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
        <path
          d="M2.2 7.35A1 1 0 0 1 3.17 6.6h10.86a.85.85 0 0 1 .82 1.09l-1.15 4.1a1.25 1.25 0 0 1-1.2.91H2.85a1 1 0 0 1-.97-1.24l.32-4.11Z"
          fill="color-mix(in srgb, currentColor 16%, transparent)"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      </svg>
    ) : (
      // 合上的文件夹：简洁闭合轮廓
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <path
          d="M1.75 4.25A1.25 1.25 0 0 1 3 3h2.9c.36 0 .7.16.93.43l.82.97H13A1.25 1.25 0 0 1 14.25 5.65v6.1A1.25 1.25 0 0 1 13 13H3a1.25 1.25 0 0 1-1.25-1.25v-7.5Z"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (kind === "group") {
    return open ? (
      // 展开的分组：三层展开叠片（顶层强调填充）
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <path
          d="M8 2.2 14 5.2 8 8.2 2 5.2 8 2.2Z"
          fill="color-mix(in srgb, currentColor 22%, transparent)"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
        <path
          d="M2 8.4 8 11.4 14 8.4"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M2 11.2 8 14.2 14 11.2"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ) : (
      // 合上的分组：紧凑双层收起盒
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <rect x="2.25" y="4.25" width="11.5" height="8.5" rx="1.6" stroke="currentColor" strokeWidth="1.2" />
        <path d="M4.5 2.5h7" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        <path d="M5.5 8.5h5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
    );
  }

  if (kind === "linked") {
    return open ? (
      // 展开的联合空间：中心聚合节点 + 辐射互联（与分组彻底区分）
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <circle
          cx="8"
          cy="8"
          r="2.2"
          fill="color-mix(in srgb, currentColor 28%, transparent)"
          stroke="currentColor"
          strokeWidth="1.25"
        />
        <circle cx="3.2" cy="4" r="1.45" fill="currentColor" />
        <circle cx="12.8" cy="4" r="1.45" fill="currentColor" />
        <circle cx="8" cy="13.2" r="1.45" fill="currentColor" />
        <path
          d="M4.4 5 6.3 6.5M11.6 5 9.7 6.5M8 10.2v1.6"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
        />
      </svg>
    ) : (
      // 合上的联合空间：双环链结轮廓
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <path
          d="M6.4 9.6 9.6 6.4M5.4 6.7 3.8 8.3a2.4 2.4 0 1 0 3.4 3.4l1.6-1.6M10.6 9.3l1.6-1.6a2.4 2.4 0 1 0-3.4-3.4L7.2 5.9"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  // kind === "worktree"
  return open ? (
    // 展开的工作树：实心高亮分支节点 + 展开枝干
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      style={style}
      aria-hidden="true"
    >
      <circle cx="4.5" cy="3.5" r="1.8" fill="currentColor" />
      <circle cx="4.5" cy="12.5" r="1.8" fill="currentColor" />
      <circle
        cx="11.5"
        cy="6"
        r="1.8"
        fill="color-mix(in srgb, currentColor 30%, transparent)"
        stroke="currentColor"
        strokeWidth="1.25"
      />
      <path
        d="M4.5 5.3v5.4M4.5 9.8c0-2 2.2-2.4 5.2-3.4"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
    </svg>
  ) : (
    // 合上的工作树：空心轮廓分支节点
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      style={style}
      aria-hidden="true"
    >
      <circle cx="4.5" cy="3.5" r="1.65" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="4.5" cy="12.5" r="1.65" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="11.5" cy="6" r="1.65" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M4.5 5.2v5.6M4.5 9.8c0-2 2.2-2.4 5.3-3.4"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}
