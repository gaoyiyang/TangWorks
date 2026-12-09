/**
 * PlantUML rendering for ```plantuml fences.
 *
 * PlantUML's own browser build (`@plantuml/core`) draws the diagram locally: no
 * server, no Java, no Graphviz binary, so the source never leaves the machine.
 * It is several MB, so it is imported the first time a fence is rendered and
 * kept for every fence after that.
 *
 * Graphviz layouts look up a global `Viz`; the package's `viz-global.js` only
 * sets it when the page has no AMD loader, so the same Viz.js release is taken
 * from its ES module and handed over instead.
 */

type SupportFileLoader = (file: string, ok: () => void, fail: (message: string) => void) => boolean;

const SUPPORT_FILES = new Map<string, () => Promise<unknown>>([
  ["themes.js", () => import("@plantuml/core/themes.js")],
  ["emoji.js", () => import("@plantuml/core/emoji.js")],
  ["openiconic.js", () => import("@plantuml/core/openiconic.js")],
]);

export const loadSupportFile: SupportFileLoader = (file, ok, fail) => {
  const load = SUPPORT_FILES.get(file);
  if (!load) {
    fail(`${file} is not available`);
    return true;
  }
  load().then(
    () => ok(),
    (err: unknown) => fail(err instanceof Error ? err.message : String(err)),
  );
  return true;
};

type PlantUmlEngine = typeof import("@plantuml/core");

let engine: Promise<PlantUmlEngine> | null = null;

function loadEngine(): Promise<PlantUmlEngine> {
  if (!engine) {
    const host = globalThis as { PLANTUML_STDLIB_LOADER?: SupportFileLoader; Viz?: unknown };
    host.PLANTUML_STDLIB_LOADER = loadSupportFile;
    const loading = import("@viz-js/viz").then((viz) => {
      host.Viz = viz;
      return import("@plantuml/core");
    });
    engine = loading;
    loading.catch(() => {
      if (engine === loading) engine = null;
    });
  }
  return engine;
}

/** Markdown fences often leave out the `@start…` / `@end…` markers. */
export function withDiagramMarkers(source: string): string {
  return source.trimStart().startsWith("@start") ? source : `@startuml\n${source}\n@enduml`;
}

function abortError(): Error {
  return new DOMException("The render was cancelled", "AbortError");
}

/** The render last queued; the next one starts once it has settled. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Draw a ```plantuml fence as SVG markup. Calls run one at a time, in order:
 * the engine keeps the diagram in progress in module state.
 */
export function renderPlantUml(source: string, options: { dark: boolean; signal?: AbortSignal }): Promise<string> {
  const { dark, signal } = options;
  const run = async (): Promise<string> => {
    if (signal?.aborted) throw abortError();
    const { renderToString } = await loadEngine();
    if (signal?.aborted) throw abortError();
    return new Promise<string>((resolve, reject) => {
      renderToString(withDiagramMarkers(source).split(/\r\n|\r|\n/), resolve, (message) => reject(new Error(message)), {
        dark,
      });
    });
  };
  const result = queue.then(run);
  queue = result.catch(() => {});
  return result;
}
