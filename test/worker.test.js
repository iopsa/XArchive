import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker, { __test } from "../src/index.js";

const env = {
  GOOGLE_CLIENT_ID: "cid",
  GOOGLE_CLIENT_SECRET: "csecret",
  GOOGLE_REFRESH_TOKEN: "rtoken",
  ROOT_FOLDER_ID: "rootfolder",
  SITE_TITLE: "XArchive",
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
    if (id.endsWith("/export")) {
      const body = media[id.slice(0, -"/export".length)];
      if (body === undefined) return new Response("no export", { status: 404 });
      return new Response(body, { headers: { "content-type": u.searchParams.get("mimeType") } });
    }
    if (u.searchParams.get("alt") === "media") {
      const body = media[id];
      if (body === undefined) return new Response("no media", { status: 404 });
      if (body && typeof body === "object" && body.__status) {
        return Response.json(
          { error: { message: body.__message || "abuse", errors: [{ reason: "abuse" }] } },
          { status: body.__status },
        );
      }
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

test("non-API paths delegate to Workers Assets; index.html is the viewer UI", async () => {
  const seen = [];
  const assetsEnv = {
    ...env,
    ASSETS: {
      async fetch(request) {
        seen.push(new URL(request.url).pathname);
        return new Response("<html>asset</html>", {
          headers: { "content-type": "text/html" },
        });
      },
    },
  };
  const res = await worker.fetch(req("/"), assetsEnv);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "<html>asset</html>");
  await worker.fetch(req("/some/deep/path"), assetsEnv);
  assert.deepEqual(seen, ["/", "/some/deep/path"]);

  // Without the ASSETS binding the Worker says so instead of faking a UI.
  assert.equal((await worker.fetch(req("/"), env)).status, 503);

  // The shipped frontend: filter, breadcrumb, status badges, new API paths,
  // and no secrets baked in.
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /id="q"/);
  assert.match(html, /id="crumbs"/);
  assert.match(html, /\/app\.js/);
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /\/api\/files/);
  assert.match(app, /\/status/);
  assert.match(app, /Blocked by Google/);
  assert.match(html, /\/style\.css/);
  const css = await readFile(new URL("../public/style.css", import.meta.url), "utf8");
  assert.match(css, /prefers-color-scheme:dark/);
  for (const secret of ["cid", "csecret", "rtoken", "rootfolder"]) {
    assert.ok(!html.includes(secret), secret);
  }
});

test("health reports configuration without leaking secrets", async () => {
  const res = await worker.fetch(req("/api/health"), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data, {
    status: "ok",
    configured: true,
    title: "XArchive",
    root_configured: true,
    status_cache: false,
  });
  const body = JSON.stringify(data);
  for (const secret of ["csecret", "rtoken", "rootfolder"]) {
    assert.ok(!body.includes(secret), secret);
  }
  // /healthz stays as an alias; unconfigured still answers health.
  assert.equal((await worker.fetch(req("/healthz"), env)).status, 200);
  const bare = await (await worker.fetch(req("/api/health"), {})).json();
  assert.equal(bare.configured, false);
  assert.equal(bare.root_configured, false);
});

test("non-GET rejected on API, unknown API path 404", async () => {
  assert.equal((await worker.fetch(req("/api/files", { method: "POST" }), env)).status, 405);
  assert.equal((await worker.fetch(req("/api/admin/x"), env)).status, 404);
});

test("unconfigured env -> 503 on API routes", async () => {
  assert.equal((await worker.fetch(req("/api/files"), {})).status, 503);
  assert.equal((await worker.fetch(req("/api/list"), {})).status, 503);
  assert.equal((await worker.fetch(req("/api/files/file1/status"), {})).status, 503);
  assert.equal(
    (await worker.fetch(req("/api/files"), { ...env, ROOT_FOLDER_ID: "REPLACE_WITH_ROOT_FOLDER_ID" })).status,
    503,
  );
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
    assert.equal(data.folder_id, ""); // root id never leaves the Worker
    assert.match(data.items[0].id, /^t\.[A-Za-z0-9_-]+$/); // opaque token
    assert.deepEqual({ ...data.items[0], id: "sub1" }, {
      id: "sub1", name: "Docs", mime_type: FOLDER, is_folder: true,
      is_native: false, size: 0, modified_time: "2026-01-01T00:00:00Z", md5: null, has_thumb: false, child_count: 0, code: null, blocked: false, blocked_reason: null,
    });
    // Tokens are deterministic: same folder, same token every listing.
    const again = await (await worker.fetch(req("/api/list"), env)).json();
    assert.equal(again.items[0].id, data.items[0].id);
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

test("list subfolder under root works; outside folder rejected 404", async () => {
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
    assert.equal((await worker.fetch(req("/api/list?folder_id=outside1"), env)).status, 404);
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
    const mediaCall = g.calls.find(
      (c) => c.url.searchParams.get("alt") === "media" && c.init.headers.range === "bytes=0-6");
    assert.ok(mediaCall);

    assert.equal((await worker.fetch(req("/api/download?id=outside1"), env)).status, 404);
    assert.equal((await worker.fetch(req("/api/download"), env)).status, 400);
    assert.equal((await worker.fetch(req("/api/download?id=missing1"), env)).status, 404);
  } finally {
    g.restore();
  }
});

test("folder and trashed cannot be downloaded; native Google files export", async () => {
  const g = mockGoogle({
    files: {
      sub1: { id: "sub1", name: "Docs", mimeType: FOLDER, parents: ["rootfolder"] },
      trash1: { id: "trash1", name: "old.txt", mimeType: "text/plain", parents: ["rootfolder"], trashed: true },
      doc1: { id: "doc1", name: "Doc", mimeType: "application/vnd.google-apps.document", parents: ["rootfolder"] },
    },
    media: { doc1: "exported" },
  });
  try {
    assert.equal((await worker.fetch(req("/api/download?id=sub1"), env)).status, 400);
    assert.equal((await worker.fetch(req("/api/download?id=trash1"), env)).status, 404);
    const doc = await worker.fetch(req("/api/download?id=doc1"), env);
    assert.equal(doc.status, 200);
    assert.equal(doc.headers.get("content-type"), "application/pdf");
    assert.match(doc.headers.get("content-disposition"), /filename="Doc\.pdf"/);
    assert.equal(await doc.text(), "exported");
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

function mockKV() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    async get(key, type) {
      const v = store.get(key);
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key, value, opts) {
      puts.push({ key, opts });
      store.set(key, value);
    },
  };
}

const statusFiles = {
  clean1: {
    id: "clean1", name: "ok.zip", mimeType: "application/zip",
    parents: ["rootfolder"], capabilities: { canDownload: true },
  },
  bad1: {
    id: "bad1", name: "evil.exe", mimeType: "application/octet-stream",
    parents: ["rootfolder"], capabilities: { canDownload: false },
    contentRestrictions: [{ readOnly: true, reason: "This file has been identified as malware" }],
  },
  nodl1: {
    id: "nodl1", name: "locked.pdf", mimeType: "application/pdf",
    parents: ["rootfolder"], capabilities: { canDownload: false },
  },
  sub1: { id: "sub1", name: "Docs", mimeType: FOLDER, parents: ["rootfolder"] },
  outside1: {
    id: "outside1", name: "secret.bin", mimeType: "application/octet-stream",
    parents: ["elsewhere"], capabilities: { canDownload: true },
  },
  elsewhere: { id: "elsewhere", name: "Else", mimeType: FOLDER, parents: [] },
};

test("status endpoint: clean, malware-blocked, and download-disabled files (no KV)", async () => {
  const g = mockGoogle({ files: statusFiles });
  try {
    const clean = await (await worker.fetch(req("/api/files/clean1/status"), env)).json();
    assert.equal(clean.blocked, false);
    assert.equal(clean.can_download, true);
    assert.equal(clean.reason, null);
    assert.equal(clean.cached, false);

    const bad = await (await worker.fetch(req("/api/files/bad1/status"), env)).json();
    assert.equal(bad.blocked, true);
    assert.match(bad.reason, /malware/);
    assert.equal(bad.can_download, false);

    const nodl = await (await worker.fetch(req("/api/files/nodl1/status"), env)).json();
    assert.equal(nodl.blocked, true);
    assert.equal(nodl.can_download, false);

    // Ancestry, folder, missing, and invalid ids behave like download.
    assert.equal((await worker.fetch(req("/api/files/outside1/status"), env)).status, 404);
    assert.equal((await worker.fetch(req("/api/files/sub1/status"), env)).status, 400);
    assert.equal((await worker.fetch(req("/api/files/missing1/status"), env)).status, 404);
    assert.equal((await worker.fetch(req("/api/files/bad%20id/status"), env)).status, 400);
  } finally {
    g.restore();
  }
});

test("status endpoint uses KV cache when bound, survives KV failure", async () => {
  const kv = mockKV();
  const kvEnv = { ...env, STATUS_CACHE: kv };
  const g = mockGoogle({ files: statusFiles });
  try {
    const first = await (await worker.fetch(req("/api/files/bad1/status"), kvEnv)).json();
    assert.equal(first.cached, false);
    assert.equal(kv.puts.length, 1);
    assert.equal(kv.puts[0].key, "status2:bad1");
    assert.ok(kv.puts[0].opts.expirationTtl > 0);
    const metaCalls = () =>
      g.calls.filter((c) => c.url.pathname === "/drive/v3/files/bad1").length;
    const before = metaCalls();
    const second = await (await worker.fetch(req("/api/files/bad1/status"), kvEnv)).json();
    assert.equal(second.cached, true);
    assert.equal(second.blocked, true);
    assert.ok(metaCalls() <= before + 1); // gate re-checks access, status from KV

    const health = await (await worker.fetch(req("/api/health"), kvEnv)).json();
    assert.equal(health.status_cache, true);
  } finally {
    g.restore();
  }

  // A broken KV binding must not break the endpoint.
  const brokenEnv = {
    ...env,
    STATUS_CACHE: {
      async get() { throw new Error("kv down"); },
      async put() { throw new Error("kv down"); },
    },
  };
  const g2 = mockGoogle({ files: statusFiles });
  try {
    const res = await worker.fetch(req("/api/files/clean1/status"), brokenEnv);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).blocked, false);
  } finally {
    g2.restore();
  }
});

test("/api/files is the listing route; /api/download/:id streams; blocked download 403", async () => {
  const g = mockGoogle({
    files: statusFiles,
    children: { rootfolder: [{ id: "clean1", name: "ok.zip", mimeType: "application/zip", size: "3" }] },
    media: { clean1: "zip" },
  });
  try {
    const list = await (await worker.fetch(req("/api/files"), env)).json();
    assert.match(list.items[0].id, /^t\.[A-Za-z0-9_-]+$/);
    assert.notEqual(list.items[0].id, "clean1");

    // Download via the opaque token from the listing.
    const dl = await worker.fetch(req("/api/download/" + list.items[0].id), env);
    assert.equal(dl.status, 200);
    assert.equal(await dl.text(), "zip");

    const blocked = await worker.fetch(req("/api/download/bad1"), env);
    assert.equal(blocked.status, 403);
    const body = await blocked.json();
    assert.equal(body.blocked, true);
    assert.match(body.reason, /malware/);
    // No media request was made for the blocked file.
    assert.ok(!g.calls.some(
      (c) => c.url.pathname === "/drive/v3/files/bad1" && c.url.searchParams.get("alt") === "media",
    ));
  } finally {
    g.restore();
  }
});

test("status probe catches download-time abuse block with clean metadata", async () => {
  const files = {
    sneaky1: {
      id: "sneaky1", name: "kms.7z", mimeType: "application/x-compressed",
      parents: ["rootfolder"], capabilities: { canDownload: true },
    },
  };
  const g = mockGoogle({
    files,
    media: { sneaky1: { __status: 403, __message: "This file has been identified as malware" } },
  });
  try {
    const st = await (await worker.fetch(req("/api/files/sneaky1/status"), env)).json();
    assert.equal(st.blocked, true);
    assert.equal(st.can_download, false);
    assert.match(st.reason, /malware/);
    const dl = await worker.fetch(req("/api/download/sneaky1"), env);
    assert.equal(dl.status, 403);
    assert.equal((await dl.json()).blocked, true);
  } finally {
    g.restore();
  }
});

test("status cache never bypasses the access gate", async () => {
  const kv = mockKV();
  await kv.put("status2:outside1", JSON.stringify({
    id: "outside1", name: "secret.bin", blocked: false, reason: null,
    can_download: true, checked_at: new Date().toISOString(),
  }), { expirationTtl: 60 });
  const g = mockGoogle({ files: statusFiles });
  try {
    const res = await worker.fetch(req("/api/files/outside1/status"), { ...env, STATUS_CACHE: kv });
    assert.equal(res.status, 404);
  } finally { g.restore(); }
});

test("malformed ids, HEAD download, inline preview, 416 passthrough", async () => {
  const g = mockGoogle({
    files: statusFiles,
    media: { clean1: "hello" },
  });
  try {
    assert.equal((await worker.fetch(req("/api/download/%zz"), env)).status, 400);
    assert.equal((await worker.fetch(req("/api/files/%zz/status"), env)).status, 400);
    const head = await worker.fetch(req("/api/download/clean1", { method: "HEAD" }), env);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    // Non-previewable types requested inline fall back to attachment.
    const inline = await worker.fetch(req("/api/download/clean1?inline=1"), env);
    assert.match(inline.headers.get("content-disposition"), /^attachment;/);
    assert.match(inline.headers.get("content-security-policy"), /sandbox/);
  } finally { g.restore(); }

  const g2 = mockGoogle({
    files: statusFiles,
    media: { clean1: { __status: 416, __message: "range" } },
  });
  try {
    const res = await worker.fetch(
      req("/api/download/clean1", { headers: { range: "bytes=999999-" } }), env);
    assert.equal(res.status, 416);
  } finally { g2.restore(); }
});

test("drive shortcuts resolve to their target", async () => {
  const files = {
    ...statusFiles,
    short1: {
      id: "short1", name: "ok-link.zip",
      mimeType: "application/vnd.google-apps.shortcut",
      parents: ["rootfolder"],
      shortcutDetails: { targetId: "clean1", targetMimeType: "application/zip" },
    },
  };
  const g = mockGoogle({ files, media: { clean1: "hello" } });
  try {
    const res = await worker.fetch(req("/api/download/short1"), env);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "hello");
  } finally { g.restore(); }
});

test("html shell gets security headers and CSP", async () => {
  const assetsEnv = {
    ...env,
    ASSETS: {
      async fetch() {
        return new Response("<html>hi</html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    },
  };
  const res = await worker.fetch(req("/"), assetsEnv);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/);
});

test("global search returns only items under the root", async () => {
  const files = {
    ...statusFiles,
    hit1: {
      id: "hit1", name: "report-final.pdf", mimeType: "application/pdf",
      parents: ["rootfolder"], size: "10",
    },
  };
  const g = mockGoogle({
    files,
    children: {
      search: [
        { id: "hit1", name: "report-final.pdf", mimeType: "application/pdf", size: "10", parents: ["rootfolder"] },
        { id: "outside1", name: "report-secret.bin", mimeType: "application/octet-stream", parents: ["elsewhere"] },
      ],
    },
  });
  // mockGoogle list route keys children by folder id in q; search q differs,
  // so intercept: our mock extracts first quoted id -> "report" won't match.
  // Instead verify via direct handler behaviour below with custom fetch.
  g.restore();
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: "atoken", expires_in: 3600 });
    }
    if (u.pathname === "/drive/v3/files") {
      return Response.json({ files: [
        { id: "hit1", name: "report-final.pdf", mimeType: "application/pdf", size: "10", parents: ["rootfolder"] },
        { id: "outside1", name: "report-secret.bin", mimeType: "application/octet-stream", parents: ["elsewhere"] },
      ] });
    }
    const id = decodeURIComponent(u.pathname.split("/").pop());
    const meta = files[id];
    if (!meta) return new Response("not found", { status: 404 });
    return Response.json(meta);
  };
  __test.resetCaches();
  try {
    const res = await worker.fetch(req("/api/search?q=report"), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.items.length, 1);
    assert.match(data.items[0].id, /^t\.[A-Za-z0-9_-]+$/);
    assert.equal(data.items[0].name, "report-final.pdf");
    assert.equal((await worker.fetch(req("/api/search?q=x"), env)).status, 400);
  } finally {
    globalThis.fetch = orig;
    __test.resetCaches();
  }
});

test("invalid folder token is 400, never a silent root listing", async () => {
  const g = mockGoogle({ children: { rootfolder: [] } });
  try {
    assert.equal((await worker.fetch(req("/api/files?folder_id=t.garbage"), env)).status, 400);
    assert.equal((await worker.fetch(req("/api/files?folder_id=t.AAAA"), env)).status, 400);
  } finally { g.restore(); }
});

test("shortcut to a folder lists the target folder", async () => {
  const files = {
    sub1: { id: "sub1", name: "Docs", mimeType: FOLDER, parents: ["rootfolder"] },
    shortdir: {
      id: "shortdir", name: "Docs link",
      mimeType: "application/vnd.google-apps.shortcut",
      parents: ["rootfolder"],
      shortcutDetails: { targetId: "sub1", targetMimeType: FOLDER },
    },
  };
  const g = mockGoogle({
    files,
    children: {
      rootfolder: [files.shortdir],
      sub1: [{ id: "file1", name: "a.txt", mimeType: "text/plain", size: "5" }],
    },
  });
  try {
    const root = await (await worker.fetch(req("/api/files"), env)).json();
    assert.equal(root.items[0].is_folder, true);
    const res = await worker.fetch(
      req("/api/files?folder_id=" + encodeURIComponent(root.items[0].id)), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.items[0].name, "a.txt");
  } finally { g.restore(); }
});

test("quota 403 is temporary unavailability, not a block, and is not cached", async () => {
  const kv = mockKV();
  const files = {
    quota1: {
      id: "quota1", name: "big.iso", mimeType: "application/x-iso9660-image",
      parents: ["rootfolder"], capabilities: { canDownload: true },
    },
  };
  const g = mockGoogle({
    files,
    media: { quota1: { __status: 403, __message: "The download quota for this file has been exceeded." } },
  });
  try {
    const st = await (await worker.fetch(
      req("/api/files/quota1/status"), { ...env, STATUS_CACHE: kv })).json();
    assert.equal(st.blocked, false);
    assert.equal(st.unavailable, true);
    assert.equal(kv.puts.length, 0);
    const dl = await worker.fetch(req("/api/download/quota1"), env);
    assert.equal(dl.status, 503);
    assert.equal((await dl.json()).unavailable, true);
  } finally { g.restore(); }
});

test("batch status endpoint answers many files in one request", async () => {
  const g = mockGoogle({ files: statusFiles, media: { clean1: "zip" } });
  try {
    const res = await worker.fetch(req("/api/status?ids=clean1,bad1,missing1"), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.results.clean1.blocked, false);
    assert.equal(data.results.bad1.blocked, true);
    assert.equal(data.results.missing1.unavailable, true);
    assert.equal((await worker.fetch(req("/api/status"), env)).status, 400);
  } finally { g.restore(); }
});

test("unicode filename inline preview does not crash; html never inlines", async () => {
  const files = {
    img1: {
      id: "img1", name: "ファイル🎮.png", mimeType: "image/png",
      parents: ["rootfolder"], capabilities: { canDownload: true },
    },
    page1: {
      id: "page1", name: "evil.html", mimeType: "text/html",
      parents: ["rootfolder"], capabilities: { canDownload: true },
    },
  };
  const g = mockGoogle({ files, media: { img1: "png", page1: "<script>1</script>" } });
  try {
    const img = await worker.fetch(req("/api/download/img1?inline=1"), env);
    assert.equal(img.status, 200);
    assert.match(img.headers.get("content-disposition"), /^inline;/);
    assert.match(img.headers.get("content-disposition"), /filename\*=UTF-8''/);
    assert.match(img.headers.get("content-security-policy"), /sandbox/);
    const head = await worker.fetch(
      req("/api/download/img1?inline=1", { method: "HEAD" }), env);
    assert.equal(head.status, 200);
    const page = await worker.fetch(req("/api/download/page1?inline=1"), env);
    assert.match(page.headers.get("content-disposition"), /^attachment;/);
    assert.match(page.headers.get("content-security-policy"), /sandbox/);
  } finally { g.restore(); }
});

test("HEAD agrees with probe-only blocked status", async () => {
  const files = {
    sneaky1: {
      id: "sneaky1", name: "kms.7z", mimeType: "application/x-compressed",
      parents: ["rootfolder"], capabilities: { canDownload: true },
    },
  };
  const g = mockGoogle({
    files,
    media: { sneaky1: { __status: 403, __message: "This file has been identified as malware" } },
  });
  try {
    const head = await worker.fetch(
      req("/api/download/sneaky1", { method: "HEAD" }), env);
    assert.equal(head.status, 403);
  } finally { g.restore(); }
});

test("search results carry folder path and breadcrumb stack", async () => {
  const files = {
    sub1: { id: "sub1", name: "Programs", mimeType: FOLDER, parents: ["rootfolder"] },
    hit1: {
      id: "hit1", name: "report-final.pdf", mimeType: "application/pdf",
      parents: ["sub1"], size: "10",
    },
  };
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: "atok", expires_in: 3600 });
    }
    if (u.pathname === "/drive/v3/files") {
      return Response.json({ files: [files.hit1] });
    }
    const id = decodeURIComponent(u.pathname.split("/").pop());
    return files[id] ? Response.json(files[id]) : new Response("nf", { status: 404 });
  };
  __test.resetCaches();
  try {
    const data = await (await worker.fetch(req("/api/search?q=report"), env)).json();
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].path, "Programs");
    assert.equal(data.items[0].path_stack.length, 1);
    assert.equal(data.items[0].path_stack[0].name, "Programs");
    assert.match(data.items[0].path_stack[0].id, /^t\./);
    assert.equal(data.truncated, false);
  } finally {
    globalThis.fetch = orig;
    __test.resetCaches();
  }
});

test("401 from Drive invalidates the cached access token and retries once", async () => {
  const orig = globalThis.fetch;
  let tokenCalls = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname === "oauth2.googleapis.com") {
      tokenCalls++;
      return Response.json({ access_token: "atok" + tokenCalls, expires_in: 3600 });
    }
    if (init.headers.authorization === "Bearer atok1") {
      return new Response("unauthorized", { status: 401 });
    }
    return Response.json({ files: [] });
  };
  __test.resetCaches();
  try {
    const res = await worker.fetch(req("/api/files"), env);
    assert.equal(res.status, 200);
    assert.equal(tokenCalls, 2);
  } finally {
    globalThis.fetch = orig;
    __test.resetCaches();
  }
});

test("listing carries MD5; text and PDF preview inline, HTML never does", async () => {
  const files = {
    txt1: {
      id: "txt1", name: "notes.txt", mimeType: "text/plain",
      parents: ["rootfolder"], capabilities: { canDownload: true },
      md5Checksum: "d41d8cd98f00b204e9800998ecf8427e",
    },
    pdf1: {
      id: "pdf1", name: "doc.pdf", mimeType: "application/pdf",
      parents: ["rootfolder"], capabilities: { canDownload: true },
    },
  };
  const g = mockGoogle({
    files,
    children: {
      rootfolder: [
        { id: "txt1", name: "notes.txt", mimeType: "text/plain", size: "5", md5Checksum: "d41d8cd98f00b204e9800998ecf8427e" },
        { id: "pdf1", name: "doc.pdf", mimeType: "application/pdf", size: "9" },
      ],
    },
    media: { txt1: "hello", pdf1: "%PDF-fake" },
  });
  try {
    const list = await (await worker.fetch(req("/api/files"), env)).json();
    assert.equal(list.items[0].md5, "d41d8cd98f00b204e9800998ecf8427e");
    assert.equal(list.items[1].md5, null);
    const txt = await worker.fetch(req("/api/download/txt1?inline=1"), env);
    assert.match(txt.headers.get("content-disposition"), /^inline;/);
    assert.match(txt.headers.get("content-security-policy"), /sandbox/);
    const pdf = await worker.fetch(req("/api/download/pdf1?inline=1"), env);
    assert.match(pdf.headers.get("content-disposition"), /^inline;/);
  } finally { g.restore(); }
});

test("folders get fixed 10-char codes; f.<code> lists with breadcrumb", async () => {
  const kv = mockKV();
  const kvEnv = { ...env, STATUS_CACHE: kv };
  const files = {
    sub1: { id: "sub1", name: "Programs", mimeType: FOLDER, parents: ["rootfolder"] },
    deep1: { id: "deep1", name: "Tools", mimeType: FOLDER, parents: ["sub1"] },
  };
  const g = mockGoogle({
    files,
    children: {
      rootfolder: [{ id: "sub1", name: "Programs", mimeType: FOLDER }],
      sub1: [{ id: "deep1", name: "Tools", mimeType: FOLDER }],
      deep1: [{ id: "file1", name: "a.txt", mimeType: "text/plain", size: "5" }],
    },
  });
  try {
    const root = await (await worker.fetch(req("/api/files"), kvEnv)).json();
    const code = root.items[0].code;
    assert.match(code, /^[A-Za-z0-9_-]{10}$/);
    // Same folder, same code on every listing.
    const root2 = await (await worker.fetch(req("/api/files"), kvEnv)).json();
    assert.equal(root2.items[0].code, code);
    // Resolve by code; response carries the full breadcrumb.
    const sub = await (await worker.fetch(
      req("/api/files?folder_id=f." + code), kvEnv)).json();
    assert.equal(sub.items[0].name, "Tools");
    assert.deepEqual(sub.path_stack.map((p) => p.name), ["Programs"]);
    assert.equal(sub.code, code);
    const deepCode = sub.items[0].code;
    assert.match(deepCode, /^[A-Za-z0-9_-]{10}$/);
    const deep = await (await worker.fetch(
      req("/api/files?folder_id=f." + deepCode), kvEnv)).json();
    assert.deepEqual(deep.path_stack.map((p) => p.name), ["Programs", "Tools"]);
    // Unknown code is a clean 400, not a root listing.
    assert.equal((await worker.fetch(
      req("/api/files?folder_id=f.AAAAAAAAAA"), kvEnv)).status, 400);
  } finally { g.restore(); }
});

test("files get stable 10-char /d/<code> download links", async () => {
  const kv = mockKV();
  const kvEnv = { ...env, STATUS_CACHE: kv };
  const g = mockGoogle({
    files: statusFiles,
    children: { rootfolder: [{ id: "clean1", name: "ok.zip", mimeType: "application/zip", size: "3" }] },
    media: { clean1: "zip" },
  });
  try {
    const list1 = await (await worker.fetch(req("/api/files"), kvEnv)).json();
    const code = list1.items[0].code;
    assert.match(code, /^[A-Za-z0-9_-]{10}$/);
    const list2 = await (await worker.fetch(req("/api/files"), kvEnv)).json();
    assert.equal(list2.items[0].code, code); // never changes between visits
    const dl = await worker.fetch(req("/d/" + code), kvEnv);
    assert.equal(dl.status, 200);
    assert.equal(await dl.text(), "zip");
    assert.match(dl.headers.get("content-disposition"), /filename="ok\.zip"/);
    // Unknown code does not fall through to the frontend.
    assert.equal((await worker.fetch(req("/d/AAAAAAAAAA"), kvEnv)).status, 400);
  } finally { g.restore(); }
});

test('search ext filter + offset pagination', async () => {
  const mk = (id, name) => ({ id, name, mimeType: 'application/octet-stream',
    size: '1', modifiedTime: '2026-01-01T00:00:00.000Z', parents: ['rootfolder'] });
  let calls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'tok', expires_in: 3600 });
    if (u.includes('/drive/v3/files?')) {
      calls++;
      return Response.json({ files: [mk('fileA', 'setup.iso'), mk('fileB', 'setup.exe')] });
    }
    if (u.includes('/drive/v3/files/root')) return Response.json({ id: 'root', parents: [] });
    return new Response('x', { status: 404 });
  };
  const store = new Map();
  const env2 = { ...env, STATUS_CACHE: { get: async (k) => store.get(k) ?? null, put: async (k, v) => store.set(k, v) } };
  const res = await worker.fetch(new Request(
    'https://example.com/api/search?q=' + encodeURIComponent('setup ext:iso')), env2);
  const body = await res.json();
  assert.equal(body.ext, 'iso');
  assert.deepEqual(body.items.map((i) => i.name), ['setup.iso']);
});

test('thumbnail proxy serves googleusercontent image, rejects others', async () => {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'tok', expires_in: 3600 });
    if (u.includes('/drive/v3/files/img1')) return Response.json({ id: 'img1',
      name: 'a.png', mimeType: 'image/png', parents: ['rootfolder'],
      thumbnailLink: 'https://lh3.googleusercontent.com/abc=s220' });
    if (u.includes('googleusercontent.com')) return new Response('jpegbytes',
      { headers: { 'content-type': 'image/jpeg' } });
    return new Response('x', { status: 404 });
  };
  const res = await worker.fetch(new Request('https://example.com/api/thumb/img1'), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(await res.text(), 'jpegbytes');
});

test('inline PDF omits sandbox CSP, other inline keeps it', async () => {
  const mk = (mime) => async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'tok', expires_in: 3600 });
    if (u.includes('alt=media')) return new Response('data',
      { headers: { 'content-type': mime, 'content-length': '4' } });
    if (u.includes('/drive/v3/files/doc')) return Response.json({ id: 'docX',
      name: 'a.pdf', mimeType: mime, size: '4', parents: ['rootfolder'] });
    return new Response('x', { status: 404 });
  };
  globalThis.fetch = mk('application/pdf');
  let res = await worker.fetch(new Request(
    'https://example.com/api/download/doc1?inline=1'), env);
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'");
  globalThis.fetch = mk('image/png');
  res = await worker.fetch(new Request(
    'https://example.com/api/download/doc2?inline=1'), env);
  assert.equal(res.headers.get('content-security-policy'),
    "default-src 'none'; sandbox");
});

test('frontend: helpers used by render are defined', async () => {
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /function previewKind\(/);
  assert.match(app, /copyFolderBtn=document\.getElementById\('copyFolder'\)/);
  assert.match(app, /moreBtn=document\.getElementById\('moreBtn'\)/);
  assert.match(app, /function runSearch\(/);
});

test('frontend: show-more button stays hidden below the threshold', async () => {
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.more-btn\[hidden\]\{display:none\}/);
});

test('frontend: download button centering rules present', async () => {
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.dl\{justify-content:center;line-height:1/);
  assert.match(css, /@media \(max-width:400px\)\{\s*\.dl\{display:inline-flex;width:36px;height:24px;padding:0/);
});

test('frontend: M+S folder style, no per-row copy buttons', async () => {
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /sec-row/);
  assert.match(app, /count-badge/);
  assert.doesNotMatch(app, /Copy folder link'/);
  assert.doesNotMatch(app, /it\.name\+'\/'/);
});

test('frontend: hash never falls back to long form', async () => {
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /btoa\(unescape/);
});
