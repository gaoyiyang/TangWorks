/**
 * 划选文本悬浮动作气泡（`SelectionActionBubble`）：
 *  - 在流式消息选中文本附近自动定位（上方优先，触顶自动翻折到下方），随容器滚动同步追踪
 *  - 主画布与 Ask 抽屉提供「复制 / 引用 / 提问（就地展开迷你输入框并打开 Ask 抽屉）」
 *  - 只读子会话视图（Delegation / Subagent）自动收敛为仅显示「复制」
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { Button, Icon, copyText } from "@/ui";
import { showError } from "@/workbench/messages";
import { createAskSession } from "../store";
import { useSessionDrawer } from "./drawerContext";
import styles from "./SelectionActionBubble.module.css";

interface SelectionState {
  text: string;
  top: number;
  left: number;
  below: boolean;
}

export function SelectionActionBubble({
  containerRef,
  taskId,
  archived,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  taskId: string;
  archived: boolean;
}) {
  const tx = useTx();
  const { openDrawer, readOnly } = useSessionDrawer();
  const bubbleRef = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [askMode, setAskMode] = useState(false);
  const [askText, setAskText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const measureSelection = useCallback(() => {
    // Ask 输入框已展开时冻结坐标避免焦点丢失收起
    if (askMode) return;
    const container = containerRef.current;
    if (!container) return;
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelection(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setSelection(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) {
      setSelection(null);
      return;
    }
    // 排除输入框内或按钮内部选区
    const anchorEl =
      range.commonAncestorContainer instanceof Element
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
    if (anchorEl?.closest("input, textarea, [contenteditable]")) {
      setSelection(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const bounds = container.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    // 若选区完全滚出可视流区域外则隐藏
    if (rect.bottom < bounds.top || rect.top > bounds.bottom) {
      setSelection(null);
      return;
    }
    const below = rect.top - bounds.top < 54;
    const top = below ? Math.min(rect.bottom + 8, window.innerHeight - 48) : Math.max(rect.top - 40, 8);
    const left = Math.min(Math.max(rect.left + rect.width / 2 - 90, 12), window.innerWidth - 240);
    setSelection({ text, top, left, below });
  }, [askMode, containerRef]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onMouseUp = () => window.setTimeout(measureSelection, 0);
    const onKeyUp = () => window.setTimeout(measureSelection, 0);
    const onScroll = () => measureSelection();
    const onMouseDown = (e: MouseEvent) => {
      if (bubbleRef.current?.contains(e.target as Node | null)) return;
      setAskMode(false);
      setAskText("");
      setSelection(null);
    };
    container.addEventListener("mouseup", onMouseUp);
    container.addEventListener("keyup", onKeyUp);
    container.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("mousedown", onMouseDown, true);
    return () => {
      container.removeEventListener("mouseup", onMouseUp);
      container.removeEventListener("keyup", onKeyUp);
      container.removeEventListener("scroll", onScroll);
      document.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [containerRef, measureSelection]);

  if (!selection) return null;

  const submitAsk = async () => {
    const prompt = askText.trim();
    if (!prompt || submitting) return;
    setSubmitting(true);
    try {
      const child = await createAskSession({
        parentTaskId: taskId,
        quoteText: selection.text,
        prompt: { text: prompt, files: [], images: [] },
        provider: null,
        config: [],
      });
      setAskMode(false);
      setAskText("");
      setSelection(null);
      document.getSelection()?.removeAllRanges();
      openDrawer({ kind: "ask", taskId: child.id, parentTaskId: taskId });
    } catch (err) {
      void showError("Failed to start question session", String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      ref={bubbleRef}
      className={styles.bubble}
      style={{ top: `${selection.top}px`, left: `${selection.left}px` }}
      role="toolbar"
      aria-label={tx("Selection actions")}
      onMouseDown={(e) => {
        if (!askMode) e.preventDefault();
      }}
    >
      {!askMode ? (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.actionBtn}
            onClick={() => {
              void copyText(selection.text);
              setSelection(null);
            }}
          >
            <Icon name="copy" size={13} />
            <span>{tx("Copy")}</span>
          </button>
          {!readOnly && !archived && (
            <>
              <button
                type="button"
                className={styles.actionBtn}
                onClick={() => {
                  void executeAction("agents.quoteReply", { task: taskId, text: selection.text });
                  setSelection(null);
                }}
              >
                <Icon name="quote" size={13} />
                <span>{tx("Quote")}</span>
              </button>
              <button type="button" className={styles.actionBtn} onClick={() => setAskMode(true)}>
                <Icon name="help" size={13} />
                <span>{tx("Ask")}</span>
              </button>
            </>
          )}
        </div>
      ) : (
        <form
          className={styles.askForm}
          onSubmit={(e) => {
            e.preventDefault();
            void submitAsk();
          }}
        >
          <input
            autoFocus
            type="text"
            className={styles.askInput}
            placeholder={tx("Ask about selected text…")}
            value={askText}
            onChange={(e) => setAskText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setAskMode(false);
                setAskText("");
              }
            }}
          />
          <Button size="small" type="submit" disabled={submitting || !askText.trim()}>
            {tx("Send")}
          </Button>
        </form>
      )}
    </div>
  );
}
