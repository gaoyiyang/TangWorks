/** Turning a ```spec fence into a json-render spec, with its streaming parser. */
import { compileSpecStream, parseSpecStreamLine, type Spec, type UIElement } from "@json-render/core";

/** The fence is a spec when its first non-empty line is a patch. */
export function isSpecStream(source: string): boolean {
  const first = source.split("\n").find((line) => line.trim() !== "");
  return first !== undefined && parseSpecStreamLine(first) !== null;
}

/** json-render 0.21 writes patches with plain assignment: `__proto__` would poison the window. */
function reachesPrototype(line: string): boolean {
  const patch = parseSpecStreamLine(line);
  if (!patch) return false;
  return [patch.path, patch.from].some((pointer) => typeof pointer === "string" && pointer.includes("__proto__"));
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

/** Whether an element is, through `children` or `slots`, its own descendant. */
export function hasChildCycle(spec: Spec): boolean {
  const { root, elements } = spec;
  if (!elements || typeof root !== "string" || !hasOwn(elements, root)) return false;
  const done = new Set<string>();
  const onPath = new Set<string>([root]);
  const stack = [{ key: root, children: childKeys(elements[root]), next: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.next === frame.children.length) {
      stack.pop();
      onPath.delete(frame.key);
      done.add(frame.key);
      continue;
    }
    const child = frame.children[frame.next++];
    if (typeof child !== "string") continue;
    if (onPath.has(child)) return true;
    if (done.has(child) || !hasOwn(elements, child)) continue;
    onPath.add(child);
    stack.push({ key: child, children: childKeys(elements[child]), next: 0 });
  }
  return false;
}

/** The fence's spec, or `null` when it is not one json-render can render. */
export function renderableSpec(source: string): Spec | null {
  if (!isSpecStream(source)) return null;
  try {
    const compiled = compileSpec(source);
    return hasChildCycle(compiled) ? null : compiled;
  } catch {
    return null;
  }
}
