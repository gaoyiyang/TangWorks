/**
 * 会话导出工具（Markdown / HTML / 长图 PNG）：
 * 将结构化 `AgentEntry[]` 对话记录无损导出，供本地保存、评审归档与分享使用。
 */
import type { AgentEntry, AgentTask } from "@/bindings";

export type ConversationExportFormat = "markdown" | "html" | "png";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeFileName(title: string, ext: string): string {
  const clean = [...title.trim()]
    .map((ch) => (ch.charCodeAt(0) < 32 ? "-" : ch))
    .join("")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return `${clean || "conversation"}.${ext}`;
}

/** 将会话历史序列化为结构化 Markdown 文档。 */
export function conversationToMarkdown(task: AgentTask, entries: readonly AgentEntry[]): string {
  const lines: string[] = [
    `# ${task.title || task.id}`,
    "",
    `- **Provider**: ${task.provider}${task.model ? ` (${task.model})` : ""}`,
    `- **Session ID**: \`${task.id}\``,
    `- **Directory**: \`${task.cwd}\``,
    "",
    "---",
    "",
  ];

  for (const entry of entries) {
    switch (entry.type) {
      case "user":
        lines.push("## User", "", entry.text, "");
        break;
      case "agent":
        lines.push("## Assistant", "", entry.text, "");
        break;
      case "thought":
        lines.push("<details><summary>Reasoning</summary>", "", entry.text, "", "</details>", "");
        break;
      case "tool":
        lines.push(`- **Tool** \`${entry.kind}\`: ${entry.title}`);
        if (entry.output?.trim()) {
          lines.push("", "```text", entry.output.trimEnd(), "```", "");
        }
        break;
      case "plan":
        lines.push("### Plan", "");
        for (const item of entry.items) {
          const mark = item.status === "completed" ? "x" : item.status === "in_progress" ? "~" : " ";
          lines.push(`- [${mark}] ${item.content}`);
        }
        lines.push("");
        break;
      case "subagent":
        lines.push(`- **Subagent** (${entry.status}): ${entry.title}`);
        break;
      case "message":
        lines.push(entry.incoming ? "### Parent Message" : "### Subagent Report", "", entry.text, "");
        break;
      default:
        break;
    }
  }
  return lines.join("\n");
}

/** 将会话历史导出为自带样式的单文件响应式 HTML。 */
export function conversationToHtml(task: AgentTask, entries: readonly AgentEntry[]): string {
  const title = escapeHtml(task.title || task.id);
  const blocks: string[] = [];

  for (const entry of entries) {
    if (entry.type === "user") {
      blocks.push(
        `<article class="msg msg-user"><header>User</header><pre class="body">${escapeHtml(entry.text)}</pre></article>`,
      );
    } else if (entry.type === "agent") {
      blocks.push(
        `<article class="msg msg-agent"><header>Assistant</header><pre class="body">${escapeHtml(entry.text)}</pre></article>`,
      );
    } else if (entry.type === "thought") {
      blocks.push(
        `<details class="thought"><summary>Reasoning</summary><pre class="body">${escapeHtml(entry.text)}</pre></details>`,
      );
    } else if (entry.type === "tool") {
      const out = entry.output?.trim() ? `<pre class="tool-out">${escapeHtml(entry.output.trimEnd())}</pre>` : "";
      blocks.push(
        `<div class="tool"><span class="badge">${escapeHtml(entry.kind)}</span> ${escapeHtml(entry.title)}${out}</div>`,
      );
    }
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 880px; margin: 32px auto; padding: 0 20px; color: #1f2328; background: #f6f8fa; line-height: 1.55; }
  header.page { margin-bottom: 24px; padding-bottom: 12px; border-bottom: 1px solid #d0d7de; }
  header.page h1 { margin: 0 0 6px; font-size: 20px; }
  header.page p { margin: 0; color: #57606a; font-size: 13px; }
  .msg { background: #ffffff; border: 1px solid #d0d7de; border-radius: 10px; padding: 12px 16px; margin-bottom: 14px; }
  .msg-user { background: #edf3ff; border-color: #c2d4f8; }
  .msg header { font-size: 12px; font-weight: 600; color: #57606a; margin-bottom: 6px; }
  .body { white-space: pre-wrap; word-break: break-word; margin: 0; font: inherit; }
  .thought, .tool { background: #ffffff; border: 1px dashed #d0d7de; border-radius: 8px; padding: 8px 12px; margin-bottom: 10px; font-size: 13px; color: #57606a; }
  .tool-out { background: #f6f8fa; padding: 8px; border-radius: 6px; overflow-x: auto; font-size: 12px; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 4px; background: #eaeef2; color: #24292f; font-size: 11px; margin-right: 6px; }
</style>
</head>
<body>
<header class="page">
  <h1>${title}</h1>
  <p>${escapeHtml(task.provider)}${task.model ? ` · ${escapeHtml(task.model)}` : ""} · ${escapeHtml(task.id)}</p>
</header>
${blocks.join("\n")}
</body>
</html>`;
}

/** 将文本自动换行绘制到离屏 Canvas，生成高清晰会话长图 Blob（PNG）。 */
export async function conversationToPngBlob(task: AgentTask, entries: readonly AgentEntry[]): Promise<Blob> {
  const width = 920;
  const padX = 36;
  const maxTextWidth = width - padX * 2 - 28;
  const lineH = 22;

  const probe = document.createElement("canvas");
  const pctx = probe.getContext("2d");
  if (!pctx) throw new Error("Canvas 2D context unavailable");
  pctx.font = '14px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

  const wrap = (text: string): string[] => {
    const out: string[] = [];
    for (const para of text.split("\n")) {
      if (!para) {
        out.push("");
        continue;
      }
      let cur = "";
      for (const ch of para) {
        const next = cur + ch;
        if (pctx.measureText(next).width > maxTextWidth && cur) {
          out.push(cur);
          cur = ch;
        } else {
          cur = next;
        }
      }
      if (cur) out.push(cur);
    }
    return out;
  };

  interface Card {
    role: string;
    isUser: boolean;
    lines: string[];
  }
  const cards: Card[] = [];
  for (const entry of entries) {
    if (entry.type === "user" || entry.type === "agent") {
      cards.push({
        role: entry.type === "user" ? "User" : "Assistant",
        isUser: entry.type === "user",
        lines: wrap(entry.text).slice(0, 180),
      });
    } else if (entry.type === "tool") {
      cards.push({
        role: `Tool · ${entry.kind}`,
        isUser: false,
        lines: wrap(entry.title).slice(0, 6),
      });
    }
  }

  let totalHeight = 110;
  for (const c of cards) {
    totalHeight += 34 + Math.max(1, c.lines.length) * lineH + 18;
  }
  totalHeight = Math.min(Math.max(totalHeight + 24, 240), 16384);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = totalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");

  ctx.fillStyle = "#f6f8fa";
  ctx.fillRect(0, 0, width, totalHeight);

  ctx.fillStyle = "#1f2328";
  ctx.font = 'bold 20px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText((task.title || task.id).slice(0, 60), padX, 46);
  ctx.fillStyle = "#57606a";
  ctx.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(`${task.provider}${task.model ? ` · ${task.model}` : ""} · ${task.id}`, padX, 70);

  let y = 96;
  for (const card of cards) {
    const h = 34 + Math.max(1, card.lines.length) * lineH;
    if (y + h > totalHeight - 16) break;
    ctx.fillStyle = card.isUser ? "#edf3ff" : "#ffffff";
    ctx.strokeStyle = card.isUser ? "#c2d4f8" : "#d0d7de";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(padX, y, width - padX * 2, h, 10);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#57606a";
    ctx.font = 'bold 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(card.role, padX + 14, y + 20);

    ctx.fillStyle = "#1f2328";
    ctx.font = '14px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    card.lines.forEach((line, idx) => {
      ctx.fillText(line, padX + 14, y + 40 + idx * lineH);
    });
    y += h + 14;
  }

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG encoding failed"))), "image/png");
  });
}

function triggerDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 触发前端下载指定格式（Markdown / HTML / PNG）的完整会话导出文件。 */
export async function downloadConversationExport(
  task: AgentTask,
  entries: readonly AgentEntry[],
  format: ConversationExportFormat,
): Promise<void> {
  if (format === "markdown") {
    const md = conversationToMarkdown(task, entries);
    triggerDownload(new Blob([md], { type: "text/markdown;charset=utf-8" }), safeFileName(task.title || task.id, "md"));
    return;
  }
  if (format === "html") {
    const html = conversationToHtml(task, entries);
    triggerDownload(new Blob([html], { type: "text/html;charset=utf-8" }), safeFileName(task.title || task.id, "html"));
    return;
  }
  const png = await conversationToPngBlob(task, entries);
  triggerDownload(png, safeFileName(task.title || task.id, "png"));
}
