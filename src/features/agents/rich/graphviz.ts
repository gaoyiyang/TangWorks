/** Graphviz rendering for ```dot / ```graphviz / ```gv fences. */
import type { Engine, Graphviz } from "@hpcc-js/wasm-graphviz";

let loading: Promise<Graphviz> | null = null;

function loadGraphviz(): Promise<Graphviz> {
  if (!loading) {
    const promise = import("@hpcc-js/wasm-graphviz").then((m) => m.Graphviz.load());
    loading = promise;
    promise.catch(() => {
      if (loading === promise) loading = null;
    });
  }
  return loading;
}

/** Draw DOT source as SVG. */
export async function renderGraphviz(
  source: string,
  options: { signal?: AbortSignal; engine?: Engine } = {},
): Promise<string> {
  const graphviz = await loadGraphviz();
  if (options.signal?.aborted) throw new DOMException("The render was cancelled", "AbortError");
  return graphviz.layout(source, "svg", options.engine ?? "dot");
}
