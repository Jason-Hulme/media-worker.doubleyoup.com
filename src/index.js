// doubleyoup media Worker — serves site media from PER-SITE R2 buckets for BOTH
// the shared host (media.doubleyoup.com/<slug>/…) and branded customer hostnames
// (media.<theirdomain>/… via Cloudflare for SaaS). One R2 object per file; the
// public URL differs, the R2 key does not.
//
// Soft delete (hub#222): deleted media moves to trash/<date>/<key>, so any
// request whose resolved key or site path starts with "trash/" is refused with
// the plain 404 (short negative cache) BEFORE the first R2 read — a deleted
// file must not stay public. Same refusal on the shared host and branded hosts.
// Cache contract (doubleyoup#239): every R2 read is sent with cache "no-store"
// (R2_READ_CACHE_MODE), so no edge-cached copy of an R2 answer exists. A delete,
// replace or rename takes effect at the media host on the next request. The one-year
// immutable Cache-Control on a 200 is for browsers only: a browser that already
// downloaded a file can keep it until its own copy expires, and nothing can recall it.
//
// Slug + key resolution:
//   • shared host (SHARED_HOST): the first path segment is either the slug or the
//     staging prefix "sg-<slug>" (orchestrator#84). The key is the path as given;
//     the slug (which picks the bucket) is the segment minus a leading "sg-".
//   • branded host: look the Host up in KV (HOSTMAP: hostname -> slug) and prepend
//     the slug — key = "<slug>/" + path.
//
// Staging live-key fallback (orchestrator#84, infra#151): a staging site writes new media
// to "sg-<slug>/<path>", but its DB is a copy of live, so every image copied from live is
// requested as "sg-<slug>/<path>" while the object sits at the live key "<slug>/<path>".
// So for an "sg-" request the whole bucket read below (per-site bucket, then shared
// bucket) runs for the staging key first, and runs once more for the live key ONLY when
// that read ended in a 404 (not a 5xx, not a 401/403). A 200 served from the live key gets
// a short Cache-Control, never the immutable one: the same "sg-<slug>/<path>" URL must serve
// the staging object as soon as staging writes that key. Branded hosts never take this path.
//
// Bucket resolution (TWO ATTEMPTS, per-site first): each site gets its OWN R2 bucket
//   "doubleyoup-media-<slug>" (H1 per-site isolation), but sites are migrated into those
// buckets ONE AT A TIME, so this Worker has to serve both models simultaneously:
//   1. PRIMARY   — "doubleyoup-media-<slug>", always tried first.
//   2. FALLBACK  — the shared legacy bucket (env.MEDIA_BUCKET, default
//      "doubleyoup-media"), tried ONLY when the primary answered one of
//      FALLBACK_TRIGGER_STATUSES (404 = bucket/object not migrated yet; 401/403 = the
//      read credential can't see the per-site bucket yet).
// Any other primary status (200/206/304/412, or a 5xx) is returned as-is — a real
// upstream failure must never be masked by a second lookup. The <slug>/<path> KEY
// scheme is identical in both buckets, so a request resolves the same object whichever
// bucket answers, and a site can be migrated with no Worker deploy.
//
// There is no static R2 binding: the bucket names are derived per request and read with
// a SigV4-signed S3 GET against the account S3 endpoint using ONE Object-Read-ONLY R2
// credential held as a Worker secret. A leaked/compromised per-site WRITE credential can
// therefore only touch that one tenant's bucket, while this read path stays
// single-credential.
//
// Deployed state (see wrangler.toml and README.md for the full text):
//   1. The read credential (R2_S3_KEY / R2_S3_SECRET, with R2_ACCOUNT_ID) is ACCOUNT-scoped
//      and Object-Read-ONLY, in place since 2026-08-20. Do not rotate it to a bucket-scoped
//      key: a bucket-scoped key makes every per-site read fail, and the fallback hides it.
//   2. The per-site buckets "doubleyoup-media-<slug>" are provisioned per site, as each
//      site migrates. A site that is not migrated yet answers 404 from its primary bucket
//      and is served from the shared bucket.
//   3. media.doubleyoup.com is served through a Workers route onto this Worker, since
//      2026-08-27. A direct R2 custom-domain binding must not be attached to any media bucket.
//
// Conditional requests + Range: the client's Range / If-* headers are forwarded to
// R2 AND included in the SigV4 signature (R2 can reject headers that affect the
// response if they arrive unsigned), so R2 itself applies the HTTP semantics and
// returns the 200/206/304/412 we map straight back to the client.

const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
// doubleyoup#239: the cache mode of the signed R2 subrequest. Objects carry a stored one-year
// immutable Cache-Control, so without this the edge could cache R2's 200 and keep serving a
// soft-deleted (moved to trash/) or replaced object. The Worker must see R2's current answer
// on every request. Needs compatibility_date 2024-11-11 or later (fetch `cache` option).
const R2_READ_CACHE_MODE = "no-store";
const NOT_FOUND_CACHE = "public, max-age=60"; // small + cacheable, so a bad/unknown
// path or host doesn't hammer KV/R2 on every repeat request.
// A response served from the LIVE key for a staging "sg-<slug>/<path>" URL. Short, not
// immutable: once staging writes its own "sg-<slug>/<path>" object, the same URL must
// start serving it, so a long-lived cached copy of the live bytes would hide it.
const LIVE_KEY_FALLBACK_CACHE = "public, max-age=300";
const ALLOWED_METHODS = "GET, HEAD";
// hub#585: the most decoded bytes we buffer for an object with a stored Content-Encoding. Such
// objects are css/svg/ttf in practice, far below this. The cap bounds isolate memory, because
// the object's Content-Encoding is tenant-controlled metadata: a huge object or a gzip bomb
// must not push the isolate past its memory limit and cancel other sites' in-flight requests.
const MAX_DECODED_BODY_BYTES = 8 * 1024 * 1024;
// hub#585 review: the per-request cap does not bound the isolate, because one isolate serves
// many requests at once and a tenant can fire them in parallel. This is the most bytes all
// concurrent decoded-body reads in ONE isolate may hold together. A read that would pass it
// is refused (reason=busy) instead of risking the isolate's memory limit. Per isolate, so it
// needs no lock and no shared state between isolates.
const MAX_BUFFERED_BYTES_PER_ISOLATE = 32 * 1024 * 1024;
// Bytes currently reserved by in-flight decoded-body reads in this isolate. Safe without a
// lock: JavaScript in an isolate is single-threaded and reserve/release never await.
let bufferedBytesInFlight = 0;
const EXPOSED_HEADERS = "content-length, content-range, etag, accept-ranges";

// A slug becomes part of an R2 bucket name ("doubleyoup-media-<slug>") that this
// Worker fetches with the account read credential — validate its charset before
// trusting it, whether it came from the path (shared host) or KV (branded host).
// Mirrors the platform's slug rules (lowercase alnum + hyphen); also keeps the
// resulting bucket name inside R2's naming constraints. Capped at 46 so the derived
// bucket "doubleyoup-media-<slug>" (17-char prefix + slug) stays within R2's 63-char
// bucket-name limit; this matches app's uniqueSlug cap (<=46 chars).
const SLUG_PATTERN = /^[a-z0-9-]{1,46}$/;

// orchestrator#84: a staging site writes its media to "sg-<live prefix>/..." in the SAME
// bucket as the live site. On the shared host the first path segment is therefore either
// a site slug or "sg-" + a site slug. The capture is validated against SLUG_PATTERN by
// the caller, so the prefix segment is at most 3 + 46 = 49 chars and a longer one is refused.
// The capture is "(.*)", not "(.+)", so a bare "sg-" yields an empty slug that fails
// SLUG_PATTERN and is refused, rather than falling through as the slug "sg-".
const STAGING_PREFIX_PATTERN = /^sg-(.*)$/;

// Which site slug (and so which bucket) a shared-host first path segment belongs to.
// "sg-acme" belongs to site "acme"; the object key still keeps the full "sg-acme/..." path.
// Exported (like the bucket helpers) purely so it is unit-testable.
export function siteSlugFromPrefixSegment(prefixSegment) {
  const stagingMatch = STAGING_PREFIX_PATTERN.exec(prefixSegment);
  if (!stagingMatch) return prefixSegment;
  return stagingMatch[1];
}

// The live key a staging key stands for: "sg-acme/2026/11/x.png" -> "acme/2026/11/x.png".
// keyPrefix is the key's first segment ("sg-acme"), slug the site slug ("acme"). Returns
// null when the key carries no staging prefix (keyPrefix === slug: every branded-host key
// and every plain shared-host key), so the caller has no second key to try.
// Exported (like siteSlugFromPrefixSegment) purely so it is unit-testable.
export function liveKeyForStagingKey(slug, keyPrefix, key) {
  if (keyPrefix === slug) return null;
  return slug + key.slice(keyPrefix.length);
}

// ── Bucket selection (per-site primary, shared-bucket fallback) ───────────────

// The single legacy bucket every site's media lived in before per-site buckets.
// Overridable with the MEDIA_BUCKET var purely so a non-prod account can point the
// fallback somewhere else; it is NOT a pin any more (it used to be one).
const DEFAULT_SHARED_BUCKET = "doubleyoup-media";

// Statuses from the PRIMARY (per-site) bucket that mean "this site may not be migrated
// yet — go ask the shared bucket":
//   • 404 — NoSuchBucket (bucket not provisioned) or NoSuchKey (object not migrated).
//   • 401/403 — the read credential cannot see that bucket. The deployed read key is
//     account-scoped, so a 401/403 on the primary means a broken credential or policy.
//     It still falls through so an unmigrated site keeps serving, and the
//     `fallback-auth-denied` log line makes the failure visible.
// Deliberately NOT here: 5xx and every success status. A real upstream failure must
// surface, not be masked by a second lookup that might 404.
const FALLBACK_TRIGGER_STATUSES = new Set([401, 403, 404]);

// Which buckets to try, in order, for a resolved slug. Exported (with
// shouldFallbackToSharedBucket) so the attempt-order decision is unit-testable without
// a Workers runtime — Cloudflare ignores named exports other than the default handler.
export function bucketAttemptOrder(slug, env) {
  const perSiteBucket = `doubleyoup-media-${slug}`;

  // hub#43: an AGENCY's own copy of this Worker has no shared legacy bucket. MEDIA_BUCKET="none" (or
  // "off") turns the fallback off, so a miss is a plain 404 and the Worker never asks for a bucket the
  // agency does not own. Without this the default name "doubleyoup-media" would be tried in the agency's
  // account on every miss.
  const configuredFallback = String(env.MEDIA_BUCKET || "").trim().toLowerCase();
  if (configuredFallback === "none" || configuredFallback === "off") return [perSiteBucket];

  const sharedBucket = env.MEDIA_BUCKET || DEFAULT_SHARED_BUCKET;

  // Only possible with a deliberately odd MEDIA_BUCKET, but never pay for the same
  // upstream request twice.
  if (perSiteBucket === sharedBucket) return [perSiteBucket];

  return [perSiteBucket, sharedBucket];
}

// Soft delete on a MIGRATED site: the media relocation copies a site's objects into its
// per-site bucket and leaves the shared-bucket copies where they are. Once that site
// soft-deletes a file, its per-site bucket answers 404, and the fallback would serve the
// old shared-bucket copy. So a migrated slug has no fallback at all: a per-site 404 is the
// final answer, and a per-site 401/403 surfaces as a 500 (a broken read credential) instead
// of being masked by the shared bucket.
//
// The signal is one key per slug in the HOSTMAP namespace: "migrated:<slug>" present means
// migrated. A hostname never contains ":", so the key cannot collide with a hostname entry.
// Absent key (every site today) = not migrated = the fallback stays as before.
// Exported (like the bucket helpers) purely so it is unit-testable.
export function migratedFlagKey(slug) {
  return `migrated:${slug}`;
}

async function isSiteMigrated(slug, env) {
  // The shared host never needed HOSTMAP; a deployment without the binding has no
  // migrated sites to mark.
  if (!env.HOSTMAP) return false;
  const flag = await env.HOSTMAP.get(migratedFlagKey(slug));
  return flag !== null && flag !== undefined;
}

// Only ever asked about the PRIMARY attempt's status — a fallback response is handed
// to buildClientResponse as-is, so a 401/403 from the shared bucket stays a visible
// 500 (broken credential) instead of quietly becoming a cached 404.
export function shouldFallbackToSharedBucket(primaryStatus) {
  return FALLBACK_TRIGGER_STATUSES.has(primaryStatus);
}

// hub#222 soft delete: a deleted object is moved to trash/<date>/<key> and must
// not stay public, so any request that resolves to a trash/ key is refused with
// the plain 404 (short negative cache) before the first R2 read. Two shapes:
//   • key starts with "trash/" — a root-level trash key, reachable on the shared
//     host where "trash" sits in the slug position (/trash/<date>/<slug>/<file>);
//   • sitePath starts with "trash/" — trash inside the site's own namespace:
//     /trash/... on a branded host, /<slug>/trash/... on the shared one.
// Exported (like the bucket helpers above) purely so it is unit-testable;
// Cloudflare ignores named exports other than the default handler.
export function isTrashRequest(key, sitePath) {
  return key.startsWith("trash/") || sitePath.startsWith("trash/");
}

// The R2 S3 endpoint uses SigV4 with region "auto" and service "s3" (path-style),
// exactly matching the doubleyoup-media mu-plugin's proven write-side signer.
const R2_REGION = "auto";
const R2_SERVICE = "s3";

// Range/conditional request headers we forward-and-sign. Kept sorted here for
// readability; the signer sorts the full signed set again regardless.
const CONDITIONAL_HEADER_NAMES = [
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-unmodified-since",
  "range",
];

// Fallback Content-Type by file extension — only used when the R2 object was
// stored without a content-type (the mu-plugin always sets one, but migrated /
// hand-uploaded objects may not).
const EXT_CONTENT_TYPES = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
};

const textEncoder = new TextEncoder();

function contentTypeForKey(key) {
  const dot = key.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  const ext = key.slice(dot + 1).toLowerCase();
  return EXT_CONTENT_TYPES[ext] || "application/octet-stream";
}

// Content types a browser renders as an active document that can run script: HTML, SVG and
// every XML type (an XML document can carry XHTML or SVG namespaces). Every site on the shared
// host shares ONE origin, so a tenant's .html/.svg opened from a media URL would run script
// on the origin that serves every other tenant's media. Those are sent as a sandboxed download.
const ACTIVE_DOCUMENT_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "text/xsl",
  "application/xslt+xml",
]);

// The bare media type of a content-type header: "Text/HTML; charset=utf-8" -> "text/html".
function mediaTypeOf(contentType) {
  const withoutParameters = contentType.split(";")[0];
  return withoutParameters.trim().toLowerCase();
}

function isActiveDocumentContentType(contentType) {
  if (!contentType) return false;
  // A browser reads a comma-joined header ("image/png, text/html") by the Fetch "extract a MIME
  // type" rule: it splits on commas and keeps the LAST valid type. So the first type cannot be
  // trusted, and any content-type with a comma is treated as active.
  if (contentType.includes(",")) return true;
  const mediaType = mediaTypeOf(contentType);
  if (ACTIVE_DOCUMENT_CONTENT_TYPES.has(mediaType)) return true;
  // multipart/x-mixed-replace (and any other multipart type) can be rendered part by part,
  // each part with its own content-type, so a part can be HTML.
  if (mediaType.startsWith("multipart/")) return true;
  // Any other XML-based type (application/rss+xml, application/atom+xml, ...).
  return mediaType.endsWith("+xml");
}

// The list above is a blocklist and cannot name every type some browser renders as a page,
// so content-security-policy: sandbox goes on EVERY response, not only on the active types.
// It has no effect on <img>/<video>/<audio> embeds. The one exception is a plain PDF: Chrome
// refuses to show a sandboxed PDF, and its PDF viewer runs in its own origin, not in the
// media origin, so a PDF cannot run script here anyway.
function needsSandbox(contentType) {
  if (!contentType) return true;
  if (contentType.includes(",")) return true;
  const isPlainPdf = mediaTypeOf(contentType) === "application/pdf";
  return !isPlainPdf;
}

// THE ONLY place a Response is built (policy rule dy-media-response-headers enforces it), so
// every response — media, 304/412, 404/405/400/500 — gets the same safety headers:
//   • access-control-allow-origin: * — media is public, cross-origin-embeddable content, and
//     errors carry it too, so a broken <img>/<video> src fails with a clean 404 rather than an
//     opaque CORS error in the console.
//   • x-content-type-options: nosniff — a browser must not guess an active type from the
//     bytes of an object stored as (or falling back to) a passive or unknown type.
//   • content-security-policy: sandbox on every response except a plain PDF (see
//     needsSandbox), so anything a browser renders as a page runs in an opaque origin with
//     scripts off.
//   • for an active document type (see above): also content-disposition: attachment, so
//     opening it downloads it. <img src="x.svg"> embeds are unaffected: an image embed
//     ignores both headers.
// Exported (like the bucket helpers) purely so it is unit-testable.
export function mediaResponse(body, { status, headers }) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("access-control-allow-origin", "*");
  responseHeaders.set("x-content-type-options", "nosniff");

  const contentType = responseHeaders.get("content-type");
  if (needsSandbox(contentType)) {
    responseHeaders.set("content-security-policy", "sandbox");
  }
  if (isActiveDocumentContentType(contentType)) {
    responseHeaders.set("content-disposition", "attachment");
    responseHeaders.set("content-security-policy", "sandbox");
  }

  return new Response(body, { status, headers: responseHeaders });
}

function notFound(method) {
  const headers = new Headers({ "cache-control": NOT_FOUND_CACHE });
  return mediaResponse(method === "HEAD" ? null : "Not found", { status: 404, headers });
}

function methodNotAllowed() {
  const headers = new Headers({ allow: ALLOWED_METHODS });
  return mediaResponse("Method Not Allowed", { status: 405, headers });
}

function badRequest(method) {
  return mediaResponse(method === "HEAD" ? null : "Bad request", { status: 400, headers: new Headers() });
}

// Never leak internals (stack traces, R2/S3 error detail, signing state) to the
// client — always a bare 500 with CORS so a broken embed still fails cleanly.
function internalError() {
  return mediaResponse("Internal error", { status: 500, headers: new Headers() });
}

// ── SigV4 helpers ─────────────────────────────────────────────────────────────

function toHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function sha256Hex(message) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(message));
  return toHex(new Uint8Array(digest));
}

async function hmacSha256(keyBytes, message) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, textEncoder.encode(message));
  return new Uint8Array(signature);
}

// RFC 3986 / AWS UriEncode, keeping "/" as path separators. encodeURIComponent
// already leaves the unreserved set + "!'()*" unescaped and emits upper-hex %XX,
// so we only need to additionally escape "!'()*" to land on exactly the AWS rule
// (unreserved = A-Za-z0-9-._~). This matches the mu-plugin's rawurlencode()
// write-side key encoding, so a key round-trips to the same stored object.
function encodeS3Path(pathSegments) {
  return pathSegments
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase(),
      ),
    )
    .join("/");
}

// SigV4 canonical header value: trim, then collapse internal whitespace runs to a
// single space — matching how S3/R2 canonicalizes the value it receives. Our
// signed conditional/range values (ETags, HTTP-dates, byte ranges) have no
// whitespace inside quoted strings, so this is lossless for them.
function canonicalizeHeaderValue(value) {
  return value.trim().replace(/\s+/g, " ");
}

// Build a SigV4-signed S3 GET/HEAD for one object in a per-site bucket. Returns
// the exact URL to fetch plus the header set to send. INVARIANT: the headers we
// SEND are exactly the headers we SIGNED (minus Host, which the runtime sets from
// the URL) and the wire path byte-matches the canonical URI — otherwise R2's
// signature check fails.
async function buildSignedR2Request({ method, accountId, accessKey, secretKey, bucket, key, clientHeaders }) {
  const host = `${accountId}.r2.cloudflarestorage.com`;

  const amzDate = new Date().toISOString().replace(/[:-]/g, "").replace(/\.\d{3}Z$/, "Z");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = await sha256Hex(""); // GET/HEAD carry no request body

  // Headers to both sign and send. host/x-amz-* are mandatory-signed; the
  // conditional/range headers are signed too so R2 accepts them.
  const signedValues = new Map();
  signedValues.set("host", host);
  signedValues.set("x-amz-content-sha256", payloadHash);
  signedValues.set("x-amz-date", amzDate);
  for (const name of CONDITIONAL_HEADER_NAMES) {
    const raw = clientHeaders.get(name);
    if (raw !== null) signedValues.set(name, canonicalizeHeaderValue(raw));
  }

  const sortedNames = [...signedValues.keys()].sort();
  const canonicalHeaders = sortedNames.map((name) => `${name}:${signedValues.get(name)}\n`).join("");
  const signedHeaderList = sortedNames.join(";");

  const canonicalUri = `/${bucket}/${encodeS3Path(key)}`;
  const canonicalRequest =
    `${method}\n${canonicalUri}\n\n${canonicalHeaders}\n${signedHeaderList}\n${payloadHash}`;

  const scope = `${dateStamp}/${R2_REGION}/${R2_SERVICE}/aws4_request`;
  const stringToSign =
    `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256Hex(canonicalRequest)}`;

  const kDate = await hmacSha256(textEncoder.encode("AWS4" + secretKey), dateStamp);
  const kRegion = await hmacSha256(kDate, R2_REGION);
  const kService = await hmacSha256(kRegion, R2_SERVICE);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, ` +
    `SignedHeaders=${signedHeaderList}, Signature=${signature}`;

  // Send exactly the signed headers except Host (set by the runtime from the URL)
  // plus Authorization, using the canonicalized values so wire == signed.
  const outHeaders = new Headers();
  outHeaders.set("x-amz-content-sha256", payloadHash);
  outHeaders.set("x-amz-date", amzDate);
  outHeaders.set("authorization", authorization);
  for (const name of CONDITIONAL_HEADER_NAMES) {
    const value = signedValues.get(name);
    if (value !== undefined) outHeaders.set(name, value);
  }

  return { url: `https://${host}${canonicalUri}`, headers: outHeaders };
}

// One signed read attempt against one bucket. Called once per bucket in
// bucketAttemptOrder with the SAME method + client headers, so the client's
// Range/If-* headers are forwarded and signed identically on both attempts (each
// attempt gets its own x-amz-date/signature, which is all that differs).
async function fetchObjectFromBucket({ method, env, bucket, key, clientHeaders }) {
  const signed = await buildSignedR2Request({
    method,
    accountId: env.R2_ACCOUNT_ID,
    accessKey: env.R2_S3_KEY,
    secretKey: env.R2_S3_SECRET,
    bucket,
    key,
    clientHeaders,
  });

  return fetch(signed.url, { method, headers: signed.headers, cache: R2_READ_CACHE_MODE });
}

// Translate the R2 S3 response into the exact response shape the old R2-binding
// path produced. R2 has already applied the conditional/range semantics, so its
// status IS the client status for the cases we serve.
// cacheControlOverride (optional) replaces whatever cache-control the object carries; it is
// used for a response served from the live key of a staging URL.
function buildClientResponse(upstream, method, key, cacheControlOverride) {
  const status = upstream.status;

  // Missing object OR missing (unmigrated/unknown) bucket — R2 returns 404 for both
  // NoSuchKey and NoSuchBucket. Mirrors the old binding path's null -> 404. By the time
  // we get here the shared-bucket fallback has already been tried (see fetch()), so this
  // is a genuine "in neither bucket".
  if (status === 404) return notFound(method);

  // Anything R2 shouldn't return for a well-formed public read (403 bad creds,
  // 5xx, etc.) is an internal problem — surface neither it nor its body.
  if (status !== 200 && status !== 206 && status !== 304 && status !== 412) {
    console.warn(`[media-worker] unexpected R2 status ${status} for key ${key}`);
    return internalError();
  }

  const headers = new Headers();
  const upstreamContentType = upstream.headers.get("content-type");
  headers.set("content-type", upstreamContentType || contentTypeForKey(key));
  const upstreamEtag = upstream.headers.get("etag");
  if (upstreamEtag) headers.set("etag", upstreamEtag);
  const upstreamCacheControl = upstream.headers.get("cache-control");
  headers.set("cache-control", cacheControlOverride || upstreamCacheControl || IMMUTABLE_CACHE);
  headers.set("accept-ranges", "bytes");
  headers.set("access-control-expose-headers", EXPOSED_HEADERS);

  // 304 (If-None-Match / If-Modified-Since) and 412 (If-Match / If-Unmodified-
  // Since) carry no body — same as the old binding path's precondition branch,
  // which returned a null body for both. NOTE: R2 now decides 304-vs-412 by HTTP
  // semantics; the old binding path used a coarser "has If-None-Match ? 304 : 412"
  // heuristic, so an If-Modified-Since-only not-modified case is now correctly a
  // 304 (previously a 412). Every other conditional outcome is unchanged.
  if (status === 304 || status === 412) {
    return mediaResponse(null, { status, headers });
  }

  if (method === "GET" && hasStoredContentEncoding(upstream)) {
    return buildDecodedBodyResponse(upstream, status, headers, key);
  }

  if (status === 206) {
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) headers.set("content-range", contentRange);
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) headers.set("content-length", contentLength);
    return mediaResponse(method === "HEAD" ? null : upstream.body, { status: 206, headers });
  }

  // 200 — full object.
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) headers.set("content-length", contentLength);
  return mediaResponse(method === "HEAD" ? null : upstream.body, { status: 200, headers });
}

// True when the R2 object carries a stored Content-Encoding (other than identity). The
// Workers runtime then decodes the body inside fetch(), so the bytes we stream are NOT the
// stored bytes and the upstream content-length no longer describes them.
function hasStoredContentEncoding(upstream) {
  const contentEncoding = upstream.headers.get("content-encoding");
  if (!contentEncoding) return false;
  if (contentEncoding.trim().toLowerCase() === "identity") return false;
  return true;
}

// hub#585: an object can store "Content-Encoding: gzip" over plain bytes (the hub#43
// relocation copy did this to svg/css/ttf). The runtime's gunzip of such a body fails, and a
// streamed response then reaches the client as a 200 with a 0-byte body and the 1-year
// immutable cache-control, so browsers keep the broken file. So for an encoded object we read
// the whole decoded body first. A read that throws, or that yields 0 bytes while R2 promised
// bytes, is a stored-encoding mismatch: log it and return the uncached 500 instead of a fake
// success. Only objects with a stored Content-Encoding take this path (text types in practice,
// which are small), so normal media still streams.
async function buildDecodedBodyResponse(upstream, status, headers, key) {
  const contentEncoding = upstream.headers.get("content-encoding");
  const upstreamContentLength = Number(upstream.headers.get("content-length") || "0");

  const readResult = await readDecodedBodyWithinCap(upstream);
  if (readResult.failureReason) {
    console.warn(
      `[media-worker] stored-content-encoding-mismatch key=${key} ` +
        `content_encoding=${contentEncoding} upstream_length=${upstreamContentLength} ` +
        `reason=${readResult.failureReason}`,
    );
    return internalError();
  }
  const decodedBody = readResult.bytes;

  const decodedIsEmpty = decodedBody.byteLength === 0;
  const upstreamPromisedBytes = upstreamContentLength > 0;
  if (decodedIsEmpty && upstreamPromisedBytes) {
    console.warn(
      `[media-worker] stored-content-encoding-mismatch key=${key} ` +
        `content_encoding=${contentEncoding} upstream_length=${upstreamContentLength} reason=empty-body`,
    );
    return internalError();
  }

  // The upstream content-length counts the STORED (encoded) bytes. We send the decoded bytes
  // without a content-encoding header, so the length must be the decoded length.
  headers.set("content-length", String(decodedBody.byteLength));
  if (status === 206) {
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) headers.set("content-range", contentRange);
  }
  return mediaResponse(decodedBody, { status, headers });
}

// Reads the decoded body chunk by chunk and stops at MAX_DECODED_BODY_BYTES. Returns
// { bytes } on success, or { failureReason } with "decode-failed" (the stream threw),
// "too-large" (over the per-request cap) or "busy" (the isolate-wide buffer budget is used
// up by other reads). On too-large and busy the stream is cancelled so the rest is never
// decoded or buffered.
//
// Each chunk reserves TWICE its size from the isolate budget: the chunks stay in memory while
// the final contiguous copy is built, so the peak is about twice the body size. The
// reservation is released when this function returns (the budget bounds the read, which is
// where the decoding and the gzip-bomb growth happen).
async function readDecodedBodyWithinCap(upstream) {
  if (!upstream.body) {
    return { bytes: new Uint8Array(0) };
  }

  const reader = upstream.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  let reservedBytes = 0;
  try {
    while (true) {
      let chunkResult;
      try {
        chunkResult = await reader.read();
      } catch (err) {
        return { failureReason: "decode-failed" };
      }
      if (chunkResult.done) break;

      totalBytes += chunkResult.value.byteLength;
      if (totalBytes > MAX_DECODED_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { failureReason: "too-large" };
      }

      const bytesToReserve = chunkResult.value.byteLength * 2;
      if (bufferedBytesInFlight + bytesToReserve > MAX_BUFFERED_BYTES_PER_ISOLATE) {
        await reader.cancel().catch(() => {});
        return { failureReason: "busy" };
      }
      bufferedBytesInFlight += bytesToReserve;
      reservedBytes += bytesToReserve;
      chunks.push(chunkResult.value);
    }

    const bytes = new Uint8Array(totalBytes);
    let writeOffset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, writeOffset);
      writeOffset += chunk.byteLength;
    }
    return { bytes };
  } finally {
    bufferedBytesInFlight -= reservedBytes;
  }
}

// Read one key: the per-site bucket first, the shared (legacy) bucket only as a fallback.
// Returns the upstream response to hand to buildClientResponse. Run once for a normal
// request, and up to twice for a staging "sg-" request (staging key, then live key).
// logNotFound=false silences the "not-found-in-both-buckets" line: for a staging request a
// miss on the staging key is the NORMAL case (every image copied from live), so the caller
// logs one line for the whole staging-then-live lookup instead.
async function readKeyFromSiteBuckets({ method, env, slug, key, clientHeaders, logNotFound }) {
  // Per-site bucket first, shared (legacy) bucket only as a fallback — sites move
  // into their own bucket one at a time, so both models have to serve at once.
  const [primaryBucket, fallbackBucket] = bucketAttemptOrder(slug, env);

  let upstream = await fetchObjectFromBucket({
    method,
    env,
    bucket: primaryBucket,
    key,
    clientHeaders,
  });

  // COST: for a site that has NOT been migrated yet this is one extra upstream
  // round-trip per request that reaches the Worker (the primary 404s/403s first).
  // Accepted: it is a same-datacentre R2 request. R2 reads never use the edge cache
  // (R2_READ_CACHE_MODE), so every request that reaches the Worker costs one R2 read
  // (two for an unmigrated site); the long immutable Cache-Control on the eventual 200
  // absorbs repeat hits in the BROWSER only. The "migrated:<slug>" KV flag below is
  // read ONLY on such a primary miss, never on a primary 200, so a migrated site's
  // normal traffic pays no KV read.
  //
  // Browser caches are keyed on the PUBLIC url (media host + <slug>/<path>), never on
  // which bucket answered — the same key holds byte-identical objects in both buckets —
  // so migrating a site cannot serve one site's object for another's URL. A browser
  // that cached a 404 just before the object landed in the per-site bucket keeps it
  // for up to NOT_FOUND_CACHE.
  if (fallbackBucket !== undefined && shouldFallbackToSharedBucket(upstream.status)) {
    const primaryStatus = upstream.status;

    // A migrated site's per-site bucket is the only truth: its 404 may be a soft delete,
    // whose old copy still sits in the shared bucket (see isSiteMigrated).
    if (await isSiteMigrated(slug, env)) return upstream;

    // OBSERVABILITY (the fallback's one real hazard): a fallback 404 is served
    // through the status===404 branch of buildClientResponse, so without this line a
    // per-site read credential that is missing/unscoped/revoked would look exactly
    // like "object doesn't exist" — a 60s-cached 404 with no signal in `wrangler
    // tail`, indefinitely. The read key is account-scoped, so a healthy MIGRATED site
    // answers 200 from the primary; a persistent stream of these warns is a genuine
    // broken-credential alarm, not background noise.
    if (primaryStatus === 401 || primaryStatus === 403) {
      console.warn(
        `[media-worker] fallback-auth-denied status=${primaryStatus} slug=${slug} ` +
          `primary_bucket=${primaryBucket} key=${key}`,
      );
    }

    // The discarded primary response is a small S3 error XML; its body is left
    // unread (the runtime reclaims it) rather than cancelled, since a rejected
    // cancel() inside this handler would turn a servable request into a 500.
    upstream = await fetchObjectFromBucket({
      method,
      env,
      bucket: fallbackBucket,
      key,
      clientHeaders,
    });

    // A genuinely missing object: present in neither bucket, and NOT an auth
    // problem (a 401/403 primary already logged its own, distinct line above — the
    // two cases stay greppable apart). Deliberately silent on the two healthy
    // paths — primary 200, and primary 404 -> fallback 200 (every request from an
    // unmigrated site) — so healthy traffic logs nothing.
    if (logNotFound && primaryStatus === 404 && upstream.status === 404) {
      console.warn(
        `[media-worker] not-found-in-both-buckets slug=${slug} key=${key} ` +
          `primary_bucket=${primaryBucket} fallback_bucket=${fallbackBucket}`,
      );
    }
  }

  return upstream;
}

export default {
  async fetch(request, env) {
    try {
      const method = request.method;
      if (method !== "GET" && method !== "HEAD") return methodNotAllowed();

      const url = new URL(request.url);
      const host = url.hostname.toLowerCase();

      let path;
      try {
        path = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      } catch {
        return badRequest(method); // malformed percent-encoding
      }

      // Decoding can introduce dot segments that fetch() would normalize away,
      // so refuse them before the checks and the signed R2 URL can see different keys.
      if (path.split("/").some((segment) => segment === "." || segment === "..")) return notFound(method);

      const sharedHost = (env.SHARED_HOST || "media.doubleyoup.com").toLowerCase();

      // Resolve slug + object key. The key scheme is UNCHANGED; only the bucket
      // source changed (per-site bucket instead of one shared static binding).
      let slug;
      let key;
      // The first segment of the key: the slug itself, or "sg-<slug>" for a staging
      // prefix on the shared host (orchestrator#84). Used to cut the site path off the key.
      let keyPrefix;
      if (host === sharedHost) {
        // /<slug>/<rest> — the slug prefix is already in the path, so the key is
        // the path unchanged. The first segment is the key prefix; the slug (which
        // picks the bucket) is that segment, minus a leading "sg-".
        key = path;
        keyPrefix = path.split("/")[0];
        slug = siteSlugFromPrefixSegment(keyPrefix);
      } else {
        // Branded host — map host -> slug via KV, then prepend the slug prefix.
        const mappedSlug = await env.HOSTMAP.get(host);
        if (!mappedSlug) return notFound(method);
        slug = mappedSlug;
        keyPrefix = mappedSlug;
        key = path ? `${slug}/${path}` : slug;
      }
      if (!key) return notFound(method);
      if (!SLUG_PATTERN.test(slug)) return notFound(method);

      // hub#222 soft delete: deleted media is moved to trash/<date>/<key> and must
      // not stay public. Refuse before the first R2 read, on every host shape: the
      // resolved key covers a root-level trash/ key (shared-host path
      // /trash/<date>/<slug>/<file>, where "trash" sits in the slug position), the
      // site path covers trash/ inside the site's namespace (/trash/... on a
      // branded host, /<slug>/trash/... on the shared one).
      const sitePath = key.slice(keyPrefix.length + 1); // key is always "<prefix>/<path>"
      if (isTrashRequest(key, sitePath)) return notFound(method);

      // The live-key mapping can turn "sg-trash/..." into the soft-delete namespace
      // "trash/...". Refuse both keys before any R2 read, not only before the fallback.
      const liveKey = liveKeyForStagingKey(slug, keyPrefix, key);
      const isStagingRequest = liveKey !== null;
      if (isStagingRequest && isTrashRequest(liveKey, sitePath)) return notFound(method);

      // Read credential is an Object-Read-ONLY R2 token held as a Worker secret (never
      // in a tenant container). Absent config => not live yet.
      if (!env.R2_ACCOUNT_ID || !env.R2_S3_KEY || !env.R2_S3_SECRET) {
        console.error("[media-worker] R2_ACCOUNT_ID / R2_S3_KEY / R2_S3_SECRET not configured");
        return internalError();
      }

      let upstream = await readKeyFromSiteBuckets({
        method,
        env,
        slug,
        key,
        clientHeaders: request.headers,
        logNotFound: !isStagingRequest,
      });

      // Staging live-key fallback: only after the staging key's whole read ended in a
      // 404. A 5xx or a 401/403 must surface, not be masked by a second lookup.
      if (isStagingRequest && upstream.status === 404) {
        upstream = await readKeyFromSiteBuckets({
          method,
          env,
          slug,
          key: liveKey,
          clientHeaders: request.headers,
          logNotFound: false,
        });

        if (upstream.status === 404) {
          console.warn(
            `[media-worker] not-found-under-staging-or-live-key slug=${slug} ` +
              `staging_key=${key} live_key=${liveKey}`,
          );
        }

        // Served from the live key: short cache (see LIVE_KEY_FALLBACK_CACHE).
        // await: buildClientResponse can return a promise (encoded objects), and a rejection
        // must land in the catch below, not escape fetch().
        return await buildClientResponse(upstream, method, liveKey, LIVE_KEY_FALLBACK_CACHE);
      }

      return await buildClientResponse(upstream, method, key);
    } catch (err) {
      // Never throw out of fetch() and never leak internals to the client.
      return internalError();
    }
  },
};
