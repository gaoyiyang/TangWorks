/**
 * The IDEA-style shell (Islands): title bar, tool window stripes and island
 * panels around the editor area on the frame background, status bar, and the
 * overlay layer. Without an open project the welcome view replaces the frame,
 * or, editing loose files (LightEdit), a frame with the editor only.
 */
import { useEffect, useSyncExternalStore } from "react";
import { useEditorRegistry } from "@/editor/api";
import { Breadcrumbs } from "@/editor/core";
import { basename, useProject } from "@/platform/project";
import { usePlatform } from "@/platform/platformInfo";
import { remoteLocation, useRemote } from "@/platform/remote";
import { isUntitledUri, untitledTitle } from "@/platform/virtualDocs";
import { useT } from "@/platform/i18n";
import { ProgressBar, T } from "@/ui";
import projectMark from "../../src-tauri/icons/source/tangworks-mark.svg";
import { useDistractionFree } from "./distractionFree";
import { EditorArea } from "./EditorArea";
import { OverlayHost } from "./OverlayHost";
import { subscribeTabColors, tabColorOverride, tabColorVars, tabColorsVersion } from "./tabColors";
import { StatusBar } from "./StatusBar";
import { TitleBar } from "./TitleBar";
import { WindowGroupTabs } from "./WindowGroupTabs";
import { useApplyTheme } from "./theme";
import { ToolWindowLayout } from "./toolwindows/ToolWindows";
import { Welcome } from "./Welcome";
import { WindowResizeHandles } from "./WindowResizeHandles";
import { useContributions, useStandaloneEditor, useWorkbenchSlots } from "./contributions";
import { ErrorBoundary, Slot } from "./ErrorBoundary";
import { recordEditorWindowProject, useTangWorksMode } from "./tangworksMode";
import styles from "./Workbench.module.css";

/** View › Appearance switches (`appearance.showMainToolbar`, `appearance.showStatusBar`), shown by default. */
function useAppearanceFlag(key: "showMainToolbar" | "showStatusBar"): boolean {
  return useProject((s) => s.settings?.appearance?.[key] !== false);
}

/** Where View › Appearance › Navigation Bar puts the file path breadcrumbs. */
type NavigationBarPosition = "top" | "statusBar" | "hidden";
function useNavigationBarPosition(): NavigationBarPosition {
  const position = useProject((s) => s.settings?.appearance?.navigationBar);
  // Nothing loaded yet, or a malformed value: match the backend default (`statusBar`).
  return position === "top" || position === "statusBar" || position === "hidden" ? position : "statusBar";
}

/** LightEdit: editor tabs only; no tool windows, toolbar widgets or project status items. */
function LightEditFrame({ title }: { title?: string }) {
  const path = useEditorRegistry((s) => s.active?.ctx.path);
  const distractionFree = useDistractionFree((s) => s.active);
  const statusBar = useAppearanceFlag("showStatusBar");
  const name = path ? (isUntitledUri(path) ? untitledTitle(path) : basename(path)) : "LightEdit";
  return (
    <>
      <TitleBar lightEdit compact={distractionFree} title={title ?? name} />
      <main className={styles.lightEdit} data-light-edit>
        <div className={styles.lightEditIsland}>
          <EditorArea />
        </div>
      </main>
      {!distractionFree && statusBar && <StatusBar lightEdit />}
    </>
  );
}

function ProjectOpening({ path }: { path: string }) {
  const t = useT();
  const isDebug = usePlatform((s) => s.debug);
  const label = t("app.project.opening", { name: basename(path) || path });
  return (
    <div className={styles.opening} data-project-opening>
      <TitleBar />
      <WindowGroupTabs />
      <div className={styles.openingBody} role="status" aria-label={label}>
        <div className={styles.openingBrand} aria-hidden="true">
          <img className={styles.openingLogo} src={projectMark} alt="" draggable={false} />
          <span>
            <T>TangWorks</T>
            {isDebug ? "-DEBUG" : ""}
          </span>
        </div>
        <ProgressBar className={styles.openingProgress} aria-label={label} />
        <div className={styles.openingTitle}>{label}</div>
        <div className={styles.openingPath} title={path}>
          {path}
        </div>
      </div>
    </div>
  );
}

export function Workbench() {
  useApplyTheme();
  useSyncExternalStore(subscribeTabColors, tabColorsVersion);
  const banners = useContributions((s) => s.workbenchBanners);
  const project = useProject((s) => s.project);
  const lightEdit = useProject((s) => s.lightEdit);
  const standaloneTitle = useStandaloneEditor((s) => s.title);
  const openingPath = useProject((s) => s.openingPath);
  const remoteTarget = useRemote((s) => s.session?.target ?? null);
  const root = project?.root ?? null;
  const distractionFree = useDistractionFree((s) => s.active);
  const mainToolbar = useAppearanceFlag("showMainToolbar");
  const statusBar = useAppearanceFlag("showStatusBar");
  const navBarPosition = useNavigationBarPosition();
  const tangworksMode = useTangWorksMode((s) => s.mode);
  const TangWorksWorkbench = useWorkbenchSlots((s) => s.tangworksWorkbench);
  const showTangWorksWorkbench = tangworksMode === "workbench" && !!TangWorksWorkbench;

  // 同步当前编辑器窗口所打开的项目，供工作台切回编辑器时优先复用已打开的编辑器窗口
  useEffect(() => {
    recordEditorWindowProject(tangworksMode === "editor" ? root : null);
  }, [root, tangworksMode]);
  const frame =
    project || showTangWorksWorkbench
      ? styles.framed
      : lightEdit || standaloneTitle
        ? styles.lightEditFrame
        : undefined;
  const tintName = openingPath ? basename(openingPath) || openingPath : project?.name;
  const tintRoot = openingPath ?? (remoteTarget && root ? remoteLocation(remoteTarget, root) : root);

  return (
    <div
      className={frame ? `${styles.workbench} ${frame}` : styles.workbench}
      data-project-frame=""
      style={tintName ? tabColorVars(tintName, tintRoot ? tabColorOverride(tintRoot) : null) : undefined}
    >
      <div className={styles.content} inert={openingPath !== null} aria-hidden={openingPath ? true : undefined}>
        {project || showTangWorksWorkbench ? (
          <>
            <TitleBar compact={distractionFree || !mainToolbar} />
            {!showTangWorksWorkbench && !distractionFree && navBarPosition === "top" && (
              <Breadcrumbs className={styles.navigationBar} />
            )}
            {!showTangWorksWorkbench && !distractionFree && <WindowGroupTabs />}
            {[...banners.values()].map(({ id, component: Banner }) => (
              <Banner key={id} />
            ))}
            {showTangWorksWorkbench && TangWorksWorkbench ? (
              <ErrorBoundary name="tangworks workbench">
                <Slot component={TangWorksWorkbench} />
              </ErrorBoundary>
            ) : (
              <ToolWindowLayout key={root} editor={<EditorArea />} />
            )}
            {!distractionFree && statusBar && <StatusBar />}
          </>
        ) : lightEdit || standaloneTitle ? (
          <LightEditFrame title={standaloneTitle ?? undefined} />
        ) : (
          <Welcome />
        )}
      </div>
      {openingPath && <ProjectOpening path={openingPath} />}
      <OverlayHost />
      <WindowResizeHandles />
    </div>
  );
}
