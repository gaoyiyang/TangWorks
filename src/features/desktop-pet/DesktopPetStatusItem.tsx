/** 状态栏快捷开关：一键显示/隐藏内置桌宠，右键打开桌宠设置与市场 */
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { Icon } from "@/ui";
import { useDesktopPet } from "./store";
import styles from "./DesktopPet.module.css";

export function DesktopPetStatusItem() {
  const tx = useTx();
  const enabled = useDesktopPet((s) => s.enabled);
  const toggleEnabled = useDesktopPet((s) => s.toggleEnabled);

  return (
    <button
      type="button"
      className={clsx(styles.statusBtn, enabled && styles.statusBtnActive)}
      title={enabled ? tx("Hide Desktop Pet") : tx("Show Desktop Pet")}
      onClick={toggleEnabled}
      onContextMenu={(e) => {
        e.preventDefault();
        void executeAction("desktopPet.settings");
      }}
    >
      <Icon name="toolwindow-agents" size={12} />
      <span>{tx("Desktop Pet")}</span>
    </button>
  );
}
