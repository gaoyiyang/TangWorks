/** 顶部标题栏双模式切换控件（工作台 ⇄ 编辑器） */
import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Icon, T } from "@/ui";
import { openEditorWindow, openWorkbenchWindow, useTangWorksMode } from "@/workbench/tangworksMode";
import styles from "./TangWorksWorkbench.module.css";

export function ModeSwitcherTitleItem() {
  const tx = useTx();
  const mode = useTangWorksMode((s) => s.mode);
  const targetProjectRoot = useTangWorksMode((s) => s.targetProjectRoot);
  const projectRoot = useProject((s) => s.project?.root ?? null);

  return (
    <div className={styles.modeSwitch} role="tablist" aria-label={tx("TangWorks Mode")}>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "workbench"}
        className={clsx(styles.modeBtn, mode === "workbench" && styles.modeBtnActive)}
        title={tx("Workbench")}
        onClick={() => void openWorkbenchWindow(projectRoot)}
      >
        <Icon name="toolwindow-agents" size={13} />
        <T>Workbench</T>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "editor"}
        className={clsx(styles.modeBtn, mode === "editor" && styles.modeBtnActive)}
        title={tx("Editor")}
        onClick={() => {
          if (mode === "editor") return;
          void openEditorWindow(targetProjectRoot ?? projectRoot);
        }}
      >
        <Icon name="toolwindow-project" size={13} />
        <T>Editor</T>
      </button>
    </div>
  );
}
