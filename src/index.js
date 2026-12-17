// XArcWork — standalone public read-only Google Drive viewer, Cloudflare Worker.
//
// Connects directly to ONE Google Drive account via OAuth refresh token and
// serves a public, no-login browser for a single root folder: list folders,
// inspect files, download. Nothing else — no upload, no delete, no admin.
//
// Secrets (wrangler secret put):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN
// Vars (wrangler.toml):
//   ROOT_FOLDER_ID  Drive folder id that is the public archive root
//   SITE_TITLE      optional, defaults to "Xinu Archive"
//
// Only items under ROOT_FOLDER_ID are served: ancestry is verified by
// walking Drive parents before listing/downloading any non-root id.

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
    title: (env.SITE_TITLE || "").trim() || "Xinu Archive",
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
  const fields = "id,name,mimeType,size,modifiedTime,parents,trashed,driveId";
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
        ancestryCache.set(cacheKey, Date.now() + ANCESTRY_TTL_MS);
        return true;
      }
      for (const parent of node.parents || []) {
        if (parent === cfg.rootId) {
          ancestryCache.set(cacheKey, Date.now() + ANCESTRY_TTL_MS);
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

// --- Routes ---

async function listFolder(request, cfg) {
  const url = new URL(request.url);
  const folderId = url.searchParams.get("folder_id") || cfg.rootId;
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
        fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime)",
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
        items.push({
          id: String(f.id ?? ""),
          name: String(f.name ?? ""),
          mime_type: String(f.mimeType ?? ""),
          is_folder: f.mimeType === FOLDER_MIME,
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
  return json({ folder_id: folderId, items, truncated });
}

function contentDisposition(name) {
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  return (
    'attachment; filename="' + fallback + "\"; filename*=UTF-8''" +
    encodeURIComponent(name)
  );
}

async function downloadFile(request, cfg) {
  const url = new URL(request.url);
  const id = url.searchParams.get("id") || "";
  if (!id) return json({ error: "missing id" }, 400);
  if (!ID_RE.test(id)) return json({ error: "invalid id" }, 400);

  let meta;
  try {
    meta = await fileMeta(cfg, id);
  } catch {
    return json({ error: "drive unavailable" }, 502);
  }
  if (!meta) return json({ error: "not found" }, 404);
  if (meta.trashed) return json({ error: "not found" }, 404);
  if (meta.mimeType === FOLDER_MIME) {
    return json({ error: "folders cannot be downloaded" }, 400);
  }
  if ((meta.mimeType || "").startsWith("application/vnd.google-apps.")) {
    return json(
      { error: "Google Docs/Sheets/Slides files cannot be downloaded directly; export them in Drive first" },
      400,
    );
  }
  let ok;
  try {
    ok = await isUnderRoot(cfg, id, meta);
  } catch {
    return json({ error: "drive unavailable" }, 502);
  }
  if (!ok) return json({ error: "outside archive root" }, 403);

  const headers = {};
  const range = request.headers.get("range");
  if (range) headers.range = range;
  const ifRange = request.headers.get("if-range");
  if (ifRange) headers["if-range"] = ifRange;

  let res;
  try {
    res = await driveFetch(
      cfg,
      "/files/" + encodeURIComponent(id) + "?alt=media&supportsAllDrives=true",
      { headers },
    );
  } catch {
    return json({ error: "drive unavailable" }, 502);
  }
  if (!res.ok && res.status !== 206) {
    // Never relay Google error bodies; they may carry internals.
    return json({ error: "drive unavailable" }, 502);
  }
  const out = new Headers(SECURITY_HEADERS);
  out.set("cache-control", "private, no-store");
  out.set("content-disposition", contentDisposition(meta.name || "download"));
  for (const h of ["content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("content-type", res.headers.get("content-type") || meta.mimeType || "application/octet-stream");
  return new Response(res.body, { status: res.status, headers: out });
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}


function uiHtml(title) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root{--bg:#f4f1ea;--ink:#1d1a15;--muted:#7a7263;--line:#d8d0bf;--accent:#8a5a2b;--card:#fbf9f4}
  @media (prefers-color-scheme:dark){:root{--bg:#16140f;--ink:#ece5d3;--muted:#9a917c;--line:#37321f;--accent:#d29a55;--card:#1e1b14}}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 Georgia,'Times New Roman',serif}
  .wrap{max-width:920px;margin:0 auto;padding:48px 20px 80px}
  .kicker{font:12px/1 ui-monospace,Menlo,monospace;letter-spacing:.35em;color:var(--muted);text-transform:uppercase}
  h1{font-size:44px;font-weight:400;margin:14px 0 6px}
  h1 em{color:var(--accent)}
  .lede{color:var(--muted);max-width:34em;margin:0 0 36px}
  .bar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:12px 0}
  .crumbs{font:13px ui-monospace,Menlo,monospace}
  .crumbs button{background:none;border:0;color:var(--accent);cursor:pointer;font:inherit;padding:0}
  .crumbs span{color:var(--muted);margin:0 6px}
  #q{background:var(--card);border:1px solid var(--line);color:var(--ink);border-radius:999px;padding:8px 16px;font:14px ui-monospace,Menlo,monospace;min-width:200px}
  table{width:100%;border-collapse:collapse;margin-top:8px}
  th{font:11px ui-monospace,Menlo,monospace;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);text-align:left;padding:14px 8px 8px}
  td{padding:11px 8px;border-top:1px solid var(--line);vertical-align:top}
  .name button{background:none;border:0;color:var(--ink);cursor:pointer;font:inherit;text-align:left;padding:0}
  .name button:hover{color:var(--accent);text-decoration:underline}
  .meta{font:13px ui-monospace,Menlo,monospace;color:var(--muted);white-space:nowrap}
  .dl{font:12px ui-monospace,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--accent);text-decoration:none;border:1px solid var(--line);border-radius:999px;padding:5px 12px;white-space:nowrap}
  .dl:hover{border-color:var(--accent)}
  .state{padding:40px 8px;color:var(--muted);font-style:italic}
  .foot{margin-top:44px;font:12px ui-monospace,Menlo,monospace;letter-spacing:.25em;color:var(--muted);text-transform:uppercase}
  @media (max-width:640px){h1{font-size:32px}.hideS{display:none}}
</style>
</head>
<body>
<div class="wrap">
  <div class="kicker">蔵 · File Dossier</div>
  <h1>A quiet place<br>for <em>everything.</em></h1>
  <p class="lede">Browse folders, inspect file details, and download what you need.</p>
  <div class="bar">
    <nav class="crumbs" id="crumbs" aria-label="Breadcrumb"></nav>
    <input id="q" type="search" placeholder="Filter this folder…" aria-label="Filter this folder">
  </div>
  <table>
    <thead><tr><th>Type</th><th>Name</th><th class="hideS">Last modified</th><th>Size</th><th></th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
  <div class="state" id="state">Reading archive index…</div>
  <div class="foot">${title} · Read only</div>
</div>
<script>
(function(){
  var stack=[{id:'',name:'Index of /'}], items=[];
  var rows=document.getElementById('rows'), state=document.getElementById('state'),
      crumbs=document.getElementById('crumbs'), q=document.getElementById('q');
  function fmtSize(n){ if(!n) return '—'; var u=['B','KB','MB','GB','TB'],i=0;
    while(n>=1024&&i<u.length-1){n/=1024;i++;} return n.toFixed(i?n<10?1:0:0)+' '+u[i]; }
  function fmtDate(s){ if(!s) return '—'; var d=new Date(s);
    return isNaN(d)?'—':d.toISOString().slice(0,10); }
  function renderCrumbs(){
    crumbs.textContent='';
    stack.forEach(function(c,i){
      if(i){var sep=document.createElement('span');sep.textContent='/';crumbs.appendChild(sep);}
      var b=document.createElement('button');b.textContent=c.name;
      b.onclick=function(){stack=stack.slice(0,i+1);load();};
      crumbs.appendChild(b);
    });
  }
  function render(){
    var needle=q.value.trim().toLowerCase();
    rows.textContent='';
    var shown=items.filter(function(it){return !needle||it.name.toLowerCase().indexOf(needle)>=0;});
    shown.forEach(function(it){
      var tr=document.createElement('tr');
      var t=document.createElement('td');t.className='meta';
      t.textContent=it.is_folder?'DIR':(it.mime_type.split('/').pop()||'FILE').toUpperCase().slice(0,10);
      var n=document.createElement('td');n.className='name';
      if(it.is_folder){var b=document.createElement('button');b.textContent=it.name+'/';
        b.onclick=function(){stack.push({id:it.id,name:it.name});q.value='';load();};
        n.appendChild(b);}
      else n.textContent=it.name;
      var m=document.createElement('td');m.className='meta hideS';m.textContent=fmtDate(it.modified_time);
      var s=document.createElement('td');s.className='meta';s.textContent=it.is_folder?'—':fmtSize(it.size);
      var a=document.createElement('td');
      if(!it.is_folder){var link=document.createElement('a');link.className='dl';
        link.textContent='Download';
        link.href='/api/download?id='+encodeURIComponent(it.id);
        a.appendChild(link);}
      tr.append(t,n,m,s,a);rows.appendChild(tr);
    });
    state.textContent=shown.length?'':(items.length?'Nothing matches the filter.':'This folder is empty.');
  }
  function load(){
    renderCrumbs();state.textContent='Reading archive index…';rows.textContent='';
    var cur=stack[stack.length-1];
    fetch('/api/list'+(cur.id?'?folder_id='+encodeURIComponent(cur.id):''))
      .then(function(r){if(!r.ok)throw new Error(r.status);return r.json();})
      .then(function(d){items=d.items||[];render();
        if(d.truncated)state.textContent='Listing truncated — showing the first '+items.length+' items.';})
      .catch(function(){items=[];rows.textContent='';
        state.textContent='The archive could not be read right now. Please try again later.';});
  }
  q.addEventListener('input',render);
  load();
})();
</script>
</body>
</html>`;
}

function serveUI(cfg) {
  return new Response(uiHtml(escapeHtml(cfg ? cfg.title : "Xinu Archive")), {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      ...SECURITY_HEADERS,
    },
  });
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
    if (request.method !== "GET") {
      return json({ error: "method not allowed" }, 405, { allow: "GET" });
    }
    const url = new URL(request.url);
    const cfg = config(env || {});
    switch (url.pathname) {
      case "/":
        return serveUI(cfg);
      case "/healthz":
        return json({ status: "ok" });
      case "/api/list":
        if (!cfg) return json({ error: "viewer is not configured" }, 503);
        return listFolder(request, cfg);
      case "/api/download":
        if (!cfg) return json({ error: "viewer is not configured" }, 503);
        return downloadFile(request, cfg);
      default:
        return json({ error: "not found" }, 404);
    }
  },
};
