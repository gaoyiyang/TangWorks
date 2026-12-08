/**
 * 可折叠结构化 JSON 树浏览组件（带「树形 ⇄ 原始 JSON」一键切换）：
 * 用于渲染未知 MCP 工具或结构化 JSON 工具输出，保持低噪声、可读且不阻塞滚动性能。
 */
import { useState } from "react";
import { useTx } from "@/platform/i18n";
import styles from "../Session.module.css";

export function tryParseStructuredJson(raw: string | null | undefined): unknown | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export function JsonTree({ data, raw }: { data: unknown; raw: string }) {
  const tx = useTx();
  const [showRaw, setShowRaw] = useState(false);

  return (
    <div className={styles.jsonTreeWrap}>
      <div className={styles.jsonTreeToolbar}>
        <button type="button" className={styles.jsonToggleBtn} onClick={() => setShowRaw((v) => !v)}>
          {showRaw ? tx("Tree view") : tx("Raw JSON")}
        </button>
      </div>
      {showRaw ? (
        <pre className={styles.output}>{raw}</pre>
      ) : (
        <div className={styles.jsonTreeBody}>
          <JsonNode value={data} depth={0} />
        </div>
      )}
    </div>
  );
}

function JsonNode({ label, value, depth }: { label?: string; value: unknown; depth: number }) {
  const [open, setOpen] = useState(depth < 2);
  const isArr = Array.isArray(value);
  const isObj = typeof value === "object" && value !== null;

  if (!isObj) {
    const rendered = typeof value === "string" ? JSON.stringify(value) : value === null ? "null" : String(value);
    return (
      <div className={styles.jsonLeaf}>
        {label !== undefined && <span className={styles.jsonKey}>{label}: </span>}
        <span className={typeof value === "string" ? styles.jsonString : styles.jsonPrimitive}>{rendered}</span>
      </div>
    );
  }

  const entries = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);

  return (
    <div className={styles.jsonBranch}>
      <button type="button" className={styles.jsonBranchBtn} onClick={() => setOpen((v) => !v)}>
        <span className={styles.jsonTwist}>{open ? "▾" : "▸"}</span>
        {label !== undefined && <span className={styles.jsonKey}>{label}: </span>}
        <span className={styles.jsonMeta}>{isArr ? `[${entries.length}]` : `{${entries.length}}`}</span>
      </button>
      {open && (
        <div className={styles.jsonChildren}>
          {entries.slice(0, 80).map(([k, v]) => (
            <JsonNode key={k} label={k} value={v} depth={depth + 1} />
          ))}
          {entries.length > 80 && <div className={styles.jsonMeta}>… (+{entries.length - 80})</div>}
        </div>
      )}
    </div>
  );
}
