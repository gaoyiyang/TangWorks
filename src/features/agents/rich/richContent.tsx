/**
 * Rich fenced blocks in a reply: json-render specs and PlantUML / Graphviz
 * diagrams. The heavy engines are imported only when such a block appears.
 */
import DOMPurify from "dompurify";
import { createRoot, type Root } from "react-dom/client";
import { tx } from "@/platform/i18n";
import { renderGraphviz } from "./graphviz";
import { renderPlantUml } from "./plantuml";
import { renderableSpec } from "./jsonRenderSpec";
import styles from "./RichContent.module.css";

const roots = new WeakMap<HTMLElement, Root>();
const inflight = new WeakMap<HTMLElement, AbortController>();

export function hasRichContent(root: HTMLElement): boolean {
  return !!root.querySelector("[data-json-render-spec], [data-plantuml], [data-graphviz]");
}

function sourceOf(container: HTMLElement): string {
  return container.querySelector("code")?.textContent ?? "";
}

function hideSource(container: HTMLElement, hidden: boolean) {
  const pre = container.querySelector("pre");
  if (pre instanceof HTMLElement) pre.hidden = hidden;
}

function mountSpec(container: HTMLElement, onDrawn?: () => void) {
  if (container.dataset.richMounted === "1") return;
  const source = sourceOf(container);
  if (!renderableSpec(source)) {
    hideSource(container, false);
    return;
  }
  container.classList.add(styles.specBlock!);
  hideSource(container, true);
  const mount = document.createElement("div");
  mount.className = styles.specMount!;
  container.appendChild(mount);
  container.dataset.richMounted = "1";
  void import("./jsonRender").then(({ JsonRenderBlock }) => {
    if (!container.isConnected) return;
    const root = createRoot(mount);
    roots.set(container, root);
    root.render(<JsonRenderBlock source={source} />);
    onDrawn?.();
  });
}

async function drawDiagram(container: HTMLElement, dark: boolean, onDrawn?: () => void) {
  const isPlantUml = container.hasAttribute("data-plantuml");
  const theme = dark ? "dark" : "light";
  if (container.dataset.richState === "ok" && container.dataset.richTheme === theme) return;
  if (container.dataset.richState === "loading" && container.dataset.richTheme === theme) return;
  const source = sourceOf(container);
  if (!source.trim()) return;

  inflight.get(container)?.abort();
  const controller = new AbortController();
  inflight.set(container, controller);
  container.classList.add(styles.diagram!);
  container.dataset.richState = "loading";
  container.dataset.richTheme = theme;
  container.querySelector(`.${styles.diagramBody}`)?.remove();
  container.querySelector(`.${styles.diagramError}`)?.remove();
  const loading = document.createElement("div");
  loading.className = styles.diagramLoading!;
  loading.textContent = tx("Rendering diagram…");
  container.appendChild(loading);
  hideSource(container, true);

  try {
    const svg = isPlantUml
      ? await renderPlantUml(source, { dark, signal: controller.signal })
      : await renderGraphviz(source, { signal: controller.signal });
    if (!container.isConnected || controller.signal.aborted) return;
    loading.remove();
    const body = document.createElement("div");
    body.className = styles.diagramBody!;
    body.innerHTML = DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ADD_TAGS: ["foreignObject"],
      FORBID_TAGS: ["script"],
    });
    container.appendChild(body);
    container.dataset.richState = "ok";
    onDrawn?.();
  } catch (error) {
    if (controller.signal.aborted) return;
    loading.remove();
    container.dataset.richState = "error";
    const message = document.createElement("div");
    message.className = styles.diagramError!;
    message.textContent = error instanceof Error ? error.message : String(error);
    container.appendChild(message);
    hideSource(container, false);
  } finally {
    if (inflight.get(container) === controller) inflight.delete(container);
  }
}

/** Draws or mounts every rich block under `root`; safe to call after every paint. */
export function renderRichContentIn(root: HTMLElement, options: { dark: boolean; onDrawn?: () => void }) {
  root.querySelectorAll<HTMLElement>("[data-json-render-spec]").forEach((el) => mountSpec(el, options.onDrawn));
  root
    .querySelectorAll<HTMLElement>("[data-plantuml], [data-graphviz]")
    .forEach((el) => void drawDiagram(el, options.dark, options.onDrawn));
}

/** Unmounts React roots and aborts renders under a block that is being removed. */
export function disposeRichContent(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>("[data-json-render-spec]").forEach((el) => {
    const rich = roots.get(el);
    if (rich) {
      rich.unmount();
      roots.delete(el);
    }
    inflight.get(el)?.abort();
  });
  root.querySelectorAll<HTMLElement>("[data-plantuml], [data-graphviz]").forEach((el) => {
    inflight.get(el)?.abort();
    inflight.delete(el);
  });
}
