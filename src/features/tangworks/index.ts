/** 锐唐阁 (TangWorks) 特性激活入口 */
import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { provideTangWorksWorkbench, registerTitleItem } from "@/workbench/contributions";
import {
  openEditorWindow,
  openWorkbenchWindow,
  setRememberedStartupMode,
  useTangWorksMode,
} from "@/workbench/tangworksMode";
import { ModeSwitcherTitleItem } from "./ModeSwitcher";
import { TangWorksWorkbenchView } from "./TangWorksWorkbenchView";

export function activate(): () => void {
  const disposers = [
    provideTangWorksWorkbench(TangWorksWorkbenchView),
    registerTitleItem({
      id: "tangworks.modeSwitcher",
      align: "right",
      priority: 25,
      title: "TangWorks Workbench / Editor Switcher",
      component: ModeSwitcherTitleItem,
    }),
    registerActions([
      {
        id: "tangworks.toggleMode",
        title: "Toggle TangWorks Workbench / Editor Mode",
        category: "TangWorks",
        icon: "toolwindow-agents",
        run: () => {
          const { mode, targetProjectRoot } = useTangWorksMode.getState();
          const root = useProject.getState().project?.root ?? null;
          if (mode === "workbench") void openEditorWindow(targetProjectRoot ?? root);
          else void openWorkbenchWindow(root);
        },
      },
      {
        id: "tangworks.mode.workbench",
        title: "Open Workbench",
        category: "TangWorks",
        icon: "toolwindow-agents",
        run: () => void openWorkbenchWindow(useProject.getState().project?.root ?? null),
      },
      {
        id: "tangworks.mode.editor",
        title: "Open Editor Window",
        category: "TangWorks",
        icon: "toolwindow-project",
        run: () => {
          const root = useTangWorksMode.getState().targetProjectRoot ?? useProject.getState().project?.root ?? null;
          void openEditorWindow(root);
        },
      },
      {
        id: "tangworks.resetStartupMode",
        title: "Reset Startup Mode",
        category: "TangWorks",
        icon: "refresh",
        run: () => setRememberedStartupMode(null),
      },
    ]),
  ];

  return () => {
    for (const dispose of disposers) dispose();
  };
}
