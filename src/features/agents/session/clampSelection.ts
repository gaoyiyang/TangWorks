/**
 * Keeps a double- or triple-click selection inside the conversation row it was made in. WebKit
 * extends a word or paragraph at the end of a message past its unselectable footer, into the next
 * message.
 */
export function clampSelectionToRow(selection: Selection | null, row: Element, scroller?: HTMLElement | null) {
  if (!selection?.rangeCount) return;
  const range = selection.getRangeAt(0);
  const startInside = row.contains(range.startContainer);
  const endInside = row.contains(range.endContainer);
  if (startInside && endInside) return;
  const texts = selectableTexts(row);
  const first = texts[0];
  const last = texts.at(-1);
  if (!first || !last) return;
  // A deferred multi-click handler can run after the selection moved elsewhere. Moving it
  // back to this row would also make the browser scroll to the stale selection.
  if (!startInside && !endInside) return;
  const [startNode, startOffset] = startInside ? [range.startContainer, range.startOffset] : [first, 0];
  const [endNode, endOffset] = endInside ? [range.endContainer, range.endOffset] : [last, last.length];
  const backward = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset;
  // WebView2 / Chromium 在调用 setBaseAndExtent 重设选区边界时可能自动把容器往上滚动，
  // 这里同步保存并在重设后恢复 scrollTop，避免双击最后一条消息时页面突然跳滚。
  const scrollHost = scroller ?? row.closest<HTMLElement>("[data-selection-scope]");
  const prevTop = scrollHost?.scrollTop;
  if (backward) selection.setBaseAndExtent(endNode, endOffset, startNode, startOffset);
  else selection.setBaseAndExtent(startNode, startOffset, endNode, endOffset);
  if (scrollHost && prevTop !== undefined && scrollHost.scrollTop !== prevTop) {
    scrollHost.scrollTop = prevTop;
  }
}

function selectableTexts(row: Element): Text[] {
  const texts: Text[] = [];
  const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!node.nodeValue?.trim() || !parent) continue;
    const style = getComputedStyle(parent);
    if (style.userSelect === "none" || style.webkitUserSelect === "none") continue;
    texts.push(node as Text);
  }
  return texts;
}
