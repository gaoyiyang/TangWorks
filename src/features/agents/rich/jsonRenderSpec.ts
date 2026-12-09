/** Turning a ```spec fence into a json-render spec, with its streaming parser. */
import { compileSpecStream, parseSpecStreamLine, type Spec, type UIElement } from "@json-render/core";

/** The fence is a spec when its first non-empty line is a patch. */
export function isSpecStream(source: string): boolean {
  const first = source.split("\n").find((line) => line.trim() !== "");
  return first !== undefined && parseSpecStreamLine(first) !== null;
}

const FORBIDDEN_POINTER_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** Decode one JSON Pointer segment (`~1` is `/`, `~0` is `~`). */
function pointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function unsafePointer(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return value.split("/").some((segment) => FORBIDDEN_POINTER_SEGMENTS.has(pointerSegment(segment)));
}

/** json-render 0.21 writes patches with plain assignment: a prototype path would poison the window. */
function reachesPrototype(line: string): boolean {
  const patch = parseSpecStreamLine(line);
  if (!patch) return false;
  return unsafePointer(patch.path) || unsafePointer(patch.from);
}

export function compileSpec(source: string): Spec {
  const safe = source
    .split("\n")
    .filter((line) => !reachesPrototype(line))
    .join("\n");
  return compileSpecStream(safe, { root: "", elements: {} }) as Spec;
}

const hasOwn = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

function childKeys(element: UIElement | null | undefined): unknown[] {
  if (!element || typeof element !== "object") return [];
  const keys: unknown[] = Array.isArray(element.children) ? [...element.children] : [];
  const slots: unknown = element.slots;
  if (slots && typeof slots === "object") {
    for (const slot of Object.values(slots)) if (Array.isArray(slot)) keys.push(...slot);
  }
  return keys;
}

const MAX_SPEC_NODES = 500;
const MAX_SPEC_DEPTH = 32;

/**
 * Walks the render tree by occurrence (not by unique key), so a diamond DAG that expands
 * exponentially is rejected before React sees it.
 */
function inspectSpec(spec: Spec, maxNodes: number, maxDepth: number): boolean {
  const { root, elements } = spec;
  if (!elements || typeof root !== "string" || !hasOwn(elements, root)) return true;
  const onPath = new Set<string>([root]);
  const stack = [{ key: root, depth: 0, children: childKeys(elements[root]), next: 0 }];
  let nodes = 1;
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.next === frame.children.length) {
      stack.pop();
      onPath.delete(frame.key);
      continue;
    }
    const child = frame.children[frame.next++];
    if (typeof child !== "string") continue;
    if (onPath.has(child)) return false;
    nodes += 1;
    if (nodes > maxNodes) return false;
    if (!hasOwn(elements, child)) continue;
    const depth = frame.depth + 1;
    if (depth > maxDepth) return false;
    onPath.add(child);
    stack.push({ key: child, depth, children: childKeys(elements[child]), next: 0 });
  }
  return true;
}

/** The fence's spec, or `null` when it is not one json-render can render. */
export function renderableSpec(source: string): Spec | null {
  if (!isSpecStream(source)) return null;
  try {
    const compiled = compileSpec(source);
    return inspectSpec(compiled, MAX_SPEC_NODES, MAX_SPEC_DEPTH) ? compiled : null;
  } catch {
    return null;
  }
}
