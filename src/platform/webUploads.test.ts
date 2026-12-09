import { afterEach, expect, it, vi } from "vitest";
import { uploadWebImage, uploadedAgentImage } from "./webUploads";

afterEach(() => vi.unstubAllGlobals());

it("uploads the bytes and returns a URI-only agent image", async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      uri: "file:///data/uploads/abc.png",
      name: encodeURIComponent("shot 1.png"),
      mimeType: "image/png",
    }),
  });
  vi.stubGlobal("fetch", fetchMock);
  const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot 1.png", { type: "image/png" });

  const uploaded = await uploadWebImage(file);
  expect(fetchMock).toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({
      method: "POST",
      body: file,
      headers: expect.objectContaining({ "content-type": "image/png" }),
    }),
  );
  expect(uploaded).toEqual({
    uri: "file:///data/uploads/abc.png",
    name: "shot 1.png",
    mimeType: "image/png",
  });
  expect(uploadedAgentImage(uploaded)).toMatchObject({ data: "", uri: uploaded.uri, name: "shot 1.png" });
});

it("reports the server's upload error", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status: 415,
      statusText: "Unsupported Media Type",
      json: async () => ({ error: "only raster images" }),
    }),
  );
  await expect(uploadWebImage(new File(["x"], "a.svg", { type: "image/svg+xml" }))).rejects.toThrow(
    "only raster images",
  );
});
