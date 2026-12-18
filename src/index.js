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
const ANCESTRY_TTL_MS = 60 * 1000;
const META_TTL_MS = 60 * 1000;
const LIST_CACHE_TTL_S = 30;
const STATUS_CACHE_TTL_S = 6 * 60 * 60; // KV expirationTtl for status results
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";
// Google-native types that can be exported to a downloadable format.
const EXPORT_FORMATS = {
  "application/vnd.google-apps.document": { mime: "application/pdf", ext: ".pdf" },
  "application/vnd.google-apps.spreadsheet": {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ext: ".xlsx",
  },
  "application/vnd.google-apps.presentation": { mime: "application/pdf", ext: ".pdf" },
  "application/vnd.google-apps.drawing": { mime: "image/png", ext: ".png" },
};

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

// Run async fn over items with bounded concurrency, preserving order.
async function parallelMap(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// --- Opaque id tokens ---
// Real Drive ids never leave the Worker: listing/search responses carry
// AES-GCM-encrypted tokens (key derived from the refresh-token secret),
// and download/status/listing endpoints decrypt them server-side. Legacy
// raw ids are still accepted (ancestry-checked as before) so old links
// keep working.
let idKeyCache = null;
async function idKey(cfg) {
  if (idKeyCache && idKeyCache.src === cfg.tokenSecret) return idKeyCache.key;
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode("xarchive-id-token:" + cfg.tokenSecret));
  const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false,
    ["encrypt", "decrypt"]);
  idKeyCache = { src: cfg.tokenSecret, key };
  return key;
}
function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function tokenizeId(cfg, id) {
  // Deterministic IV (derived from the secret + id) so the same file always
  // gets the same token: deep-links and copy-links stay stable, the edge
  // listing cache can key on the token, and the frontend status cache hits
  // across navigations. The token stays opaque; only equality is visible.
  const ivDigest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode("xarchive-id-iv:" + cfg.tokenSecret + ":" + id));
  const iv = new Uint8Array(ivDigest).slice(0, 12);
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
    // Optional: set ID_TOKEN_SECRET to decouple link tokens/codes from the
    // refresh token. Changing it changes new tokens/codes; old short codes
    // keep resolving through their KV mapping.
    tokenSecret: env.ID_TOKEN_SECRET || env.GOOGLE_REFRESH_TOKEN,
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
      signal: AbortSignal.timeout(10_000),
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
  const { timeoutMs, ...rest } = init;
  const attempt = async () => {
    const token = await accessToken(cfg);
    return fetch(DRIVE_API + path, {
      ...rest,
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      headers: { authorization: "Bearer " + token, ...(rest.headers || {}) },
      redirect: "manual",
    });
  };
  let res = await attempt();
  if (res.status === 401) {
    // Access token revoked/expired early: drop the cached token and retry
    // once with a fresh one instead of failing until the cache expires.
    try { await res.body?.cancel(); } catch {}
    tokenCache = null;
    res = await attempt();
  }
  return res;
}

const metaCache = new Map(); // id -> { meta, expiresAt } (positive only)
async function fileMeta(cfg, id) {
  const hit = metaCache.get(id);
  if (hit && Date.now() < hit.expiresAt) return hit.meta;
  const fields =
    "id,name,mimeType,size,modifiedTime,parents,trashed,driveId,md5Checksum,thumbnailLink," +
    "capabilities(canDownload),contentRestrictions(readOnly,reason,type),shortcutDetails(targetId,targetMimeType)";
  const res = await driveFetch(
    cfg,
    "/files/" + encodeURIComponent(id) +
      "?fields=" + encodeURIComponent(fields) + "&supportsAllDrives=true",
    { timeoutMs: 15_000 },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("drive metadata failed");
  const meta = await res.json();
  if (metaCache.size > 5000) metaCache.clear();
  metaCache.set(id, { meta, expiresAt: Date.now() + META_TTL_MS });
  return meta;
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
    const metas = await Promise.all(next.map((pid) => fileMeta(cfg, pid)));
    frontier = metas.filter(Boolean);
  }
  return false;
}

// Folder chain from just under the root down to `meta`'s parent folder
// (or to meta itself when it is a folder and includeSelf). Returns
// [{id, name}, ...] or null when no path to the root exists. Used to show
// where a search result lives and to rebuild its breadcrumb.
async function pathToRoot(cfg, meta, includeSelf = false) {
  const start = includeSelf && meta.mimeType === FOLDER_MIME
    ? [{ id: meta.id, name: meta.name || "" }]
    : [];
  if (meta.id === cfg.rootId) return start;
  const seen = new Set([meta.id]);
  async function walk(parents, suffix, depth) {
    if (depth > MAX_DEPTH) return null;
    for (const parentId of parents || []) {
      if (parentId === cfg.rootId) return suffix;
      if (seen.has(parentId)) continue;
      seen.add(parentId);
      const parent = await fileMeta(cfg, parentId);
      if (!parent || parent.trashed) continue;
      if (parent.driveId && parent.driveId === cfg.rootId) {
        return [{ id: parent.id, name: parent.name || "" }, ...suffix];
      }
      const found = await walk(
        parent.parents,
        [{ id: parent.id, name: parent.name || "" }, ...suffix],
        depth + 1,
      );
      if (found) return found;
    }
    return null;
  }
  return walk(meta.parents, start, 0);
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
  if (meta.mimeType === SHORTCUT_MIME && meta.shortcutDetails?.targetId) {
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
  // Same 404 as a missing file: do not confirm that an id exists outside
  // the archive root.
  if (!ok) return { response: json({ error: "not found" }, 404) };
  return { meta, id };
}

// --- Blocked (malware/spam) status ---
//
// Metadata signals alone are NOT reliable: for files Google blocks as
// malware/spam, contentRestrictions may be empty and capabilities.
// canDownload may stay true for the owner, yet alt=media downloads are
// refused with 403. So the status check combines metadata signals with a
// 1-byte download probe (acknowledgeAbuse=false): a 403 from Google means
// visitors cannot download the file. Results are KV-cached for 6 hours.

// A 403 from Google is not always an abuse block: download quota and rate
// limits also return 403. Those must not be labelled "blocked" (and never
// cached as such) — the file is fine, it is just temporarily unavailable.
async function classify403(res) {
  let reason = "", message = "";
  try {
    const data = await res.json();
    reason = String(data?.error?.errors?.[0]?.reason || "");
    message = String(data?.error?.message || "");
  } catch {}
  if (/quota|ratelimit|dailyLimit|userRateLimit/i.test(reason) ||
      /quota|rate limit|too many/i.test(message)) {
    return {
      blocked: false, unavailable: true, can_download: false,
      reason: "Google download quota/rate limit reached; try again later",
    };
  }
  return {
    blocked: true, can_download: false,
    reason: (message || reason || "blocked by Google").slice(0, 200),
  };
}

async function probeDownload(cfg, id) {
  let res;
  try {
    res = await driveFetch(
      cfg,
      "/files/" + encodeURIComponent(id) +
        "?alt=media&supportsAllDrives=true&acknowledgeAbuse=false",
      { headers: { range: "bytes=0-0" }, timeoutMs: 15_000 },
    );
  } catch {
    return null; // unknown; do not mark blocked on network errors
  }
  if (res.ok || res.status === 206) {
    try { await res.body?.cancel(); } catch {}
    return { blocked: false, reason: null, can_download: true };
  }
  if (res.status === 403) return classify403(res);
  if (res.status === 429) {
    return {
      blocked: false, unavailable: true, can_download: false,
      reason: "Google rate limit reached; try again later",
    };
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

const statusMemCache = new Map(); // meta.id -> { result, expiresAt }
// Status for one file. Returns { result } or { response } (gate error).
async function statusFor(env, cfg, id) {
  if (!ID_RE.test(id)) return { response: json({ error: "invalid id" }, 400) };
  // Access gate first: a cached status must never outlive the file being
  // moved out of the root or trashed.
  const { meta, response } = await gateFile(cfg, id);
  if (response) return { response };

  const mem = statusMemCache.get(meta.id);
  if (mem && Date.now() < mem.expiresAt) {
    return { result: { ...mem.result, cached: true } };
  }
  const kv = env.STATUS_CACHE || null;
  // v2: earlier cache entries were metadata-only and missed real blocks.
  const cacheKey = "status2:" + meta.id;
  if (kv) {
    try {
      const hit = await kv.get(cacheKey, "json");
      if (hit && typeof hit.blocked === "boolean") {
        if (statusMemCache.size > 5000) statusMemCache.clear();
        statusMemCache.set(meta.id, {
          result: hit, expiresAt: Date.now() + 5 * 60 * 1000,
        });
        return { result: { ...hit, cached: true } };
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
  // Never cache a temporary quota/rate-limit state as if it were a verdict.
  if (!status.unavailable) {
    if (statusMemCache.size > 5000) statusMemCache.clear();
    statusMemCache.set(meta.id, {
      result, expiresAt: Date.now() + 5 * 60 * 1000,
    });
  }
  if (kv && !status.unavailable) {
    try {
      await kv.put(cacheKey, JSON.stringify(result), {
        expirationTtl: STATUS_CACHE_TTL_S,
      });
    } catch {
      // cache is best-effort only
    }
  }
  return { result: { ...result, cached: false } };
}

async function fileStatus(env, cfg, id) {
  const { result, response } = await statusFor(env, cfg, id);
  return response || json(result);
}

// Batch status: GET /api/status?ids=t.aaa,t.bbb,... (max 100) so a folder
// page costs a handful of requests instead of one per file.
async function batchStatus(request, env, cfg) {
  const url = new URL(request.url);
  const raw = (url.searchParams.get("ids") || "").split(",").filter(Boolean);
  if (!raw.length || raw.length > 100) {
    return json({ error: "ids must list 1-100 files" }, 400);
  }
  const results = {};
  let idx = 0;
  async function worker() {
    while (idx < raw.length) {
      const token = raw[idx++];
      const id = await detokenizeId(cfg, token);
      const { result, response } = id
        ? await statusFor(env, cfg, id)
        : { response: json({ error: "invalid id" }, 400) };
      results[token] = response
        ? { blocked: false, unavailable: true, reason: "status unavailable" }
        : {
            blocked: result.blocked,
            reason: result.reason,
            can_download: result.can_download,
            ...(result.unavailable ? { unavailable: true } : {}),
          };
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, raw.length) }, worker));
  return json({ results });
}

// --- Short folder codes ---
// Deep-link hashes used to carry the whole breadcrumb stack of long tokens,
// growing with every subfolder. Now each folder gets a fixed 10-character
// code (deterministic HMAC of its id) mapped to the real id in KV, so the
// URL is the same short length at any depth: /#aB3xK9pQ2m
const CODE_RE = /^[A-Za-z0-9_-]{10}$/;
async function folderCode(cfg, id) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode("xarchive-folder-code:" + cfg.tokenSecret + ":" + id));
  return b64url(new Uint8Array(digest)).slice(0, 10);
}
const codeKnown = new Set(); // ids whose KV mapping this isolate verified
async function ensureFolderCode(env, cfg, id) {
  const kv = env.STATUS_CACHE || null;
  if (!kv || !id) return null;
  try {
    const code = await folderCode(cfg, id);
    if (codeKnown.has(id)) return code;
    const existing = await kv.get("link:" + code);
    if (existing === id) {
      if (codeKnown.size > 10000) codeKnown.clear();
      codeKnown.add(id);
      return code;
    }
    if (existing) return null; // 60-bit collision: fall back to long token
    await kv.put("link:" + code, id);
    if (codeKnown.size > 10000) codeKnown.clear();
    codeKnown.add(id);
    return code;
  } catch {
    return null;
  }
}
async function resolveFolderCode(env, code) {
  const kv = env.STATUS_CACHE || null;
  if (!kv || !CODE_RE.test(code)) return "";
  try {
    return (await kv.get("link:" + code)) || "";
  } catch {
    return "";
  }
}
// folder_id parameter forms: "" (root), t.* token, f.<code>, legacy raw id.
async function resolveFolderParam(env, cfg, raw) {
  if (!raw) return cfg.rootId;
  if (raw.startsWith("f.")) return resolveFolderCode(env, raw.slice(2));
  return detokenizeId(cfg, raw);
}
async function resolveIdParam(env, cfg, raw) {
  if (raw && raw.startsWith("f.")) return resolveFolderCode(env, raw.slice(2));
  return detokenizeId(cfg, raw || "");
}

// Normalize one Drive entry for listing/search responses. Shortcuts report
// their target's type/size (fetched only when a shortcut is present).
// Child count for folder badges, KV-cached 5 minutes per folder.
async function childCount(env, cfg, folderId) {
  const kv = env.STATUS_CACHE;
  const key = "count:" + folderId;
  if (kv) {
    try {
      const hit = await kv.get(key);
      if (hit !== null && hit !== undefined) return Number(hit);
    } catch {}
  }
  let count = 0;
  let pageToken = "";
  for (let page = 0; page < 5; page++) {
    const params = new URLSearchParams({
      q: "'" + folderId + "' in parents and trashed = false",
      fields: "nextPageToken,files(id)",
      pageSize: "1000",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await driveFetch(cfg, "/files?" + params, { timeoutMs: 15_000 });
    if (!res.ok) return null;
    const data = await res.json();
    count += (data.files || []).length;
    pageToken = data.nextPageToken || "";
    if (!pageToken) break;
  }
  if (kv) {
    try { await kv.put(key, String(count), { expirationTtl: 300 }); } catch {}
  }
  return count;
}

async function normalizeItem(env, cfg, f) {
  let mime = String(f.mimeType ?? "");
  let size = Number(f.size) || 0;
  let modified = String(f.modifiedTime ?? "");
  let md5 = f.md5Checksum ? String(f.md5Checksum) : null;
  let hasThumb = Boolean(f.thumbnailLink);
  if (mime === SHORTCUT_MIME && f.shortcutDetails?.targetId) {
    mime = f.shortcutDetails.targetMimeType || mime;
    try {
      const target = await fileMeta(cfg, f.shortcutDetails.targetId);
      if (target) {
        mime = target.mimeType || mime;
        size = Number(target.size) || 0;
        modified = String(target.modifiedTime ?? modified);
        md5 = target.md5Checksum ? String(target.md5Checksum) : null;
        hasThumb = Boolean(target.thumbnailLink);
      }
    } catch {}
  }
  const isFolder = mime === FOLDER_MIME;
  // Known blocked verdict from KV, so the badge renders with the
  // listing instead of popping in after the status batch returns.
  let blocked = false, blocked_reason = null;
  if (!isFolder && env.STATUS_CACHE) {
    try {
      const hit = await env.STATUS_CACHE.get("status2:" + String(f.id ?? ""), "json");
      if (hit && hit.blocked === true) {
        blocked = true;
        blocked_reason = hit.reason ? String(hit.reason) : "blocked";
      }
    } catch {}
  }
  let child_count = null;
  if (isFolder) {
    const targetId = (String(f.mimeType ?? "") === SHORTCUT_MIME &&
      f.shortcutDetails?.targetId) ? f.shortcutDetails.targetId : String(f.id ?? "");
    try { child_count = await childCount(env, cfg, targetId); } catch {}
  }
  return {
    id: await tokenizeId(cfg, String(f.id ?? "")),
    // Fixed-length stable code: folder deep-links and /d/<code> downloads
    // (null without KV). Deterministic per Drive id, mapped in KV, so a
    // saved link keeps working across visits and deploys.
    code: await ensureFolderCode(env, cfg, String(f.id ?? "")),
    name: String(f.name ?? ""),
    mime_type: mime,
    is_folder: isFolder,
    is_native: mime.startsWith("application/vnd.google-apps.") && mime !== FOLDER_MIME,
    size,
    modified_time: modified,
    md5,
    has_thumb: hasThumb,
    child_count,
    blocked,
    blocked_reason,
  };
}

// Global name search across the whole Drive account, then ancestry-filtered
// so only items under the root are ever returned. Pages through candidates
// (matches outside the root must not crowd out matches inside it), reports
// each result's folder path, supports offset pagination and an ext:<ext>
// filter in the query (e.g. "office ext:iso").
async function searchFiles(request, env, cfg) {
  const url = new URL(request.url);
  let q = (url.searchParams.get("q") || "").trim().slice(0, 100);
  const offset = Math.min(500, Math.max(0,
    parseInt(url.searchParams.get("offset") || "0", 10) || 0));
  let ext = "";
  const extMatch = q.match(/(?:^|\s)ext:([a-z0-9]{1,10})(?=\s|$)/i);
  if (extMatch) {
    ext = extMatch[1].toLowerCase();
    q = q.replace(extMatch[0], " ").trim();
  }
  if (q.length < 2 && !ext) return json({ error: "query too short" }, 400);
  const escaped = q.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const driveQ = (q.length >= 2 ? "name contains '" + escaped + "' and " : "") +
    "trashed = false";
  const items = [];
  let matched = 0;
  let pageToken = "";
  let truncated = false;
  try {
    for (let page = 0; page < 5 && items.length < 50; page++) {
      const params = new URLSearchParams({
        q: driveQ,
        fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime,parents,trashed,driveId,md5Checksum,thumbnailLink,shortcutDetails(targetId,targetMimeType))",
        pageSize: "1000",
        orderBy: "folder,name",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await driveFetch(cfg, "/files?" + params, { timeoutMs: 20_000 });
      if (!res.ok) return json({ error: "drive unavailable" }, 502);
      const data = await res.json();
      let candidates = data.files || [];
      if (ext) {
        candidates = candidates.filter((f) =>
          String(f.name || "").toLowerCase().endsWith("." + ext));
      }
      for (let i = 0; i < candidates.length && items.length < 50; i += 40) {
        const batch = candidates.slice(i, i + 40);
        const checks = await Promise.all(batch.map(async (f) => {
          try { return await isUnderRoot(cfg, f.id, f); } catch { return false; }
        }));
        const hits = batch.filter((_, j) => checks[j]);
        const take = [];
        for (const f of hits) {
          if (matched++ < offset) continue;
          if (take.length < 50 - items.length) take.push(f);
          else truncated = true;
        }
        const built = await parallelMap(take, 20, async (f) => {
          const item = await normalizeItem(env, cfg, f);
          let path = [];
          try {
            path = (await pathToRoot(cfg, f, item.is_folder)) || [];
          } catch {}
          item.path = path.map((p) => p.name).join("/");
          item.path_stack = await Promise.all(path.map(async (p) => ({
            id: await tokenizeId(cfg, p.id),
            code: await ensureFolderCode(env, cfg, p.id),
            name: p.name,
          })));
          return item;
        });
        items.push(...built);
        if (items.length >= 50 && i + 40 < candidates.length) truncated = true;
      }
      pageToken = data.nextPageToken || "";
      if (!pageToken) break;
      if (items.length >= 50 || page === 4) truncated = true;
    }
  } catch {
    return json({ error: "drive unavailable" }, 502);
  }
  return json({
    query: q,
    ext: ext || null,
    offset,
    next_offset: truncated ? offset + items.length : null,
    items,
    truncated,
  });
}

// Simple per-IP rate limit (isolate-local; a Cloudflare rate-limit rule in
// the dashboard is the stronger layer). Protects the Drive API quota.
const rateBuckets = new Map();
function rateLimited(request, path) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  // Generous per-IP ceilings: download managers open many parallel Range
  // connections, video preview seeks a lot, and friends may share one NAT.
  // Search stays tighter because each query fans out to many Drive calls.
  const kind = path.startsWith("/api/download") || path.startsWith("/d/") ? "dl"
    : path === "/api/status" || path.endsWith("/status") ? "st"
    : path === "/api/search" ? "search" : "api";
  const limit = { dl: 600, st: 600, search: 60, api: 240 }[kind];
  const now = Date.now();
  const key = ip + ":" + kind;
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

async function listFolder(request, env, cfg) {
  // Short edge cache so repeat visits do not hit the Drive API every time.
  // Keyed by the deterministic folder token, so legacy raw ids and tokens
  // for the same folder share one entry.
  const url = new URL(request.url);
  const raw = url.searchParams.get("folder_id") || "";
  const folderId = await resolveFolderParam(env, cfg, raw);
  const cache = typeof caches !== "undefined" ? caches.default : null;
  let cacheKey = null;
  if (cache && folderId && ID_RE.test(folderId)) {
    cacheKey = new Request(url.origin + "/__list/v4/" +
      encodeURIComponent(await tokenizeId(cfg, folderId)));
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {}
  }
  const res = await listFolderLive(request, env, cfg);
  if (cache && cacheKey && res.ok) {
    try {
      const stored = new Response(res.clone().body, res);
      stored.headers.set("cache-control", "public, max-age=" + LIST_CACHE_TTL_S);
      await cache.put(cacheKey, stored);
    } catch {}
  }
  return res;
}

async function listFolderLive(request, env, cfg) {
  const url = new URL(request.url);
  const raw = url.searchParams.get("folder_id") || "";
  // An explicitly given but undecodable/invalid id is an error, never a
  // silent fallback to the root listing.
  let folderId = await resolveFolderParam(env, cfg, raw);
  if (!folderId || !ID_RE.test(folderId)) {
    return json({ error: "invalid folder_id" }, 400);
  }

  let folderMeta = null;
  if (folderId !== cfg.rootId) {
    let meta;
    try {
      meta = await fileMeta(cfg, folderId);
    } catch {
      return json({ error: "drive unavailable" }, 502);
    }
    if (!meta || meta.trashed) return json({ error: "not found" }, 404);
    // A shortcut to a folder lists the target folder.
    if (meta.mimeType === SHORTCUT_MIME && meta.shortcutDetails?.targetId) {
      try {
        const target = await fileMeta(cfg, meta.shortcutDetails.targetId);
        if (!target || target.trashed) return json({ error: "not found" }, 404);
        meta = target;
        folderId = target.id;
      } catch {
        return json({ error: "drive unavailable" }, 502);
      }
    }
    if (meta.mimeType !== FOLDER_MIME) return json({ error: "not a folder" }, 400);
    let ok;
    try {
      ok = await isUnderRoot(cfg, folderId, meta);
    } catch {
      return json({ error: "drive unavailable" }, 502);
    }
    if (!ok) return json({ error: "not found" }, 404);
    folderMeta = meta;
  }

  const items = [];
  let pageToken = "";
  let truncated = false;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({
        q: "'" + folderId + "' in parents and trashed = false",
        fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum,thumbnailLink,shortcutDetails(targetId,targetMimeType))",
        pageSize: "1000",
        orderBy: "folder,name",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await driveFetch(cfg, "/files?" + params, { timeoutMs: 20_000 });
      if (!res.ok) return json({ error: "drive unavailable" }, 502);
      const data = await res.json();
      items.push(...await parallelMap(data.files || [], 20,
        (f) => normalizeItem(env, cfg, f)));
      pageToken = data.nextPageToken || "";
      if (!pageToken) break;
      if (page === MAX_PAGES - 1) truncated = true;
    }
  } catch {
    return json({ error: "drive unavailable" }, 502);
  }
  // Breadcrumb for the current folder, so a short-code deep-link (which
  // carries no names) still renders the full Root / A / B trail.
  let pathStack = [];
  if (folderMeta) {
    try {
      const path = (await pathToRoot(cfg, folderMeta, true)) || [];
      pathStack = await Promise.all(path.map(async (p) => ({
        id: await tokenizeId(cfg, p.id),
        code: await ensureFolderCode(env, cfg, p.id),
        name: p.name,
      })));
    } catch {}
  }
  return json({
    folder_id: folderId === cfg.rootId ? "" : await tokenizeId(cfg, folderId),
    code: folderId === cfg.rootId ? null : await ensureFolderCode(env, cfg, folderId),
    path_stack: pathStack,
    items,
    truncated,
  });
}

function contentDisposition(name, disposition = "attachment") {
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  return (
    disposition + '; filename="' + fallback + "\"; filename*=UTF-8''" +
    encodeURIComponent(name).replace(/['()*]/g, (c) =>
      "%" + c.charCodeAt(0).toString(16).toUpperCase())
  );
}

// Only these types may be served inline (preview); anything else requested
// inline falls back to attachment so an uploaded HTML/SVG file can never
// run script on this origin. The sandbox CSP below is the second layer.
function inlineAllowed(mime) {
  const m = (mime || "").toLowerCase();
  if (/^(image|video|audio)\//.test(m)) return true;
  if (m === "application/pdf") return true;
  // Plain-text family for in-page preview; text/html is never inline.
  if (m.startsWith("text/") && m !== "text/html") return true;
  return m === "application/json" || m === "application/xml" ||
    m === "application/yaml" || m === "application/x-yaml";
}

// Proxy Drive's thumbnail for image files so the listing can show a small
// preview without downloading the full file or leaking the Google URL.
async function thumbnailFile(env, cfg, id) {
  if (!id || !ID_RE.test(id)) return json({ error: "invalid id" }, 400);
  const { meta, response } = await gateFile(cfg, id);
  if (response) return response;
  const link = meta.thumbnailLink || "";
  let host = "";
  try { host = new URL(link).hostname; } catch {}
  if (!link || !/(^|\.)googleusercontent\.com$/.test(host)) {
    return json({ error: "no thumbnail" }, 404);
  }
  let res;
  try {
    const token = await accessToken(cfg);
    res = await fetch(link, {
      headers: { authorization: "Bearer " + token },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return json({ error: "drive unavailable" }, 502);
  }
  if (!res.ok) return json({ error: "no thumbnail" }, 404);
  const out = new Headers(SECURITY_HEADERS);
  out.set("cache-control", "private, max-age=3600");
  out.set("content-security-policy", "default-src 'none'; sandbox");
  out.set("content-type", res.headers.get("content-type") || "image/jpeg");
  return new Response(res.body, { status: 200, headers: out });
}

async function downloadFile(request, env, cfg, id, inline = false) {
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
  // Google-native files download via export (Docs/Slides -> PDF,
  // Sheets -> XLSX, Drawings -> PNG); other native types cannot export.
  const isNative = (meta.mimeType || "").startsWith("application/vnd.google-apps.");
  const exportFmt = isNative ? EXPORT_FORMATS[meta.mimeType] : null;
  if (isNative && !exportFmt) {
    return json(
      { error: "this Google file type cannot be exported for download" },
      400,
    );
  }
  const downloadName = exportFmt
    ? (meta.name || "download") + exportFmt.ext
    : (meta.name || "download");
  const servedMime = exportFmt ? exportFmt.mime : (meta.mimeType || "application/octet-stream");
  const serveInline = inline && inlineAllowed(servedMime);

  // Full status (metadata + probe, KV-cached) so HEAD and GET agree with
  // the badge the visitor saw, including probe-only abuse blocks.
  const { result: status } = await statusFor(env, cfg, meta.id);
  if (status?.blocked) {
    return json(
      { error: "file is blocked by Google and cannot be downloaded", blocked: true, reason: status.reason },
      403,
    );
  }
  if (status?.unavailable) {
    return json({ error: status.reason, unavailable: true }, 503);
  }

  if (request.method === "HEAD") {
    const out = new Headers(SECURITY_HEADERS);
    out.set("cache-control", "private, no-store");
    out.set("content-security-policy", serveInline && servedMime === "application/pdf"
      ? "default-src 'none'"
      : "default-src 'none'; sandbox");
    out.set("content-disposition",
      contentDisposition(downloadName, serveInline ? "inline" : "attachment"));
    if (!exportFmt && meta.size) out.set("content-length", String(meta.size));
    if (!exportFmt) out.set("accept-ranges", "bytes");
    out.set("content-type", servedMime);
    return new Response(null, { status: 200, headers: out });
  }

  const headers = {};
  if (!exportFmt) {
    const range = request.headers.get("range");
    if (range) headers.range = range;
    const ifRange = request.headers.get("if-range");
    if (ifRange) headers["if-range"] = ifRange;
  }

  let res;
  try {
    res = await driveFetch(
      cfg,
      exportFmt
        ? "/files/" + encodeURIComponent(meta.id) +
          "/export?mimeType=" + encodeURIComponent(exportFmt.mime) +
          "&supportsAllDrives=true"
        : "/files/" + encodeURIComponent(meta.id) +
          "?alt=media&supportsAllDrives=true&acknowledgeAbuse=false",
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
      // Quota/rate-limit 403s are temporary unavailability, not a block.
      const verdict = await classify403(res);
      if (verdict.unavailable) {
        return json({ error: verdict.reason, unavailable: true }, 503);
      }
      return json(
        { error: "file is blocked by Google and cannot be downloaded", blocked: true, reason: verdict.reason },
        403,
      );
    }
    if (res.status === 429) {
      return json(
        { error: "Google rate limit reached; try again later", unavailable: true },
        503,
      );
    }
    // Never relay other Google error bodies; they may carry internals.
    return json({ error: "drive unavailable" }, 502);
  }
  const out = new Headers(SECURITY_HEADERS);
  out.set("cache-control", "private, no-store");
  // Served files must never execute script on this origin, inline or not.
  // (Inline PDF omits sandbox: it breaks some built-in PDF viewers, and
  // the viewer itself runs isolated from this origin.)
  out.set("content-security-policy", serveInline && servedMime === "application/pdf"
    ? "default-src 'none'"
    : "default-src 'none'; sandbox");
  out.set("content-disposition",
    contentDisposition(downloadName, serveInline ? "inline" : "attachment"));
  for (const h of ["content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("content-type", exportFmt
    ? exportFmt.mime
    : (res.headers.get("content-type") || meta.mimeType || "application/octet-stream"));
  return new Response(res.body, { status: res.status, headers: out });
}

export const __test = {
  resetCaches() {
    tokenCache = null;
    tokenInFlight = null;
    idKeyCache = null;
    ancestryCache.clear();
    metaCache.clear();
    statusMemCache.clear();
    codeKnown.clear();
    rateBuckets.clear();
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
    if (!path.startsWith("/api/") && path !== "/healthz" && !/^\/d\/[A-Za-z0-9_-]{10}$/.test(path)) {
      if (!env.ASSETS) return json({ error: "frontend assets are not configured" }, 503);
      const assetRes = await env.ASSETS.fetch(request);
      const type = assetRes.headers.get("content-type") || "";
      if (!type.includes("text/html")) {
        const headers = new Headers(assetRes.headers);
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
        return new Response(assetRes.body, { status: assetRes.status, headers });
      }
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

    if (rateLimited(request, path)) {
      return json({ error: "too many requests" }, 429, { "retry-after": "60" });
    }
    if (path === "/healthz" || path === "/api/health") return health(env, cfg);
    if (!cfg) return json({ error: "viewer is not configured" }, 503);

    // /api/files is the primary listing route (xinu-archive parity);
    // /api/list stays as a compatibility alias.
    if (path === "/api/files" || path === "/api/list") return listFolder(request, env, cfg);
    if (path === "/api/search") return searchFiles(request, env, cfg);
    if (path === "/api/status") return batchStatus(request, env, cfg);

    const safeId = (raw) => {
      try { return decodeURIComponent(raw); } catch { return ""; }
    };
    let m = path.match(/^\/api\/thumb\/([^/]+)$/);
    if (m) return thumbnailFile(env, cfg, await resolveIdParam(env, cfg, safeId(m[1])));
    m = path.match(/^\/api\/files\/([^/]+)\/status$/);
    if (m) return fileStatus(env, cfg, await detokenizeId(cfg, safeId(m[1])));

    // /api/download/:id primary; /api/download?id= alias. ?inline=1 serves
    // the file inline for in-page preview instead of as an attachment.
    const inline = url.searchParams.get("inline") === "1";
    m = path.match(/^\/api\/download\/([^/]+)$/);
    if (m) return downloadFile(request, env, cfg, await resolveIdParam(env, cfg, safeId(m[1])), inline);
    if (path === "/api/download") {
      return downloadFile(request, env, cfg, await resolveIdParam(env, cfg, url.searchParams.get("id") || ""), inline);
    }
    // Short stable download link: /d/<10-char code>
    m = path.match(/^\/d\/([A-Za-z0-9_-]{10})$/);
    if (m) return downloadFile(request, env, cfg, await resolveFolderCode(env, m[1]), inline);

    return json({ error: "not found" }, 404);
  },
};
