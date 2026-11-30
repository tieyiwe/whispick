import { createHash } from "crypto";
import { downloadObject } from "./objectStorage";

// One shared "send a stored object back to the browser" path for every
// media/thumbnail/comment-image route (routes/media.ts, routes/whisps.ts,
// routes/public.ts, routes/debateTopics.ts). Before this, each of them
// downloaded the WHOLE object from App Storage into memory on every single
// request and sent it with no caching headers at all — so a recipient
// re-opening a whisp, a Media Library grid re-rendering its thumbnails, and
// above all a <video> element seeking/rebuffering (each seek is a fresh
// Range request) all paid a full App Storage download + full outbound
// transfer + the compute to shovel it, every time.
//
// Three things fix that, cheapest first:
//
// 1. A strong ETag + a conditional 304 answered BEFORE touching storage.
//    Object keys are unique per upload (a random UUID in every key — see
//    routes/media.ts and lib/commentImages.ts) and never rewritten in place,
//    so the key alone identifies the bytes forever. The ETag is a HASH of
//    the key, never the key itself: upload keys embed the owner's user id
//    (uploads/<userId>/<id>/...), and handing that to an anonymous recipient
//    in a response header would quietly undo the whole anonymity model.
//
// 2. Cache-Control: private — never `public`. Every one of these routes is
//    gated per request (owner-only requireAuth, or token possession plus
//    expiry/takedown/moderation checks), and a shared cache (CDN, corporate
//    proxy) must never keep a copy that outlives those checks. Deliberately
//    NOT `immutable`/a year-long max-age either: the bytes never change, but
//    ACCESS to them does (a whisp link expires after 48h, a moderator takes
//    a post down, an owner deletes a clip, retention phases it out). A short
//    freshness window (MEDIA_MAX_AGE_SECONDS) then revalidation means the
//    route's own gate runs again and a revoked item stops playing even in a
//    browser that has it cached, while a still-allowed revisit costs one
//    tiny 304 instead of a storage download + full egress.
//
// 3. Range support (206) served from a small in-memory LRU. iOS Safari
//    REQUIRES a 206 answer to its Range probes before it will play a
//    <video> at all, and every browser seeks with Range. The Replit storage
//    client (@replit/object-storage) has no ranged download in its public
//    API — only whole-object downloads or a whole-object stream — so the
//    object is downloaded once, kept in a byte-bounded LRU, and every
//    subsequent range/seek/replay on this instance is sliced from memory.
export const MEDIA_MAX_AGE_SECONDS = 300;
export const MEDIA_CACHE_CONTROL = `private, max-age=${MEDIA_MAX_AGE_SECONDS}`;

// Bounded by total bytes, not entry count — a 30 MB clip (lib/uploads.ts's
// MAX_UPLOAD_VIDEO_BYTES) and a 40 KB thumbnail shouldn't count the same.
// 64 MB holds a couple of max-size clips plus plenty of thumbnails, small
// next to an Autoscale instance's memory.
const LRU_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
// Anything bigger than this is served but never cached, so one oversized
// object can't flush everything else out.
const LRU_MAX_ENTRY_BYTES = 32 * 1024 * 1024;

// Map iteration order is insertion order — re-inserting on every hit makes
// the first key the least recently used.
const lru = new Map<string, Buffer>();
let lruBytes = 0;

function lruGet(key: string): Buffer | undefined {
  const hit = lru.get(key);
  if (!hit) return undefined;
  lru.delete(key);
  lru.set(key, hit);
  return hit;
}

function lruSet(key: string, bytes: Buffer): void {
  if (bytes.length > LRU_MAX_ENTRY_BYTES) return;
  const prior = lru.get(key);
  if (prior) {
    lru.delete(key);
    lruBytes -= prior.length;
  }
  lru.set(key, bytes);
  lruBytes += bytes.length;
  for (const [oldKey, oldBytes] of lru) {
    if (lruBytes <= LRU_MAX_TOTAL_BYTES) break;
    lru.delete(oldKey);
    lruBytes -= oldBytes.length;
  }
}

// Exposed for tests, which reuse object keys across cases and must see each
// case's own (mocked) storage behavior rather than a previous case's bytes.
export function resetMediaCacheForTests(): void {
  lru.clear();
  lruBytes = 0;
}

// Drops a key from this instance's cache once its object is deleted from
// storage. Not a correctness gate — every route re-checks status/ownership
// before it ever reaches sendStoredObject, so a stale entry is never served —
// just so a deleted clip doesn't sit in memory until it's evicted.
export function forgetCachedObject(key: string | null | undefined): void {
  if (!key) return;
  const prior = lru.get(key);
  if (!prior) return;
  lru.delete(key);
  lruBytes -= prior.length;
}

export function etagForObjectKey(key: string): string {
  return `"${createHash("sha256").update(key).digest("base64url").slice(0, 32)}"`;
}

// RFC 9110 If-None-Match: a comma-separated list of (possibly weak) tags,
// or "*". Weak comparison is the rule for If-None-Match, so W/"x" matches "x".
function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag);
}

// Parses a single "bytes=" range against a known size. Returns null for a
// header to ignore (absent, malformed, multi-range — a full 200 is always a
// valid answer to those), "unsatisfiable" for a well-formed range that lies
// entirely past the end (416).
function parseRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return null;
  if (rawStart === "") {
    // Suffix range: the last N bytes.
    const n = Number(rawEnd);
    if (n === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (start >= size) return "unsatisfiable";
  if (end < start) return null;
  return { start, end };
}

/**
 * Serves one stored object with ETag/304, private caching and Range
 * support. The caller has already run every access check for this request —
 * this only ever decides HOW to send, never WHETHER. `onMissing` answers when
 * storage can't produce the bytes (each route keeps its own existing
 * 404/503 posture for that).
 */
export async function sendStoredObject(
  req: any,
  res: any,
  opts: { key: string; contentType: string; onMissing: () => void },
): Promise<void> {
  const etag = etagForObjectKey(opts.key);
  res.setHeader("ETag", etag);
  res.setHeader("Cache-Control", MEDIA_CACHE_CONTROL);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("X-Content-Type-Options", "nosniff");

  // Evaluated before Range, per RFC 9110 — and, the whole point, before any
  // storage download.
  if (ifNoneMatchHits(req.headers["if-none-match"], etag)) {
    res.status(304).end();
    return;
  }

  let bytes = lruGet(opts.key);
  if (!bytes) {
    const downloaded = await downloadObject(opts.key);
    if (!downloaded) {
      // Don't let the success-path caching headers ride along on an error.
      res.removeHeader("ETag");
      res.removeHeader("Cache-Control");
      res.removeHeader("Accept-Ranges");
      opts.onMissing();
      return;
    }
    bytes = downloaded;
    lruSet(opts.key, bytes);
  }

  res.setHeader("Content-Type", opts.contentType);

  // If-Range: only honor the Range if the client's copy is still this one
  // (always true for an immutable key, but a foreign/garbled validator must
  // fall back to the full body rather than splice mismatched bytes).
  const ifRange = req.headers["if-range"];
  const rangeHeader = ifRange && ifRange.trim() !== etag ? undefined : req.headers["range"];
  const range = parseRange(rangeHeader, bytes.length);

  if (range === "unsatisfiable") {
    res.setHeader("Content-Range", `bytes */${bytes.length}`);
    res.status(416).end();
    return;
  }

  // res.end rather than res.send: send() would layer Express's own weak
  // ETag/freshness handling on top of the headers set above.
  if (range) {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${bytes.length}`);
    res.setHeader("Content-Length", String(range.end - range.start + 1));
    res.end(bytes.subarray(range.start, range.end + 1));
    return;
  }

  res.status(200);
  res.setHeader("Content-Length", String(bytes.length));
  res.end(bytes);
}

// Shared by both comment-image routes (routes/public.ts, routes/debateTopics.ts).
export function commentImageContentType(key: string): string {
  const ext = key.split(".").pop() ?? "jpg";
  return ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : ext === "gif" ? "image/gif" : "image/jpeg";
}
