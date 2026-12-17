// XArchive — standalone public read-only Google Drive viewer, Cloudflare Worker.
//
// Connects directly to ONE Google Drive account via OAuth refresh token and
// serves a public, no-login browser for a single root folder: list folders,
// inspect files, check whether Google has blocked a file (malware/spam),
// download. Nothing else — no upload, no delete, no admin.
//
// Layout (mirrors the previous xinu-archive Worker):
//   /api/*   handled here
//   /*       static frontend from Workers Assets (public/), binding ASSETS
//
// Secrets (wrangler secret put):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN,
//   ROOT_FOLDER_ID (Drive folder id that is the public archive root)
// Vars (wrangler.toml):
//   SITE_TITLE      optional, defaults to "XArchive"
// Optional binding:
//   STATUS_CACHE    KV namespace caching per-file blocked-status results.
//                   The Worker runs fine without it (no cache).
//
// Only items under ROOT_FOLDER_ID are served: ancestry is verified by
// walking Drive parents before listing/checking/downloading any non-root id.

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const MAX_PAGES = 10; // 10 x 1000 = 10,000 entries per folder
const MAX_DEPTH = 32;
const ANCESTRY_TTL_MS = 5 * 60 * 1000;
const STATUS_CACHE_TTL_S = 6 * 60 * 60; // KV expirationTtl for status results

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...extra,
    },
  });
}

// --- Opaque id tokens ---
// Real Drive ids never leave the Worker: listing/search responses carry
// AES-GCM-encrypted tokens (key derived from the refresh-token secret),
// and download/status/listing endpoints decrypt them server-side. Legacy
// raw ids are still accepted (ancestry-checked as before) so old links
// keep working.
let idKeyCache = null;
async function idKey(cfg) {
  if (idKeyCache && idKeyCache.src === cfg.refreshToken) return idKeyCache.key;
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode("xarchive-id-token:" + cfg.refreshToken));
  const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false,
    ["encrypt", "decrypt"]);
  idKeyCache = { src: cfg.refreshToken, key };
  return key;
}
function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function tokenizeId(cfg, id) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, await idKey(cfg), new TextEncoder().encode(id)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return "t." + b64url(out);
}
async function detokenizeId(cfg, raw) {
  if (!raw || !raw.startsWith("t.")) return raw; // legacy raw id
  try {
    let b64 = raw.slice(2).replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12) }, await idKey(cfg),
      bytes.slice(12));
    return new TextDecoder().decode(pt);
  } catch {
    return "";
  }
}

function config(env) {
  const root = (env.ROOT_FOLDER_ID || "").trim();
  if (
    !env.GOOGLE_CLIENT_ID ||
    !env.GOOGLE_CLIENT_SECRET ||
    !env.GOOGLE_REFRESH_TOKEN ||
    !root ||
    root === "REPLACE_WITH_ROOT_FOLDER_ID" ||
    !ID_RE.test(root)
  ) {
    return null;
  }
  return {
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    refreshToken: env.GOOGLE_REFRESH_TOKEN,
    rootId: root,
    title: (env.SITE_TITLE || "").trim() || "XArchive",
  };
}

// --- OAuth access token, cached in module scope until near expiry ---

let tokenCache = null; // { key, token, expiresAt }
let tokenInFlight = null;

async function accessToken(cfg) {
  const key = cfg.clientId + "\n" + cfg.refreshToken;
  if (tokenCache && tokenCache.key === key && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.token;
  }
  if (tokenInFlight && tokenInFlight.key === key) return tokenInFlight.promise;
  const promise = (async () => {
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: cfg.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) throw new Error("token exchange failed");
    const data = await res.json();
    if (!data.access_token) throw new Error("token exchange failed");
    tokenCache = {
      key,
      token: data.access_token,
      expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    };
    return data.access_token;
  })();
  tokenInFlight = { key, promise };
  try {
    return await promise;
  } finally {
    if (tokenInFlight && tokenInFlight.promise === promise) tokenInFlight = null;
  }
}

async function driveFetch(cfg, path, init = {}) {
  const token = await accessToken(cfg);
  return fetch(DRIVE_API + path, {
    ...init,
    headers: { authorization: "Bearer " + token, ...(init.headers || {}) },
    redirect: "manual",
  });
}

async function fileMeta(cfg, id) {
  const fields =
    "id,name,mimeType,size,modifiedTime,parents,trashed,driveId," +
    "capabilities(canDownload),contentRestrictions(readOnly,reason,type),shortcutDetails(targetId,targetMimeType)";
  const res = await driveFetch(
    cfg,
    "/files/" + encodeURIComponent(id) +
      "?fields=" + encodeURIComponent(fields) + "&supportsAllDrives=true",
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("drive metadata failed");
  return res.json();
}

// --- Ancestry: id must live under the root folder ---

const ancestryCache = new Map(); // rootId:id -> expiresAt (positive only)
function ancestryRemember(key) {
  if (ancestryCache.size > 5000) ancestryCache.clear();
  ancestryCache.set(key, Date.now() + ANCESTRY_TTL_MS);
}

async function isUnderRoot(cfg, id, meta) {
  if (id === cfg.rootId) return true;
  const cacheKey = cfg.rootId + ":" + id;
  const cached = ancestryCache.get(cacheKey);
  if (cached && Date.now() < cached) return true;

  // Breadth-first walk up parents, bounded and cycle-safe. A file can have
  // several parents; any path reaching the root is enough.
  const seen = new Set([id]);
  let frontier = meta ? [meta] : [await fileMeta(cfg, id)];
  if (!frontier[0]) return false;
  for (let depth = 0; depth < MAX_DEPTH && frontier.length; depth++) {
    const next = [];
    for (const node of frontier) {
      if (node.trashed) continue;
      // Root may be a Shared Drive id: everything in that drive is in scope.
      if (node.driveId && node.driveId === cfg.rootId) {
        ancestryRemember(cacheKey);
        return true;
      }
      for (const parent of node.parents || []) {
        if (parent === cfg.rootId) {
          ancestryRemember(cacheKey);
          return true;
        }
        if (!seen.has(parent)) {
          seen.add(parent);
          next.push(parent);
        }
      }
    }
    frontier = [];
    for (const parentId of next) {
      const parentMeta = await fileMeta(cfg, parentId);
      if (parentMeta) frontier.push(parentMeta);
    }
  }
  return false;
}

// Shared gate for file-scoped routes: meta + trash/folder checks + ancestry.
// Returns { meta } or { response } with the error to send.
async function gateFile(cfg, id, { allowFolder = false } = {}) {
  let meta;
  try {
    meta = await fileMeta(cfg, id);
  } catch {
    return { response: json({ error: "drive unavailable" }, 502) };
  }
  if (!meta || meta.trashed) return { response: json({ error: "not found" }, 404) };
  // Drive shortcuts point at another file; serve the target (ancestry is
  // checked on the target below, so a shortcut cannot escape the root).
  if (meta.mimeType === "application/vnd.google-apps.shortcut" && meta.shortcutDetails?.targetId) {
    try {
      const target = await fileMeta(cfg, meta.shortcutDetails.targetId);
      if (!target || target.trashed) return { response: json({ error: "not found" }, 404) };
      meta = { ...target, name: meta.name || target.name };
      id = target.id;
    } catch {
      return { response: json({ error: "drive unavailable" }, 502) };
    }
  }
  if (!allowFolder && meta.mimeType === FOLDER_MIME) {
    return { response: json({ error: "not a file" }, 400) };
  }
  let ok;
  try {
    ok = await isUnderRoot(cfg, id, meta);
  } catch {
    return { response: json({ error: "drive unavailable" }, 502) };
  }
  if (!ok) return { response: json({ error: "outside archive root" }, 403) };
  return { meta };
}

// --- Blocked (malware/spam) status ---
//
// Metadata signals alone are NOT reliable: for files Google blocks as
// malware/spam, contentRestrictions may be empty and capabilities.
// canDownload may stay true for the owner, yet alt=media downloads are
// refused with 403. So the status check combines metadata signals with a
// 1-byte download probe (acknowledgeAbuse=false): a 403 from Google means
// visitors cannot download the file. Results are KV-cached for 6 hours.

async function probeDownload(cfg, id) {
  let res;
  try {
    res = await driveFetch(
      cfg,
      "/files/" + encodeURIComponent(id) +
        "?alt=media&supportsAllDrives=true&acknowledgeAbuse=false",
      { headers: { range: "bytes=0-0" } },
    );
  } catch {
    return null; // unknown; do not mark blocked on network errors
  }
  if (res.ok || res.status === 206) {
    try { await res.body?.cancel(); } catch {}
    return { blocked: false, reason: null, can_download: true };
  }
  if (res.status === 403) {
    let reason = "blocked by Google";
    try {
      const data = await res.json();
      const msg = data?.error?.message || data?.error?.errors?.[0]?.reason || "";
      if (msg) reason = String(msg).slice(0, 200);
    } catch {}
    return { blocked: true, reason, can_download: false };
  }
  return null;
}

function blockedStatus(meta) {
  const restrictions = Array.isArray(meta.contentRestrictions)
    ? meta.contentRestrictions
    : [];
  const abuse = restrictions.find((r) =>
    /malware|spam|abuse|virus|phishing/i.test(String(r?.reason || "") + " " + String(r?.type || "")),
  );
  const canDownload = meta.capabilities?.canDownload !== false;
  if (abuse) {
    return { blocked: true, reason: String(abuse.reason || abuse.type || "blocked by Google"), can_download: canDownload };
  }
  if (!canDownload) {
    const other = restrictions.find((r) => r?.reason);
    return {
      blocked: true,
      reason: other ? String(other.reason) : "download disabled by Google",
      can_download: false,
    };
  }
  return { blocked: false, reason: null, can_download: true };
}

async function fileStatus(env, cfg, id) {
  if (!ID_RE.test(id)) return json({ error: "invalid id" }, 400);

  // KV cache first; the binding is optional and any KV failure just
  // degrades to an uncached live check.
  // Access gate first: a cached status must never outlive the file being
  // moved out of the root or trashed.
  const { meta, response } = await gateFile(cfg, id);
  if (response) return response;

  const kv = env.STATUS_CACHE || null;
  // v2: earlier cache entries were metadata-only and missed real blocks.
  const cacheKey = "status2:" + meta.id;
  if (kv) {
    try {
      const hit = await kv.get(cacheKey, "json");
      if (hit && typeof hit.blocked === "boolean") {
        return json({ ...hit, cached: true });
      }
    } catch {
      // fall through to live check
    }
  }

  let status = blockedStatus(meta);
  if (!status.blocked && !(meta.mimeType || "").startsWith("application/vnd.google-apps.")) {
    const probe = await probeDownload(cfg, meta.id);
    if (probe) status = probe;
  }
  const result = {
    id: await tokenizeId(cfg, meta.id),
    name: String(meta.name ?? ""),
    ...status,
    checked_at: new Date().toISOString(),
  };
  if (kv) {
    try {
      await kv.put(cacheKey, JSON.stringify(result), {
        expirationTtl: STATUS_CACHE_TTL_S,
      });
    } catch {
      // cache is best-effort only
    }
  }
  return json({ ...result, cached: false });
}

// Global name search across the whole Drive account, then ancestry-filtered
// so only items under the root are ever returned.
async function searchFiles(request, cfg) {
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
  if (q.length < 2) return json({ error: "query too short" }, 400);
  const escaped = q.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const params = new URLSearchParams({
    q: "name contains '" + escaped + "' and trashed = false",
    fields: "files(id,name,mimeType,size,modifiedTime,parents,shortcutDetails(targetId,targetMimeType))",
    pageSize: "100",
    orderBy: "folder,name",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });
  let data;
  try {
    const res = await driveFetch(cfg, "/files?" + params);
    if (!res.ok) return json({ error: "drive unavailable" }, 502);
    data = await res.json();
  } catch {
    return json({ error: "drive unavailable" }, 502);
  }
  const items = [];
  for (const f of data.files || []) {
    if (items.length >= 50) break;
    let ok = false;
    try { ok = await isUnderRoot(cfg, f.id, f); } catch { ok = false; }
    if (!ok) continue;
    const mime = f.shortcutDetails?.targetMimeType || String(f.mimeType ?? "");
    items.push({
      id: await tokenizeId(cfg, String(f.id ?? "")),
      name: String(f.name ?? ""),
      mime_type: mime,
      is_folder: mime === FOLDER_MIME,
      size: Number(f.size) || 0,
      modified_time: String(f.modifiedTime ?? ""),
    });
  }
  return json({ query: q, items, truncated: (data.files || []).length > items.length });
}

// Simple per-IP rate limit (isolate-local; a Cloudflare rate-limit rule in
// the dashboard is the stronger layer). Protects the Drive API quota.
const rateBuckets = new Map();
function rateLimited(request, path) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const limit = path.startsWith("/api/download") ? 60
    : path.endsWith("/status") ? 300 : 120;
  const now = Date.now();
  const key = ip + ":" + (path.startsWith("/api/download") ? "dl"
    : path.endsWith("/status") ? "st" : "api");
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start > 60_000) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(key, bucket);
    if (rateBuckets.size > 10000) rateBuckets.clear();
  }
  bucket.count++;
  return bucket.count > limit;
}

// --- Routes ---

function health(env, cfg) {
  return json({
    status: "ok",
    configured: Boolean(cfg),
    title: cfg ? cfg.title : (env.SITE_TITLE || "").trim() || "XArchive",
    root_configured: Boolean(
      (env.ROOT_FOLDER_ID || "").trim() &&
        env.ROOT_FOLDER_ID.trim() !== "REPLACE_WITH_ROOT_FOLDER_ID",
    ),
    status_cache: Boolean(env.STATUS_CACHE),
  });
}

async function listFolder(request, cfg) {
  // Short edge cache so repeat visits do not hit the Drive API every time.
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(new URL(request.url).origin + "/__list/" +
    encodeURIComponent(new URL(request.url).searchParams.get("folder_id") || cfg.rootId));
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {}
  }
  const res = await listFolderLive(request, cfg);
  if (cache && res.ok) {
    try {
      const stored = new Response(res.clone().body, res);
      stored.headers.set("cache-control", "public, max-age=60");
      await cache.put(cacheKey, stored);
    } catch {}
  }
  return res;
}

async function listFolderLive(request, cfg) {
  const url = new URL(request.url);
  const folderId = await detokenizeId(cfg, url.searchParams.get("folder_id") || "") || cfg.rootId;
  if (!ID_RE.test(folderId)) return json({ error: "invalid folder_id" }, 400);

  if (folderId !== cfg.rootId) {
    let meta;
    try {
      meta = await fileMeta(cfg, folderId);
    } catch {
      return json({ error: "drive unavailable" }, 502);
    }
    if (!meta) return json({ error: "not found" }, 404);
    if (meta.trashed) return json({ error: "not found" }, 404);
    if (meta.mimeType !== FOLDER_MIME) return json({ error: "not a folder" }, 400);
    let ok;
    try {
      ok = await isUnderRoot(cfg, folderId, meta);
    } catch {
      return json({ error: "drive unavailable" }, 502);
    }
    if (!ok) return json({ error: "outside archive root" }, 403);
  }

  const items = [];
  let pageToken = "";
  let truncated = false;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({
        q: "'" + folderId + "' in parents and trashed = false",
        fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime,shortcutDetails(targetId,targetMimeType))",
        pageSize: "1000",
        orderBy: "folder,name",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await driveFetch(cfg, "/files?" + params);
      if (!res.ok) return json({ error: "drive unavailable" }, 502);
      const data = await res.json();
      for (const f of data.files || []) {
        const targetMime = f.shortcutDetails?.targetMimeType || "";
        const mime = targetMime || String(f.mimeType ?? "");
        items.push({
          id: await tokenizeId(cfg, String(f.id ?? "")),
          name: String(f.name ?? ""),
          mime_type: mime,
          is_folder: mime === FOLDER_MIME,
          size: Number(f.size) || 0,
          modified_time: String(f.modifiedTime ?? ""),
        });
      }
      pageToken = data.nextPageToken || "";
      if (!pageToken) break;
      if (page === MAX_PAGES - 1) truncated = true;
    }
  } catch {
    return json({ error: "drive unavailable" }, 502);
  }
  return json({ folder_id: folderId === cfg.rootId ? "" : await tokenizeId(cfg, folderId), items, truncated });
}

function contentDisposition(name) {
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  return (
    'attachment; filename="' + fallback + "\"; filename*=UTF-8''" +
    encodeURIComponent(name).replace(/['()*]/g, (c) =>
      "%" + c.charCodeAt(0).toString(16).toUpperCase())
  );
}

async function downloadFile(request, cfg, id, inline = false) {
  if (!id) return json({ error: "missing id" }, 400);
  if (!ID_RE.test(id)) return json({ error: "invalid id" }, 400);

  const { meta, response } = await gateFile(cfg, id);
  if (response) {
    // Keep the friendlier folder message for downloads.
    if (response.status === 400) {
      return json({ error: "folders cannot be downloaded" }, 400);
    }
    return response;
  }
  if ((meta.mimeType || "").startsWith("application/vnd.google-apps.")) {
    return json(
      { error: "Google Docs/Sheets/Slides files cannot be downloaded directly; export them in Drive first" },
      400,
    );
  }
  const status = blockedStatus(meta);
  if (status.blocked) {
    return json(
      { error: "file is blocked by Google and cannot be downloaded", blocked: true, reason: status.reason },
      403,
    );
  }

  if (request.method === "HEAD") {
    const out = new Headers(SECURITY_HEADERS);
    out.set("cache-control", "private, no-store");
    out.set("content-disposition",
      (inline ? "inline" : "attachment") + '; filename="' +
      (meta.name || "download").replace(/["\\]/g, "_") + '"');
    if (meta.size) out.set("content-length", String(meta.size));
    out.set("accept-ranges", "bytes");
    out.set("content-type", meta.mimeType || "application/octet-stream");
    return new Response(null, { status: 200, headers: out });
  }

  const headers = {};
  const range = request.headers.get("range");
  if (range) headers.range = range;
  const ifRange = request.headers.get("if-range");
  if (ifRange) headers["if-range"] = ifRange;

  let res;
  try {
    res = await driveFetch(
      cfg,
      "/files/" + encodeURIComponent(meta.id) + "?alt=media&supportsAllDrives=true",
      { headers },
    );
  } catch {
    return json({ error: "drive unavailable" }, 502);
  }
  if (!res.ok && res.status !== 206) {
    if (res.status === 416) {
      const out = new Headers(SECURITY_HEADERS);
      const cr = res.headers.get("content-range");
      if (cr) out.set("content-range", cr);
      return new Response(null, { status: 416, headers: out });
    }
    if (res.status === 403) {
      // Google refuses abusive files at download time even when metadata
      // looks clean; surface that as blocked instead of a generic 502.
      let reason = "blocked by Google";
      try {
        const data = await res.json();
        const msg = data?.error?.message || data?.error?.errors?.[0]?.reason || "";
        if (msg) reason = String(msg).slice(0, 200);
      } catch {}
      return json(
        { error: "file is blocked by Google and cannot be downloaded", blocked: true, reason },
        403,
      );
    }
    // Never relay other Google error bodies; they may carry internals.
    return json({ error: "drive unavailable" }, 502);
  }
  const out = new Headers(SECURITY_HEADERS);
  out.set("cache-control", "private, no-store");
  out.set("content-disposition", inline
    ? "inline; filename=\"" + (meta.name || "download").replace(/["\\]/g, "_") + "\""
    : contentDisposition(meta.name || "download"));
  for (const h of ["content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("content-type", res.headers.get("content-type") || meta.mimeType || "application/octet-stream");
  return new Response(res.body, { status: res.status, headers: out });
}

export const __test = {
  resetCaches() {
    tokenCache = null;
    tokenInFlight = null;
    ancestryCache.clear();
  },
};

export default {
  async fetch(request, env) {
    env = env || {};
    const url = new URL(request.url);
    const path = url.pathname;

    // Everything outside /api/* (and /healthz) is the static frontend,
    // served by Workers Assets. With run_worker_first set in wrangler.toml
    // those paths normally never reach this code; delegating here keeps
    // local dev and tests working the same way.
    if (!path.startsWith("/api/") && path !== "/healthz") {
      if (!env.ASSETS) return json({ error: "frontend assets are not configured" }, 503);
      const assetRes = await env.ASSETS.fetch(request);
      const type = assetRes.headers.get("content-type") || "";
      if (!type.includes("text/html")) return assetRes;
      // The HTML shell gets the same security headers as the API, plus a
      // CSP that only allows this origin (inline script/style included).
      const headers = new Headers(assetRes.headers);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
      headers.set("content-security-policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; " +
        "img-src 'self' data:; media-src 'self'; font-src 'self'; " +
        "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
        "form-action 'none'");
      // og:image must be absolute for some scrapers; build it from the
      // request origin so no personal domain is baked into the repo.
      const html = (await assetRes.text()).replace(
        'content="/og.png"', 'content="' + url.origin + '/og.png"');
      headers.delete("content-length");
      return new Response(html, { status: assetRes.status, headers });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "method not allowed" }, 405, { allow: "GET, HEAD" });
    }
    const cfg = config(env);

    if (path === "/healthz" || path === "/api/health") return health(env, cfg);
    if (!cfg) return json({ error: "viewer is not configured" }, 503);

    // /api/files is the primary listing route (xinu-archive parity);
    // /api/list stays as a compatibility alias.
    if (rateLimited(request, path)) {
      return json({ error: "too many requests" }, 429, { "retry-after": "60" });
    }
    if (path === "/api/files" || path === "/api/list") return listFolder(request, cfg);
    if (path === "/api/search") return searchFiles(request, cfg);

    const safeId = (raw) => {
      try { return decodeURIComponent(raw); } catch { return ""; }
    };
    let m = path.match(/^\/api\/files\/([^/]+)\/status$/);
    if (m) return fileStatus(env, cfg, await detokenizeId(cfg, safeId(m[1])));

    // /api/download/:id primary; /api/download?id= alias. ?inline=1 serves
    // the file inline for in-page preview instead of as an attachment.
    const inline = url.searchParams.get("inline") === "1";
    m = path.match(/^\/api\/download\/([^/]+)$/);
    if (m) return downloadFile(request, cfg, await detokenizeId(cfg, safeId(m[1])), inline);
    if (path === "/api/download") {
      return downloadFile(request, cfg, await detokenizeId(cfg, url.searchParams.get("id") || ""), inline);
    }

    return json({ error: "not found" }, 404);
  },
};
