/**
 * 工作台与会话目录的实时轻量文件搜索器（直接基于 `commands.fsReadDir` 扫描目标目录）：
 *
 * 解决两个痛点：
 *  1. `commands.findFiles` 仅查窗口 `main` 绑定的旧静态项目索引，工作台切换到其他项目或 Worktree 时搜不到文件；
 *  2. 刚在磁盘新建/重命名的文件（如中文文档）尚未进入旧索引时，`@` 菜单立即就能搜到，与右侧项目树完全同步。
 */
import { call, commands } from "@/platform/ipc";

export interface LiveFileEntry {
  path: string;
  rel: string;
  dir: boolean;
}

export interface LiveFileMatch extends LiveFileEntry {
  indices: number[];
  score: number;
}

/** 扫描时直接跳过的高噪音目录，确保大仓库也在几十毫秒内完成扫描且不卡顿 */
const IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "target",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".vite",
  "__pycache__",
  ".venv",
  "venv",
  ".gradle",
  ".idea",
  "Pods",
  "DerivedData",
]);

const MAX_SCAN_ENTRIES = 3500;
const MAX_SCAN_DEPTH = 7;
const MAX_CONCURRENCY = 6;
const CACHE_TTL_MS = 3500;

interface RootCache {
  at: number;
  entries: LiveFileEntry[];
  inflight?: Promise<LiveFileEntry[]>;
}

const cacheByRoot = new Map<string, RootCache>();

function normalizeRoot(root: string): string {
  return root.replace(/\\/g, "/").replace(/\/+$/, "");
}

function joinPath(base: string, name: string): string {
  const cleanBase = base.replace(/[\\/]+$/, "");
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${cleanBase}${sep}${name}`;
}

/** 广度优先扫描目标目录（有限并发与上限），避免阻塞主线程或遍历巨型依赖目录 */
async function scanRootLive(root: string): Promise<LiveFileEntry[]> {
  const entries: LiveFileEntry[] = [];
  const queue: { abs: string; rel: string; depth: number }[] = [{ abs: root, rel: "", depth: 0 }];
  let cursor = 0;

  const worker = async (): Promise<void> => {
    if (entries.length >= MAX_SCAN_ENTRIES) return;
    const next = queue[cursor++];
    if (!next) return;
    let children;
    try {
      children = await call(commands.fsReadDir(next.abs));
    } catch {
      return worker();
    }
    for (const child of children) {
      if (entries.length >= MAX_SCAN_ENTRIES) break;
      const name = child.name;
      if (!name || name === "." || name === "..") continue;
      const isDir = child.kind === "dir";
      if (isDir && IGNORED_DIRS.has(name)) continue;
      const rel = next.rel ? `${next.rel}/${name}` : name;
      const abs = child.path || joinPath(next.abs, name);
      entries.push({ path: abs, rel, dir: isDir });
      if (isDir && next.depth + 1 < MAX_SCAN_DEPTH) {
        queue.push({ abs, rel, depth: next.depth + 1 });
      }
    }
    return worker();
  };

  // 首层先同步展开一次，让后续并发 worker 有足够的目录可并行扫描
  if (queue.length > 0) {
    const first = queue[cursor++]!;
    try {
      const top = await call(commands.fsReadDir(first.abs));
      for (const child of top) {
        if (entries.length >= MAX_SCAN_ENTRIES) break;
        const name = child.name;
        if (!name || name === "." || name === "..") continue;
        const isDir = child.kind === "dir";
        if (isDir && IGNORED_DIRS.has(name)) continue;
        const rel = name;
        const abs = child.path || joinPath(first.abs, name);
        entries.push({ path: abs, rel, dir: isDir });
        if (isDir && MAX_SCAN_DEPTH > 1) {
          queue.push({ abs, rel, depth: 1 });
        }
      }
    } catch {
      return [];
    }
  }

  const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, Math.max(1, queue.length - cursor)) }, () => worker());
  await Promise.all(workers);
  return entries;
}

/** 获取指定根目录的最新文件清单（短 TTL 缓存防重复扫盘，超期自动刷新） */
export async function getLiveRootEntries(root: string, forceRefresh = false): Promise<LiveFileEntry[]> {
  if (!root.trim()) return [];
  const key = normalizeRoot(root);
  const now = Date.now();
  const cached = cacheByRoot.get(key);
  if (!forceRefresh && cached && now - cached.at < CACHE_TTL_MS) {
    return cached.entries;
  }
  if (cached?.inflight) return cached.inflight;

  const inflight = scanRootLive(root)
    .then((entries) => {
      cacheByRoot.set(key, { at: Date.now(), entries });
      return entries;
    })
    .catch(() => cached?.entries ?? []);

  cacheByRoot.set(key, { at: cached?.at ?? 0, entries: cached?.entries ?? [], inflight });
  return inflight;
}

/** 主动使某个目录的缓存失效（例如新建/删除文件或刷新目录树时） */
export function invalidateLiveFileCache(root?: string): void {
  if (!root) {
    cacheByRoot.clear();
    return;
  }
  cacheByRoot.delete(normalizeRoot(root));
}

/** 支持中文精确子串匹配与路径模糊子序列匹配，并返回高亮字符索引与排序得分 */
function scoreMatch(rel: string, rawQuery: string): { score: number; indices: number[] } | null {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return { score: 0, indices: [] };

  const lower = rel.toLowerCase();
  const baseStart = lower.lastIndexOf("/") + 1;
  const base = lower.slice(baseStart);

  // 1. 文件名精确连续子串命中（最高优先级，完美支持中文文件名如 `@测` 命中 `测试计划与测试用例.md`）
  const baseIdx = base.indexOf(q);
  if (baseIdx >= 0) {
    const start = baseStart + baseIdx;
    const indices = Array.from({ length: q.length }, (_, i) => start + i);
    const exactPrefixBonus = baseIdx === 0 ? 40 : 0;
    return { score: 1000 + exactPrefixBonus - rel.length * 0.1, indices };
  }

  // 2. 完整相对路径连续子串命中
  const fullIdx = lower.indexOf(q);
  if (fullIdx >= 0) {
    const indices = Array.from({ length: q.length }, (_, i) => fullIdx + i);
    return { score: 700 - rel.length * 0.1, indices };
  }

  // 3. 按字符子序列模糊匹配（兼容 `djcs` / `docs测试` 等跨段输入）
  const indices: number[] = [];
  let qi = 0;
  let consecutive = 0;
  let bonus = 0;
  for (let i = 0; i < lower.length && qi < q.length; i++) {
    if (lower[i] === q[qi]) {
      indices.push(i);
      if (i === baseStart || i === 0 || lower[i - 1] === "/" || lower[i - 1] === "-" || lower[i - 1] === "_") {
        bonus += 15;
      }
      if (indices.length >= 2 && indices[indices.length - 1]! === indices[indices.length - 2]! + 1) {
        consecutive += 1;
        bonus += consecutive * 6;
      } else {
        consecutive = 0;
      }
      qi++;
    }
  }
  if (qi < q.length) return null;
  return { score: 300 + bonus - rel.length * 0.2, indices };
}

/** 在指定 `root` 目录下实时模糊检索最新文件与文件夹 */
export async function searchLiveFiles(root: string, query: string, limit: number): Promise<LiveFileMatch[]> {
  const entries = await getLiveRootEntries(root);
  if (!query.trim()) {
    return entries.slice(0, limit).map((e) => ({ ...e, indices: [], score: 0 }));
  }
  const matched: LiveFileMatch[] = [];
  for (const entry of entries) {
    const m = scoreMatch(entry.rel, query);
    if (!m) continue;
    // 文件略优先于同名目录
    const kindBonus = entry.dir ? 0 : 12;
    matched.push({ ...entry, indices: m.indices, score: m.score + kindBonus });
  }
  matched.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
  return matched.slice(0, limit);
}
