import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const env = { ORIGIN_URL: "https://origin.example.com/", VIEWER_TOKEN: "sekret" };
const req = (path, init) => new Request("https://viewer.example.com" + path, init);

test("GET / serves UI without leaking token or origin", async () => {
  const res = await worker.fetch(req("/"), env);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Xinu Archive/);
  assert.ok(!body.includes("sekret"));
  assert.ok(!body.includes("origin.example.com"));
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
});

test("non-GET rejected, unknown path 404, healthz ok", async () => {
  assert.equal((await worker.fetch(req("/", { method: "POST" }), env)).status, 405);
  assert.equal((await worker.fetch(req("/api/admin/x"), env)).status, 404);
  assert.deepEqual(await (await worker.fetch(req("/healthz"), env)).json(), { status: "ok" });
});

test("list proxies with token header and normalizes items", async () => {
  const orig = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), token: init.headers["x-viewer-token"] };
    return Response.json({
      folder_id: "root",
      items: [{ id: "1", name: "a.txt", mime_type: "text/plain", is_folder: false, size: 5, modified_time: "2026-01-01T00:00:00Z", extra: "dropped" }],
    });
  };
  try {
    const res = await worker.fetch(req("/api/list?folder_id=root"), env);
    assert.equal(res.status, 200);
    assert.equal(seen.url, "https://origin.example.com/api/viewer/list?folder_id=root");
    assert.equal(seen.token, "sekret");
    const data = await res.json();
    assert.equal(data.items[0].name, "a.txt");
    assert.equal(data.items[0].extra, undefined);
    assert.equal(res.headers.get("cache-control"), "no-store");
  } finally {
    globalThis.fetch = orig;
  }
});

test("origin failure becomes 502 without relaying body", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response("internal secret detail", { status: 500 });
  try {
    const res = await worker.fetch(req("/api/list"), env);
    assert.equal(res.status, 502);
    assert.ok(!(await res.text()).includes("internal secret detail"));
  } finally {
    globalThis.fetch = orig;
  }
});

test("download streams and forwards Range", async () => {
  const orig = globalThis.fetch;
  let range;
  globalThis.fetch = async (url, init) => {
    range = init.headers.range;
    return new Response("partial", {
      status: 206,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": 'attachment; filename="a.bin"',
        "content-range": "bytes 0-6/100",
      },
    });
  };
  try {
    const res = await worker.fetch(req("/api/download?id=1", { headers: { range: "bytes=0-6" } }), env);
    assert.equal(res.status, 206);
    assert.equal(range, "bytes=0-6");
    assert.equal(await res.text(), "partial");
    assert.match(res.headers.get("content-disposition"), /a\.bin/);
  } finally {
    globalThis.fetch = orig;
  }
});

test("unconfigured env -> 503", async () => {
  assert.equal((await worker.fetch(req("/api/list"), {})).status, 503);
});
