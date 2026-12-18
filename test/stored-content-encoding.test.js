// hub#585: an R2 object that stores a Content-Encoding header over bytes that do not match
// it. In the Workers runtime fetch() decodes such a body itself; when the decode fails the
// stream errors or ends empty. The Worker must answer that with a logged, uncached 500, never
// with a 200 + 0-byte body + the 1-year immutable cache-control. The R2 S3 endpoint is stubbed
// at globalThis.fetch, and the stub's body simulates what the runtime's decode yields.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import worker from "../src/index.js";

const SLUG = "acme";
const CSS_URL = `https://media.doubleyoup.com/${SLUG}/elementor/google-fonts/css/font.css`;

const ENV = {
  SHARED_HOST: "media.doubleyoup.com",
  MEDIA_BUCKET: "doubleyoup-media",
  R2_ACCOUNT_ID: "acct123",
  R2_S3_KEY: "AKIATEST",
  R2_S3_SECRET: "s3cr3t",
  HOSTMAP: { get: async () => null },
};

const realFetch = globalThis.fetch;
const realWarn = console.warn;
let warnings;

function stubUpstream(response) {
  globalThis.fetch = async () => response;
}

// A body stream that fails on the first read, as the runtime's gunzip of plain bytes does.
function failingBodyStream() {
  return new ReadableStream({
    pull(controller) {
      controller.error(new TypeError("incorrect header check"));
    },
  });
}

function encodedObjectResponse({ status = 200, body, contentLength, extraHeaders = {} }) {
  const headers = new Headers({
    "content-type": "text/css; charset=utf-8",
    "content-encoding": "gzip",
    "content-length": contentLength,
    etag: '"abc123"',
    ...extraHeaders,
  });
  return new Response(body, { status, headers });
}

function mismatchWarnings() {
  return warnings.filter((line) => /stored-content-encoding-mismatch/.test(line));
}

beforeEach(() => {
  warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
});

function assertUncachedMismatch500(response) {
  assert.equal(response.status, 500);
  assert.notEqual(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(response.headers.get("cache-control"), null);
  assert.equal(mismatchWarnings().length, 1);
  assert.match(mismatchWarnings()[0], new RegExp(`key=${SLUG}/elementor/google-fonts/css/font.css`));
}

test("GET of an encoded object whose decode fails: logged 500, no immutable cache", async () => {
  stubUpstream(encodedObjectResponse({ body: failingBodyStream(), contentLength: "35184" }));

  const response = await worker.fetch(new Request(CSS_URL), ENV);

  assertUncachedMismatch500(response);
  assert.match(mismatchWarnings()[0], /reason=decode-failed/);
  assert.equal(await response.text(), "Internal error");
});

test("GET of an encoded object that decodes to 0 bytes while R2 promised bytes: logged 500", async () => {
  stubUpstream(encodedObjectResponse({ body: new Uint8Array(0), contentLength: "35184" }));

  const response = await worker.fetch(new Request(CSS_URL), ENV);

  assertUncachedMismatch500(response);
  assert.match(mismatchWarnings()[0], /reason=empty-body/);
});

test("GET of a correctly encoded object: 200 with the decoded bytes and their own length", async () => {
  const decodedCss = "body{font-family:Roboto}";
  // The stored (gzip) length differs from the decoded length the client receives.
  stubUpstream(encodedObjectResponse({ body: decodedCss, contentLength: "48" }));

  const response = await worker.fetch(new Request(CSS_URL), ENV);

  assert.equal(response.status, 200);
  assert.equal(await response.text(), decodedCss);
  assert.equal(response.headers.get("content-length"), String(decodedCss.length));
  assert.equal(response.headers.get("content-encoding"), null);
  assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(response.headers.get("etag"), '"abc123"');
  assert.deepEqual(mismatchWarnings(), []);
});

test("GET of a genuinely empty encoded object (content-length 0) stays a 200", async () => {
  stubUpstream(encodedObjectResponse({ body: new Uint8Array(0), contentLength: "0" }));

  const response = await worker.fetch(new Request(CSS_URL), ENV);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), "0");
  assert.deepEqual(mismatchWarnings(), []);
});

test("GET of an encoded object that decodes past the size cap: logged 500, stream cancelled", async () => {
  let cancelled = false;
  let chunksPulled = 0;
  const oneMebibyteChunk = new Uint8Array(1024 * 1024);
  // An endless stream, like a gzip bomb: only the cap can stop the read.
  const bombStream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      controller.enqueue(oneMebibyteChunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  stubUpstream(encodedObjectResponse({ body: bombStream, contentLength: "1000" }));

  const response = await worker.fetch(new Request(CSS_URL), ENV);

  assertUncachedMismatch500(response);
  assert.match(mismatchWarnings()[0], /reason=too-large/);
  assert.equal(cancelled, true);
  assert.ok(chunksPulled < 20, `read stopped near the cap, pulled ${chunksPulled} chunks`);
});

test("concurrent encoded reads past the isolate buffer budget: extra requests get a logged 500 (busy)", async () => {
  const oneMebibyteChunk = new Uint8Array(1024 * 1024);
  const chunksPerObject = 6; // 6 MiB decoded, 12 MiB reserved: three of these pass 32 MiB
  const concurrentRequests = 4;

  // Each stream sends its chunks, then waits for the gate, so all reads are in flight together.
  // The gate opens once every stream has either reached it or been cancelled by a busy refusal.
  // A fixed timer is not enough: on a loaded box a request can reach its first read after the
  // timer fired, so the earlier reads release their budget before it asks for any.
  let openGate;
  const gate = new Promise((resolve) => {
    openGate = resolve;
  });
  let streamsSettled = 0;
  function markStreamSettled() {
    streamsSettled += 1;
    if (streamsSettled === concurrentRequests) {
      openGate();
    }
  }
  function slowObjectStream() {
    let chunksSent = 0;
    return new ReadableStream({
      async pull(controller) {
        if (chunksSent < chunksPerObject) {
          chunksSent += 1;
          controller.enqueue(oneMebibyteChunk);
          return;
        }
        markStreamSettled();
        await gate;
        controller.close();
      },
      cancel() {
        markStreamSettled();
      },
    });
  }
  globalThis.fetch = async () =>
    encodedObjectResponse({ body: slowObjectStream(), contentLength: "1000" });
  // Safety net only: if a stream never settles, fail on the assertions instead of hanging.
  const safetyTimer = setTimeout(openGate, 5000);

  const responses = await Promise.all(
    Array.from({ length: concurrentRequests }, () => worker.fetch(new Request(CSS_URL), ENV)),
  );
  clearTimeout(safetyTimer);

  const busyResponses = responses.filter((response) => response.status === 500);
  const servedResponses = responses.filter((response) => response.status === 200);
  assert.ok(busyResponses.length >= 1, "at least one read was refused");
  assert.ok(servedResponses.length >= 1, "reads inside the budget still succeed");
  assert.equal(mismatchWarnings().length, busyResponses.length);
  for (const line of mismatchWarnings()) {
    assert.match(line, /reason=busy/);
  }

  // The reservations were released: a single read of the same size succeeds again.
  warnings = [];
  openGate();
  globalThis.fetch = async () =>
    encodedObjectResponse({ body: slowObjectStream(), contentLength: "1000" });
  const afterwards = await worker.fetch(new Request(CSS_URL), ENV);
  assert.equal(afterwards.status, 200);
  assert.deepEqual(mismatchWarnings(), []);
});

test("206 range of an encoded object whose decode fails: logged 500", async () => {
  stubUpstream(
    encodedObjectResponse({
      status: 206,
      body: failingBodyStream(),
      contentLength: "100",
      extraHeaders: { "content-range": "bytes 0-99/35184" },
    }),
  );

  const request = new Request(CSS_URL, { headers: { range: "bytes=0-99" } });
  const response = await worker.fetch(request, ENV);

  assertUncachedMismatch500(response);
});

test("content-encoding: identity is not treated as encoded and streams as before", async () => {
  stubUpstream(
    encodedObjectResponse({
      body: "plain",
      contentLength: "5",
      extraHeaders: { "content-encoding": "identity" },
    }),
  );

  const response = await worker.fetch(new Request(CSS_URL), ENV);

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "plain");
  assert.deepEqual(mismatchWarnings(), []);
});

test("HEAD of an encoded object reads no body and keeps the stored length", async () => {
  stubUpstream(encodedObjectResponse({ body: null, contentLength: "35184" }));

  const response = await worker.fetch(new Request(CSS_URL, { method: "HEAD" }), ENV);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), "35184");
  assert.deepEqual(mismatchWarnings(), []);
});
