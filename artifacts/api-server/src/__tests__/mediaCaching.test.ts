import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import app from "../app";
import { db, uploadedVideosTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { TEST_USER_HEADER } from "./setup";
import { etagForObjectKey } from "../lib/mediaServe";

// Pins lib/mediaServe.ts's contract on the real routes: a strong ETag that
// never leaks the storage key, private caching, a 304 answered WITHOUT a
// storage download, and Range (206) support — iOS Safari won't play a
// <video> without it — sliced from the in-memory cache rather than a fresh
// download per seek.

const VIDEO_BYTES = Buffer.from("0123456789abcdefghij"); // 20 bytes
const THUMB_BYTES = Buffer.from("thumb-bytes");

const objectStorageMock = vi.hoisted(() => ({
  uploadObject: vi.fn(async () => true),
  downloadObject: vi.fn(async (_key: string): Promise<Buffer | null> => null),
  deleteObject: vi.fn(async () => undefined),
}));

vi.mock("../lib/objectStorage", () => objectStorageMock);

const OWNER = "clerk_media_cache_owner";
const OTHER = "clerk_media_cache_other";

function asUser(userId: string) {
  return { [TEST_USER_HEADER]: userId };
}

function tinyMp4() {
  return Buffer.from("00000010667479706d703432000000000000000" + "86d6f6f76", "hex");
}

// A minimal valid JPEG so the thumbnail survives reencodeImage.
async function tinyJpeg(): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return sharp({ create: { width: 8, height: 8, channels: 3, background: "#888" } }).jpeg().toBuffer();
}

async function uploadWithThumb(userId = OWNER) {
  const res = await request(app)
    .post("/api/media/upload")
    .set(asUser(userId))
    .field("durationSeconds", "10")
    .attach("video", tinyMp4(), { filename: "clip.mp4", contentType: "video/mp4" })
    .attach("thumbnail", await tinyJpeg(), { filename: "thumb.jpg", contentType: "image/jpeg" });
  expect(res.status).toBe(201);
  return res.body as { id: string; objectKey: string; thumbnailObjectKey: string | null };
}

beforeEach(() => {
  objectStorageMock.uploadObject.mockClear().mockResolvedValue(true);
  objectStorageMock.deleteObject.mockClear().mockResolvedValue(undefined);
  objectStorageMock.downloadObject.mockReset().mockImplementation(async (key: string) => (key.endsWith("thumb.jpg") ? THUMB_BYTES : VIDEO_BYTES));
});

describe("owner media stream (/api/media/:id/file)", () => {
  it("sends a strong, key-derived ETag that never reveals the storage key, plus private caching and Accept-Ranges", async () => {
    const media = await uploadWithThumb();
    const res = await request(app).get(`/api/media/${media.id}/file`).set(asUser(OWNER));

    expect(res.status).toBe(200);
    expect(res.headers["etag"]).toBe(etagForObjectKey(media.objectKey));
    expect(res.headers["etag"]).toMatch(/^"[^"]+"$/); // strong, not W/
    // The key embeds the owner's user id — neither it nor the key may appear.
    expect(res.headers["etag"]).not.toContain("uploads/");
    expect(res.headers["etag"]).not.toContain(media.objectKey.split("/")[1]!);
    expect(res.headers["cache-control"]).toBe("private, max-age=300");
    expect(res.headers["cache-control"]).not.toContain("public");
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["content-type"]).toBe("video/mp4");
    expect(res.headers["content-length"]).toBe(String(VIDEO_BYTES.length));
    expect(Buffer.from(res.body).equals(VIDEO_BYTES)).toBe(true);
  });

  it("answers a matching If-None-Match with 304 and never downloads from storage", async () => {
    const media = await uploadWithThumb();
    const etag = etagForObjectKey(media.objectKey);

    const res = await request(app).get(`/api/media/${media.id}/file`).set(asUser(OWNER)).set("If-None-Match", etag);
    expect(res.status).toBe(304);
    expect(res.headers["etag"]).toBe(etag);
    expect(objectStorageMock.downloadObject).not.toHaveBeenCalled();

    // Weak form and list form match too (If-None-Match uses weak comparison).
    const weak = await request(app).get(`/api/media/${media.id}/file`).set(asUser(OWNER)).set("If-None-Match", `"nope", W/${etag}`);
    expect(weak.status).toBe(304);
  });

  it("still runs the route's own access check before any 304 — a non-owner gets 404, not 304", async () => {
    const media = await uploadWithThumb();
    const res = await request(app)
      .get(`/api/media/${media.id}/file`)
      .set(asUser(OTHER))
      .set("If-None-Match", etagForObjectKey(media.objectKey));
    expect(res.status).toBe(404);
    // (Express's own weak ETag on the JSON error body is fine — just never ours.)
    expect(res.headers["etag"]).not.toBe(etagForObjectKey(media.objectKey));
  });

  it("serves byte ranges as 206 with Content-Range, from one storage download across repeated seeks", async () => {
    const media = await uploadWithThumb();

    const first = await request(app).get(`/api/media/${media.id}/file`).set(asUser(OWNER)).set("Range", "bytes=0-1");
    expect(first.status).toBe(206);
    expect(first.headers["content-range"]).toBe(`bytes 0-1/${VIDEO_BYTES.length}`);
    expect(first.headers["content-length"]).toBe("2");
    expect(Buffer.from(first.body).toString()).toBe("01");

    const open = await request(app).get(`/api/media/${media.id}/file`).set(asUser(OWNER)).set("Range", "bytes=15-");
    expect(open.status).toBe(206);
    expect(open.headers["content-range"]).toBe(`bytes 15-19/${VIDEO_BYTES.length}`);
    expect(Buffer.from(open.body).toString()).toBe("fghij");

    const suffix = await request(app).get(`/api/media/${media.id}/file`).set(asUser(OWNER)).set("Range", "bytes=-3");
    expect(suffix.status).toBe(206);
    expect(Buffer.from(suffix.body).toString()).toBe("hij");

    const full = await request(app).get(`/api/media/${media.id}/file`).set(asUser(OWNER));
    expect(full.status).toBe(200);

    // Four requests, one download — the rest came from the in-memory cache.
    expect(objectStorageMock.downloadObject).toHaveBeenCalledTimes(1);
  });

  it("answers an unsatisfiable range with 416, and ignores a mismatched If-Range by sending the full body", async () => {
    const media = await uploadWithThumb();

    const past = await request(app).get(`/api/media/${media.id}/file`).set(asUser(OWNER)).set("Range", "bytes=500-600");
    expect(past.status).toBe(416);
    expect(past.headers["content-range"]).toBe(`bytes */${VIDEO_BYTES.length}`);

    const stale = await request(app)
      .get(`/api/media/${media.id}/file`)
      .set(asUser(OWNER))
      .set("Range", "bytes=0-1")
      .set("If-Range", '"some-other-version"');
    expect(stale.status).toBe(200);
    expect(stale.headers["content-length"]).toBe(String(VIDEO_BYTES.length));
  });

  it("keeps the route's own 503 when storage can't produce the bytes, without caching headers", async () => {
    const media = await uploadWithThumb();
    objectStorageMock.downloadObject.mockResolvedValueOnce(null);
    const res = await request(app).get(`/api/media/${media.id}/file`).set(asUser(OWNER));
    expect(res.status).toBe(503);
    expect(res.headers["etag"]).not.toBe(etagForObjectKey(media.objectKey));
    expect(res.headers["cache-control"]).toBeUndefined();
  });

  it("thumbnails get the same caching: ETag, private Cache-Control, 304 without a download", async () => {
    const media = await uploadWithThumb();
    expect(media.thumbnailObjectKey).toBeTruthy();

    const res = await request(app).get(`/api/media/${media.id}/thumbnail`).set(asUser(OWNER));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["cache-control"]).toBe("private, max-age=300");
    const etag = res.headers["etag"];
    expect(etag).toBe(etagForObjectKey(media.thumbnailObjectKey!));

    objectStorageMock.downloadObject.mockClear();
    const again = await request(app).get(`/api/media/${media.id}/thumbnail`).set(asUser(OWNER)).set("If-None-Match", etag!);
    expect(again.status).toBe(304);
    expect(objectStorageMock.downloadObject).not.toHaveBeenCalled();
  });
});

describe("public, token-scoped media (/api/public/w/:token/media)", () => {
  async function publicWhisp() {
    const media = await uploadWithThumb();
    const whisp = await request(app)
      .post("/api/whisps")
      .set(asUser(OWNER))
      .send({ deliveryMethod: "circle_drop", uploadedVideoId: media.id });
    expect(whisp.status).toBe(201);
    return { media, token: whisp.body.publicToken as string };
  }

  it("supports Range/206 (iOS Safari playback) and stays private-cacheable", async () => {
    const { token } = await publicWhisp();
    const res = await request(app).get(`/api/public/w/${token}/media`).set("Range", "bytes=0-4");
    expect(res.status).toBe(206);
    expect(res.headers["content-range"]).toBe(`bytes 0-4/${VIDEO_BYTES.length}`);
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers["cache-control"]).toBe("private, max-age=300");
  });

  it("re-checks access on revalidation: an expired upload is 410 even with a matching ETag", async () => {
    const { media, token } = await publicWhisp();
    const etag = etagForObjectKey(media.objectKey);

    const ok = await request(app).get(`/api/public/w/${token}/media`).set("If-None-Match", etag);
    expect(ok.status).toBe(304);
    expect(objectStorageMock.downloadObject).not.toHaveBeenCalled();

    await db.update(uploadedVideosTable).set({ status: "expired" }).where(eq(uploadedVideosTable.id, media.id));
    const gone = await request(app).get(`/api/public/w/${token}/media`).set("If-None-Match", etag);
    expect(gone.status).toBe(410);
  });

  it("public thumbnails carry the same ETag/Cache-Control", async () => {
    const { media, token } = await publicWhisp();
    const res = await request(app).get(`/api/public/w/${token}/media/thumbnail`);
    expect(res.status).toBe(200);
    expect(res.headers["etag"]).toBe(etagForObjectKey(media.thumbnailObjectKey!));
    expect(res.headers["cache-control"]).toBe("private, max-age=300");
  });
});
