import { useEffect, useState } from "react";
import { executeAction } from "@/platform/actions";
import { shortcutLabel } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { usePlatform } from "@/platform/platformInfo";
import { Button, Checkbox, Icon, Spinner, T } from "@/ui";
import { tangworksLogoUrl as tangworksMark } from "./tangworksLogo";
import { useWorkbenchSlots } from "./contributions";
import { ErrorBoundary, Slot } from "./ErrorBoundary";
import {
  enterWorkbenchInCurrentWindow,
  getExplicitWindowMode,
  getRememberedStartupMode,
  setRememberedStartupMode,
  type TangWorksMode,
} from "./tangworksMode";
import { TitleBar } from "./TitleBar";
import styles from "./Welcome.module.css";

function WelcomeFallback() {
  const opening = useProject((s) => s.opening);
  const version = usePlatform((s) => s.version);
  const isDebug = usePlatform((s) => s.debug);
  const [busy, setBusy] = useState(false);
  return (
    <div className={styles.fallback}>
      <div className={styles.brand}>
        <span className={styles.name}>
          <T>TangWorks</T>
          {isDebug ? "-DEBUG" : ""}
        </span>
        {version && <span className={styles.version}>{version}</span>}
      </div>
      <div className={styles.actions}>
        <Button
          variant="primary"
          icon="folder-open"
          disabled={busy || opening}
          onClick={async () => {
            setBusy(true);
            try {
              await executeAction("file.openProject");
            } finally {
              setBusy(false);
            }
          }}
        >
          <T>Open…</T>
        </Button>
        {(busy || opening) && <Spinner size={14} className={styles.spinner} />}
      </div>
      <div className={styles.hint}>
        <span>
          <T>Open a folder</T>
        </span>
        <span className={styles.keys}>{shortcutLabel("file.openProject")}</span>
      </div>
    </div>
  );
}

/** 首次直接打开 TangWorks 时的启动模式选择页（支持记住选择） */
function StartupModePicker({ onPick }: { onPick: (mode: TangWorksMode, remember: boolean) => void }) {
  const version = usePlatform((s) => s.version);
  const isDebug = usePlatform((s) => s.debug);
  const [remember, setRemember] = useState(true);

  return (
    <div className={styles.modePicker}>
      <div className={styles.modeHeader}>
        <img className={styles.modeLogo} src={tangworksMark} alt="" draggable={false} />
        <div className={styles.modeBrandText}>
          <span className={styles.modeTitle}>
            <T>TangWorks</T>
            {isDebug ? "-DEBUG" : ""}
          </span>
          {version && <span className={styles.version}>{version}</span>}
        </div>
      </div>

      <div className={styles.modeCards}>
        <button type="button" className={styles.modeCard} onClick={() => onPick("workbench", remember)}>
          <span className={styles.modeCardIcon}>
            <Icon name="toolwindow-agents" size={24} />
          </span>
          <span className={styles.modeCardTitle}>
            <T>Workbench</T>
          </span>
        </button>

        <button type="button" className={styles.modeCard} onClick={() => onPick("editor", remember)}>
          <span className={styles.modeCardIcon}>
            <Icon name="toolwindow-project" size={24} />
          </span>
          <span className={styles.modeCardTitle}>
            <T>Editor</T>
          </span>
        </button>
      </div>

      <label className={styles.modeRemember}>
        <Checkbox checked={remember} onChange={setRemember} />
        <span>
          <T>Remember my choice</T>
        </span>
      </label>
    </div>
  );
}

/** Shown while no project is open; a feature can replace the content via `provideWelcomeView`. */
export function Welcome() {
  const Provided = useWorkbenchSlots((s) => s.welcome);
  const opening = useProject((s) => s.opening || s.openingPath !== null);
  const [pickedMode, setPickedMode] = useState<TangWorksMode | null>(() => {
    // 1. 若当前窗口已被显式指定为编辑器或工作台（例如从工作台点击「编辑器」新弹出的独立编辑器窗口），严格遵从，绝不劫持
    const explicit = getExplicitWindowMode();
    if (explicit) return explicit;
    // 2. 无论是首次启动还是全部窗口关闭后重新打开（如 macOS Dock / 桌宠常驻后再次启动的 project-1 窗口），
    //    一律遵从已记住的启动模式：仅当默认启动为「编辑器」时才展示原版项目选择页；否则进入工作台或模式选择页。
    return getRememberedStartupMode();
  });

  // 记住启动模式为「工作台」且当前并非正在打开外部项目时，稍作防抖确认无启动参数项目后再进入工作台
  useEffect(() => {
    if (!Provided || pickedMode !== "workbench" || opening || getExplicitWindowMode() === "editor") return;
    const timer = window.setTimeout(() => {
      const state = useProject.getState();
      if (state.project || state.opening || state.openingPath !== null) return;
      if (getExplicitWindowMode() === "editor") return;
      void enterWorkbenchInCurrentWindow();
    }, 120);
    return () => window.clearTimeout(timer);
  }, [Provided, opening, pickedMode]);

  const handlePick = (mode: TangWorksMode, remember: boolean) => {
    setRememberedStartupMode(remember ? mode : null);
    setPickedMode(mode);
    if (mode === "workbench") {
      void enterWorkbenchInCurrentWindow();
    }
  };

  return (
    <div className={styles.root}>
      <TitleBar minimal title="TangWorks" />
      <main className={styles.main}>
        {Provided ? (
          pickedMode === null ? (
            <StartupModePicker onPick={handlePick} />
          ) : pickedMode === "workbench" ? (
            <div className={styles.fallback}>
              <Spinner size={18} />
            </div>
          ) : (
            <ErrorBoundary name="welcome view" fallback={<WelcomeFallback />}>
              <Slot component={Provided} />
            </ErrorBoundary>
          )
        ) : (
          <WelcomeFallback />
        )}
      </main>
    </div>
  );
}
