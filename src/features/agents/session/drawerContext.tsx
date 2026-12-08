/**
 * 会话侧滑抽屉上下文：让流式消息、工具行、委派状态卡与划选气泡可以向最近的祖先 `<SessionViewerHost>`
 * 请求打开子会话 / 原生子智能体 / Ask 提问对话 / 文件快速预览，支持多级层叠抽屉。
 */
import { createContext, useContext } from "react";

export type SessionDrawerTarget =
  | { kind: "delegation"; taskId: string; title?: string }
  | { kind: "subagent"; parentTaskId: string; subagentId: string }
  | { kind: "ask"; taskId: string; parentTaskId: string }
  | { kind: "file"; path: string; line?: number };

export interface SessionDrawerContextValue {
  openDrawer: (target: SessionDrawerTarget) => void;
  closeDrawer?: () => void;
  readOnly?: boolean;
}

const DEFAULT_CONTEXT: SessionDrawerContextValue = {
  openDrawer: () => undefined,
};

export const SessionDrawerContext = createContext<SessionDrawerContextValue>(DEFAULT_CONTEXT);

export function useSessionDrawer(): SessionDrawerContextValue {
  return useContext(SessionDrawerContext);
}
