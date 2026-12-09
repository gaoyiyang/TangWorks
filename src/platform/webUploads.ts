/** Web (browser) image upload: the composer sends bytes here, the prompt carries only a URI. */
import type { AgentImage } from "@/bindings";

interface UploadedImage {
  uri: string;
  name: string;
  mimeType: string;
}

/** POSTs `file` to the running `openidea-server --web` next to the page. */
export async function uploadWebImage(file: File): Promise<UploadedImage> {
  const url = new URL("api/files/upload", window.location.href);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": file.type || "application/octet-stream",
      "x-file-name": encodeURIComponent(file.name || "image"),
    },
    body: file,
  });
  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error) detail = body.error;
    } catch {
      // Not JSON: keep the status.
    }
    throw new Error(detail);
  }
  const body = (await response.json()) as UploadedImage;
  let name = body.name || file.name || "image";
  try {
    name = decodeURIComponent(name);
  } catch {
    // The server returns the header as sent; keep it when it is not valid percent encoding.
  }
  return {
    uri: body.uri,
    name,
    mimeType: body.mimeType || file.type,
  };
}

/** An `AgentImage` whose bytes stay on the server and are hydrated when the prompt is built. */
export function uploadedAgentImage(uploaded: UploadedImage): AgentImage {
  return {
    mimeType: uploaded.mimeType,
    data: "",
    name: uploaded.name,
    uri: uploaded.uri,
    inlineNumber: null,
  };
}
