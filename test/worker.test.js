import test from "node:test";
import assert from "node:assert/strict";
import worker, { __test } from "../src/index.js";

const env = {
  GOOGLE_CLIENT_ID: "cid",
  GOOGLE_CLIENT_SECRET: "csecret",
  GOOGLE_REFRESH_TOKEN: "rtoken",
  ROOT_FOLDER_ID: "rootfolder",
  SITE_TITLE: "Xinu Archive",
};
const req = (path, init) => new Request("https://viewer.example.com" + path, init);
const FOLDER = "application/vnd.google-apps.folder";

// Install a mock Google: token endpoint + Drive metadata/list/media.
// `files` maps id -> metadata; `children` maps folder id -> [metadata].
function mockGoogle({ files = {}, children = {}, media = {}, failToken = false } = {}) {
  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ url: u, init });
    if (u.hostname === "oauth2.googleapis.com") {
      if (failToken) return new Response("bad refresh token detail", { status: 400 });
      const body = new URLSearchParams(String(init.body));
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), "rtoken");
      return Response.json({ access_token: "atoken", expires_in: 3600 });
    }
    assert.equal(init.headers.authorization, "Bearer atoken");
    if (u.pathname === "/drive/v3/files") {
      const q = u.searchParams.get("q");
      const folderId = q.match(/^'([^']+)' in parents/)[1];
      return Response.json({ files: children[folderId] || [] });
    }
    const m = u.pathname.match(/^\/drive\/v3\/files\/(.+)$/);
    const id = decodeURIComponent(m[1]);
    if (u.searchParams.get("alt") === "media") {
      const body = media[id];
      if (body === undefined) return new Response("no media", { status: 404 });
      const range = init.headers.range;
      return new Response(body, {
        status: range ? 206 : 200,
        headers: {
          "content-type": "application/octet-stream",
          ...(range ? { "content-range": "bytes 0-6/100" } : {}),
        },
      });
    }
    const meta = files[id];
    if (!meta) return new Response("not found", { status: 404 });
    return Response.json(meta);
  };
  __test.resetCaches();
  return {
    calls,
    restore() {
      globalThis.fetch = orig;
      __test.resetCaches();
    },
  };
}

test("GET / serves UI without leaking secrets", async () => {
  const res = await worker.fetch(req("/"), env);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Xinu Archive/);
  for (const secret of ["cid", "csecret", "rtoken", "rootfolder"]) {
    assert.ok(!body.includes(secret), secret);
  }
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
});

test("SITE_TITLE is used and escaped", async () => {
  const res = await worker.fetch(req("/"), { ...env, SITE_TITLE: "<b>Hi</b>" });
  const body = await res.text();
  assert.match(body, /&lt;b&gt;Hi&lt;\/b&gt;/);
  assert.ok(!body.includes("<b>Hi</b>"));
});

test("non-GET rejected, unknown path 404, healthz ok", async () => {
  assert.equal((await worker.fetch(req("/", { method: "POST" }), env)).status, 405);
  assert.equal((await worker.fetch(req("/api/admin/x"), env)).status, 404);
  assert.deepEqual(await (await worker.fetch(req("/healthz"), env)).json(), { status: "ok" });
});

test("unconfigured env -> 503 on API, UI still serves", async () => {
  assert.equal((await worker.fetch(req("/api/list"), {})).status, 503);
  assert.equal(
    (await worker.fetch(req("/api/list"), { ...env, ROOT_FOLDER_ID: "REPLACE_WITH_ROOT_FOLDER_ID" })).status,
    503,
  );
  assert.equal((await worker.fetch(req("/"), {})).status, 200);
});

test("list root: token exchange + Drive query, items normalized, token cached", async () => {
  const g = mockGoogle({
    children: {
      rootfolder: [
        { id: "sub1", name: "Docs", mimeType: FOLDER, modifiedTime: "2026-01-01T00:00:00Z" },
        { id: "file1", name: "a.txt", mimeType: "text/plain", size: "5", modifiedTime: "2026-01-02T00:00:00Z" },
      ],
    },
  });
  try {
    const res = await worker.fetch(req("/api/list"), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.folder_id, "rootfolder");
    assert.deepEqual(data.items[0], {
      id: "sub1", name: "Docs", mime_type: FOLDER, is_folder: true,
      size: 0, modified_time: "2026-01-01T00:00:00Z",
    });
    assert.equal(data.items[1].size, 5);
    assert.equal(data.truncated, false);
    const listCall = g.calls.find((c) => c.url.pathname === "/drive/v3/files");
    assert.match(listCall.url.searchParams.get("q"), /'rootfolder' in parents and trashed = false/);
    assert.equal(listCall.url.searchParams.get("pageSize"), "1000");
    assert.equal(listCall.url.searchParams.get("orderBy"), "folder,name");
    // Second request reuses the cached access token.
    await worker.fetch(req("/api/list"), env);
    assert.equal(g.calls.filter((c) => c.url.hostname === "oauth2.googleapis.com").length, 1);
  } finally {
    g.restore();
  }
});

test("list subfolder under root works; outside folder rejected 403", async () => {
  const g = mockGoogle({
    files: {
      sub1: { id: "sub1", name: "Docs", mimeType: FOLDER, parents: ["rootfolder"] },
      deep1: { id: "deep1", name: "Deep", mimeType: FOLDER, parents: ["sub1"] },
      outside1: { id: "outside1", name: "Nope", mimeType: FOLDER, parents: ["elsewhere"] },
      elsewhere: { id: "elsewhere", name: "Else", mimeType: FOLDER, parents: [] },
    },
    children: { deep1: [] },
  });
  try {
    assert.equal((await worker.fetch(req("/api/list?folder_id=deep1"), env)).status, 200);
    assert.equal((await worker.fetch(req("/api/list?folder_id=outside1"), env)).status, 403);
    assert.equal((await worker.fetch(req("/api/list?folder_id=missing1"), env)).status, 404);
    assert.equal((await worker.fetch(req("/api/list?folder_id=bad%20id"), env)).status, 400);
  } finally {
    g.restore();
  }
});

test("download streams with Range and filename; ancestry enforced", async () => {
  const g = mockGoogle({
    files: {
      file1: { id: "file1", name: "a file.bin", mimeType: "application/octet-stream", parents: ["rootfolder"] },
      outside1: { id: "outside1", name: "secret.bin", mimeType: "application/octet-stream", parents: ["elsewhere"] },
      elsewhere: { id: "elsewhere", name: "Else", mimeType: FOLDER, parents: [] },
    },
    media: { file1: "partial" },
  });
  try {
    const res = await worker.fetch(req("/api/download?id=file1", { headers: { range: "bytes=0-6" } }), env);
    assert.equal(res.status, 206);
    assert.equal(await res.text(), "partial");
    assert.match(res.headers.get("content-disposition"), /filename="a file\.bin"/);
    assert.equal(res.headers.get("content-range"), "bytes 0-6/100");
    const mediaCall = g.calls.find((c) => c.url.searchParams.get("alt") === "media");
    assert.equal(mediaCall.init.headers.range, "bytes=0-6");

    assert.equal((await worker.fetch(req("/api/download?id=outside1"), env)).status, 403);
    assert.equal((await worker.fetch(req("/api/download"), env)).status, 400);
    assert.equal((await worker.fetch(req("/api/download?id=missing1"), env)).status, 404);
  } finally {
    g.restore();
  }
});

test("folder, trashed, and native Google files cannot be downloaded", async () => {
  const g = mockGoogle({
    files: {
      sub1: { id: "sub1", name: "Docs", mimeType: FOLDER, parents: ["rootfolder"] },
      trash1: { id: "trash1", name: "old.txt", mimeType: "text/plain", parents: ["rootfolder"], trashed: true },
      doc1: { id: "doc1", name: "Doc", mimeType: "application/vnd.google-apps.document", parents: ["rootfolder"] },
    },
  });
  try {
    assert.equal((await worker.fetch(req("/api/download?id=sub1"), env)).status, 400);
    assert.equal((await worker.fetch(req("/api/download?id=trash1"), env)).status, 404);
    const doc = await worker.fetch(req("/api/download?id=doc1"), env);
    assert.equal(doc.status, 400);
    assert.match((await doc.json()).error, /export them in Drive/);
  } finally {
    g.restore();
  }
});

test("Google failure becomes generic 502 without relaying body", async () => {
  const g = mockGoogle({ failToken: true });
  try {
    const res = await worker.fetch(req("/api/list"), env);
    assert.equal(res.status, 502);
    assert.ok(!(await res.text()).includes("bad refresh token detail"));
  } finally {
    g.restore();
  }
});
