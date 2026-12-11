/**
 * 跨会话 ID 识别与跳转注册表。
 *
 * 将工作台全量快照与原生 `useAgents` store 中的已知会话 ID 汇总到轻量索引中，
 * 让输入框、已发送消息与 Markdown 回复中粘贴或引用的会话 ID 都能渲染为可点击入口，
 * 点击后直接打开对应的原会话。
 */

export interface KnownSessionRef {
  id: string;
  title: string;
}

/** 标准 36 位 UUID 正则（无 lookbehind，兼容 WebKit）。 */
export const BARE_UUID_RE =
  /(^|[^0-9A-Za-z_/-])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9A-Za-z_-])/gi;

/** 精确匹配整段文本是否为标准 UUID。 */
export const EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 工作台/外部汇总的已知会话索引（小写 ID -> 原始 ID 与标题）。 */
const knownSessions = new Map<string, KnownSessionRef>();

/** 由 store.ts 注册的实时任务查询回调，避免 composerLinks 等底层模块循环依赖 store。 */
let storeLookup: ((idOrPrefix: string) => KnownSessionRef | null) | null = null;

/** 由 store.ts 注册的编辑器模式兜底打开回调（openTask）。 */
let fallbackOpener: ((taskId: string) => void) | null = null;

/** 注册原生 `useAgents` store 查询回调。 */
export function registerSessionStoreLookup(fn: (idOrPrefix: string) => KnownSessionRef | null): void {
  storeLookup = fn;
}

/** 注册未挂载工作台时的原会话打开回调（例如编辑器模式下的 `openTask`）。 */
export function registerSessionOpener(fn: (taskId: string) => void): void {
  fallbackOpener = fn;
}

/** 同步已知会话列表到轻量索引（通常由工作台快照或外部列表刷新时调用）。 */
export function registerKnownSessions(tasks: readonly { id: string; title?: string | null }[]): void {
  knownSessions.clear();
  for (const task of tasks) {
    if (!task.id) continue;
    knownSessions.set(task.id.toLowerCase(), {
      id: task.id,
      title: (task.title ?? "").trim(),
    });
  }
}

/** 清空已注册的已知会话（供单元测试重置状态）。 */
export function clearKnownSessions(): void {
  knownSessions.clear();
}

/**
 * 按完整 ID 或至少 8 位唯一前缀查找已知会话。
 * 优先查询实时 `useAgents` store，未命中时再查工作台全量索引。
 */
export function findKnownSession(idOrPrefix: string): KnownSessionRef | null {
  const raw = idOrPrefix.trim();
  if (!raw) return null;

  const fromStore = storeLookup?.(raw);
  if (fromStore) return fromStore;

  const lower = raw.toLowerCase();
  const exact = knownSessions.get(lower);
  if (exact) return exact;

  // 允许 8 位及以上的唯一前缀（与 get_agent_session / SessionDetailsPanel 短 ID 保持一致）
  if (lower.length >= 8) {
    let matched: KnownSessionRef | null = null;
    for (const [key, value] of knownSessions) {
      if (!key.startsWith(lower)) continue;
      if (matched) return null; // 前缀不唯一，避免误跳转
      matched = value;
    }
    if (matched) return matched;
  }

  return null;
}

/**
 * 打开指定会话 ID 对应的原会话：
 * 1. 优先派发可取消的 `tangworks:focus-task` 事件，由工作台直接定位并切换/打开原会话标签页；
 * 2. 若当前不在工作台视图（事件未被消费），回退调用 `openTask(resolvedId, { focus: true })`。
 */
export function openSessionById(sessionId: string): void {
  const trimmed = sessionId.trim();
  if (!trimmed) return;
  const resolvedId = findKnownSession(trimmed)?.id ?? trimmed;
  if (typeof window !== "undefined") {
    const ev = new CustomEvent<{ taskId: string }>("tangworks:focus-task", {
      cancelable: true,
      detail: { taskId: resolvedId },
    });
    window.dispatchEvent(ev);
    if (ev.defaultPrevented) return;
  }
  fallbackOpener?.(resolvedId);
}
